#!/usr/bin/env python3
"""汇总同一候选版本下的发布验收矩阵，诚实区分已验证、过期与未验证项。"""

from __future__ import annotations

import argparse
import hashlib
from dataclasses import dataclass
from datetime import datetime, timezone
import importlib.util
import json
from pathlib import Path
import re
import subprocess
import sys
from typing import Any


ROOT = Path(__file__).resolve().parents[1]

# 候选发布验收矩阵固定分项；缺证据时一律标为 unverified，绝不由源码测试代偿。
ITEMS = (
    (
        "source-web-core",
        "源码无 Electron 真实 Core 网页旅程（P0 Scorecard / 旅程报告）",
        "source-build",
        "pnpm --dir clients/gui run test:web-journeys && pnpm --dir clients/gui run test:ux-journeys && pnpm --dir clients/gui run test:connection-recovery",
    ),
    (
        "linux-web-core-shadow",
        "Linux Web+Core 影子资格采样（10/10 首次通过、零阻塞）",
        "source-build",
        "gh workflow run gui.yml --ref <branch> -f qualification=linux-web-core",
    ),
    (
        "signed-app-lifecycle",
        "签名与公证 .app 启动、退出与重开验收",
        "packaged-app",
        "在 Mac 隔离目录验证签名 .app（spctl/codesign + 关窗保持连接→退出并确认 Host 停止→重开）并产出验收 JSON",
    ),
    (
        "upgrade-and-recovery",
        "升级与失败恢复验收",
        "packaged-app",
        "pnpm --dir clients/gui run test:packaged-upgrade --old-app A.app --new-app B.app --evidence NEW_DIR",
    ),
    (
        "isolated-legacy-data",
        "真实旧数据隔离副本续跑验收（禁写 ~/.areal）",
        "isolated-data-copy",
        "复制真实数据至隔离 AREAL_GUI_USER_DATA / AREAL_CORE_HOME 后执行 history-upgrade / 续跑验收",
    ),
    (
        "real-provider-smoke",
        "按需授权真实模型供应商脱敏验证",
        "real-provider",
        "使用授权凭据在隔离环境执行一次脱敏真实模型对话验收",
    ),
    (
        "l4-blind-critique",
        "L4 视觉与失忆交互盲审（Release 级）",
        "visual-ux",
        "按 DESIGN.md 与 scripts/verify/oracle-verdict.mjs 完成明暗多视口实拍与独立失忆盲审",
    ),
    (
        "mobile-client",
        "移动端（Relay / 模拟器 / 真机）验收",
        "mobile",
        "待移动端源码与候选产物落位后接入 Relay/模拟器/真机验收",
    ),
)


# 本地替换只验证此次签名成品的两条独立旅程，不改变正式发布矩阵。
PACKAGE_JOURNEYS = (
    ("interactions", "审批交互", "test:interactions"),
    ("composer", "普通输入与发送", "test:composer"),
)


@dataclass
class CandidateIdentity:
    version: str
    candidate_revision: str
    artifact_sha: str | None
    old_artifact_sha: str | None = None


def workspace_version(root: Path = ROOT) -> str:
    cargo = root / "Cargo.toml"
    if not cargo.is_file():
        return "unknown"
    match = re.search(r'^version\s*=\s*"([^"]+)"', cargo.read_text(encoding="utf-8"), re.M)
    return match.group(1) if match else "unknown"


def git_head(root: Path = ROOT) -> str:
    return subprocess.check_output(
        ["git", "rev-parse", "HEAD"], cwd=root, text=True, stderr=subprocess.DEVNULL
    ).strip()


def load_journey_coverage(root: Path = ROOT) -> dict[str, Any]:
    script = root / "scripts/check-journeys.py"
    spec = importlib.util.spec_from_file_location("check_journeys", script)
    if spec is None or spec.loader is None:
        return {"schemaVersion": 1, "journeys": []}
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    journey_manifest = json.loads(
        (root / "clients/gui/scripts/journey-manifest.json").read_text(encoding="utf-8")
    )
    test_manifest = json.loads(
        (root / "clients/gui/scripts/test-manifest.json").read_text(encoding="utf-8")
    )
    return module.coverage_view(journey_manifest, test_manifest)


def _read_json(path: Path) -> tuple[dict[str, Any] | None, str | None]:
    if not path.is_file():
        return None, f"missing evidence file: {path}"
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        return None, f"unreadable evidence JSON: {exc}"
    if not isinstance(data, dict):
        return None, "evidence JSON root must be an object"
    return data, None


