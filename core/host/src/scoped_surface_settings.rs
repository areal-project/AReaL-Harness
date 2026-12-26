//! Settings 使用普通工作台的执行和持久回执，入口参数及出口投影在此封闭。
use super::*;
use crate::server::{library_commands, library_store, worktree_catalog};
use serde::Deserialize;

pub(super) const READS: &[&str] = &[
    "analytics.read",
    "browser.runtime.status",
    "browser.provider.effective",
    "projectless.summary",
    "plugins.read",
    "manage.read",
    "worktree.read",
    "desktop.command",
    "providers.read",
    "trajectory.read",
];
const WRITES: &[(&str, &str)] = &[
    ("library.command", "settings"),
    ("worktree.command", "worktreeSettings"),
    ("providers.command", "default"),
    ("providers.command", "defaultAndApply"),
    ("trajectory.command", "setEnabled"),
    ("trajectory.command", "retry"),
];

pub(super) fn fields(value: &Value, allowed: &[&str]) -> bool {
    value
        .as_object()
        .is_some_and(|o| o.keys().all(|k| allowed.contains(&k.as_str())))
}
fn text(value: &Value) -> bool {
    value.as_str().is_some_and(|s| {
        !s.trim().is_empty() && s.len() <= 4096 && !s.chars().any(char::is_control)
    })
}
fn reference(v: &Value, a: &str, b: &str) -> bool {
    fields(v, &[a, b]) && text(&v[a]) && text(&v[b])
}
fn target(host: &Host, source: &str, v: &Value) -> Option<String> {
    let id = v["projectId"].as_str().filter(|id| identifier(id))?;
    let project = worktree_catalog::project(host, source, id).ok()?;
    if source == "host" && !matches!(project.source, crate::ProjectSource::Cli) {
        return None;
    }
    Some(project.project_id)
}

impl ScopedSurfacePrincipal {
    pub(in crate::server) fn settings_source(&self) -> Option<&str> {
        self.source.as_deref().filter(|_| self.manage)
    }

    pub(super) fn offers(&self, method: &str) -> bool {
        matches!(
            method,
            "analytics.read" | "browser.runtime.status" | "browser.provider.effective"
        ) || self.settings_source().is_some()
            && (READS.contains(&method)
                || !self.read_only && WRITES.iter().any(|&(m, _)| m == method))
    }

    pub(in crate::server) fn settings_capabilities(&self) -> Value {
        let pages: &[&str] = if self.settings_source().is_some() {
            &[
                "general",
                "appearance",
                "usage",
                "plugins",
                "browser",
                "Worktrees",
                "hooks",
                "providers",
                "session",
                "Cloud",
                "trajectory",
                "mobile",
                "Labs",
                "diagnostics",
            ]
        } else {
            &["appearance", "usage", "browser", "Labs"]
        };
        let writable_ops = WRITES
            .iter()
            .filter(|(method, _)| self.offers(method))
            .map(|(method, op)| format!("{method}.{op}"))
            .collect::<Vec<_>>();
        json!({"pages":pages,"writableOps":writable_ops})
    }

