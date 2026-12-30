//! Host 集成测试入口。保留进程测试的全名，供子进程精确调用。
mod host_protocol_conformance;
mod lifecycle_contract_vectors;
mod uuid_contract_vectors;

#[path = "host_boundary/history_snapshot"]
mod history_snapshot {
    mod tests;
}
#[path = "host_boundary/schedule_store"]
mod schedule_store {
    mod tests;
}
#[path = "host_boundary/server"]
mod server {
    mod tests;
}
#[path = "host_boundary/service"]
mod service {
    mod tests;
}

// 使用独立进程启动真正的 Host，并从另一 PID 验证本地控制面和原请求恢复。
use areal_host::{Client, HostExit, RunOptions, StopStrategy};
use areal_local_service::storage;
use serde_json::{Value, json};
use std::{
    path::{Path, PathBuf},
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    net::UnixStream,
};

#[tokio::test(flavor = "current_thread")]
async fn native_v2_host_process() {
    let Some(root) = std::env::var_os("AREAL_TEST_NATIVE_HOST_ROOT") else {
        return;
    };
    let root = PathBuf::from(root);
    assert!(root.join("isolated-fixture").is_file());
    let result = areal_host::run(RunOptions {
        home: root.join("home"),
        bin_dir: root,
    })
    .await;
    if std::env::var_os("AREAL_TEST_BAD_SCHEDULE").is_some() {
        assert!(result.is_err_and(|e| e.to_string() == "invalid schedule database header"));
    } else if std::env::var_os("AREAL_TEST_EXPECT_CIRCUIT_OPEN").is_some() {
        assert!(
            result
                .is_err_and(|error| format!("{error:#}").contains("automatic repair circuit open"))
        );
    } else {
        assert!(matches!(result.unwrap(), HostExit::Stopped));
    }
}
async fn call(socket: &mut BufReader<UnixStream>, method: &str, params: Value) -> Value {
    let request = json!({"version":1,"id":"native","method":method,"params":params});
    socket
        .get_mut()
        .write_all(format!("{request}\n").as_bytes())
        .await
        .unwrap();
    let mut line = String::new();
    tokio::time::timeout(Duration::from_secs(10), socket.read_line(&mut line))
        .await
        .unwrap()
        .unwrap();
    let response: Value = serde_json::from_str(&line).unwrap();
    assert!(
        response.get("error").is_none(),
        "{method} {:?}",
        response["error"]
    );
    response["result"].clone()
}
async fn connect(client: &Client) -> BufReader<UnixStream> {
    let identity = client.identity();
    let mut socket = BufReader::new(UnixStream::connect(&identity.socket_path).await.unwrap());
    let token: String = storage::read(&identity.auth_file).unwrap();
    let hello = call(
        &mut socket,
        "hello",
        json!({"protocolVersions":[1],"capabilities":["nativeDesktopV2"],"authToken":token}),
    )
    .await;
    assert_eq!(hello["generation"], identity.generation);
    assert!(hello["ownerNonce"].is_string());
    socket
}
fn host_command(root: &Path) -> tokio::process::Command {
    let home = root.join("home");
    let mut command = tokio::process::Command::new(std::env::current_exe().unwrap());
    command
        .args(["--exact", "native_v2_host_process", "--nocapture"])
        .env_remove("FIXTURE_MODEL_API_KEY")
        .env_remove("FIXTURE_FEEDBACK_HEADERS")
        .env("AREAL_TEST_NATIVE_HOST_ROOT", root)
        .env("HOME", root)
        .env("AREAL_CORE_USER_HOME", root)
        .env_remove("AREAL_HARNESS_TOOL_EXTENSIONS")
        .env("AREAL_HARNESS_HOME", &home)
        .env("AREAL_CORE_HOME", root.join("core"))
        .env("AREAL_HARNESS_SERVICE_HOME", root.join("service"))
        .env("AREAL_GUI_USER_DATA", root.join("gui"))
        .kill_on_drop(true);
    command
}

