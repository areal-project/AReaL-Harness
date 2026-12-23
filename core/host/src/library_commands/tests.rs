use super::*;

#[test]
fn stale_drop_is_transactional_and_new_sections_have_fresh_ids() {
    let mut state = json!({"projects":{},"threads":{},"projectOrder":[],"sections":[],"sidebarThreadOrder":[],"sidebarRevision":0,"settings":{}});
    apply(
        &mut state,
        &json!({"operation":"createSection","title":" Group "}),
        &ContextView::default(),
    )
    .unwrap();
    assert_eq!(state["sections"][0]["title"], "Group");
    uuid::Uuid::parse_str(state["sections"][0]["id"].as_str().unwrap()).unwrap();
    let prior = state.clone();
    assert!(
        apply(
            &mut state,
            &json!({"operation":"dropSidebar","expectedSidebarRevision":1}),
            &ContextView::default()
        )
        .is_err()
    );
    assert_eq!(state, prior);
}

#[test]
fn non_navigation_settings_validate_normalize_and_reject_invalid_values() {
    let mut state = json!({"projects":{},"threads":{},"projectOrder":[],"sections":[],"sidebarThreadOrder":[],"sidebarRevision":0,"settings":{}});
    apply(
        &mut state,
        &json!({"operation":"settings","key":"preventSleep","value":true}),
        &ContextView::default(),
    )
    .unwrap();
    apply(
        &mut state,
        &json!({"operation":"settings","key":"busyEnter","value":"steer"}),
        &ContextView::default(),
    )
    .unwrap();
    apply(
        &mut state,
        &json!({"operation":"settings","key":"terminalFontFamily","value":"  JetBrains Mono  "}),
        &ContextView::default(),
    )
    .unwrap();
    apply(
        &mut state,
        &json!({"operation":"settings","key":"httpProxy","value":"http://127.0.0.1:7890/"}),
        &ContextView::default(),
    )
    .unwrap();
    apply(
        &mut state,
        &json!({"operation":"settings","key":"snapShot","value":{
            "snapShotEnabled":true,"snapShotIncludeAccessibility":true,
            "snapShotShortcut":{"kind":"both-shift-keys"},
            "snapShotPlaySound":true,"snapShotSound":"soft-pop",
            "snapShotFlash":true,"snapShotAnimations":true,"setupStep":"complete"
        }}),
        &ContextView::default(),
    )
    .unwrap();
    assert_eq!(state["settings"]["preventSleep"], true);
    assert_eq!(state["settings"]["busyEnter"], "steer");
    assert_eq!(state["settings"]["terminalFontFamily"], "JetBrains Mono");
    assert_eq!(state["settings"]["httpProxy"], "http://127.0.0.1:7890");
    assert_eq!(state["settings"]["snapShot"]["snapShotEnabled"], true);

    for invalid in [
        json!({"operation":"settings","key":"computerControlEnabled","value":true}),
        json!({"operation":"settings","key":"busyEnter","value":"unknown"}),
        json!({"operation":"settings","key":"httpProxy","value":"not-a-url"}),
        json!({"operation":"settings","key":"terminalFontFamily","value":"bad\nfont"}),
        json!({"operation":"settings","key":"snapShot","value":{
            "snapShotEnabled":true,"snapShotIncludeAccessibility":true,
            "snapShotShortcut":{"key":"s","metaKey":false,"ctrlKey":false,"shiftKey":false,"altKey":false,"modKey":false},
            "snapShotPlaySound":true,"snapShotSound":"soft-pop",
            "snapShotFlash":true,"snapShotAnimations":true
        }}),
    ] {
        assert_eq!(
            apply(&mut state, &invalid, &ContextView::default())
                .unwrap_err()
                .to_string(),
            "INVALID_PARAMS",
            "{invalid}"
        );
    }
}

fn sample_view() -> ContextView {
    let mut summaries = BTreeMap::new();
    summaries.insert("p-chat".into(), vec!["t-chat".into()]);
    summaries.insert("p-a".into(), vec!["t-a".into()]);
    summaries.insert("p-b".into(), vec!["t-b".into()]);
    summaries.insert("p-c".into(), vec!["t-c".into()]);
    ContextView {
        projects: vec![
            json!({"id":"p-chat","projectless":true}),
            json!({"id":"p-a","projectless":false}),
            json!({"id":"p-b","projectless":false}),
            json!({"id":"p-c","projectless":false}),
        ],
        summaries,
        readable: vec![],
        isolated: Default::default(),
    }
}

#[test]
fn move_project_and_project_drop_reject_projectless_without_rejecting_move_thread() {
    let view = sample_view();
    let mut state = json!({
        "projects": {},
        "threads": {},
        "projectOrder": ["p-a", "p-b"],
        "sections": [{"id": "sec-1", "title": "Work"}],
        "sidebarThreadOrder": [],
        "sidebarRevision": 3,
        "settings": {}
    });
    let prior = state.clone();

    let move_err = apply(
        &mut state,
        &json!({
            "operation": "moveProject",
            "projectId": "p-chat",
            "sectionId": "sec-1"
        }),
        &view,
    )
    .unwrap_err();
    assert_eq!(move_err.to_string(), "INVALID_PARAMS");
    assert_eq!(state, prior);

    let drop_err = apply(
        &mut state,
        &json!({
            "operation": "dropSidebar",
            "source": { "type": "project", "id": "p-chat", "group": "projects" },
            "target": { "type": "section", "id": "sec-1" },
            "anchor": null,
            "order": [],
            "expectedSidebarRevision": 3
        }),
        &view,
    )
    .unwrap_err();
    assert_eq!(drop_err.to_string(), "INVALID_PARAMS");
    assert_eq!(state, prior);

    // moveThread 对 projectless 会话必须保持允许。
    apply(
        &mut state,
        &json!({
            "operation": "moveThread",
            "projectId": "p-chat",
            "threadId": "t-chat",
            "sectionId": "sec-1"
        }),
        &view,
    )
    .unwrap();
    assert_eq!(state["threads"]["p-chat:t-chat"]["sectionId"], "sec-1");
}

