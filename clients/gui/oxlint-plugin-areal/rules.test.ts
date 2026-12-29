import { afterAll, describe, expect, test } from "vitest";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import {
  realpathSync,
  copyFileSync,
  mkdtempSync,
  mkdirSync,
  symlinkSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const oxlint = join(
  dirname(createRequire(require.resolve("vite-plus/package.json")).resolve("oxlint/package.json")),
  "bin/oxlint",
);
const root = fileURLToPath(new URL("../", import.meta.url));
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "areal-oxlint-")));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function lint(rule: string, source: string, filename = "fixture.tsx") {
  const config = join(scratch, ".oxlintrc.json");
  writeFileSync(
    config,
    JSON.stringify({
      jsPlugins: [{ name: "areal", specifier: resolve(root, "oxlint-plugin-areal/index.ts") }],
      categories: { correctness: "off" },
      rules: { [`areal/${rule}`]: "error" },
    }),
  );
  const file = join(scratch, filename);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, source);
  const result = spawnSync(process.execPath, [oxlint, "--config", config, file], {
    encoding: "utf8",
    // 每个样例仍由独立的 CLI 校验，只在本套测试内复用相同插件模块的编译结果。
    env: { ...process.env, NODE_COMPILE_CACHE: join(scratch, "compile-cache") },
    cwd: rule === "valid-layout-role" || rule === "no-silent-catch-fallback" ? scratch : root,
  });
  if (result.error) throw result.error;
  return { status: result.status, output: result.stdout + result.stderr };
}

describe("require-suppression-reason", () => {
  test.each([
    "// oxlint-disable-next-line no-console -- reports to the terminal\nconsole.log(1)",
    "// reason for invalid fixture\n// @ts-expect-error\nconst x: number = 'text'",
    "// @ts-ignore: external declaration is incomplete\nexternal()",
    "/* eslint-disable no-console -- command output */",
    "/* oxlint-enable no-console */",
    "// reason\n// @ts-expect-error\n// oxlint-disable-next-line no-console\nconsole.log(1)",
  ])("accepts explained suppression: %s", (source) => {
    expect(lint("require-suppression-reason", source).status).toBe(0);
  });
  test.each([
    "/* oxlint-disable no-console */",
    "/* eslint-disable no-console */",
    "// @ts-expect-error\nconst x: number = 'text'",
    "// @ts-ignore\nexternal()",
    "// reason separated by blank line\n\n// @ts-ignore\nexternal()",
    "//\n/* */\n// @ts-ignore\nexternal()",
  ])("rejects unexplained suppression: %s", (source) => {
    const result = lint("require-suppression-reason", source);
    expect(result.status).toBe(1);
    expect(result.output).toContain("areal(require-suppression-reason)");
  });
});

describe("no-raw-resize-observer", () => {
  test.each([
    "new ResizeObserver(() => {})",
    "new window.ResizeObserver(() => {})",
    "new globalThis['ResizeObserver'](() => {})",
    "new self.ResizeObserver(() => {})",
  ])("rejects %s", (source) => {
    const result = lint("no-raw-resize-observer", source);
    expect(result.status).toBe(1);
    expect(result.output).toContain("areal(no-raw-resize-observer)");
    expect(result.output).toContain("@areal/ui-web/observe-resize");
  });
  test.each(["observeResize(element, callback)", "new MutationObserver(() => {})"])(
    "accepts %s",
    (source) => {
      expect(lint("no-raw-resize-observer", source).status).toBe(0);
    },
  );
});

describe("no-smoke-transport-patch", () => {
  test.each([
    "ServiceConnection.prototype.request = async function () {};",
    "WebSocket.prototype.send = function () {};",
    'WebSocket["prototype"]["send"] = original;',
    'Object.defineProperty(WebSocket.prototype, "send", { value: replacement });',
    'const { ServiceConnection } = process.mainModule.require("./core/service-client.cjs");',
    "delete ServiceConnection.prototype.request;",
    "globalThis.WebSocket = FixtureWebSocket;",
    'window["WebSocket"] = replacement;',
    'Object.defineProperty(window, "WebSocket", { value: replacement });',
    "class FixtureSocket extends WebSocket {}",
    "const FixtureSocket = class extends globalThis.WebSocket {};",
    "window.WebSocket.prototype.send = replacement;",
  ])("rejects transport patch: %s", (source) => {
    const result = lint("no-smoke-transport-patch", source, "fixture.mjs");
    expect(result.status).toBe(1);
    expect(result.output).toContain("areal(no-smoke-transport-patch)");
  });
  test.each([
    "const original = WebSocket.prototype.send;",
    "new ServiceConnection();",
    "new window.WebSocket(url);",
    "class Request extends EventTarget {}",
    "fixture.send = replacement;",
    "globalThis.createHostTransportBarrier(match);",
  ])("allows normal use: %s", (source) => {
    expect(lint("no-smoke-transport-patch", source, "fixture.mjs").status).toBe(0);
  });
  test("the project lint configuration guards the migrated scripts", () => {
    const project = join(scratch, "smoke-config");
    mkdirSync(join(project, "scripts"), { recursive: true });
    writeFileSync(
      join(project, "package.json"),
      '{"name":"smoke-lint-fixture","private":true,"type":"module"}',
    );
    copyFileSync(join(root, "vite.config.mts"), join(project, "vite.config.mts"));
    symlinkSync(join(root, "node_modules"), join(project, "node_modules"));
    symlinkSync(join(root, "oxlint-plugin-areal"), join(project, "oxlint-plugin-areal"));
    const files = [
      "composer-files-acceptance.mjs",
      "model-selection-smoke.mjs",
      "conversation-derivation-smoke.mjs",
    ];
    for (const file of files)
      writeFileSync(join(project, "scripts", file), "WebSocket.prototype.send = replacement;\n");
    const vp = join(root, "node_modules/vite-plus/bin/vp");
    const result = spawnSync(
      process.execPath,
      [vp, "lint", ...files.map((file) => `scripts/${file}`)],
      { cwd: project, encoding: "utf8" },
    );
    expect(result.status, result.stdout + result.stderr).toBe(1);
    for (const file of files) expect(result.stdout + result.stderr).toContain(file);
    expect(result.stdout + result.stderr).toContain("no-smoke-transport-patch");
    const asyncFile = join(project, "scripts", "async-predicate.mjs");
    writeFileSync(asyncFile, "page.waitForFunction(async () => false);\n");
    const asyncResult = spawnSync(process.execPath, [vp, "lint", "scripts/async-predicate.mjs"], {
      cwd: project,
      encoding: "utf8",
    });
    expect(asyncResult.status, asyncResult.stdout + asyncResult.stderr).toBe(1);
    expect(asyncResult.stdout + asyncResult.stderr).toContain("no-async-wait-for-function");
  });
});

