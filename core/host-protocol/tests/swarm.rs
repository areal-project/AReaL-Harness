use areal_host_protocol::*;
use serde::{Serialize, de::DeserializeOwned};
use serde_json::{Value, json};

fn round_trip<T: DeserializeOwned + Serialize>(value: &Value) {
    let decoded: T = serde_json::from_value(value.clone()).unwrap();
    assert_eq!(serde_json::to_value(decoded).unwrap(), *value);
}

#[test]
fn swarm_transports_preserve_closed_requests_and_results() {
    let schema: Value =
        serde_json::from_str(include_str!("../../../schemas/areal-host-protocol-v1.json")).unwrap();
    for transport in ["local", "remote", "loopback"] {
        let mut count = 0;
        for (method, entry) in schema["x-current"][transport]["methods"]
            .as_object()
            .unwrap()
        {
            if !method.starts_with("swarm.") {
                continue;
            }
            count += 1;
            let example = |key: &str| {
                &schema
                    .pointer(entry[key].as_str().unwrap().trim_start_matches('#'))
                    .unwrap()["examples"][0]
            };
            let request = example("request");
            let mut bad = request.clone();
            bad["params"]["callerMemberId"] = json!("other");
            match transport {
                "local" => {
                    round_trip::<LocalRequest>(request);
                    assert!(serde_json::from_value::<LocalRequest>(bad).is_err());
                }
                "remote" => {
                    round_trip::<RemoteRequest>(request);
                    assert!(serde_json::from_value::<RemoteRequest>(bad).is_err());
                }
                _ => {
                    round_trip::<LoopbackRequest>(request);
                    assert!(serde_json::from_value::<LoopbackRequest>(bad).is_err());
                    assert_eq!(
                        serde_json::from_value::<LoopbackReadRequest>(request.clone()).is_ok(),
                        entry["x-lane"] != "mutation"
                    );
                }
            }
            let result = example("result");
            match method.as_str() {
                "swarm.open" | "swarm.update" | "swarm.read" => round_trip::<SwarmSnapshot>(result),
                "swarm.member.spawn" | "swarm.member.control" => round_trip::<SwarmMember>(result),
                "swarm.member.send" => round_trip::<SwarmMemberSendResult>(result),
                "swarm.board.post" => round_trip::<SwarmBoardPostResult>(result),
                "swarm.board.list" => round_trip::<SwarmBoardListResult>(result),
                "swarm.member.diff" => round_trip::<SwarmMemberDiffResult>(result),
                "swarm.close" => round_trip::<SwarmCloseResult>(result),
                "swarm.subscribe" => round_trip::<SwarmSubscribeResult>(result),
                "swarm.unsubscribe" => round_trip::<SwarmUnsubscribeResult>(result),
                _ => panic!("unknown method {method}"),
            }
        }
        assert_eq!(count, 12);
    }
}

#[test]
fn swarm_push_identity_survives_resync_and_tools_keep_fork_anchor() {
    let schema: Value =
        serde_json::from_str(include_str!("../../../schemas/areal-host-protocol-v1.json")).unwrap();
    for name in [
        "SwarmUpdatedNotification",
        "SwarmBoardPostedNotification",
        "SwarmMemberStateChangedNotification",
    ] {
        let examples = schema["$defs"][name]["examples"].as_array().unwrap();
        assert_eq!(examples.len(), 2);
        assert_eq!(examples[1]["params"]["resyncRequired"], true);
        for event in examples {
            round_trip::<LoopbackNotification>(event);
            round_trip::<LocalNotification>(event);
            round_trip::<RemoteNotification>(&event["params"]);
            let mut bad = event.clone();
            bad["params"]["event"] = json!("swarm.wrong");
            assert!(serde_json::from_value::<LoopbackNotification>(bad).is_err());
        }
    }
    let mut posted = schema["$defs"]["SwarmBoardPosted"]["examples"][0].clone();
    posted["openAsksDelta"] = json!({
        "added":[{"source":"board_ask","askId":"next","kind":"clarification",
                  "targetMemberId":"reviewer","summary":"Which file?"}],
        "removedAskIds":["previous"], "removedInteractionIds":["i"]
    });
    round_trip::<SwarmBoardPosted>(&posted);
    posted["openAsksDelta"]["extra"] = json!(true);
    assert!(serde_json::from_value::<SwarmBoardPosted>(posted).is_err());
    let tools = schema["$defs"]["SwarmToolsV1"]["examples"]
        .as_array()
        .unwrap();
    assert_eq!(tools.len(), 4);
    for tool in tools {
        round_trip::<SwarmToolsV1>(tool);
    }
    let mut bad = tools[0].clone();
    bad["arguments"]["workspaceMode"] = json!("worktree");
    assert!(serde_json::from_value::<SwarmToolsV1>(bad).is_err());
    let mut params = schema["$defs"]["SwarmMemberSpawnParams"]["examples"][0].clone();
    params["contextMode"] = json!("fresh");
    assert!(serde_json::from_value::<SwarmMemberSpawnParams>(params.clone()).is_err());
    params.as_object_mut().unwrap().remove("forkAnchorTurnId");
    round_trip::<SwarmMemberSpawnParams>(&params);
    params["contextMode"] = json!("fork");
    assert!(serde_json::from_value::<SwarmMemberSpawnParams>(params).is_err());
}