#[test]
fn drop_sidebar_supports_all_four_project_and_section_shapes_and_remove_section_clears_both() {
    let view = sample_view();
    let mut state = json!({
        "projects": {},
        "threads": {
            "p-a:t-a": { "sectionId": "sec-1" },
            "p-b:t-b": { "sectionId": "sec-2" }
        },
        "projectOrder": ["p-a", "p-b", "p-c"],
        "sections": [
            {"id": "sec-1", "title": "Alpha"},
            {"id": "sec-2", "title": "Beta"}
        ],
        "sidebarThreadOrder": [],
        "sidebarRevision": 5,
        "settings": {}
    });

    // 1. Project p-a onto empty section header sec-1 (anchor: null, order: []).
    apply(
        &mut state,
        &json!({
            "operation": "dropSidebar",
            "source": { "type": "project", "id": "p-a", "group": "projects" },
            "target": { "type": "section", "id": "sec-1" },
            "anchor": null,
            "order": [],
            "expectedSidebarRevision": 5
        }),
        &view,
    )
    .unwrap();
    assert_eq!(state["projects"]["p-a"]["sectionId"], "sec-1");
    assert_eq!(state["projects"]["p-a"]["pinned"], false);

    // 2. Project p-b onto populated section header sec-1 (anchor: null, order: ["p-a"]) appends p-b.
    apply(
        &mut state,
        &json!({
            "operation": "dropSidebar",
            "source": { "type": "project", "id": "p-b", "group": "projects" },
            "target": { "type": "section", "id": "sec-1" },
            "anchor": null,
            "order": ["p-a"],
            "expectedSidebarRevision": 5
        }),
        &view,
    )
    .unwrap();
    assert_eq!(state["projects"]["p-b"]["sectionId"], "sec-1");
    let order = ids(&state["projectOrder"]).unwrap();
    let pos_a = order.iter().position(|id| id == "p-a").unwrap();
    let pos_b = order.iter().position(|id| id == "p-b").unwrap();
    assert!(
        pos_a < pos_b,
        "populated header drop must append p-b after p-a: {order:?}"
    );

    // 3. Project p-c onto member project p-b inside sec-1 with edge "before" (order: ["p-a", "p-b"]).
    apply(
        &mut state,
        &json!({
            "operation": "dropSidebar",
            "source": { "type": "project", "id": "p-c", "group": "projects" },
            "target": { "type": "section", "id": "sec-1" },
            "anchor": "p-b",
            "edge": "before",
            "order": ["p-a", "p-b"],
            "expectedSidebarRevision": 5
        }),
        &view,
    )
    .unwrap();
    assert_eq!(state["projects"]["p-c"]["sectionId"], "sec-1");
    let order = ids(&state["projectOrder"]).unwrap();
    let sec1_order: Vec<_> = order
        .iter()
        .filter(|id| state["projects"][*id]["sectionId"] == "sec-1")
        .cloned()
        .collect();
    assert_eq!(sec1_order, vec!["p-a", "p-c", "p-b"]);

    // 3b. Reorder p-a after p-b inside sec-1 using anchor "p-b", edge "after".
    apply(
        &mut state,
        &json!({
            "operation": "dropSidebar",
            "source": { "type": "project", "id": "p-a", "group": "section:sec-1" },
            "target": { "type": "section", "id": "sec-1" },
            "anchor": "p-b",
            "edge": "after",
            "order": ["p-a", "p-c", "p-b"],
            "expectedSidebarRevision": 5
        }),
        &view,
    )
    .unwrap();
    let order = ids(&state["projectOrder"]).unwrap();
    let sec1_order: Vec<_> = order
        .iter()
        .filter(|id| state["projects"][*id]["sectionId"] == "sec-1")
        .cloned()
        .collect();
    assert_eq!(sec1_order, vec!["p-c", "p-b", "p-a"]);

    // 4. Reorder section sec-2 before sec-1 (strictly omitting order and anchor).
    apply(
        &mut state,
        &json!({
            "operation": "dropSidebar",
            "source": { "type": "section", "id": "sec-2" },
            "target": { "type": "section", "id": "sec-1" },
            "edge": "before",
            "expectedSidebarRevision": 5
        }),
        &view,
    )
    .unwrap();
    let section_ids: Vec<_> = state["sections"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s["id"].as_str().unwrap())
        .collect();
    assert_eq!(section_ids, vec!["sec-2", "sec-1"]);

    // 5. removeSection clears sectionId from both projects and threads for sec-1, leaving sec-2 intact.
    apply(
        &mut state,
        &json!({
            "operation": "removeSection",
            "sectionId": "sec-1"
        }),
        &view,
    )
    .unwrap();
    assert_eq!(state["sections"].as_array().unwrap().len(), 1);
    assert!(state["projects"]["p-a"].get("sectionId").is_none());
    assert!(state["projects"]["p-b"].get("sectionId").is_none());
    assert!(state["projects"]["p-c"].get("sectionId").is_none());
    assert!(state["threads"]["p-a:t-a"].get("sectionId").is_none());
    assert_eq!(state["threads"]["p-b:t-b"]["sectionId"], "sec-2");
}
