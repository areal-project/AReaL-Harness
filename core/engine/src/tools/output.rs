//! 仅折叠已识别测试命令的成功进度行；未知行与失败上下文原样保留。

use std::fmt::Write;

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Projection {
    pub kind: &'static str,
    pub stdout: String,
    pub stderr: String,
    pub raw_bytes: usize,
    pub displayed_bytes: usize,
    pub omitted_lines: usize,
}

pub(crate) fn project(
    argv: &[String],
    stdout: &str,
    stderr: &str,
    intact: bool,
) -> Option<Projection> {
    if !intact {
        return None;
    }
    let kind = classify(argv)?;
    let (out, out_omitted) = project_stream(kind, stdout);
    let (err, err_omitted) = project_stream(kind, stderr);
    let raw_bytes = stdout.len() + stderr.len();
    let displayed_bytes = out.len() + err.len();
    // 元数据也占上下文；微小节省不足以抵偿视图契约的成本。
    (displayed_bytes + 512 < raw_bytes).then_some(Projection {
        kind,
        stdout: out,
        stderr: err,
        raw_bytes,
        displayed_bytes,
        omitted_lines: out_omitted + err_omitted,
    })
}

fn project_stream(kind: &str, raw: &str) -> (String, usize) {
    let mut text = String::new();
    let mut omitted = 0;
    let mut pending = 0;
    for line in raw.split_inclusive('\n') {
        // 未闭合的末行可能是跨页诊断片段，不做推断。
        if line.ends_with('\n') && successful_progress(kind, line.trim_end()) {
            pending += 1;
            omitted += 1;
            continue;
        }
        if pending > 0 {
            let _ = writeln!(
                text,
                "… {pending} passing test lines omitted (see outputView.rawReadback) …"
            );
            pending = 0;
        }
        text.push_str(line);
    }
    if pending > 0 {
        let _ = writeln!(
            text,
            "… {pending} passing test lines omitted (see outputView.rawReadback) …"
        );
    }
    (text, omitted)
}

pub(super) fn classify(argv: &[String]) -> Option<&'static str> {
    let executable = argv.first()?.rsplit('/').next()?;
    if matches!(executable, "bash" | "sh" | "zsh") {
        let command = argv.get(argv.iter().position(|s| s == "-c")? + 1)?;
        // 复合命令、重定向和引用需要真正的 shell 解析；保守地保留原文。
        if command.chars().any(|c| "|&;<>$`\\\"'()\n".contains(c)) {
            return None;
        }
        return classify_direct(&command.split_whitespace().collect::<Vec<_>>());
    }
    classify_direct(&argv.iter().map(String::as_str).collect::<Vec<_>>())
}

fn classify_direct(argv: &[&str]) -> Option<&'static str> {
    let executable = argv.first()?.rsplit('/').next()?;
    match executable {
        "jest" => Some("jest"),
        "karma" => Some("karma"),
        "mocha" => Some("mocha"),
        "pytest" | "py.test" => Some("pytest"),
        "cargo" if argv.get(1) == Some(&"test") => Some("cargo-test"),
        "go" if argv.get(1) == Some(&"test") => Some("go-test"),
        "python" | "python3" if argv.get(1..3) == Some(&["-m", "pytest"][..]) => Some("pytest"),
        "npx"
            if argv
                .get(1)
                .is_some_and(|arg| matches!(*arg, "jest" | "karma" | "mocha")) =>
        {
            classify_direct(&argv[1..])
        }
        _ => None,
    }
}

fn successful_progress(kind: &str, line: &str) -> bool {
    // 只丢弃明确成功的进度；不按 error/expected 等关键字筛选诊断。
    match kind {
        "pytest" => {
            line.contains("::") && line.contains(" PASSED ") && line.trim_end().ends_with(']')
        }
        "jest" => line.starts_with("PASS ") || line.starts_with(" PASS "),
        "karma" => {
            (line.starts_with("Chrome ") || line.starts_with("Firefox "))
                && line.contains(": Executed ")
                && line.contains(" SUCCESS ")
        }
        "mocha" => line.trim_start().starts_with("✓ ") || line.trim_start().starts_with("✔ "),
        "cargo-test" => line.starts_with("test ") && line.ends_with(" ... ok"),
        "go-test" => line.trim_start().starts_with("--- PASS: "),
        _ => false,
    }
}

