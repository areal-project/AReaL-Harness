"""执行共享验收计划；独立失败一次收齐，依赖与能力不足明确阻塞。"""

import argparse
from datetime import datetime, timezone
import hashlib
import importlib.util
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
import uuid

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("ci_scope", ROOT / "scripts/ci-scope.py")
scope = importlib.util.module_from_spec(spec)
spec.loader.exec_module(scope)
spec = importlib.util.spec_from_file_location(
    "verification_evidence", ROOT / "scripts/verification-evidence.py"
)
verification_evidence = importlib.util.module_from_spec(spec)
spec.loader.exec_module(verification_evidence)


PORTABLE_INPUT_ROOTS = (
    "clients/gui/renderer/dist",
    "clients/gui/dist/design-system",
    "clients/gui/packages/ui-web/dist",
    "clients/gui/packages/harness-ui/dist",
    "clients/gui/packages/ui-contracts/dist",
    "packages/ui-tokens/dist",
    "clients/gui/packages/client/dist",
    "clients/gui/packages/workbench/dist",
    "packages/browser-automation/dist",
    "clients/gui/packages/browser-data/dist",
    "clients/gui/app/src/core/snapshots/build",
    "clients/gui/app/src/ipc/generated",
    "clients/gui/app/src/core/generated",
    "target/ci/checks/gui-linux-build/report.json",
)
_HEX64_RE = re.compile(r"^[0-9a-f]{64}$")