describe("no-async-wait-for-function", () => {
  test.each([
    "page.waitForFunction(async () => false);",
    "page['waitForFunction'](async function () { return false; });",
  ])("rejects async polling predicate: %s", (source) => {
    const result = lint("no-async-wait-for-function", source, "fixture.mjs");
    expect(result.status).toBe(1);
    expect(result.output).toContain("areal(no-async-wait-for-function)");
  });
  test.each([
    "page.waitForFunction(() => document.readyState === 'complete');",
    "page.evaluate(async () => false);",
    "const text = 'page.waitForFunction(async () => false)';",
  ])("allows other expressions: %s", (source) => {
    expect(lint("no-async-wait-for-function", source, "fixture.mjs").status).toBe(0);
  });
});

describe("no-raw-disclosure", () => {
  test.each([
    "const a = <details><summary>Runs</summary></details>;",
    "const a = <summary>Runs</summary>;",
    'import { Collapsible } from "@base-ui/react/collapsible";',
  ])("rejects %s", (source) => {
    const result = lint("no-raw-disclosure", source);
    expect(result.status).toBe(1);
    expect(result.output).toContain("areal(no-raw-disclosure)");
    expect(result.output).toContain("R-CHECK-019");
  });
  test.each([
    'const a = <Disclosure variant="text-action" title="Advanced">x</Disclosure>;',
    'const a = <Disclosure label="Worked">x</Disclosure>;',
    'import { Disclosure } from "@areal/ui-web";',
  ])("accepts %s", (source) => {
    expect(lint("no-raw-disclosure", source).status).toBe(0);
  });
});

describe("no-native-title", () => {
  test.each([
    'const a = <span title="Path">x</span>;',
    "const a = <button title={label}>x</button>;",
    'const a = <svg><g title="x" /></svg>;',
  ])("rejects %s", (source) => {
    const result = lint("no-native-title", source);
    expect(result.status).toBe(1);
    expect(result.output).toContain("R-CHECK-021");
  });
  test.each([
    'const a = <TitleTooltip title="Path"><span>x</span></TitleTooltip>;',
    'const a = <Button title="Stop">x</Button>;',
    'const a = <iframe title="Preview" src="a.html" />;',
    "const a = <svg><title>Logo</title></svg>;",
  ])("accepts %s", (source) => {
    expect(lint("no-native-title", source).status).toBe(0);
  });
});

describe("no-transition-all", () => {
  test.each([
    'const a = <div className="font-medium transition-all" />;',
    'const a = cn("transition-all duration-150", b);',
    "const a = `hover:bg-muted transition-all ${b}`;",
    'const a = "motion-safe:transition-all";',
  ])("rejects %s", (source) => {
    const result = lint("no-transition-all", source);
    expect(result.status).toBe(1);
    expect(result.output).toContain("R-CHECK-021");
  });
  test.each([
    'const a = <div className="transition-colors" />;',
    'const a = "transition-[color,background-color]";',
    "// transition-all would animate layout\nconst a = 1;",
  ])("accepts %s", (source) => {
    expect(lint("no-transition-all", source).status).toBe(0);
  });
});

