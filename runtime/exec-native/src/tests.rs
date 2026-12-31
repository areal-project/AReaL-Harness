use super::*;
use areal_runtime_supervisor::backend::ScopeAccess;
use std::{collections::BTreeMap, path::Path};

fn test_profile() -> SandboxProfile {
    if cfg!(target_os = "linux") {
        SandboxProfile::OuterContainerPerf
    } else {
        SandboxProfile::Native
    }
}

fn execution(root: &Path, code: &str) -> Execution {
    Execution {
        process_id: "test".into(),
        argv: vec!["/bin/sh".into(), "-c".into(), code.into()],
        cwd: root.into(),
        env: BTreeMap::from([("PATH".into(), "/usr/bin:/bin".into())]),
        read_roots: vec![root.into()],
        write_roots: vec![root.into()],
        read_only_paths: Vec::new(),
        control_mask: Default::default(),
        scope_access: ScopeAccess::Restricted,
        trusted_executable: None,
        builtin_executables: Vec::new(),
        toolchain_roots: Vec::new(),
        tty: false,
        pipe_stdin: false,
        detach: false,
        network: areal_runtime_protocol::NetworkRequest::Deny,
    }
}

#[cfg(target_os = "macos")]
#[test]
fn pinned_script_without_search_path_does_not_prepare_git_database() {
    let mut exec = execution(Path::new("/tmp"), "unused");
    exec.env.clear();
    exec.argv = vec!["/deployment/node".into(), "/deployment/worker.cjs".into()];
    exec.trusted_executable = Some("/deployment/worker.cjs".into());
    exec.builtin_executables = vec!["/deployment/node".into()];
    prepare_system_git(&mut exec);
    assert!(!exec.env.contains_key("xcrun_db"));
    assert_eq!(exec.argv[0], "/deployment/node");
}

#[test]
fn temporary_alias_allows_unix_socket_and_keeps_original_files() {
    let directory = tempfile::tempdir().unwrap();
    let root = directory.path().join("long-temporary-root-".repeat(5));
    std::fs::create_dir(&root).unwrap();
    let root = root.canonicalize().unwrap();
    let mut exec = execution(&root, "unused");
    exec.scope_access = ScopeAccess::Unrestricted;
    exec.network = areal_runtime_protocol::NetworkRequest::Inherit;
    exec.env.insert("TMPDIR".into(), root.display().to_string());
    assert!(std::os::unix::net::UnixListener::bind(root.join("client.sock")).is_err());
    let mut aliases = HashMap::new();
    prepare_temporary_alias(&mut exec, SandboxProfile::FullAccess, &mut aliases).unwrap();
    let alias = PathBuf::from(&exec.env["TMPDIR"]);
    use std::os::unix::fs::PermissionsExt;
    assert_eq!(
        std::fs::metadata(alias.parent().unwrap())
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o700
    );
    assert!(alias.as_os_str().len() < 48);
    let listener = std::os::unix::net::UnixListener::bind(alias.join("client.sock")).unwrap();
    std::fs::write(alias.join("retained.txt"), b"retained").unwrap();
    exec.env.insert("TMPDIR".into(), root.display().to_string());
    prepare_temporary_alias(&mut exec, SandboxProfile::FullAccess, &mut aliases).unwrap();
    assert_eq!(Path::new(&exec.env["TMPDIR"]), alias);
    assert_eq!(
        std::fs::read(alias.join("retained.txt")).unwrap(),
        b"retained"
    );
    drop(listener);
    aliases.clear();
    assert!(!alias.exists());
    assert_eq!(
        std::fs::read(root.join("retained.txt")).unwrap(),
        b"retained"
    );
}

#[test]
fn temporary_alias_never_changes_restricted_or_network_isolated_execution() {
    let directory = tempfile::tempdir().unwrap();
    let root = directory.path().join("long-temporary-root-".repeat(5));
    std::fs::create_dir(&root).unwrap();
    let original = root.display().to_string();
    for (access, protected, network) in [
        (
            ScopeAccess::Restricted,
            false,
            areal_runtime_protocol::NetworkRequest::Inherit,
        ),
        (
            ScopeAccess::Unrestricted,
            true,
            areal_runtime_protocol::NetworkRequest::Inherit,
        ),
        (
            ScopeAccess::Unrestricted,
            false,
            areal_runtime_protocol::NetworkRequest::Deny,
        ),
    ] {
        let mut exec = execution(&root, "unused");
        exec.scope_access = access;
        exec.network = network;
        exec.env.insert("TMPDIR".into(), original.clone());
        let mut aliases = HashMap::new();
        let profile = sandbox::effective_profile(SandboxProfile::FullAccess, access, protected);
        prepare_temporary_alias(&mut exec, profile, &mut aliases).unwrap();
        assert_eq!(exec.env["TMPDIR"], original);
        assert!(aliases.is_empty());
    }
}

