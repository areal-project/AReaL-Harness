use crate::solve_only_http;

use areal_engine::{
    Engine, Limits,
    desktop::{SkillLocation, SkillMetadata},
    model::{Message, Model, ModelEvent, ModelStream, RequestPurpose, ToolCall, UnconfiguredModel},
};
use areal_protocol::{Input, Item, Thread, TurnStatus, desktop::VersionRef};
use async_trait::async_trait;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    fs,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

const ID: &str = "fixture";
const REV: &str = "v1";
const LIMIT: usize = 64 * 1024;

type Step = dyn Fn(usize, &[Message]) -> Vec<ModelEvent> + Send + Sync;
struct Script {
    next: AtomicUsize,
    summaries: AtomicUsize,
    step: Box<Step>,
}
impl Script {
    fn new(
        step: impl Fn(usize, &[Message]) -> Vec<ModelEvent> + Send + Sync + 'static,
    ) -> Arc<Self> {
        Arc::new(Self {
            next: AtomicUsize::new(0),
            summaries: AtomicUsize::new(0),
            step: Box::new(step),
        })
    }
}
#[async_trait]
impl Model for Script {
    fn name(&self) -> &str {
        "skill-loading-fixture"
    }
    async fn stream(&self, _: Vec<Message>) -> anyhow::Result<ModelStream> {
        unreachable!()
    }
    async fn chat_for(
        &self,
        messages: Vec<Message>,
        _: Vec<Value>,
        purpose: RequestPurpose,
    ) -> anyhow::Result<ModelStream> {
        let events = if purpose == RequestPurpose::Summary {
            self.summaries.fetch_add(1, Ordering::SeqCst);
            vec![ModelEvent::text(
                "Earlier work summarized. Reload required skill instructions before applying them.",
            )]
        } else {
            (self.step)(self.next.fetch_add(1, Ordering::SeqCst), &messages)
        };
        Ok(Box::pin(futures_util::stream::iter(
            events.into_iter().map(Ok),
        )))
    }
}
fn reference() -> VersionRef {
    VersionRef {
        id: ID.into(),
        revision: REV.into(),
    }
}
fn call(name: &str, args: Value) -> Vec<ModelEvent> {
    vec![ModelEvent::ToolCall(ToolCall {
        id: format!("{name}-{}", uuid::Uuid::new_v4()),
        name: name.into(),
        arguments: args.to_string(),
    })]
}
fn load() -> Vec<ModelEvent> {
    call("skill_load", json!({"skill":reference()}))
}
fn last(messages: &[Message]) -> Value {
    serde_json::from_str(
        &messages
            .iter()
            .rev()
            .find(|m| m.role == "tool")
            .unwrap()
            .text_content(),
    )
    .unwrap()
}
fn done() -> Vec<ModelEvent> {
    vec![ModelEvent::text("Verified fixture.")]
}
struct Fixture {
    data: tempfile::TempDir,
    root: tempfile::TempDir,
    engine: Arc<Engine>,
    thread: Thread,
}
impl Fixture {
    async fn new(bytes: &[u8], model: Arc<dyn Model>, limits: Limits) -> Self {
        Self::with_skills(bytes, model, limits, &[(ID, "Fixture", REV)]).await
    }
    async fn with_skills(
        bytes: &[u8],
        model: Arc<dyn Model>,
        limits: Limits,
        skills: &[(&str, &str, &str)],
    ) -> Self {
        let data = tempfile::tempdir().unwrap();
        let root = tempfile::tempdir().unwrap();
        fs::write(root.path().join("SKILL.md"), bytes).unwrap();
        let engine = Engine::open(data.path(), model, limits).unwrap();
        let locations = skills
            .iter()
            .map(|&(id, name, revision)| SkillLocation {
                id: id.into(),
                revision: revision.into(),
                root: root.path().into(),
                metadata: Some(SkillMetadata {
                    name: name.into(),
                    description: "Load fixture instructions".into(),
                }),
            })
            .collect();
        engine.install_default_skills(locations).unwrap();
        let thread = engine
            .create(root.path().to_string_lossy().into_owned())
            .await
            .unwrap();
        Self {
            data,
            root,
            engine,
            thread,
        }
    }
    async fn run(&self) -> Thread {
        self.engine
            .start(&self.thread.id, vec![Input::text("Use the selected skill")])
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(20), self.engine.wait(&self.thread.id))
            .await
            .unwrap()
            .unwrap()
    }
}
fn completed(thread: &Thread) {
    let turn = thread.turns.last().unwrap();
    assert_eq!(turn.status, TurnStatus::Completed, "{:?}", turn.error);
}

