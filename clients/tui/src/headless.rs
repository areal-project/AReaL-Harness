use crate::{client::Client, safe_text};
use anyhow::{Context, Result, bail};
use areal_protocol::Input;
use areal_protocol::desktop::VersionRef;
use serde_json::{Value, json};

// 恢复后可能先收到同一 Thread 的其他 Turn 的交互。只暂存“需要重读”的标记，
// 不凭通知猜归属，也不缓存问题正文；由 Core 的 pending 列表和本次回执共同确定目标。
#[derive(Default)]
struct HeadlessInteractions {
    early: bool,
    lookup: Option<(u64, String)>,
    interrupted: Option<String>,
}

impl HeadlessInteractions {
    fn receive(
        &mut self,
        client: &mut Client,
        event: &Value,
        thread: Option<&str>,
        turn: Option<&str>,
    ) -> Result<bool> {
        let Some(thread) = thread else {
            return Ok(false);
        };
        let requested = &event["params"]["interaction"];
        let mut interrupt = false;
        if event["method"] == "areal/interaction/requested"
            && requested["threadId"].as_str() == Some(thread)
            && let Some(candidate) = requested["turnId"].as_str()
        {
            if turn == Some(candidate) {
                interrupt = true;
            } else {
                self.early = true;
            }
        }
        if let Some((id, owner)) = &self.lookup
            && event["id"].as_u64() == Some(*id)
        {
            if turn == Some(owner.as_str()) {
                let list = event["result"]["data"]
                    .as_array()
                    .context("invalid pending interaction list")?;
                interrupt = list.iter().any(|item| {
                    item["threadId"].as_str() == Some(thread)
                        && item["turnId"].as_str() == turn
                        && item["status"] == "pending"
                });
            }
            self.lookup = None;
        }
        let Some(turn) = turn else { return Ok(false) };
        if self.interrupted.as_deref() == Some(turn) {
            return Ok(false);
        }
        if interrupt {
            if client
                .send_if_open("turn/interrupt", json!({"threadId":thread, "turnId":turn}))?
                .is_some()
            {
                self.interrupted = Some(turn.to_owned());
                return Ok(true);
            }
        } else if self.early && self.lookup.is_none() {
            self.early = false;
            self.lookup = client
                .send_if_open("areal/interaction/list", json!({"threadId":thread}))?
                .map(|id| (id, turn.to_owned()));
        }
        Ok(false)
    }
}