def _evidence_revision(data: dict[str, Any]) -> str | None:
    for key in ("candidateRevision", "sourceRevision", "headRevision", "commit"):
        value = data.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    identity = data.get("identity")
    if isinstance(identity, dict):
        for key in ("candidateRevision", "sourceRevision", "headRevision"):
            value = identity.get(key)
            if isinstance(value, str) and value.strip():
                return value.strip()
    return None


def _evidence_passed(data: dict[str, Any]) -> bool:
    if data.get("passed") is True:
        return True
    overall = data.get("overall")
    if isinstance(overall, str) and overall.upper() == "PASS":
        return True
    status = data.get("status")
    if isinstance(status, str) and status.lower() in {"passed", "pass"}:
        return True
    return False


PACKAGE_FRAMES = {
    "signed-app-lifecycle": ("launch", "reopen"),
    "upgrade-and-recovery": ("oldBusy", "oldIdle", "newReady", "newLazy", "restart"),
    "l4-blind-critique": ("light", "dark"),
}


def valid_identity(identity: dict, *, old=False) -> bool:
    return (
        isinstance(identity, dict)
        and identity.get("signing") in (("notarized", "developer-id") if old else ("notarized",))
        and identity.get("signatureVerified") is True
        and identity.get("dirty") is False
        and isinstance(identity.get("candidateRevision"), str)
        and bool(re.fullmatch("[a-f0-9]{40}", identity["candidateRevision"]))
        and bool(re.fullmatch("[a-f0-9]{64}", str(identity.get("artifactSha"))))
        and bool(re.fullmatch("[A-Z0-9]{10}", str(identity.get("teamId"))))
        and str(identity.get("authority")).startswith("Developer ID Application: ")
        and isinstance(identity.get("version"), str)
        and bool(identity["version"].strip())
        and bool(re.fullmatch(r"/.+\.app/Contents/MacOS/[^/]+", str(identity.get("executable"))))
    )


def frame_exists(folder: Path, frame: Any) -> bool:
    if (
        not isinstance(frame, dict)
        or not isinstance(frame.get("path"), str)
        or Path(frame["path"]).is_absolute()
    ):
        return False
    try:
        path = (folder / frame["path"]).resolve()
        if not path.is_relative_to(folder.resolve()) or not path.is_file():
            return False
        with path.open("rb") as stream:
            if stream.read(8) != b"\x89PNG\r\n\x1a\n":
                return False
            stream.seek(0)
            return hashlib.file_digest(stream, "sha256").hexdigest() == frame.get("sha256")
    except (OSError, ValueError, RuntimeError):
        return False