#[tokio::test]
async fn skill_load_resolves_only_a_unique_turn_revision() {
    let model = Script::new(|step, messages| match step {
        0 => call("skill_load", json!({"skill":{"id":ID}})),
        1 | 2 => {
            let result = last(messages);
            assert_eq!(result["revision"], REV);
            assert_eq!(result["text"], "selected instructions");
            assert_eq!(result["resourceRoot"], "areal://skill/fixture/v1");
            if step == 1 {
                call("skill_load", json!({"skill":{"id":ID,"revision":""}}))
            } else {
                call("skill_load", json!({"skill":{"id":ID,"revision":"v1d"}}))
            }
        }
        3 => {
            let result = last(messages);
            assert_eq!(result["error"]["code"], "INVALID_ARGUMENT");
            let message = result["error"]["message"].as_str().unwrap();
            for part in ["fixture", "'v1d'", "does not match", "'v1'"] {
                assert!(message.contains(part), "{message}");
            }
            call("skill_load", json!({"skill":{"id":"unknown"}}))
        }
        4 => {
            let result = last(messages);
            assert_eq!(result["error"]["code"], "INVALID_ARGUMENT");
            assert_eq!(
                result["error"]["message"],
                "skill is not selected for this Turn"
            );
            done()
        }
        _ => unreachable!(),
    });
    let fixture = Fixture::new(b"selected instructions", model, Limits::default()).await;
    completed(&fixture.run().await);
    let listing = fixture.engine.skills(&fixture.thread.id).await.unwrap();
    assert_eq!(listing["loaded"][ID], REV);
    assert_eq!(listing["loadedMain"][ID]["revision"], REV);
    fixture.engine.shutdown().await;
}

#[tokio::test]
async fn skill_load_requires_revision_when_two_are_selected() {
    let model = Script::new(|step, messages| match step {
        0 => call("skill_load", json!({"skill":{"id":ID}})),
        1 => {
            let result = last(messages);
            assert_eq!(result["error"]["code"], "INVALID_ARGUMENT");
            assert!(
                result["error"]["message"]
                    .as_str()
                    .unwrap()
                    .contains("explicit revision")
            );
            load()
        }
        2 => {
            assert_eq!(last(messages)["revision"], REV);
            done()
        }
        _ => unreachable!(),
    });
    let fixture = Fixture::with_skills(
        b"instructions",
        model,
        Limits::default(),
        &[(ID, "Fixture", "v2"), (ID, "Fixture", REV)],
    )
    .await;
    completed(&fixture.run().await);
    fixture.engine.shutdown().await;
}

struct SwarmHost;
#[async_trait]
impl areal_engine::tools::DynamicToolHost for SwarmHost {
    fn id(&self) -> &str {
        "desktop-owner"
    }
    fn is_closed(&self) -> bool {
        false
    }
    async fn call(
        &self,
        _: Value,
        _: tokio_util::sync::CancellationToken,
    ) -> anyhow::Result<areal_protocol::DynamicToolResponse> {
        unreachable!()
    }
}

async fn bind_swarm(engine: &Arc<Engine>, id: &str) {
    let tools = ["swarm_manage", "board_read", "board_post", "swarm_wait"].map(|name| {
        serde_json::from_value(
            json!({"name":name,"description":"fixture","inputSchema":{"type":"object"}}),
        )
        .unwrap()
    });
    engine
        .bind_swarm_host(id, Arc::new(SwarmHost), 1, Some(tools.into()))
        .await
        .unwrap();
}

#[tokio::test]
async fn native_swarm_plugin_attachment_keeps_implicit_collisions_out_of_turn() {
    use super::codex_plugins;
    let model = Script::new(|step, messages| match step {
        0 | 1 => {
            let skills: Value = if step == 0 {
                let prompt = messages
                    .iter()
                    .find(|m| m.role == "system")
                    .unwrap()
                    .text_content();
                let line = prompt
                    .lines()
                    .find_map(|l| l.strip_prefix("Available skills: "))
                    .unwrap();
                serde_json::from_str(line).unwrap()
            } else {
                last(messages)["data"].clone()
            };
            let names: Vec<_> = skills
                .as_array()
                .unwrap()
                .iter()
                .map(|s| s["name"].as_str().unwrap())
                .collect();
            assert_eq!(names, ["One", "Setup"]);
            if step == 0 {
                call("skill_list", json!({}))
            } else {
                call("skill_load", json!({"skill":{"id":"swarm","revision":REV}}))
            }
        }
        2 | 3 => {
            assert_eq!(
                last(messages)["error"]["message"],
                "skill is not selected for this Turn"
            );
            if step == 2 {
                call(
                    "skill_load",
                    json!({"skill":{"id":"alma-swarm","revision":REV}}),
                )
            } else {
                done()
            }
        }
        _ => unreachable!(),
    });
    let fixture = Fixture::with_skills(
        b"instructions",
        model,
        Limits::default(),
        &[("swarm", "Swarm", REV), ("alma-swarm", "Alma", REV)],
    )
    .await;
    let engine = &fixture.engine;
    let id = &fixture.thread.id;
    let market = codex_plugins::fixture();
    let store = Arc::new(
        areal_plugins::Store::open(market.path().join("plugins"), market.path().into(), None)
            .unwrap(),
    );
    engine.install_plugin_store(store.clone()).unwrap();
    let plugin = codex_plugins::install(engine, &store).await;
    let skill = |name: &str| {
        codex_plugins::reference(
            plugin["skills"]
                .as_array()
                .unwrap()
                .iter()
                .find(|s| s["name"] == name)
                .unwrap(),
        )
    };
    let setup = skill("Setup");
    let attachment = format!(
        "<skill id={} revision={}>setup</skill>",
        json!(setup.id),
        json!(setup.revision)
    );
    bind_swarm(engine, id).await;
    assert!(
        fixture
            .thread
            .desktop
            .as_ref()
            .unwrap()
            .configuration
            .selected_skills
            .is_none()
    );
    let turn = engine
        .start(id, vec![Input::text(attachment)])
        .await
        .unwrap();
    assert_eq!(
        turn.configuration.unwrap().selected_skills,
        Some(vec![skill("One"), setup])
    );
    completed(&engine.wait(id).await.unwrap());
    engine.shutdown().await;
}

