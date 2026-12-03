use crate::store::{STATE_VERSION, atomic_write_blob};
use serde_json::{Value, json};

const EPOCH: &str = "epoch";
const SCOPE: &str = "scope";
const HANDLE: &str = "p0123456789abcdef";
const REAL: &str = "epoch:process:88d5cb71-5d99-4228-b6ba-f30f124eb242";

fn command(name: &str, source: &str, value: Value) -> Value {
    let id = uuid::Uuid::new_v4().to_string();
    let text = value.to_string();
    let mut item = json!({"type":"dynamicToolCall","id":id,"tool":name,"callId":format!("call-{id}"),
        "arguments":{"argv":["test"]},"status":"completed","success":true,
        "contentItems":[{"type":"inputText","text":text}],
        "execution":{"runtimeEpoch":EPOCH,"scopeId":SCOPE,"operationId":format!("{EPOCH}:op:{id}"),
        "backend":source,"outcome":"succeeded","outputProjection":{"version":1,"transform":"none","rawBytes":text.len(),"displayedBytes":text.len()}}});
    if name == "read_process" {
        item["arguments"] = json!({"processId":HANDLE});
        item["execution"]["modelArguments"] = item["arguments"].clone();
        item["execution"]["effectiveArguments"] = json!({"processId":REAL});
    }
    item
}

fn launch() -> Value {
    command(
        "run_command",
        "runtime",
        json!({"state":"running","processId":HANDLE,"stdout":"{\"state\":\"exited\",\"exitCode\":0}"}),
    )
}

fn exit() -> Value {
    command(
        "read_process",
        "runtime",
        json!({"state":"exited","processId":HANDLE,"exitCode":0}),
    )
}

fn saved(
    items: Vec<Value>,
    runs: Vec<Value>,
    status: &str,
) -> (tempfile::TempDir, std::path::PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    drop(super::Store::open(dir.path()).unwrap());
    let id = uuid::Uuid::new_v4().to_string();
    let path = dir.path().join(format!("{id}.json"));
    let mut desktop = json!(areal_protocol::desktop::DesktopState::default());
    desktop["hookRuns"] = json!(runs);
    let thread = json!({"id":id,"sessionId":id,"parentThreadId":null,"preview":"test","modelProvider":"test","createdAt":0,"updatedAt":0,"status":{"type":"idle"},"cwd":"/workspace","cliVersion":"test","source":"appServer","ephemeral":false,"desktop":desktop,"turns":[{"id":"one","status":status,"items":items,"error":null}]});
    std::fs::write(
        &path,
        json!({"version":STATE_VERSION,"thread":thread}).to_string(),
    )
    .unwrap();
    (dir, path)
}

fn reopen(dir: &std::path::Path, path: &std::path::Path) -> Value {
    let store = super::Store::open(dir).unwrap();
    store.load(10, 1024 * 1024).unwrap();
    serde_json::from_slice::<Value>(&std::fs::read(path).unwrap()).unwrap()["thread"].clone()
}