#[test]
fn temporary_alias_separates_directories_and_rejects_redirection() {
    let directory = tempfile::tempdir().unwrap();
    let mut aliases = HashMap::new();
    let mut paths = Vec::new();
    for name in ["a", "b"] {
        let root = directory.path().join(name.repeat(90));
        std::fs::create_dir(&root).unwrap();
        let mut exec = execution(&root, "unused");
        exec.scope_access = ScopeAccess::Unrestricted;
        exec.network = areal_runtime_protocol::NetworkRequest::Inherit;
        exec.env.insert("TMPDIR".into(), root.display().to_string());
        prepare_temporary_alias(&mut exec, SandboxProfile::FullAccess, &mut aliases).unwrap();
        paths.push((root, PathBuf::from(&exec.env["TMPDIR"])));
    }
    assert_ne!(paths[0].1, paths[1].1);
    std::fs::write(paths[0].1.join("first"), b"original").unwrap();
    assert!(!paths[1].1.join("first").exists());
    std::fs::remove_file(&paths[0].1).unwrap();
    std::os::unix::fs::symlink(&paths[1].0, &paths[0].1).unwrap();
    let mut exec = execution(&paths[0].0, "unused");
    exec.network = areal_runtime_protocol::NetworkRequest::Inherit;
    exec.env
        .insert("TMPDIR".into(), paths[0].0.display().to_string());
    let error =
        prepare_temporary_alias(&mut exec, SandboxProfile::FullAccess, &mut aliases).unwrap_err();
    assert_eq!(error.code, ErrorCode::Conflict);
    aliases.clear();
    assert_eq!(
        std::fs::read(paths[0].0.join("first")).unwrap(),
        b"original"
    );
    assert!(paths[1].0.is_dir());
}

#[tokio::test]
async fn temporary_alias_survives_commands_and_is_removed_after_backend_shutdown() {
    let directory = tempfile::tempdir().unwrap();
    let root = directory.path().join("long-temporary-root-".repeat(5));
    std::fs::create_dir(&root).unwrap();
    let root = root.canonicalize().unwrap();
    let backend = NativeBackend::launch_with_profile(SandboxProfile::FullAccess)
        .await
        .unwrap();
    let mut first = execution(
        &root,
        "printf retained > \"$TMPDIR/probe\"; printf '%s' \"$TMPDIR\"",
    );
    first.scope_access = ScopeAccess::Unrestricted;
    first.network = areal_runtime_protocol::NetworkRequest::Inherit;
    first
        .env
        .insert("TMPDIR".into(), root.display().to_string());
    let mut second = first.clone();
    let mut rx = backend.start(first).await.unwrap();
    let (output, status) = collect(&mut rx, &backend).await;
    assert_eq!(status, Some(0));
    let alias = PathBuf::from(String::from_utf8(output).unwrap());
    second.process_id = "second".into();
    second.argv[2] = "cat \"$TMPDIR/probe\"".into();
    let mut rx = backend.start(second).await.unwrap();
    let (output, status) = collect(&mut rx, &backend).await;
    assert_eq!(status, Some(0));
    assert_eq!(output, b"retained");
    backend.shutdown().await.unwrap();
    assert!(!alias.exists());
    assert_eq!(std::fs::read(root.join("probe")).unwrap(), b"retained");
}

#[cfg(target_os = "macos")]
#[test]
fn builtin_launcher_requires_the_exact_deployment_executable() {
    let mut exec = execution(Path::new("/workspace"), "unused");
    exec.builtin_executables = vec!["/deployment/areal-runtime-fs".into()];
    for (program, trusted) in [
        ("/deployment/areal-runtime-fs", true),
        ("/deployment/other", false),
        ("/deployment/areal-runtime-fs-sibling", false),
        ("/deployment/./areal-runtime-fs", false),
        ("areal-runtime-fs", false),
        ("/bin/sh", false),
    ] {
        exec.argv = vec![program.into(), "--search".into(), "{}".into()];
        let mut command = macos_command(&exec, "/usr/bin/sandbox-exec");
        command.args(["-p", "fixed-policy", program, "--search", "{}"]);
        let command = command.as_std();
        assert_eq!(
            command.get_program(),
            if trusted {
                "/usr/bin/python3"
            } else {
                "/usr/bin/sandbox-exec"
            },
            "{program}"
        );
        let args: Vec<_> = command.get_args().collect();
        assert_eq!(
            &args[args.len() - 5..],
            ["-p", "fixed-policy", program, "--search", "{}"],
            "启动桥接必须保留沙箱策略与原始命令"
        );
    }
    exec.argv = vec!["relative-helper".into()];
    exec.builtin_executables = vec!["relative-helper".into()];
    assert_eq!(
        macos_command(&exec, "/usr/bin/sandbox-exec")
            .as_std()
            .get_program(),
        "/usr/bin/sandbox-exec"
    );
    exec.trusted_executable = Some("/deployment/other-helper".into());
    assert_eq!(
        macos_command(&exec, "/usr/bin/sandbox-exec")
            .as_std()
            .get_program(),
        "/usr/bin/python3"
    );
}