async fn start_host(root: &Path) -> (tokio::process::Child, Client) {
    let home = root.join("home");
    let mut child = host_command(root).spawn().unwrap();
    let client = tokio::time::timeout(Duration::from_secs(15), async {
        loop {
            assert!(child.try_wait().unwrap().is_none());
            if let Ok(client) = Client::connect_at(home.clone()).await {
                break client;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(child.id(), Some(client.identity().pid));
    (child, client)
}

async fn stop_host(mut child: tokio::process::Child, client: Client) {
    let generation = &client.identity().generation;
    client
        .stop(
            &uuid::Uuid::new_v4().to_string(),
            generation,
            StopStrategy::IfIdle,
        )
        .await
        .unwrap();
    assert!(
        tokio::time::timeout(Duration::from_secs(15), child.wait())
            .await
            .unwrap()
            .unwrap()
            .success()
    );
}

async fn first_write(operation: &str) {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    std::fs::write(root.join("isolated-fixture"), []).unwrap();
    let home = root.join("home");
    storage::private_dir(&home).unwrap();
    let skill = root.join(".agents/skills/example/SKILL.md");
    if operation == "skillToggle" {
        storage::private_dir(skill.parent().unwrap()).unwrap();
        std::fs::write(
            &skill,
            "---\nname: Example\ndescription: Fixture\n---\nRead the task.",
        )
        .unwrap();
    }
    let (child, client) = start_host(&root).await;
    let mut socket = connect(&client).await;
    let generation = &client.identity().generation;
    let native = home.join("workbench/native");
    assert!(client.status().await.unwrap().projects.is_empty());
    let (read, write, query, file) = match operation {
        "preference" => (
            "feedback.read",
            "feedback.command",
            json!({"operation":"status"}),
            "feedback-settings.json",
        ),
        "hooksSave" => (
            "resources.command",
            "resources.command",
            json!({"operation":"hooks"}),
            "tool-extensions.json",
        ),
        _ => (
            "resources.command",
            "resources.command",
            json!({"operation":"skills","scope":"user"}),
            "resources.json",
        ),
    };
    let mut query = query;
    query["expectedGeneration"] = json!(generation);
    let before = call(&mut socket, read, query.clone()).await;
    let hooks = json!([{"name":"audit","event":"PostToolUse","matcher":"*","argv":["echo","fixture"],"timeoutMs":1000}]);
    let mut params = match operation {
        "preference" => {
            assert_eq!(before["opted_in"], true);
            json!({"enabled":false})
        }
        "hooksSave" => json!({"hooks":hooks,"expectedRevision":before["revision"]}),
        "skillSave" => {
            json!({"scope":"user","id":"example","content":"Read the task.","expectedRevision":before["revision"]})
        }
        "skillToggle" => {
            json!({"scope":"user","id":"example","enabled":false,"expectedRevision":before["revision"]})
        }
        _ => unreachable!(),
    };
    let id = uuid::Uuid::new_v4();
    params["operation"] = json!(operation);
    params["commandId"] = json!(id);
    params["expectedGeneration"] = json!(generation);
    assert!(!native.exists());
    let result = call(&mut socket, write, params).await;
    assert_eq!(result["submissionUnknown"], false, "{result}");
    assert_eq!(result["commandId"], json!(id));
    drop(socket);
    let mut socket = connect(&client).await;
    assert_eq!(
        call(
            &mut socket,
            "native.receipt",
            json!({"commandId":id,"expectedGeneration":generation})
        )
        .await,
        result
    );
    storage::check_private_dir(&native).unwrap();
    let persisted: Value = storage::read(&native.join(file)).unwrap();
    let after = call(&mut socket, read, query).await;
    match operation {
        "preference" => {
            assert_eq!(persisted["enabled"], false);
            assert_eq!(after["opted_in"], false);
        }
        "hooksSave" => {
            assert_eq!(persisted["hooks"], hooks);
            assert_eq!(after["hooks"], hooks);
        }
        _ => {
            assert_eq!(persisted["revision"], 1);
            assert_eq!(after["revision"], 1);
            assert_eq!(after["data"][0]["id"], "example");
            assert_eq!(after["data"][0]["enabled"], operation == "skillSave");
            assert!(
                std::fs::read_to_string(skill)
                    .unwrap()
                    .contains("Read the task.")
            );
        }
    }
    drop(socket);
    stop_host(child, client).await;
}

#[tokio::test]
async fn first_write_hooks() {
    first_write("hooksSave").await;
}

#[tokio::test]
async fn first_write_feedback() {
    first_write("preference").await;
}

#[tokio::test]
async fn first_write_skill_save() {
    first_write("skillSave").await;
}

#[tokio::test]
async fn first_write_skill_toggle() {
    first_write("skillToggle").await;
}

#[tokio::test(flavor = "current_thread")]
async fn native_v2_detached_discovery_registration_and_receipt() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    std::fs::write(root.join("isolated-fixture"), []).unwrap();
    let home = root.join("home");
    std::fs::create_dir(&home).unwrap();
    std::fs::write(
        home.join("config.toml"),
        r#"schema_version=1
[model]
catalog_version=1
provider="ordinary"
name="fixture"
[model.providers.ordinary]
name="ordinary"
endpoint="http://127.0.0.1:1/v1/chat/completions"
protocol="chat-completions"
api_key_env="FIXTURE_MODEL_API_KEY"
models=[{id="fixture",enabled=true}]
[trajectory]
headers_env="FIXTURE_FEEDBACK_HEADERS"
"#,
    )
    .unwrap();
    let (child, client) = start_host(&root).await;
    let generation = &client.identity().generation;
    let binding: Value = storage::read(&home.join("host/auth-binding.json")).unwrap();
    assert_eq!(binding["identity"]["generation"], *generation);
    let marker: Value = storage::read(&home.join("host/cutover-v2.json")).unwrap();
    assert_eq!(marker["phase"], "committed");
    assert_eq!(marker["empty"], true);
    assert!(!home.join("workbench/backend-launch.json").exists());
    let path = home.join("host/host.json");
    assert!(!path.exists());
    let mut stale = binding["identity"].clone();
    stale["generation"] = json!(uuid::Uuid::new_v4());
    storage::write(&path, &stale).unwrap();
    let current = Client::connect_at(home.clone()).await.unwrap();
    assert_eq!(&current.identity().generation, generation);
    let mut socket = connect(&current).await;
    let config = home.join("config.toml");
    let prior = std::fs::read(&config).unwrap();
    std::fs::write(&config, "[broken").unwrap();
    let degraded = call(
        &mut socket,
        "host.sessionEnv.names",
        json!({"expectedGeneration":generation}),
    )
    .await;
    assert_eq!(degraded, json!({"names":[],"configurationError":true}));
    std::fs::write(&config, prior).unwrap();
    let workspace = root.join("workspace");
    std::fs::create_dir(&workspace).unwrap();
    let id = uuid::Uuid::new_v4();
    let params = json!({"commandId":id,"root":workspace,"expectedGeneration":generation});
    let result = call(&mut socket, "worktree.project.add", params.clone()).await;
    let project = &result["receipt"]["projectId"];
    assert!(project.is_string(), "{result}");
    drop(socket);
    let mut socket = connect(&client).await;
    let original = call(
        &mut socket,
        "native.receipt",
        json!({"commandId":id,"expectedGeneration":generation}),
    )
    .await;
    assert_eq!(original, result);
    assert_eq!(
        call(&mut socket, "worktree.project.add", params).await,
        result
    );
    assert_eq!(client.status().await.unwrap().projects.len(), 1);
    let scope = call(
        &mut socket,
        "workspace.resolve",
        json!({"projectId":project,"expectedGeneration":generation}),
    )
    .await;
    assert_eq!(scope["root"], json!(workspace));
    let canonical = call(
        &mut socket,
        "workspace.resolve",
        json!({"expectedGeneration":generation,"projectId":project,"canonical":true}),
    )
    .await;
    assert_eq!(canonical["hidden"], false);
    assert_eq!(canonical["projectName"], "workspace");
    let data = call(
        &mut socket,
        "workspace.command",
        json!({"expectedGeneration":generation,"projectId":project,"operation":"list","path":"."}),
    )
    .await;
    assert!(data.is_object());
    let observed = call(
        &mut socket,
        "resources.status",
        json!({"expectedGeneration":generation}),
    )
    .await;
    assert_eq!(observed["projects"][0]["projectId"], *project);
    let inspected = call(
        &mut socket,
        "resources.command",
        json!({"expectedGeneration":generation,"operation":"inspect"}),
    )
    .await;
    assert_eq!(inspected[0]["projectId"], *project);
    let catalog = call(
        &mut socket,
        "providers.read",
        json!({"expectedGeneration":generation,"operation":"list"}),
    )
    .await;
    assert!(catalog["data"].is_array());
    assert!(catalog["revision"].is_string());
    assert_eq!(catalog["projects"][0]["projectId"], *project);
    let trajectory = call(
        &mut socket,
        "trajectory.read",
        json!({"expectedGeneration":generation,"operation":"status"}),
    )
    .await;
    assert!(trajectory["enabled"].is_boolean());
    for (method, operation, field) in [
        ("plugins.read", "plugins", "data"),
        ("plugins.read", "mcp", "data"),
        ("feedback.read", "status", "enabled"),
        ("analytics.read", "", "days"),
    ] {
        let mut params = json!({"expectedGeneration":generation});
        if !operation.is_empty() {
            params["operation"] = json!(operation);
        }
        let view = call(&mut socket, method, params).await;
        assert!(view.get(field).is_some(), "{method} {operation}");
    }
    for (method, params) in [
        ("schedules.list", json!({})),
        ("host.updateStatus", json!({})),
        ("bots.read", json!({"operation":"status"})),
    ] {
        assert!(!call(&mut socket, method, params).await.is_null());
    }
    assert_eq!(catalog["credentialStates"]["ordinary"], "unavailable");
    let mut overlay = connect(&client).await;
    let secret = uuid::Uuid::new_v4().to_string();
    let params =
        json!({"expectedGeneration":generation,"credentials":{"FIXTURE_MODEL_API_KEY":secret}});
    assert_eq!(
        call(&mut overlay, "host.sessionEnv.replace", params).await["accepted"],
        true
    );
    let list = json!({"expectedGeneration":generation,"operation":"list"});
    let active = call(&mut socket, "providers.read", list.clone()).await;
    assert_eq!(active["credentialStates"]["ordinary"], "available");
    assert!(!active.to_string().contains(&secret));
    let mut second = connect(&client).await;
    assert_eq!(call(&mut second,"host.sessionEnv.replace",json!({"expectedGeneration":generation,"credentials":{"FIXTURE_MODEL_API_KEY":"second"}})).await["accepted"],true);
    drop(overlay);
    assert_eq!(
        call(&mut second, "providers.read", list.clone()).await["credentialStates"]["ordinary"],
        "available"
    );
    drop(second);
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let current = call(&mut socket, "providers.read", list.clone()).await;
            if current["credentialStates"]["ordinary"] == "unavailable" {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    let status = json!({"expectedGeneration":generation});
    assert_eq!(
        call(&mut socket, "side.openOwned", status.clone()).await["settled"],
        true
    );
    assert_eq!(
        call(&mut socket, "side.closeOwned", status.clone()).await["settled"],
        true
    );
    let directory = root.join("directory");
    std::fs::create_dir(&directory).unwrap();
    let command_id = uuid::Uuid::new_v4();
    let written=call(&mut socket,"projectless.command",json!({"expectedGeneration":generation,"operation":"directory","path":directory,"commandId":command_id})).await;
    assert_eq!(written["receipt"]["directory"], json!(directory));
    assert_eq!(
        call(
            &mut socket,
            "native.receipt",
            json!({"expectedGeneration":generation,"commandId":command_id})
        )
        .await,
        written
    );
    assert_eq!(
        call(&mut socket, "projectless.summary", status.clone()).await["directoryConfigured"],
        true
    );
    let registration = &client.status().await.unwrap().projects[0].registration;
    let project_dir = home
        .join("projects")
        .join(storage::digest(registration.project_id.as_bytes()));
    assert_eq!(registration.data_dir, project_dir.join("state"));
    assert!(project_dir.join("scratch").is_dir());
    let snap = call(&mut socket, "host.shellSettings.read", status).await;
    assert!(snap["hardwareAcceleration"].is_boolean() && snap["networkSettings"].is_object());
    drop(socket);
    stop_host(child, client).await;
}

#[tokio::test(flavor = "current_thread")]
async fn recovered_desktop_serves_projects_and_schedule_backup() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    std::fs::write(root.join("isolated-fixture"), []).unwrap();
    let home = root.join("home");
    let mut launch = tokio::process::Command::new(std::env::current_exe().unwrap());
    launch
        .args(["--exact", "native_v2_host_process", "--nocapture"])
        .env("AREAL_TEST_NATIVE_HOST_ROOT", &root)
        .env("HOME", &root)
        .env("AREAL_HARNESS_HOME", &home)
        .env("AREAL_CORE_HOME", root.join("core"))
        .env("AREAL_HARNESS_SERVICE_HOME", root.join("service"))
        .env("AREAL_GUI_USER_DATA", root.join("gui"))
        .kill_on_drop(true);
    let mut repair = Value::Null;
    for attempt in 0..2 {
        if attempt == 1 {
            let db = home.join("host/schedules.db");
            std::fs::write(&db, b"broken database").unwrap();
            let mut probe = host_command(&root);
            probe.env("AREAL_TEST_BAD_SCHEDULE", "1");
            let refused = tokio::time::timeout(Duration::from_secs(15), probe.status())
                .await
                .unwrap()
                .unwrap();
            assert!(refused.success());
            assert!(!home.join("host/auth-binding.json").exists());
            assert_eq!(std::fs::read(&db).unwrap(), b"broken database");
            let status = areal_host::offline_status(&home, None).unwrap();
            let sha = status["scopes"]["db"]["sha256"].as_str().unwrap();
            repair = areal_host::repair(&home, "db", sha, true).unwrap();
            std::fs::write(home.join("host/inventory-manifest.json"), b"{").unwrap();
        }
        let mut child = launch.spawn().unwrap();
        let client = tokio::time::timeout(Duration::from_secs(15), async {
            loop {
                assert!(child.try_wait().unwrap().is_none());
                if let Ok(client) = Client::connect_at(home.clone()).await {
                    break client;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .unwrap();
        assert!(client.status().await.unwrap().projects.is_empty());
        if attempt == 1 {
            let mut socket = connect(&client).await;
            let reply = call(&mut socket, "schedules.list", json!({})).await;
            assert_eq!(repair["schedulesReset"], true);
            let backup = PathBuf::from(repair["backup"].as_str().unwrap());
            assert!(reply["schedulesRecovery"].is_null());
            let strikes: Value = storage::read(&home.join("host/auto-heal-state.json")).unwrap();
            assert_eq!(strikes["schedules"], 0);
            assert_eq!(strikes["inventory"], 1);
            let params = json!({"expectedGeneration":client.identity().generation});
            call(&mut socket, "host.shellSettings.read", params.clone()).await;
            let mut line = String::new();
            tokio::time::timeout(Duration::from_secs(10), socket.read_line(&mut line))
                .await
                .unwrap()
                .unwrap();
            let event: Value = serde_json::from_str(&line).unwrap();
            assert_eq!(event["params"]["notice"]["kind"], "recovery");
            call(&mut socket, "host.shellSettings.read", params).await;
            assert!(!home.join("host/inventory-recovered.json").exists());
            call(&mut socket, "schedules.list", json!({})).await;
            assert_eq!(
                std::fs::read(backup.join("schedules.db")).unwrap(),
                b"broken database"
            );
            assert_eq!(reply["tasks"], json!([]));
        }
        client
            .stop(
                &uuid::Uuid::new_v4().to_string(),
                &client.identity().generation,
                StopStrategy::IfIdle,
            )
            .await
            .unwrap();
        assert!(
            tokio::time::timeout(Duration::from_secs(15), child.wait())
                .await
                .unwrap()
                .unwrap()
                .success()
        );
    }
}

#[tokio::test(flavor = "current_thread")]
async fn inventory_circuit_requires_an_intervening_clean_boot() {
    for clean_boot in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        std::fs::write(root.join("isolated-fixture"), []).unwrap();
        let manifest = root.join("home/host/inventory-manifest.json");
        let (child, client) = start_host(&root).await;
        stop_host(child, client).await;
        std::fs::write(&manifest, b"{").unwrap();
        let (child, client) = start_host(&root).await;
        stop_host(child, client).await;
        let strikes =
            || storage::read::<Value>(&root.join("home/host/auto-heal-state.json")).unwrap();
        assert_eq!(strikes()["inventory"], 1);
        if clean_boot {
            let (child, client) = start_host(&root).await;
            stop_host(child, client).await;
            assert_eq!(strikes()["inventory"], 0);
        }
        std::fs::write(&manifest, b"{").unwrap();
        if clean_boot {
            let (child, client) = start_host(&root).await;
            stop_host(child, client).await;
            assert_eq!(strikes()["inventory"], 1);
        } else {
            let output = tokio::time::timeout(
                Duration::from_secs(15),
                host_command(&root)
                    .env("AREAL_TEST_EXPECT_CIRCUIT_OPEN", "1")
                    .output(),
            )
            .await
            .unwrap()
            .unwrap();
            assert!(output.status.success(), "{output:?}");
            assert_eq!(strikes()["inventory"], 2);
            assert_eq!(std::fs::read(&manifest).unwrap(), b"{");
        }
    }
}

#[tokio::test]
async fn killed_host_restarts_from_each_discovery_layout() -> anyhow::Result<()> {
    for (v1, binding, pending) in [
        (true, false, false),
        (true, true, false),
        (false, true, false),
        (false, true, true),
    ] {
        let dir = tempfile::tempdir()?;
        let root = dir.path().canonicalize()?;
        std::fs::write(root.join("isolated-fixture"), [])?;
        let host = root.join("home/host");
        let (mut child, client) = start_host(&root).await;
        let previous = client.identity();
        let request = uuid::Uuid::new_v4().to_string();
        let stop = host.join("stop.json");
        let operation = host
            .join("operations")
            .join(format!("{}.json", storage::digest(request.as_bytes())));
        if pending {
            storage::write(
                &stop,
                &json!({
                    "version":1, "method":"host.stop", "requestId":request, "hostId":previous.host_id,
                    "generation":previous.generation, "state":"admissionUnknown", "strategy":"ifIdle", "projects":[]
                }),
            )?;
            assert!(!operation.exists());
        }
        child.kill().await?;
        let snapshot = storage::read_bytes(&stop)?;
        assert_eq!(snapshot.is_some(), pending);
        // 此时锁已释放，拒绝必须来自原代缺少干净退出证明。
        let error = areal_host::wait_released_for(
            &root.join("home"),
            previous.generation.parse()?,
            &previous.host_id,
        )
        .await
        .unwrap_err();
        assert_eq!(error.to_string(), "original Host clean exit is unconfirmed");
        let old = host.join("host.json");
        let auth = host.join("auth-binding.json");
        if v1 {
            storage::write(&old, previous)?;
        }
        assert_eq!(old.exists(), v1);
        assert!(auth.exists());
        if !binding {
            std::fs::remove_file(&auth)?;
        }
        let (child, next) = start_host(&root).await;
        assert_eq!(next.identity().host_id, previous.host_id);
        assert_ne!(next.identity().generation, previous.generation);
        assert!(!old.exists());
        let run: Value = storage::read(&host.join("service-run.json"))?;
        assert_ne!(run["lastCleanExitGeneration"], previous.generation);
        assert_eq!(run["lastExitKind"], "unmanagedReset");
        if pending {
            assert!(next.operation(&request).await?.is_none());
            assert!(!operation.exists());
        }
        assert_eq!(storage::read_bytes(&stop)?, snapshot);
        stop_host(child, next).await;
        assert!(!auth.exists() && !previous.socket_path.exists());
    }
    Ok(())
}