#[tokio::test]
async fn native_swarm_filters_only_implicit_collisions_for_the_bound_thread() {
    let model = Script::new(|step, messages| {
        let expected: &[&str] = match step {
            0 | 1 => &["notes", "openai-skill-creator"],
            2 => {
                assert_eq!(
                    last(messages)["error"]["message"],
                    "skill is not selected for this Turn"
                );
                return done();
            }
            3 => &[
                "custom",
                "swarm",
                "alma-swarm",
                "notes",
                "openai-skill-creator",
            ],
            4 => &["custom", "alma-swarm"],
            _ => unreachable!(),
        };
        let skills: Value = if step == 1 {
            last(messages)["data"].clone()
        } else {
            let prompt = messages
                .iter()
                .find(|m| m.role == "system")
                .unwrap()
                .text_content();
            assert_eq!(
                prompt.contains("take precedence over external swarm skills"),
                step != 3
            );
            let line = prompt
                .lines()
                .find_map(|l| l.strip_prefix("Available skills: "))
                .unwrap();
            serde_json::from_str(line).unwrap()
        };
        let ids: Vec<_> = skills
            .as_array()
            .unwrap()
            .iter()
            .map(|s| s["id"].as_str().unwrap())
            .collect();
        assert_eq!(ids, expected);
        match step {
            0 => call("skill_list", json!({})),
            1 => call(
                "skill_load",
                json!({"skill":{"id":"alma-swarm","revision":REV}}),
            ),
            _ => done(),
        }
    });
    let fixture = Fixture::with_skills(
        b"instructions",
        model,
        Limits::default(),
        &[
            ("custom", "SwArM", REV),
            ("swarm", "Other", REV),
            ("alma-swarm", "Other", REV),
            ("notes", "Swarm notes", REV),
            ("openai-skill-creator", "swarm", "builtin-test"),
        ],
    )
    .await;
    let engine = &fixture.engine;
    let id = &fixture.thread.id;
    bind_swarm(engine, id).await;
    completed(&fixture.run().await);
    assert_eq!(
        engine.skills(id).await.unwrap()["data"]
            .as_array()
            .unwrap()
            .len(),
        5
    );
    let ordinary = engine
        .create(fixture.root.path().to_string_lossy().into_owned())
        .await
        .unwrap();
    engine
        .start(&ordinary.id, vec![Input::text("/swarm")])
        .await
        .unwrap();
    completed(&engine.wait(&ordinary.id).await.unwrap());
    engine
        .configure_thread(
            serde_json::from_value(json!({
                "threadId":id, "expectedRevision":1,
                "selectedSkills":[{"id":"custom","revision":REV},{"id":"alma-swarm","revision":REV}]
            }))
            .unwrap(),
        )
        .await
        .unwrap();
    completed(&fixture.run().await);
    engine.shutdown().await;
}

#[tokio::test]
async fn complete_body_survives_result_projection_and_reopen() {
    let body = format!(
        "{}\nMIDDLE_REQUIRED_RULE\n{}\n末尾必须遵守的规则",
        "a中\\\"\n".repeat(1800),
        "body ".repeat(1800)
    );
    assert!(body.len() > 16384);
    let expected = body.clone();
    let model = Script::new(move |step, messages| match step {
        0 => load(),
        1 => {
            let value = last(messages);
            assert_eq!(value["complete"], true);
            assert_eq!(value["text"], expected);
            assert_eq!(value["sizeBytes"], expected.len());
            assert_eq!(
                value["sha256"],
                format!("{:x}", Sha256::digest(expected.as_bytes()))
            );
            assert!(value.get("truncated").is_none());
            assert!(value.get("dataBase64").is_none());
            call("skill_list", json!({}))
        }
        2 => {
            assert_eq!(last(messages)["loadedMain"][ID]["revision"], REV);
            done()
        }
        _ => panic!("unexpected extra solve"),
    });
    let fixture = Fixture::new(
        body.as_bytes(),
        model,
        Limits {
            context_observation_tokens: 1,
            ..Default::default()
        },
    )
    .await;
    let result = fixture.run().await;
    completed(&result);
    let projection = result.turns[0]
        .items
        .iter()
        .find_map(|item| match item {
            Item::DynamicToolCall {
                tool,
                execution,
                success: Some(true),
                ..
            } if tool == "skill_load" => execution.output_projection.as_ref(),
            _ => None,
        })
        .unwrap();
    assert_eq!(projection["transform"], "skill-body-v1");
    assert_eq!(projection["rawBytes"], projection["displayedBytes"]);
    fixture.engine.shutdown().await;
    drop(fixture.engine);
    let reopened = Engine::open(
        fixture.data.path(),
        Arc::new(UnconfiguredModel),
        Limits::default(),
    )
    .unwrap();
    assert!(
        reopened.skills(&fixture.thread.id).await.unwrap()["loadedMain"][ID]["sha256"].is_string()
    );
    reopened.shutdown().await;
}

