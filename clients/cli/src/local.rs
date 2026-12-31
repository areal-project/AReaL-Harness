use super::*;
use anyhow::Context;
use fs2::FileExt;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs::{File, OpenOptions},
};

enum Route {
    Ephemeral(Box<std::sync::Mutex<Option<crate::rpc::Rpc>>>),
    External {
        endpoint: String,
        token: String,
    },
    Project {
        host: Box<areal_host::Client>,
        project_id: String,
        identity: areal_protocol::service::Identity,
    },
    #[cfg(test)]
    Rotatable(std::sync::Arc<std::sync::Mutex<(String, String)>>),
}

pub struct Local {
    route: Route,
    pub profile: Option<Value>,
    run: Option<SessionRun>,
}

struct SessionRun {
    mapping: PathBuf,
    dir: PathBuf,
    _lock: File,
}
fn protected(path: &std::path::Path, bytes: &[u8]) -> Result<()> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let mut f = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)?;
    f.write_all(bytes)?;
    f.sync_all()?;
    Ok(())
}
fn token(path: &std::path::Path) -> Result<String> {
    use std::os::unix::fs::PermissionsExt;
    ensure!(
        std::fs::metadata(path)?.permissions().mode() & 0o077 == 0,
        "auth file must have mode 600"
    );
    let v: Value = serde_json::from_str(&read_text(path)?)?;
    Ok(v["principals"][0]["token"]
        .as_str()
        .context("missing launcher identity")?
        .into())
}
fn builtin_profile(
    instructions: &str,
    skills: &[Value],
    read_only: bool,
    allow_write: bool,
) -> Value {
    let connection = allow_write && !read_only;
    // 权限属于不可变的 Profile 版本。旧会话仍可引用原先的默认版本。
    let mut digest = Sha256::new();
    digest.update(format!("{instructions}{skills:?}"));
    if connection {
        digest.update(b":connection");
    } else if read_only {
        digest.update(b":plan");
    }
    json!({
        "id":"claude-cli", "revision":format!("{:x}", digest.finalize()),
        "displayName":"Claude CLI client", "instructions":instructions, "skills":skills,
        "readOnly":read_only, "allowThreadProcesses":false, "allowConnectionProcesses":connection,
    })
}

fn register_builtin(
    deployment: &mut Value,
    args: &Cli,
    instructions: &str,
    skill_refs: &[Value],
) -> Result<Value> {
    let read_only = args.permission_mode == "plan";
    let connection = args.agent.is_none() && args.allow_write && !read_only;
    let profile = builtin_profile(instructions, skill_refs, read_only, connection);
    let profiles = deployment["profiles"]
        .as_array_mut()
        .context("deployment profiles must be an array")?;
    profiles.push(profile.clone());
    // 恢复并切换模型时 Core 会重新解析会话保留的版本，不能改绑到可写版本。
    if connection {
        profiles.push(builtin_profile(instructions, skill_refs, false, false));
        profiles.push(builtin_profile(instructions, skill_refs, true, false));
    }
    Ok(profile)
}

impl SessionRun {
    fn acquire(args: &Cli, workspace: &std::path::Path) -> Result<Self> {
        let root = std::env::var_os("AREAL_HARNESS_HOME")
            .map(PathBuf::from)
            .unwrap_or(
                std::env::home_dir()
                    .context("home unavailable")?
                    .join(".areal"),
            )
            .join("cli");
        ensure!(
            !root.starts_with(workspace),
            "CLI state must be outside the workspace"
        );
        std::fs::create_dir_all(root.join("sessions"))?;
        std::fs::create_dir_all(root.join("runs"))?;
        let resume_path = if let Some(id) = &args.resume {
            ensure!(uuid::Uuid::parse_str(id).is_ok(), "invalid session ID");
            Some(root.join("sessions").join(format!("{id}.json")))
        } else {
            None
        };
        let run_id = if let Some(path) = &resume_path {
            let m: Value = serde_json::from_slice(
                &std::fs::read(path)
                    .context("session mapping not found; no replacement session was created")?,
            )?;
            ensure!(
                m["workspace"] == workspace.to_string_lossy().as_ref(),
                "session belongs to another workspace"
            );
            let id = m["runId"].as_str().context("invalid session mapping")?;
            uuid::Uuid::parse_str(id)?;
            id.to_owned()
        } else {
            key()
        };
        let run_dir = root.join("runs").join(&run_id);
        std::fs::create_dir_all(&run_dir)?;
        let lock = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(run_dir.join("client.lock"))?;
        lock.try_lock_exclusive()
            .context("session already has an active CLI owner")?;
        Ok(Self {
            mapping: root.join("sessions"),
            dir: run_dir,
            _lock: lock,
        })
    }
}