def upgrade_error(data, candidate):
    old = data.get("oldIdentity")
    if (
        not valid_identity(old, old=True)
        or old["artifactSha"] != candidate.old_artifact_sha
        or old["artifactSha"] == candidate.artifact_sha
    ):
        return "oldIdentity must match the distinct --old-artifact-sha and verified old package"
    original = data.get("original")
    if (
        not isinstance(original, dict)
        or original.get("paused") is not True
        or original.get("taskNotifications") is not False
        or type(original.get("modelRequests")) is not int
        or original["modelRequests"] != 1
        or type(original.get("taskRevision")) is not int
        or original["taskRevision"] < 1
        or not all(
            isinstance(original.get(k), str) and original[k]
            for k in ("turnId", "threadId", "projectId", "taskProject", "taskId")
        )
    ):
        return "missing original turn, task, notification or request count"
    stages = ["oldBusy", "oldIdle", "replaced", "newReady", "newLazy", "reconnected", "restart"]
    timeline = data.get("timeline")
    if (
        not isinstance(timeline, list)
        or len(timeline) != len(stages)
        or not all(
            isinstance(x, dict) and type(x.get("ms")) is int and x["ms"] >= 0 for x in timeline
        )
        or [x.get("event") for x in timeline] != stages
        or [x["ms"] for x in timeline] != sorted(x["ms"] for x in timeline)
    ):
        return "upgrade timeline missing or out of order"
    checks = data.get("checks")
    if not isinstance(checks, dict) or not all(
        checks.get(key) is True
        for key in (
            "originalTurn",
            "settings",
            "pausedTask",
            "samePath",
            "sameHostOnReopen",
            "reconnected",
        )
    ):
        return "upgrade checks missing or failed"
    stops = data.get("stops")
    if not isinstance(stops, list) or len(stops) != 3:
        return "expected three original Host stops"
    for s in stops:
        if (
            not isinstance(s, dict)
            or not all(type(s.get(k)) is int and s[k] > 1 for k in ("pid", "hostPid"))
            or not all(isinstance(s.get(k), str) and s[k] for k in ("generation", "stopRequestId"))
            or s.get("lockReleased") is not True
            or s.get("receipt")
            != {
                "generation": s["generation"],
                "requestId": s["stopRequestId"],
                "state": "completed",
            }
        ):
            return "unconfirmed original stop or lock"
    if any(
        len({s[k] for s in stops}) != 3 for k in ("pid", "hostPid", "generation", "stopRequestId")
    ):
        return "reused process, generation or stop request"
    replacement = data.get("replacement")
    if (
        not isinstance(replacement, dict)
        or replacement.get("originalStopHeld") is not True
        or replacement.get("appPid") != stops[0]["pid"]
        or replacement.get("hostPid") != stops[0]["hostPid"]
        or replacement.get("generation") != stops[0]["generation"]
        or not all(
            type(replacement.get(k)) is int and replacement[k] > 0
            for k in ("oldScripts", "oldStyles")
        )
    ):
        return "original live generation or old assets missing at replacement"
    documents = data.get("documents")
    if (
        not isinstance(documents, list)
        or len(documents) != 4
        or not all(
            isinstance(d, dict)
            and d.get("main") is True
            and d.get("errors") == []
            and d.get("blankFrames") == 0
            and all(type(d.get(k)) is int and d[k] > 0 for k in ("frames", "chunks"))
            for d in documents
        )
    ):
        return "missing monitored document or blank/error frames"
    launches = data.get("launches")
    if not isinstance(launches, list) or len(launches) != 3:
        return "expected A, B and restarted B"
    for launch, stop, identity in zip(
        launches, stops, [old, data["identity"], data["identity"]], strict=True
    ):
        if (
            not isinstance(launch, dict)
            or not isinstance(launch.get("path"), str)
            or not re.fullmatch(r"/.+\.app/Contents/MacOS/[^/]+", launch["path"])
            or launch["path"] != launches[0]["path"]
            or launch.get("artifactSha") != identity["artifactSha"]
            or any(launch.get(key) != stop[key] for key in ("pid", "hostPid", "generation"))
        ):
            return "launch identity or installation path differs"
    return None


def package_error(item_id, data, path, candidate):
    if (
        data.get("schemaVersion") != 1
        or data.get("item") != item_id
        or data.get("passed") is not True
        or data.get("signed") is not True
        or data.get("overall", "PASS") not in ("PASS", "passed", "pass")
    ):
        return "expected a signed passing report for this item"
    if not valid_identity(data.get("identity")):
        return "verified clean notarized Developer ID identity required"
    if data.get("terminal") != {"state": "completed", "survivors": []}:
        return "terminal state missing or processes alive before cleanup"
    frames = data.get("frames")
    if (
        not isinstance(frames, dict)
        or not all(key in frames for key in PACKAGE_FRAMES[item_id])
        or not all(frame_exists(path.parent, value) for value in frames.values())
    ):
        return "required frame missing or attachment SHA256 differs"
    if len(
        {(path.parent / frames[key]["path"]).resolve() for key in PACKAGE_FRAMES[item_id]}
    ) != len(PACKAGE_FRAMES[item_id]):
        return "required key frames must use separate attachments"
    if item_id == "upgrade-and-recovery":
        return upgrade_error(data, candidate)
    return None