    pub(super) fn settings_allows(&self, host: &Host, raw: &Value) -> bool {
        let method = raw["method"].as_str().unwrap_or_default();
        let p = &raw["params"];
        let op = p["operation"].as_str().unwrap_or_default();
        if !self.offers(method) || !fields(raw, &["version", "id", "method", "params", "commandId"])
        {
            return false;
        }
        if WRITES.contains(&(method, op)) {
            if !raw["commandId"].as_str().is_some_and(|s| {
                uuid::Uuid::parse_str(s).is_ok_and(|id| !id.is_nil() && id.to_string() == s)
            }) {
                return false;
            }
        } else if raw.get("commandId").is_some() || !READS.contains(&method) {
            return false;
        }
        if matches!(
            method,
            "analytics.read"
                | "browser.runtime.status"
                | "browser.provider.effective"
                | "projectless.summary"
        ) {
            return p == &json!({});
        }
        let Some(source) = self.settings_source() else {
            return false;
        };
        if p["sourceId"] != source {
            return false;
        }
        let bound = |v| target(host, source, v).is_some();
        match (method, op) {
            ("library.command", "settings") => {
                fields(p, &["sourceId", "operation", "key", "value"])
                    && p["key"].as_str().is_some_and(|k| {
                        setting(k)
                            && library_commands::validate_non_navigation_setting(k, &p["value"])
                                .is_ok()
                    })
            }
            ("plugins.read", "plugins" | "mcp") => {
                fields(p, &["sourceId", "operation", "projectId"]) && bound(p)
            }
            ("plugins.read", "plugin") => {
                fields(p, &["sourceId", "operation", "projectId", "id"])
                    && text(&p["id"])
                    && bound(p)
            }
            ("manage.read", "skills" | "skill") => {
                let mut allowed = vec![
                    "sourceId",
                    "operation",
                    "projectId",
                    "threadId",
                    "agentProfile",
                ];
                if op == "skill" {
                    allowed.push("skill");
                    if !reference(&p["skill"], "id", "revision") {
                        return false;
                    }
                }
                fields(p, &allowed)
                    && p.get("threadId").is_none_or(text)
                    && p.get("agentProfile")
                        .is_none_or(|v| reference(v, "id", "revision"))
                    && bound(p)
            }
            ("worktree.read", "worktreeList") => {
                fields(p, &["sourceId", "operation", "projectId"])
                    && (p.get("projectId").is_none() || bound(p))
            }
            ("worktree.read", "worktreeOptions") => {
                fields(p, &["sourceId", "operation", "projectId"]) && bound(p)
            }
            ("worktree.read", "worktreeRead") => {
                fields(
                    p,
                    &[
                        "sourceId",
                        "operation",
                        "projectId",
                        "requestId",
                        "snapshotOnly",
                    ],
                ) && p["requestId"]
                    .as_str()
                    .is_some_and(|s| uuid::Uuid::parse_str(s).is_ok())
                    && p.get("snapshotOnly").is_none_or(|v| v == true)
                    && bound(p)
            }
            ("worktree.command", "worktreeSettings") => {
                fields(
                    p,
                    &[
                        "sourceId",
                        "operation",
                        "projectId",
                        "expectedRevision",
                        "branchPrefix",
                    ],
                ) && p["expectedRevision"].is_u64()
                    && p["branchPrefix"].as_str().is_some_and(|v| {
                        !v.is_empty()
                            && v.len() <= 120
                            && !v.starts_with(['-', '/'])
                            && !v.contains("..")
                            && !v.ends_with('/')
                            && !v.contains("//")
                            && v.bytes()
                                .all(|b| b.is_ascii_alphanumeric() || b"_-./".contains(&b))
                    })
                    && bound(p)
            }
            ("providers.read", "list")
            | ("trajectory.read", "status")
            | ("trajectory.command", "retry") => fields(p, &["sourceId", "operation"]),
            ("providers.command", "default" | "defaultAndApply") => {
                fields(p, &["sourceId", "operation", "model", "expectedRevision"])
                    && text(&p["expectedRevision"])
                    && (p["model"].is_object() && reference(&p["model"], "providerId", "modelId"))
            }
            ("trajectory.command", "setEnabled") => {
                fields(p, &["sourceId", "operation", "enabled", "expectedRevision"])
                    && p["enabled"].is_boolean()
                    && text(&p["expectedRevision"])
            }
            ("desktop.command", _) if fields(p, &["sourceId", "command", "request"]) => {
                let request = &p["request"];
                match (p["command"].as_str(), request["operation"].as_str()) {
                    (Some("resources"), Some("hooks" | "status"))
                    | (Some("cloud" | "remoteControl"), Some("status")) => {
                        fields(request, &["operation"])
                    }
                    (Some("manage"), Some("inspect")) => {
                        fields(request, &["operation", "projectId", "threadId"])
                            && text(&request["threadId"])
                            && bound(request)
                    }
                    _ => false,
                }
            }
            _ => false,
        }
    }
}