impl Local {
    pub async fn start(args: &Cli) -> Result<Self> {
        if let Some(endpoint) = &args.endpoint {
            ensure!(
                args.mcp_config.is_empty() && !args.strict_mcp_config,
                "run-scoped MCP requires an owned Core instance"
            );
            return Ok(Self {
                route: Route::External {
                    endpoint: endpoint.clone(),
                    token: token(
                        args.auth_file
                            .as_deref()
                            .context("--endpoint requires --auth-file")?,
                    )?,
                },
                profile: args
                    .agent
                    .as_deref()
                    .map(areal_local_service::parse_agent_profile)
                    .transpose()?
                    .map(|profile| json!(profile)),
                run: None,
            });
        }
        let workspace = args
            .workspace
            .clone()
            .unwrap_or(std::env::current_dir()?)
            .canonicalize()?;
        let mut deployment = if let Some(path) = &args.desktop_config {
            let mut d: Value = serde_json::from_str(&read_text(path)?)?;
            if let Some(skills) = d.get_mut("skills").and_then(Value::as_array_mut) {
                for skill in skills {
                    let r = skill["root"].as_str().context("invalid skill root")?;
                    skill["root"] = json!(path.canonicalize()?.parent().unwrap().join(r));
                }
            }
            d
        } else {
            json!({"profiles":[],"skills":[]})
        };
        let object = deployment
            .as_object_mut()
            .context("deployment must be an object")?;
        for field in ["profiles", "skills"] {
            object.entry(field).or_insert_with(|| json!([]));
        }
        let discovered =
            areal_config::skills::discover(Some(&workspace), std::env::home_dir().as_deref())?;
        for warning in &discovered.warnings {
            eprintln!("Warning: {warning}");
        }
        let skill_refs: Vec<_> = discovered
            .skills
            .iter()
            .map(|s| json!({"id":s.id,"revision":s.revision}))
            .collect();
        deployment["skills"]
            .as_array_mut()
            .context("deployment skills must be an array")?
            .extend(discovered.skills.iter().map(|s| json!(s)));
        let instructions = if workspace.join("CLAUDE.md").exists() {
            let path = workspace.join("CLAUDE.md").canonicalize()?;
            ensure!(path.starts_with(&workspace), "CLAUDE.md escaped workspace");
            format!(
                "Project instructions from CLAUDE.md (subject to user instructions and deployment permissions):\n{}",
                read_text(&path)?
            )
        } else {
            String::new()
        };
        let read_only = args.permission_mode == "plan";
        let profile = register_builtin(&mut deployment, args, &instructions, &skill_refs)?;
        let mut env = BTreeMap::<String, String>::new();
        let mut mcp = Vec::new();
        for source in &args.mcp_config {
            let raw = if source.starts_with('{') {
                source.clone()
            } else {
                read_text(std::path::Path::new(source))?
            };
            ensure!(raw.len() <= 65536, "MCP config exceeds 64 KiB");
            let value: Value = serde_json::from_str(&raw)?;
            ensure!(
                value
                    .as_object()
                    .is_some_and(|o| o.keys().all(|k| k == "mcpServers")),
                "unsupported MCP config fields"
            );
            for (id, c) in value["mcpServers"]
                .as_object()
                .context("MCP config requires mcpServers")?
            {
                ensure!(
                    !mcp.iter().any(|(name, _)| name == id),
                    "duplicate MCP server"
                );
                let fields = c.as_object().context("MCP server must be an object")?;
                let stdio = c.get("command").is_some();
                let allowed = if stdio {
                    &["type", "command", "args", "env"][..]
                } else {
                    &["type", "url", "headers"][..]
                };
                ensure!(
                    fields.keys().all(|k| allowed.contains(&k.as_str())),
                    "unsupported MCP server fields"
                );
                if let Some(kind) = c.get("type") {
                    ensure!(
                        kind == if stdio { "stdio" } else { "http" },
                        "unsupported MCP transport type"
                    );
                }
                let transport = if let Some(command) = c["command"].as_str() {
                    let mut names = Vec::new();
                    if let Some(values) = c.get("env") {
                        for (name, value) in values.as_object().context("MCP env must be object")? {
                            ensure!(
                                !name.starts_with("MULTICA_")
                                    && !["TMPDIR", "TMP", "TEMP"].contains(&name.as_str()),
                                "MCP config cannot override task identity or temporary directories"
                            );
                            let value = value
                                .as_str()
                                .context("MCP env value must be string")?
                                .to_owned();
                            if let Some(old) = env.insert(name.clone(), value.clone()) {
                                ensure!(old == value, "conflicting run-scoped MCP environment");
                            }
                            names.push(name.clone());
                        }
                    }
                    json!({"type":"stdio","command":command,"args":c.get("args").cloned().unwrap_or(json!([])),"cwd":workspace,"envVars":names})
                } else {
                    let mut bearer = None;
                    if let Some(headers) = c.get("headers") {
                        let headers = headers.as_object().context("MCP headers must be object")?;
                        ensure!(
                            headers.len() == 1 && headers.contains_key("Authorization"),
                            "only explicit Bearer MCP authorization supported"
                        );
                        let secret = headers["Authorization"]
                            .as_str()
                            .and_then(|s| s.strip_prefix("Bearer "))
                            .context("MCP Authorization must be Bearer")?;
                        let name = format!("AREAL_CLI_MCP_{}", mcp.len());
                        env.insert(name.clone(), secret.into());
                        bearer = Some(name);
                    }
                    json!({"type":"streamableHttp","url":c["url"],"bearerTokenEnv":bearer})
                };
                mcp.push((
                    id.clone(),
                    json!({"transport":transport,"startupTimeoutMs":30000}),
                ));
            }
        }
        let options = areal_local_service::LocalArgs {
            workspace: Some(workspace.clone()),
            permissions: args.permissions.clone(),
            scratch: args.scratch.clone(),
            config: args.config.clone(),
            workgroup_policy: args.workgroup_policy.clone(),
            workgroup_toolchain: args.workgroup_toolchain.clone(),
            read_only_path: args.read_only_path.clone(),
            task_credential_command: args.task_credential_command.clone(),
            allow_write: args.allow_write,
            allow_network: args.allow_network,
            allow_concurrent_writes: args.allow_concurrent_writes || !read_only,
            runtime_output_bytes: args.runtime_output_bytes,
            no_deployment_mcp: args.strict_mcp_config && mcp.is_empty(),
            ..Default::default()
        };
        let resolve =
            |stage: &std::path::Path, data_dir: PathBuf| -> Result<areal_host::ResolveProject> {
                let deployment_path = stage.join("deployment.json");
                protected(&deployment_path, &serde_json::to_vec(&deployment)?)?;
                let mut input =
                    areal_host::ResolveProject::from_exec_args(&areal_local_service::LocalArgs {
                        desktop_config: Some(deployment_path),
                        data_dir: Some(data_dir),
                        ..options.clone()
                    })?;
                if !mcp.is_empty() {
                    // 单次运行的 MCP 合并进本次临时工具扩展文件，作为部署声明的服务，不写进用户插件库。
                    let mut extensions = match &input.tool_extensions_file {
                        Some(path) => serde_json::from_slice(&std::fs::read(path)?)
                            .context("invalid tool extensions JSON")?,
                        None => json!({}),
                    };
                    let fields = extensions
                        .as_object_mut()
                        .context("tool extensions must be an object")?;
                    if args.strict_mcp_config {
                        fields.remove("mcpServers");
                    }
                    let servers = fields
                        .entry("mcpServers")
                        .or_insert_with(|| json!({}))
                        .as_object_mut()
                        .context("tool extensions mcpServers must be an object")?;
                    for (id, config) in &mcp {
                        ensure!(
                            servers.insert(id.clone(), config.clone()).is_none(),
                            "--mcp-config server duplicates a configured MCP server"
                        );
                    }
                    let path = stage.join("tool-extensions.json");
                    protected(&path, &serde_json::to_vec(&extensions)?)?;
                    input.launch_inputs.environment.insert(
                        "AREAL_HARNESS_TOOL_EXTENSIONS".into(),
                        path.to_string_lossy().into_owned(),
                    );
                }
                for (name, value) in &env {
                    if let Some(old) = input.credentials.insert(name.clone(), value.clone()) {
                        ensure!(&old == value, "conflicting model and MCP environment");
                    }
                    if !input.launch_inputs.credential_names.contains(name) {
                        input.launch_inputs.credential_names.push(name.clone());
                    }
                }
                Ok(input)
            };
        let profile = args
            .agent
            .as_deref()
            .map(areal_local_service::parse_agent_profile)
            .transpose()?
            .map(|profile| json!(profile))
            .or_else(|| Some(json!({"id":profile["id"],"revision":profile["revision"]})));
        if args.ephemeral {
            let client = areal_host::Client::connect_or_start().await?;
            let socket = client
                .ephemeral_stream(|stage| resolve(stage, stage.join("state")))
                .await?;
            return Ok(Self {
                route: Route::Ephemeral(Box::new(std::sync::Mutex::new(Some(
                    crate::rpc::Rpc::from_socket(socket),
                )))),
                profile,
                run: None,
            });
        }
        let run = SessionRun::acquire(args, &workspace)?;
        let prepare = || -> Result<_> {
            let stage = tempfile::Builder::new()
                .prefix("launch-")
                .tempdir_in(&run.dir)?;
            let input = resolve(stage.path(), run.dir.join("state"))?;
            Ok((stage, input))
        };
        let (_stage, input) = prepare()?;
        let client = areal_host::Client::connect_or_start().await?;
        // 任务凭据只在 Runtime 启动时接收：带任务凭据就重启空闲服务刷新成本次的；
        // 服务正忙时直接报错，不让本次运行沿用上一个任务的身份。
        let opened = match if !args.task_credential_command.is_empty() {
            client
                .restart(input, areal_host::StopStrategy::IfIdle)
                .await
        } else {
            client.open(input).await
        } {
            // 续接时本进程独占这个会话（client.lock）；权限等启动参数变了，由它显式重启空闲的会话服务。
            Err(error)
                if args.resume.is_some()
                    && format!("{error:#}")
                        .contains(areal_local_service::CONFIGURATION_CONFLICT) =>
            {
                let (_stage, input) = prepare()?;
                client
                    .restart(input, areal_host::StopStrategy::IfIdle)
                    .await?
            }
            opened => opened?,
        };
        let service = opened.service()?;
        let identity = service.identity.clone();
        Ok(Self {
            route: Route::Project {
                host: Box::new(client),
                project_id: opened.project.registration.project_id,
                identity,
            },
            profile,
            run: Some(run),
        })
    }
    pub fn can_reconnect(&self) -> bool {
        !matches!(self.route, Route::External { .. } | Route::Ephemeral(_))
    }
    pub async fn connect(&self) -> Result<crate::rpc::Rpc> {
        use crate::rpc::Rpc;
        match &self.route {
            Route::Ephemeral(rpc) => rpc
                .lock()
                .unwrap()
                .take()
                .context("Ephemeral stream disconnected; original result is UNKNOWN"),
            Route::Project {
                host,
                project_id,
                identity,
            } => Ok(Rpc::from_socket(
                host.project_stream(project_id, identity).await?,
            )),
            Route::External { endpoint, token } => Rpc::connect(endpoint, token).await,
            #[cfg(test)]
            Route::Rotatable(slot) => {
                let (endpoint, token) = slot.lock().unwrap().clone();
                Rpc::connect(&endpoint, &token).await
            }
        }
    }
    #[cfg(test)]
    pub fn for_test_rotatable(slot: std::sync::Arc<std::sync::Mutex<(String, String)>>) -> Self {
        Self {
            route: Route::Rotatable(slot),
            profile: None,
            run: None,
        }
    }
    pub fn record(&self, session: &str, workspace: &str) -> Result<()> {
        if let Some(run) = &self.run {
            let path = run.mapping.join(format!("{session}.json"));
            if !path.exists() {
                protected(
                    &path,
                    &serde_json::to_vec(
                        &json!({"version":1,"runId":run.dir.file_name().unwrap().to_string_lossy(),"workspace":workspace}),
                    )?,
                )?;
            }
        }
        Ok(())
    }
}