def _evaluate_item(
    item_id: str,
    title: str,
    artifact_kind: str,
    command_hint: str,
    path: Path | None,
    candidate: CandidateIdentity,
) -> dict[str, Any]:
    base: dict[str, Any] = {
        "id": item_id,
        "title": title,
        "artifactKind": artifact_kind,
        "status": "unverified",
        "evidence": str(path) if path else None,
        "reason": "no evidence supplied for this candidate",
        "nextCommand": command_hint,
    }
    if path is None:
        return base

    data, error = _read_json(path)
    if error or data is None:
        return {**base, "status": "failed", "reason": error}

    # 校验候选提交 SHA；历史提交的绿灯不能充当当前候选版本的结论。
    rev = _evidence_revision(data)
    if rev is None:
        return {
            **base,
            "status": "stale",
            "reason": "evidence is missing candidateRevision/sourceRevision",
        }
    if not re.fullmatch("[a-f0-9]{40}", rev) or candidate.candidate_revision != rev:
        return {
            **base,
            "status": "stale",
            "reason": f"evidence revision {rev[:12]} differs from candidate {candidate.candidate_revision[:12]}",
        }

    if (
        data.get("skipped")
        or data.get("skippedChecks")
        or data.get("firstFailure")
        or data.get("errors")
        or data.get("passed") is False
        or data.get("status", "passed") not in ("passed", "pass", "PASS")
    ):
        return {**base, "status": "failed", "reason": "failed or skipped checks"}
    # 按分项补充真实边界校验，避免源码或未签名结果冒充发布项通过。
    if item_id == "linux-web-core-shadow":
        attempts = data.get("attempts")
        passed_runs = data.get("passedAttempts")
        blocked_runs = data.get("blockedAttempts", 0)
        if not isinstance(attempts, int) or not isinstance(passed_runs, int):
            return {
                **base,
                "status": "failed",
                "reason": "linux qualification report requires integer attempts and passedAttempts",
            }
        if attempts < 10 or passed_runs < 10 or blocked_runs != 0 or passed_runs != attempts:
            return {
                **base,
                "status": "failed",
                "reason": (
                    f"qualification requires >=10/10 first-attempt passes with 0 blocks "
                    f"(got {passed_runs}/{attempts}, blocked={blocked_runs})"
                ),
            }
        return {
            **base,
            "status": "passed",
            "reason": f"{passed_runs}/{attempts} first-attempt passes on Linux with 0 blocks",
        }

    if item_id == "l4-blind-critique":
        level = str(data.get("level", "")).lower()
        if level != "release":
            return {
                **base,
                "status": "failed",
                "reason": f"release acceptance requires L4 level='release' (got {level!r})",
            }

    if item_id in PACKAGE_FRAMES:
        identity = data.get("identity")
        if data.get("candidateRevision") != rev:
            return {**base, "status": "stale", "reason": "missing exact candidateRevision"}
        if (
            not candidate.artifact_sha
            or not re.fullmatch("[a-f0-9]{64}", candidate.artifact_sha)
            or data.get("artifactSha") != candidate.artifact_sha
        ):
            return {
                **base,
                "status": "stale",
                "reason": "artifactSha mismatch or not a full SHA256",
            }
        if (
            not isinstance(identity, dict)
            or identity.get("candidateRevision") != rev
            or identity.get("artifactSha") != candidate.artifact_sha
            or identity.get("version") != candidate.version
        ):
            return {**base, "status": "stale", "reason": "packaged identity differs from candidate"}
        failure = package_error(item_id, data, path, candidate)
        if failure:
            return {**base, "status": "failed", "reason": failure}

        base.update(teamId=identity["teamId"], authority=identity["authority"])

    if item_id == "isolated-legacy-data" and data.get("isolatedCopy") is not True:
        return {
            **base,
            "status": "failed",
            "reason": "legacy data report must confirm isolatedCopy=true (never mutate ~/.areal)",
        }

    if item_id == "real-provider-smoke" and data.get("sanitized") is not True:
        return {
            **base,
            "status": "failed",
            "reason": "real provider report must confirm sanitized=true",
        }

    if not _evidence_passed(data):
        return {
            **base,
            "status": "failed",
            "reason": str(data.get("reason") or "evidence reported failure"),
        }

    return {
        **base,
        "status": "passed",
        "reason": str(data.get("summary") or "verified for current candidate"),
    }


def _package_journey(journey, title, command, path, candidate):
    item = {
        "id": journey,
        "title": title,
        "artifactKind": "packaged-app",
        "status": "unverified",
        "reason": "no evidence supplied for this journey",
        "evidence": str(path) if path else None,
        "nextCommand": f'AREAL_GUI_EXECUTABLE="<app>/Contents/MacOS/AReaL Harness GUI" pnpm --dir clients/gui run {command}',
    }
    if path is None:
        return item
    data, error = _read_json(path)
    if data is None:
        return {**item, "status": "failed", "reason": error}
    identity = data.get("packageJourney")
    if not isinstance(identity, dict) or identity.get("journey") != journey:
        return {**item, "reason": "missing matching packaged journey identity"}
    errors = data.get("errors")
    failure = data.get("firstFailure") or (
        errors[0] if isinstance(errors, list) and errors else None
    )
    if failure is not None:
        failure = str(failure)
    item.update(
        observedPassed=data.get("passed"),
        firstFailure=failure,
        observedRevision=identity.get("candidateRevision"),
        observedArtifactSha=identity.get("artifactSha"),
    )
    if not candidate.artifact_sha or not identity.get("artifactSha"):
        return {**item, "reason": "packaged executable SHA256 is required"}
    if (
        not re.fullmatch("[a-f0-9]{64}", candidate.artifact_sha)
        or identity["artifactSha"] != candidate.artifact_sha
    ):
        return {**item, "status": "stale", "reason": "packaged executable SHA256 differs"}
    if identity.get("candidateRevision") and (
        identity["candidateRevision"] != candidate.candidate_revision
        or not re.fullmatch("[a-f0-9]{40}", candidate.candidate_revision)
    ):
        return {**item, "status": "stale", "reason": "packaged GUI revision differs"}
    if failure or data.get("passed") is not True:
        return {**item, "status": "failed", "reason": failure or "journey did not pass"}
    if identity.get("signatureVerified") is not True:
        return {**item, "reason": "package signature was not verified"}
    if not identity.get("candidateRevision") or identity.get("dirty") is not False:
        return {
            **item,
            "reason": "journey passed on matching bytes; package lacks a clean GUI source revision",
        }
    return {**item, "status": "passed", "reason": "journey passed on this package"}