impl Client {
    pub(super) async fn settings_request(
        &mut self,
        host: &Rc<Host>,
        mut request: Value,
    ) -> Result<Value> {
        let method = request["method"].as_str().context("FORBIDDEN")?.to_owned();
        let params = &mut request["params"];
        // 旧的 General 客户端由 Host 补来源。新领域写必须显式带来源。
        if method == "library.command" && params.is_object() && params.get("sourceId").is_none() {
            params["sourceId"] = json!(self.principal.source);
        }
        ensure!(self.principal.allows(host, &request), "FORBIDDEN");
        request.as_object_mut().unwrap().remove("version");
        let params = &mut request["params"];
        match method.as_str() {
            "browser.runtime.status" => {
                return host.browsers().runtime_projection(
                    host,
                    self.principal.device.is_none() && !self.principal.read_only,
                    false,
                );
            }
            "browser.provider.effective" => return Ok(host.browsers().router.effective(host)),
            "projectless.summary" => {
                let library = library_store::read_source(
                    host,
                    self.principal.settings_source().context("FORBIDDEN")?,
                )?;
                return Ok(
                    json!({"directoryConfigured": library["settings"]["projectlessDirectory"].as_str().is_some_and(|v| Path::new(v).is_absolute())}),
                );
            }
            "providers.read" => {
                // 普通列表还会导入旧配置并启动凭据检查。限域读仅查看当前配置。
                let source = self.principal.settings_source().context("FORBIDDEN")?;
                let options = host.gateway.workbench.utility_options(source)?;
                let catalog =
                    crate::server::workbench_utility::models_catalog(host, source, &options)?;
                return Ok(provider(&catalog, true));
            }
            "plugins.read" => {
                // 插件库优先识别规范 ID。先在本来源解析别名，防止与其它项目 ID 重名。
                let id = target(
                    host,
                    self.principal.settings_source().context("FORBIDDEN")?,
                    params,
                )
                .context("FORBIDDEN")?;
                params.as_object_mut().unwrap().remove("sourceId");
                params["projectId"] = json!(id);
            }
            "worktree.read" if params["operation"] == "worktreeOptions" => {
                // 不让普通选项查询的 ensure 路径启动离线项目。
                let id = target(
                    host,
                    self.principal.settings_source().context("FORBIDDEN")?,
                    params,
                )
                .context("FORBIDDEN")?;
                host.schedules
                    .connections
                    .shared_identity(host, &id)
                    .context("RESOURCE_UNAVAILABLE")?;
            }
            "worktree.read" if params["operation"] == "worktreeRead" => {
                // 普通读可能触发后台对账和记录更新。
                params["snapshotOnly"] = json!(true);
            }
            _ => {}
        }
        let value = self.local.request(&request).await?;
        let mut projected = project(&method, &request["params"], value)?;
        if method == "desktop.command"
            && request["params"]["command"] == "resources"
            && request["params"]["request"]["operation"] == "status"
        {
            projected["host"] = json!({"generation":host.identity.generation,"executableVersion":host.identity.executable_version});
        }
        Ok(projected)
    }
}