fn known(value: &Value, allowed: &[&'static str]) -> &'static str {
    allowed
        .iter()
        .copied()
        .find(|s| Some(*s) == value.as_str())
        .unwrap_or("unknown")
}

fn turn_failure(turn: &Value) -> String {
    let outcome = &turn["error"]["outcome"];
    let status = known(&turn["status"], &["failed", "interrupted"]);
    let code = known(
        &outcome["code"],
        &[
            "HARNESS_INTERRUPTED",
            "HARNESS_INTERNAL_ERROR",
            "AGENT_MAX_TURNS_EXCEEDED",
            "AGENT_RUN_TIMEOUT",
            "GOAL_PROGRESS_UNREPORTED",
            "GOAL_TOKEN_BUDGET",
            "LLM_CONTEXT_WINDOW_EXCEEDED",
            "LLM_OUTPUT_TOKEN_LIMIT_EXCEEDED",
            "LLM_RESPONSE_FAILED",
            "LLM_RESPONSE_TIMEOUT",
            "MODEL_PARAMETER_UNSUPPORTED",
            "MODEL_REQUEST_TOO_LARGE",
            "MODEL_SHARED_BUDGET_EXHAUSTED",
        ],
    );
    let mut message = format!("turn ended: {status}; outcome={code}");
    let reason = known(
        &outcome["details"]["reason"],
        &[
            "stop_requested",
            "managed_stop_requested",
            "core_shutdown_observed",
            "cancellation_origin_unknown",
            "response_timeout",
            "provider_length_stop",
            "empty_completion",
            "invalid_tool_arguments",
            "pending_verification",
            "unknown_process_outcome",
            "unknown_tool_outcome",
            "persist_failed",
            "transport",
            "rate_limited",
            "unavailable",
            "incomplete_stream",
            "http_error",
            "request_body_too_large",
        ],
    );
    if reason != "unknown" {
        message.push_str(&format!("; reason={reason}"));
    }
    if let Some(status) = outcome["details"]["httpStatus"]
        .as_u64()
        .filter(|s| (100..=599).contains(s))
    {
        message.push_str(&format!("; HTTP {status}"));
    }
    message
}

#[cfg(test)]
pub(crate) async fn run(
    client: &mut Client,
    resume: Option<String>,
    input: Vec<Input>,
) -> Result<()> {
    run_with_profile(client, resume, input, None, false).await
}

pub(crate) async fn run_with_profile(
    client: &mut Client,
    resume: Option<String>,
    input: Vec<Input>,
    agent_profile: Option<VersionRef>,
    no_session_name: bool,
) -> Result<()> {
    anyhow::ensure!(
        resume.is_none() || agent_profile.is_none(),
        "--agent cannot be used when resuming a thread"
    );
    if no_session_name {
        // 能力检查先于会话创建；旧 Core 不能静默忽略显式选项。
        let capability = client.send("areal/capabilities", json!({}))?;
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            loop {
                let event = client.recv().await?;
                if event["id"] == capability {
                    anyhow::ensure!(
                        event["result"]["features"]["automaticSessionName"] == true,
                        "Core does not support --no-session-name; upgrade Core before submitting the task"
                    );
                    return Ok::<_, anyhow::Error>(());
                }
            }
        })
        .await
        .context("timed out checking automatic session naming support")??;
    }
    let id = match resume {
        Some(id) => client.send("areal/thread/observe", json!({"threadId":id}))?,
        None => match agent_profile {
            Some(profile) => client.send(
                "areal/thread/start",
                json!({"requestId":crate::goal_request_id(),"agentProfile":profile}),
            )?,
            None => client.send("thread/start", json!({}))?,
        },
    };
    let mut target_thread = None;
    let mut start_id = None;
    let mut configure_id = None;
    let mut config_revision = None;
    let mut target_turn = None;
    let mut interactions = HeadlessInteractions::default();
    loop {
        // Core owns the configured Turn and stream deadlines, including long tasks.
        let event = match client.recv().await {
            Err(error) if start_id.is_some() => {
                bail!("{error}; turn outcome unknown; inspect the session before retrying")
            }
            other => other?,
        };
        if let Some(error) = event.get("error") {
            bail!("{}", error["message"]);
        }
        let mut ready_to_start = false;
        if event["id"] == id {
            let thread = &event["result"]["thread"];
            let thread_id = thread["id"]
                .as_str()
                .context("missing thread id")?
                .to_owned();
            eprintln!("Thread: {thread_id}");
            if no_session_name {
                let config = &thread["desktop"]["configuration"];
                let revision = if config.is_null() {
                    areal_protocol::desktop::EffectiveConfig::default().revision
                } else {
                    config["revision"]
                        .as_u64()
                        .context("missing configuration revision")?
                };
                config_revision = Some(revision);
                if config["options"]["automaticSessionName"] != false {
                    // options 是完整替换；只改命名选择，保留已有权限与工具限制。
                    let mut options = if config["options"].is_null() {
                        json!({})
                    } else {
                        config["options"].clone()
                    };
                    options["automaticSessionName"] = json!(false);
                    configure_id = Some(client.send(
                        "areal/thread/configure",
                        json!({"requestId":crate::goal_request_id(),"threadId":thread_id,"expectedRevision":revision,"options":options}),
                    )?);
                } else {
                    ready_to_start = true;
                }
            } else {
                ready_to_start = true;
            }
            target_thread = Some(thread_id);
        }
        if configure_id.is_some() && event["id"].as_u64() == configure_id {
            config_revision = Some(
                event["result"]["revision"]
                    .as_u64()
                    .context("missing configuration revision")?,
            );
            ready_to_start = true;
        }
        if ready_to_start {
            let mut params = json!({"requestId":crate::goal_request_id(),"threadId":target_thread,"input":input,"interactionMode":"headless"});
            if let Some(revision) = config_revision {
                // 配置被其他客户端改动时由 Core 拒绝本次提交，不自行重试。
                params["expectedConfigRevision"] = json!(revision);
            }
            start_id = Some(client.send("areal/turn/start", params)?);
        }
        if start_id.is_some() && event["id"].as_u64() == start_id {
            target_turn = Some(
                event["result"]["turn"]["id"]
                    .as_str()
                    .context("missing turn id")?
                    .to_owned(),
            );
        }
        if start_id.is_some() {
            interactions.receive(
                client,
                &event,
                target_thread.as_deref(),
                target_turn.as_deref(),
            )?;
        }
        // resume 可以交付旧 Turn 的增量；只接受本次 start 响应确定的 Turn。
        let event_turn = event["params"]["turnId"]
            .as_str()
            .or_else(|| event["params"]["turn"]["id"].as_str());
        if target_turn.is_none()
            || event["params"]["threadId"].as_str() != target_thread.as_deref()
            || event_turn != target_turn.as_deref()
        {
            continue;
        }
        if event["method"] == "item/agentMessage/delta" {
            use std::io::Write;
            print!(
                "{}",
                safe_text(event["params"]["delta"].as_str().unwrap_or(""))
            );
            std::io::stdout().flush()?;
        }
        if event["method"] == "areal/item/agentMedia/available" {
            println!(
                "\nMedia: {}",
                event["params"]["item"]["media"]["uri"]
                    .as_str()
                    .unwrap_or("unavailable")
            );
        }
        if event["method"] == "turn/completed" {
            println!();
            if interactions.interrupted.as_deref() == target_turn.as_deref()
                && event["params"]["turn"]["status"] == "interrupted"
            {
                bail!(
                    "interaction required; turn interrupted. Use interactive TUI/Web or configure permissions before retrying"
                );
            }
            if event["params"]["turn"]["status"] != "completed" {
                bail!("{}", turn_failure(&event["params"]["turn"]));
            }
            return Ok(());
        }
    }
}