#[tokio::test]
async fn invalid_or_over_budget_body_fails_without_partial_success() {
    for body in [
        vec![b'a'; LIMIT + 1],
        vec![b'\n'; LIMIT / 2],
        vec![0xff, 0xfe],
    ] {
        let model = Script::new(|step, messages| match step {
            0 => load(),
            1 => {
                let value = last(messages);
                assert!(
                    value["error"].to_string().contains("SKILL_NOT_LOADED"),
                    "{value}"
                );
                assert!(value.get("text").is_none());
                assert!(value.get("complete").is_none());
                done()
            }
            _ => unreachable!(),
        });
        let fixture = Fixture::new(&body, model, Limits::default()).await;
        let result = fixture.run().await;
        completed(&result);
        assert!(result.turns[0].items.iter().any(
            |i| matches!(i,Item::DynamicToolCall{tool,success:Some(false),..} if tool=="skill_load")
        ));
        let listing = fixture.engine.skills(&fixture.thread.id).await.unwrap();
        assert_eq!(listing["loaded"], json!({}));
        assert_eq!(listing["loadedMain"], json!({}));
        fixture.engine.shutdown().await;
    }
}

#[tokio::test]
async fn exact_serialized_limit_and_empty_body_have_unambiguous_results() {
    let mut length = LIMIT;
    loop {
        let value = json!({"id":ID,"revision":REV,"resource":"SKILL.md","resourceRoot":format!("areal://skill/{ID}/{REV}"),"sizeBytes":length,"sha256":"0".repeat(64),"text":"a".repeat(length),"complete":true,"remainingToolCalls":null});
        let size = value.to_string().len();
        if size == LIMIT {
            break;
        }
        length -= size - LIMIT;
    }
    for size in [0, length, length + 1] {
        let model = Script::new(move |step, messages| match step {
            0 => load(),
            1 => {
                let value = last(messages);
                if size <= length {
                    assert_eq!(value["text"], "a".repeat(size));
                    assert_eq!(value["complete"], true);
                    if size == length {
                        assert_eq!(value.to_string().len(), LIMIT);
                    }
                } else {
                    assert!(value["error"].to_string().contains("SKILL_NOT_LOADED"));
                }
                done()
            }
            _ => unreachable!(),
        });
        let fixture = Fixture::new(&vec![b'a'; size], model, Limits::default()).await;
        completed(&fixture.run().await);
        fixture.engine.shutdown().await;
    }
}

#[tokio::test]
async fn page_access_does_not_claim_complete_main_body() {
    let model = Script::new(|step, messages| match step {
        0 => call(
            "skill_resource_read",
            json!({"skill":reference(),"resource":"reference.md"}),
        ),
        1 => {
            let page = last(messages);
            assert_eq!(page["eof"], false);
            assert!(page["notice"].as_str().unwrap().contains("Partial"));
            assert_eq!(page["nextRead"]["offset"], 8192);
            call("skill_list", json!({}))
        }
        2 => {
            let listing = last(messages);
            assert_eq!(listing["loaded"][ID], REV);
            assert_eq!(listing["loadedMain"], json!({}));
            done()
        }
        _ => unreachable!(),
    });
    let fixture = Fixture::new(&vec![b'a'; 19000], model, Limits::default()).await;
    fs::write(fixture.root.path().join("reference.md"), vec![b'a'; 19000]).unwrap();
    completed(&fixture.run().await);
    // 公共字节 API 保留精确 offset、Base64 及 8192 字节上限。
    let page = fixture
        .engine
        .read_skill(&fixture.thread.id, reference(), "SKILL.md", 8192, 8192)
        .await
        .unwrap();
    assert_eq!(page["nextOffset"], 16384);
    assert!(page["dataBase64"].is_string());
    assert!(page.get("nextRead").is_none());
    fixture.engine.shutdown().await;
}

#[tokio::test]
async fn utf8_pages_keep_readable_prefix_and_lossless_continuation() {
    let body = format!("{}中文末尾", "a".repeat(8191));
    let expected = body.clone();
    let model = Script::new(move |step, messages| match step {
        0 => call(
            "skill_resource_read",
            json!({"skill":reference(),"resource":"reference.md"}),
        ),
        1 => {
            let page = last(messages);
            assert_eq!(page["text"], "a".repeat(8191));
            assert_eq!(page["nextOffset"], 8191);
            assert!(page.get("dataBase64").is_none());
            call("skill_resource_read", page["nextRead"].clone())
        }
        2 => {
            let page = last(messages);
            assert_eq!(page["text"], "中文末尾");
            assert_eq!(page["eof"], true);
            assert_eq!(page["nextOffset"], expected.len());
            assert!(page.get("nextRead").is_none());
            done()
        }
        _ => unreachable!(),
    });
    let fixture = Fixture::new(b"main", model, Limits::default()).await;
    fs::write(fixture.root.path().join("reference.md"), body).unwrap();
    completed(&fixture.run().await);
    let page = fixture
        .engine
        .read_skill(&fixture.thread.id, reference(), "reference.md", 0, 8192)
        .await
        .unwrap();
    assert!(page["text"].is_null());
    assert_eq!(page["nextOffset"], 8192);
    fixture.engine.shutdown().await;
}

#[tokio::test]
async fn escaped_pages_keep_continuation_within_model_result_budget() {
    let model = Script::new(|step, messages| {
        if step == 0 {
            return call(
                "skill_resource_read",
                json!({"skill":reference(),"resource":"reference.md"}),
            );
        }
        let page = last(messages);
        assert!(
            serde_json::to_string(&page).unwrap().len() <= 16 * 1024,
            "model page was truncated: {page}"
        );
        if page["eof"] == true {
            done()
        } else {
            assert!(page["nextRead"].is_object(), "missing continuation: {page}");
            call("skill_resource_read", page["nextRead"].clone())
        }
    });
    let fixture = Fixture::new(b"main", model, Limits::default()).await;
    fs::write(fixture.root.path().join("reference.md"), vec![b'\n'; 19000]).unwrap();
    completed(&fixture.run().await);
    fixture.engine.shutdown().await;
}