// 只复制标量，嵌套对象各自有独立字段表。新增的领域字段不会自动进入网页。
fn pick(value: &Value, keys: &[&str]) -> Value {
    Value::Object(
        keys.iter()
            .filter_map(|&key| {
                value
                    .get(key)
                    .filter(|v| !v.is_array() && !v.is_object())
                    .map(|v| (key.into(), v.clone()))
            })
            .collect(),
    )
}
fn rows(value: &Value, keys: &[&str]) -> Value {
    Value::Array(
        value
            .as_array()
            .into_iter()
            .flatten()
            .map(|v| pick(v, keys))
            .collect(),
    )
}
fn provider(value: &Value, list: bool) -> Value {
    let mut result = pick(value, &["revision", "pendingApply"]);
    result["providerRevision"] = result["revision"].clone();
    result["defaultModel"] = if value["defaultModel"].is_object() {
        pick(&value["defaultModel"], &["providerId", "modelId"])
    } else {
        Value::Null
    };
    if list {
        result["data"] = Value::Array(
            value["data"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|v| {
                    let mut row = pick(v, &["id", "name", "enabled", "protocol"]);
                    row["models"] = rows(&v["models"], &["id", "name", "enabled"]);
                    row
                })
                .collect(),
        );
    }
    result
}
fn trajectory(value: &Value) -> Value {
    let mut result = pick(
        value,
        &[
            "enabled",
            "state",
            "config_revision",
            "worker_running",
            "last_success_at",
            "capture_apply_pending",
        ],
    );
    result["queue"] = pick(
        &value["queue"],
        &[
            "pending",
            "uploading",
            "failed",
            "uploaded",
            "evicted",
            "bytes",
            "max_bytes",
            "dropped_memory",
            "dropped_oversize",
        ],
    );
    result
}
fn desktop(command: &Value, operation: &Value, v: &Value) -> Result<Value> {
    Ok(match (command.as_str(), operation.as_str()) {
        (Some("cloud"), Some("status")) => pick(v, &["tokenConfigured"]),
        (Some("remoteControl"), Some("status")) => {
            let mut result = pick(v, &["enabled", "connected", "directEnabled"]);
            result["deviceGrants"] = rows(
                &v["deviceGrants"],
                &["displayName", "online", "status", "lastSeenAt"],
            );
            result
        }
        (Some("resources"), Some("hooks")) => {
            json!({"revision":v["revision"].as_str(),"hooks":rows(&v["hooks"],&["name","event","timeoutMs","enabled"])})
        }
        (Some("resources"), Some("status")) => {
            let mut result = pick(v, &["connected", "busy", "providerUpdating", "starting"]);
            result["projects"] = rows(
                &v["projects"],
                &[
                    "projectId",
                    "started",
                    "observation",
                    "generation",
                    "activeTurns",
                    "activeTasks",
                    "waitingMessages",
                    "unresolvedTools",
                    "restartSafe",
                ],
            );
            result
        }
        (Some("manage"), Some("inspect")) => {
            let c = &v["configuration"];
            let mut config = pick(c, &["revision"]);
            config["model"] = pick(&c["model"], &["providerId", "modelId"]);
            config["options"] = pick(
                &c["options"],
                &["readOnly", "permissionPreset", "maxModelRounds"],
            );
            config["parameters"] = pick(
                &c["parameters"],
                &[
                    "temperature",
                    "maxOutputTokens",
                    "reasoningEffort",
                    "serviceTier",
                ],
            );
            json!({"configuration":config})
        }
        _ => anyhow::bail!("FORBIDDEN"),
    })
}
// 只透传工作台已有的结算元数据。回执按原方法另行投影，不从有无回执推断结算。
#[derive(serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct CommandStatus {
    command_id: String,
    method: String,
    admission_state: String,
    submission_unknown: bool,
}

#[derive(serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ErrorStatus {
    code: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    diagnostic_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    retryable: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    submission_unknown: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    command_id: Option<String>,
}

pub(super) fn error(mut value: Value) -> Result<Value> {
    if !value["commandId"].is_string() {
        value
            .as_object_mut()
            .context("INVALID_RESPONSE")?
            .remove("commandId");
    }
    let mut result = serde_json::to_value(serde_json::from_value::<ErrorStatus>(value)?)?;
    result["message"] = json!("Host command failed");
    Ok(result)
}