pub(crate) async fn goal_with_profile(
    client: &mut Client,
    resume: Option<String>,
    objective: String,
    token_budget: Option<u64>,
    agent_profile: Option<VersionRef>,
) -> Result<()> {
    anyhow::ensure!(
        resume.is_none() || agent_profile.is_none(),
        "--agent cannot be used when resuming a thread"
    );
    let start = match resume {
        Some(id) => client.send("areal/thread/observe", json!({"threadId":id}))?,
        None => match agent_profile {
            Some(profile) => client.send(
                "areal/thread/start",
                json!({"requestId":crate::goal_request_id(),"agentProfile":profile}),
            )?,
            None => client.send("thread/start", json!({}))?,
        },
    };
    let mut thread_id = None;
    let mut create = None;
    let mut get = None;
    let mut goal_id = None;
    let mut active_turn = None;
    let mut sequence = 0;
    let mut interactions = HeadlessInteractions::default();
    loop {
        let event = match client.recv().await {
            Err(error) if create.is_some() => {
                bail!("{error}; goal outcome unknown; inspect the Goal before retrying")
            }
            other => other?,
        };
        if let Some(error) = event.get("error") {
            bail!("{}", error["message"]);
        }
        if event["id"] == start {
            let thread = &event["result"]["thread"];
            let id = thread["id"]
                .as_str()
                .context("missing thread id")?
                .to_owned();
            eprintln!("Thread: {id}");
            create = Some(client.send("areal/goal/create",json!({"threadId":id,"requestId":crate::goal_request_id(),"expectedRevision":thread["goals"]["revision"].as_u64().unwrap_or(0),"objective":objective,"tokenBudget":token_budget,"interactionMode":"headless"}))?);
            thread_id = Some(id);
        }
        let created = create.is_some() && event["id"].as_u64() == create;
        if created {
            goal_id = Some(
                event["result"]["goal"]["id"]
                    .as_str()
                    .context("missing Goal id")?
                    .to_owned(),
            );
            get = client.send_if_open("areal/goal/get", json!({"threadId":thread_id}))?;
        }
        let fetched = get.is_some() && event["id"].as_u64() == get;
        let view = if fetched || created {
            &event["result"]
        } else {
            &event["params"]
        };
        let is_goal_view = (fetched || created || event["method"] == "areal/goal/updated")
            && thread_id.is_some()
            && view["threadId"].as_str() == thread_id.as_deref()
            && goal_id.is_some()
            && view["goal"]["id"].as_str() == goal_id.as_deref();
        if is_goal_view {
            let next = view["eventSequence"].as_u64().unwrap_or(0);
            if next < sequence {
                continue;
            }
            sequence = next;
            active_turn = view["goal"]["activeTurnId"].as_str().map(str::to_owned);
        }
        if create.is_some()
            && interactions.receive(client, &event, thread_id.as_deref(), active_turn.as_deref())?
        {
            eprintln!("Interaction required; interrupting. Resume with interactive TUI/Web.");
        }
        if view["threadId"].as_str() != thread_id.as_deref() {
            continue;
        }
        if event["method"] == "areal/goal/cleared" && view["goalId"].as_str() == goal_id.as_deref()
        {
            bail!("goal was cleared by another client");
        }
        if event["method"] == "item/agentMessage/delta" {
            use std::io::Write;
            print!("{}", safe_text(view["delta"].as_str().unwrap_or("")));
            std::io::stdout().flush()?;
        }
        if is_goal_view
            && view["goal"]["status"] != "active"
            && view["goal"]["activeTurnId"].is_null()
        {
            if view["goal"]["status"] == "completed" {
                println!("\nGoal: {}", view["goal"]);
                return Ok(());
            }
            let status = known(
                &view["goal"]["status"],
                &["paused", "blocked", "budgetLimited", "failed"],
            );
            let reason = known(
                &view["goal"]["reason"],
                &[
                    "user",
                    "usageUnknown",
                    "progressUnreported",
                    "goalBudget",
                    "GOAL_TOKEN_BUDGET",
                    "GOAL_TIME_BUDGET",
                ],
            );
            bail!("goal stopped: {status}; reason={reason}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use areal_protocol::notification;
    use std::time::Duration;
    use tokio::sync::mpsc;

    #[tokio::test]
    async fn naming_opt_out_rejects_old_core_before_creating_a_thread() {
        let (tx, mut requests) = mpsc::channel(8);
        let (events, rx) = mpsc::channel(8);
        let mut client = Client::for_test(tx, rx);
        let task = tokio::spawn(async move {
            run_with_profile(&mut client, None, vec![Input::text("fixture")], None, true).await
        });
        let capability = requests.recv().await.unwrap();
        assert_eq!(capability["method"], "areal/capabilities");
        events
            .send(json!({"id":capability["id"],"result":{"features":{}}}))
            .await
            .unwrap();
        assert!(
            task.await
                .unwrap()
                .unwrap_err()
                .to_string()
                .contains("does not support")
        );
        assert!(requests.recv().await.is_none());
    }

    #[tokio::test]
    async fn naming_opt_out_preserves_creation_and_existing_options_before_submission() {
        for resume in [false, true] {
            let (tx, mut requests) = mpsc::channel(8);
            let (events, rx) = mpsc::channel(8);
            let mut client = Client::for_test(tx, rx);
            let task = tokio::spawn(async move {
                run_with_profile(
                    &mut client,
                    resume.then(|| "thread".into()),
                    vec![Input::text("fixture")],
                    None,
                    true,
                )
                .await
            });
            let capability = requests.recv().await.unwrap();
            events.send(json!({"id":capability["id"],"result":{"features":{"automaticSessionName":true}}})).await.unwrap();
            let create = requests.recv().await.unwrap();
            assert_eq!(
                create["method"],
                if resume {
                    "areal/thread/observe"
                } else {
                    "thread/start"
                }
            );
            let original_options = json!({"readOnly":true,"toolAllowlist":["fs_read"],"appendInstructions":"preserve context"});
            let mut thread = json!({"id":"thread"});
            if resume {
                thread["desktop"] =
                    json!({"configuration":{"revision":7,"options":original_options}});
            }
            events
                .send(json!({"id":create["id"],"result":{"thread":thread}}))
                .await
                .unwrap();
            let configure = requests.recv().await.unwrap();
            assert_eq!(configure["method"], "areal/thread/configure");
            assert_eq!(
                configure["params"]["expectedRevision"],
                if resume { 7 } else { 1 }
            );
            let mut expected_options = if resume { original_options } else { json!({}) };
            expected_options["automaticSessionName"] = json!(false);
            assert_eq!(configure["params"]["options"], expected_options);
            assert!(
                requests.try_recv().is_err(),
                "task must wait for configuration acceptance"
            );
            events
                .send(json!({"id":configure["id"],"result":{"revision":8}}))
                .await
                .unwrap();
            let start = requests.recv().await.unwrap();
            assert_eq!(start["method"], "areal/turn/start");
            assert_eq!(start["params"]["expectedConfigRevision"], 8);
            events
                .send(json!({"id":start["id"],"result":{"turn":{"id":"turn"}}}))
                .await
                .unwrap();
            events
                .send(notification(
                    "turn/completed",
                    json!({"threadId":"thread","turn":{"id":"turn","status":"completed"}}),
                ))
                .await
                .unwrap();
            task.await.unwrap().unwrap();
        }
    }

    #[tokio::test]
    async fn naming_opt_out_keeps_configuration_conflicts_terminal() {
        let (tx, mut requests) = mpsc::channel(8);
        let (events, rx) = mpsc::channel(8);
        let mut client = Client::for_test(tx, rx);
        let task = tokio::spawn(async move {
            run_with_profile(
                &mut client,
                Some("thread".into()),
                vec![Input::text("fixture")],
                None,
                true,
            )
            .await
        });
        let capability = requests.recv().await.unwrap();
        events
            .send(
                json!({"id":capability["id"],"result":{"features":{"automaticSessionName":true}}}),
            )
            .await
            .unwrap();
        let observe = requests.recv().await.unwrap();
        events.send(json!({"id":observe["id"],"result":{"thread":{"id":"thread","desktop":{"configuration":{"revision":9,"options":{"automaticSessionName":false}}}}}})).await.unwrap();
        let start = requests.recv().await.unwrap();
        assert_eq!(start["method"], "areal/turn/start");
        assert_eq!(start["params"]["expectedConfigRevision"], 9);
        events
            .send(json!({"id":start["id"],"error":{"message":"configuration conflict"}}))
            .await
            .unwrap();
        assert!(
            task.await
                .unwrap()
                .unwrap_err()
                .to_string()
                .contains("configuration conflict")
        );
        assert!(requests.recv().await.is_none());
    }

    #[tokio::test]
    async fn headless_interrupts_when_approval_requires_a_human() {
        let (tx, mut requests) = mpsc::channel(8);
        let (events, rx) = mpsc::channel(8);
        let mut client = Client::for_test(tx, rx);
        let task =
            tokio::spawn(async move { run(&mut client, None, vec![Input::text("fixture")]).await });
        let create = requests.recv().await.unwrap();
        events
            .send(json!({"id":create["id"],"result":{"thread":{"id":"thread"}}}))
            .await
            .unwrap();
        let start = requests.recv().await.unwrap();
        events
            .send(json!({"id":start["id"],"result":{"turn":{"id":"turn"}}}))
            .await
            .unwrap();
        events
            .send(notification(
                "areal/interaction/requested",
                json!({"interaction":{"threadId":"thread","turnId":"turn","kind":"approval"}}),
            ))
            .await
            .unwrap();
        let interrupt = requests.recv().await.unwrap();
        assert_eq!(interrupt["method"], "turn/interrupt");
        assert!(!task.is_finished());
        events
            .send(notification(
                "turn/completed",
                json!({"threadId":"thread","turn":{"id":"turn","status":"interrupted"}}),
            ))
            .await
            .unwrap();
        assert!(
            task.await
                .unwrap()
                .unwrap_err()
                .to_string()
                .contains("interaction required")
        );
    }

    #[tokio::test(start_paused = true)]
    async fn headless_waits_for_core_beyond_six_minutes() {
        let (tx, mut requests) = mpsc::channel(8);
        let (events, rx) = mpsc::channel(8);
        let mut client = Client::for_test(tx, rx);
        let run = tokio::spawn(async move {
            run(
                &mut client,
                None,
                vec![
                    Input::text("long task"),
                    Input::LocalImage {
                        path: "/problem_assets/screenshot.png".into(),
                        detail: None,
                    },
                ],
            )
            .await
        });
        let create = requests.recv().await.unwrap();
        events
            .send(json!({"id":create["id"],"result":{"thread":{"id":"thread"}}}))
            .await
            .unwrap();
        let start = requests.recv().await.unwrap();
        assert_eq!(start["params"]["input"][1]["type"], "localImage");
        assert_eq!(
            start["params"]["input"][1]["path"],
            "/problem_assets/screenshot.png"
        );
        events
            .send(json!({"id":start["id"],"result":{"turn":{"id":"turn"}}}))
            .await
            .unwrap();
        tokio::time::advance(Duration::from_secs(361)).await;
        tokio::task::yield_now().await;
        assert!(
            !run.is_finished(),
            "client must respect Core's Turn deadline"
        );
        events
            .send(notification(
                "turn/completed",
                json!({"threadId":"thread","turn":{"id":"turn","status":"completed"}}),
            ))
            .await
            .unwrap();
        run.await.unwrap().unwrap();
    }

    #[tokio::test]
    async fn headless_resume_waits_for_its_own_turn_completion() {
        let (tx, mut requests) = mpsc::channel(8);
        let (events, rx) = mpsc::channel(8);
        let mut client = Client::for_test(tx, rx);
        let run = tokio::spawn(async move {
            run(
                &mut client,
                Some("thread-fixture".into()),
                vec![Input::text("new request")],
            )
            .await
        });
        let resume = requests.recv().await.unwrap();
        events
            .send(json!({"id":resume["id"],"result":{"thread":{"id":"thread-fixture"}}}))
            .await
            .unwrap();
        let start = requests.recv().await.unwrap();
        assert_eq!(start["method"], "areal/turn/start");
        // 恢复基线之后的旧 Turn 事件可以先于本次 turn/start 响应到达。
        events
            .send(notification(
                "turn/completed",
                json!({"threadId":"thread-fixture","turn":{"id":"old-turn","status":"completed"}}),
            ))
            .await
            .unwrap();
        let _ = events
            .send(json!({"id":start["id"],"result":{"turn":{"id":"new-turn"}}}))
            .await;
        let _ = events
            .send(notification(
                "turn/completed",
                json!({"threadId":"thread-fixture","turn":{"id":"new-turn","status":"failed"}}),
            ))
            .await;
        let result = tokio::time::timeout(Duration::from_secs(2), run)
            .await
            .unwrap()
            .unwrap();
        assert!(
            result
                .unwrap_err()
                .to_string()
                .contains("turn ended: failed")
        );
    }
}

#[cfg(test)]
mod interaction_identity_tests {
    use super::*;
    use tokio::sync::mpsc;

    async fn early_interactions(goal: bool, own: bool) {
        let (tx, mut requests) = mpsc::channel(16);
        let (events, rx) = mpsc::channel(16);
        let mut client = Client::for_test(tx, rx);
        let peer = tokio::spawn(async move {
            let observe = requests.recv().await.unwrap();
            events
                .send(json!({"id":observe["id"],"result":{"thread":{"id":"shared"}}}))
                .await
                .unwrap();
            let start = requests.recv().await.unwrap();
            let method = if goal {
                "areal/goal/create"
            } else {
                "areal/turn/start"
            };
            assert_eq!(start["method"], method);
            let pending = |id| json!({"threadId":"shared","turnId":id,"status":"pending"});
            for &id in if own {
                &["other", "own"][..]
            } else {
                &["other"][..]
            } {
                events.send(json!({"method":"areal/interaction/requested","params":{"interaction":pending(id)}})).await.unwrap();
            }
            let view = |seq, turn: Option<&str>, status| json!({"threadId":"shared","eventSequence":seq,"goal":{"id":"g","activeTurnId":turn,"status":status}});
            let result = if goal {
                view(2, Some("own"), "active")
            } else {
                json!({"turn":{"id":"own"}})
            };
            events
                .send(json!({"id":start["id"],"result":result}))
                .await
                .unwrap();
            if goal {
                let get = requests.recv().await.unwrap();
                assert_eq!(get["method"], "areal/goal/get");
                // 旧快照里的活动 Turn 不得覆盖该 Goal 较新的所有者。
                events
                    .send(json!({"id":get["id"],"result":view(1,Some("other"),"active")}))
                    .await
                    .unwrap();
            }
            let lookup = requests.recv().await.unwrap();
            assert_eq!(
                lookup["method"], "areal/interaction/list",
                "cannot interrupt before binding the submitted operation"
            );
            let mut list = vec![pending("other")];
            if own {
                list.push(pending("own"));
            }
            events
                .send(json!({"id":lookup["id"],"result":{"revision":1,"data":list}}))
                .await
                .unwrap();
            if own {
                let stop = requests.recv().await.unwrap();
                assert_eq!(stop["method"], "turn/interrupt");
                assert_eq!(stop["params"], json!({"threadId":"shared","turnId":"own"}));
            }
            let terminal = if goal {
                json!({"method":"areal/goal/updated","params":view(3,None,"completed")})
            } else {
                json!({"method":"turn/completed","params":{"threadId":"shared","turn":{"id":"own","status":"completed"}}})
            };
            events.send(terminal).await.unwrap();
            assert!(requests.recv().await.is_none());
        });
        let result = if goal {
            goal_with_profile(
                &mut client,
                Some("shared".into()),
                "fixture".into(),
                None,
                None,
            )
            .await
        } else {
            run(
                &mut client,
                Some("shared".into()),
                vec![Input::text("fixture")],
            )
            .await
        };
        drop(client);
        peer.await.unwrap();
        result.unwrap();
    }

    #[tokio::test]
    async fn resumed_turn_checks_pending_owner_before_interrupting_early_approvals() {
        for own in [false, true] {
            early_interactions(false, own).await;
        }
    }

    #[tokio::test]
    async fn resumed_goal_never_interrupts_another_turn_of_the_thread() {
        for own in [false, true] {
            early_interactions(true, own).await;
        }
    }

    #[test]
    fn failed_turn_reports_classified_cause_without_projecting_turn_contents() {
        let turn = json!({"id":"private-id","status":"interrupted","items":[{"text":"private prompt and model output"}],
            "error":{"message":"private path","outcome":{"code":"HARNESS_INTERRUPTED","details":{"reason":"core_shutdown_observed","other":"private detail"}}}});
        assert_eq!(
            turn_failure(&turn),
            "turn ended: interrupted; outcome=HARNESS_INTERRUPTED; reason=core_shutdown_observed"
        );
        let turn = json!({"status":"failed","error":{"outcome":{"code":"PRIVATE_TOKEN","details":{"reason":"private data","httpStatus":429}}}});
        assert_eq!(
            turn_failure(&turn),
            "turn ended: failed; outcome=unknown; HTTP 429"
        );
    }
}