#[tokio::test]
async fn changed_resource_cannot_be_silently_spliced_into_next_page() {
    let root = tempfile::tempdir().unwrap();
    let marker = root.path().join("replacement");
    fs::write(&marker, vec![b'b'; 9000]).unwrap();
    let destination = Arc::new(std::sync::Mutex::new(std::path::PathBuf::new()));
    let dest = destination.clone();
    let model = Script::new(move |step, messages| match step {
        0 => call(
            "skill_resource_read",
            json!({"skill":reference(),"resource":"reference.md"}),
        ),
        1 => {
            let next = last(messages)["nextRead"].clone();
            fs::rename(&marker, dest.lock().unwrap().as_path()).unwrap();
            call("skill_resource_read", next)
        }
        2 => {
            assert!(
                last(messages)["error"]
                    .to_string()
                    .contains("SKILL_RESOURCE_CHANGED")
            );
            call(
                "skill_resource_read",
                json!({"skill":reference(),"resource":"reference.md"}),
            )
        }
        3 => {
            assert_eq!(last(messages)["text"], "b".repeat(8192));
            done()
        }
        _ => unreachable!(),
    });
    let fixture = Fixture::new(&vec![b'a'; 9000], model, Limits::default()).await;
    *destination.lock().unwrap() = fixture.root.path().join("reference.md");
    fs::write(fixture.root.path().join("reference.md"), vec![b'a'; 9000]).unwrap();
    completed(&fixture.run().await);
    fixture.engine.shutdown().await;
}

#[tokio::test]
async fn context_overflow_never_summarizes_an_unconsumed_skill() {
    let model = Script::new(|step, _| {
        assert_eq!(
            step, 0,
            "must not solve with only a summary of the new skill"
        );
        load()
    });
    let fixture = Fixture::new(
        &vec![b'a'; 60000],
        model.clone(),
        Limits {
            context_window_tokens: 16000,
            context_output_reserve_tokens: 1000,
            context_target_tokens: 8000,
            ..Default::default()
        },
    )
    .await;
    let result = fixture.run().await;
    assert_ne!(result.turns[0].status, TurnStatus::Completed);
    assert!(
        result.turns[0]
            .error
            .as_ref()
            .map(|e| e.message.as_str())
            .unwrap_or("")
            .contains("context"),
        "{:?}",
        result.turns[0].error
    );
    assert_eq!(model.next.load(Ordering::SeqCst), 1);
    assert_eq!(model.summaries.load(Ordering::SeqCst), 0);
    fixture.engine.shutdown().await;
}

#[tokio::test]
async fn turn_output_budget_is_not_expanded_for_skill_loading() {
    let model = Script::new(|step, messages| match step {
        0 => load(),
        1 => {
            assert!(
                messages
                    .iter()
                    .any(|m| m.text_content().to_lowercase().contains("budget"))
            );
            assert!(
                !messages
                    .iter()
                    .filter(|m| m.role == "tool")
                    .any(|m| m.text_content().contains("small skill"))
            );
            done()
        }
        _ => unreachable!(),
    });
    let fixture = Fixture::new(
        b"small skill",
        model,
        Limits {
            max_output_bytes: 100000,
            ..Default::default()
        },
    )
    .await;
    let result = fixture.run().await;
    assert!(!result.turns[0].items.iter().any(|item| matches!(item, Item::DynamicToolCall {tool,success:Some(true),..} if tool=="skill_load")));
    let listing = fixture.engine.skills(&fixture.thread.id).await.unwrap();
    assert_eq!(listing["loaded"], json!({}));
    assert_eq!(listing["loadedMain"], json!({}));
    fixture.engine.shutdown().await;
}

#[tokio::test]
async fn unselected_denied_and_symlink_skills_do_not_load() {
    for case in ["unselected", "denied", "symlink"] {
        let model = Script::new(|step, messages| match step {
            0 => load(),
            1 => {
                assert!(last(messages).get("error").is_some(), "{}", last(messages));
                done()
            }
            _ => unreachable!(),
        });
        let fixture = Fixture::new(b"private body", model, Limits::default()).await;
        match case {
            "unselected" => {
                let deployment = fixture.root.path().join("deployment.json");
                fs::write(&deployment, json!({"profiles":[{"id":"empty","revision":"v1","displayName":"Empty","instructions":"","skills":[]}]}).to_string()).unwrap();
                fixture.engine.install_deployment(&deployment).unwrap();
                fixture.engine.configure_thread(serde_json::from_value(json!({"threadId":fixture.thread.id,"expectedRevision":1,"agentProfile":{"id":"empty","revision":"v1"}})).unwrap()).await.unwrap();
            }
            "denied" => {
                fixture
                    .engine
                    .set_permissions(
                        areal_config::PermissionConfig {
                            deny: vec!["skill_load".into()],
                            ..Default::default()
                        },
                        None,
                    )
                    .unwrap();
            }
            "symlink" => {
                fs::rename(
                    fixture.root.path().join("SKILL.md"),
                    fixture.root.path().join("secret.md"),
                )
                .unwrap();
                std::os::unix::fs::symlink("secret.md", fixture.root.path().join("SKILL.md"))
                    .unwrap();
            }
            _ => unreachable!(),
        }
        completed(&fixture.run().await);
        assert_eq!(
            fixture.engine.skills(&fixture.thread.id).await.unwrap()["loadedMain"],
            json!({})
        );
        fixture.engine.shutdown().await;
    }
}