#[test]
fn cli_profile_versions_separate_window_process_authority() {
    let ordinary = builtin_profile("", &[], false, false);
    let writable = builtin_profile("", &[], false, true);
    let plan = builtin_profile("", &[], true, true);
    assert_eq!(writable["allowConnectionProcesses"], true);
    assert_eq!(writable["allowThreadProcesses"], false);
    for denied in [ordinary, plan] {
        assert_eq!(denied["allowConnectionProcesses"], false);
        assert_ne!(denied["revision"], writable["revision"]);
    }
}

#[tokio::test]
async fn writable_model_resume_preserves_ordinary() -> Result<()> {
    writable_model_resume(false).await
}

#[tokio::test]
async fn writable_model_resume_preserves_plan() -> Result<()> {
    writable_model_resume(true).await
}

#[cfg(test)]
async fn writable_model_resume(plan: bool) -> Result<()> {
    use areal_engine::{Engine, desktop::ConfiguredModels, model::UnconfiguredModel};
    use std::{fs, sync::Arc};

    let state = tempfile::tempdir()?;
    let open = || {
        Engine::open(
            state.path(),
            Arc::new(UnconfiguredModel),
            Default::default(),
        )
    };
    let engine = open()?;
    let saved = builtin_profile("project", &[], plan, false);
    let path = state.path().join("deployment.json");
    fs::write(&path, json!({"profiles":[saved]}).to_string())?;
    engine.install_deployment(&path)?;
    let thread = engine.create("/workspace".into()).await?;
    let previous = engine
        .configure_thread(serde_json::from_value(json!({
            "threadId":thread.id,"expectedRevision":1,
            "agentProfile":{"id":saved["id"],"revision":saved["revision"]}
        }))?)
        .await?;
    engine.shutdown().await;
    drop(engine);
    // 只保留会话，验证新部署能独立解析旧版本，避免缓存目录掩盖缺失。
    fs::remove_file(state.path().join("desktop/catalog.json"))?;
    let Some(Command::Exec(args)) = MultitoolCli::try_parse_from([
        "areal",
        "exec",
        "next",
        "--resume",
        &thread.id,
        "--allow-write",
        "--model",
        "fixture:other",
    ])?
    .command
    else {
        panic!("expected exec")
    };
    let mut deployment = json!({"profiles":[]});
    let active = register_builtin(&mut deployment, &args, "project", &[])?;
    assert_eq!(active["allowConnectionProcesses"], true);
    fs::write(&path, deployment.to_string())?;
    let engine = open()?;
    engine.install_deployment(&path)?;
    engine.install_configured_models(ConfiguredModels {
        providers: serde_json::from_value(json!([{
            "id":"fixture","revision":0,"endpoint":"http://127.0.0.1:9",
            "protocol":"chatCompletions","models":["other"]
        }]))?,
        provider_ids: ["fixture".into()].into(),
        ..Default::default()
    })?;
    let (provider, model) = args.model.as_deref().unwrap().split_once(':').unwrap();
    assert_eq!(engine.read(&thread.id, false).await?.id, thread.id);
    let resumed = engine
        .configure_thread(serde_json::from_value(json!({
            "threadId":args.resume,"expectedRevision":previous.revision,
            "model":{"providerId":provider,"modelId":model}
        }))?)
        .await?;
    assert_eq!(resumed.profile, previous.profile);
    assert_eq!(resumed.read_only, plan);
    assert!(!resumed.profile.unwrap().allow_connection_processes);
    engine.shutdown().await;
    Ok(())
}