fn project(method: &str, params: &Value, v: Value) -> Result<Value> {
    let plugin = &[
        "id",
        "name",
        "displayName",
        "revision",
        "installed",
        "enabled",
        "version",
    ];
    let prefs = &[
        "branchPrefix",
        "fetchBeforeCreate",
        "autoCleanup",
        "keepCount",
    ];
    Ok(match method {
        "analytics.read" => {
            let mut result = pick(
                &v,
                &[
                    "since",
                    "today",
                    "yesterday",
                    "activeMs",
                    "activeDays",
                    "streak",
                    "longestStreak",
                    "tokens",
                    "undatedTokens",
                    "reportedTurns",
                    "skillCalls",
                    "undatedSkills",
                    "syncing",
                ],
            );
            result["days"] = Value::Object(
                v["days"]
                    .as_object()
                    .into_iter()
                    .flatten()
                    .map(|(k, day)| (k.clone(), pick(day, &["activeMs", "tokens", "skillCalls"])))
                    .collect(),
            );
            result
        }
        "desktop.command" => desktop(&params["command"], &params["request"]["operation"], &v)?,
        "trajectory.read" => trajectory(&v),
        "plugins.read" if params["operation"] == "plugin" => pick(&v, plugin),
        "plugins.read" => json!({"revision":v["revision"].as_u64(),"data":rows(&v["data"],plugin)}),
        "manage.read" if params["operation"] == "skills" => {
            json!({"data":rows(&v["data"],&["id","name","revision","available"])})
        }
        "manage.read" => pick(&v, &["id", "revision", "sizeBytes"]),
        "worktree.read" => {
            let mut result = pick(
                &v,
                &["revision", "state", "deleted", "branch", "currentBranch"],
            );
            if v["settings"].is_object() {
                result["settings"] = pick(&v["settings"], prefs);
            }
            if v["projects"].is_array() {
                result["projects"] = rows(&v["projects"], &["id", "name"]);
            }
            if v["worktrees"].is_array() {
                result["worktrees"] = rows(
                    &v["worktrees"],
                    &["requestId", "projectId", "state", "branch", "deleted"],
                );
            }
            result
        }
        _ => {
            ensure!(v["method"] == method, "INVALID_RESPONSE");
            let mut result = serde_json::to_value(CommandStatus::deserialize(&v)?)?;
            if let Some(receipt) = v.get("receipt") {
                result["receipt"] = match method {
                    "library.command" => {
                        json!({"projects":{},"threads":{},"projectOrder":[],"sections":[],"sidebarThreadOrder":[],"sidebarRevision":0,"settings":{}})
                    }
                    "providers.command" => provider(receipt, false),
                    "trajectory.command" => trajectory(receipt),
                    "worktree.command" => pick(receipt, prefs),
                    _ => anyhow::bail!("FORBIDDEN"),
                };
            }
            result
        }
    })
}

#[test]
fn every_advertised_settings_write_parses_at_its_workbench_destination() {
    for &(method, operation) in WRITES {
        let mut params = match method {
            "library.command" => json!({"key":"preventSleep","value":true}),
            "worktree.command" => {
                json!({"projectId":"project","expectedRevision":0,"branchPrefix":"test"})
            }
            "providers.command" => {
                json!({"model":{"providerId":"a","modelId":"b"},"expectedRevision":"r"})
            }
            "trajectory.command" if operation == "setEnabled" => {
                json!({"enabled":true,"expectedRevision":"r"})
            }
            "trajectory.command" => json!({}),
            _ => panic!("missing settings fixture {method}.{operation}"),
        };
        params["sourceId"] = json!("host");
        params["operation"] = json!(operation);
        let (parsed, _) =
            workbench_route::command_params("local-desktop", method, &json!({"params":params}))
                .unwrap_or_else(|e| panic!("{method}.{operation}: {e:#}"));
        assert_eq!(parsed["operation"], operation);
    }
}

#[test]
fn scoped_settings_read_operations_reach_their_domain_parsers() {
    for (method, operation) in [
        ("worktree.read", "worktreeList"),
        ("worktree.read", "worktreeOptions"),
        ("worktree.read", "worktreeRead"),
        ("manage.read", "skills"),
        ("manage.read", "skill"),
        ("trajectory.read", "status"),
    ] {
        assert!(READS.contains(&method));
        let mut params = json!({"operation":operation,"sourceId":"host"});
        if method != "trajectory.read" {
            params["projectId"] = json!("project");
        }
        if operation == "skill" {
            params["skill"] = json!({"id":"example","revision":"r"});
        }
        if operation == "worktreeRead" {
            params["requestId"] = json!(uuid::Uuid::new_v4());
            params["snapshotOnly"] = json!(true);
        }
        let parsed = workbench_route::read_params(method, &json!({"params":params})).unwrap();
        assert_eq!(parsed["operation"], operation);
    }
    for op in ["plugins", "plugin", "mcp"] {
        assert!(crate::server::plugins::is_read(op));
    }
}
