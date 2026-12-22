//! 无宿主 I/O 的一次性 JavaScript 解释器。原生调用由 Core 接管，不开放 QuickJS libc。
use rquickjs::{Context, Ctx, Exception, Function, Promise, Runtime};
use serde_json::Value as Json;
use std::{sync::mpsc, time::Instant};
use tokio_util::sync::CancellationToken;

pub(super) struct Request {
    pub name: String,
    pub arguments: Json,
    pub reply: mpsc::SyncSender<Result<Json, String>>,
}

#[derive(Default, Debug)]
pub(super) struct Output {
    pub parts: Vec<Json>,
    pub error: Option<String>,
    pub source_parse_error: bool,
}

fn exception_detail(
    ctx: &Ctx<'_>,
    error: rquickjs::Error,
    identify_source_parse: bool,
) -> (String, bool) {
    if error.is_exception() {
        let value = ctx.catch();
        if let Some(error) = value.as_exception() {
            // 只检查构造期异常；运行期对象的 name getter 不应因诊断而额外执行。
            let syntax = identify_source_parse
                && error
                    .get::<_, String>("name")
                    .is_ok_and(|name| name == "SyntaxError");
            return (
                error
                    .message()
                    .unwrap_or_else(|| "JavaScript exception".into()),
                syntax,
            );
        }
        if let Some(text) = value.as_string().and_then(|s| s.to_string().ok()) {
            return (text, false);
        }
    }
    (error.to_string(), false)
}

fn exception(ctx: &Ctx<'_>, error: rquickjs::Error) -> String {
    exception_detail(ctx, error, false).0
}

pub(super) fn run_with_input(
    code: String,
    input: Json,
    names: Vec<String>,
    requests: tokio::sync::mpsc::UnboundedSender<Request>,
    cancel: CancellationToken,
    deadline: Instant,
) -> Output {
    let mut output = Output::default();
    let result = (|| -> Result<(), String> {
        let runtime = Runtime::new().map_err(|e| e.to_string())?;
        runtime.set_memory_limit(64 * 1024 * 1024);
        runtime.set_max_stack_size(512 * 1024);
        let interrupt = cancel.clone();
        runtime.set_interrupt_handler(Some(Box::new(move || {
            interrupt.is_cancelled() || Instant::now() >= deadline
        })));
        let context = Context::full(&runtime).map_err(|e| e.to_string())?;
        context.with(|ctx| -> Result<(), String> {
            let stopped = cancel.clone();
            let call = Function::new(
                ctx.clone(),
                move |ctx: Ctx<'_>, name: String, arguments: String| -> rquickjs::Result<String> {
                    if stopped.is_cancelled() || Instant::now() >= deadline {
                        return Err(Exception::throw_message(
                            &ctx,
                            "program cancelled or timed out",
                        ));
                    }
                    if arguments.len() > super::MAX_CODE {
                        return Err(Exception::throw_message(
                            &ctx,
                            "native arguments exceed program limit",
                        ));
                    }
                    let arguments = serde_json::from_str(&arguments)
                        .map_err(|_| Exception::throw_message(&ctx, "invalid native arguments"))?;
                    let (reply, received) = mpsc::sync_channel(1);
                    requests
                        .send(Request {
                            name,
                            arguments,
                            reply,
                        })
                        .map_err(|_| Exception::throw_message(&ctx, "program dispatcher closed"))?;
                    loop {
                        // 同步边界只阻塞此专属解释器线程。Core 异步执行并结算原生工具；
                        // 普通调用仍同步；显式批读由 Core 独立推进并收齐，不产生脱离 Turn 的 Promise。
                        match received.recv_timeout(std::time::Duration::from_millis(20)) {
                            Ok(Ok(result)) => return Ok(result.to_string()),
                            Ok(Err(error)) => return Err(Exception::throw_message(&ctx, &error)),
                            Err(mpsc::RecvTimeoutError::Disconnected) => {
                                return Err(Exception::throw_message(
                                    &ctx,
                                    "program dispatcher closed",
                                ));
                            }
                            Err(mpsc::RecvTimeoutError::Timeout) => {}
                        }
                        if stopped.is_cancelled() || Instant::now() >= deadline {
                            return Err(Exception::throw_message(
                                &ctx,
                                "program cancelled or timed out",
                            ));
                        }
                    }
                },
            )
            .map_err(|e| exception(&ctx, e))?;
            // 工厂私有闭包保留宿主回调和输出；用户代码只能使用声明的 tools/text/image。
            let factory: Function = ctx
                .eval(include_str!("bootstrap.js"))
                .map_err(|e| exception(&ctx, e))?;
            let runner: rquickjs::Object = factory
                .call((
                    call,
                    serde_json::to_string(&names).unwrap(),
                    super::MAX_TEXT as u32,
                    Function::new(ctx.clone(), move || {
                        deadline
                            .saturating_duration_since(Instant::now())
                            .as_millis() as u64
                    })
                    .map_err(|e| exception(&ctx, e))?,
                ))
                .map_err(|e| exception(&ctx, e))?;
            let execute: Function = runner.get("execute").map_err(|e| exception(&ctx, e))?;
            // 数据通过函数实参解析，不拼接进源码；引号、反斜杠和 ${...} 均保持数据语义。
            let promise: Promise = execute.call((code, input.to_string())).map_err(|e| {
                // AsyncFunction 构造期的 SyntaxError 先于正文；运行期异常不能声称未执行。
                let (message, syntax) = exception_detail(&ctx, e, true);
                output.source_parse_error = syntax;
                message
            })?;
            let finished = promise.finish::<()>().map_err(|e| {
                if cancel.is_cancelled() || Instant::now() >= deadline {
                    "program cancelled or timed out".into()
                } else if matches!(e, rquickjs::Error::WouldBlock) {
                    "program awaited a Promise with no producer".into()
                } else {
                    exception(&ctx, e)
                }
            });
            let get: Function = runner.get("output").map_err(|e| exception(&ctx, e))?;
            if let Ok(parts) = get.call::<_, String>(()) {
                output.parts = serde_json::from_str(&parts).unwrap_or_default();
            }
            finished
        })
    })();
    output.error = result.err();
    output
}

