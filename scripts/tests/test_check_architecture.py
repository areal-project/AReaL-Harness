"""Exercise the checked-in architecture rules against isolated source and crate fixtures."""

import importlib.util
from pathlib import Path
import tempfile
import unittest


SCRIPT = Path(__file__).resolve().parents[1] / "check-architecture.py"
spec = importlib.util.spec_from_file_location("check_architecture", SCRIPT)
architecture = importlib.util.module_from_spec(spec)
spec.loader.exec_module(architecture)


class ArchitectureTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.manifest = architecture.load_manifest()

    def write(self, path, text):
        path = self.root / path
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)

    def test_main_cannot_reopen_reverse_callbacks_or_project_shell(self):
        app = "clients/gui/app/src/core/"
        self.write(
            app + "native-host-transport.ts",
            """
            events.request("desktop.core.subscribe", {});
            second.request('desktop.core.subscribe', {});
            replies.request('desktop.core.callback', {});
            // shell.subscribe
        """,
        )
        self.write(app + "main.cjs", 'client.request("shell.subscribe", {});')
        self.write("clients/gui/packages/client/src/node/extra.ts", "let state: ShellView;")
        self.write(app + "fixture.test.cjs", 'client.request("desktop.core.callback", {});')
        self.assertCountEqual(
            [row["dependency"] for row in architecture.lifecycle_violations(self.root)],
            ["desktop.core.subscribe", "desktop.core.callback", "shell.subscribe", "ShellView"],
        )

    def test_host_lifecycle_has_no_desktop_writer(self):
        app = "clients/gui/app/src/core/"
        node = "clients/gui/packages/client/src/node/"
        self.write(app + "a.ts", 'fs.writeFileSync(join(profile, "host-intents.json"), bytes)')
        self.write(
            node + "b.cjs",
            'const dir = join(home, "host");\nconst path = join(dir, file);\nawait rename(tmp, path)',
        )
        self.write(app + "c.ts", 'await open(`${home}/host/operations/${id}.json`, "w")')
        self.write(
            node + "desktop-source.ts",
            'import { unlink as drop } from "node:fs"; drop(join(home, "host.lock"))',
        )
        self.write(
            node + "gui-source.ts",
            'const importRoot = join(this.hostHome, "host", "imports", progress.migrationId);\n'
            'await writeFile(join(importRoot, "backups", filename), bytes)',
        )
        self.write(
            node + "host-client.ts",
            """
            const path = join(home, "host", "auth-binding.json");
            await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
            await writeFile(join(profile, "project-pending.json"), bytes);
        """,
        )
        self.write(app + "fixture.test.cjs", 'rm(join(home, "host", "stop.json"))')
        rows = list(architecture.lifecycle_violations(self.root))
        self.assertCountEqual(
            [(r["dependency"], r["line"]) for r in rows],
            [("writeFileSync", 1), ("rename", 3), ("open", 1), ("unlink", 1), ("writeFile", 2)],
        )

    def test_host_intent_atomic_write_through_profile_getter(self):
        source = """
        class DesktopIntentStore {
            get path() { return join(this.profile, "host-intents.json"); }
            async save() {
                const path = this.path + "." + randomUUID();
                const file = await open(path, "wx", 0o600);
                await file.writeFile(bytes);
                await rename(path, this.path);
                await unlink(path);
            }
        }
        """
        self.assertEqual(
            [name for _, name in architecture.lifecycle_writes(source)],
            ["open", "rename", "unlink"],
        )
        source = 'const save = fs.promises.writeFile; save(join(home, "host/stop.json"), data);'
        self.assertEqual(list(architecture.lifecycle_writes(source)), [(1, "writeFile")])

    def test_host_lifecycle_tracks_types_destructuring_and_path_helpers(self):
        examples = [
            'const p: string = join(home, "host", "stop.json"); writeFile(p, bytes)',
            'const n = 0, p: string = join(home, "host", "stop.json"); writeFile(p, bytes)',
            'let p: ReturnType<typeof join> = resolve(home, "host", "lifecycle.json"); writeFile(p, bytes)',
            'const [p]: [string] = [join(home, "host")]; writeFile(p, bytes)',
            'let p; [p] = [join(home, "host")]; writeFile(p, bytes)',
            'let p; ({dest: p} = {dest: join(home, "host")}); writeFile(p, bytes)',
            'const {p} = {p: join(home, "host")}; writeFile(p, bytes)',
            'const {p}: {p:string} = {p: join(home, "host")}; writeFile(p, bytes)',
            'const {path: p}: Paths = {path: join(home, "host")}; writeFile(p, bytes)',
            'function dest(home: string): string { return join(home, "host", "stop.json"); } writeFile(dest(home), bytes)',
            'class Store { dest() { return resolve(home, "host"); } save() { writeFile(this.dest(), bytes); } }',
            'const dir = join(home, "host"); function dest() { return join(dir, "x"); } writeFile(dest(), bytes)',
            'const p: string = join(home, "host"); const flags = O_RDONLY | O_CREAT; open(p, flags)',
            'let mode = O_WRONLY; open(join(home, "host"), mode); mode = O_RDONLY;',
            'const save: typeof writeFile = fs.writeFile; save(join(home, "host"), bytes)',
        ]
        for source in examples:
            with self.subTest(source=source):
                self.assertEqual(len(list(architecture.lifecycle_writes(source))), 1)
        self.write("clients/gui/packages/workbench/node/paths.ts", examples[0])
        self.assertEqual(
            [r["rule"] for r in architecture.lifecycle_violations(self.root)],
            ["host-lifecycle-writer"],
        )

    def test_host_lifecycle_does_not_taint_types_labels_or_read_only_flags(self):
        source = """
        const p: string = join(home, "host", "auth-binding.json");
        const n = 0, q: string = resolve(home, "host", "update.json");
        const flags: number = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW;
        const readFlags = flags | constants.O_CLOEXEC;
        openSync(p, flags);
        open(p, readFlags);
        writeFile(other as string, bytes);
        const role = "host";
        writeFile(role, bytes);
        const message = format("host", home);
        writeFile(message, bytes);
        writeFile(format(join(home, "other"), "host"), bytes);
        """
        self.assertEqual(list(architecture.lifecycle_writes(source)), [])

    def test_import_boundaries(self):
        cases = [
            (
                "clients/gui/renderer/src/a.ts",
                'import type {\n T\n} /*x*/ from\n "electron";',
                "renderer-shell-boundary",
                4,
            ),
            (
                "clients/gui/renderer/src/b.tsx",
                'export {\n X as Y\n} from "core/engine"',
                "client-authority-boundary",
                3,
            ),
            (
                "clients/gui/renderer/src/c.js",
                'export *\n from "./design-system/preview"',
                "renderer-design-system-isolation",
                2,
            ),
            (
                "clients/nsh/ui-kit/src/d.ts",
                'const a = import(\n/* hi */ "../../features/chat"\n)',
                "nsh-ui-kit-isolation",
                2,
            ),
            (
                "clients/nsh/features/chat/e.cjs",
                'const a = require /* hi */ (\n"node:fs"\n)',
                "nsh-feature-isolation",
                2,
            ),
            (
                "clients/nsh/features/notes/native_leak.tsx",
                'import { SessionBridge } from "areal-nsh-native";',
                "nsh-feature-isolation",
                1,
            ),
            (
                "clients/nsh/features/notes/ext_leak.ts",
                'import { NativeBridge } from "../../ext/areal-nsh-native/bridge";',
                "nsh-feature-isolation",
                1,
            ),
            (
                "clients/nsh/features/notes/transport_leak.ts",
                'import { createOrdinaryHostWsAdapter } from "../../transports/localHostTransport";',
                "nsh-feature-isolation",
                1,
            ),
            (
                "runtime/example/src/f.rs",
                "use crate::model_strategy;",
                "runtime-product-boundary",
                1,
            ),
            ("core/example/src/g.rs", "use electron::Shell;", "core-runtime-authority-boundary", 1),
            (
                "core/host-protocol/generated/host_protocol.rs",
                "use std::fs;",
                "host-protocol-purity",
                1,
            ),
            (
                "clients/client-core/src/h.rs",
                "fn open() { let _ = std::net::TcpStream::connect; }",
                "client-core-purity",
                1,
            ),
            (
                "clients/client-core/src/alias_use.rs",
                'use std as s;\nfn read_file() { let _ = s::fs::read("x"); }',
                "client-core-purity",
                2,
            ),
            (
                "clients/client-core/src/alias_extern.rs",
                'extern crate std as os_std;\nfn run() { let _ = os_std::process::Command::new("sh"); }',
                "client-core-purity",
                2,
            ),
            (
                "clients/client-core/src/alias_self.rs",
                'use std::{self as root_std};\nfn read_env() { let _ = root_std::env::var("X"); }',
                "client-core-purity",
                2,
            ),
        ]
        for path, source, _, _ in cases:
            self.write(path, source)
        rows = architecture.check_sources(self.root, self.manifest["rules"])
        self.assertCountEqual(
            [(r["path"], r["rule"], r["line"]) for r in rows], [(p, r, n) for p, _, r, n in cases]
        )

    def test_literal_module_specifiers(self):
        source = r"""import "./side-effect";
import Default, * as ns from "./both";
export type * as types from "./types";
const nested = `result ${import(/* webpack */ `./lazy`)} raw import("./no")`;
require("\x65lectron");
const options = import("./data.json", { with: { type: "json" } });
"""
        self.assertEqual(
            list(architecture.js_imports(source)),
            list(
                enumerate(
                    ["./side-effect", "./both", "./types", "./lazy", "electron", "./data.json"],
                    start=1,
                )
            ),
        )

    def test_comments_literals_and_allowed_paths(self):
        self.write(
            "clients/gui/renderer/src/fine.ts",
            """// import "electron"
/* export *\n from "./design-system/preview" */
const source = `require("electron")`;
const quoted = 'import("electron")';
const pattern = /require("electron")/;
import { electron } from "./platform";
const url = "https://example.invalid"; export * from "./allowed";
""",
        )
        self.write(
            "clients/gui/renderer/src/design-system/index.js", 'import "./design-system/preview";'
        )
        self.write("clients/gui/renderer/src/desktop-services.ts", 'import "desktop-contract";')
        self.assertEqual(architecture.check_sources(self.root, self.manifest["rules"]), [])

    def test_real_metadata_resolves_renamed_target_and_workspace_dependencies(self):
        members = [
            "core/host-protocol",
            "runtime/lower",
            "core/upper",
            "clients/client-core",
            "vendor/reqwest",
            "runtime/exec-native",
            "clients/client-transport",
        ]
        self.write(
            "Cargo.toml",
            f'[workspace]\nmembers = {members!r}\nresolver = "2"\n[workspace.dependencies]\nup = {{ package = "upper", path = "core/upper" }}\n',
        )
        deps = [
            '[dependencies]\nhttp = { package = "reqwest", path = "../../vendor/reqwest" }',
            "[target.'cfg(unix)'.dependencies]\nup.workspace = true",
            '[dev-dependencies]\nnative = { package = "exec-native", path = "../../runtime/exec-native" }\ntransport = { package = "client-transport", path = "../../clients/client-transport" }',
            '[dependencies]\nhttp = { package = "reqwest", path = "../../vendor/reqwest", optional = true }',
            "",
            "",
            "[dependencies]\nup.workspace = true",
        ]
        for path, dependencies in zip(members, deps, strict=True):
            name = "areal-client-core" if path == "clients/client-core" else Path(path).name
            self.write(
                f"{path}/Cargo.toml",
                f'[package]\nname = "{name}"\nversion = "0.0.0"\nedition = "2021"\n{dependencies}\n',
            )
            self.write(f"{path}/src/lib.rs", "")
        rows = architecture.check(self.root, self.manifest)
        self.assertCountEqual(
            [(r["rule"], r["path"], r["dependency"]) for r in rows],
            [
                ("host-protocol-purity", "core/host-protocol/Cargo.toml", "reqwest"),
                ("runtime-product-boundary", "runtime/lower/Cargo.toml", "upper"),
                ("core-runtime-authority-boundary", "core/upper/Cargo.toml", "exec-native"),
                ("client-core-purity", "clients/client-core/Cargo.toml", "reqwest"),
                ("core-runtime-authority-boundary", "core/upper/Cargo.toml", "client-transport"),
                ("client-transport-boundary", "clients/client-transport/Cargo.toml", "upper"),
            ],
        )

    def test_client_ts_purity_rejects_forbidden_imports_globals_and_transitives(self):
        self.write(
            "clients/client-ts/src/pure.ts",
            '// window react node:fs\nexport type T = { window: number };\nexport const f = (o?: { window: string; localStorage: string }) => `${o?.window} ${o?.localStorage} ${o?.["localStorage"]} react`;\n',
        )
        self.write(
            "clients/shared-bad.ts",
            'import { readFileSync } from "node:fs";\nexport const x = readFileSync;\n',
        )
        self.write(
            "clients/shared-mjs.mts",
            'import { randomUUID } from "crypto";\nexport const id = randomUUID;\n',
        )
        cases = [
            ("clients/client-ts/src/a.ts", 'import { useState } from "react";', "react"),
            ("clients/client-ts/src/b.ts", 'import fs from "node:fs";', "node:fs"),
            ("clients/client-ts/src/c.ts", 'import { ipcRenderer } from "electron";', "electron"),
            ("clients/client-ts/src/d.ts", 'import { expect } from "nsh/test";', "nsh/test"),
            (
                "clients/client-ts/src/e.ts",
                'export { x } from "../../shared-bad";',
                "clients/shared-bad.ts -> node:fs",
            ),
            (
                "clients/client-ts/src/e_js.ts",
                'export { x } from "../../shared-bad.js";',
                "clients/shared-bad.ts -> node:fs",
            ),
            (
                "clients/client-ts/src/e_mjs.ts",
                'export { id } from "../../shared-mjs.mjs";',
                "clients/shared-mjs.mts -> crypto",
            ),
            (
                "clients/client-ts/src/ext_pkg.ts",
                'import { HostClient } from "@areal/client/node";\nexport { HostClient };\n',
                "@areal/client/node",
            ),
            (
                "clients/client-ts/src/bare_crypto.ts",
                'import { createHash } from "crypto";\nexport { createHash };\n',
                "crypto",
            ),
            (
                "clients/client-ts/src/sub_fs.ts",
                'import { readFile } from "fs/promises";\nexport { readFile };\n',
                "fs/promises",
            ),
            (
                "clients/client-ts/src/mutable_import.ts",
                'let mod = "./pure.ts";\nmod = "node:fs";\nexport const p = import(mod);\n',
                "<unresolved:import(mod)>",
            ),
            (
                "clients/client-ts/src/shadow_outer_safe.ts",
                'const key = "ok";\nexport function f() { const key = "localStorage"; return globalThis[key]; }\n',
                "globalThis[<dynamic>]",
            ),
            (
                "clients/client-ts/src/shadow_inner_safe.ts",
                'const key = "localStorage";\nexport function f() { const key = "ok"; return globalThis[key]; }\n',
                "globalThis[<dynamic>]",
            ),
            (
                "clients/client-ts/src/method_shadow_import.ts",
                'const mod = "./pure.ts";\nexport const obj = { load(mod: string) { return import(mod); } };\n',
                "<unresolved:import(mod)>",
            ),
            (
                "clients/client-ts/src/method_shadow_global.ts",
                'const key = "ok";\nexport const obj = { read(key: string) { return globalThis[key]; } };\n',
                "globalThis[<dynamic>]",
            ),
        ]
        for path, source, _ in cases:
            self.write(path, source)
        self.write(
            "clients/client-ts/src/g.ts",
            'export const v = [window.location, localStorage.getItem("k"), globalThis.document, globalThis["localStorage"], globalThis?.["localStorage"], globalThis?.localStorage, globalThis[window], globalThis["ses" + "sionStorage"]];\n',
        )
        rows = architecture.check_sources(self.root, self.manifest["rules"])
        expected = [(p, "client-ts-purity", dep) for p, _, dep in cases] + [
            ("clients/client-ts/src/g.ts", "client-ts-purity", name)
            for name in (
                "window",
                "localStorage",
                "document",
                "localStorage",
                "localStorage",
                "localStorage",
                "window",
                "sessionStorage",
            )
        ]
        self.assertCountEqual([(r["path"], r["rule"], r["dependency"]) for r in rows], expected)

    def test_nsh_packaging_cannot_reimport_gui_tools(self):
        paths = [
            "scripts/package-nsh-local.mjs",
            "scripts/nsh-fast-pack.mjs",
            "scripts/nsh-pack-resources.mjs",
            "scripts/nsh-local-cache.mjs",
            "scripts/browser-runtime.mts",
            "scripts/macos-signing-paths.mjs",
        ]
        for path in paths:
            self.write(path, 'import "../clients/gui/scripts/macos-signing-paths.mjs";')
        rows = architecture.check_sources(self.root, self.manifest["rules"])
        self.assertCountEqual(
            [(r["path"], r["rule"]) for r in rows],
            [(path, "nsh-packaging-no-gui-imports") for path in paths],
        )

    def test_nsh_former_gui_exceptions_are_rejected(self):
        for path, source in {
            "tests/localHostTransport.test.mjs": 'createRequire(new URL("../../gui/package.json", import.meta.url))("ajv")',
            "verification/gate0.cjs": 'require("../../gui/scripts/host-protocol-schema-registry.cjs")',
            "verification/l1-real-host.mjs": 'import "../../gui/scripts/ux-checks.mjs"',
            "verification/style.mjs": 'createRequire(new URL("../../gui/package.json", import.meta.url))',
            "verification/verify.sh": "pnpm --dir ../gui audit:video",
            "features/chat/leak.ts": 'import type { SessionUsage } from "../../../gui/packages/runtime-client/core"',
            "tests/leak.ts": 'import type { TaskChannelResponse } from "../../gui/packages/workbench/client/desktop-contract/generated/management-tasks-protocol"',
        }.items():
            with self.subTest(path=path):
                full = "clients/nsh/" + path
                self.write(full, source)
                rows = architecture.check_sources(self.root, self.manifest["rules"])
                self.assertTrue(
                    any(r["path"] == full and r["rule"].startswith("nsh-no-") for r in rows)
                )

    def test_nsh_relative_gui_runtime_imports_are_ratcheted(self):
        self.write(
            "clients/nsh/transports/localHostTransport.ts",
            'import { readModelCatalog } from "../../client-ts/src/model-catalog/index.ts";\n'
            'import { CLIENT_TS_LAYER } from "../../client-ts/src/index";\n',
        )
        self.write(
            "clients/nsh/features/settings/controls/preferences.ts",
            'import { DEFAULT_THEME_INPUTS } from "../../../../../packages/ui-tokens/src/generated/theme-defaults";\n'
            'import type { JsonValue } from "../../../../client-ts/generated/host-protocol";\n',
        )
        self.write(
            "clients/nsh/verification/browser-provider.mjs",
            'const automation = fileURLToPath(new URL("../../../packages/browser-automation/", import.meta.url));\n'
            'const { serveModeB } = require(join(automation, "dist/modeBBroker.cjs"));\n',
        )
        self.write(
            "clients/nsh/tests/localHostTransport.test.mjs",
            'const Ajv = createRequire(import.meta.url)("ajv/dist/2020.js");\n',
        )
        self.write(
            "clients/nsh/tests/SettingsKitDiscipline.test.ts",
            'const pathSpecifier = ["node", "path"].join(":");\n'
            "const a = import(pathSpecifier);\n"
            'function other() { const pathSpecifier = ["node", "path"].join(":"); return import(pathSpecifier); }\n',
        )
        self.assertEqual(architecture.check_sources(self.root, self.manifest["rules"]), [])
        # 豁免的 pathSpecifier 任一初始化器改指向 GUI 路径时必须立即阻断。
        self.write(
            "clients/nsh/tests/SettingsKitDiscipline.test.ts",
            'const pathSpecifier = "../../gui/scripts/ux-checks.mjs";\n'
            "const a = import(pathSpecifier);\n"
            'function other() { const pathSpecifier = ["node", "path"].join(":"); return import(pathSpecifier); }\n',
        )
        retargeted = architecture.check_sources(self.root, self.manifest["rules"])
        self.assertTrue(
            retargeted
            and all(
                r["path"] == "clients/nsh/tests/SettingsKitDiscipline.test.ts"
                and r["rule"] == "nsh-no-new-gui-runtime-imports"
                for r in retargeted
            )
        )
        self.write(
            "clients/nsh/transports/new.ts",
            'import { s } from "../../gui/packages/client/src/side-chat-session";',
        )
        self.write(
            "clients/nsh/transports/dyn_paren.mjs",
            'export const a = import(("../../gui/scripts/ux-checks.mjs"));\n',
        )
        self.write(
            "clients/nsh/transports/dyn_url.mjs",
            'export const b = import(new URL("../../gui/scripts/ux-checks.mjs", import.meta.url));\n',
        )
        self.write(
            "clients/nsh/transports/dyn_join.mjs",
            'const base = fileURLToPath(new URL("../../gui/packages/browser-data/", import.meta.url));\n'
            'export const c = require(join(base, "dist/index.cjs"));\n',
        )
        self.write(
            "clients/nsh/transports/dyn_unknown.mjs",
            "export const load = (p) => import(p);\n",
        )
        self.write(
            "clients/nsh/transports/dyn_chain.mjs",
            'export const reg = createRequire(import.meta.url)("../../gui/scripts/host-protocol-schema-registry.cjs");\n',
        )
        self.write(
            "clients/nsh/tests/SettingsKitDiscipline.test.ts",
            "const req = nodeMod.createRequire(abs);\nexport const extra = (target: string) => import(target);\n",
        )
        self.write(
            "clients/nsh/features/side/bad.ts",
            'import { s } from "../../../gui/packages/client/src/side-chat-session";',
        )
        self.write(
            "clients/nsh/transports/localHostTransport.ts",
            'import { readModelCatalog } from "../../gui/packages/client/src/model-catalog";\n'
            'import { extra } from "../../gui/packages/client/src/side-chat-session";\n',
        )
        self.write(
            "clients/nsh/tests/Chat.test.tsx",
            'import { readModelCatalog } from "../../gui/packages/client/src/model-catalog";',
        )
        rows = architecture.check_sources(self.root, self.manifest["rules"])
        self.assertCountEqual(
            [(r["path"], r["rule"]) for r in rows],
            [
                ("clients/nsh/transports/new.ts", "nsh-no-new-gui-runtime-imports"),
                ("clients/nsh/transports/dyn_paren.mjs", "nsh-no-new-gui-runtime-imports"),
                ("clients/nsh/transports/dyn_url.mjs", "nsh-no-new-gui-runtime-imports"),
                ("clients/nsh/transports/dyn_join.mjs", "nsh-no-new-gui-runtime-imports"),
                ("clients/nsh/transports/dyn_unknown.mjs", "nsh-no-new-gui-runtime-imports"),
                ("clients/nsh/transports/dyn_chain.mjs", "nsh-no-new-gui-runtime-imports"),
                # Both unresolved createRequire(abs) and import(target) are forbidden.
                (
                    "clients/nsh/tests/SettingsKitDiscipline.test.ts",
                    "nsh-no-new-gui-runtime-imports",
                ),
                (
                    "clients/nsh/tests/SettingsKitDiscipline.test.ts",
                    "nsh-no-new-gui-runtime-imports",
                ),
                ("clients/nsh/transports/localHostTransport.ts", "nsh-no-new-gui-runtime-imports"),
                ("clients/nsh/transports/localHostTransport.ts", "nsh-no-new-gui-runtime-imports"),
                ("clients/nsh/tests/Chat.test.tsx", "nsh-no-new-gui-runtime-imports"),
                ("clients/nsh/features/side/bad.ts", "nsh-feature-isolation"),
                ("clients/nsh/features/side/bad.ts", "nsh-no-new-gui-runtime-imports"),
            ],
        )

    def test_nsh_gui_packages_non_contract_types_and_config_or_script_refs_are_blocked(self):
        # 合法的 NSH 配置、Rust 资源名、注释、共享协议与独立审计脚本均应放行。
        self.write(
            "clients/nsh/nsh.json",
            '{"name":"NSH","icon":{"macos":"assets/icon-1024.png"}}\n',
        )
        self.write(
            "clients/nsh/package.json",
            '{"private":true,"scripts":{"lint":"node verification/style.mjs"}}\n',
        )
        self.write(
            "clients/nsh/ext/areal-nsh-native/Cargo.toml",
            '[package]\nname = "areal-nsh-native"\n# does not depend on ../gui\n',
        )
        self.write(
            "clients/nsh/ext/areal-nsh-native/src/assets.rs",
            '// unrelated clients/gui comment\npub const ENTRY: &str = "areal-gui/index.html";\n',
        )
        self.write(
            "clients/nsh/scripts/smoke.sh",
            "#!/usr/bin/env bash\n# never calls ../gui\necho $#\n",
        )
        self.write(
            "clients/nsh/verification/verify.sh",
            "#!/usr/bin/env bash\nnode ../../scripts/video-qa-runner.mts --dry-run\n",
        )
        self.write(
            "clients/nsh/app-shell/Clean.tsx",
            'import type { BrowserProviderEffective } from "../../client-ts/generated/host-protocol";\n'
            "export type P = BrowserProviderEffective;\n",
        )
        self.assertEqual(architecture.check_sources(self.root, self.manifest["rules"]), [])

        # 合成违规：GUI 包、越界相对路径、非豁免 type-only 导入及 JSON/TOML/RS/SH 违规引用必须全部失败。
        self.write(
            "clients/nsh/app-shell/BadPkg.tsx",
            'import { Button } from "@areal/ui-web";\n'
            'import { Shell } from "@areal/harness-ui";\n'
            'import type { HostClient } from "@areal/client/node";\n'
            'import type { View } from "../../gui/renderer/src/App";\n'
            'import type { GatewayControl } from "../../gui/packages/client/generated/host-protocol";\n'
            'import { leak } from "../../../gui/outside";\n',
        )
        self.write(
            "clients/nsh/package.json",
            '{"scripts":{"lint":"NODE_PATH=../gui/node_modules node verification/style.mjs"}}\n',
        )
        self.write(
            "clients/nsh/nsh.json",
            '{"icon":{"macos":"../gui/app/assets/icon-1024.png"}}\n',
        )
        self.write(
            "clients/nsh/ext/areal-nsh-native/Cargo.toml",
            '[dependencies]\nfoo = { path = "../../gui/packages/client" }\n',
        )
        self.write(
            "clients/nsh/ext/areal-nsh-native/src/leak.rs",
            'pub const BAD: &str = include_str!("../../../../gui/package.json");\n',
        )
        self.write(
            "clients/nsh/scripts/smoke.sh",
            "#!/usr/bin/env bash\n../gui/node_modules/.bin/tsc --noEmit\n",
        )
        rows = architecture.check_sources(self.root, self.manifest["rules"])
        self.assertCountEqual(
            [(r["path"], r["rule"], r["dependency"]) for r in rows],
            [
                (
                    "clients/nsh/app-shell/BadPkg.tsx",
                    "nsh-no-new-gui-runtime-imports",
                    "@areal/ui-web",
                ),
                (
                    "clients/nsh/app-shell/BadPkg.tsx",
                    "nsh-no-new-gui-runtime-imports",
                    "@areal/harness-ui",
                ),
                (
                    "clients/nsh/app-shell/BadPkg.tsx",
                    "nsh-no-new-gui-runtime-imports",
                    "@areal/client/node",
                ),
                (
                    "clients/nsh/app-shell/BadPkg.tsx",
                    "nsh-no-new-gui-runtime-imports",
                    "../../gui/renderer/src/App",
                ),
                (
                    "clients/nsh/app-shell/BadPkg.tsx",
                    "nsh-no-new-gui-runtime-imports",
                    "../../gui/packages/client/generated/host-protocol",
                ),
                (
                    "clients/nsh/app-shell/BadPkg.tsx",
                    "nsh-no-new-gui-runtime-imports",
                    "../../../gui/outside",
                ),
                ("clients/nsh/package.json", "nsh-no-gui-config-or-script-refs", "../gui"),
                ("clients/nsh/nsh.json", "nsh-no-gui-config-or-script-refs", "../gui"),
                (
                    "clients/nsh/ext/areal-nsh-native/Cargo.toml",
                    "nsh-no-gui-config-or-script-refs",
                    "../../gui",
                ),
                (
                    "clients/nsh/ext/areal-nsh-native/src/leak.rs",
                    "nsh-no-gui-config-or-script-refs",
                    "../../../../gui",
                ),
                ("clients/nsh/scripts/smoke.sh", "nsh-no-gui-config-or-script-refs", "../gui"),
            ],
        )

    def test_nsh_manifest_rejects_allowlisting_app_build_or_package_json(self):
        for forbidden in (
            "clients/nsh/package.json",
            "clients/nsh/nsh.json",
            "clients/nsh/scripts/smoke.sh",
            "clients/nsh/app-shell/AppShell.tsx",
        ):
            manifest_path = self.root / "bad-manifest.json"
            manifest_path.write_text(
                '{"schemaVersion":1,"rules":[{"id":"nsh-bad","owner":"clients/nsh",'
                '"appliesTo":["clients/nsh/**/*"],"scanExtensions":[".json",".sh"],'
                f'"allowedNonJsPaths":{{"{forbidden}":"invalid"}},'
                '"forbiddenImportSubstrings":["../gui"],"reason":"test"}]}'
            )
            with self.subTest(forbidden=forbidden), self.assertRaisesRegex(ValueError, forbidden):
                architecture.load_manifest(manifest_path)
