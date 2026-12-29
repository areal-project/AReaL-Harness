"""生成的 TypeScript 声明要用 GUI 依赖里的编译器检查，所以不放进免安装的脚本测试，由 make host-protocol-check 运行。"""

import importlib.util
import json
from pathlib import Path
import shutil
import signal
import subprocess
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location(
    "host_protocol_generator", ROOT / "scripts/generate-host-protocol.py"
)
GEN = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(GEN)


class HostProtocolTypeScriptTests(unittest.TestCase):
    def test_swarm_examples_round_trip_through_both_generated_clients(self):
        schema = json.loads((ROOT / GEN.SCHEMA).read_text())
        definitions = schema["$defs"]
        cases = []
        for transport in ("local", "remote", "loopback"):
            for method, entry in schema["x-current"][transport]["methods"].items():
                if not method.startswith("swarm."):
                    continue
                for part in ("request", "result"):
                    alias = f'{transport.title()}MethodMap["{method}"]["{part}"]'
                    cases.append((alias, definitions[entry[part][8:]]["examples"][0]))
        self.assertEqual(len(cases), 72)
        for name in ("SwarmUpdated", "SwarmBoardPosted", "SwarmMemberStateChanged"):
            for event in definitions[name + "Notification"]["examples"]:
                cases.extend(
                    [("LoopbackNotification", event), ("RemoteNotification", event["params"])]
                )
        cases.extend(("SwarmToolsV1", tool) for tool in definitions["SwarmToolsV1"]["examples"])
        self.assertEqual(len(cases), 88)
        consumer = [
            'import type * as Desktop from "./host-protocol";',
            'import type * as Client from "./client-host-protocol";',
            'import { remoteMethodLane } from "./client-host-protocol";',
            "function check<T>(value: T) {",
            "  const encoded = JSON.stringify(value);",
            "  if (JSON.stringify(JSON.parse(encoded)) !== encoded) throw Error(encoded);",
            "}",
        ]
        consumer.append(
            "check<Desktop.SwarmOpenAsksDelta & Client.SwarmOpenAsksDelta>({ "
            'added: [{ source: "board_ask", askId: "next", kind: "clarification", '
            'targetMemberId: "reviewer", summary: "Which file?" }], '
            'removedAskIds: ["previous"], removedInteractionIds: ["i"] });'
        )
        for alias, value in cases:
            consumer.append(f"check<Desktop.{alias} & Client.{alias}>({json.dumps(value)});")
        for method, entry in schema["x-current"]["remote"]["methods"].items():
            if method.startswith("swarm."):
                consumer.append(
                    f'if (remoteMethodLane("{method}") !== "{entry["x-lane"]}") throw Error("{method}");'
                )
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            shutil.copyfile(ROOT / GEN.OUTPUTS[1], root / "host-protocol.d.ts")
            shutil.copyfile(ROOT / GEN.OUTPUTS[2], root / "client-host-protocol.ts")
            (root / "consumer.ts").write_text("\n".join(consumer))
            compiler = ROOT / "clients/gui/renderer/node_modules/.bin/tsc6"
            subprocess.run(
                [
                    str(compiler),
                    "--ignoreConfig",
                    "--strict",
                    "--target",
                    "ES2022",
                    "--module",
                    "commonjs",
                    "consumer.ts",
                ],
                cwd=root,
                check=True,
            )
            subprocess.run(["node", "consumer.js"], cwd=root, check=True)

    def test_typescript_requires_fields_and_narrows_control_operation(self):
        package = ROOT / "clients/gui/renderer/node_modules/typescript"
        self.assertTrue(
            (package / "package.json").is_file(),
            "Install GUI dependencies before checking generated TypeScript",
        )
        metadata = json.loads((package / "package.json").read_text())
        compiler = package / metadata["bin"]["tsc6"]
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            shutil.copyfile(ROOT / GEN.OUTPUTS[1], root / "host-protocol.d.ts")
            shutil.copyfile(ROOT / GEN.OUTPUTS[2], root / "client-host-protocol.ts")
            (
                root / "consumer.ts"
            ).write_text("""import type { LocalHelloParams, RemoteProjectListResult, RemoteSessionControlParams, RemoteSessionCreateParams, RemoteSessionSendParams, WorkbenchManagedServerResult } from './host-protocol';
import { remoteMethodLane, validateAdmissionReceipt, validateDesktopCommandReceipt, validateNativeMutationReceipt, type RemoteSessionCreateParams as ClientCreateParams } from './client-host-protocol';
const _lane = remoteMethodLane('session.send');
const _desktop = validateDesktopCommandReceipt({ requestId: 'a', accepted: true }, 'a', 'desktop.command');
const _admission = validateAdmissionReceipt({ threadId: 't', requestId: 'a' }, { requestId: 'a', threadId: 't' });
const _native = validateNativeMutationReceipt({ commandId: 'a', method: 'plugins.importArchive', submissionUnknown: false, admissionState: 'accepted' });
// @ts-expect-error generated client-ts preserves mutual exclusion on RemoteSessionCreateParams.
const _clientDupModel: ClientCreateParams = {model:null, firstMessage:{text:'hello', model:null}};
type ServerResource = WorkbenchManagedServerResult['resources'][number];
const preparing: ServerResource = {kind:'taskPreparation',state:'running',count:2,futureExtension:true};
const named: ServerResource = {kind:'taskPreparation',state:'running',preparationId:'00000000-0000-4000-a000-000000000000',count:1};
// @ts-expect-error A named preparation identifies one persisted reservation.
const mixed: ServerResource = {kind:'taskPreparation',state:'running',preparationId:'00000000-0000-4000-a000-000000000000',count:2};
const hello: LocalHelloParams = {protocolVersions:[1], capabilities:[], authToken:'fixture'};
// @ts-expect-error authToken is required.
const missing: LocalHelloParams = {protocolVersions:[1], capabilities:[]};
const result: RemoteProjectListResult = {projects:[{projectId:'p', name:'P', connectionState:'offline', serviceGeneration:null}], nextCursor:null};
// @ts-expect-error nullable serviceGeneration is required, not optional.
const incomplete: RemoteProjectListResult = {projects:[{projectId:'p', name:'P', connectionState:'offline'}], nextCursor:null};
// @ts-expect-error optional enqueue does not accept explicit null.
const send: RemoteSessionSendParams = {threadId:'t', expectedConfigRevision:1, text:'hello', enqueue:null};
const sendByThread: RemoteSessionSendParams = {threadId:'t', expectedConfigRevision:1, text:'hello'};
const sendByCreation: RemoteSessionSendParams = {creationCommandId:'00000000-0000-4000-a000-000000000000', text:'hello'};
// @ts-expect-error session.send requires either threadId or creationCommandId.
const sendNeither: RemoteSessionSendParams = {text:'hello'};
const createOk: RemoteSessionCreateParams = {worktree:{mode:'source'}, model:null, firstMessage:{text:'hello'}};
// @ts-expect-error duplicate null model across top-level and firstMessage is rejected.
const createDupModel: RemoteSessionCreateParams = {model:null, firstMessage:{text:'hello', model:null}};
// @ts-expect-error permissionPreset cannot be combined with draft worktree options.
const createMixedDraft: RemoteSessionCreateParams = {permissionPreset:'ask', worktree:{mode:'source'}, firstMessage:{text:'hello'}};
// @ts-expect-error source worktree cannot specify environmentId.
const createBadWorktree: RemoteSessionCreateParams = {worktree:{mode:'source', environmentId:'env-1'}, firstMessage:{text:'hello'}};
function inspect(control: RemoteSessionControlParams) {
  if (control.operation === 'goalCreate') {
    control.values.objective.toUpperCase();
    // @ts-expect-error goalCreate does not carry queueItemId.
    control.values.queueItemId;
  }
  if (control.operation === 'configure') control.values.model?.providerId;
}
""")
            with subprocess.Popen(
                [
                    "node",
                    "--trace-sigint",
                    str(compiler),
                    "--strict",
                    "--noEmit",
                    "--skipLibCheck",
                    "--ignoreConfig",
                    "--traceResolution",
                    "--diagnostics",
                    str(root / "consumer.ts"),
                ],
                cwd=ROOT,
            ) as process:
                try:
                    returncode = process.wait(timeout=120)
                except subprocess.TimeoutExpired:
                    # 先保留编译器停滞的调用栈，再回收本次子进程，仍抛原超时。
                    process.send_signal(signal.SIGINT)
                    try:
                        process.wait(timeout=5)
                    except subprocess.TimeoutExpired:
                        process.kill()
                        process.wait()
                    raise
                if returncode:
                    raise subprocess.CalledProcessError(returncode, process.args)


if __name__ == "__main__":
    unittest.main()