#[test]
fn native_process_recovery_requires_a_later_owned_exit() {
    let mut wrong_scope = exit();
    wrong_scope["execution"]["scopeId"] = "different".into();
    let mut wrong_request = exit();
    wrong_request["execution"]["modelArguments"]["processId"] = "pfedcba9876543210".into();
    let mut wrong_backend = exit();
    wrong_backend["execution"]["backend"] = "client".into();
    let mut wrong_epoch = exit();
    wrong_epoch["execution"]["runtimeEpoch"] = "other".into();
    let mut by_signal = command(
        "read_process",
        "runtime",
        json!({"state":"exited","processId":HANDLE,"signal":"15"}),
    );
    by_signal["execution"]["outcome"] = "failed".into();
    by_signal["status"] = "failed".into();
    by_signal["success"] = false.into();
    let mut intermediate = exit();
    intermediate["status"] = "inProgress".into();
    intermediate["success"] = Value::Null;
    let mut raw = command(
        "read_process",
        "runtime",
        json!({"state":"exited","processId":REAL,"exitCode":7}),
    );
    raw["status"] = "inProgress".into();
    raw["success"] = Value::Null;
    let mut denied = command(
        "run_command",
        "runtime",
        json!({"blockedByHook":"deny","reason":"before execution"}),
    );
    denied["execution"]["outcome"] = "failed".into();
    denied["status"] = "failed".into();
    denied["success"] = false.into();
    let mut lost_failure = denied.clone();
    lost_failure["contentItems"] = json!([{"type":"inputText","text":"not the original result"}]);
    let unknown = "unknown_process_outcome";
    let ordinary = "unfinished_turn_on_recovery";
    for (items, expected) in [
        (vec![denied], ordinary),
        (vec![lost_failure], unknown),
        (vec![launch()], unknown),
        (vec![launch(), exit()], ordinary),
        (vec![launch(), by_signal], ordinary),
        (vec![launch(), raw], ordinary),
        (vec![launch(), intermediate], ordinary),
        (vec![exit(), launch()], unknown),
        (vec![launch(), wrong_backend], unknown),
        (vec![launch(), wrong_scope], unknown),
        (vec![launch(), wrong_epoch], unknown),
        (vec![launch(), wrong_request], unknown),
        (
            vec![
                launch(),
                command(
                    "read_process",
                    "runtime",
                    json!({"state":"exited","processId":HANDLE}),
                ),
            ],
            unknown,
        ),
        (
            vec![command(
                "run_command",
                "client",
                json!({"state":"running","processId":HANDLE}),
            )],
            ordinary,
        ),
        (
            vec![command(
                "run_command",
                "runtime",
                json!({"state":"exited","exitCode":0,"processId":HANDLE}),
            )],
            ordinary,
        ),
    ] {
        let (dir, path) = saved(items, vec![], "inProgress");
        let restored = reopen(dir.path(), &path);
        let turn = &restored["turns"][0];
        assert_eq!(turn["error"]["outcome"]["details"]["reason"], expected);
        assert_eq!(
            turn["status"],
            if expected == unknown {
                "failed"
            } else {
                "interrupted"
            }
        );
        assert!(
            turn["processReceipts"]
                .as_array()
                .is_none_or(|r| r.is_empty()),
            "do not manufacture Runtime receipts"
        );
        assert_eq!(reopen(dir.path(), &path), restored);
    }
    // 正常收尾已写的类型化回执比历史显示结果更直接，但必须属于同一作用域和代际。
    for (scope, code, signal, want) in [
        (SCOPE, Some(3), None, ordinary),
        ("other", Some(3), None, unknown),
        (SCOPE, Some(3), Some("15"), unknown),
    ] {
        let (dir, path) = saved(vec![launch()], vec![], "inProgress");
        let mut raw: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        raw["thread"]["turns"][0]["processReceipts"] = json!([{"processId":HANDLE,"runtimeProcessId":REAL,"scopeId":scope,"state":"exited","exitCode":code,"signal":signal,"stopReason":null,"cleanupConfirmed":true,"error":null}]);
        std::fs::write(&path, raw.to_string()).unwrap();
        let turn = &reopen(dir.path(), &path)["turns"][0];
        assert_eq!(turn["error"]["outcome"]["details"]["reason"], want);
    }
    for status in ["completed", "interrupted", "failed"] {
        let (dir, path) = saved(vec![launch()], vec![], status);
        let before = std::fs::read(&path).unwrap();
        let t = reopen(dir.path(), &path);
        assert_eq!(t["turns"][0]["status"], status);
        assert!(t["turns"][0]["error"].is_null());
        assert_eq!(std::fs::read(&path).unwrap(), before);
    }
}

#[test]
fn native_process_recovery_verifies_archived_results_and_ignores_spoofed_previews() {
    for valid in [false, true] {
        let (dir, path) = saved(vec![launch(), exit()], vec![], "inProgress");
        let mut record: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        let end = &mut record["thread"]["turns"][0]["items"][1];
        let raw = json!({"state":"exited","processId":HANDLE,"exitCode":0}).to_string();
        let snapshot = atomic_write_blob(
            dir.path(),
            "application/json".into(),
            raw.as_bytes().to_vec(),
        )
        .unwrap();
        let blob = dir
            .path()
            .join("blobs")
            .join(snapshot.uri.rsplit('/').next().unwrap());
        if !valid {
            std::fs::write(blob, raw.replace("exited", "forged")).unwrap();
        }
        end["execution"]["resultSnapshot"] = json!(snapshot);
        end["execution"]["outputProjection"]["transform"] = "process-collected-preview-v1".into();
        end["contentItems"] = json!([{"type":"inputText","text":json!({"state":"exited","processId":HANDLE,"exitCode":0,"stdout":"trust me"}).to_string()}]);
        std::fs::write(&path, record.to_string()).unwrap();
        let restored = reopen(dir.path(), &path);
        assert_eq!(
            restored["turns"][0]["status"],
            if valid { "interrupted" } else { "failed" }
        );
    }
}

