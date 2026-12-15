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
        events
            .send(
                json!({"id":capability["id"],"result":{"features":{"automaticSessionName":true}}}),
            )
            .await
            .unwrap();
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
            thread["desktop"] = json!({"configuration":{"revision":7,"options":original_options}});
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
        .send(json!({"id":capability["id"],"result":{"features":{"automaticSessionName":true}}}))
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
async fn headless_requests_a_stop_for_approval_but_reports_the_actual_terminal_cause() {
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
            json!({"threadId":"thread","turn":{"id":"turn","status":"interrupted","error":{
                "outcome":{"code":"HARNESS_INTERRUPTED","class":"interrupted","source":"core",
                "details":{"reason":"core_shutdown_observed"}}}}}),
        ))
        .await
        .unwrap();
    let error = task.await.unwrap().unwrap_err().to_string();
    assert!(error.contains("outcome=HARNESS_INTERRUPTED; reason=core_shutdown_observed"));
    assert!(error.contains("this client requested a stop"));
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