def build_summary(
    candidate: CandidateIdentity,
    evidence_paths: dict[str, Path | None],
    root: Path = ROOT,
    *,
    local_package: bool = False,
) -> dict[str, Any]:
    if local_package:
        items = [
            _package_journey(key, title, command, evidence_paths.get(key), candidate)
            for key, title, command in PACKAGE_JOURNEYS
        ]
    else:
        items = [
            _evaluate_item(
                item_id=item_id,
                title=title,
                artifact_kind=artifact_kind,
                command_hint=command_hint,
                path=evidence_paths.get(item_id),
                candidate=candidate,
            )
            for item_id, title, artifact_kind, command_hint in ITEMS
        ]
        signers = {(item["teamId"], item["authority"]) for item in items if "teamId" in item}
        if len(signers) > 1:
            for item in items:
                if "teamId" in item:
                    item.update(status="failed", reason="conflicting candidate signing identities")
    counts = {
        "passed": sum(1 for item in items if item["status"] == "passed"),
        "failed": sum(1 for item in items if item["status"] == "failed"),
        "stale": sum(1 for item in items if item["status"] == "stale"),
        "unverified": sum(1 for item in items if item["status"] == "unverified"),
    }
    if counts["failed"] > 0 or counts["stale"] > 0:
        overall = "blocked"
    elif counts["unverified"] > 0:
        overall = "incomplete"
    else:
        overall = "ready"

    return {
        "schemaVersion": 1,
        "scope": "local-package" if local_package else "release",
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "candidate": {
            "version": candidate.version,
            "candidateRevision": candidate.candidate_revision,
            "artifactSha": candidate.artifact_sha,
            "oldArtifactSha": candidate.old_artifact_sha,
        },
        "overall": overall,
        "releaseReady": not local_package and overall == "ready",
        "counts": counts,
        "items": items,
        "unverifiedItems": [item["id"] for item in items if item["status"] == "unverified"],
        "journeyCoverage": {} if local_package else load_journey_coverage(root),
    }