#[tokio::test]
async fn full_skill_reaches_chat_and_responses_wire_requests() {
    use areal_engine::model::{HttpModel, ModelProtocol};
    use axum::{Json, Router, routing::post};
    for protocol in [ModelProtocol::ChatCompletions, ModelProtocol::Responses] {
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let calls = Arc::new(AtomicUsize::new(0));
        let app = Router::new().route("/", post(move |Json(request): Json<Value>| {
            let tx = tx.clone();
            let calls = calls.clone();
            async move {
                let first = calls.fetch_add(1, Ordering::SeqCst) == 0;
                tx.send(request).unwrap();
                let args = json!({"skill":reference()}).to_string();
                let event = match protocol {
                    ModelProtocol::ChatCompletions => {
                        if first {
                            json!({"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"load-main","type":"function","function":{"name":"skill_load","arguments":args}}]},"finish_reason":"tool_calls"}]})
                        } else { json!({"choices":[{"index":0,"delta":{"content":"verified"},"finish_reason":"stop"}]}) }
                    },
                    ModelProtocol::Responses => {
                        let output = if first { json!({"type":"function_call","id":"fc_load","call_id":"load-main","name":"skill_load","arguments":args}) }
                            else {json!({"type":"message","id":"msg_done","role":"assistant","status":"completed","content":[{"type":"output_text","text":"verified"}]})};
                        json!({"type":"response.completed","response":{"status":"completed","output":[output]}})
                    },
                };
                let mut stream = format!("data: {event}\n\n");
                if protocol == ModelProtocol::ChatCompletions { stream.push_str("data: [DONE]\n\n"); }
                ([("content-type","text/event-stream")],stream)
            }
        }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let model = Arc::new(solve_only_http::SolveOnlyHttpModel(
            HttpModel::with_protocol(url, "skill-fixture".into(), None, protocol).unwrap(),
        ));
        let body = format!(
            "{}MIDDLE_RULE{}末尾规则",
            "abc\n".repeat(5000),
            "中文".repeat(1000)
        );
        let fixture = Fixture::new(body.as_bytes(), model, Limits::default()).await;
        let result = fixture.run().await;
        fixture.engine.shutdown().await;
        server.abort();
        let _ = server.await;
        completed(&result);
        rx.try_recv().unwrap();
        let request = rx.try_recv().unwrap();
        let raw = match protocol {
            ModelProtocol::ChatCompletions => request["messages"]
                .as_array()
                .unwrap()
                .iter()
                .find(|m| m["role"] == "tool")
                .unwrap()["content"]
                .as_str()
                .unwrap()
                .to_owned(),
            ModelProtocol::Responses => request["input"]
                .as_array()
                .unwrap()
                .iter()
                .find(|m| m["type"] == "function_call_output")
                .unwrap()["output"]
                .as_str()
                .unwrap()
                .to_owned(),
        };
        let received: Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(received["text"], body);
        assert_eq!(received["complete"], true);
        assert!(raw.len() > 16 * 1024);
        assert!(rx.try_recv().is_err());
    }
}

#[tokio::test]
async fn consumed_body_can_compact_and_loaded_status_expires() {
    let model = Script::new(|step, messages| match step {
        0 => load(),
        1 => {
            assert_eq!(last(messages)["complete"], true);
            done()
        }
        _ => done(),
    });
    let fixture = Fixture::new(
        &vec![b'a'; 30000],
        model.clone(),
        Limits {
            context_recent_tokens: 32,
            context_target_tokens: 4000,
            ..Default::default()
        },
    )
    .await;
    completed(&fixture.run().await);
    assert!(fixture.engine.skills(&fixture.thread.id).await.unwrap()["loadedMain"][ID].is_object());
    fixture
        .engine
        .context_compact(fixture.thread.id.clone())
        .await
        .unwrap();
    assert!(model.summaries.load(Ordering::SeqCst) > 0);
    let listing = fixture.engine.skills(&fixture.thread.id).await.unwrap();
    assert_eq!(listing["loadedMain"], json!({}));
    assert_eq!(listing["loaded"][ID], REV);
    fixture.engine.shutdown().await;
}

#[tokio::test]
async fn resource_reader_rejects_main_aliases_and_legacy_model_tool() {
    for resource in [
        "SKILL.md",
        "./SKILL.md",
        "skill.md",
        "nested/../SKILL.md",
        "nested/SKILL.md",
    ] {
        let model = Script::new(move |step, messages| match step {
            0 => call(
                "skill_resource_read",
                json!({"skill":reference(),"resource":resource}),
            ),
            1 => {
                assert!(
                    last(messages)["error"]
                        .to_string()
                        .contains("SKILL_MAIN_REQUIRES_LOAD")
                );
                call("skill_read", json!({"skill":reference()}))
            }
            2 => {
                assert!(last(messages).get("error").is_some());
                load()
            }
            3 => {
                assert_eq!(last(messages)["text"], "main instructions");
                assert_eq!(last(messages)["complete"], true);
                done()
            }
            _ => unreachable!(),
        });
        let fixture = Fixture::new(b"main instructions", model, Limits::default()).await;
        completed(&fixture.run().await);
        fixture.engine.shutdown().await;
    }
}

struct OptionalSkillExposure {
    compact: bool,
    round: AtomicUsize,
}
#[async_trait]
impl Model for OptionalSkillExposure {
    fn name(&self) -> &str {
        "optional-skill-exposure-fixture"
    }
    async fn stream(&self, _: Vec<Message>) -> anyhow::Result<ModelStream> {
        unreachable!()
    }
    async fn chat(&self, messages: Vec<Message>, tools: Vec<Value>) -> anyhow::Result<ModelStream> {
        let round = self.round.fetch_add(1, Ordering::SeqCst);
        let available = round > 0;
        for name in ["skill_list", "skill_load", "skill_resource_read"] {
            if name == "skill_list" && self.compact {
                continue;
            }
            assert_eq!(
                tools.iter().any(|tool| tool["function"]["name"] == name),
                available,
                "{name} should follow the effective skill selection"
            );
        }
        if self.compact {
            let description = tools
                .iter()
                .find(|tool| tool["function"]["name"] == "tool_search")
                .unwrap()["function"]["description"]
                .as_str()
                .unwrap();
            assert_eq!(description.contains("skill_list"), available);
        }
        assert_eq!(
            messages
                .iter()
                .any(|m| m.text_content().contains("Available skills:")),
            available
        );
        let events = if round == 1 {
            load()
        } else {
            if round == 2 {
                assert_eq!(last(&messages)["text"], "selected instructions");
            }
            done()
        };
        Ok(Box::pin(futures_util::stream::iter(
            events.into_iter().map(Ok),
        )))
    }
}

#[tokio::test]
async fn newly_installed_skill_becomes_visible_on_the_next_turn() {
    let model = Arc::new(OptionalSkillExposure {
        compact: true,
        round: AtomicUsize::new(0),
    });
    let state = tempfile::tempdir().unwrap();
    let root = tempfile::tempdir().unwrap();
    fs::write(root.path().join("SKILL.md"), "selected instructions").unwrap();
    let engine = Engine::open_with_extensions(
        state.path(),
        model.clone(),
        Limits::default(),
        None,
        areal_engine::tools::ToolExtensions {
            policy: areal_engine::tools::ToolPolicy {
                compact_tools: true,
                ..Default::default()
            },
            ..Default::default()
        },
    )
    .unwrap();
    engine.install_default_skills(vec![]).unwrap();
    let thread = engine
        .create(root.path().to_string_lossy().into_owned())
        .await
        .unwrap();
    let fixture = Fixture {
        data: state,
        root,
        engine,
        thread,
    };
    completed(&fixture.run().await);
    fixture
        .engine
        .install_default_skills(vec![SkillLocation {
            id: ID.into(),
            revision: REV.into(),
            root: fixture.root.path().into(),
            metadata: Some(SkillMetadata {
                name: "Fixture".into(),
                description: "Metadata only".into(),
            }),
        }])
        .unwrap();
    completed(&fixture.run().await);
    assert_eq!(model.round.load(Ordering::SeqCst), 3);
    fixture.engine.shutdown().await;
}

#[tokio::test]
async fn empty_skill_catalog_omits_read_schemas_and_loading_rules() {
    for compact in [false, true] {
        let state = tempfile::tempdir().unwrap();
        let root = tempfile::tempdir().unwrap();
        let engine = Engine::open_with_extensions(
            state.path(),
            Arc::new(OptionalSkillExposure {
                compact,
                round: AtomicUsize::new(0),
            }),
            Limits::default(),
            None,
            areal_engine::tools::ToolExtensions {
                policy: areal_engine::tools::ToolPolicy {
                    compact_tools: compact,
                    ..Default::default()
                },
                ..Default::default()
            },
        )
        .unwrap();
        engine.install_default_skills(vec![]).unwrap();
        let thread = engine
            .create(root.path().to_string_lossy().into_owned())
            .await
            .unwrap();
        engine
            .start(&thread.id, vec![Input::text("Inspect workspace")])
            .await
            .unwrap();
        completed(&engine.wait(&thread.id).await.unwrap());
        engine.shutdown().await;
    }
}

#[tokio::test]
async fn first_install_uses_launcher_roots_even_from_a_nested_cwd() {
    for compact in [false, true] {
        let data = tempfile::tempdir().unwrap();
        let root = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        let nested = root.path().join("nested");
        fs::create_dir(&nested).unwrap();
        let project_skills = root.path().join(".agents/skills");
        let user_skills = home.path().join(".agents/skills");
        let expected = json!({"project": project_skills, "user": user_skills}).to_string();
        let model = Script::new(move |_, messages| {
            assert!(
                messages
                    .iter()
                    .any(|m| m.role == "system" && m.text_content().contains(&expected))
            );
            done()
        });
        let engine = Engine::open_with_extensions(
            data.path(),
            model,
            Limits::default(),
            None,
            areal_engine::tools::ToolExtensions {
                policy: areal_engine::tools::ToolPolicy {
                    compact_tools: compact,
                    ..Default::default()
                },
                ..Default::default()
            },
        )
        .unwrap();
        engine
            .install_discovered_skill_sources(root.path().into(), Some(home.path().into()))
            .unwrap();
        let thread = engine
            .create(nested.to_string_lossy().into_owned())
            .await
            .unwrap();
        engine
            .start(&thread.id, vec![Input::text("Install a reusable Skill")])
            .await
            .unwrap();
        completed(&engine.wait(&thread.id).await.unwrap());
        assert!(
            !project_skills.exists() && !user_skills.exists(),
            "discovery must not create missing roots"
        );
        engine.shutdown().await;
    }
}

#[tokio::test]
async fn empty_explicit_profile_does_not_expose_other_catalog_skills() {
    let state = tempfile::tempdir().unwrap();
    let root = tempfile::tempdir().unwrap();
    fs::write(root.path().join("SKILL.md"), "unselected instructions").unwrap();
    let engine = Engine::open_with_extensions(
        state.path(),
        Arc::new(OptionalSkillExposure {
            compact: true,
            round: AtomicUsize::new(0),
        }),
        Limits::default(),
        None,
        areal_engine::tools::ToolExtensions {
            policy: areal_engine::tools::ToolPolicy {
                compact_tools: true,
                ..Default::default()
            },
            ..Default::default()
        },
    )
    .unwrap();
    engine
        .install_default_skills(vec![SkillLocation {
            id: ID.into(),
            revision: REV.into(),
            root: root.path().into(),
            metadata: None,
        }])
        .unwrap();
    let deployment = root.path().join("deployment.json");
    fs::write(&deployment, json!({"profiles":[{"id":"empty","revision":"v1","displayName":"Empty","instructions":"","skills":[]}]}).to_string()).unwrap();
    engine.install_deployment(&deployment).unwrap();
    let thread = engine
        .create(root.path().to_string_lossy().into_owned())
        .await
        .unwrap();
    engine.configure_thread(serde_json::from_value(json!({"threadId":thread.id,"expectedRevision":1,"agentProfile":{"id":"empty","revision":"v1"}})).unwrap()).await.unwrap();
    engine
        .start(&thread.id, vec![Input::text("Inspect workspace")])
        .await
        .unwrap();
    completed(&engine.wait(&thread.id).await.unwrap());
    engine.shutdown().await;
}

struct Exposure(AtomicUsize);
#[async_trait]
impl Model for Exposure {
    fn name(&self) -> &str {
        "skill-exposure-fixture"
    }
    async fn stream(&self, _: Vec<Message>) -> anyhow::Result<ModelStream> {
        unreachable!()
    }
    async fn chat(&self, messages: Vec<Message>, tools: Vec<Value>) -> anyhow::Result<ModelStream> {
        for name in ["skill_load", "skill_resource_read"] {
            let tool = tools
                .iter()
                .find(|t| t["function"]["name"] == name)
                .unwrap_or_else(|| panic!("missing direct {name}"));
            let skill = &tool["function"]["parameters"]["properties"]["skill"];
            let required = if name == "skill_load" {
                json!(["id"])
            } else {
                json!(["id", "revision"])
            };
            assert_eq!(skill["required"], required);
            assert_eq!(skill["properties"]["revision"]["type"], "string");
        }
        assert!(!tools.iter().any(|t| t["function"]["name"] == "skill_read"));
        let events = match self.0.fetch_add(1, Ordering::SeqCst) {
            0 => {
                assert!(
                    !messages
                        .iter()
                        .any(|m| m.text_content().contains("PRIVATE_BODY_MARKER"))
                );
                load()
            }
            1 => {
                assert_eq!(last(&messages)["text"], "PRIVATE_BODY_MARKER");
                call(
                    "skill_resource_read",
                    json!({"skill":reference(),"resource":"notes.md"}),
                )
            }
            2 => {
                assert_eq!(last(&messages)["text"], "attachment instructions");
                assert_eq!(last(&messages)["eof"], true);
                done()
            }
            _ => panic!("unexpected extra solve"),
        };
        Ok(Box::pin(futures_util::stream::iter(
            events.into_iter().map(Ok),
        )))
    }
}

#[tokio::test]
async fn compact_tools_keep_load_and_resource_read_direct_without_preloading_bodies() {
    for compact in [false, true] {
        let state = tempfile::tempdir().unwrap();
        let root = tempfile::tempdir().unwrap();
        fs::write(root.path().join("SKILL.md"), "PRIVATE_BODY_MARKER").unwrap();
        fs::write(root.path().join("notes.md"), "attachment instructions").unwrap();
        let engine = Engine::open_with_extensions(
            state.path(),
            Arc::new(Exposure(AtomicUsize::new(0))),
            Limits::default(),
            None,
            areal_engine::tools::ToolExtensions {
                policy: areal_engine::tools::ToolPolicy {
                    compact_tools: compact,
                    ..Default::default()
                },
                ..Default::default()
            },
        )
        .unwrap();
        engine
            .install_default_skills(vec![SkillLocation {
                id: ID.into(),
                revision: REV.into(),
                root: root.path().into(),
                metadata: Some(SkillMetadata {
                    name: "Fixture".into(),
                    description: "Metadata only".into(),
                }),
            }])
            .unwrap();
        let thread = engine
            .create(root.path().to_string_lossy().into_owned())
            .await
            .unwrap();
        engine
            .start(&thread.id, vec![Input::text("inspect catalog")])
            .await
            .unwrap();
        completed(&engine.wait(&thread.id).await.unwrap());
        engine.shutdown().await;
    }
}
