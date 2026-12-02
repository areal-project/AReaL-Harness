use serde_json::{Value, json};
use std::{fs, os::unix::fs::PermissionsExt, path::Path, process::Command};

fn run(root: &Path, request: &Value) -> Value {
    // 隔离测试子进程环境，避免修改并行测试共用的宿主环境。
    #[cfg(target_os = "macos")]
    let mut command = {
        // 与 Runtime 一致，由系统父进程启动本地链接的助手；保留真实退出状态与输出。
        let mut command = Command::new("/usr/bin/python3");
        command.args(["-I", "-S", "-c", "import subprocess,sys; r=subprocess.run(sys.argv[1:]).returncode; sys.exit(r if r>=0 else 128-r)"]);
        command.arg(env!("CARGO_BIN_EXE_areal-runtime-fs"));
        command
    };
    #[cfg(not(target_os = "macos"))]
    let mut command = Command::new(env!("CARGO_BIN_EXE_areal-runtime-fs"));
    let output = command
        .args(["--search", &request.to_string()])
        .env("PATH", root.join("host-tools"))
        .env("RIPGREP_CONFIG_PATH", root.join("rg-config"))
        .output()
        .unwrap();
    assert!(output.status.success(), "{:?}", output);
    serde_json::from_slice(&output.stdout).unwrap()
}