describe("no-renderer-desktop-bridge", () => {
  const rendererFile = "clients/gui/renderer/src/Feature.tsx";
  test.each([
    'import type { DesktopBridge } from "@areal/workbench/desktop-contract";',
    'import { validateCommand } from "@areal/workbench/desktop-contract";',
    'import { readSnapShot } from "@areal/workbench/desktop-contract/snapshots";',
    'export type { PreviewRequest } from "@areal/workbench/desktop-contract";',
    'export * from "@areal/workbench/desktop-contract/conversation";',
    'const contract = import("@areal/workbench/desktop-contract");',
    'type Request = import("@areal/workbench/desktop-contract/conversation").Request;',
    'import contract = require("@areal/workbench/desktop-contract");',
    'const contract = require("../../packages/workbench/client/desktop-contract.ts");',
    'import type { Request } from "../../packages/workbench/client/desktop-contract.js";',
    'import { validateCommand } from "@areal/workbench/desktop-contract/transport";',
    'export * from "@areal/workbench/desktop-contract/transport";',
    'const projection = import("@areal/workbench/desktop-contract/transport");',
    'const projection = require("../../packages/workbench/client/desktop-contract.ts");',
    'arealDesktop.command("stop");',
    "const bridge = arealDesktop;",
    "const bridge = { arealDesktop };",
    "arealHost.connect();",
    "typeof arealDesktop;",
    'window.arealDesktop.command("stop");',
    'window["arealDesktop"].command("stop");',
    'window[`arealDesktop`].command("stop");',
    "(window as unknown as { arealDesktop: unknown }).arealDesktop;",
    "globalThis.window.arealDesktop;",
    'globalThis["arealDesktop"];',
    "const { arealDesktop: bridge } = window;",
    'const { ["arealDesktop"]: bridge } = window;',
    "const nativeWindow = window; nativeWindow.arealDesktop;",
    "const { window: nativeWindow } = globalThis; nativeWindow.arealDesktop;",
    'let nativeWindow; nativeWindow = window; nativeWindow["arealDesktop"];',
    "const nativeWindow = window; const { arealDesktop: bridge } = nativeWindow;",
    "window.arealHost;",
    'window["arealHost"];',
    'const key = "arealDesktop"; window[key];',
    'const key = "arealDesktop"; const { [key]: bridge } = window;',
    'const contractPath = "@areal/workbench/desktop-contract"; import(contractPath);',
    "window?.arealDesktop;",
    "(globalThis.window!).arealDesktop;",
  ])("rejects renderer boundary violation: %s", (source) => {
    const result = lint("no-renderer-desktop-bridge", source, rendererFile);
    expect(result.status).toBe(1);
    expect(result.output).toContain("areal(no-renderer-desktop-bridge)");
    expect(result.output).toContain("PlatformServices from services.ts");
    expect(result.output).not.toContain("A0:");
  });
  test.each([
    'import type { PlatformServices } from "./services.js";',
    'import { modelUsage } from "./services.js";',
    'window.addEventListener("pagehide", close);',
    'const settings = { arealDesktop: "label" }; settings.arealDesktop;',
    "const { arealDesktop } = settings;",
    "const arealDesktop = { command() {} }; arealDesktop.command();",
    "function f(arealHost: { connect(): void }) { arealHost.connect(); }",
    "type Settings = { arealDesktop: string };",
    "function f(window: { arealDesktop: string }) { return window.arealDesktop; }",
    "const nativeWindow = window; function f(nativeWindow: { arealDesktop: string }) { return nativeWindow.arealDesktop; }",

    "// window.arealDesktop is owned by the platform adapter",
  ])("accepts renderer code: %s", (source) => {
    expect(lint("no-renderer-desktop-bridge", source, rendererFile).status).toBe(0);
  });
  test.each([
    "clients/gui/renderer/src/desktop-services.ts",
    "clients/gui/app/src/core/preload.cjs",
    "clients/gui/packages/workbench/client/desktop-contract.ts",
  ])("accepts platform boundary or non-renderer file: %s", (filename) => {
    const result = lint(
      "no-renderer-desktop-bridge",
      'const contract = require("@areal/workbench/desktop-contract"); window.arealDesktop;',
      filename,
    );
    expect(result.status).toBe(0);
  });
  test.each([
    {
      filename: "clients/gui/renderer/src/desktop-response.ts",
      source: 'import { desktopError } from "@areal/workbench/desktop-contract/transport";',
    },
    {
      filename: "clients/gui/renderer/src/host-services.ts",
      source:
        'import { readObservationResult } from "@areal/workbench/desktop-contract/conversation-history";',
    },
  ])("allows decoding contracts but not preload access in $filename", ({ filename, source }) => {
    expect(lint("no-renderer-desktop-bridge", source, filename).status).toBe(0);
    for (const preload of ["window.arealDesktop;", "window.arealHost;"]) {
      const result = lint("no-renderer-desktop-bridge", preload, filename);
      expect(result.status).toBe(1);
      expect(result.output).toContain("areal(no-renderer-desktop-bridge)");
    }
  });
  test.each([
    "clients/gui/renderer/src/settings/host-services.ts",
    "clients/gui/renderer/src/host-services.tsx",
    "clients/gui/renderer/src/host-services-helper.ts",
  ])("rejects contract decoding in a lookalike Host adapter: %s", (filename) => {
    const result = lint(
      "no-renderer-desktop-bridge",
      'import { readObservationResult } from "@areal/workbench/desktop-contract/conversation-history";',
      filename,
    );
    expect(result.status).toBe(1);
    expect(result.output).toContain("areal(no-renderer-desktop-bridge)");
  });
  test.each([
    "clients/gui/renderer/src/settings/desktop-services.ts",
    "clients/gui/renderer/src/desktop-services.tsx",
    "clients/gui/renderer/src/desktop-services-helper.ts",
    "clients/gui/renderer/src/services.ts",
  ])("does not allow a lookalike adapter path: %s", (filename) => {
    const result = lint("no-renderer-desktop-bridge", "window.arealDesktop;", filename);
    expect(result.status).toBe(1);
    expect(result.output).toContain("areal(no-renderer-desktop-bridge)");
  });
  test.each([
    "clients/gui/packages/ui-web/src/Feature.tsx",
    "clients/gui/packages/remote/src/feature.mjs",
    "clients/gui/packages/remote-client/src/feature.mjs",
    "clients/gui/packages/app/src/Feature.tsx",
    "clients/gui/packages/client/src/feature.ts",
    "clients/gui/packages/ui-web/src/desktop-services.ts",
  ])("guards shared interface code: %s", (filename) => {
    for (const source of [
      "window.arealDesktop;",
      "arealHost.connect();",
      'import { validateCommand } from "@areal/workbench/desktop-contract";',
      'import { validateCommand } from "@areal/workbench/desktop-contract/transport";',
    ]) {
      const result = lint("no-renderer-desktop-bridge", source, filename);
      expect(result.status, result.output).toBe(1);
      expect(result.output).toContain("areal(no-renderer-desktop-bridge)");
    }
  });
  test.each([
    "clients/gui/renderer/src/Feature.test.tsx",
    "clients/gui/renderer/src/Feature.spec.ts",
    "clients/gui/packages/ui-web/src/Feature.test.tsx",
    "clients/gui/packages/remote/src/feature.test.mjs",
  ])("allows bridge mocks in test files: %s", (filename) => {
    expect(
      lint(
        "no-renderer-desktop-bridge",
        "window.arealDesktop = {}; window.arealHost = {};",
        filename,
      ).status,
    ).toBe(0);
  });
  test.each([
    "window.arealDesktop;",
    'import type { DesktopBridge } from "@areal/workbench/desktop-contract";',
    'import { validateCommand } from "@areal/workbench/desktop-contract/transport";',
    "window.arealDesktop ||= {};",
  ])("rejects boundary violations in test files: %s", (source) => {
    const result = lint(
      "no-renderer-desktop-bridge",
      source,
      "clients/gui/renderer/src/Feature.test.tsx",
    );
    expect(result.status, result.output).toBe(1);
  });
  test("rejects bridge writes in production", () => {
    expect(
      lint("no-renderer-desktop-bridge", "window.arealDesktop = {};", rendererFile).status,
    ).toBe(1);
  });
  test("a production helper does not inherit the test-file exception", () => {
    const result = lint(
      "no-renderer-desktop-bridge",
      "window.arealDesktop;",
      "clients/gui/renderer/src/bridge.test-helper.ts",
    );
    expect(result.status).toBe(1);
  });
});