async fn collect(
    rx: &mut mpsc::Receiver<Event>,
    backend: &NativeBackend,
) -> (Vec<u8>, Option<i32>) {
    tokio::time::timeout(Duration::from_secs(5), async {
        let mut output = Vec::new();
        let mut exited = None;
        while let Some(event) = rx.recv().await {
            match event {
                Event::Failed { error, .. } => panic!("executor failed: {error}"),
                Event::Output(_, bytes) => {
                    assert!(exited.is_none());
                    output.extend(bytes);
                }
                Event::Exited { exit_code, .. } => {
                    assert!(exited.is_none());
                    exited = Some(exit_code);
                }
                Event::Closed => return (output, exited.expect("exit before closed")),
            }
        }
        panic!(
            "missing completion: {:?}",
            backend.state.lock().unwrap().failure
        );
    })
    .await
    .unwrap()
}
#[tokio::test]
async fn signal_exit_preserves_the_actual_termination_reason() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    let backend = NativeBackend::launch_with_profile(test_profile())
        .await
        .unwrap();
    let mut rx = backend
        .start(execution(&root, "kill -TERM $$"))
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        let mut signalled = false;
        while let Some(event) = rx.recv().await {
            match event {
                Event::Failed { error, .. } => panic!("executor failed: {error}"),
                Event::Exited {
                    exit_code, signal, ..
                } => {
                    if cfg!(target_os = "linux") {
                        // Bubblewrap 将内部命令的信号终止投影为退出码；保留实际宿主进程事实。
                        assert_eq!(exit_code, Some(128 + libc::SIGTERM));
                        assert_eq!(signal, None);
                    } else {
                        assert_eq!(exit_code, None);
                        assert_eq!(signal, Some(libc::SIGTERM));
                    }
                    signalled = true;
                }
                Event::Closed => {
                    assert!(signalled);
                    return;
                }
                Event::Output(_, _) => {}
            }
        }
        panic!("missing signal exit and cleanup acknowledgement");
    })
    .await
    .unwrap();
    backend.shutdown().await.unwrap();
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn matching_payload_command_line_does_not_kill_its_reaper() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    let backend = NativeBackend::launch_with_profile(SandboxProfile::FullAccess)
        .await
        .unwrap();
    let marker = format!("areal-payload-match-{}", std::process::id());
    let mut exec = execution(&root, "unused");
    exec.argv = vec![
        "/usr/bin/python3".into(),
        "-c".into(),
        r#"import os,signal,sys
from pathlib import Path
for entry in Path('/proc').iterdir():
 if not entry.name.isdecimal() or int(entry.name)==os.getpid():continue
 try:command=(entry/'cmdline').read_bytes()
 except OSError:continue
 if sys.argv[1].encode() in command and b'areal-runtime-reaper' in command:
  os.kill(int(entry.name),signal.SIGKILL)
print('matching cleanup finished')
"#
        .into(),
        marker,
    ];
    exec.process_id = "matched".into();
    let mut rx = backend.start(exec).await.unwrap();
    let (_, code) = collect(&mut rx, &backend).await;
    assert_eq!(code, Some(0));
    let mut rx = backend
        .start(execution(&root, "printf reaper-survived"))
        .await
        .unwrap();
    let (output, code) = collect(&mut rx, &backend).await;
    assert_eq!(code, Some(0));
    assert_eq!(output, b"reaper-survived");
    backend.shutdown().await.unwrap();
}