#[cfg(test)]
mod tests {
    use super::*;

    fn examples(source: &str) -> Vec<Json> {
        source
            .split("```json\n")
            .skip(1)
            .filter_map(|block| {
                let value: Json =
                    serde_json::from_str(block.split("\n```").next().unwrap()).unwrap();
                value.get("code").is_some().then_some(value)
            })
            .collect()
    }

    #[test]
    fn published_json_examples_execute_data_and_collect_to_completion() {
        let examples = examples(super::super::PROGRAM_DESCRIPTION);
        assert_eq!(examples.len(), 3);
        let validator =
            jsonschema::validator_for(&super::super::definition().input_schema).unwrap();
        for (index, example) in examples.iter().enumerate() {
            assert!(validator.is_valid(example));
            for fail_edit in [false, true] {
                let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
                let argument = example.clone();
                let worker = std::thread::spawn(move || {
                    run_with_input(
                        argument["code"].as_str().unwrap().into(),
                        argument["input"].clone(),
                        vec![
                            "edit_files".into(),
                            "verify_command".into(),
                            "search_files".into(),
                            "read_process".into(),
                        ],
                        tx,
                        CancellationToken::new(),
                        Instant::now() + std::time::Duration::from_secs(3),
                    )
                });
                let mut calls = Vec::new();
                let mut reads = 0;
                while let Some(request) = rx.blocking_recv() {
                    calls.push(request.name.clone());
                    assert!(calls.len() <= 4, "example must not retry or invent actions");
                    let result = match request.name.as_str() {
                        "edit_files" => {
                            assert_eq!(request.arguments, example["input"]["edit"]);
                            serde_json::json!({"success":!fail_edit,"data":{"allApplied":!fail_edit,"files":[{"status":if fail_edit {"UNKNOWN"} else {"APPLIED"}}]}})
                        }
                        "search_files" => {
                            assert_eq!(request.arguments["pattern"], r"def fit\(");
                            serde_json::json!({"success":true,"data":{"matches":[],"limited":false}})
                        }
                        "verify_command" | "read_process" => {
                            if request.name == "verify_command" {
                                assert_eq!(
                                    request.arguments,
                                    if index == 0 {
                                        example["input"]["check"].clone()
                                    } else {
                                        example["input"].clone()
                                    }
                                );
                                if index == 2 {
                                    assert_eq!(
                                        request.arguments["argv"][2],
                                        "print('check')\nassert 1 + 1 == 2"
                                    );
                                }
                            } else {
                                reads += 1;
                                assert_eq!(request.arguments["processId"], "process");
                            }
                            serde_json::json!({"success":true,"data":{"processId":"process","processComplete":reads==2,"outputReadComplete":reads==2,"nextCursor":reads,"exitCode":if reads==2 {Some(0)} else {None}}})
                        }
                        name => panic!("unexpected tool: {name}"),
                    };
                    request.reply.send(Ok(result)).unwrap();
                }
                let output = worker.join().unwrap();
                assert_eq!(output.error, None);
                assert!(!output.source_parse_error);
                if index == 0 && fail_edit {
                    assert_eq!(calls, ["edit_files"]);
                } else if index != 1 {
                    assert_eq!(reads, 2, "published example must await complete collection");
                    assert_eq!(output.parts.len(), if index == 0 { 4 } else { 3 });
                }
            }
        }
    }