/// 按注水法在多项之间公平切分配额，短项剩余额度自动借给长项。
pub(crate) fn fair_budgets(total: usize, demands: &[usize]) -> Vec<usize> {
    let mut budgets = vec![0; demands.len()];
    let mut remaining = total;
    let mut active: Vec<usize> = (0..demands.len()).filter(|&i| demands[i] > 0).collect();
    while !active.is_empty() && remaining > 0 {
        let share = remaining / active.len();
        if share == 0 {
            for &i in active.iter().take(remaining) {
                budgets[i] += 1;
            }
            break;
        }
        let mut satisfied = false;
        active.retain(|&i| {
            let needed = demands[i] - budgets[i];
            if needed <= share {
                budgets[i] = demands[i];
                remaining -= needed;
                satisfied = true;
                false
            } else {
                true
            }
        });
        if !satisfied {
            for (pos, &i) in active.iter().enumerate() {
                budgets[i] += share + usize::from(pos < remaining % active.len());
            }
            break;
        }
    }
    budgets
}

/// 只缩短正文；退出事实、失败、游标及原文引用始终保留为结构化字段。
pub(super) fn bounded_preview(
    raw: &serde_json::Value,
    max_bytes: usize,
) -> Option<serde_json::Value> {
    use serde_json::json;
    raw.get("processId")?;
    let verification_tail = raw["verification"]["outputTail"].as_str();
    let stdout_raw = raw["stdout"].as_str().unwrap_or("");
    let stderr_raw = raw["stderr"].as_str().unwrap_or("");
    let tail_raw = verification_tail.unwrap_or("");
    let raw_bytes = stdout_raw.len() + stderr_raw.len() + tail_raw.len();
    for limit in [max_bytes, max_bytes / 2, 2048, 1024, 512, 128, 0] {
        let mut value = raw.clone();
        let mut displayed = 0;
        let budgets = fair_budgets(limit, &[stdout_raw.len(), stderr_raw.len(), tail_raw.len()]);
        for ((key, text), budget) in [("stdout", stdout_raw), ("stderr", stderr_raw)]
            .into_iter()
            .zip(budgets.iter().copied())
        {
            let view = if text.len() <= budget {
                displayed += text.len();
                text.to_owned()
            } else {
                let head = super::prefix(text, budget / 4);
                let tail = super::suffix(text, budget.saturating_sub(budget / 4));
                displayed += head.len() + tail.len();
                value[format!("{key}OmittedBytes")] = json!(text.len() - head.len() - tail.len());
                format!("{head}\n[body omitted; retrieve rawResult for this interval]\n{tail}")
            };
            value[key] = json!(view);
        }
        if let Some(text) = verification_tail {
            // 转义密集的验证日志也必须保持结构化终态；与 stdout/stderr 共用公平配额并在缩短时记录遗漏量。
            let view = super::suffix(text, budgets[2]);
            displayed += view.len();
            value["verification"]["outputTail"] = json!(view);
            if text.len() > view.len() {
                value["verification"]["outputTailDisplayOmittedBytes"] =
                    json!(text.len() - view.len());
            } else if let Some(obj) = value["verification"].as_object_mut() {
                obj.remove("outputTailDisplayOmittedBytes");
            }
        }
        // 二进制证据留在快照或 Runtime 原文中，不能把 base64 再带进模型预览。
        value.as_object_mut()?.remove("stdoutBase64");
        value.as_object_mut()?.remove("stderrBase64");
        value["displayOmittedBytes"] = json!(raw_bytes.saturating_sub(displayed));
        value["evidenceSufficiency"] = json!("requiresJudgment");
        value["previewNote"] = json!(
            "Head/tail preview, not a semantic summary. Exit status and outputReadComplete are execution facts, not proof of correctness. Retrieve omitted evidence only if needed for the decision; do not rerun the command."
        );
        if value.to_string().len() <= super::MAX_RESULT {
            return Some(value);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn argv(values: &[&str]) -> Vec<String> {
        values.iter().map(|s| (*s).into()).collect()
    }

    #[test]
    fn escaped_verification_tail_keeps_failed_exit_and_raw_reference() {
        let tail = format!("{}required failure", "\"\\\n".repeat(2700));
        let raw = json!({"processId":"p","state":"exited","exitCode":7,
            "outputReadComplete":true,"stdout":"receipt.json\n","stderr":"",
            "verification":{"exitCode":7,"outputTail":tail,"outputTailStartByte":1000,
                "outputTailTruncated":true,"logPath":"check.log"},
            "rawResult":{"resultId":"saved-result"}});
        let view = bounded_preview(&raw, 8192).unwrap();
        assert!(view.to_string().len() <= super::super::MAX_RESULT);
        assert_eq!(view["exitCode"], 7);
        assert_eq!(view["outputReadComplete"], true);
        assert_eq!(view["rawResult"], raw["rawResult"]);
        assert_eq!(view["verification"]["logPath"], "check.log");
        assert!(
            view["verification"]["outputTail"]
                .as_str()
                .unwrap()
                .ends_with("required failure")
        );
        assert!(
            view["verification"]["outputTailDisplayOmittedBytes"]
                .as_u64()
                .unwrap()
                > 0
        );
    }

    #[test]
    fn failure_context_streams_and_omission_counts_survive() {
        let progress = "test_x.py::test_ok PASSED [ 10%]\n".repeat(60);
        let diagnostic = "FAIL test_detail\n    - old nested value\n    + new nested value\nfile.py:42: in test_detail\n    assert actual == expected\nAssertionError\n";
        let raw = format!("{progress}{diagnostic}{progress}");
        let view = project(&argv(&["pytest"]), &raw, "stderr remains separate\n", true).unwrap();
        assert!(view.stdout.contains(diagnostic));
        assert_eq!(view.stderr, "stderr remains separate\n");
        assert_eq!(view.omitted_lines, 120);
        assert_eq!(view.raw_bytes, raw.len() + view.stderr.len());
        assert!(view.displayed_bytes < view.raw_bytes);
    }

    #[test]
    fn log_timestamps_and_unknown_lines_are_not_removed() {
        let diagnostic = "12:30:01.123 INFO [karma]: log\n    + nested\n    - difference\nAssertionError\nTOTAL: 1 FAILED\n";
        let raw = format!(
            "{}{diagnostic}",
            "Chrome 120: Executed 1 of 2 SUCCESS (0 secs)\n".repeat(60)
        );
        let view = project(&argv(&["npx", "karma", "start"]), &raw, "", true).unwrap();
        assert!(view.stdout.contains(diagnostic));
    }

    #[test]
    fn arbitrary_arguments_and_compound_commands_are_passthrough() {
        for values in [
            vec!["echo", "pytest"],
            vec!["cat", "jest.log"],
            vec!["bash", "-c", "pytest; echo other"],
            vec!["bash", "-c", "cat pytest.log"],
            vec!["python3", "script.py", "pytest"],
        ] {
            assert_eq!(classify(&argv(&values)), None);
        }
        assert_eq!(
            classify(&argv(&[
                "bash",
                "-o",
                "pipefail",
                "-c",
                "npx jest --runInBand"
            ])),
            Some("jest")
        );
        assert_eq!(
            classify(&argv(&["python3", "-m", "pytest"])),
            Some("pytest")
        );
    }

    #[test]
    fn tiny_views_and_output_loss_are_passthrough() {
        assert!(project(&argv(&["pytest"]), "test_x.py::x PASSED [100%]\n", "", true).is_none());
        assert!(
            project(
                &argv(&["pytest"]),
                &"test_x.py::x PASSED [100%]\n".repeat(60),
                "",
                false
            )
            .is_none()
        );
    }

    #[test]
    fn bounded_preview_borrows_idle_stderr_quota_before_truncating_stdout() {
        let stdout = format!("{}PASS summary\n", "line_output_123\n".repeat(450));
        assert!(stdout.len() > 4096 && stdout.len() < 8000);
        let raw = json!({
            "processId": "p",
            "state": "exited",
            "exitCode": 0,
            "outputReadComplete": true,
            "stdout": stdout,
            "stderr": "warn\n",
            "rawResult": {"resultId": "saved"}
        });
        let view = bounded_preview(&raw, 8192).unwrap();
        assert_eq!(view["stdout"], stdout);
        assert_eq!(view["stderr"], "warn\n");
        assert!(view.get("stdoutOmittedBytes").is_none());
        assert_eq!(view["displayOmittedBytes"], 0);
    }

    #[test]
    fn bounded_preview_allocates_full_quota_to_single_verification_tail_and_shares_mixed_streams_fairly()
     {
        let tail_8k = format!("{}{}", "v".repeat(8176), "PASS_FINAL_8192\n");
        assert_eq!(tail_8k.len(), 8192);
        let single_verify = json!({
            "processId": "p-verify-only",
            "state": "exited",
            "exitCode": 0,
            "outputReadComplete": true,
            "stdout": "",
            "stderr": "",
            "verification": {
                "exitCode": 0,
                "outputTail": tail_8k,
                "outputTailStartByte": 0,
                "outputTailTruncated": false,
                "logPath": "scratch/verification/only.log"
            },
            "rawResult": {"resultId": "saved-verify"}
        });
        let only_view = bounded_preview(&single_verify, 8192).unwrap();
        let shown_only = only_view["verification"]["outputTail"].as_str().unwrap();
        assert_eq!(
            shown_only.len(),
            8192,
            "8192 B quota with only verification.outputTail showed {} B instead of 8192 B",
            shown_only.len()
        );
        assert_eq!(shown_only, tail_8k);
        assert!(
            only_view["verification"]
                .get("outputTailDisplayOmittedBytes")
                .is_none()
        );
        assert_eq!(only_view["displayOmittedBytes"], 0);

        let mixed = json!({
            "processId": "p-mixed",
            "state": "exited",
            "exitCode": 1,
            "outputReadComplete": true,
            "stdout": "s".repeat(10_000),
            "stderr": "e".repeat(1_000),
            "verification": {
                "exitCode": 1,
                "outputTail": format!("{}FAIL_TAIL", "t".repeat(9_991)),
                "outputTailStartByte": 100,
                "outputTailTruncated": true,
                "logPath": "scratch/verification/mixed.log"
            },
            "rawResult": {"resultId": "saved-mixed"}
        });
        let mixed_view = bounded_preview(&mixed, 8192).unwrap();
        let stderr_shown = mixed_view["stderr"].as_str().unwrap().len();
        let tail_shown = mixed_view["verification"]["outputTail"].as_str().unwrap();
        let stdout_omitted = mixed_view["stdoutOmittedBytes"].as_u64().unwrap() as usize;
        let stdout_shown = 10_000 - stdout_omitted;
        assert_eq!(stderr_shown, 1_000);
        assert_eq!(stdout_shown, 3_596);
        assert_eq!(tail_shown.len(), 3_596);
        assert!(tail_shown.ends_with("FAIL_TAIL"));
        assert_eq!(stdout_shown + stderr_shown + tail_shown.len(), 8_192);
        assert_eq!(
            mixed_view["verification"]["outputTailDisplayOmittedBytes"],
            10_000 - 3_596
        );
        assert!(mixed_view.to_string().len() <= super::super::MAX_RESULT);
    }
}