#[tokio::test]
async fn pipe_input_and_output_are_drained_before_completion() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    let backend = NativeBackend::launch_with_profile(test_profile())
        .await
        .unwrap();
    assert!(backend.restricted_scope_isolation());
    backend.check_scope(ScopeAccess::Restricted, false).unwrap();
    let mut exec = execution(
        &root,
        "read -r line; printf '%s' \"$line\"; printf stderr >&2; test -z \"$HOME\"",
    );
    exec.pipe_stdin = true;
    let mut rx = backend.start(exec).await.unwrap();
    backend.write("test", "write", b"hello\n").await.unwrap();
    let (output, code) = collect(&mut rx, &backend).await;
    assert_eq!(code, Some(0));
    let output = String::from_utf8(output).unwrap();
    assert!(output.contains("hello") && output.contains("stderr"));
    backend.shutdown().await.unwrap();
}
#[tokio::test]
async fn pty_has_controlling_terminal_and_accepts_input() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    let backend = NativeBackend::launch_with_profile(test_profile())
        .await
        .unwrap();
    let mut exec = execution(
        &root,
        "test -t 0 && test -t 1 && test -t 2 || exit 7; read -r line; printf 'received:%s' \"$line\"",
    );
    exec.tty = true;
    let mut rx = backend.start(exec).await.unwrap();
    backend.write("test", "write", b"hello\n").await.unwrap();
    let (output, code) = collect(&mut rx, &backend).await;
    assert_eq!(code, Some(0), "{}", String::from_utf8_lossy(&output));
    assert!(String::from_utf8_lossy(&output).contains("received:hello"));
    backend.shutdown().await.unwrap();
}
#[tokio::test]
async fn terminate_reaps_process_group_and_shutdown_closes_admission() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    let backend = NativeBackend::launch_with_profile(test_profile())
        .await
        .unwrap();
    // Exercise fast leader/descendant exit repeatedly: signalling a successfully
    // killed group twice can race zombie reaping and return EPERM on macOS.
    for index in 0..16 {
        let mut exec = execution(&root, "sleep 60 & printf ready; wait");
        exec.process_id = format!("terminate-{index}");
        let id = exec.process_id.clone();
        let mut rx = backend.start(exec).await.unwrap();
        assert!(matches!(rx.recv().await, Some(Event::Output(_, _))));
        backend.terminate(&id).await.unwrap();
        // The shell may finish wait and exit successfully as the group signal
        // kills its last child. Require confirmed exit/EOF, not a signal code.
        collect(&mut rx, &backend).await;
    }
    backend.shutdown().await.unwrap();
    assert!(backend.start(execution(&root, "true")).await.is_err());
}
#[tokio::test]
async fn stalled_output_is_isolated_after_cleanup_and_next_execution_runs() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    let backend = NativeBackend::launch_with_profile(test_profile())
        .await
        .unwrap();
    let mut rx = backend
        .start(execution(&root, "exec /usr/bin/yes"))
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if backend.state.lock().unwrap().processes.is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("stalled output cleanup did not complete promptly");
    let mut closed = false;
    while let Some(event) = rx.recv().await {
        closed |= matches!(event, Event::Closed);
    }
    assert!(!closed);
    assert!(!backend.state.lock().unwrap().closed);
    assert!(backend.state.lock().unwrap().failure.is_none());
    let mut next = backend
        .start(execution(&root, "printf still-available"))
        .await
        .unwrap();
    assert_eq!(
        collect(&mut next, &backend).await,
        (b"still-available".to_vec(), Some(0))
    );
    backend.shutdown().await.unwrap();
}

#[tokio::test]
async fn caller_arguments_are_data_not_shell_source() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    let backend = NativeBackend::launch_with_profile(test_profile())
        .await
        .unwrap();
    let literal = "-p 'quoted' $(touch injected) `touch injected2` ;\n中文";
    let mut exec = execution(&root, "");
    exec.argv = vec!["/usr/bin/printf".into(), "%s".into(), literal.into()];
    let mut rx = backend.start(exec).await.unwrap();
    let (output, code) = collect(&mut rx, &backend).await;
    assert_eq!(code, Some(0));
    assert_eq!(output, literal.as_bytes());
    assert!(!root.join("injected").exists());
    assert!(!root.join("injected2").exists());
    backend.shutdown().await.unwrap();
}

#[tokio::test]
async fn termination_racing_natural_exit_still_confirms_completion() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    let backend = NativeBackend::launch_with_profile(test_profile())
        .await
        .unwrap();
    for index in 0..32 {
        let mut exec = execution(&root, "/usr/bin/head -c 9000 /dev/zero");
        exec.process_id = format!("exit-race-{index}");
        let id = exec.process_id.clone();
        let mut rx = backend.start(exec).await.unwrap();
        assert!(matches!(rx.recv().await, Some(Event::Output(_, _))));
        backend.terminate(&id).await.unwrap();
        collect(&mut rx, &backend).await;
    }
    backend.shutdown().await.unwrap();
}

fn native_path_backend(result: Result<NativeBackend>, required: bool) -> Option<NativeBackend> {
    match result {
        Ok(backend) => Some(backend),
        Err(error) if error.code == ErrorCode::Unsupported && !required => {
            eprintln!("skipping Linux native profile test: {error}");
            None
        }
        Err(error) => panic!("cannot initialize Linux native profile: {error}"),
    }
}

#[test]
#[should_panic(expected = "cannot initialize Linux native profile")]
fn unsupported_native_path_profile_fails_in_ci() {
    native_path_backend(
        Err(Error::new(ErrorCode::Unsupported, "sandbox unavailable")),
        true,
    );
}