describe("no-restyle", () => {
  const header =
    'import { Button, DialogContent } from "@areal/ui-web";\nimport { ChevronIcon } from "@areal/ui-web/icons";\n';
  test.each([
    '<Button variant="ghost" />',
    '<Button className="w-full sm:max-w-md flex-1" />',
    "<Button className={cn('mt-2', open && 'hidden')} />",
    '<Button className={open ? undefined : "ml-auto"} />',
    '<Button className="absolute top-1/2 right-1.5 -translate-y-1/2 pointer-events-auto truncate" />',
    '<ChevronIcon className="text-muted size-3" />',
    '<button className="text-red-500" style={{ color: "red" }} />',
  ])("accepts %s", (jsx) => {
    expect(lint("no-restyle", `${header}export const A = () => ${jsx};`).status).toBe(0);
  });
  test.each([
    '<Button className="rounded-full px-2" />',
    '<Button className="composer-primary-action" />',
    "<Button className={classes} />",
    "<DialogContent style={{ width: 400 }} />",
  ])("rejects %s", (jsx) => {
    const result = lint("no-restyle", `${header}export const A = () => ${jsx};`);
    expect(result.status).toBe(1);
    expect(result.output).toContain("R-CHECK-022");
  });
  test("tracks web and composition imports", () => {
    const packageHeader =
      'import { Button } from "@areal/ui-web";\nimport { DialogContent } from "@areal/harness-ui/compositions";\n';
    expect(
      lint("no-restyle", `${packageHeader}export const A = () => <Button className="w-full" />;`)
        .status,
    ).toBe(0);
    const badButton = lint(
      "no-restyle",
      `${packageHeader}export const A = () => <Button className="icon-button" />;`,
    );
    expect(badButton.status).toBe(1);
    expect(badButton.output).toContain("R-CHECK-022");
    const badDialog = lint(
      "no-restyle",
      `${packageHeader}export const A = () => <DialogContent className="custom-dialog" />;`,
    );
    expect(badDialog.status).toBe(1);
    expect(badDialog.output).toContain("R-CHECK-022");
  });
});

describe("no-unchecked-array-method", () => {
  test("project check reports array risk but rejects other lint and formatting failures", () => {
    const project = join(scratch, "array-method-config");
    mkdirSync(join(project, "renderer/src"), { recursive: true });
    writeFileSync(join(project, "package.json"), '{"private":true,"type":"module"}');
    copyFileSync(join(root, "vite.config.mts"), join(project, "vite.config.mts"));
    symlinkSync(join(root, "node_modules"), join(project, "node_modules"));
    symlinkSync(join(root, "oxlint-plugin-areal"), join(project, "oxlint-plugin-areal"));
    writeFileSync(
      join(project, "renderer/src/fixture.ts"),
      "export function view(item: Data) {\n  return (item.input ?? []).filter(Boolean);\n}\n",
    );
    const result = spawnSync(
      process.execPath,
      [join(root, "node_modules/vite-plus/bin/vp"), "check", "renderer/src/fixture.ts"],
      { cwd: project, encoding: "utf8" },
    );
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout + result.stderr).toContain("areal(no-unchecked-array-method)");
    for (const [source, diagnostic] of [
      ["const unused = 1;\nexport {};\n", "no-unused-vars"],
      ["export const value=1", "format"],
    ]) {
      writeFileSync(join(project, "renderer/src/fixture.ts"), source);
      const rejected = spawnSync(
        process.execPath,
        [join(root, "node_modules/vite-plus/bin/vp"), "check", "renderer/src/fixture.ts"],
        { cwd: project, encoding: "utf8" },
      );
      expect(rejected.status, rejected.stdout + rejected.stderr).not.toBe(0);
      expect((rejected.stdout + rejected.stderr).toLowerCase()).toContain(diagnostic);
    }
  });

  test.each([
    "function view(item: Data) { return (item.input ?? []).filter(Boolean); }",
    "function view(item: any) { return item.input.map(render); }",
    "function view(item: Data) { return item.input?.some(test); }",
    "function view(item: Data) { return item.input['every'](test); }",
    "function view(item: Data) { const input = item.input; return input.find(test); }",
    "const value: any = external; value.reduce(sum);",
    "(external as any).flatMap(render);",
    "function view(item: Data | undefined) { return item?.input.map(render); }",
    "function view(item: Data) { if (Array.isArray(item.other)) return item.input.map(render); }",
    "function view(item: Data) { if (Array.isArray(item.input)) {} else return item.input.map(render); }",
    "function view(item: Data, Array: any) { if (Array.isArray(item.input)) return item.input.map(render); }",
  ])("rejects unchecked collection: %s", (source) => {
    const result = lint("no-unchecked-array-method", source);
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain("areal(no-unchecked-array-method)");
  });
  test.each([
    "function view(items: Item[] | undefined) { return (items ?? []).map(render); }",
    "function view(items: Array<Item>) { return items.filter(test); }",
    "function view(item: Data) { return (Array.isArray(item.input) ? item.input : []).map(render); }",
    "function view(item: Data) { if (Array.isArray(item.input)) return item.input.map(render); }",
    "function view(item: Data) { return Array.isArray(item.input) && item.input.map(render); }",
    "function view(item: Data) { return parsedItems(item.input).map(render); }",
    "function view(item: Data) { return item.title.trim(); }",
    "function view(item: Data[]) { return item.map(render); }",
    "function outer(item: Data) { function inner(item: Item[]) { return item.map(render); } }",
  ])("accepts typed or checked collection: %s", (source) => {
    const result = lint("no-unchecked-array-method", source);
    expect(result.status, result.output).toBe(0);
  });
});

