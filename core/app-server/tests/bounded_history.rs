use areal_engine::{
    Engine, Limits,
    model::{Message, Model, ModelEvent, ModelStream, ReasoningKind},
};
use async_trait::async_trait;
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, sync::Arc, time::Duration};
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, tungstenite::Message as Wire};
use tokio_util::sync::CancellationToken;

struct IdleModel;
#[async_trait]
impl Model for IdleModel {
    fn name(&self) -> &str {
        "bounded-history-fixture"
    }
    async fn stream(&self, _: Vec<Message>) -> anyhow::Result<ModelStream> {
        Ok(Box::pin(futures_util::stream::empty()))
    }
}
type Socket = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;
struct Running {
    engine: Arc<Engine>,
    url: String,
    socket: Socket,
    stop: CancellationToken,
    server: tokio::task::JoinHandle<anyhow::Result<()>>,
}
impl Running {
    async fn open(path: &std::path::Path) -> Self {
        let engine = Engine::open(path, Arc::new(IdleModel), Limits::default()).unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let stop = CancellationToken::new();
        let server = tokio::spawn(areal_app_server::serve(
            listener,
            engine.clone(),
            stop.clone(),
        ));
        let url = format!("ws://{addr}");
        let (socket, _) = tokio_tungstenite::connect_async(&url).await.unwrap();
        let mut running = Self {
            engine,
            url,
            socket,
            stop,
            server,
        };
        let initialized = running
            .call(
                "initialize",
                json!({"clientInfo":{"name":"bounded-test","version":"1"}}),
                None,
            )
            .await;
        assert!(initialized.get("error").is_none(), "{initialized}");
        running
            .socket
            .send(Wire::Text(
                json!({"method":"initialized"}).to_string().into(),
            ))
            .await
            .unwrap();
        running
    }
    async fn call(&mut self, method: &str, params: Value, budget: Option<usize>) -> Value {
        let id = "bounded-history-rpc-请求-\\\"".repeat(12);
        self.socket
            .send(Wire::Text(
                json!({"id":id,"method":method,"params":params})
                    .to_string()
                    .into(),
            ))
            .await
            .unwrap();
        loop {
            let wire = tokio::time::timeout(Duration::from_secs(10), self.socket.next())
                .await
                .unwrap()
                .unwrap()
                .unwrap();
            let text = wire.to_text().unwrap();
            let reply: Value = serde_json::from_str(text).unwrap();
            if reply["id"] != id {
                continue;
            }
            if let Some(max) = budget {
                assert!(
                    text.len() <= max,
                    "whole RPC response {} > {}",
                    text.len(),
                    max
                );
            }
            if let Some(result) = reply.get("result")
                && matches!(
                    method,
                    "areal/thread/observe" | "thread/resume" | "areal/conversation/history"
                )
            {
                static SCHEMAS: std::sync::OnceLock<BTreeMap<String, jsonschema::Validator>> =
                    std::sync::OnceLock::new();
                let schemas = SCHEMAS.get_or_init(|| {
                    let schema: Value =
                        serde_json::from_str(include_str!("../../../schemas/areal-core-v1.json"))
                            .unwrap();
                    [
                        "areal/thread/observe",
                        "thread/resume",
                        "areal/conversation/history",
                    ]
                    .into_iter()
                    .map(|name| {
                        (
                            name.into(),
                            jsonschema::validator_for(&schema["responses"][name]).unwrap(),
                        )
                    })
                    .collect()
                });
                let errors: Vec<_> = schemas[method]
                    .iter_errors(result)
                    .map(|error| error.instance_path.to_string())
                    .collect();
                assert!(
                    errors.is_empty(),
                    "{method} response violates published schema at {errors:?}"
                );
            }
            return reply;
        }
    }
    async fn close(mut self) {
        self.socket.close(None).await.unwrap();
        self.stop.cancel();
        self.server.await.unwrap().unwrap();
        self.engine.shutdown().await;
        // HTTP listener 退出不代表升级后的 WebSocket 已释放 Core；重开目录前等连接所有者退出。
        tokio::time::timeout(Duration::from_secs(5), async {
            while Arc::strong_count(&self.engine) > 1 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("WebSocket owners must release Core before reopening its store");
    }
}

fn turn(n: usize, text: String) -> Value {
    json!({"id":format!("turn-{n}"),"status":"completed","items":[
        {"id":format!("user-{n}"),"type":"userMessage","content":[{"type":"text","text":format!("question {n}")}]},
        {"id":format!("answer-{n}"),"type":"agentMessage","text":text}
    ]})
}

#[tokio::test]
async fn conversation_first_page_of_long_history_preserves_messages_and_budget() {
    let directory = tempfile::tempdir().unwrap();
    let engine = Engine::open(directory.path(), Arc::new(IdleModel), Limits::default()).unwrap();
    let thread = engine.create("/bounded-fixture".into()).await.unwrap();
    engine.shutdown().await;
    drop(engine);
    let path = directory.path().join(format!("{}.json", thread.id));
    let mut record: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    let turns: Vec<_> = (0..1500)
        .map(|n| {
            turn(
                n,
                format!("actual answer {n} {}", "long history ".repeat(640)),
            )
        })
        .collect();
    record["thread"]["turns"] = json!(turns);
    std::fs::write(&path, serde_json::to_vec(&record).unwrap()).unwrap();
    let mut running = Running::open(directory.path()).await;
    // 先编译测试端 schema；不能把断言框架初始化算进目标会话读取。
    let empty = running
        .engine
        .create("/bounded-fixture".into())
        .await
        .unwrap();
    running
        .call(
            "areal/thread/observe",
            json!({"threadId":empty.id,"mode":"conversation","maxBytes":131072}),
            Some(131072),
        )
        .await;
    for sample in 0..5 {
        let started = std::time::Instant::now();
        let reply = running
            .call(
                "areal/thread/observe",
                json!({"threadId":thread.id,"mode":"conversation","maxBytes":131072}),
                Some(131072),
            )
            .await;
        let elapsed = started.elapsed().as_secs_f64() * 1000.0;
        assert!(reply.get("error").is_none(), "{reply}");
        let result = &reply["result"];
        let latest = result["thread"]["turns"]
            .as_array()
            .unwrap()
            .last()
            .unwrap();
        assert_eq!(latest["id"], "turn-1499");
        assert_eq!(latest["items"][0]["content"][0]["text"], "question 1499");
        assert!(
            latest["items"][1]["text"]
                .as_str()
                .unwrap()
                .starts_with("actual answer 1499 ")
        );
        assert_eq!(result["history"]["complete"], false);
        assert!(result["history"]["nextCursor"].is_string());
        eprintln!("conversation_first_page sample={sample} elapsed_ms={elapsed:.2}");
    }
    running.close().await;
}

async fn fixture(path: &std::path::Path, archived: bool) -> (String, Vec<Value>) {
    let engine = Engine::open(path, Arc::new(IdleModel), Limits::default()).unwrap();
    let thread = engine.create("/bounded-fixture".into()).await.unwrap();
    engine.shutdown().await;
    drop(engine);
    let record_path = path.join(format!("{}.json", thread.id));
    let mut record: Value = serde_json::from_slice(&std::fs::read(&record_path).unwrap()).unwrap();
    let turns: Vec<Value> = (0..30)
        .map(|n| {
            turn(
                n,
                if n == 29 {
                    "引号\"反斜线\\\n🦀".repeat(20000)
                } else {
                    format!("answer {n} ").repeat(160)
                },
            )
        })
        .collect();
    std::fs::create_dir_all(path.join("history")).unwrap();
    let mut previous = Value::Null;
    for end in [10, 20] {
        let segment = json!({"version":1,"previous":previous,"turns":turns[end-10..end]});
        let bytes = serde_json::to_vec(&segment).unwrap();
        let head = format!("{:x}", Sha256::digest(&bytes));
        std::fs::write(path.join("history").join(&head), &bytes).unwrap();
        previous = json!({"head":head,"throughItemId":format!("answer-{}",end-1),"completedTurns":end,"items":end*2,"bytes":bytes.len()});
    }
    record["thread"]["turns"] = json!(turns[20..]);
    record["thread"]["historyArchive"] = previous;
    record["thread"]["desktop"] =
        serde_json::to_value(areal_protocol::desktop::DesktopState::default()).unwrap();
    record["thread"]["desktop"]["archived"] = json!(archived);
    record["thread"]["desktop"]["configuration"]["options"]["appendInstructions"] =
        json!("metadata".repeat(400));
    record["thread"]["desktop"]["receipts"] = json!([{"identity":"owner","requestId":"old","method":"areal/turn/submit","digest":"fixture","result":{"escaped":"\"\\\n".repeat(800)}}]);
    record["thread"]["desktop"]["queue"] = json!({"revision":1,"paused":true,"pauseReason":null,"items":[{
        "id":"settled-queue-item","input":[{"type":"text","text":"retained queue metadata".repeat(16)}],
        "configuration":record["thread"]["desktop"]["configuration"],"submittedBy":"owner","status":"completed","turnId":"turn-0"
    }]});
    record["thread"]["desktop"]["interactions"] = json!([{
        "requestId":"settled-interaction","threadId":thread.id,"turnId":"turn-0","callId":"call","kind":"question","status":"completed","expiresAt":0,
        "questions":[],"tool":null,"generation":null,"effectivePermissions":null,"effectiveArguments":{"evidence":"\\\"\n".repeat(100)},"argumentsDigest":null,"response":null
    }]);
    std::fs::write(record_path, serde_json::to_vec(&record).unwrap()).unwrap();
    (thread.id, turns)
}
fn item_map(turns: &[Value]) -> BTreeMap<String, Value> {
    turns
        .iter()
        .flat_map(|t| t["items"].as_array().unwrap())
        .map(|i| {
            (
                i["id"].as_str().unwrap().into(),
                serde_json::to_value(
                    serde_json::from_value::<areal_protocol::Item>(i.clone()).unwrap(),
                )
                .unwrap(),
            )
        })
        .collect()
}

#[tokio::test]
async fn bounded_observation_and_own_history_reassemble_escaped_oversize_across_segments_and_archive()
 {
    for archived in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let (id, mut original) = fixture(dir.path(), archived).await;
        original[28]["status"] = json!("interrupted");
        original[28]["interruption"] = json!("userPause");
        original[29]["status"] = json!("interrupted");
        original[29]["interruption"] = json!("coreRecovery");
        original[29]["continuedFromTurnId"] = json!("turn-28");
        let record_path = dir.path().join(format!("{id}.json"));
        let mut record: Value =
            serde_json::from_slice(&std::fs::read(&record_path).unwrap()).unwrap();
        record["thread"]["turns"] = json!(original[20..]);
        std::fs::write(record_path, serde_json::to_vec(&record).unwrap()).unwrap();
        let assert_turn_metadata = |projected: &Value| {
            let source = original
                .iter()
                .find(|turn| turn["id"] == projected["id"])
                .unwrap();
            for field in ["interruption", "continuedFromTurnId"] {
                assert_eq!(
                    projected[field], source[field],
                    "{} loses {field}",
                    projected["id"]
                );
            }
        };
        let expected = item_map(&original);
        let mut running = Running::open(dir.path()).await;
        let max = 16 * 1024;
        let oldest = std::fs::read_dir(dir.path().join("history"))
            .unwrap()
            .map(|e| e.unwrap().path())
            .find(|path| {
                let value: Value = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
                value["previous"].is_null()
            })
            .unwrap();
        let hidden = oldest.with_extension("temporarily-unavailable");
        std::fs::rename(&oldest, &hidden).unwrap();
        let reply = running
            .call(
                "areal/thread/observe",
                json!({"threadId":id,"mode":"bounded","maxBytes":max}),
                Some(max),
            )
            .await;
        std::fs::rename(hidden, oldest).unwrap();
        assert!(
            reply.get("error").is_none(),
            "bounded observation must succeed: {reply}"
        );
        assert_eq!(reply["result"]["thread"]["desktop"]["receipts"], json!([]));
        assert_eq!(reply["result"]["ownership"]["kind"], "ordinary");
        let result = &reply["result"];
        for turn in result["thread"]["turns"].as_array().unwrap() {
            assert_turn_metadata(turn);
        }
        assert_eq!(
            result["thread"]["desktop"]["queue"]["items"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        assert_eq!(
            result["thread"]["desktop"]["interactions"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        let mut ordered_ids: Vec<String> = result["thread"]["turns"]
            .as_array()
            .unwrap()
            .iter()
            .flat_map(|t| t["items"].as_array().unwrap())
            .map(|i| i["id"].as_str().unwrap().into())
            .collect();
        let mut found: BTreeMap<String, Value> = BTreeMap::new();
        let mut deferred = Vec::new();
        for item in result["thread"]["turns"]
            .as_array()
            .unwrap()
            .iter()
            .flat_map(|t| t["items"].as_array().unwrap())
        {
            if item["type"] == "historyDeferred" {
                deferred.push(item.clone());
            } else {
                assert!(
                    found
                        .insert(item["id"].as_str().unwrap().into(), item.clone())
                        .is_none()
                );
            }
        }
        assert!(
            !deferred.is_empty(),
            "oversize latest item must have an ordered typed placeholder"
        );
        for item in deferred {
            let mut cursor = item["cursor"].as_str().unwrap().to_owned();
            let mut text = String::new();
            loop {
                let page = running
                    .call(
                        "areal/conversation/history",
                        json!({"threadId":id,"view":"own","cursor":cursor,"maxBytes":max}),
                        Some(max),
                    )
                    .await;
                assert!(page.get("error").is_none(), "{page}");
                let entry = &page["result"]["data"][0];
                assert_eq!(entry["fragment"]["version"], item["version"]);
                assert_eq!(
                    entry["fragment"]["offsetUtf8"].as_u64().unwrap() as usize,
                    text.len()
                );
                text.push_str(entry["fragment"]["text"].as_str().unwrap());
                if text.len() == entry["fragment"]["totalBytes"].as_u64().unwrap() as usize {
                    break;
                }
                cursor = page["result"]["nextCursor"].as_str().unwrap().into();
            }
            let entry: Value = serde_json::from_str(&text).unwrap();
            assert_turn_metadata(&entry["turn"]);
            assert!(
                found
                    .insert(item["id"].as_str().unwrap().into(), entry["item"].clone())
                    .is_none()
            );
        }
        let mut cursor = result["history"]["nextCursor"].as_str().map(str::to_owned);
        while let Some(next) = cursor {
            let page = running
                .call(
                    "areal/conversation/history",
                    json!({"threadId":id,"view":"own","cursor":next,"maxBytes":max}),
                    Some(max),
                )
                .await;
            assert!(page.get("error").is_none(), "{page}");
            let mut older_ids: Vec<String> = page["result"]["data"]
                .as_array()
                .unwrap()
                .iter()
                .map(|e| e["sourceItemId"].as_str().unwrap().into())
                .collect();
            older_ids.extend(ordered_ids);
            ordered_ids = older_ids;
            let mut last_turn = Value::Null;
            for entry in page["result"]["data"].as_array().unwrap() {
                if entry["sourceTurnId"] != last_turn {
                    assert_turn_metadata(&entry["turn"]);
                    last_turn = entry["sourceTurnId"].clone();
                } else {
                    assert_eq!(
                        entry["turn"],
                        json!({"id":last_turn,"status":entry["sourceTurnStatus"]})
                    );
                }
                assert!(
                    entry.get("fragment").is_none(),
                    "ordinary small older items fit page"
                );
                assert!(
                    found
                        .insert(
                            entry["sourceItemId"].as_str().unwrap().into(),
                            entry["item"].clone()
                        )
                        .is_none(),
                    "duplicated item"
                );
            }
            cursor = page["result"]["nextCursor"].as_str().map(str::to_owned);
        }
        assert_eq!(
            found.keys().collect::<Vec<_>>(),
            expected.keys().collect::<Vec<_>>()
        );
        let original_ids: Vec<String> = original
            .iter()
            .flat_map(|t| t["items"].as_array().unwrap())
            .map(|i| i["id"].as_str().unwrap().into())
            .collect();
        assert_eq!(ordered_ids, original_ids);
        for (id, item) in &expected {
            assert!(found[id] == *item, "item content differs for {id}");
        }
        running.close().await;
    }
}

#[tokio::test]
async fn own_history_keeps_repeated_turn_configuration_and_trace_once_per_page() {
    for archived in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let (id, _) = fixture(dir.path(), archived).await;
        let path = dir.path().join(format!("{id}.json"));
        let mut record: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        let mut configuration = record["thread"]["desktop"]["configuration"].clone();
        configuration["options"]["appendInstructions"] = json!("configuration".repeat(1000));
        let trace = json!({"activities":[{"id":"request","kind":"model","label":"trace".repeat(2000),"startedAtMs":1,"status":"completed"}]});
        let turns: Vec<_> = (0..2).map(|n| {
            let mut value = turn(n, "answer".repeat(160));
            for item in 2..12 {
                value["items"].as_array_mut().unwrap().push(json!({"id":format!("item-{n}-{item}"),"type":"agentMessage","text":"message".repeat(140)}));
            }
            value["configuration"] = configuration.clone();
            value["trace"] = trace.clone();
            value
        }).collect();
        record["thread"]["turns"] = json!(turns);
        record["thread"]["historyArchive"] = Value::Null;
        std::fs::write(&path, serde_json::to_vec(&record).unwrap()).unwrap();
        let mut running = Running::open(dir.path()).await;
        let max = 96 * 1024;
        let reply = running
            .call(
                "areal/conversation/history",
                json!({"threadId":id,"view":"own","maxBytes":max}),
                Some(max),
            )
            .await;
        assert!(reply.get("error").is_none(), "{reply}");
        assert_eq!(
            reply["result"]["complete"], true,
            "ordinary items and one copy of each turn's metadata fit"
        );
        let entries = reply["result"]["data"].as_array().unwrap();
        assert_eq!(entries.len(), 24);
        for group in entries.chunks(12) {
            assert_eq!(group[0]["turn"]["configuration"], configuration);
            assert_eq!(
                group[0]["turn"]["trace"]["activities"][0]["label"],
                trace["activities"][0]["label"]
            );
            for entry in &group[1..] {
                assert_eq!(
                    entry["turn"],
                    json!({"id":group[0]["sourceTurnId"],"status":"completed"})
                );
            }
        }
        assert_eq!(
            item_map(&turns),
            entries
                .iter()
                .map(|entry| (
                    entry["sourceItemId"].as_str().unwrap().to_owned(),
                    entry["item"].clone()
                ))
                .collect()
        );
        running.close().await;
    }
}

#[tokio::test]
async fn bounded_pages_prefer_whole_turns_and_preserve_oversized_turn_progress() {
    let dir = tempfile::tempdir().unwrap();
    let (id, _) = fixture(dir.path(), false).await;
    let path = dir.path().join(format!("{id}.json"));
    let mut record: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    let mut older = turn(0, "a".repeat(4000));
    older["items"][0]["content"][0]["text"] = json!("q".repeat(8000));
    record["thread"]["turns"] = json!([older, turn(1, "a".repeat(1000))]);
    record["thread"]["historyArchive"] = Value::Null;
    record["thread"]["desktop"] =
        serde_json::to_value(areal_protocol::desktop::DesktopState::default()).unwrap();
    std::fs::write(&path, serde_json::to_vec(&record).unwrap()).unwrap();
    let mut running = Running::open(dir.path()).await;
    for (method, max) in [
        ("areal/conversation/history", 11000),
        ("areal/thread/observe", 16000),
    ] {
        let params = if method == "areal/thread/observe" {
            json!({"threadId":id,"mode":"bounded","maxBytes":max})
        } else {
            json!({"threadId":id,"view":"own","maxBytes":max})
        };
        let reply = running.call(method, params, Some(max)).await;
        assert!(reply.get("error").is_none(), "{reply}");
        let result = &reply["result"];
        let cursor = if method == "areal/thread/observe" {
            let turns = result["thread"]["turns"].as_array().unwrap();
            assert_eq!(
                turns.len(),
                1,
                "do not include the older answer without its prompt"
            );
            assert_eq!(turns[0]["id"], "turn-1");
            &result["history"]["nextCursor"]
        } else {
            let entries = result["data"].as_array().unwrap();
            assert_eq!(
                entries.len(),
                2,
                "do not include the older answer without its prompt"
            );
            assert_eq!(entries[0]["sourceItemId"], "user-1");
            &result["nextCursor"]
        };
        assert!(cursor.is_string());
        let mut next = cursor.clone();
        let mut recovered = Vec::new();
        loop {
            let page = running
                .call(
                    "areal/conversation/history",
                    json!({"threadId":id,"view":"own","cursor":next,"maxBytes":11000}),
                    Some(11000),
                )
                .await;
            assert!(page.get("error").is_none(), "{page}");
            let mut items: Vec<_> = page["result"]["data"]
                .as_array()
                .unwrap()
                .iter()
                .map(|entry| entry["sourceItemId"].clone())
                .collect();
            items.extend(recovered);
            recovered = items;
            next = page["result"]["nextCursor"].clone();
            if next.is_null() {
                break;
            }
        }
        assert_eq!(recovered, vec![json!("user-0"), json!("answer-0")]);
    }
    running.close().await;
}

#[tokio::test]
async fn conversation_observation_keeps_basic_messages_independent_of_tool_body_size() {
    for archived in [false, true] {
        for body_size in [20_000, 80_000, 8] {
            let dir = tempfile::tempdir().unwrap();
            let (id, _) = fixture(dir.path(), archived).await;
            let path = dir.path().join(format!("{id}.json"));
            let mut record: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
            let turns: Vec<_> = (0..3).map(|n| {
                let mut value = turn(n, format!("answer {n}"));
                let tools = (0..8).map(|k| json!({
                    "id":format!("tool-{n}-{k}"),"type":"dynamicToolCall","tool":if k == 0 {"run_command"} else {"shell"},
                    "arguments":{"command":"echo fixture"},"status":"completed","success":true,
                    "callId":format!("call-{n}-{k}"),"execution":{"runtimeEpoch":"fixture","scopeId":"fixture","operationId":"fixture","outcome":"succeeded"},
                    "contentItems":[{"type":"text","text":if k == 0 {json!({"processId":format!("p-{n}"),"state":"exited","commandStatus":"succeeded","outputReadComplete":true,"stdout":"x".repeat(body_size),"stderr":""}).to_string()} else {"x".repeat(body_size)}}]
                }));
                value["items"].as_array_mut().unwrap().splice(1..1, tools);
                value["items"].as_array_mut().unwrap().insert(2, json!({"id":format!("opaque-{n}"),"type":"modelContext","value":"opaque".repeat(20000)}));
                value
            }).collect();
            record["thread"]["turns"] = json!(turns);
            record["thread"]["historyArchive"] = Value::Null;
            std::fs::write(&path, serde_json::to_vec(&record).unwrap()).unwrap();
            let mut running = Running::open(dir.path()).await;
            if body_size == 20_000 {
                let legacy = running
                    .call(
                        "areal/thread/observe",
                        json!({
                            "threadId":id,"mode":"bounded","maxBytes":65536
                        }),
                        Some(65536),
                    )
                    .await;
                assert_eq!(
                    legacy["result"]["history"]["complete"], false,
                    "the control keeps basic messages fixed while tool bodies exhaust the legacy budget"
                );
            }
            let reply = running
                .call(
                    "areal/thread/observe",
                    json!({
                        "threadId":id,"mode":"conversation","maxBytes":65536
                    }),
                    Some(65536),
                )
                .await;
            assert!(reply.get("error").is_none(), "{reply}");
            assert_eq!(reply["result"]["history"]["complete"], true);
            let observed = reply["result"]["thread"]["turns"].as_array().unwrap();
            assert_eq!(observed.len(), 3);
            for (n, value) in observed.iter().enumerate() {
                let items = value["items"].as_array().unwrap();
                assert_eq!(items.first().unwrap()["id"], format!("user-{n}"));
                assert_eq!(items.last().unwrap()["text"], format!("answer {n}"));
                assert_eq!(
                    items.len(),
                    10,
                    "provider context is not conversation content"
                );
                assert!(
                    items[1..9]
                        .iter()
                        .all(|item| item["type"] == "historyDeferred")
                );
                let preview = &items[1]["preview"];
                assert_eq!(preview["tool"], "run_command");
                let status: Value =
                    serde_json::from_str(preview["contentItems"][0]["text"].as_str().unwrap())
                        .unwrap();
                assert_eq!(status["commandStatus"], "succeeded");
                assert!(status.get("stdout").is_none());
                for detail in &items[2..9] {
                    assert_eq!(detail["preview"]["tool"], "shell");
                    assert_eq!(detail["preview"]["arguments"]["command"], "echo fixture");
                    assert!(detail["preview"]["contentItems"].is_null());
                    assert!(serde_json::to_vec(&detail["preview"]).unwrap().len() < 1024);
                }
            }
            let detail = running.call("areal/conversation/history", json!({
                "threadId":id,"view":"own","cursor":observed[0]["items"][1]["cursor"],"maxBytes":1048576
            }), Some(1048576)).await;
            let fragment = detail["result"]["data"][0]["fragment"]["text"]
                .as_str()
                .unwrap();
            let restored: Value = serde_json::from_str(fragment).unwrap();
            assert_eq!(restored["item"], item_map(&turns)["tool-0-0"]);
            running.close().await;
        }
    }
}

#[tokio::test]
async fn bounded_mode_is_negotiated_and_rejects_metadata_that_cannot_fit() {
    let dir = tempfile::tempdir().unwrap();
    let (id, _) = fixture(dir.path(), false).await;
    let mut running = Running::open(dir.path()).await;
    let capabilities = running.call("areal/capabilities", json!({}), None).await;
    assert_eq!(
        capabilities["result"]["features"]["boundedObservation"],
        true
    );
    assert_eq!(capabilities["result"]["features"]["boundedHistory"], true);
    let small = running
        .call(
            "areal/thread/observe",
            json!({"threadId":id,"mode":"bounded","maxBytes":2048}),
            None,
        )
        .await;
    assert_eq!(small["error"]["data"]["reason"], "HISTORY_BUDGET_TOO_SMALL");
    let legacy = running
        .call("areal/thread/observe", json!({"threadId":id}), None)
        .await;
    assert!(legacy.get("error").is_none());
    assert_eq!(
        legacy["result"]["thread"]["turns"]
            .as_array()
            .unwrap()
            .len(),
        30
    );
    running.close().await;
}

#[tokio::test]
async fn conversation_read_survives_tool_replacement_larger_than_its_page() {
    const BUDGET: usize = 128 * 1024;
    let directory = tempfile::tempdir().unwrap();
    let (id, _) = fixture(directory.path(), false).await;
    let mut running = Running::open(directory.path()).await;
    let observe = |mode| json!({"threadId":id,"mode":mode,"maxBytes":BUDGET});
    let initial = running
        .call(
            "areal/thread/observe",
            observe("conversation"),
            Some(BUDGET),
        )
        .await;
    assert!(initial["result"]["thread"].get("dynamicTools").is_none());
    assert!(
        initial["result"]["thread"]
            .get("deferredDynamicToolCount")
            .is_none()
    );
    let history = initial["result"]["thread"]["turns"].clone();
    assert!(history.as_array().is_some_and(|turns| !turns.is_empty()));
    let definitions: Vec<_> = (0..20).map(|i| json!({"name":format!("lookup_{i}"),"description":"x".repeat(7000),"inputSchema":{"type":"object"}})).collect();
    assert!(serde_json::to_vec(&definitions).unwrap().len() > BUDGET);
    let set = |rev: u64, tools: &[Value]| json!({"threadId":id,"expectedToolsetRevision":rev,"dynamicTools":tools});
    let updated = running
        .call("areal/thread/tools/set", set(0, &definitions), None)
        .await;
    assert_eq!(updated["result"]["toolsetRevision"], 1, "{updated}");
    let display = running
        .call(
            "areal/thread/observe",
            observe("conversation"),
            Some(BUDGET),
        )
        .await;
    let check_display = |snapshot: &Value| {
        let thread = &snapshot["thread"];
        assert_eq!(thread["id"], id);
        assert_eq!(thread["toolsetRevision"], 1);
        assert_eq!(thread["deferredDynamicToolCount"], definitions.len());
        assert!(thread.get("dynamicTools").is_none());
        let last = thread["turns"].as_array().unwrap().last().unwrap();
        assert_eq!(last["id"], "turn-29");
        assert_eq!(last["items"][0]["content"][0]["text"], "question 29");
    };
    check_display(&display["result"]);
    assert_eq!(display["result"]["thread"]["turns"], history);
    let get_display = |max_bytes| json!({"threadId":id,"mode":"conversation","maxBytes":max_bytes});
    let mut roomy = running
        .call(
            "areal/thread/observe",
            get_display(4 * BUDGET),
            Some(4 * BUDGET),
        )
        .await;
    assert_eq!(
        roomy["result"]["thread"]["dynamicTools"],
        json!(definitions)
    );
    assert!(
        roomy["result"]["thread"]
            .get("deferredDynamicToolCount")
            .is_none()
    );
    // 元数据本身恰好能放下，但没有余量显示必需的会话条目。
    roomy["result"]["thread"]["turns"] = json!([]);
    roomy["result"].as_object_mut().unwrap().remove("history");
    let narrow = serde_json::to_vec(&roomy).unwrap().len() + 64;
    let constrained = running
        .call("areal/thread/observe", get_display(narrow), Some(narrow))
        .await;
    check_display(&constrained["result"]);
    let bounded = running
        .call("areal/thread/observe", observe("bounded"), Some(BUDGET))
        .await;
    assert_eq!(
        bounded["error"]["data"]["reason"],
        "HISTORY_BUDGET_TOO_SMALL"
    );
    let full = running
        .call("thread/read", json!({"threadId":id}), None)
        .await;
    assert_eq!(full["result"]["thread"]["dynamicTools"], json!(definitions));
    running.close().await;

    let saved = areal_engine::PersistedConversation::read(
        &directory.path().canonicalize().unwrap(),
        std::path::Path::new("/bounded-fixture"),
        &id,
    )
    .unwrap();
    check_display(&saved.snapshot(BUDGET).unwrap());
    assert_eq!(json!(saved.thread().dynamic_tools), json!(definitions));
    let mut running = Running::open(directory.path()).await;
    let resumed = running
        .call("thread/resume", json!({"threadId":id}), None)
        .await;
    assert_eq!(
        resumed["result"]["thread"]["dynamicTools"],
        json!(definitions)
    );
    let small = [json!({"name":"short","description":"Lookup","inputSchema":{"type":"object"}})];
    for (revision, tools) in [(2, small.as_slice()), (3, &[][..])] {
        let result = running
            .call("areal/thread/tools/set", set(revision - 1, tools), None)
            .await;
        assert_eq!(result["result"]["toolsetRevision"], revision, "{result}");
        let result = running
            .call(
                "areal/thread/observe",
                observe("conversation"),
                Some(BUDGET),
            )
            .await;
        let thread = &result["result"]["thread"];
        assert_eq!(thread["toolsetRevision"], revision);
        assert!(thread.get("deferredDynamicToolCount").is_none());
        assert_eq!(
            thread.get("dynamicTools"),
            (!tools.is_empty()).then(|| json!(tools)).as_ref()
        );
    }
    running.close().await;
}

#[tokio::test]
async fn own_cursor_survives_append_and_compaction_but_real_suffix_edit_resets() {
    let dir = tempfile::tempdir().unwrap();
    let (id, _) = fixture(dir.path(), false).await;
    let mut running = Running::open(dir.path()).await;
    let observed = running
        .call(
            "areal/thread/observe",
            json!({"threadId":id,"mode":"bounded","maxBytes":16384}),
            Some(16384),
        )
        .await;
    let cursor = observed["result"]["history"]["nextCursor"]
        .as_str()
        .expect("bounded page has an older cursor")
        .to_owned();
    let foreign = running
        .engine
        .own_history("different-principal", &id, Some(cursor.clone()), 16384)
        .await
        .unwrap_err();
    assert!(matches!(
        foreign,
        areal_engine::Error::HistoryRead {
            reason: "HISTORY_CURSOR_STALE",
            ..
        }
    ));
    running.close().await;
    let path = dir.path().join(format!("{id}.json"));
    let mut record: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    let hot = record["thread"]["turns"].as_array().unwrap().clone();
    let segment =
        json!({"version":1,"previous":record["thread"]["historyArchive"],"turns":hot[..5]});
    let bytes = serde_json::to_vec(&segment).unwrap();
    let head = format!("{:x}", Sha256::digest(&bytes));
    std::fs::write(dir.path().join("history").join(&head), &bytes).unwrap();
    record["thread"]["historyArchive"] = json!({"head":head,"throughItemId":"answer-24","completedTurns":25,"items":50,"bytes":bytes.len()});
    record["thread"]["turns"] = json!(hot[5..]);
    record["thread"]["turns"]
        .as_array_mut()
        .unwrap()
        .push(turn(30, "appended".into()));
    std::fs::write(&path, serde_json::to_vec(&record).unwrap()).unwrap();
    let mut running = Running::open(dir.path()).await;
    let old_page = running
        .call(
            "areal/conversation/history",
            json!({"threadId":id,"view":"own","cursor":cursor,"maxBytes":16384}),
            Some(16384),
        )
        .await;
    assert!(
        old_page.get("error").is_none(),
        "append and archive movement preserve cursor: {old_page}"
    );
    let latest = running
        .call(
            "areal/thread/observe",
            json!({"threadId":id,"mode":"bounded","maxBytes":16384}),
            Some(16384),
        )
        .await;
    let latest_cursor = latest["result"]["history"]["nextCursor"]
        .as_str()
        .unwrap()
        .to_owned();
    let revision = latest["result"]["thread"]["desktop"]["configuration"]["revision"]
        .as_u64()
        .unwrap();
    running.engine.submit_turn("trusted-embedded-host".into(), serde_json::from_value(json!({
        "requestId":"edit-last","threadId":id,"expectedConfigRevision":revision,
        "intent":{"type":"edit","expectedTurnId":"turn-30","itemId":"user-30","input":[{"type":"text","text":"edited"}]}
    })).unwrap()).await.unwrap();
    let stale = running
        .call(
            "areal/conversation/history",
            json!({"threadId":id,"view":"own","cursor":latest_cursor,"maxBytes":16384}),
            None,
        )
        .await;
    assert_eq!(stale["error"]["data"]["reason"], "HISTORY_CURSOR_STALE");
    let still_valid = running
        .call(
            "areal/conversation/history",
            json!({"threadId":id,"view":"own","cursor":cursor,"maxBytes":16384}),
            Some(16384),
        )
        .await;
    assert!(
        still_valid.get("error").is_none(),
        "edit confined to newer suffix preserves old window: {still_valid}"
    );
    running.close().await;
}

#[tokio::test]
async fn fragment_rejects_same_id_new_content_and_supplies_restart_cursor() {
    let dir = tempfile::tempdir().unwrap();
    let (id, _) = fixture(dir.path(), false).await;
    let path = dir.path().join(format!("{id}.json"));
    let mut record: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    record["thread"]["turns"]
        .as_array_mut()
        .unwrap()
        .last_mut()
        .unwrap()["items"][1] = json!({
        "id":"answer-29","type":"dynamicToolCall","tool":"run_command","arguments":{"command":"evidence".repeat(20000)},
        "status":"failed","success":false,"contentItems":[],"callId":"original-call",
        "execution":{"runtimeEpoch":"fixture","scopeId":"scope","operationId":"operation","outcome":"unknown","inspection":null,"durationMs":null}
    });
    std::fs::write(&path, serde_json::to_vec(&record).unwrap()).unwrap();
    let mut running = Running::open(dir.path()).await;
    let observed = running
        .call(
            "areal/thread/observe",
            json!({"threadId":id,"mode":"bounded","maxBytes":16384}),
            Some(16384),
        )
        .await;
    let placeholder = observed["result"]["thread"]["turns"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|t| t["items"].as_array().unwrap())
        .find(|i| i["type"] == "historyDeferred")
        .unwrap()
        .clone();
    let first = running
        .call(
            "areal/conversation/history",
            json!({"threadId":id,"view":"own","cursor":placeholder["cursor"],"maxBytes":4096}),
            Some(4096),
        )
        .await;
    let next = first["result"]["nextCursor"].as_str().unwrap().to_owned();
    running
        .engine
        .acknowledge_tool(
            id.clone(),
            "answer-29".into(),
            "Inspected actual outcome".into(),
        )
        .await
        .unwrap();
    let changed = running
        .call(
            "areal/conversation/history",
            json!({"threadId":id,"view":"own","cursor":next,"maxBytes":4096}),
            None,
        )
        .await;
    assert_eq!(changed["error"]["data"]["reason"], "HISTORY_ITEM_CHANGED");
    let restart = changed["error"]["data"]["restartCursor"].as_str().unwrap();
    let first = running
        .call(
            "areal/conversation/history",
            json!({"threadId":id,"view":"own","cursor":restart,"maxBytes":4096}),
            Some(4096),
        )
        .await;
    assert_eq!(first["result"]["data"][0]["fragment"]["offsetUtf8"], 0);
    assert_ne!(
        first["result"]["data"][0]["fragment"]["version"],
        placeholder["version"]
    );
    running.close().await;
}

async fn receive(socket: &mut Socket) -> Value {
    let wire = tokio::time::timeout(Duration::from_secs(5), socket.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    serde_json::from_str(wire.to_text().unwrap()).unwrap()
}
async fn socket_call(
    socket: &mut Socket,
    id: u64,
    method: &str,
    params: Value,
) -> (Value, Vec<Value>) {
    socket
        .send(Wire::Text(
            json!({"id":id,"method":method,"params":params})
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
    let mut events = Vec::new();
    loop {
        let value = receive(socket).await;
        if value["id"] == id {
            return (value, events);
        }
        events.push(value);
    }
}

struct StreamingModel(tokio::sync::Mutex<Option<tokio::sync::mpsc::Receiver<ModelEvent>>>);
#[async_trait]
impl Model for StreamingModel {
    fn name(&self) -> &str {
        "controlled-stream"
    }
    async fn stream(&self, _: Vec<Message>) -> anyhow::Result<ModelStream> {
        let receiver = self.0.lock().await.take().unwrap();
        Ok(Box::pin(futures_util::stream::unfold(
            receiver,
            |mut receiver| async { receiver.recv().await.map(|event| (Ok(event), receiver)) },
        )))
    }
}

#[tokio::test]
async fn bounded_observe_interrupt_delivers_terminal_across_observation_refresh() {
    let dir = tempfile::tempdir().unwrap();
    let (_sender, receiver) = tokio::sync::mpsc::channel(8);
    let model = StreamingModel(tokio::sync::Mutex::new(Some(receiver)));
    let engine = Engine::open(dir.path(), Arc::new(model), Limits::default()).unwrap();
    let thread = engine
        .create("/interrupt-observation".into())
        .await
        .unwrap();
    let turn = engine
        .start(&thread.id, vec![areal_protocol::Input::text("stream")])
        .await
        .unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let stop = CancellationToken::new();
    let server = tokio::spawn(areal_app_server::serve(
        listener,
        engine.clone(),
        stop.clone(),
    ));
    let (mut socket, _) = tokio_tungstenite::connect_async(format!("ws://{address}"))
        .await
        .unwrap();
    let (reply, _) = socket_call(
        &mut socket,
        1,
        "initialize",
        json!({"clientInfo":{"name":"interrupt-observation","version":"1"}}),
    )
    .await;
    assert!(reply.get("error").is_none(), "{reply}");
    socket
        .send(Wire::Text(
            json!({"method":"initialized"}).to_string().into(),
        ))
        .await
        .unwrap();
    let params = json!({"threadId":thread.id,"mode":"conversation","maxBytes":65536});
    let (reply, _) = socket_call(&mut socket, 2, "areal/thread/observe", params.clone()).await;
    assert!(reply.get("error").is_none(), "{reply}");
    let (reply, mut events) = socket_call(
        &mut socket,
        3,
        "turn/interrupt",
        json!({"threadId":thread.id,"turnId":turn.id}),
    )
    .await;
    assert!(reply.get("error").is_none(), "{reply}");
    let (reply, refreshed) = socket_call(&mut socket, 4, "areal/thread/observe", params).await;
    assert!(reply.get("error").is_none(), "{reply}");
    events.extend(refreshed);
    let terminal = loop {
        if let Some(index) = events
            .iter()
            .position(|event| event["method"] == "turn/completed")
        {
            break events.remove(index);
        }
        events.push(receive(&mut socket).await);
    };
    assert_eq!(terminal["params"]["threadId"], thread.id);
    assert_eq!(terminal["params"]["turn"]["id"], turn.id);
    assert_eq!(terminal["params"]["turn"]["status"], "interrupted");
    assert_eq!(
        engine
            .read(&thread.id, true)
            .await
            .unwrap()
            .turns
            .last()
            .unwrap()
            .status,
        areal_protocol::TurnStatus::Interrupted
    );
    socket.close(None).await.unwrap();
    drop(socket);
    engine.shutdown().await;
    stop.cancel();
    server.await.unwrap().unwrap();
}

#[tokio::test]
async fn bounded_observe_during_stream_preserves_baseline_cut_and_subscription_replacement() {
    let dir = tempfile::tempdir().unwrap();
    let (sender, receiver) = tokio::sync::mpsc::channel(8);
    let model = StreamingModel(tokio::sync::Mutex::new(Some(receiver)));
    let engine = Engine::open(dir.path(), Arc::new(model), Limits::default()).unwrap();
    let thread = engine.create("/stream".into()).await.unwrap();
    engine
        .start(&thread.id, vec![areal_protocol::Input::text("stream")])
        .await
        .unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let stop = CancellationToken::new();
    let server = tokio::spawn(areal_app_server::serve(
        listener,
        engine.clone(),
        stop.clone(),
    ));
    let (mut socket, _) = tokio_tungstenite::connect_async(format!("ws://{addr}"))
        .await
        .unwrap();
    socket_call(
        &mut socket,
        1,
        "initialize",
        json!({"clientInfo":{"name":"resume-test","version":"1"}}),
    )
    .await;
    socket
        .send(Wire::Text(
            json!({"method":"initialized"}).to_string().into(),
        ))
        .await
        .unwrap();
    let mut expected = String::new();
    let mut projection = String::new();
    let mut reasoning = String::new();
    let mut summary = String::new();
    for index in 0..32 {
        let text = format!("{index}|");
        expected.push_str(&text);
        sender
            .send(ModelEvent::reasoning(text.clone()))
            .await
            .unwrap();
        sender
            .send(ModelEvent::ReasoningDelta {
                item_id: "response".into(),
                kind: ReasoningKind::Summary,
                index: 1,
                delta: text.clone(),
            })
            .await
            .unwrap();
        sender.send(ModelEvent::TextDelta(text)).await.unwrap();
        let (response, _) = socket_call(
            &mut socket,
            index + 2,
            "areal/thread/observe",
            json!({"threadId":thread.id,"mode":"bounded","maxBytes":16384}),
        )
        .await;
        assert!(response.get("error").is_none(), "{response}");
        reasoning = response["result"]["thread"]["turns"][0]["items"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|item| item["type"] == "reasoning")
            .flat_map(|item| item["content"].as_array().unwrap())
            .map(|text| text.as_str().unwrap())
            .collect();
        summary = response["result"]["thread"]["turns"][0]["items"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|item| item["type"] == "reasoning")
            .flat_map(|item| item["summary"].as_array().unwrap())
            .map(|text| text.as_str().unwrap())
            .collect();
        projection = response["result"]["thread"]["turns"][0]["items"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|item| item["text"].as_str())
            .collect();
    }
    drop(sender);
    loop {
        let event = receive(&mut socket).await;
        if event["method"] == "item/reasoning/summaryTextDelta" {
            summary.push_str(event["params"]["delta"].as_str().unwrap());
        }
        if event["method"] == "item/reasoning/textDelta" {
            reasoning.push_str(event["params"]["delta"].as_str().unwrap());
        }
        if event["method"] == "item/agentMessage/delta" {
            projection.push_str(event["params"]["delta"].as_str().unwrap());
        }
        if event["method"] == "turn/completed" {
            break;
        }
    }
    assert_eq!(projection, expected);
    assert_eq!(reasoning, expected);
    assert_eq!(summary, expected);
    socket.close(None).await.unwrap();
    drop(socket);
    engine.shutdown().await;
    stop.cancel();
    server.await.unwrap().unwrap();
}

#[tokio::test]
async fn bounded_resume_binds_host_without_hydration_and_preserves_subscription_and_legacy() {
    let dir = tempfile::tempdir().unwrap();
    let (id, _) = fixture(dir.path(), false).await;
    let record_path = dir.path().join(format!("{id}.json"));
    let mut record: Value = serde_json::from_slice(&std::fs::read(&record_path).unwrap()).unwrap();
    let tool = serde_json::to_value(areal_protocol::desktop::browser_v1_tool()).unwrap();
    record["thread"]["dynamicTools"] = json!([tool]);
    std::fs::write(record_path, serde_json::to_vec(&record).unwrap()).unwrap();
    let mut running = Running::open(dir.path()).await;
    assert!(
        running
            .engine
            .start(&id, vec![areal_protocol::Input::text("before bind")])
            .await
            .unwrap_err()
            .to_string()
            .contains("connected owner")
    );
    let oldest = std::fs::read_dir(dir.path().join("history"))
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .find(|path| {
            let segment: Value = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
            segment["previous"].is_null()
        })
        .unwrap();
    let hidden = oldest.with_extension("temporarily-unavailable");
    std::fs::rename(&oldest, &hidden).unwrap();
    let max = 32 * 1024;
    let resumed = running
        .call(
            "thread/resume",
            json!({"threadId":id,"mode":"bounded","maxBytes":max}),
            Some(max),
        )
        .await;
    std::fs::rename(hidden, oldest).unwrap();
    assert!(
        resumed.get("error").is_none(),
        "bounded resume must succeed: {resumed}"
    );
    assert_eq!(resumed["result"]["thread"]["dynamicTools"], json!([tool]));
    assert_eq!(
        resumed["result"]["thread"]["desktop"]["receipts"],
        json!([])
    );
    assert_eq!(resumed["result"]["ownership"]["kind"], "ordinary");
    assert_eq!(resumed["result"]["history"]["complete"], false);
    assert!(
        resumed["result"]["thread"]["turns"]
            .as_array()
            .unwrap()
            .iter()
            .flat_map(|turn| turn["items"].as_array().unwrap())
            .any(|item| item["type"] == "historyDeferred")
    );
    let capabilities = running.call("areal/capabilities", json!({}), None).await;
    assert_eq!(capabilities["result"]["features"]["boundedResume"], true);

    let (mut other, _) = tokio_tungstenite::connect_async(&running.url)
        .await
        .unwrap();
    other.send(Wire::Text(json!({"id":1,"method":"initialize","params":{"clientInfo":{"name":"other-host","version":"1"}}}).to_string().into())).await.unwrap();
    let initialized = tokio::time::timeout(Duration::from_secs(5), other.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let initialized: Value = serde_json::from_str(initialized.to_text().unwrap()).unwrap();
    assert!(initialized.get("result").is_some(), "{initialized}");
    other
        .send(Wire::Text(
            json!({"method":"initialized"}).to_string().into(),
        ))
        .await
        .unwrap();
    other.send(Wire::Text(json!({"id":2,"method":"thread/resume","params":{"threadId":id,"mode":"bounded","maxBytes":max}}).to_string().into())).await.unwrap();
    let conflict = tokio::time::timeout(Duration::from_secs(5), other.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let conflict: Value = serde_json::from_str(conflict.to_text().unwrap()).unwrap();
    assert_eq!(conflict["error"]["code"], -32009, "{conflict}");

    let turn = running
        .engine
        .start(&id, vec![areal_protocol::Input::text("after bind")])
        .await
        .unwrap();
    let mut started = false;
    loop {
        let message = tokio::time::timeout(Duration::from_secs(5), running.socket.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        let message: Value = serde_json::from_str(message.to_text().unwrap()).unwrap();
        if message["params"]["threadId"] != id || message["params"]["turn"]["id"] != turn.id {
            continue;
        }
        if message["method"] == "turn/started" {
            started = true;
        }
        if message["method"] == "turn/completed" {
            assert!(started);
            break;
        }
    }
    let legacy = running
        .call("thread/resume", json!({"threadId":id}), None)
        .await;
    assert!(legacy.get("error").is_none(), "{legacy}");
    assert_eq!(
        legacy["result"]["thread"]["turns"]
            .as_array()
            .unwrap()
            .len(),
        31
    );
    assert!(legacy["result"].get("history").is_none());
    other.close(None).await.unwrap();
    running.close().await;
}

#[tokio::test]
async fn conversation_observe_survives_overflowing_live_unsealed_items() {
    const BUDGET: usize = 128 * 1024;
    let dir = tempfile::tempdir().unwrap();
    let (sender, receiver) = tokio::sync::mpsc::channel(8);
    let model = StreamingModel(tokio::sync::Mutex::new(Some(receiver)));
    let engine = Engine::open(dir.path(), Arc::new(model), Limits::default()).unwrap();
    let thread = engine.create("/live-unsealed".into()).await.unwrap();
    engine
        .start(&thread.id, vec![areal_protocol::Input::text("generate")])
        .await
        .unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let stop = CancellationToken::new();
    let server = tokio::spawn(areal_app_server::serve(
        listener,
        engine.clone(),
        stop.clone(),
    ));
    let (mut socket, _) = tokio_tungstenite::connect_async(format!("ws://{addr}"))
        .await
        .unwrap();
    socket_call(
        &mut socket,
        1,
        "initialize",
        json!({"clientInfo":{"name":"live-unsealed-test","version":"1"}}),
    )
    .await;
    socket
        .send(Wire::Text(
            json!({"method":"initialized"}).to_string().into(),
        ))
        .await
        .unwrap();

    // 同一进行中回合内两条未封存条目各自小于 128 KiB，但合集超过 128 KiB 页面预算。
    let reasoning_body = "r".repeat(75 * 1024);
    let reply_body = "a".repeat(80 * 1024);
    sender
        .send(ModelEvent::reasoning(reasoning_body.clone()))
        .await
        .unwrap();
    sender
        .send(ModelEvent::TextDelta(reply_body.clone()))
        .await
        .unwrap();

    // 等待引擎把两条未封存 delta 都写入热状态后再观察。
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    let observed = loop {
        let (response, _) = socket_call(
            &mut socket,
            2,
            "areal/thread/observe",
            json!({"threadId": thread.id, "mode": "conversation", "maxBytes": BUDGET}),
        )
        .await;
        assert!(
            response.get("error").is_none(),
            "areal/thread/observe must not fail with HISTORY_BUDGET_TOO_SMALL while unsealed items exceed budget: {response}"
        );
        let serialized = serde_json::to_vec(&response).unwrap();
        assert!(
            serialized.len() <= BUDGET,
            "response {} > {}",
            serialized.len(),
            BUDGET
        );
        let items = response["result"]["thread"]["turns"][0]["items"]
            .as_array()
            .unwrap();
        if items.iter().any(|item| item["type"] == "historyDeferred") {
            break response;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for live unsealed overflow to materialize: {response}"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    };

    let items = observed["result"]["thread"]["turns"][0]["items"]
        .as_array()
        .unwrap();
    let deferred = items
        .iter()
        .find(|item| item["type"] == "historyDeferred")
        .expect("largest unsealed item should be deferred");
    let mut fragment_cursor = deferred["cursor"].as_str().map(str::to_owned);
    let mut full = String::new();
    let mut seq = 10u64;
    while let Some(cursor) = fragment_cursor {
        let (page, _) = socket_call(
            &mut socket,
            seq,
            "areal/conversation/history",
            json!({"threadId": thread.id, "view": "own", "cursor": cursor, "maxBytes": BUDGET}),
        )
        .await;
        seq += 1;
        assert!(page.get("error").is_none(), "{page}");
        full.push_str(
            page["result"]["data"][0]["fragment"]["text"]
                .as_str()
                .unwrap(),
        );
        fragment_cursor = page["result"]["nextCursor"].as_str().map(str::to_owned);
    }
    let expanded: Value = serde_json::from_str(&full).unwrap();
    assert_eq!(expanded["item"]["text"], reply_body);

    drop(sender);
    loop {
        let event = receive(&mut socket).await;
        if event["method"] == "turn/completed" {
            break;
        }
    }
    socket.close(None).await.unwrap();
    stop.cancel();
    server.await.unwrap().unwrap();
    engine.shutdown().await;
}

#[tokio::test]
async fn conversation_observe_survives_legacy_oversized_interactions_grants_and_empty_active_turn()
{
    let dir = tempfile::tempdir().unwrap();
    let (id, _) = fixture(dir.path(), false).await;
    let record_path = dir.path().join(format!("{id}.json"));
    let mut record: Value = serde_json::from_slice(&std::fs::read(&record_path).unwrap()).unwrap();

    // 复现真实安装版 54c9e17c 同形旧数据：单条过期审批携带双份 ~55 KiB 文件参数（合计 ~115 KiB），
    // 再叠加一条 60 KiB pending 审批、~60 KiB permissionGrants、历史已完成队列项与空活动 Turn 大 trace。
    let expired_payload = json!({"files": [{"path": "book.json", "text": "旧".repeat(18_000)}]});
    let pending_text = format!("首段—{}—末段", "绘".repeat(20_000));
    let pending_payload = json!({"files": [{"path": "objects.json", "text": pending_text}]});
    let runtime_blob = json!({"capabilities": "cap".repeat(1_800)});
    let expires_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs() as i64
        + 600;
    record["thread"]["desktop"]["interactions"] = json!([
        {
            "requestId": "expired-oversize",
            "threadId": id,
            "turnId": "turn-0",
            "callId": "call-expired",
            "kind": "approval",
            "status": "expired",
            "expiresAt": 1,
            "questions": [],
            "tool": "edit_files",
            "generation": null,
            "effectivePermissions": {
                "readOnly": false,
                "rememberAllowed": true,
                "reviewFallback": "unavailable",
                "runtime": runtime_blob,
                "grant": {
                    "key": "a".repeat(64),
                    "tool": "edit_files",
                    "arguments": expired_payload,
                },
            },
            "effectiveArguments": expired_payload,
            "argumentsDigest": "b".repeat(64),
            "response": null,
        },
        {
            "requestId": "pending-oversize",
            "threadId": id,
            "turnId": "turn-active",
            "callId": "call-pending",
            "kind": "approval",
            "status": "pending",
            "expiresAt": expires_at,
            "questions": [],
            "tool": "edit_files",
            "generation": null,
            "effectivePermissions": {
                "readOnly": false,
                "rememberAllowed": true,
                "reviewFallback": "timeout",
                "runtime": runtime_blob,
                "grant": {
                    "key": "c".repeat(64),
                    "tool": "edit_files",
                    "arguments": pending_payload,
                },
            },
            "effectiveArguments": pending_payload,
            "argumentsDigest": "d".repeat(64),
            "response": null,
        },
    ]);
    record["thread"]["desktop"]["permissionGrants"] = json!([
        {
            "key": "e".repeat(64),
            "tool": "edit_files",
            "arguments": {"blob": "g".repeat(60_000)},
        }
    ]);
    record["thread"]["desktop"]["queue"]["items"] = json!([
        {
            "id": "done-q",
            "input": [{"type": "text", "text": "completed".repeat(4_000)}],
            "configuration": record["thread"]["desktop"]["configuration"],
            "submittedBy": "owner",
            "status": "completed",
            "turnId": "turn-0",
        },
        {
            "id": "cancelled-q",
            "input": [{"type": "text", "text": "cancelled".repeat(2_000)}],
            "configuration": record["thread"]["desktop"]["configuration"],
            "submittedBy": "owner",
            "status": "cancelled",
            "turnId": null,
        },
        {
            "id": "active-q",
            "input": [{"type": "text", "text": "still pending"}],
            "configuration": record["thread"]["desktop"]["configuration"],
            "submittedBy": "owner",
            "status": "pending",
            "turnId": null,
        },
    ]);
    let activities: Vec<Value> = (0..80)
        .map(|i| {
            json!({
                "id": format!("act-{i}"),
                "kind": "model",
                "label": format!("model round {i} {}", "x".repeat(300)),
                "startedAtMs": i as i64,
                "status": "completed",
            })
        })
        .collect();
    record["thread"]["turns"]
        .as_array_mut()
        .unwrap()
        .push(json!({
            "id": "turn-active",
            "status": "inProgress",
            "items": [],
            "startedAt": 1,
            "trace": { "startedAtMs": 1, "activities": activities },
            "instructionSnapshot": "s".repeat(40_000),
        }));
    std::fs::write(&record_path, serde_json::to_vec(&record).unwrap()).unwrap();

    // 1. 离线 JSON 回退路径也必须在 128 KiB 内成功，且保持只读不暴露可执行交互。
    let canonical_root = dir.path().canonicalize().unwrap();
    let workspace = std::path::PathBuf::from(record["thread"]["cwd"].as_str().unwrap());
    let persisted =
        areal_engine::PersistedConversation::read(&canonical_root, &workspace, &id).unwrap();
    let offline = persisted.snapshot(131_072).unwrap();
    assert!(serde_json::to_vec(&offline).unwrap().len() <= 131_072);
    assert_eq!(offline["thread"]["desktop"]["interactions"], json!([]));
    assert_eq!(offline["thread"]["desktop"]["permissionGrants"], json!([]));

    // 2. 在线 conversation 观察必须在 128 KiB 预算内成功（含完整 JSON-RPC 外壳）。
    let mut running = Running::open(dir.path()).await;
    let observed = running
        .call(
            "areal/thread/observe",
            json!({"threadId": id, "mode": "conversation", "maxBytes": 131_072}),
            Some(131_072),
        )
        .await;
    assert!(
        observed.get("error").is_none(),
        "conversation observe must survive oversized legacy interactions/grants/empty turn: {observed}"
    );
    let desktop = &observed["result"]["thread"]["desktop"];
    assert_eq!(desktop["permissionGrants"], json!([]));
    let queue_items = desktop["queue"]["items"].as_array().unwrap();
    assert_eq!(queue_items.len(), 1);
    assert_eq!(queue_items[0]["id"], "active-q");
    // Store 重启恢复会将冷启动磁盘上的未决审批结算为 cancelled + hostRestart，conversation 观察必须过滤终态交互。
    let interactions = desktop["interactions"].as_array().unwrap();
    assert_eq!(interactions.len(), 0);
    // 历史权威记录仍保留，可通过 areal/interaction/read 按 16 KiB 分片完整点查与 maxBytes=0 零负载元信息查询。
    let meta_only = running
        .call(
            "areal/interaction/read",
            json!({
                "threadId": id,
                "turnId": "turn-active",
                "requestId": "pending-oversize",
                "offset": 0,
                "maxBytes": 0,
            }),
            None,
        )
        .await;
    assert!(meta_only.get("error").is_none(), "{meta_only}");
    assert_eq!(meta_only["result"]["chunk"], "");
    assert_eq!(meta_only["result"]["interaction"]["status"], "cancelled");
    assert_eq!(
        meta_only["result"]["interaction"]["settlementReason"],
        "hostRestart"
    );
    let expected_version = meta_only["result"]["bodyVersion"]
        .as_str()
        .unwrap()
        .to_owned();
    let expected_total = meta_only["result"]["totalBytes"].as_u64().unwrap() as usize;
    assert!(expected_total > 60_000);

    let mut offset = 0usize;
    let mut assembled = String::new();
    let mut pages = 0usize;
    loop {
        let page = running
            .call(
                "areal/interaction/read",
                json!({
                    "threadId": id,
                    "turnId": "turn-active",
                    "requestId": "pending-oversize",
                    "offset": offset,
                    "maxBytes": 16_384,
                }),
                None,
            )
            .await;
        assert!(page.get("error").is_none(), "{page}");
        let res = &page["result"];
        assert_eq!(res["bodyVersion"], expected_version);
        assert_eq!(res["offsetUtf8"], offset);
        assert_eq!(res["totalBytes"], expected_total);
        let chunk = res["chunk"].as_str().unwrap();
        assert!(chunk.len() <= 16_384);
        assembled.push_str(chunk);
        offset = res["nextOffsetUtf8"].as_u64().unwrap() as usize;
        pages += 1;
        if res["complete"] == true {
            break;
        }
    }
    assert!(pages >= 4);
    assert_eq!(offset, expected_total);
    let parsed: Value = serde_json::from_str(&assembled).unwrap();
    assert_eq!(parsed["effectiveArguments"], pending_payload);
    assert!(parsed["effectivePermissions"].get("grant").is_none());
    assert!(parsed["effectivePermissions"].get("runtime").is_none());

    // 当 offset 指向 3 字节 UTF-8 字符且 maxBytes 过小（1..=2）时必须显式报错，绝不返回空分片死循环。
    let multi_byte_offset = assembled.find('首').expect("multibyte char offset");
    let too_small = running
        .call(
            "areal/interaction/read",
            json!({
                "threadId": id,
                "turnId": "turn-active",
                "requestId": "pending-oversize",
                "offset": multi_byte_offset,
                "maxBytes": 1,
            }),
            None,
        )
        .await;
    assert_eq!(too_small["error"]["code"], -32602, "{too_small}");
    running.close().await;
}

#[tokio::test]
async fn own_history_survives_oversized_long_turn_trace_and_paginates_compacted_archive() {
    let dir = tempfile::tempdir().unwrap();
    let (id, _) = fixture(dir.path(), false).await;
    let path = dir.path().join(format!("{id}.json"));
    let mut record: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();

    // 复现 1,500+ 请求长会话：单轮 trace.activities 超过 1 MiB 页预算，且首条 userMessage 已被压缩归档到 history 段。
    let activities: Vec<Value> = (0..1800)
        .map(|i| {
            json!({
                "id": format!("act-{i}"),
                "kind": if i % 200 == 0 { "compaction" } else { "model" },
                "label": format!("round-{i}-{}", "x".repeat(620)),
                "startedAtMs": 1_797_533_828_000_i64 + i as i64,
                "completedAtMs": 1_797_533_828_010_i64 + i as i64,
                "durationMs": 10,
                "status": "completed",
            })
        })
        .collect();
    let trace = json!({
        "queuedAtMs": 1_797_533_828_000_i64,
        "startedAtMs": 1_797_533_828_001_i64,
        "completedAtMs": 1_797_561_176_775_i64,
        "queueDurationMs": 1,
        "activities": activities,
    });
    assert!(
        serde_json::to_vec(&trace).unwrap().len() > areal_protocol::desktop::MAX_HISTORY_PAGE_BYTES,
        "raw long-turn trace must exceed MAX_HISTORY_PAGE_BYTES to exercise budget guard"
    );

    let mut archived_turn = turn(0, "archived-checkpoint".into());
    archived_turn["id"] = json!("turn-long");
    archived_turn["startedAt"] = json!(1_797_533_828_i64);
    archived_turn["completedAt"] = json!(1_797_561_176_i64);
    archived_turn["durationMs"] = json!(27_348_774_u64);
    archived_turn["trace"] = trace.clone();
    let archived_items = archived_turn["items"].as_array_mut().unwrap();
    archived_items.clear();
    archived_items.push(json!({
        "id": "user-anchor-long",
        "type": "userMessage",
        "content": [{"type": "text", "text": "Fix VPP validation loss divergence"}],
    }));
    for i in 0..320 {
        archived_items.push(json!({
            "id": format!("cold-msg-{i}"),
            "type": "agentMessage",
            "text": format!("step-{i}-{}", "y".repeat(256)),
        }));
    }
    archived_items.push(json!({
        "id": "cold-deferred-msg",
        "type": "agentMessage",
        "text": format!("oversized-summary-{}", "z".repeat(1_200_000)),
    }));
    std::fs::create_dir_all(dir.path().join("history")).unwrap();
    let segment = json!({"version": 1, "previous": null, "turns": [archived_turn]});
    let seg_bytes = serde_json::to_vec(&segment).unwrap();
    let head = format!("{:x}", Sha256::digest(&seg_bytes));
    std::fs::write(dir.path().join("history").join(&head), &seg_bytes).unwrap();

    let mut hot_turn = turn(0, "final-fix-summary".into());
    hot_turn["id"] = json!("turn-long");
    hot_turn["startedAt"] = json!(1_797_533_828_i64);
    hot_turn["completedAt"] = json!(1_797_561_176_i64);
    hot_turn["durationMs"] = json!(27_348_774_u64);
    hot_turn["trace"] = trace;
    let hot_items = hot_turn["items"].as_array_mut().unwrap();
    hot_items.clear();
    for i in 0..80 {
        hot_items.push(json!({
            "id": format!("hot-msg-{i}"),
            "type": "agentMessage",
            "text": format!("hot-{i}-{}", "w".repeat(180)),
        }));
    }
    hot_items.push(json!({
        "id": "final-answer-long",
        "type": "agentMessage",
        "text": "Fixed evaluation_loop.py training mode restoration.",
    }));

    record["thread"]["historyArchive"] = json!({
        "head": head,
        "throughItemId": "cold-deferred-msg",
        "completedTurns": 0,
        "items": 322,
        "bytes": seg_bytes.len(),
    });
    record["thread"]["turns"] = json!([hot_turn]);
    std::fs::write(&path, serde_json::to_vec(&record).unwrap()).unwrap();

    let mut running = Running::open(dir.path()).await;
    let max = areal_protocol::desktop::MAX_HISTORY_PAGE_BYTES;
    let started = std::time::Instant::now();
    let mut cursor: Option<String> = None;
    let mut seen_anchor = false;
    let mut seen_final = false;
    let mut deferred_item: Option<Value> = None;
    let mut snapshot_id: Option<String> = None;
    let mut pages = 0usize;
    loop {
        let reply = running
            .call(
                "areal/conversation/history",
                json!({"threadId": id, "view": "own", "cursor": cursor, "maxBytes": max}),
                Some(max),
            )
            .await;
        assert!(reply.get("error").is_none(), "page {pages} failed: {reply}");
        let res = &reply["result"];
        if let Some(expected_snap) = &snapshot_id {
            assert_eq!(res["snapshotId"].as_str(), Some(expected_snap.as_str()));
        } else {
            snapshot_id = Some(res["snapshotId"].as_str().unwrap().to_owned());
        }
        let rows = res["data"].as_array().unwrap();
        assert!(!rows.is_empty());
        assert_eq!(
            rows[0]["turn"]["trace"]["startedAtMs"],
            json!(1_797_533_828_001_i64)
        );
        assert_eq!(
            rows[0]["turn"]["trace"]["completedAtMs"],
            json!(1_797_561_176_775_i64)
        );
        for row in rows {
            if row["sourceItemId"] == "user-anchor-long" {
                seen_anchor = true;
            }
            if row["sourceItemId"] == "final-answer-long" {
                seen_final = true;
            }
            if row["sourceItemId"] == "cold-deferred-msg" {
                assert_eq!(row["item"]["type"], "historyDeferred");
                deferred_item = Some(row["item"].clone());
            }
        }
        pages += 1;
        if res["complete"] == true {
            break;
        }
        cursor = Some(res["nextCursor"].as_str().unwrap().to_owned());
        assert!(pages <= 16, "unexpected excessive pagination");
    }
    assert!(seen_anchor && seen_final);
    assert!(
        started.elapsed() < Duration::from_secs(3),
        "long-turn own_history pagination took {:?}",
        started.elapsed()
    );

    // 验证 historyDeferred 分片跨不同 maxBytes（64 KiB）读取时版本摘要仍然严格一致。
    let deferred = deferred_item.expect("oversized cold message must be deferred");
    let expected_version = deferred["version"].as_str().unwrap();
    let expected_total = deferred["totalBytes"].as_u64().unwrap() as usize;
    let mut frag_cursor = Some(deferred["cursor"].as_str().unwrap().to_owned());
    let mut assembled = String::new();
    while let Some(c) = frag_cursor {
        let frag = running
            .call(
                "areal/conversation/history",
                json!({"threadId": id, "view": "own", "cursor": c, "maxBytes": 65_536}),
                Some(65_536),
            )
            .await;
        assert!(frag.get("error").is_none(), "fragment failed: {frag}");
        let f = &frag["result"]["data"][0]["fragment"];
        assert_eq!(f["version"].as_str(), Some(expected_version));
        assembled.push_str(f["text"].as_str().unwrap());
        frag_cursor = frag["result"]["nextCursor"].as_str().map(str::to_owned);
    }
    assert_eq!(assembled.len(), expected_total);
    assert_eq!(
        format!("{:x}", Sha256::digest(assembled.as_bytes())),
        expected_version
    );
    running.close().await;
}