#[test]
fn unsupported_native_path_profile_can_skip_locally() {
    assert!(
        native_path_backend(
            Err(Error::new(ErrorCode::Unsupported, "sandbox unavailable")),
            false
        )
        .is_none()
    );
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn native_profile_enforces_path_roots_without_outer_container() {
    let directory = tempfile::tempdir().unwrap();
    let root = directory.path().canonicalize().unwrap();
    let allowed = root.join("allowed");
    let outside = root.join("outside");
    std::fs::create_dir(&allowed).unwrap();
    std::fs::create_dir(&outside).unwrap();
    std::fs::write(allowed.join("visible"), "visible").unwrap();
    std::fs::write(outside.join("secret"), "secret").unwrap();

    let Some(backend) = native_path_backend(
        NativeBackend::launch_with_profile(SandboxProfile::Native).await,
        // 两种原生测试镜像都显式要求沙箱能力，容器不会自动继承 CI。
        std::env::var_os("CI").is_some() || std::env::var_os("AREAL_REQUIRE_NATIVE").is_some(),
    ) else {
        return;
    };
    let mut exec = execution(
        &allowed,
        &format!(
            "test \"$MCP_OPTION\" = 'two words' && test \"$(cat visible)\" = visible && test ! -e '{}'",
            outside.join("secret").display()
        ),
    );
    exec.env.insert("MCP_OPTION".into(), "two words".into());
    exec.process_id = "native-path-policy".into();
    let mut rx = backend.start(exec).await.unwrap();
    let (output, code) = collect(&mut rx, &backend).await;
    assert_eq!(code, Some(0), "{}", String::from_utf8_lossy(&output));
    backend.shutdown().await.unwrap();
}

#[tokio::test]
async fn shutdown_waits_for_all_active_children() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    let backend = NativeBackend::launch_with_profile(test_profile())
        .await
        .unwrap();
    let mut receivers = Vec::new();
    for index in 0..3 {
        let mut exec = execution(&root, "printf ready; exec /bin/sleep 60");
        exec.process_id = format!("shutdown-{index}");
        let mut rx = backend.start(exec).await.unwrap();
        assert!(matches!(rx.recv().await, Some(Event::Output(_, _))));
        receivers.push(rx);
    }
    backend.shutdown().await.unwrap();
    assert!(backend.state.lock().unwrap().processes.is_empty());
    for mut rx in receivers {
        let (_, code) = collect(&mut rx, &backend).await;
        assert_eq!(code, None);
    }
}

// Linux's private PID namespace is a stronger boundary than a process group.
// Exercise bounded fanout, grandchildren and setsid; this does not claim a
// per-Scope descendant-count or memory limit, nor the same guarantee on macOS.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn namespace_exit_and_cancel_stop_detached_grandchildren() {
    for cancel in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let backend = NativeBackend::launch_with_profile(test_profile())
            .await
            .unwrap();
        let script = r#"
import os, time
from pathlib import Path
for index in range(12):
    if os.fork() == 0:
        os.setsid()
        if os.fork() == 0:
            while True:
                with open('ticks-' + str(index), 'a') as f: f.write('tick\n')
                time.sleep(.02)
        while True: time.sleep(1)
until = time.monotonic() + 3
while len(list(Path('.').glob('ticks-*'))) != 12:
    assert time.monotonic() < until
    time.sleep(.01)
print('ready', flush=True)
if os.environ['WAIT'] == '1':
    while True: time.sleep(1)