describe("no-silent-idb-tx-abort", () => {
  test.each([
    'new Promise<void>((resolve) => { const tx = db.transaction("s", "readwrite"); tx.objectStore("s").delete(k); tx.onabort = () => resolve(); });',
    'new Promise<void>((resolve) => { const tx = db.transaction("s", "readwrite"); tx.objectStore("s").put(v, k); tx.onerror = () => { resolve(); }; });',
    'new Promise<void>((resolve) => { const tx = db.transaction("s", "readwrite"); tx.objectStore("s").clear(); tx.onerror = tx.onabort = () => resolve(); });',
  ])("rejects silent mutating IDB abort/error resolve: %s", (source) => {
    const result = lint("no-silent-idb-tx-abort", source, "fixture.ts");
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain("areal(no-silent-idb-tx-abort)");
  });

  test.each([
    'new Promise<boolean>((resolve) => { const tx = db.transaction("s", "readwrite"); tx.objectStore("s").delete(k); tx.oncomplete = () => resolve(true); tx.onabort = () => resolve(false); tx.onerror = () => resolve(false); });',
    'new Promise<void>((resolve, reject) => { const tx = db.transaction("s", "readwrite"); tx.objectStore("s").put(v, k); tx.oncomplete = () => resolve(); tx.onabort = tx.onerror = () => reject(tx.error); });',
    'new Promise<void>((resolve) => { const tx = db.transaction("s", "readonly"); tx.objectStore("s").get(k); tx.oncomplete = () => resolve(); tx.onabort = () => resolve(); tx.onerror = () => resolve(); });',
    "new Promise<void>((resolve) => { socket.onerror = () => resolve(); });",
  ])("accepts explicit failure or readonly IDB handler: %s", (source) => {
    const result = lint("no-silent-idb-tx-abort", source, "fixture.ts");
    expect(result.status, result.output).toBe(0);
  });
});

describe("no-functional-error-boundary", () => {
  test.each([
    "function LexicalErrorBoundary({ children }: { children: any }) { return <>{children}</>; }",
    "export const PanelErrorBoundary = ({ children }: { children: any }) => <div>{children}</div>;",
    "const MemoErrorBoundary = React.memo(function ({ children }: { children: any }) { return <>{children}</>; });",
    "function RecursiveErrorBoundary({ children }: { children: any }) { return <RecursiveErrorBoundary>{children}</RecursiveErrorBoundary>; }",
  ])("rejects functional ErrorBoundary shell: %s", (source) => {
    const result = lint("no-functional-error-boundary", source, "fixture.tsx");
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain("areal(no-functional-error-boundary)");
  });

  test.each([
    "class AppErrorBoundary extends React.Component { render() { return this.props.children; } }",
    "function LexicalErrorBoundary({ children }: { children: any }) { return <ErrorBoundary>{children}</ErrorBoundary>; }",
    "const PanelErrorBoundary = ({ children }: { children: any }) => <Resilience.ErrorBoundary>{children}</Resilience.ErrorBoundary>;",
    "function ErrorFallback({ message }: { message: string }) { return <div>{message}</div>; }",
  ])("accepts class ErrorBoundary or delegating wrapper: %s", (source) => {
    const result = lint("no-functional-error-boundary", source, "fixture.tsx");
    expect(result.status, result.output).toBe(0);
  });
});

describe("no-raw-timer", () => {
  test.each([
    "setTimeout(() => {}, 100)",
    "window.setTimeout(() => {}, 100)",
    'globalThis["setInterval"](() => {}, 1000)',
    "self.requestIdleCallback(() => {})",
    'window["requestIdleCallback"](() => {})',
  ])("rejects raw timer call: %s", (source) => {
    const result = lint("no-raw-timer", source, "fixture.tsx");
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain("areal(no-raw-timer)");
    expect(result.output).toContain("scheduleIdleTask");
  });

  test.each([
    "scheduleIdleTask(() => {})",
    "usePolling(async () => {}, { intervalMs: 2000 })",
    "useTransientFlag(1500)",
    "clock.setTimeout(() => {}, 100)",
    "clearTimeout(timer)",
  ])("accepts managed primitive or non-global method: %s", (source) => {
    const result = lint("no-raw-timer", source, "fixture.tsx");
    expect(result.status, result.output).toBe(0);
  });

  test("project vite.config.mts blocks raw timers in new renderer files while allowing primitives", () => {
    const project = join(scratch, "raw-timer-config");
    mkdirSync(join(project, "renderer/src/lib"), { recursive: true });
    writeFileSync(
      join(project, "package.json"),
      '{"name":"raw-timer-fixture","private":true,"type":"module"}',
    );
    copyFileSync(join(root, "vite.config.mts"), join(project, "vite.config.mts"));
    symlinkSync(join(root, "node_modules"), join(project, "node_modules"));
    symlinkSync(join(root, "oxlint-plugin-areal"), join(project, "oxlint-plugin-areal"));

    writeFileSync(
      join(project, "renderer/src/NewFeature.tsx"),
      "window.setTimeout(() => {}, 150);\n",
    );
    writeFileSync(
      join(project, "renderer/src/lib/scheduleIdle.ts"),
      "export const t = () => setTimeout(() => {}, 150);\n",
    );

    const rejected = spawnSync(
      process.execPath,
      [join(root, "node_modules/vite-plus/bin/vp"), "check", "renderer/src/NewFeature.tsx"],
      { cwd: project, encoding: "utf8" },
    );
    expect(rejected.status, rejected.stdout + rejected.stderr).not.toBe(0);
    expect(rejected.stdout + rejected.stderr).toContain("areal(no-raw-timer)");

    const allowed = spawnSync(
      process.execPath,
      [join(root, "node_modules/vite-plus/bin/vp"), "check", "renderer/src/lib/scheduleIdle.ts"],
      { cwd: project, encoding: "utf8" },
    );
    expect(allowed.status, allowed.stdout + allowed.stderr).toBe(0);
  });
});