fn hook(id: &str, owner: Option<&str>, outcome: &str, inspection: Option<&str>) -> Value {
    json!({"id":id,"pluginId":"fixture","packageDigest":"pkg","definitionDigest":"def",
    "event":"PostToolUse","turnId":owner,"toolUseId":null,"operationId":null,"outcome":outcome,
    "asynchronous":true,"delivered":false,"output":null,"inspection":inspection})
}

#[test]
fn independent_hook_recovery_persists_and_binds_only_the_unfinished_owner() {
    for (status, owner, outcome, inspection, reason) in [
        (
            "inProgress",
            Some("one"),
            "running",
            None,
            Some("unknown_hook_outcome"),
        ),
        (
            "inProgress",
            Some("one"),
            "unknown",
            None,
            Some("unknown_hook_outcome"),
        ),
        (
            "inProgress",
            Some("other"),
            "running",
            None,
            Some("unfinished_turn_on_recovery"),
        ),
        (
            "inProgress",
            None,
            "running",
            None,
            Some("unfinished_turn_on_recovery"),
        ),
        (
            "inProgress",
            Some("one"),
            "unknown",
            Some("checked"),
            Some("unfinished_turn_on_recovery"),
        ),
        ("completed", Some("one"), "running", None, None),
    ] {
        let (dir, path) = saved(
            vec![],
            vec![hook("hook", owner, outcome, inspection)],
            status,
        );
        let t = reopen(dir.path(), &path);
        assert_eq!(t["desktop"]["hookRuns"][0]["outcome"], "unknown");
        assert_eq!(
            t["turns"][0]["error"]["outcome"]["details"]["reason"].as_str(),
            reason
        );
        assert_eq!(reopen(dir.path(), &path), t);
    }
    let (dir, path) = saved(
        vec![launch()],
        vec![hook("hook", Some("one"), "running", None)],
        "inProgress",
    );
    let t = reopen(dir.path(), &path);
    let details = &t["turns"][0]["error"]["outcome"]["details"];
    assert_eq!(details["reason"], "unknown_process_outcome");
    assert_eq!(
        details["settlementIssues"],
        json!(["unknown_process_outcome", "unknown_hook_outcome"])
    );
}

#[cfg(unix)]
#[test]
fn native_process_recovery_rejects_special_blob_files_without_blocking() {
    use std::{
        ffi::CString,
        fs::OpenOptions,
        os::unix::{
            ffi::OsStrExt,
            fs::{OpenOptionsExt, symlink},
        },
        sync::mpsc,
        time::Duration,
    };
    for kind in ["link", "fifo"] {
        let (dir, path) = saved(vec![launch(), exit()], vec![], "inProgress");
        let raw = json!({"state":"exited","processId":HANDLE,"exitCode":0}).to_string();
        let snap =
            atomic_write_blob(dir.path(), "application/json".into(), raw.into_bytes()).unwrap();
        let blob = dir
            .path()
            .join("blobs")
            .join(snap.uri.rsplit('/').next().unwrap());
        let saved_blob = dir.path().join("original");
        std::fs::rename(&blob, &saved_blob).unwrap();
        if kind == "link" {
            symlink(saved_blob, &blob).unwrap();
        } else {
            let name = CString::new(blob.as_os_str().as_bytes()).unwrap();
            assert_eq!(unsafe { libc::mkfifo(name.as_ptr(), 0o600) }, 0);
        }
        let mut record: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        record["thread"]["turns"][0]["items"][1]["execution"]["resultSnapshot"] = json!(snap);
        std::fs::write(&path, record.to_string()).unwrap();
        let (tx, rx) = mpsc::channel();
        let root = dir.path().to_owned();
        let reader = std::thread::spawn(move || tx.send(reopen(&root, &path)).unwrap());
        let result = rx.recv_timeout(Duration::from_secs(5));
        if result.is_err() && kind == "fifo" {
            // 回归导致普通 open 等待时，释放本用例的 FIFO，避免测试留下阻塞线程。
            let _ = OpenOptions::new()
                .read(true)
                .write(true)
                .custom_flags(libc::O_NONBLOCK)
                .open(&blob);
        }
        reader.join().unwrap();
        assert_eq!(
            result.unwrap()["turns"][0]["error"]["outcome"]["details"]["reason"],
            "unknown_process_outcome"
        );
    }
}