"#;
        let mut exec = execution(&root, "");
        exec.argv = vec!["/usr/bin/python3".into(), "-c".into(), script.into()];
        exec.env
            .insert("WAIT".into(), if cancel { "1" } else { "0" }.into());
        let mut rx = backend.start(exec).await.unwrap();
        let first = tokio::time::timeout(Duration::from_secs(5), rx.recv())
            .await
            .unwrap();
        assert!(matches!(first, Some(Event::Output(_, _))), "{first:?}");
        if cancel {
            backend.terminate("test").await.unwrap();
        }
        collect(&mut rx, &backend).await;
        let sizes = || {
            let mut files: Vec<_> = std::fs::read_dir(&root)
                .unwrap()
                .map(|e| {
                    let e = e.unwrap();
                    (e.file_name(), e.metadata().unwrap().len())
                })
                .collect();
            files.sort();
            files
        };
        let before = sizes();
        assert_eq!(before.len(), 12);
        tokio::time::sleep(Duration::from_millis(150)).await;
        assert_eq!(
            before,
            sizes(),
            "detached descendants survived namespace cleanup"
        );
        backend.shutdown().await.unwrap();
    }
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn system_python_direct_and_shell_commands_preserve_sandbox() {
    let dir = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    std::fs::write(root.join("fixture"), "python-ok").unwrap();
    std::fs::write(outside.path().join("secret"), "must-not-read").unwrap();
    let backend = NativeBackend::launch_with_profile(test_profile())
        .await
        .unwrap();
    for (index, direct) in [true, false].into_iter().enumerate() {
        let code = format!(
            "import pathlib; print(pathlib.Path('fixture').read_text()); p=pathlib.Path({:?});\ntry: p.read_text(); raise AssertionError('escaped sandbox')\nexcept PermissionError: print('outside-denied')\ntry: p.write_text('changed'); raise AssertionError('escaped sandbox')\nexcept PermissionError: print('write-denied')",
            outside.path().join("secret").display().to_string()
        );
        let mut exec = execution(
            &root,
            "python3 -I -B -c \"import pathlib; print(pathlib.Path('fixture').read_text())\"",
        );
        exec.process_id = format!("python-{index}");
        if direct {
            exec.argv = vec![
                "/usr/bin/python3".into(),
                "-I".into(),
                "-B".into(),
                "-c".into(),
                code,
            ];
        }
        let mut rx = backend.start(exec).await.unwrap();
        let (output, exit) = collect(&mut rx, &backend).await;
        assert_eq!(exit, Some(0), "{}", String::from_utf8_lossy(&output));
        assert!(String::from_utf8_lossy(&output).contains("python-ok"));
        if direct {
            assert!(String::from_utf8_lossy(&output).contains("write-denied"));
        }
    }
    backend.shutdown().await.unwrap();
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn system_git_reads_a_repository_but_cannot_write_its_index_or_configuration() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    let source = root.join("source");
    let scratch = root.join("scratch");
    std::fs::create_dir(&source).unwrap();
    std::fs::create_dir(&scratch).unwrap();
    std::fs::write(source.join("fixture"), "original\n").unwrap();
    for args in [
        vec!["init", "-q"],
        vec!["add", "fixture"],
        vec![
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "commit.gpgsign=false",
            "-c",
            "user.name=fixture",
            "-c",
            "user.email=fixture@example.invalid",
            "commit",
            "-qm",
            "fixture-commit",
        ],
    ] {
        let output = std::process::Command::new("/usr/bin/git")
            .args(args)
            .env_clear()
            .env("PATH", "/usr/bin:/bin")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .current_dir(&source)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
    let index = std::fs::read(source.join(".git/index")).unwrap();
    let config = std::fs::read(source.join(".git/config")).unwrap();
    for profile in [SandboxProfile::Native, SandboxProfile::FullAccess] {
        let backend = NativeBackend::launch_with_profile(profile).await.unwrap();
        for (number, command, direct, succeeds) in [
            (0, "--version", true, true),
            (
                1,
                "git status --porcelain && git diff --no-ext-diff && git log -1 --format=%s",
                false,
                true,
            ),
            (2, "git add fixture", false, false),
            (3, "git config runtime.probe changed", false, false),
        ] {
            let mut exec = execution(&source, command);
            exec.process_id = format!("git-{number}");
            exec.read_roots = vec![source.clone(), scratch.clone()];
            exec.write_roots = vec![scratch.clone()];
            exec.env
                .insert("TMPDIR".into(), scratch.to_string_lossy().into_owned());
            if direct {
                exec.argv = vec!["/usr/bin/git".into(), command.into()];
            }
            let mut rx = backend.start(exec).await.unwrap();
            let (output, exit) = collect(&mut rx, &backend).await;
            assert_eq!(
                exit == Some(0),
                succeeds,
                "{command}: {}",
                String::from_utf8_lossy(&output)
            );
            if number == 1 {
                assert!(String::from_utf8_lossy(&output).contains("fixture-commit"));
            }
        }
        backend.shutdown().await.unwrap();
    }
    assert_eq!(std::fs::read(source.join(".git/index")).unwrap(), index);
    assert_eq!(std::fs::read(source.join(".git/config")).unwrap(), config);
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn private_shell_heredocs_preserve_source_and_shared_temporary_file_isolation() {
    let temp = tempfile::tempdir().unwrap();
    let outside = tempfile::NamedTempFile::new().unwrap();
    let root = temp.path().canonicalize().unwrap();
    let source = root.join("source");
    let scratch = root.join("scratch");
    std::fs::create_dir(&source).unwrap();
    std::fs::create_dir(&scratch).unwrap();
    std::fs::write(source.join("fixture"), "original").unwrap();
    std::fs::write(outside.path(), "private-outside-sentinel").unwrap();
    let payload = "x".repeat(80_000);
    let code = format!(
        "set -e\ncat <<'LITERAL'\nliteral $HOME $(false)\nLITERAL\nwc -c <<'LARGE'\n{payload}\nLARGE\nprintf scratch-ok > \"$TMPDIR/probe\"\nif printf bad > fixture; then exit 31; fi\nif cat '{outside}'; then exit 32; fi\nif printf bad > '{outside}'; then exit 33; fi\nprintf '\nreadonly-preserved\n'\n",
        outside = outside.path().display(),
    );
    let backend = NativeBackend::launch_with_profile(SandboxProfile::FullAccess)
        .await
        .unwrap();
    for (number, program) in ["/bin/bash", "/bin/sh"].into_iter().enumerate() {
        let mut exec = execution(&source, &code);
        exec.process_id = format!("heredoc-{number}");
        exec.argv[0] = program.into();
        exec.read_roots = vec![source.clone(), scratch.clone()];
        exec.write_roots = vec![scratch.clone()];
        exec.env
            .insert("TMPDIR".into(), scratch.to_string_lossy().into_owned());
        let mut rx = backend.start(exec).await.unwrap();
        let (output, exit) = collect(&mut rx, &backend).await;
        let text = String::from_utf8_lossy(&output);
        assert_eq!(exit, Some(0), "{program}: {text}");
        assert!(text.contains("literal $HOME $(false)"), "{text}");
        assert!(text.contains("80001"), "{text}");
        assert!(text.contains("readonly-preserved"), "{text}");
        assert!(!text.contains("private-outside-sentinel"), "{text}");
    }
    backend.shutdown().await.unwrap();
    assert_eq!(
        std::fs::read_to_string(source.join("fixture")).unwrap(),
        "original"
    );
    assert_eq!(
        std::fs::read_to_string(scratch.join("probe")).unwrap(),
        "scratch-ok"
    );
    assert_eq!(
        std::fs::read_to_string(outside.path()).unwrap(),
        "private-outside-sentinel"
    );
}

#[cfg(target_os = "linux")]
mod linux_reaping;

#[cfg(target_os = "macos")]
mod macos_reaping;

#[tokio::test]
async fn native_scope_reads_public_inputs_and_writes_scratch() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    let public = root.join("scratch/public");
    std::fs::create_dir_all(&public).unwrap();
    std::fs::write(public.join("task"), "input-sentinel").unwrap();
    let backend = NativeBackend::launch_with_profile(SandboxProfile::FullAccess)
        .await
        .unwrap();
    for access in [ScopeAccess::Restricted, ScopeAccess::Unrestricted] {
        let mut request = execution(
            &root,
            "cat scratch/public/task && printf output-sentinel > scratch/result",
        );
        request.scope_access = access;
        if access == ScopeAccess::Unrestricted {
            request.read_roots = vec!["/".into()];
            request.write_roots = vec!["/".into()];
        }
        request.read_only_paths = vec![public.clone()];
        let mut rx = backend.start(request).await.unwrap();
        let (output, status) = collect(&mut rx, &backend).await;
        assert_eq!(status, Some(0), "{}", String::from_utf8_lossy(&output));
        assert_eq!(output, b"input-sentinel");
        assert_eq!(
            std::fs::read(root.join("scratch/result")).unwrap(),
            b"output-sentinel"
        );
    }
    backend.shutdown().await.unwrap();
}

#[tokio::test]
async fn public_inputs_block_mutation_and_ancestor_replacement_in_full_access() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    let public = root.join("scratch/public");
    std::fs::create_dir_all(&public).unwrap();
    std::fs::write(public.join("task"), "original").unwrap();
    // 文件故意保持可写，证明不是 chmod 在提供只读保证。
    let mut mutations: Vec<String> = [
        "printf changed > scratch/public/task",
        "rm scratch/public/task",
        "mv scratch/public scratch/moved",
        "mv scratch moved",
        "ln scratch/public/task linked && printf changed > linked",
        "ln -s scratch/public alias && printf changed > alias/task",
    ]
    .into_iter()
    .map(str::to_owned)
    .collect();
    if cfg!(target_os = "linux") {
        mutations.push(format!(
            "printf changed > /proc/1/root{}/task",
            public.display()
        ));
    }
    for code in mutations {
        let backend = NativeBackend::launch_with_profile(SandboxProfile::FullAccess)
            .await
            .unwrap();
        let mut request = execution(&root, &code);
        request.read_roots = vec!["/".into()];
        request.write_roots = vec!["/".into()];
        request.read_only_paths = vec![public.clone()];
        request.scope_access = ScopeAccess::Unrestricted;
        request.network = areal_runtime_protocol::NetworkRequest::Inherit;
        let mut rx = backend.start(request).await.unwrap();
        let (_, status) = collect(&mut rx, &backend).await;
        assert_ne!(status, Some(0), "mutation succeeded: {code}");
        backend.shutdown().await.unwrap();
        assert_eq!(std::fs::read(public.join("task")).unwrap(), b"original");
    }
    // 收窄到可写工作区后，中间父目录仍须固定，不能通过重命名替换输入路径。
    let backend = NativeBackend::launch_with_profile(SandboxProfile::FullAccess)
        .await
        .unwrap();
    let mut request = execution(&root, "mv scratch moved");
    request.read_only_paths = vec![public.clone()];
    let mut rx = backend.start(request).await.unwrap();
    let (_, status) = collect(&mut rx, &backend).await;
    assert_ne!(
        status,
        Some(0),
        "restricted scope renamed the input ancestor"
    );
    backend.shutdown().await.unwrap();
    assert_eq!(std::fs::read(public.join("task")).unwrap(), b"original");
    let nested = public.join("nested");
    std::fs::create_dir(&nested).unwrap();
    std::fs::write(nested.join("task"), "nested-original").unwrap();
    let backend = NativeBackend::launch_with_profile(SandboxProfile::FullAccess)
        .await
        .unwrap();
    let mut request = execution(&nested, "printf changed > task");
    request.read_only_paths = vec![public.clone()];
    let mut rx = backend.start(request).await.unwrap();
    let (_, status) = collect(&mut rx, &backend).await;
    assert_ne!(status, Some(0));
    assert_eq!(
        std::fs::read(nested.join("task")).unwrap(),
        b"nested-original"
    );
    backend.shutdown().await.unwrap();
    let backend = NativeBackend::launch_with_profile(SandboxProfile::FullAccess)
        .await
        .unwrap();
    let mut request = execution(
        &root,
        "cat scratch/public/task; printf allowed > scratch/output",
    );
    request.read_only_paths = vec![public];
    let mut rx = backend.start(request).await.unwrap();
    let (output, status) = collect(&mut rx, &backend).await;
    assert_eq!(status, Some(0), "{}", String::from_utf8_lossy(&output));
    assert_eq!(output, b"original");
    assert_eq!(
        std::fs::read(root.join("scratch/output")).unwrap(),
        b"allowed"
    );
    backend.shutdown().await.unwrap();
}