describe("no-smoke-exports-scrape", () => {
  test.each([
    "createServer({ optimizeDeps: { include: Object.keys(workbench.exports).map((p) => p) } });",
    "createServer({ optimizeDeps: { include: Object.entries(pkg.exports).filter(Boolean).map(([k]) => k) } });",
    "createServer({ optimizeDeps: { include: ['@areal/workbench/history-projection', ...Object.keys(require('../packages/workbench/package.json').exports)] } });",
    "createServer({ optimizeDeps: { include: Object.keys(JSON.parse(raw).exports) } });",
    "const deps = Object.keys(workbench.exports).map((p) => p); createServer({ optimizeDeps: { include: deps } });",
    "const { exports: pkgExports } = workbench; createServer({ optimizeDeps: { include: Object.values(pkgExports) } });",
  ])("rejects package exports scrape in optimizeDeps: %s", (source) => {
    const result = lint("no-smoke-exports-scrape", source, "scripts/sample-smoke.mjs");
    expect(result.status).toBe(1);
    expect(result.output).toContain("areal(no-smoke-exports-scrape)");
    expect(result.output).toContain("vite-smoke-server.mjs");
  });

  test.each([
    'createServer({ optimizeDeps: { include: ["@areal/workbench/history-projection"] } });',
    "createRendererSmokeServer({ entry: 'test-fixtures/reading-checkpoint.tsx' });",
    "const keys = Object.keys(workbench.exports); console.log(keys.length);",
  ])("accepts explicit optimizeDeps or non-optimizeDeps reads: %s", (source) => {
    expect(lint("no-smoke-exports-scrape", source, "scripts/sample-smoke.mjs").status).toBe(0);
  });

  test("project vite.config.mts enforces rule on scripts and passes on vite-smoke-server.mjs", () => {
    const vp = join(root, "node_modules/vite-plus/bin/vp");
    const helperCheck = spawnSync(
      process.execPath,
      [vp, "lint", "scripts/support/vite-smoke-server.mjs"],
      { cwd: root, encoding: "utf8" },
    );
    expect(helperCheck.status, helperCheck.stdout + helperCheck.stderr).toBe(0);

    const project = join(scratch, "exports-scrape-config");
    mkdirSync(join(project, "scripts"), { recursive: true });
    writeFileSync(
      join(project, "package.json"),
      '{"name":"exports-scrape-fixture","private":true,"type":"module"}',
    );
    copyFileSync(join(root, "vite.config.mts"), join(project, "vite.config.mts"));
    symlinkSync(join(root, "node_modules"), join(project, "node_modules"));
    symlinkSync(join(root, "oxlint-plugin-areal"), join(project, "oxlint-plugin-areal"));
    writeFileSync(
      join(project, "scripts/bad-smoke.mjs"),
      "export const config = { optimizeDeps: { include: Object.keys(pkg.exports) } };\n",
    );
    const rejected = spawnSync(process.execPath, [vp, "lint", "scripts/bad-smoke.mjs"], {
      cwd: project,
      encoding: "utf8",
    });
    expect(rejected.status, rejected.stdout + rejected.stderr).toBe(1);
    expect(rejected.stdout + rejected.stderr).toContain("no-smoke-exports-scrape");
  });
});

describe("no-direct-vite-smoke-server", () => {
  test.each([
    'import { createServer } from "vite";',
    'import { createServer } from "vite-plus";',
    'import { createServer as startVite, transformWithOxc } from "vite-plus";',
    'import * as vite from "vite-plus"; vite.createServer({});',
    'const { createServer } = require("vite");',
    'const { createServer } = await import("vite-plus");',
    'const { createServer } = await import(pathToFileURL(rendererRequire.resolve("vite")).href);',
  ])("rejects direct vite createServer imports in scripts: %s", (source) => {
    const result = lint("no-direct-vite-smoke-server", source, "scripts/sample-smoke.mjs");
    expect(result.status).toBe(1);
    expect(result.output).toContain("areal(no-direct-vite-smoke-server)");
    expect(result.output).toContain("createRendererSmokeServer");
  });

  test.each([
    'import { createServer } from "node:http";',
    'import { createServer } from "node:net";',
    'import { build, transformWithOxc } from "vite-plus";',
    'import { createRendererSmokeServer } from "./support/vite-smoke-server.mjs";',
  ])("accepts non-vite createServer or shared smoke helper: %s", (source) => {
    expect(lint("no-direct-vite-smoke-server", source, "scripts/sample-smoke.mjs").status).toBe(0);
  });

  test("project vite.config.mts enforces rule on scripts and exempts vite-smoke-server.mjs", () => {
    const vp = join(root, "node_modules/vite-plus/bin/vp");
    const helperCheck = spawnSync(
      process.execPath,
      [vp, "lint", "scripts/support/vite-smoke-server.mjs"],
      { cwd: root, encoding: "utf8" },
    );
    expect(helperCheck.status, helperCheck.stdout + helperCheck.stderr).toBe(0);

    const project = join(scratch, "direct-vite-server-config");
    mkdirSync(join(project, "scripts"), { recursive: true });
    writeFileSync(
      join(project, "package.json"),
      '{"name":"direct-vite-fixture","private":true,"type":"module"}',
    );
    copyFileSync(join(root, "vite.config.mts"), join(project, "vite.config.mts"));
    symlinkSync(join(root, "node_modules"), join(project, "node_modules"));
    symlinkSync(join(root, "oxlint-plugin-areal"), join(project, "oxlint-plugin-areal"));
    writeFileSync(
      join(project, "scripts/bad-vite-smoke.mjs"),
      'import { createServer } from "vite-plus";\nexport const server = createServer({});\n',
    );
    const rejected = spawnSync(process.execPath, [vp, "lint", "scripts/bad-vite-smoke.mjs"], {
      cwd: project,
      encoding: "utf8",
    });
    expect(rejected.status, rejected.stdout + rejected.stderr).toBe(1);
    expect(rejected.stdout + rejected.stderr).toContain("no-direct-vite-smoke-server");
    expect(rejected.stdout + rejected.stderr).toContain("createRendererSmokeServer");
  });
});