def write_report(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(".tmp")
    temporary.write_text(json.dumps(value, indent=2, ensure_ascii=False) + "\n")
    temporary.replace(path)


def digest(path):
    value = hashlib.sha256()
    with path.open("rb") as source:
        for block in iter(lambda: source.read(1024 * 1024), b""):
            value.update(block)
    return value.hexdigest()


def progress(plan, report):
    has_deferred = any(item.get("executionTier") == "merge-queue" for item in plan["items"]) or any(
        result.get("status") == "deferred-to-merge-queue" for result in report["results"]
    )
    has_verified_mq = any(
        item.get("executionTier") == "verified-by-merge-queue" for item in plan["items"]
    ) or any(result.get("status") == "verified-by-merge-queue" for result in report["results"])
    state_names = (
        "passed",
        "failed",
        "blocked",
        "pending",
        "running",
        "invalidated",
        "cancelled",
        *(("deferred-to-merge-queue",) if has_deferred else ()),
        *(("verified-by-merge-queue",) if has_verified_mq else ()),
    )
    states = {name: [] for name in state_names}
    results = {result["id"]: result for result in report["results"]}
    required = {item["id"] for item in plan["items"]}
    if len(results) != len(report["results"]) or set(results) - required:
        raise ValueError("Progress report has duplicate or unknown checks")
    for item in plan["items"]:
        name = item["id"]
        status = (
            results[name]["status"]
            if name in results
            else "running"
            if report.get("activeItem") == name
            else "deferred-to-merge-queue"
            if item.get("executionTier") == "merge-queue"
            else "verified-by-merge-queue"
            if item.get("executionTier") == "verified-by-merge-queue"
            else "pending"
        )
        if status == "passed" and report["status"] == "invalidated":
            status = "invalidated"
        if status not in states:
            raise ValueError(f"Unknown check status: {status}")
        states[status].append(name)
    return {
        "status": next(
            (
                name
                for name in (
                    "failed",
                    "invalidated",
                    "blocked",
                    "cancelled",
                    "running",
                    "pending",
                    *(("deferred-to-merge-queue",) if has_deferred else ()),
                    *(("verified-by-merge-queue",) if has_verified_mq else ()),
                )
                if states[name] or report["status"] == name
            ),
            "passed" if required else "not-applicable",
        ),
        "total": len(required),
        "counts": {name: len(items) for name, items in states.items()},
        **states,
        "pendingFull": report["pendingRequired"],
        "remoteRequired": report["remoteRequired"],
    }


def publish_progress(plan, report, output):
    report["progress"] = progress(plan, report)
    report["evidence"] = verification_evidence.build(plan, report)
    write_report(output / "report.json", report)
    summary = {
        key: value
        for key, value in report["progress"].items()
        if key not in {"passed", "pending", "pendingFull", "remoteRequired"}
    }
    print(
        json.dumps({"report": str(output / "report.json"), "progress": summary}),
        flush=True,
    )


def validate_evidence(report, plan):
    return verification_evidence.validate(report, plan)


def matching_core(root=ROOT):
    built = root / "target/debug/areal"
    core = Path(os.environ.get("AREAL_CORE_BIN") or built)
    if not core.is_file() or not os.access(core, os.X_OK):
        raise ValueError("AREAL_CORE_BIN must name the matching executable")
    if core != built and digest(core) != digest(built):
        raise ValueError("AREAL_CORE_BIN SHA-256 differs from the fresh build")
    return core


def clean_checkout(root, expected_revision):
    head = scope.git(root, "rev-parse", "HEAD").decode().strip()
    if head != expected_revision:
        return False
    status = scope.git(root, "status", "--porcelain", "--untracked-files=normal")
    return status == b""


def load_authenticated_plan(plan_file, expected_plan_hash, root):
    plan = json.loads(plan_file.read_text())
    if not isinstance(plan, dict) or "planHash" not in plan or "source" not in plan:
        raise ValueError("authenticated plan is malformed")
    recomputed = scope.canonical_plan_hash(plan)
    if plan.get("planHash") != recomputed or recomputed != expected_plan_hash:
        raise ValueError("authenticated plan hash mismatch")
    expected_revision = plan["source"].get("sourceRevision")
    actual_revision = scope.git(root, "rev-parse", "HEAD").decode().strip()
    if not expected_revision or actual_revision != expected_revision:
        raise ValueError("authenticated plan sourceRevision does not match checkout HEAD")
    if not clean_checkout(root, expected_revision):
        raise ValueError("dirty worktree or index cannot consume an authenticated plan")
    return plan


def make_clean_checkout_probe(root, plan):
    expected_revision = plan["source"]["sourceRevision"]
    expected_input_hash = plan["source"]["inputHash"]
    return lambda: expected_input_hash if clean_checkout(root, expected_revision) else "__dirty__"


def _validate_archive_member_name(name):
    if not name or "\\" in name or name.startswith("/"):
        raise ValueError(f"unsafe portable archive member path: {name!r}")
    pure = PurePosixPath(name)
    if pure.is_absolute() or ".." in pure.parts or "." in pure.parts:
        raise ValueError(f"unsafe portable archive member traversal: {name!r}")
    normalized = pure.as_posix()
    if normalized != name.rstrip("/"):
        raise ValueError(f"non-canonical portable archive member path: {name!r}")
    return normalized


def _format_mode(mode_bits):
    return f"{mode_bits:04o}"


def _collect_portable_members(root, roots):
    root = Path(root).resolve()
    members = {}
    for entry in roots:
        _validate_archive_member_name(entry)
        target = root / entry
        if target.is_symlink():
            raise ValueError(f"refusing symlink portable input: {entry}")
        if target.is_file():
            resolved = target.resolve()
            if not resolved.is_relative_to(root):
                raise ValueError(f"portable input escapes repository root: {entry}")
            is_exec = os.access(target, os.X_OK)
            members[entry] = {
                "sha256": digest(target),
                "mode": "0755" if is_exec else "0644",
            }
        elif target.is_dir():
            found = 0
            for path in sorted(target.rglob("*")):
                if path.is_symlink():
                    raise ValueError(
                        f"refusing symlink inside portable input: {path.relative_to(root).as_posix()}"
                    )
                if not path.is_file():
                    continue
                resolved = path.resolve()
                if not resolved.is_relative_to(root):
                    raise ValueError(f"portable input escapes repository root: {path}")
                rel = path.relative_to(root).as_posix()
                _validate_archive_member_name(rel)
                is_exec = os.access(path, os.X_OK)
                members[rel] = {
                    "sha256": digest(path),
                    "mode": "0755" if is_exec else "0644",
                }
                found += 1
            if found == 0:
                raise ValueError(f"portable build output directory is empty or missing: {entry}")
        else:
            raise ValueError(f"missing portable build input: {entry}")
    return dict(sorted(members.items()))


def finalize_portable_inputs(
    root,
    *,
    archive_out,
    manifest_out,
    plan_hash,
    source_revision,
    ci_run_id=None,
    roots=PORTABLE_INPUT_ROOTS,
):
    """在所有 portable 写入项与包体检查通过后封包归档，并从实际成员生成权威清单。"""
    root = Path(root).resolve()
    archive_out = Path(archive_out).resolve()
    manifest_out = Path(manifest_out).resolve()

    if "target/ci/checks/gui-linux-build/report.json" in roots:
        report_file = root / "target/ci/checks/gui-linux-build/report.json"
        if report_file.is_symlink() or not report_file.is_file():
            raise ValueError("missing gui-linux-build verification report before finalization")
        build_report = json.loads(report_file.read_text(encoding="utf-8"))
        identity = build_report.get("identity", {})
        if (
            identity.get("planHash") != plan_hash
            or identity.get("sourceRevision") != source_revision
        ):
            raise ValueError("gui-linux-build report identity differs from finalization inputs")
        passed_results = {
            row["id"]: row
            for row in build_report.get("results", [])
            if row.get("status") == "passed"
        }
        required_writers = (
            "portable:desktop",
            "portable:ui",
            "portable:renderer",
            "portable:bundle",
            "portable:design-build",
        )
        missing_writers = [name for name in required_writers if name not in passed_results]
        if missing_writers:
            raise ValueError(
                f"cannot finalize portable inputs before all writers succeed: {missing_writers}"
            )
        for name in required_writers:
            for rel, recorded_sha in passed_results[name].get("artifacts", {}).items():
                artifact_path = root / rel
                if (
                    artifact_path.is_symlink()
                    or not artifact_path.is_file()
                    or digest(artifact_path) != recorded_sha
                ):
                    raise ValueError(
                        f"portable writer output changed before finalization: {name} -> {rel}"
                    )

    members = _collect_portable_members(root, roots)
    archive_out.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(
        prefix=".portable-inputs.", suffix=".tar.gz", dir=archive_out.parent
    )
    os.close(fd)
    tmp_path = Path(tmp_name)
    try:
        with tarfile.open(tmp_path, "w:gz", compresslevel=6) as archive:
            for rel, meta in members.items():
                src = root / rel
                data = src.read_bytes()
                if hashlib.sha256(data).hexdigest() != meta["sha256"]:
                    raise ValueError(f"portable member changed during archive packing: {rel}")
                info = tarfile.TarInfo(name=rel)
                info.size = len(data)
                info.mode = int(meta["mode"], 8)
                info.mtime = 0
                info.uid = 0
                info.gid = 0
                info.uname = ""
                info.gname = ""
                with src.open("rb") as handle:
                    archive.addfile(info, handle)
        os.replace(tmp_path, archive_out)
    except Exception:
        tmp_path.unlink(missing_ok=True)
        raise

    archive_sha = digest(archive_out)
    manifest = {
        "schemaVersion": 1,
        "kind": "portable-inputs-manifest",
        "planHash": plan_hash,
        "sourceRevision": source_revision,
        "ciRunId": ci_run_id,
        "archiveName": archive_out.name,
        "archiveSha256": archive_sha,
        "members": members,
    }
    write_report(manifest_out, manifest)
    manifest_sha = digest(manifest_out)
    return {
        "passed": True,
        "manifestSha256": manifest_sha,
        "archiveSha256": archive_sha,
        "memberCount": len(members),
        "manifest": manifest,
    }


def verify_portable_inputs(
    root,
    *,
    archive_path,
    manifest_path,
    expected_manifest_sha256,
    expected_plan_hash,
    expected_source_revision,
    expected_ci_run_id=None,
    extract=True,
):
    """消费者在解包前校验 portable-inputs-manifest.json 与归档摘要，解包后逐成员核验摘要与权限。"""
    root = Path(root).resolve()
    archive_path = Path(archive_path).resolve()
    manifest_path = Path(manifest_path).resolve()

    if manifest_path.is_symlink() or not manifest_path.is_file():
        raise ValueError(f"missing portable inputs manifest: {manifest_path}")
    actual_manifest_sha = digest(manifest_path)
    if actual_manifest_sha != expected_manifest_sha256:
        raise ValueError(
            f"portable manifest SHA-256 mismatch: expected {expected_manifest_sha256}, got {actual_manifest_sha}"
        )

    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    if not isinstance(manifest, dict):
        raise ValueError("portable inputs manifest must be a JSON object")
    if manifest.get("schemaVersion") != 1 or manifest.get("kind") != "portable-inputs-manifest":
        raise ValueError("unsupported portable inputs manifest schema or kind")
    if manifest.get("planHash") != expected_plan_hash:
        raise ValueError(
            f"portable manifest planHash mismatch: expected {expected_plan_hash}, got {manifest.get('planHash')!r}"
        )
    if manifest.get("sourceRevision") != expected_source_revision:
        raise ValueError(
            f"portable manifest sourceRevision mismatch: expected {expected_source_revision}, got {manifest.get('sourceRevision')!r}"
        )
    if expected_ci_run_id is not None and manifest.get("ciRunId") != expected_ci_run_id:
        raise ValueError(
            f"portable manifest ciRunId mismatch: expected {expected_ci_run_id}, got {manifest.get('ciRunId')!r}"
        )

    members = manifest.get("members")
    if not isinstance(members, dict) or not members:
        raise ValueError("portable inputs manifest missing members map")
    for rel, meta in members.items():
        _validate_archive_member_name(rel)
        if not isinstance(meta, dict):
            raise ValueError(f"invalid portable member metadata for {rel}")
        sha = meta.get("sha256")
        mode = meta.get("mode")
        if not isinstance(sha, str) or not _HEX64_RE.fullmatch(sha):
            raise ValueError(f"invalid portable member sha256 for {rel}")
        if mode not in ("0644", "0755"):
            raise ValueError(f"invalid portable member mode for {rel}: {mode!r}")

    required_sentinels = (
        "clients/gui/renderer/dist/index.html",
        "clients/gui/dist/design-system/design-system.html",
    )
    for sentinel in required_sentinels:
        if sentinel not in members:
            raise ValueError(f"portable manifest missing required output: {sentinel}")
    for required_prefix in (
        "clients/gui/app/src/core/snapshots/build/",
        "clients/gui/app/src/ipc/generated/",
        "clients/gui/app/src/core/generated/",
    ):
        if not any(rel.startswith(required_prefix) for rel in members):
            raise ValueError(f"portable manifest missing generated outputs under {required_prefix}")

    if archive_path.is_symlink() or not archive_path.is_file():
        raise ValueError(f"missing portable inputs archive: {archive_path}")
    if manifest.get("archiveName") != archive_path.name:
        raise ValueError(
            f"portable archive filename mismatch: expected {manifest.get('archiveName')!r}, got {archive_path.name!r}"
        )
    actual_archive_sha = digest(archive_path)
    if actual_archive_sha != manifest.get("archiveSha256"):
        raise ValueError(
            f"portable archive SHA-256 mismatch: expected {manifest.get('archiveSha256')}, got {actual_archive_sha}"
        )

    expected_set = set(members)
    if extract:
        stage_parent = root / "target/ci"
        stage_parent.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(
            prefix=".portable-inputs-stage-", dir=stage_parent
        ) as stage_str:
            stage_dir = Path(stage_str)
            stage_resolved = stage_dir.resolve()
            seen_files = set()
            with tarfile.open(archive_path, "r:gz") as archive:
                tar_members = archive.getmembers()
                for member in tar_members:
                    if member.issym() or member.islnk() or member.isdev() or member.isfifo():
                        raise ValueError(f"unsafe portable tar member type: {member.name!r}")
                    if not (member.isfile() or member.isdir()):
                        raise ValueError(f"unsupported portable tar member type: {member.name!r}")
                    rel = _validate_archive_member_name(member.name)
                    if member.isdir():
                        continue
                    if rel not in expected_set:
                        raise ValueError(f"unexpected file in portable archive: {rel!r}")
                    if rel in seen_files:
                        raise ValueError(f"duplicate file in portable archive: {rel!r}")
                    seen_files.add(rel)
                missing = sorted(expected_set - seen_files)
                if missing:
                    raise ValueError(f"portable archive missing manifest members: {missing[:5]}")
                for member in tar_members:
                    if not member.isfile():
                        continue
                    rel = _validate_archive_member_name(member.name)
                    dest = (stage_dir / rel).resolve()
                    if not dest.is_relative_to(stage_resolved):
                        raise ValueError(f"portable tar extraction escaped staging dir: {rel!r}")
                    dest.parent.mkdir(parents=True, exist_ok=True)
                    extracted = archive.extractfile(member)
                    if extracted is None:
                        raise ValueError(f"unable to read portable tar member: {rel!r}")
                    with extracted, dest.open("wb") as out_stream:
                        shutil.copyfileobj(extracted, out_stream)
                    dest.chmod(member.mode & 0o777)

            for rel, meta in sorted(members.items()):
                staged_file = stage_dir / rel
                if digest(staged_file) != meta["sha256"]:
                    raise ValueError(f"staged portable member SHA-256 mismatch: {rel}")
                actual_mode = _format_mode(stat.S_IMODE(staged_file.stat().st_mode))
                if actual_mode != meta["mode"]:
                    raise ValueError(
                        f"staged portable member mode mismatch for {rel}: expected {meta['mode']}, got {actual_mode}"
                    )

            for rel, meta in sorted(members.items()):
                dest = (root / rel).resolve()
                if not dest.is_relative_to(root):
                    raise ValueError(f"portable member escapes repository root: {rel}")
                dest.parent.mkdir(parents=True, exist_ok=True)
                os.replace(stage_dir / rel, dest)
                dest.chmod(int(meta["mode"], 8))

    for rel, meta in sorted(members.items()):
        dest = root / rel
        if dest.is_symlink() or not dest.is_file():
            raise ValueError(f"missing extracted portable member: {rel}")
        if digest(dest) != meta["sha256"]:
            raise ValueError(f"extracted portable member SHA-256 mismatch: {rel}")
        actual_mode = _format_mode(stat.S_IMODE(dest.stat().st_mode))
        if actual_mode != meta["mode"]:
            raise ValueError(
                f"extracted portable member mode mismatch for {rel}: expected {meta['mode']}, got {actual_mode}"
            )
        if meta["mode"] == "0755" and not os.access(dest, os.X_OK):
            raise ValueError(f"extracted portable executable lacks execute bit: {rel}")

    return {
        "passed": True,
        "manifestSha256": actual_manifest_sha,
        "archiveSha256": actual_archive_sha,
        "memberCount": len(members),
    }


def _manifest_out_from_command(command, root):
    for idx, token in enumerate(command):
        if token == "--manifest-out" and idx + 1 < len(command):
            path = Path(command[idx + 1])
            return path if path.is_absolute() else (Path(root) / path)
        if token.startswith("--manifest-out="):
            path = Path(token.split("=", 1)[1])
            return path if path.is_absolute() else (Path(root) / path)
    return None


def _snapshot_directory_files(directory):
    if not directory.is_dir():
        return {}
    snapshot = {}
    for path in sorted(directory.rglob("*")):
        if path.is_symlink() or not path.is_file():
            continue
        stat_result = path.stat()
        snapshot[path.relative_to(directory).as_posix()] = (
            stat_result.st_mtime_ns,
            stat_result.st_size,
        )
    return snapshot


def _preserve_web_core_evidence(root, item_tmp, evidence_dir, before_scratch):
    evidence_dir.mkdir(parents=True, exist_ok=True)
    preserved = []
    scratch_root = root / ".scratch/gui-evidence"
    if scratch_root.is_dir():
        after_scratch = _snapshot_directory_files(scratch_root)
        for rel, meta in sorted(after_scratch.items()):
            if before_scratch.get(rel) != meta:
                src = scratch_root / rel
                dst = evidence_dir / "gui-evidence" / rel
                dst.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(src, dst)
                preserved.append(str(dst.relative_to(evidence_dir)))
    lingering_sockets = []
    if item_tmp.is_dir():
        for path in sorted(item_tmp.rglob("*")):
            try:
                mode = path.lstat().st_mode
            except OSError:
                continue
            if stat.S_ISSOCK(mode):
                lingering_sockets.append(path.relative_to(item_tmp).as_posix())
    return {
        "tmpDir": str(item_tmp),
        "evidenceDir": str(evidence_dir),
        "preservedEvidence": preserved,
        "lingeringSockets": lingering_sockets,
    }


def environment(item, root):
    env = dict(os.environ)
    env.pop("AREAL_SKIP_DUP_TOKEN_SYNC", None)
    env["AREAL_TEST_BIN_DIR"] = str(root / "target/debug")
    comparison_base = (
        item["comparisonBase"] if "comparisonBase" in item else item.get("baseRevision", "")
    )
    env["AREAL_DESIGN_BASE"] = comparison_base or ""
    env["AREAL_VERIFICATION_SOURCE_REVISION"] = item.get("sourceRevision", "")
    env["AREAL_VERIFICATION_INPUT_HASH"] = item.get("inputHash", "")
    if item.get("planHash"):
        env["AREAL_VERIFICATION_PLAN_HASH"] = item["planHash"]
    if item.get("ciRunId"):
        env["AREAL_VERIFICATION_CI_RUN_ID"] = str(item["ciRunId"])
    if item["group"] == "verify":
        env.setdefault("CARGO_TEST_ARGS", "--exclude areal-runtime-exec-native")
    if item["group"] in (
        "core-contracts",
        "linux-core-contracts",
        "gui-native-checks",
        "smoke",
        "gui-web-core",
        "relay",
        "relay-domains",
    ):
        env["AREAL_CORE_BIN"] = str(matching_core(root))
    if item["id"] == "gui-portable" or item["group"] in (
        "gui-portable-build",
        "gui-browser",
        "gui-unit",
    ):
        env.pop("AREAL_CORE_BIN", None)
    for key, value in item.get("env", {}).items():
        env[key] = value
    return env


def capabilities(root, env):
    found = {
        name
        for name in ("git", "openssl", "cargo-audit")
        if shutil.which(name, path=env.get("PATH"))
    }

    def succeeds(command):
        try:
            return (
                subprocess.run(
                    command, cwd=root, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL
                ).returncode
                == 0
            )
        except OSError:
            return False

    if succeeds(["/usr/bin/curl", "-q", "--version"]):
        found.add("curl")
    for browser in ("chromium", "webkit"):
        if succeeds(
            [
                "node",
                "-e",
                "const fs=require('node:fs'); const pw=require('./clients/gui/app/node_modules/playwright-core'); fs.accessSync(pw[process.argv[1]].executablePath(), fs.constants.X_OK)",
                browser,
            ]
        ):
            found.add("playwright-" + browser)

    if succeeds(
        [
            "python3",
            "-c",
            "import sys, inspect, tarfile, tomllib; assert sys.version_info >= (3, 11); assert 'filter' in inspect.signature(tarfile.TarFile.extractall).parameters",
        ]
    ):
        found.add("python3")
    try:
        node = (
            subprocess.check_output(["node", "--version"], cwd=root, env=env, text=True)
            .strip()
            .removeprefix("v")
        )
        found.add("node-" + node)
    except (OSError, subprocess.CalledProcessError):
        pass
    if sys.platform == "darwin" and succeeds(
        ["/usr/bin/sandbox-exec", "-p", "(version 1)(allow default)", "/usr/bin/true"]
    ):
        found.add("native-runtime")
    if sys.platform == "linux" and succeeds(
        [
            "/usr/bin/bwrap",
            "--unshare-all",
            "--die-with-parent",
            "--ro-bind",
            "/",
            "/",
            "--",
            "/usr/bin/true",
        ]
    ):
        found.add("native-runtime")
    for image, requirement in (
        ("areal-ci:runtime-tests", "container-runtime"),
        ("areal-ci:runtime", "container-profile"),
    ):
        try:
            info = json.loads(
                subprocess.check_output(
                    ["docker", "image", "inspect", image],
                    cwd=root,
                    env=env,
                    stderr=subprocess.DEVNULL,
                )
            )[0]
            labels = info.get("Config", {}).get("Labels") or {}
            if labels.get("org.opencontainers.image.revision") == env.get(
                "AREAL_VERIFICATION_SOURCE_REVISION"
            ) and labels.get("io.areal.verification-input") == env.get(
                "AREAL_VERIFICATION_INPUT_HASH"
            ):
                found.add(requirement)
        except (OSError, subprocess.CalledProcessError, ValueError, IndexError, KeyError):
            pass
    if sys.platform == "darwin" and all(
        shutil.which(name, path=env.get("PATH")) for name in ("codesign", "hdiutil")
    ):
        found.add("macos-tools")
    if sys.platform == "darwin" and succeeds(["xcrun", "--find", "swiftc"]):
        found.add("xcode")
    if (root / "clients/gui/renderer/dist/index.html").is_file():
        found.add("gui-build")
    chrome = Path("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")
    if chrome.is_file() or shutil.which("google-chrome", path=env.get("PATH")):
        found.add("browser")
    electron = root / "clients/gui/app/node_modules/electron"
    if electron.is_dir():
        found.add("electron")
    return found


def artifacts(item, root):
    files = []
    # Cargo 测试会重写可变构建目录；只有发布给其他 job 的 Core/GUI 产物在此冻结，
    # 且每项仅签署自身已完成写入的文件，绝不提前签署后续写入项。
    if item["id"] in ("gui-core-build", "gui-linux-core-build"):
        files = [
            root / "target/debug" / name
            for name in ("areal", "areal-runtime", "areal-runtime-fs", "areal-runtime-reaper")
        ]
        verification_receipt = root / "target/debug/verification-build.json"
        if verification_receipt.is_file():
            files.append(verification_receipt)
        if item["id"] == "gui-core-build" and (root / "target/debug/shells").is_dir():
            for rel in (
                "shells/bash",
                "shells/sh",
                "shells/build.json",
                "shells/COPYING",
                "shells/corresponding-source.tar.gz",
            ):
                shell_file = root / "target/debug" / rel
                if not shell_file.is_file():
                    raise ValueError("macOS core build output is missing: " + rel)
                files.append(shell_file)
    if item["id"].endswith(":desktop"):
        # 将同一构建的桌面模块与 IPC/Core 生成产物连同摘要交付给消费者，禁止重新编译混入新输出。
        for relative in (
            "packages/browser-automation/dist",
            "clients/gui/packages/browser-data/dist",
            "clients/gui/app/src/core/snapshots/build",
            "clients/gui/app/src/ipc/generated",
            "clients/gui/app/src/core/generated",
        ):
            directory = root / relative
            built = [path for path in sorted(directory.rglob("*")) if path.is_file()]
            if not built:
                raise ValueError("desktop build output is missing: " + relative)
            files.extend(built)
    if item["id"].endswith(":ui"):
        for package in ("ui-web", "harness-ui", "ui-contracts", "ui-tokens"):
            directory = (
                root
                / ("packages" if package == "ui-tokens" else "clients/gui/packages")
                / package
                / "dist"
            )
            built = [path for path in sorted(directory.rglob("*")) if path.is_file()]
            if not built:
                raise ValueError(f"ui build output is missing: packages/{package}/dist")
            files.extend(built)
    if item["id"].endswith(":renderer"):
        directory = root / "clients/gui/renderer/dist"
        files = [
            *sorted(directory.glob("*.html")),
            directory / "bundle-analysis.json",
            *sorted((directory / "assets").glob("*.js")),
            *sorted((directory / "assets").glob("*.css")),
        ]
        renderer_receipt = directory / "verification-build.json"
        if renderer_receipt.is_file():
            files.append(renderer_receipt)
    if item["id"].endswith(":design-build") or item["id"] == "gui-design-build":
        directory = root / "clients/gui/dist/design-system"
        files = [
            *sorted(directory.glob("*.html")),
            *sorted((directory / "assets").glob("*.js")),
            *sorted((directory / "assets").glob("*.css")),
        ]
    return {str(path.relative_to(root)): digest(path) for path in files}


def run_plan(
    plan,
    root,
    selected,
    output,
    runner=subprocess.run,
    capability_probe=capabilities,
    input_probe=None,
    dependencies=(),
    platform=None,
    metadata=None,
    shadow=None,
    core_cache_verify_only=False,
):
    if (output / "report.json").exists():
        raise ValueError("refusing to overwrite an existing verification attempt")
    platform = platform or sys.platform
    input_probe = input_probe or (
        lambda: scope.input_key(
            root, plan["source"]["baseRevision"], plan["source"].get("prComparison")
        )
    )
    identity = verification_evidence.current_identity(plan)
    previous = {}
    for report in dependencies:
        if report.get("status") in {"running", "invalidated", "cancelled"}:
            raise ValueError("dependency report is unfinished or invalidated")
        # GitHub Actions rerun-failed-jobs 只重跑失败 job，上游已通过构建留在同 run 的更早 attempt。
        if not verification_evidence.identity_matches(
            report.get("identity"), identity, allow_earlier_attempt=True
        ):
            raise ValueError("dependency report has a different source, plan, run or attempt")
        for result in report["results"]:
            if result["id"] in previous:
                raise ValueError("duplicate dependency result " + result["id"])
            previous[result["id"]] = result
    results = []
    report = {
        "schemaVersion": 1,
        "kind": "verification-report",
        "identity": identity,
        "platform": platform,
        "status": "running",
        "results": results,
        "selectedRequired": [item["id"] for item in selected],
        "remoteRequired": [item["id"] for item in selected if platform not in item["platforms"]],
        "pendingRequired": sorted(
            {item["id"] for item in plan["items"]} - {item["id"] for item in selected}
        ),
        "startedAt": datetime.now(timezone.utc).isoformat(),
    }
    if shadow is not None:
        report["shadowSummary"] = shadow.summary
    started = time.monotonic()
    if metadata is not None:
        write_report(
            output / "metadata.json",
            {"source": plan["source"], "planHash": plan["planHash"], "fingerprint": metadata},
        )
    write_report(output / "plan.json", plan)
    publish_progress(plan, report, output)
    comparison_base = (
        plan["comparisonBase"] if "comparisonBase" in plan else plan["source"].get("baseRevision")
    )
    web_core_seq = 0
    for item in selected:
        if platform not in item["platforms"]:
            continue
        prediction = shadow.predict(item) if shadow is not None else None
        began = time.monotonic()
        result = {
            "id": item["id"],
            "status": "blocked",
            "exitCode": None,
            "command": item["command"],
            "startedAt": datetime.now(timezone.utc).isoformat(),
        }
        web_core_isolation = None
        try:
            if input_probe() != identity["inputHash"]:
                result.update(status="invalidated", reason="source/index/worktree inputs changed")
            elif item.get("requiresComparisonBase") and not comparison_base:
                result.update(status="blocked", reason="no-admissible-baseline-ancestor")
            else:
                missing = [
                    name
                    for name in item["dependsOn"]
                    if previous.get(name, {}).get("status") != "passed"
                ]
                stale = [
                    name
                    for name in item["dependsOn"]
                    if any(
                        not (root / path).is_file() or digest(root / path) != value
                        for path, value in previous.get(name, {}).get("artifacts", {}).items()
                    )
                ]
                if missing or stale:
                    result.update(blockedBy=missing, staleArtifacts=stale)
                else:
                    env = environment(
                        {
                            **item,
                            **plan["source"],
                            "comparisonBase": comparison_base,
                            "planHash": plan["planHash"],
                            "ciRunId": identity["ciRunId"],
                        },
                        root,
                    )
                    absent = (
                        sorted(set(item["requires"]) - capability_probe(root, env))
                        if item["requires"]
                        else []
                    )
                    if absent:
                        result.update(
                            missingRequirements=absent,
                            requirementHints={
                                name: scope.REQUIREMENT_HINTS.get(name, name) for name in absent
                            },
                        )
                    elif (
                        shadow is not None
                        and hasattr(shadow, "can_reuse")
                        and shadow.can_reuse(item, prediction)
                    ):
                        print(
                            json.dumps(
                                {
                                    "check": item["id"],
                                    "reusedReceipt": True,
                                    "receipt": str(prediction[0]),
                                    "inputDigest": prediction[1],
                                }
                            ),
                            flush=True,
                        )
                        result.update(
                            status="passed",
                            exitCode=0,
                            reusedReceipt=True,
                            receiptPath=str(prediction[0]),
                        )
                    else:
                        command = [
                            argument.replace("{root}", str(root)) for argument in item["command"]
                        ]
                        if (
                            core_cache_verify_only
                            and len(command) >= 3
                            and Path(command[1]).name == "core-cache.py"
                            and command[2] == "restore-or-build"
                            and "--verify-only" not in command
                        ):
                            command = [*command, "--verify-only"]
                        prebuilt_native_dir = env.get("AREAL_PREBUILT_NATIVE_TESTS_DIR", "").strip()
                        if prebuilt_native_dir and item["id"] in (
                            "native-replay",
                            "legacy-native-access",
                        ):
                            prebuilt_root = Path(prebuilt_native_dir).resolve()
                            binary_name = (
                                "provider_replay"
                                if item["id"] == "native-replay"
                                else "side_workspace_read"
                            )
                            binary_path = prebuilt_root / binary_name
                            if not binary_path.is_file() or not os.access(binary_path, os.X_OK):
                                raise ValueError(
                                    f"prebuilt native test binary missing or not executable: {binary_path}"
                                )
                            command = (
                                [str(binary_path)]
                                if item["id"] == "native-replay"
                                else [str(binary_path), "--ignored"]
                            )
                        if item["group"] == "gui-web-core":
                            # 多项合并分片内按项分配短 TMPDIR 与独立 Host/Service 目录，
                            # 既防 Unix socket 路径超长，又确保前项失败时仍保留独立证据并隔离后项。
                            web_core_seq += 1
                            base_tmp = (
                                Path(env["TMPDIR"]) if env.get("TMPDIR") else (output / "tmp")
                            )
                            item_tmp = base_tmp / f"w{web_core_seq}"
                            homes = item_tmp / "h"
                            for sub in ("c", "s", "r", "g"):
                                (homes / sub).mkdir(parents=True, exist_ok=True)
                            env["TMPDIR"] = str(item_tmp)
                            env["AREAL_CORE_HOME"] = str(homes / "c")
                            env["AREAL_HARNESS_SERVICE_HOME"] = str(homes / "s")
                            env["AREAL_HARNESS_HOME"] = str(homes / "r")
                            env["AREAL_GUI_USER_DATA"] = str(homes / "g")
                            evidence_dir = output / "evidence" / item["id"].replace(":", "_")
                            before_scratch = _snapshot_directory_files(
                                root / ".scratch/gui-evidence"
                            )
                            web_core_isolation = (item_tmp, evidence_dir, before_scratch)
                            result["isolatedTmpDir"] = str(item_tmp)
                            result["evidenceDir"] = str(evidence_dir)
                        if item["id"] == "container-unified":
                            (root / "target/ci/unified").mkdir(parents=True, exist_ok=True)
                        child = output / "children" / (item["id"].replace(":", "_") + ".json")
                        if "expectedTests" in item:
                            child.parent.mkdir(parents=True, exist_ok=True)
                            env["AREAL_PORTABLE_TEST_REPORT"] = str(child)
                            command += [
                                "--plan=" + str(output / "plan.json"),
                                "--item=" + item["id"],
                            ]
                        if "journeyEvidence" in item:
                            journey_report = (
                                output / "children" / item["id"].replace(":", "_") / "report.json"
                            )
                            journey_report.parent.mkdir(parents=True, exist_ok=True)
                            if journey_report.exists():
                                raise ValueError(
                                    "refusing to reuse an existing business journey report"
                                )
                            env["AREAL_JOURNEY_REPORT"] = str(journey_report.resolve())
                            env["AREAL_VERIFICATION_IDENTITY"] = json.dumps(
                                identity, sort_keys=True
                            )
                        # 复用产物身份检查，在启动任何源码 GUI 场景前拒绝混用构建。
                        if item["group"] in ("smoke", "gui-web-core"):
                            startup = output / (item["id"].replace(":", "_") + "-startup.json")
                            preflight = runner(
                                [
                                    sys.executable,
                                    str(root / "scripts/verification.py"),
                                    "--root",
                                    str(root),
                                    "doctor",
                                    "--core",
                                    env["AREAL_CORE_BIN"],
                                    "--report",
                                    str(startup),
                                ],
                                cwd=root,
                                env=env,
                            )
                            result["startupReport"] = str(startup)
                            if preflight.returncode:
                                raise ValueError(
                                    "GUI build identity/startup check failed; inspect "
                                    + str(startup)
                                )
                        print(json.dumps({"check": item["id"], "command": command}), flush=True)
                        report["activeItem"] = item["id"]
                        publish_progress(plan, report, output)
                        completed = runner(command, cwd=root, env=env)
                        result.update(
                            status="passed" if completed.returncode == 0 else "failed",
                            exitCode=completed.returncode,
                        )
                        if "journeyEvidence" in item:
                            result["journeyReport"] = str(journey_report.resolve())
                            detail = verification_evidence.read_journey_report(
                                journey_report, item["journeyEvidence"], identity
                            )
                            result["journeyEvidence"] = detail
                            if detail["status"] != "passed":
                                result.update(
                                    status=detail["status"],
                                    reason="business journey: " + str(detail["firstFailure"]),
                                )
                        if "expectedTests" in item:
                            detail = json.loads(child.read_text())
                            if (
                                detail.get("planHash") != plan["planHash"]
                                or detail.get("itemId") != item["id"]
                                or detail.get("sourceRevision") != identity["sourceRevision"]
                                or detail.get("ciRunId") != identity["ciRunId"]
                                or detail.get("ciAttempt") != identity["ciAttempt"]
                            ):
                                raise ValueError(
                                    "runner report identity differs from its current plan/run"
                                )
                            tests = detail["results"]
                            expected = item["expectedTests"][platform]
                            if len(tests) != len(expected) or {
                                test["script"] for test in tests
                            } != set(expected):
                                result.update(
                                    status="failed",
                                    reason="runner results do not cover the required test set",
                                )
                            else:
                                failed_scripts = [
                                    test["script"]
                                    for test in tests
                                    if not test.get("passed") or test.get("status") != "passed"
                                ]
                                if failed_scripts:
                                    result.update(
                                        status="failed",
                                        reason="runner child tests failed",
                                        failedScripts=failed_scripts,
                                    )
                                elif (
                                    detail.get("status") != "passed"
                                    or detail.get("passed") is not True
                                ):
                                    result.update(status="failed", reason="runner reported failure")
                            result["tests"] = tests
                        if result["status"] == "passed":
                            if item["id"] in (
                                "gui-core-build",
                                "gui-linux-core-build",
                                "verify-core-build",
                            ):
                                core_manifest_path = _manifest_out_from_command(command, root)
                                if core_manifest_path is not None and core_manifest_path.is_file():
                                    core_manifest = json.loads(
                                        core_manifest_path.read_text(encoding="utf-8")
                                    )
                                    result["coreSource"] = core_manifest.get("coreSource")
                                    result["cachedFromRevision"] = core_manifest.get(
                                        "cachedFromRevision"
                                    )
                                    result["targetCacheKey"] = core_manifest.get("targetCacheKey")
                            result["artifacts"] = artifacts(item, root)
            if input_probe() != identity["inputHash"]:
                result.update(status="invalidated", reason="source/index/worktree inputs changed")
        except (OSError, ValueError, KeyError, subprocess.CalledProcessError) as error:
            result.update(status="failed", reason=str(error))
        finally:
            if web_core_isolation is not None:
                item_tmp, evidence_dir, before_scratch = web_core_isolation
                result["cleanup"] = _preserve_web_core_evidence(
                    root, item_tmp, evidence_dir, before_scratch
                )
        result["elapsedMs"] = round((time.monotonic() - began) * 1000)
        result["completedAt"] = datetime.now(timezone.utc).isoformat()
        if result["status"] != "passed" and "firstFailureAt" not in report:
            report["firstFailureAt"] = result["completedAt"]
        if prediction is not None:
            shadow.record(prediction, result)
        previous[item["id"]] = result
        results.append(result)
        report.pop("activeItem", None)
        print(json.dumps(result), flush=True)
        report["elapsedMs"] = round((time.monotonic() - started) * 1000)
        publish_progress(plan, report, output)
    invalidated = input_probe() != identity["inputHash"]
    has_failed = any(result["status"] == "failed" for result in results)
    blocked_no_ancestor = not has_failed and any(
        result["status"] == "blocked" and result.get("reason") == "no-admissible-baseline-ancestor"
        for result in results
    )
    report.update(
        status="invalidated"
        if invalidated
        else "blocked"
        if plan.get("selectionFallback") or blocked_no_ancestor
        else "not-applicable"
        if not results
        else "passed"
        if all(result["status"] == "passed" for result in results)
        else "failed",
        overallStatus="pending-full"
        if report["pendingRequired"]
        else "pending-remote"
        if report["remoteRequired"]
        else "local-only",
        completedAt=datetime.now(timezone.utc).isoformat(),
        elapsedMs=round((time.monotonic() - started) * 1000),
    )
    report["evidence"] = verification_evidence.build(plan, report)
    validate_evidence(report, plan)
    publish_progress(plan, report, output)
    return report


def with_dependencies(plan, selected):
    names = {item["id"] for item in selected}
    while True:
        expanded = names | {
            dependency
            for item in plan["items"]
            if item["id"] in names
            for dependency in item["dependsOn"]
        }
        if expanded == names:
            break
        names = expanded
    return [item for item in plan["items"] if item["id"] in names]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    started = time.monotonic()
    began_at = datetime.now(timezone.utc).isoformat()
    parser.add_argument("--base")
    parser.add_argument("--plan-file", type=Path)
    parser.add_argument("--expected-plan-hash")
    parser.add_argument("--groups")
    parser.add_argument("--item", action="append")
    parser.add_argument("--phase", choices=("commit", "full"), default="full")
    parser.add_argument("--plan", action="store_true")
    parser.add_argument("--with-dependencies", action="store_true")
    parser.add_argument("--output", type=Path)
    parser.add_argument("--dependencies", type=Path, action="append", default=[])
    parser.add_argument(
        "--report", type=Path, help="Read progress from an existing report and its adjacent plan"
    )
    parser.add_argument(
        "--finalize-portable-inputs",
        action="store_true",
        help="Pack gui-browser-inputs.tar.gz and emit portable-inputs-manifest.json after all writers pass",
    )
    parser.add_argument(
        "--verify-portable-inputs",
        action="store_true",
        help="Verify portable-inputs-manifest.json and archive SHA-256 before extracting and verifying members",
    )
    parser.add_argument("--archive-out", type=Path)
    parser.add_argument("--manifest-out", type=Path)
    parser.add_argument("--archive", type=Path)
    parser.add_argument("--manifest", type=Path)
    parser.add_argument("--expected-manifest-sha256")
    parser.add_argument("--ci-run-id")
    parser.add_argument("--expected-ci-run-id")
    parser.add_argument("--no-extract", action="store_true")
    parser.add_argument("--github-output", type=Path)
    parser.add_argument(
        "--core-cache-verify-only",
        action="store_true",
        help="Pass --verify-only to core-cache.py restore-or-build commands so shared producers fail closed instead of rebuilding",
    )
    args = parser.parse_args()
    if args.report:
        report = json.loads(args.report.read_text())
        plan = json.loads(args.report.with_name("plan.json").read_text())
        if report["identity"]["planHash"] != plan["planHash"] or any(
            report["identity"].get(key) != value for key, value in plan["source"].items()
        ):
            raise ValueError("Progress report does not match its plan")
        print(json.dumps({"report": str(args.report), "progress": progress(plan, report)}))
        return 0
    if bool(args.plan_file) != bool(args.expected_plan_hash):
        parser.error("--plan-file and --expected-plan-hash must be provided together")
    if args.finalize_portable_inputs:
        if not args.plan_file or not args.archive_out or not args.manifest_out:
            parser.error(
                "--finalize-portable-inputs requires --plan-file, --expected-plan-hash, --archive-out, and --manifest-out"
            )
        plan = load_authenticated_plan(args.plan_file, args.expected_plan_hash, ROOT)
        result = finalize_portable_inputs(
            ROOT,
            archive_out=args.archive_out,
            manifest_out=args.manifest_out,
            plan_hash=plan["planHash"],
            source_revision=plan["source"]["sourceRevision"],
            ci_run_id=args.ci_run_id or os.environ.get("GITHUB_RUN_ID"),
        )
        if args.github_output is not None:
            with args.github_output.open("a", encoding="utf-8") as handle:
                handle.write(f"manifest_sha256={result['manifestSha256']}\n")
                handle.write(f"archive_sha256={result['archiveSha256']}\n")
        print(json.dumps({k: v for k, v in result.items() if k != "manifest"}, indent=2))
        return 0
    if args.verify_portable_inputs:
        if (
            not args.plan_file
            or not args.archive
            or not args.manifest
            or not args.expected_manifest_sha256
        ):
            parser.error(
                "--verify-portable-inputs requires --plan-file, --expected-plan-hash, --archive, --manifest, and --expected-manifest-sha256"
            )
        plan = load_authenticated_plan(args.plan_file, args.expected_plan_hash, ROOT)
        result = verify_portable_inputs(
            ROOT,
            archive_path=args.archive,
            manifest_path=args.manifest,
            expected_manifest_sha256=args.expected_manifest_sha256,
            expected_plan_hash=plan["planHash"],
            expected_source_revision=plan["source"]["sourceRevision"],
            expected_ci_run_id=args.expected_ci_run_id,
            extract=not args.no_extract,
        )
        print(json.dumps(result, indent=2))
        return 0
    if args.plan_file:
        plan = load_authenticated_plan(args.plan_file, args.expected_plan_hash, ROOT)
        input_probe = make_clean_checkout_probe(ROOT, plan)
    else:
        if not args.base and not os.environ.get("GITHUB_EVENT_PATH"):
            parser.error("--base is required outside CI")
        plan = scope.repository_plan(ROOT, args.base)

        def input_probe():
            return scope.input_key(
                ROOT, plan["source"]["baseRevision"], plan["source"].get("prComparison")
            )

    requested_items = (
        {part.strip() for raw in args.item for part in raw.split(",") if part.strip()}
        if args.item
        else None
    )
    selected = [
        item
        for item in plan["items"]
        if (not args.groups or item["group"] in args.groups.split(","))
        and (not requested_items or item["id"] in requested_items)
        and (args.phase != "commit" or item["phase"] == "commit")
    ]
    if args.groups and not set(args.groups.split(",")) <= set().union(
        *scope.WORKFLOW_GROUPS.values()
    ):
        raise ValueError("unknown verification group")
    if args.with_dependencies:
        selected = with_dependencies(plan, selected)
    if requested_items and not requested_items <= {item["id"] for item in selected}:
        raise ValueError("requested check is absent from the required plan")
    if args.plan:
        print(
            json.dumps(
                {**plan, "selected": [item["id"] for item in selected]},
                ensure_ascii=False,
                indent=2,
            )
        )
        return 0
    output = (args.output or ROOT / "target/ci/preflight" / uuid.uuid4().hex).resolve()
    if args.dependencies and not os.environ.get("GITHUB_RUN_ID"):
        raise ValueError(
            "dependency reports are only accepted within the current CI workflow/attempt"
        )
    dependencies = [json.loads(path.read_text()) for path in args.dependencies]
    fingerprint = json.loads(
        subprocess.check_output([sys.executable, "scripts/ci-fingerprint.py"], cwd=ROOT)
    )
    report = run_plan(
        plan,
        ROOT,
        selected,
        output,
        input_probe=input_probe,
        dependencies=dependencies,
        metadata=fingerprint,
        core_cache_verify_only=args.core_cache_verify_only,
    )
    report["startedAt"] = began_at
    fresh = input_probe() == plan["source"]["inputHash"]
    ready = fresh and any(
        result["id"] == "gui-core-build" and result["status"] == "passed"
        for result in report["results"]
    )
    portable_ready = fresh and all(
        any(result["id"] == name and result["status"] == "passed" for result in report["results"])
        for name in (
            "portable:desktop",
            "portable:ui",
            "portable:renderer",
            "portable:bundle",
            "portable:design-build",
        )
    )
    linux_build_ready = fresh and any(
        result["id"] == "verify-core-build" and result["status"] == "passed"
        for result in report["results"]
    )
    linux_gui_core_ready = fresh and any(
        result["id"] == "gui-linux-core-build" and result["status"] == "passed"
        for result in report["results"]
    )
    if os.environ.get("GITHUB_OUTPUT"):
        with open(os.environ["GITHUB_OUTPUT"], "a") as stream:
            print("artifact_ready=" + str(ready).lower(), file=stream)
            print("portable_ready=" + str(portable_ready).lower(), file=stream)
            print("linux_build_ready=" + str(linux_build_ready).lower(), file=stream)
            print("linux_gui_core_ready=" + str(linux_gui_core_ready).lower(), file=stream)
    if not fresh:
        report["status"] = "invalidated"
        report["reason"] = "inputs changed before finalization"
    report["totalElapsedMs"] = round((time.monotonic() - started) * 1000)
    publish_progress(plan, report, output)
    print(
        json.dumps(
            {
                "report": str(output / "report.json"),
                "status": report["status"],
                "remoteRequired": report["remoteRequired"],
            }
        ),
        flush=True,
    )
    return 0 if report["status"] in {"passed", "not-applicable"} else 1


def bootstrap_local_runtime(root=ROOT):
    """本地 CLI 入口自动装配仓库 Python .venv 与 Node 24.22.1。"""
    if os.environ.get("GITHUB_ACTIONS"):
        return
    primary = root
    worktrees = subprocess.run(
        ["git", "worktree", "list", "--porcelain"],
        cwd=root,
        text=True,
        capture_output=True,
    )
    if worktrees.returncode == 0:
        first = next(
            (
                line.removeprefix("worktree ")
                for line in worktrees.stdout.splitlines()
                if line.startswith("worktree ")
            ),
            None,
        )
        if first:
            primary = Path(first).resolve()
    current_parts = os.environ.get("PATH", "").split(os.pathsep) if os.environ.get("PATH") else []
    prepend = []
    for base in (root, primary):
        for rel, binary in ((".venv/bin", "python3"), (".local/tools/node/bin", "node")):
            directory = str(base / rel)
            if (
                os.access(Path(directory) / binary, os.X_OK)
                and directory not in current_parts
                and directory not in prepend
            ):
                prepend.append(directory)
    if prepend:
        os.environ["PATH"] = os.pathsep.join([*prepend, *current_parts])
    schemas_spec = importlib.util.spec_from_file_location(
        "areal_desktop_schemas", ROOT / "scripts/desktop-schemas.py"
    )
    if schemas_spec is not None and schemas_spec.loader is not None:
        schemas_mod = importlib.util.module_from_spec(schemas_spec)
        schemas_spec.loader.exec_module(schemas_mod)
        schemas_mod.configure_local_sccache(root)


if __name__ == "__main__":
    try:
        bootstrap_local_runtime(ROOT)
        raise SystemExit(main())
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        print(str(error), file=sys.stderr)
        raise SystemExit(1)