#[tokio::test]
async fn full_access_enoent_distinguishes_missing_path_executable_interpreter_and_cwd() {
    use std::os::unix::fs::PermissionsExt;

    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    let backend = NativeBackend::launch_with_profile(SandboxProfile::FullAccess)
        .await
        .unwrap();
    let unrestricted_exec = |id: &str| {
        let mut exec = execution(&root, "unused");
        exec.process_id = id.into();
        exec.scope_access = ScopeAccess::Unrestricted;
        exec.network = areal_runtime_protocol::NetworkRequest::Inherit;
        exec
    };

    let mut missing_in_path = unrestricted_exec("missing-in-path");
    missing_in_path.argv = vec!["nonexistent-areal-bin-xyz-991".into(), "--version".into()];
    let err = match backend.start(missing_in_path).await {
        Err(err) => err,
        Ok(_) => panic!("expected missing executable in PATH to fail"),
    };
    assert_eq!(err.code, ErrorCode::InvalidArgument);
    assert!(
        err.message
            .contains("executable \"nonexistent-areal-bin-xyz-991\" not found in PATH"),
        "{}",
        err.message
    );

    let mut missing_file = unrestricted_exec("missing-file");
    missing_file.argv = vec!["./missing-local-binary".into()];
    let err = match backend.start(missing_file).await {
        Err(err) => err,
        Ok(_) => panic!("expected missing explicit executable path to fail"),
    };
    assert_eq!(err.code, ErrorCode::InvalidArgument);
    assert!(
        err.message
            .contains("executable \"./missing-local-binary\" does not exist"),
        "{}",
        err.message
    );

    let broken_script = root.join("broken-shebang.sh");
    std::fs::write(&broken_script, "#!/nonexistent-areal-interp/sh\necho hi\n").unwrap();
    std::fs::set_permissions(&broken_script, std::fs::Permissions::from_mode(0o755)).unwrap();
    let mut bad_interp = unrestricted_exec("bad-interp");
    bad_interp.argv = vec!["./broken-shebang.sh".into()];
    let err = match backend.start(bad_interp).await {
        Err(err) => err,
        Ok(_) => panic!("expected script with missing interpreter to fail"),
    };
    assert_eq!(err.code, ErrorCode::InvalidArgument);
    assert!(
        err.message
            .contains("exists, but its #! interpreter or dynamic linker was not found"),
        "{}",
        err.message
    );

    let missing_cwd_path = root.join("removed-cwd");
    let mut missing_cwd = unrestricted_exec("missing-cwd");
    missing_cwd.cwd = missing_cwd_path.clone();
    missing_cwd.argv = vec!["/bin/true".into()];
    let err = match backend.start(missing_cwd).await {
        Err(err) => err,
        Ok(_) => panic!("expected missing cwd to fail"),
    };
    assert_eq!(err.code, ErrorCode::InvalidArgument);
    assert!(
        err.message.contains("working directory") && err.message.contains("does not exist"),
        "{}",
        err.message
    );

    // 验证受限沙箱模式不会探测宿主路径存在性，同时验证 Linux reaper 回执修饰逻辑一致。
    let restricted_exec = execution(&root, "unused");
    let restricted_err = spawn_execution_error(
        io::Error::from_raw_os_error(libc::ENOENT),
        &restricted_exec,
        SandboxProfile::Native,
    );
    assert_eq!(
        restricted_err.message,
        format!(
            "cannot start sandboxed process: {}",
            io::Error::from_raw_os_error(libc::ENOENT)
        )
    );
    let mut reaper_err = Error::new(
        ErrorCode::InvalidArgument,
        "cannot start sandboxed process: No such file or directory (os error 2)",
    );
    let mut reaper_exec = execution(&root, "unused");
    reaper_exec.argv = vec!["git-missing-xyz".into()];
    annotate_reaper_enoent(
        &mut reaper_err,
        &FullAccessEnoentContext::from_execution(&reaper_exec),
    );
    assert!(
        reaper_err
            .message
            .contains("executable \"git-missing-xyz\" not found in PATH"),
        "{}",
        reaper_err.message
    );

    backend.shutdown().await.unwrap();
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
mod browser_supervision;