describe("no-disabled-test", () => {
  const rule = "no-disabled-test";
  test.each([
    'import { test } from "vitest"; test.skip("lost", () => {});',
    'import { it as check } from "node:test"; check.only("single", () => {});',
    'import run from "node:test"; run["skip"]("lost", () => {});',
    'import * as v from "vitest"; v.describe.only("single", () => {});',
    'import { describe } from "vitest"; describe.skip("lost", () => {});',
  ])("blocks imported test filters: %s", (source) => {
    const result = lint(rule, source, "suite.spec.ts");
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain("areal(no-disabled-test)");
  });

  test.each([
    [
      'import { test } from "vitest"; // test.only()\n test.skipIf(!ok)("test.skip()", fn)',
      "a.test.ts",
    ],
    [
      'import test from "node:test"; test("a", {skip: process.platform !== "darwin"}, fn)',
      "b.test.mjs",
    ],
    ['import { it } from "vitest"; function f(it) { it.skip() } shop.it.only()', "c.spec.js"],
    ['import { test } from "./business"; test.only()', "d.spec.ts"],
    ['import { test } from "vitest"; test.only()', "vendor/example.test.ts"],
    ['import { test } from "vitest"; test.only()', "ordinary.ts"],
  ])("allows unrelated calls and conditional skips: %s", (source, file) => {
    const result = lint(rule, source, file);
    expect(result.status, result.output).toBe(0);
  });

  const path = "scripts/reading-stream-p0.test.mjs";
  const scenario = (id: string, assertion: string) =>
    `test("P0-${id} (order)", async () => { const probe = await stopFrameProbe(page); ${assertion} });`;
  const imports =
    'import { test } from "node:test"; import { assertHoldingDriftContract as hold } from "./support/reading-frame-probe.mjs";';
  const a = scenario("A", 'hold(probe, "P0-A")');
  const b = scenario("B", 'hold(probe, "P0-B")');
  test("keeps both direct default drift contracts", () => {
    const result = lint(rule, imports + a + b, path);
    expect(result.status, result.output).toBe(0);
  });
  test.each([
    a,
    b,
    a + scenario("B", '// hold(probe,"P0-B")\n'),
    scenario("A", 'hold(probe, "P0-A", { maxDriftPx: 4 })') + b,
    a + scenario("B", 'if (false) hold(probe, "P0-B")'),
    a + scenario("B", 'hold(other, "P0-B")'),
    a + scenario("B", 'hold(probe, ...["P0-B", {maxDriftPx: 4}])'),
  ])("requires each scenario's measured probe: %s", (body) => {
    const result = lint(rule, imports + body, path);
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain("areal(no-disabled-test)");
  });
});

describe("no-raw-chromium-launch", () => {
  test.each([
    "chromium.launch()",
    "playwright.chromium.launchServer()",
    "playwright['chromium']['launchPersistentContext']('/tmp')",
    "import { chromium as c } from 'playwright-core'; c.launch()",
    "const { chromium: c } = require('playwright-core'); c?.launch()",
    "const { launch } = chromium; launch()",
    "const c = playwright.chromium; c.launch()",
    "const { chromium: c = fallback } = playwright; c.launch()",
    "const { chromium: { launchServer: start } } = playwright; start()",
    "const { chromium: { launch: start } = fallback } = playwright; start()",
    "let c; c = playwright.chromium; c.launchPersistentContext(dir)",
    "let c; ({ chromium: c } = playwright); c.launchServer()",
    "const { c = playwright.chromium } = opts; c.launch()",
    "(playwright.chromium satisfies BrowserType).launch()",
    "(<BrowserType>chromium).launchServer()",
  ])("rejects %s", (source) => {
    const result = lint("no-raw-chromium-launch", source, "scripts/support/sample.ts");
    expect(result.status).toBe(1);
    expect(result.output).toContain("areal(no-raw-chromium-launch)");
  });
  test("preserves connection and unrelated launch APIs", () => {
    expect(
      lint(
        "no-raw-chromium-launch",
        "launchTestChromium(); playwright.chromium.connect(url); electron.launch()",
      ).status,
    ).toBe(0);
  });
  test.each(["ux-journeys.mjs", "ui-audit-probe.mjs"])(
    "rejects even the first raw launch in %s",
    (file) => {
      const check = (src: string) => lint("no-raw-chromium-launch", src, "scripts/" + file).status;
      expect(check("launchTestChromium()")).toBe(0);
      expect(check("chromium.launch()")).toBe(1);
      expect(check("chromium.launchServer()")).toBe(1);
      expect(check("chromium.launchPersistentContext(dir)")).toBe(1);
      expect(check("chromium.launch(); chromium.launch()")).toBe(1);
    },
  );
});