def render_markdown(summary: dict[str, Any]) -> str:
    cand = summary["candidate"]
    counts = summary["counts"]
    lines = [
        "# Local Package Journey Summary"
        if summary.get("scope") == "local-package"
        else "# Candidate Release Acceptance Summary",
        "",
        f"- **Version:** `{cand['version']}`",
        f"- **Candidate Revision:** `{cand['candidateRevision']}`",
        f"- **Packaged Artifact SHA256:** `{cand['artifactSha'] or 'unprovided (packaged items remain unverified)'}`",
        f"- **Release ready:** {summary['releaseReady']}",
        f"- **Scope result:** **{summary['overall'].upper()}** "
        f"(passed={counts['passed']}, failed={counts['failed']}, stale={counts['stale']}, unverified={counts['unverified']})",
        "",
        "## Acceptance Matrix",
        "",
        "| Item | Artifact Scope | Status | Evidence / Reason |",
        "|---|---|---|---|",
    ]
    for item in summary["items"]:
        detail = item["reason"]
        if item.get("firstFailure") and item["firstFailure"] != detail:
            detail += f" (observed failure: {item['firstFailure']})"
        detail = " ".join(detail.splitlines()).replace("|", "\\|")
        if item["evidence"]:
            detail = f"`{item['evidence']}` — {detail}"
        lines.append(
            f"| `{item['id']}` ({item['title']}) | `{item['artifactKind']}` | **{item['status']}** | {detail} |"
        )

    pending = [item for item in summary["items"] if item["status"] != "passed"]
    if pending:
        lines.extend(["", "## Remaining Gaps & Next Commands", ""])
        for item in pending:
            lines.append(f"- **`{item['id']}`** ({item['status']}): `{item['nextCommand']}`")

    journeys = summary.get("journeyCoverage", {}).get("journeys", [])
    if journeys:
        lines.extend(
            [
                "",
                "## Journey × Surface × Artifact Coverage",
                "",
                "| Journey | Executable Surfaces | Unverified Surfaces | Packaged App |",
                "|---|---|---|---|",
            ]
        )
        for row in journeys:
            exec_s = ", ".join(row.get("executableSurfaces", [])) or "none"
            unver_s = ", ".join(row.get("unverifiedSurfaces", [])) or "none"
            pkg_state = row.get("artifacts", {}).get("packagedApp", "unverified")
            lines.append(f"| `{row['id']}` | `{exec_s}` | `{unver_s}` | `{pkg_state}` |")
    lines.append("")
    return "\n".join(lines)


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--candidate-revision", default=None, help="Candidate git commit SHA (default: HEAD)"
    )
    parser.add_argument(
        "--version", default=None, help="Candidate version (default: Cargo.toml workspace version)"
    )
    parser.add_argument(
        "--artifact-sha", default=None, help="SHA256 of the signed macOS executable"
    )
    parser.add_argument(
        "--local-package",
        action="store_true",
        help="Summarize packaged interaction and composer journeys only; --artifact-sha identifies the signed macOS executable",
    )
    parser.add_argument(
        "--old-artifact-sha", help="Old signed app executable SHA256 for upgrade evidence"
    )
    parser.add_argument("--interactions", type=Path, help="interaction smoke manifest.json")
    parser.add_argument("--composer", type=Path, help="composer smoke manifest.json")
    parser.add_argument("--source-web-core", type=Path, default=None)
    parser.add_argument("--linux-web-core-shadow", type=Path, default=None)
    parser.add_argument("--signed-app-lifecycle", type=Path, default=None)
    parser.add_argument("--upgrade-and-recovery", type=Path, default=None)
    parser.add_argument("--isolated-legacy-data", type=Path, default=None)
    parser.add_argument("--real-provider-smoke", type=Path, default=None)
    parser.add_argument("--l4-blind-critique", type=Path, default=None)
    parser.add_argument("--mobile-client", type=Path, default=None)
    parser.add_argument(
        "--json-out", type=Path, default=None, help="Write machine-readable JSON summary"
    )
    parser.add_argument("--md-out", type=Path, default=None, help="Write Markdown summary")
    parser.add_argument("--format", choices=("markdown", "json"), default="markdown")
    parser.add_argument(
        "--strict", action="store_true", help="Exit non-zero unless overall == ready"
    )
    args = parser.parse_args(argv)
    if (args.interactions or args.composer) and not args.local_package:
        parser.error("--interactions and --composer require --local-package")
    return args


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    candidate = CandidateIdentity(
        version=args.version or workspace_version(ROOT),
        candidate_revision=args.candidate_revision or git_head(ROOT),
        artifact_sha=args.artifact_sha,
        old_artifact_sha=args.old_artifact_sha,
    )
    evidence_paths = {
        "source-web-core": args.source_web_core,
        "linux-web-core-shadow": args.linux_web_core_shadow,
        "signed-app-lifecycle": args.signed_app_lifecycle,
        "upgrade-and-recovery": args.upgrade_and_recovery,
        "isolated-legacy-data": args.isolated_legacy_data,
        "real-provider-smoke": args.real_provider_smoke,
        "l4-blind-critique": args.l4_blind_critique,
        "mobile-client": args.mobile_client,
    }
    if args.local_package:
        evidence_paths = {"interactions": args.interactions, "composer": args.composer}
    summary = build_summary(candidate, evidence_paths, ROOT, local_package=args.local_package)
    markdown = render_markdown(summary)
    if args.json_out:
        args.json_out.parent.mkdir(parents=True, exist_ok=True)
        args.json_out.write_text(
            json.dumps(summary, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
        )
    if args.md_out:
        args.md_out.parent.mkdir(parents=True, exist_ok=True)
        args.md_out.write_text(markdown, encoding="utf-8")
    if args.format == "json":
        print(json.dumps(summary, ensure_ascii=False, indent=2))
    else:
        print(markdown, end="")
    if args.strict and summary["overall"] != "ready":
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