    #[test]
    fn guides_share_the_executable_model_visible_examples() {
        let expected = examples(super::super::PROGRAM_DESCRIPTION);
        for guide in [
            include_str!(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/../../docs/guides/programmatic-tools.md"
            )),
            include_str!(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/../../docs/guides/programmatic-tools.en.md"
            )),
        ] {
            assert_eq!(
                examples(guide),
                expected,
                "guide examples must match model-visible examples"
            );
        }
    }

    #[test]
    fn syntax_diagnostics_distinguish_compilation_from_runtime_effects() {
        for (code, expected_parse, expected_calls) in [
            ("text('first\nsecond');", true, 0),
            ("throw new SyntaxError('runtime error');", false, 0),
            (
                "const e=new Error('runtime failure');Object.defineProperty(e,'name',{get(){tools.edit_files({files:[]});return 'SyntaxError';}});throw e;",
                false,
                0,
            ),
            (
                "text(await tools.edit_files({files:[]}));throw new SyntaxError('after effect');",
                false,
                1,
            ),
        ] {
            let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
            let worker = std::thread::spawn(move || {
                run_with_input(
                    code.into(),
                    serde_json::json!({}),
                    vec!["edit_files".into()],
                    tx,
                    CancellationToken::new(),
                    Instant::now() + std::time::Duration::from_secs(2),
                )
            });
            let mut calls = 0;
            while let Some(request) = rx.blocking_recv() {
                calls += 1;
                request
                    .reply
                    .send(Ok(
                        serde_json::json!({"success":true,"data":{"allApplied":true}}),
                    ))
                    .unwrap();
            }
            let output = worker.join().unwrap();
            assert!(output.error.is_some());
            assert_eq!(output.source_parse_error, expected_parse);
            assert_eq!(calls, expected_calls);
            if expected_calls == 1 {
                assert_eq!(output.parts.len(), 1);
            }
        }
    }

    fn run(
        code: String,
        names: Vec<String>,
        requests: tokio::sync::mpsc::UnboundedSender<Request>,
        cancel: CancellationToken,
        deadline: Instant,
    ) -> Output {
        run_with_input(
            code,
            serde_json::json!({}),
            names,
            requests,
            cancel,
            deadline,
        )
    }

    #[test]
    fn pending_promises_stop_on_empty_queue_or_deadline() {
        for (code, expected) in [
            (
                "await new Promise(() => {});",
                "program awaited a Promise with no producer",
            ),
            ("while (true) await 0;", "program cancelled or timed out"),
        ] {
            let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
            let output = run(
                code.into(),
                vec![],
                tx,
                CancellationToken::new(),
                Instant::now() + std::time::Duration::from_millis(250),
            );
            assert_eq!(output.error.as_deref(), Some(expected));
        }
    }

    #[test]
    fn omitted_native_arguments_reach_validation_as_an_empty_object() {
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let worker = std::thread::spawn(move || {
            run(
                "text(await tools.probe());text(await tools.probe(undefined));text(await tools.probe(null));".into(),
                vec!["probe".into()], tx, CancellationToken::new(),
                Instant::now() + std::time::Duration::from_secs(2),
            )
        });
        for expected in [serde_json::json!({}), serde_json::json!({}), Json::Null] {
            let request = rx.blocking_recv().unwrap();
            assert_eq!(request.arguments, expected);
            request
                .reply
                .send(Ok(serde_json::json!({"data":expected})))
                .unwrap();
        }
        assert_eq!(worker.join().unwrap().error, None);
    }

    #[test]
    fn json_input_preserves_short_source_and_regex_without_executing_data() {
        let input = serde_json::json!({"argv":["python","-c","print('中😀\\n` ${text(\"injected\")} \\\\')\n"],"pattern":r"def query\(","__proto__":{"injected":true}});
        let expected = input.clone();
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let worker = std::thread::spawn(move || {
            run_with_input(
            "text(await tools.run_command({argv:input.argv}));text(await tools.search_files({pattern:input.pattern}));text({polluted:({}).injected??false});".into(),
            input, vec!["run_command".into(),"search_files".into()], tx, CancellationToken::new(), Instant::now()+std::time::Duration::from_secs(2))
        });
        let a = rx.blocking_recv().unwrap();
        assert_eq!(a.arguments["argv"], expected["argv"]);
        a.reply
            .send(Ok(
                serde_json::json!({"success":true,"data":{"exitCode":0}}),
            ))
            .unwrap();
        let b = rx.blocking_recv().unwrap();
        assert_eq!(b.arguments["pattern"], expected["pattern"]);
        b.reply
            .send(Ok(
                serde_json::json!({"success":true,"data":{"matches":[]}}),
            ))
            .unwrap();
        let output = worker.join().unwrap();
        assert_eq!(output.error, None);
        assert_eq!(output.parts.len(), 3);
        assert_eq!(output.parts[2]["text"], r#"{"polluted":false}"#);
    }
    #[test]
    fn javascript_has_no_host_io_and_bounds_cpu() {
        let (tx, _) = tokio::sync::mpsc::unbounded_channel();
        let result = run(
            "text([typeof process,typeof require,typeof fetch,typeof console])".into(),
            vec![],
            tx.clone(),
            CancellationToken::new(),
            Instant::now() + std::time::Duration::from_secs(1),
        );
        assert_eq!(result.error, None);
        assert!(
            result.parts[0]["text"]
                .as_str()
                .unwrap()
                .contains("undefined")
        );
        let start = Instant::now();
        let result = run(
            "while(true){}".into(),
            vec![],
            tx,
            CancellationToken::new(),
            start + std::time::Duration::from_millis(40),
        );
        assert!(result.error.is_some());
        assert!(start.elapsed() < std::time::Duration::from_secs(2));
    }

    #[test]
    fn data_dependencies_filter_intermediates_and_preserve_no_detached_calls() {
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let worker = std::thread::spawn(move || {
            run(
            "const a=await tools.fs_list({path:'a'}); const b=await tools.fs_read({path:a.data.next}); text(b.data.answer);".into(),
            vec!["fs_list".into(),"fs_read".into()],tx,CancellationToken::new(),Instant::now()+std::time::Duration::from_secs(2))
        });
        let a = rx.blocking_recv().unwrap();
        assert_eq!(a.arguments["path"], "a");
        a.reply
            .send(Ok(
                serde_json::json!({"data":{"next":"b","irrelevant":"large intermediate"}}),
            ))
            .unwrap();
        let b = rx.blocking_recv().unwrap();
        assert_eq!(b.arguments["path"], "b");
        b.reply
            .send(Ok(serde_json::json!({"data":{"answer":42}})))
            .unwrap();
        let result = worker.join().unwrap();
        assert_eq!(result.error, None);
        assert_eq!(
            result.parts,
            vec![serde_json::json!({"type":"inputText","text":"42"})]
        );
    }

    #[test]
    fn selected_text_uses_utf8_bytes_and_large_previews_do_not_abort_the_program() {
        for (code, expected_bytes, failed) in [
            ("text('a'.repeat(8000)); text('tail');", 8000, false),
            ("text('中😀'.repeat(4000)); text('tail');", 28000, false),
            ("text('a'.repeat(1048576));", 1048576, false),
            ("text('😀'.repeat(262145));", 0, true),
        ] {
            let (tx, _) = tokio::sync::mpsc::unbounded_channel();
            let output = run(
                code.into(),
                vec![],
                tx,
                CancellationToken::new(),
                Instant::now() + std::time::Duration::from_secs(5),
            );
            assert_eq!(output.error.is_some(), failed, "{output:?}");
            if !failed {
                assert_eq!(
                    output.parts[0]["text"].as_str().unwrap().len(),
                    expected_bytes
                );
                if expected_bytes < 1048576 {
                    assert_eq!(output.parts[1]["text"], "tail");
                }
            }
        }
    }

    #[test]
    fn native_result_display_deduplicates_data_without_removing_execution_facts() {
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let worker = std::thread::spawn(move || {
            run(
            "const r=await tools.read({}); if(!r.text) throw Error('missing raw access'); text(r);text(r);r.data.answer='changed';text(r);".into(),
            vec!["read".into()], tx, CancellationToken::new(), Instant::now() + std::time::Duration::from_secs(2))
        });
        rx.blocking_recv()
            .unwrap()
            .reply
            .send(Ok(serde_json::json!({
                "success":true,"outcome":"succeeded","callId":"original","itemId":"item",
                "data":{"answer":"observed"},"text":"{\"answer\":\"observed\"}","availableImages":0
            })))
            .unwrap();
        let result = worker.join().unwrap();
        assert_eq!(result.error, None);
        let view: Json = serde_json::from_str(result.parts[0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(view["data"]["answer"], "observed");
        assert!(view.get("text").is_none());
        assert_eq!(view["itemId"], "item");
        assert!(view.get("outcome").is_none());
        assert_eq!(result.parts.len(), 2);
        assert_eq!(result.parts[0]["nativeItemId"], "item");
        assert!(result.parts[1].get("nativeItemId").is_none());
        assert!(
            result.parts[1]["text"]
                .as_str()
                .unwrap()
                .contains("changed")
        );
    }

    #[test]
    fn collect_keeps_each_page_and_stops_for_terminal_failure_or_bounds() {
        for (stop, max_reads, timeout, expected_reads) in [
            ("complete", 16, 1000, 2),
            ("failed", 16, 1000, 1),
            ("readLimit", 1, 1000, 1),
            ("waitBudget", 16, 0, 0),
            ("noProgress", 16, 1000, 1),
        ] {
            let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
            let code = format!(
                "const r=await collect(await tools.run_command({{argv:['check']}}),{{maxReads:{max_reads},timeoutMs:{timeout}}});text({{final:r.data.commandStatus}});"
            );
            let worker = std::thread::spawn(move || {
                run(
                    code,
                    vec!["run_command".into(), "read_process".into()],
                    tx,
                    CancellationToken::new(),
                    Instant::now() + std::time::Duration::from_secs(3),
                )
            });
            let mut reads = 0;
            while let Some(request) = rx.blocking_recv() {
                if request.name == "read_process" {
                    reads += 1;
                    assert_eq!(request.arguments["processId"], "p");
                    assert!(request.arguments["waitMs"].as_u64().unwrap() <= 1000);
                    assert!(request.arguments.get("after").is_none());
                }
                let terminal =
                    reads == 2 || (reads == 1 && matches!(stop, "failed" | "noProgress"));
                let success = !(reads == 1 && stop == "failed");
                request.reply.send(Ok(serde_json::json!({
                    "tool":request.name,"itemId":format!("item-{reads}"),"success":success,
                    "data":{"processId":"p","processComplete":terminal,
                    "commandStatus":if !success {"failed"}else if terminal {"succeeded"}else{"running"},
                    "outputReadComplete":terminal && stop != "noProgress", "exitCode":if !success {1}else{0},
                    "nextCursor":if stop == "noProgress" {0}else{reads},"stdout":format!("page-{reads}")}
                }))).unwrap();
            }
            let result = worker.join().unwrap();
            assert_eq!(result.error, None, "{stop}: {result:?}");
            assert_eq!(reads, expected_reads, "{stop}");
            let text = serde_json::to_string(&result.parts).unwrap();
            for page in 0..=reads {
                assert!(text.contains(&format!("page-{page}")));
            }
            if stop != "complete" {
                assert!(text.contains(stop), "{text}");
            }
        }
    }

    #[test]
    fn collect_cancel_does_not_dispatch_another_command_or_drop_observed_pages() {
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let cancel = CancellationToken::new();
        let interrupt = cancel.clone();
        let worker = std::thread::spawn(move || {
            run(
            "await collect(await tools.run_command({argv:['check']})); await tools.run_command({argv:['must-not-run']});".into(),
            vec!["run_command".into(), "read_process".into()], tx, interrupt,
            Instant::now() + std::time::Duration::from_secs(3))
        });
        rx.blocking_recv().unwrap().reply.send(Ok(serde_json::json!({"success":true,
            "itemId":"start", "data":{"processId":"p","commandStatus":"running",
            "processComplete":false,"outputReadComplete":false,"stdout":"observed-before-cancel"}}))).unwrap();
        let waiting = rx.blocking_recv().unwrap();
        assert_eq!(waiting.name, "read_process");
        cancel.cancel();
        let result = worker.join().unwrap();
        assert!(result.error.is_some());
        assert!(
            serde_json::to_string(&result.parts)
                .unwrap()
                .contains("observed-before-cancel")
        );
        assert!(rx.blocking_recv().is_none());
    }

    #[test]
    fn native_result_read_aliases_remain_non_enumerable_and_preserve_serialized_receipts() {
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let worker = std::thread::spawn(move || {
            run(
                r#"
                const f = await tools.read_file({ path: "a.py" });
                const r = await tools.read_tool_result({ resultId: "item-1" });
                const summary = {
                    source: f.data.source,
                    firstLine: f.data.firstLine,
                    lineCount: f.data.lineCount,
                    content: r.data.content,
                    keysFile: Object.keys(f.data),
                    keysRaw: Object.keys(r.data),
                };
                text(f);
                text(summary);
                "#
                .into(),
                vec!["read_file".into(), "read_tool_result".into()],
                tx,
                CancellationToken::new(),
                Instant::now() + std::time::Duration::from_secs(3),
            )
        });
        let first = rx.blocking_recv().unwrap();
        assert_eq!(first.name, "read_file");
        first
            .reply
            .send(Ok(serde_json::json!({
                "itemId": "item-file",
                "success": true,
                "data": {
                    "path": "workspace://repo/a.py",
                    "offset": 10,
                    "lines": [
                        {"number": 10, "text": "alpha\n"},
                        {"number": 11, "text": "beta"}
                    ]
                }
            })))
            .unwrap();
        let second = rx.blocking_recv().unwrap();
        assert_eq!(second.name, "read_tool_result");
        second
            .reply
            .send(Ok(serde_json::json!({
                "itemId": "item-raw",
                "success": true,
                "data": {
                    "resultId": "item-1",
                    "text": "raw-page"
                }
            })))
            .unwrap();
        let output = worker.join().unwrap();
        assert_eq!(output.error, None);
        assert_eq!(output.parts.len(), 2);
        let emitted_file: Json =
            serde_json::from_str(output.parts[0]["text"].as_str().unwrap()).unwrap();
        assert!(emitted_file["data"].get("source").is_none());
        assert!(emitted_file["data"].get("firstLine").is_none());
        assert!(emitted_file["data"].get("lineCount").is_none());
        let summary: Json =
            serde_json::from_str(output.parts[1]["text"].as_str().unwrap()).unwrap();
        assert_eq!(summary["source"], "alpha\nbeta");
        assert_eq!(summary["firstLine"], 10);
        assert_eq!(summary["lineCount"], 2);
        assert_eq!(summary["content"], "raw-page");
        assert_eq!(
            summary["keysFile"],
            serde_json::json!(["lines", "offset", "path"])
        );
        assert_eq!(summary["keysRaw"], serde_json::json!(["resultId", "text"]));
    }
}