describe("valid-layout-role", () => {
  const check = (source: string, path = "packages/ui-web/src/button.tsx") =>
    lint("valid-layout-role", source, path);
  test.each(["skip", "ignore", "exempt", "other"])("rejects %s", (value) => {
    expect(check(`<div data-layout-role="${value}" />`).status).toBe(1);
  });
  test.each([
    "<div data-layout-role={role} />",
    '<div data-layout-role={ok ? "fade-mask" : undefined} />',
    "<div data-layout-role />",
    '<div {...{"data-layout-role": role}} />',
    'root.setAttribute("data-layout-role", role)',
    "root.dataset.layoutRole = role",
    'root.dataset["layoutRole"] = "skip"',
    'root["dataset"][`layoutRole`] = "fade-mask"',
    'root["setAttribute"]("data-layout-role", "skip")',
    'root.setAttribute(`data-layout-role`, "skip")',
    'root[`setAttributeNS`](null, "data-layout-role", role)',
    '<div {...{[`data-layout-role`]: "skip"}} />',
  ])("rejects dynamic %s", (src) => {
    expect(check(src).output).toContain("areal(valid-layout-role)");
  });
  test("limits owners to shared components and exact shell paths", () => {
    const src = '<div data-layout-role="fade-mask" />';
    expect(check(src).status).toBe(0);
    const computed = 'root["setAttributeNS"](null, `data-layout-role`, "fade-mask")';
    expect(check(computed).status).toBe(0);
    expect(check(computed, "renderer/src/view.tsx").status).toBe(1);
    expect(check(src, "renderer/src/app-shell/SidePane.tsx").status).toBe(0);
    for (const path of [
      "renderer/src/SidePane.tsx",
      "renderer/src/nested/packages/ui-web/src/view.tsx",
      "packages/other/src/view.tsx",
      "docs/packages/ui-web/src/view.tsx",
      "view.tsx",
    ])
      expect(check(src, path).status).toBe(1);
  });
});

describe("no-silent-catch-fallback", () => {
  const rule = "no-silent-catch-fallback";
  test.each([
    "void 0",
    "``",
    "null",
    "[]",
    "undefined",
    "({})",
    "false",
    '""',
    "{}",
    "null as unknown",
    "{ return []; }",
  ])("rejects %s", (body) => {
    const result = lint(rule, `load().catch(() => ${body})`);
    expect(result.status).toBe(1);
    expect(result.output).toContain("areal(no-silent-catch-fallback)");
    expect(result.output).toContain("Propagate the error");
  });
  test.each([
    "load().catch(error => { throw error; })",
    "load().catch(error => { recordDiagnostic(error); return null; })",
    "load().catch(error => ({error}))",
    "load().then(() => null)",
  ])("accepts %s", (source) => {
    expect(lint(rule, source).status).toBe(0);
  });
  test.each(["try { load(); } catch {}", "try { load(); } catch (error) { /* ignored */ }"])(
    "rejects empty handlers %s",
    (source) => {
      const result = lint(rule, source, "renderer/src/settings/Example.tsx");
      expect(result.status).toBe(1);
      expect(result.output).toContain("areal(no-silent-catch-fallback)");
    },
  );
  test.each([
    "settings/WorktreesSettings.tsx",
    "settings/HostServiceSettings.tsx",
    "settings/MobileSettings.tsx",
    "settings/MobileDevices.tsx",
    "settings/ScopedSettingsWorkspace.tsx",
    "settings/plugin-center/usePluginCatalog.ts",
    "ScheduledTasks.tsx",
    "ScheduledTaskEditDialog.tsx",
    "UpdateIndicator.tsx",
  ])("keeps %s free of both kinds of silent handler", (file) => {
    const result = lint(
      rule,
      "load().catch(() => {}); try { save(); } catch {}",
      "renderer/src/" + file,
    );
    expect(result.status).toBe(1);
    expect(result.output).toContain("silently convert a rejection");
    expect(result.output).toContain("silently ignore an exception");
  });
  test.each(["null", "false", "[]", "undefined", "", "{}", "void 0", "null as unknown"])(
    "rejects silent catch return %s",
    (fallback) => {
      const result = lint(
        rule,
        `function read() {try {load();} catch {return ${fallback};}}`,
        "renderer/src/settings/Example.tsx",
      );
      expect(result.status).toBe(1);
      expect(result.output).toContain("silently ignore an exception");
    },
  );
  test("tightens a baseline when old fallbacks are removed", () => {
    const result = lint(
      rule,
      "const value = Promise.resolve(1);",
      "renderer/src/terminal/TerminalPane.tsx",
    );
    expect(result.status).toBe(1);
    expect(result.output).toContain(
      "Baseline count for renderer/src/terminal/TerminalPane.tsx is too high",
    );
    expect(result.output).toContain("Tighten it to 0");
    const partial = lint(rule, "load().catch(() => null);", "renderer/src/host-services.ts");
    expect(partial.status).toBe(1);
    expect(partial.output).toContain("Tighten it to 1");
  });
  test("exempts tests and rejects an additional fallback in an existing file", () => {
    const source = "load().catch(() => null);";
    for (const file of ["example.test.ts", "example.spec.js", "__tests__/example.ts"]) {
      expect(lint(rule, source, file).status).toBe(0);
    }
    const file = "renderer/src/terminal/TerminalPane.tsx";
    expect(lint(rule, source, file).status).toBe(0);
    expect(lint(rule, source.repeat(2), file).status).toBe(1);
  });
});