#[test]
fn embedded_search_needs_no_host_tools_and_preserves_selection_and_globs() {
    let temp = tempfile::tempdir().unwrap();
    let outer = temp.path();
    let repo = outer.join("repo with spaces");
    fs::create_dir_all(repo.join("selected[1]")).unwrap();
    fs::create_dir_all(outer.join("host-tools")).unwrap();
    fs::create_dir(repo.join(".git")).unwrap();
    fs::write(outer.join("host-tools/rg"), "#!/bin/sh\nexit 99\n").unwrap();
    fs::set_permissions(
        outer.join("host-tools/rg"),
        fs::Permissions::from_mode(0o755),
    )
    .unwrap();
    fs::write(outer.join("rg-config"), "--glob=!*.py\n").unwrap();
    fs::write(outer.join(".ignore"), "keep.py\n").unwrap();
    fs::write(repo.join(".gitignore"), "ignored.py\n").unwrap();
    fs::write(repo.join("selected[1]/keep.py"), "needle 中文\n").unwrap();
    fs::write(repo.join("selected[1]/ignored.py"), "needle ignored\n").unwrap();
    fs::write(repo.join("outside.py"), "needle outside\n").unwrap();
    let mut request = json!({"path":"workspace://repo/selected[1]", "roots":{"repo":repo}, "pattern":"needle", "context":0});
    let result = run(outer, &request);
    assert_eq!(result["result"]["limited"], false);
    assert_eq!(result["result"]["matches"].as_array().unwrap().len(), 1);
    assert_eq!(result["result"]["matches"][0]["text"], "needle 中文\n");
    request["glob"] = json!("!*.py");
    assert_eq!(run(outer, &request)["result"]["matches"], json!([]));
    request["glob"] = json!("*.py");
    assert_eq!(
        run(outer, &request)["result"]["matches"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    request["pattern"] = json!("[");
    assert!(
        run(outer, &request)["error"]
            .as_str()
            .unwrap()
            .contains("search failed")
    );
}

fn search_file(root: &Path, name: &str, pattern: &str, context: usize, limit: usize) -> Value {
    run(
        root,
        &json!({"path":format!("workspace://repo/{name}"),"roots":{"repo":root},
            "pattern":pattern,"context":context,"limit":limit}),
    )
}

fn bounded_result(result: &Value) -> &Value {
    let value = &result["result"];
    assert!(value.is_object(), "{result}");
    assert!(serde_json::to_vec(value).unwrap().len() <= 13_000);
    value
}

#[test]
fn search_long_match_and_optional_context_keep_real_locators() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let marker = "locator_fixture_needle";
    let long_match = format!("{}{marker}{}\n", "x".repeat(30_000), "y".repeat(29_977));
    assert_eq!(long_match.len(), 60_000);
    fs::write(root.join("long-match.txt"), &long_match).unwrap();
    let response = search_file(root, "long-match.txt", marker, 0, 50);
    let result = bounded_result(&response);
    let row = &result["matches"][0];
    assert_eq!(row["kind"], "match");
    assert_eq!(row["line"], 1);
    assert!(row["path"].as_str().unwrap().ends_with("long-match.txt"));
    assert_eq!(row["sourceLineBytes"], 60_000);
    assert_eq!(row["textTruncated"], true);
    assert!(row["textOmittedBytes"].as_u64().unwrap() > 0);
    assert_eq!(result["observedMatches"], 1);
    assert_eq!(result["returnedMatches"], 1);
    assert_eq!(result["searchComplete"], true);

    fs::write(
        root.join("long-context.txt"),
        format!("{}\n{marker}\n", "x".repeat(59_999)),
    )
    .unwrap();
    let response = search_file(root, "long-context.txt", marker, 1, 50);
    let result = bounded_result(&response);
    let hit = result["matches"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["kind"] == "match")
        .unwrap();
    assert_eq!(hit["line"], 2);
    assert_eq!(hit["text"], format!("{marker}\n"));
    assert_eq!(result["omittedContextRows"], 1);
    assert_eq!(result["searchComplete"], true);
    let control = search_file(root, "long-context.txt", marker, 0, 50);
    assert_eq!(bounded_result(&control)["limited"], false);
}

#[test]
fn search_later_match_metadata_displaces_earlier_bodies() {
    let temp = tempfile::tempdir().unwrap();
    let source = (0..10)
        .map(|index| format!("needle{index} {}\n", "x".repeat(6000)))
        .collect::<String>();
    fs::write(temp.path().join("many.txt"), source).unwrap();
    let response = search_file(temp.path(), "many.txt", "needle", 0, 50);
    let result = bounded_result(&response);
    let matches = result["matches"].as_array().unwrap();
    assert_eq!(matches.len(), 10);
    assert_eq!(result["observedMatches"], 10);
    assert_eq!(result["returnedMatches"], 10);
    assert_eq!(result["omittedObservedMatches"], 0);
    for (index, row) in matches.iter().enumerate() {
        assert_eq!(row["line"], index + 1);
        assert!(row["path"].as_str().unwrap().ends_with("many.txt"));
    }
    assert!(matches.iter().any(|row| row["textTruncated"] == true));
    assert_eq!(result["searchComplete"], true);

    for name in ["a.txt", "b.txt"] {
        fs::write(
            temp.path().join(name),
            format!("needle{}\n", "x".repeat(59_993)),
        )
        .unwrap();
    }
    let response = search_file(temp.path(), "", "needle", 0, 50);
    let result = bounded_result(&response);
    assert_eq!(result["returnedMatches"], 12);
    assert_eq!(result["searchComplete"], true);
}

#[test]
fn search_metadata_exhaustion_reports_only_observed_counts() {
    let temp = tempfile::tempdir().unwrap();
    fs::write(temp.path().join("many.txt"), "needle\n".repeat(200)).unwrap();
    let response = search_file(temp.path(), "many.txt", "needle", 0, 1000);
    let result = bounded_result(&response);
    let returned = result["matches"].as_array().unwrap().len();
    assert!(returned > 0 && returned < 200);
    assert_eq!(result["returnedMatches"], returned);
    assert_eq!(result["observedMatches"], returned + 1);
    assert_eq!(result["omittedObservedMatches"], 1);
    assert_eq!(result["limited"], true);
    assert_eq!(result["searchComplete"], false);
}

#[test]
fn search_multibyte_and_escaped_text_remains_exact_and_bounded() {
    let temp = tempfile::tempdir().unwrap();
    let source = format!("{}needle\n", "汉字\\\"\t".repeat(4500));
    fs::write(temp.path().join("unicode.txt"), &source).unwrap();
    let response = search_file(temp.path(), "unicode.txt", "needle", 0, 50);
    let result = bounded_result(&response);
    let row = &result["matches"][0];
    let text = row["text"].as_str().unwrap();
    assert!(source.starts_with(text));
    assert_eq!(row["sourceLineBytes"], source.len());
    assert_eq!(row["textOmittedBytes"], source.len() - text.len());
    assert_eq!(row["textTruncated"], true);
    assert_eq!(row["line"], 1);
    assert!(!text.is_empty());
}

#[test]
fn search_line_limit_keeps_locator_without_exposing_over_limit_body() {
    let temp = tempfile::tempdir().unwrap();
    for size in [65_536, 65_537] {
        fs::write(
            temp.path().join("boundary.txt"),
            format!("needle{}", "x".repeat(size - 6)),
        )
        .unwrap();
        let response = search_file(temp.path(), "boundary.txt", "needle", 0, 50);
        let result = bounded_result(&response);
        let row = &result["matches"][0];
        assert_eq!(row["line"], 1);
        assert_eq!(row["sourceLineBytes"], size);
        assert_eq!(row["textTruncated"], true);
        assert_eq!(result["searchComplete"], size == 65_536);
        if size > 65_536 {
            assert!(row["text"].is_null());
            assert_eq!(row["textOmittedBytes"], size);
        }
    }
}

#[test]
fn search_unrepresentable_first_locator_is_an_error_not_empty_matches() {
    let temp = tempfile::tempdir().unwrap();
    let mut directory = temp.path().to_path_buf();
    for _ in 0..11 {
        directory.push("\u{0001}".repeat(220));
    }
    fs::create_dir_all(&directory).unwrap();
    fs::write(directory.join("hit.txt"), "needle\n").unwrap();
    let response = search_file(temp.path(), "", "needle", 0, 50);
    assert!(response["result"].is_null());
    assert!(response["error"].as_str().unwrap().contains("locator"));
    assert!(response["error"].as_str().unwrap().contains("13000-byte"));
}

#[test]
fn search_no_match_is_complete_and_not_a_truncated_observation() {
    let temp = tempfile::tempdir().unwrap();
    fs::write(temp.path().join("empty.txt"), "some other content\n").unwrap();
    let response = search_file(temp.path(), "empty.txt", "needle", 0, 50);
    let result = bounded_result(&response);
    assert_eq!(result["matches"], json!([]));
    assert_eq!(result["observedMatches"], 0);
    assert_eq!(result["returnedMatches"], 0);
    assert_eq!(result["omittedObservedMatches"], 0);
    assert_eq!(result["limited"], false);
    assert_eq!(result["searchComplete"], true);
}
