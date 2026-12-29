import { afterAll, beforeAll, describe, expect, test } from "vitest";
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

type Fixture = { rule: string; source: string; messages: string[] };
const batches: Map<string, Fixture>[] = [];
let nextId = 0;
let collecting = true;
const cliEnv = { ...process.env, NODE_COMPILE_CACHE: join(scratch, "compile-cache") };

function fixture(rule: string, source: string, filename = "fixture.tsx") {
  if (!collecting) throw new Error("Register Oxlint fixtures during test collection");
  // 这两条规则按 cwd 相对路径匹配所有者和存量豁免，同一路径的不同内容必须分批。
  const exact =
    rule === "valid-layout-role" ||
    (rule === "no-silent-catch-fallback" && filename !== "fixture.tsx");
  const file = exact ? filename : `case-${nextId++}/${filename}`;
  let batch = batches.find((files) => !files.has(file));
  if (!batch) {
    batch = new Map();
    batches.push(batch);
  }
  // CLI 只返回整批退出码，每个文件的结果由该文件的错误诊断决定。
  const messages: string[] = [];
  batch.set(file, { rule, source, messages });
  return {
    get status() {
      return messages.length ? 1 : 0;
    },
    get output() {
      return messages.join("\n");
    },
  };
}

// 在收集用例时登记文件，保留每条输入独立的测试名称和断言。
function casesFor<T>(prepare: (input: string) => T) {
  return (inputs: string[]) => test.each(inputs.map((input) => [input, prepare(input)] as const));
}

type Diagnostic = { filename: string; code: string; severity: string; message: string };

beforeAll(() => {
  collecting = false;
  const config = join(scratch, ".oxlintrc.json");
  for (const batch of batches) {
    const byRule = new Map<string, string[]>();
    for (const [file, { rule, source }] of batch) {
      mkdirSync(dirname(join(scratch, file)), { recursive: true });
      writeFileSync(join(scratch, file), source);
      const files = byRule.get(rule) ?? [];
      files.push(file);
      byRule.set(rule, files);
    }
    writeFileSync(
      config,
      JSON.stringify({
        jsPlugins: [{ name: "areal", specifier: resolve(root, "oxlint-plugin-areal/index.ts") }],
        categories: { correctness: "off" },
        overrides: Array.from(byRule, ([rule, files]) => ({
          files,
          rules: { [`areal/${rule}`]: "error" },
        })),
      }),
    );
    const result = spawnSync(
      process.execPath,
      [oxlint, "--config", config, "--format", "json", ...batch.keys()],
      {
        encoding: "utf8",
        cwd: scratch,
        env: cliEnv,
      },
    );
    if (result.error) throw result.error;
    if (!result.stdout)
      throw new Error(result.stderr || `Oxlint exited with ${result.signal ?? result.status}`);
    const report: { number_of_files: number; diagnostics: Diagnostic[] } = JSON.parse(
      result.stdout,
    );
    expect(report.number_of_files, result.stderr).toBe(batch.size);
    expect(result.status, result.stderr).toBe(report.diagnostics.length ? 1 : 0);
    for (const { filename, code, severity, message } of report.diagnostics) {
      const entry = batch.get(filename.replaceAll("\\", "/"));
      if (!entry || severity !== "error" || code !== `areal(${entry.rule})`) {
        throw new Error(`${filename}: unexpected ${severity} ${code}: ${message}`);
      }
      entry.messages.push(`${code} ${message}`);
    }
  }
});

function projectFixture(files: Record<string, string>) {
  const project = mkdtempSync(join(scratch, "project-"));
  writeFileSync(
    join(project, "package.json"),
    '{"name":"lint-fixture","private":true,"type":"module"}',
  );
  copyFileSync(join(root, "vite.config.mts"), join(project, "vite.config.mts"));
  symlinkSync(join(root, "node_modules"), join(project, "node_modules"));
  symlinkSync(join(root, "oxlint-plugin-areal"), join(project, "oxlint-plugin-areal"));
  for (const [file, source] of Object.entries(files)) {
    mkdirSync(dirname(join(project, file)), { recursive: true });
    writeFileSync(join(project, file), source);
  }
  return project;
}

function runVp(cwd: string, command: "lint" | "check", ...files: string[]) {
  const result = spawnSync(
    process.execPath,
    [join(root, "node_modules/vite-plus/bin/vp"), command, ...files],
    { cwd, encoding: "utf8", env: cliEnv },
  );
  if (result.error) throw result.error;
  if (result.signal) throw new Error(`vp ${command} exited with ${result.signal}`);
  return { status: result.status, output: result.stdout + result.stderr };
}

describe("require-suppression-reason", () => {
  const cases = casesFor((source) => fixture("require-suppression-reason", source));
  cases([
    "// oxlint-disable-next-line no-console -- reports to the terminal\nconsole.log(1)",
    "// reason for invalid fixture\n// @ts-expect-error\nconst x: number = 'text'",
    "// @ts-ignore: external declaration is incomplete\nexternal()",
    "/* eslint-disable no-console -- command output */",
    "/* oxlint-enable no-console */",
    "// reason\n// @ts-expect-error\n// oxlint-disable-next-line no-console\nconsole.log(1)",
  ])("accepts explained suppression: %s", (_, result) => {
    expect(result.status).toBe(0);
  });
  cases([
    "/* oxlint-disable no-console */",
    "/* eslint-disable no-console */",
    "// @ts-expect-error\nconst x: number = 'text'",
    "// @ts-ignore\nexternal()",
    "// reason separated by blank line\n\n// @ts-ignore\nexternal()",
    "//\n/* */\n// @ts-ignore\nexternal()",
  ])("rejects unexplained suppression: %s", (_, result) => {
    expect(result.status).toBe(1);
    expect(result.output).toContain("areal(require-suppression-reason)");
  });
});

describe("no-raw-resize-observer", () => {
  const cases = casesFor((source) => fixture("no-raw-resize-observer", source));
  cases([
    "new ResizeObserver(() => {})",
    "new window.ResizeObserver(() => {})",
    "new globalThis['ResizeObserver'](() => {})",
    "new self.ResizeObserver(() => {})",
  ])("rejects %s", (_, result) => {
    expect(result.status).toBe(1);
    expect(result.output).toContain("areal(no-raw-resize-observer)");
    expect(result.output).toContain("@areal/ui-web/observe-resize");
  });
  cases(["observeResize(element, callback)", "new MutationObserver(() => {})"])(
    "accepts %s",
    (_, result) => {
      expect(result.status).toBe(0);
    },
  );
});

describe("no-smoke-transport-patch", () => {
  const cases = casesFor((source) => fixture("no-smoke-transport-patch", source, "fixture.mjs"));
  cases([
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
  ])("rejects transport patch: %s", (_, result) => {
    expect(result.status).toBe(1);
    expect(result.output).toContain("areal(no-smoke-transport-patch)");
  });
  cases([
    "const original = WebSocket.prototype.send;",
    "new ServiceConnection();",
    "new window.WebSocket(url);",
    "class Request extends EventTarget {}",
    "fixture.send = replacement;",
    "globalThis.createHostTransportBarrier(match);",
  ])("allows normal use: %s", (_, result) => {
    expect(result.status).toBe(0);
  });
  test("the project lint configuration guards the migrated scripts", () => {
    const files = [
      "composer-files-acceptance.mjs",
      "model-selection-smoke.mjs",
      "conversation-derivation-smoke.mjs",
    ];
    const scripts = files.map((file) => `scripts/${file}`);
    const project = projectFixture(
      Object.fromEntries(
        scripts.map((file) => [file, "WebSocket.prototype.send = replacement;\n"]),
      ),
    );
    const result = runVp(project, "lint", ...scripts);
    expect(result.status, result.output).toBe(1);
    for (const file of files) expect(result.output).toContain(file);
    expect(result.output).toContain("no-smoke-transport-patch");
  });
  test("the project lint configuration rejects async polling predicates", () => {
    const file = "scripts/async-predicate.mjs";
    const project = projectFixture({ [file]: "page.waitForFunction(async () => false);\n" });
    const result = runVp(project, "lint", file);
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain("no-async-wait-for-function");
  });
});

describe("no-async-wait-for-function", () => {
  const cases = casesFor((source) => fixture("no-async-wait-for-function", source, "fixture.mjs"));
  cases([
    "page.waitForFunction(async () => false);",
    "page['waitForFunction'](async function () { return false; });",
  ])("rejects async polling predicate: %s", (_, result) => {
    expect(result.status).toBe(1);
    expect(result.output).toContain("areal(no-async-wait-for-function)");
  });
  cases([
    "page.waitForFunction(() => document.readyState === 'complete');",
    "page.evaluate(async () => false);",
    "const text = 'page.waitForFunction(async () => false)';",
  ])("allows other expressions: %s", (_, result) => {
    expect(result.status).toBe(0);
  });
});

describe("no-raw-disclosure", () => {
  const cases = casesFor((source) => fixture("no-raw-disclosure", source));
  cases([
    "const a = <details><summary>Runs</summary></details>;",
    "const a = <summary>Runs</summary>;",
    'import { Collapsible } from "@base-ui/react/collapsible";',
  ])("rejects %s", (_, result) => {
    expect(result.status).toBe(1);
    expect(result.output).toContain("areal(no-raw-disclosure)");
    expect(result.output).toContain("R-CHECK-019");
  });
  cases([
    'const a = <Disclosure variant="text-action" title="Advanced">x</Disclosure>;',
    'const a = <Disclosure label="Worked">x</Disclosure>;',
    'import { Disclosure } from "@areal/ui-web";',
  ])("accepts %s", (_, result) => {
    expect(result.status).toBe(0);
  });
});

describe("no-native-title", () => {
  const cases = casesFor((source) => fixture("no-native-title", source));
  cases([
    'const a = <span title="Path">x</span>;',
    "const a = <button title={label}>x</button>;",
    'const a = <svg><g title="x" /></svg>;',
  ])("rejects %s", (_, result) => {
    expect(result.status).toBe(1);
    expect(result.output).toContain("R-CHECK-021");
  });
  cases([
    'const a = <TitleTooltip title="Path"><span>x</span></TitleTooltip>;',
    'const a = <Button title="Stop">x</Button>;',
    'const a = <iframe title="Preview" src="a.html" />;',
    "const a = <svg><title>Logo</title></svg>;",
  ])("accepts %s", (_, result) => {
    expect(result.status).toBe(0);
  });
});

describe("no-transition-all", () => {
  const cases = casesFor((source) => fixture("no-transition-all", source));
  cases([
    'const a = <div className="font-medium transition-all" />;',
    'const a = cn("transition-all duration-150", b);',
    "const a = `hover:bg-muted transition-all ${b}`;",
    'const a = "motion-safe:transition-all";',
  ])("rejects %s", (_, result) => {
    expect(result.status).toBe(1);
    expect(result.output).toContain("R-CHECK-021");
  });
  cases([
    'const a = <div className="transition-colors" />;',
    'const a = "transition-[color,background-color]";',
    "// transition-all would animate layout\nconst a = 1;",
  ])("accepts %s", (_, result) => {
    expect(result.status).toBe(0);
  });
});

describe("no-renderer-desktop-bridge", () => {
  const rendererFile = "clients/gui/renderer/src/Feature.tsx";
  const cases = casesFor((source) => fixture("no-renderer-desktop-bridge", source, rendererFile));
  cases([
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
  ])("rejects renderer boundary violation: %s", (_, result) => {
    expect(result.status).toBe(1);
    expect(result.output).toContain("areal(no-renderer-desktop-bridge)");
    expect(result.output).toContain("PlatformServices from services.ts");
    expect(result.output).not.toContain("A0:");
  });
  cases([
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
  ])("accepts renderer code: %s", (_, result) => {
    expect(result.status).toBe(0);
  });
  const platformFiles = casesFor((filename) =>
    fixture(
      "no-renderer-desktop-bridge",
      'const contract = require("@areal/workbench/desktop-contract"); window.arealDesktop;',
      filename,
    ),
  );
  platformFiles([
    "clients/gui/renderer/src/desktop-services.ts",
    "clients/gui/app/src/core/preload.cjs",
    "clients/gui/packages/workbench/client/desktop-contract.ts",
  ])("accepts platform boundary or non-renderer file: %s", (_, result) => {
    expect(result.status).toBe(0);
  });
  test.each(
    [
      {
        filename: "clients/gui/renderer/src/desktop-response.ts",
        source: 'import { desktopError } from "@areal/workbench/desktop-contract/transport";',
      },
      {
        filename: "clients/gui/renderer/src/host-services.ts",
        source:
          'import { readObservationResult } from "@areal/workbench/desktop-contract/conversation-history";',
      },
    ].map(({ filename, source }) => ({
      filename,
      contract: fixture("no-renderer-desktop-bridge", source, filename),
      preloads: ["window.arealDesktop;", "window.arealHost;"].map((preload) =>
        fixture("no-renderer-desktop-bridge", preload, filename),
      ),
    })),
  )("allows decoding contracts but not preload access in $filename", ({ contract, preloads }) => {
    expect(contract.status).toBe(0);
    for (const result of preloads) {
      expect(result.status).toBe(1);
      expect(result.output).toContain("areal(no-renderer-desktop-bridge)");
    }
  });
  const hostLookalikes = casesFor((filename) =>
    fixture(
      "no-renderer-desktop-bridge",
      'import { readObservationResult } from "@areal/workbench/desktop-contract/conversation-history";',
      filename,
    ),
  );
  hostLookalikes([
    "clients/gui/renderer/src/settings/host-services.ts",
    "clients/gui/renderer/src/host-services.tsx",
    "clients/gui/renderer/src/host-services-helper.ts",
  ])("rejects contract decoding in a lookalike Host adapter: %s", (_, result) => {
    expect(result.status).toBe(1);
    expect(result.output).toContain("areal(no-renderer-desktop-bridge)");
  });
  const lookalikes = casesFor((filename) =>
    fixture("no-renderer-desktop-bridge", "window.arealDesktop;", filename),
  );
  lookalikes([
    "clients/gui/renderer/src/settings/desktop-services.ts",
    "clients/gui/renderer/src/desktop-services.tsx",
    "clients/gui/renderer/src/desktop-services-helper.ts",
    "clients/gui/renderer/src/services.ts",
  ])("does not allow a lookalike adapter path: %s", (_, result) => {
    expect(result.status).toBe(1);
    expect(result.output).toContain("areal(no-renderer-desktop-bridge)");
  });
  const sharedFiles = casesFor((filename) =>
    [
      "window.arealDesktop;",
      "arealHost.connect();",
      'import { validateCommand } from "@areal/workbench/desktop-contract";',
      'import { validateCommand } from "@areal/workbench/desktop-contract/transport";',
    ].map((source) => fixture("no-renderer-desktop-bridge", source, filename)),
  );
  sharedFiles([
    "clients/gui/packages/ui-web/src/Feature.tsx",
    "clients/gui/packages/remote/src/feature.mjs",
    "clients/gui/packages/remote-client/src/feature.mjs",
    "clients/gui/packages/app/src/Feature.tsx",
    "clients/gui/packages/client/src/feature.ts",
    "clients/gui/packages/ui-web/src/desktop-services.ts",
  ])("guards shared interface code: %s", (_, results) => {
    for (const result of results) {
      expect(result.status, result.output).toBe(1);
      expect(result.output).toContain("areal(no-renderer-desktop-bridge)");
    }
  });
  const mocks = casesFor((filename) =>
    fixture(
      "no-renderer-desktop-bridge",
      "window.arealDesktop = {}; window.arealHost = {};",
      filename,
    ),
  );
  mocks([
    "clients/gui/renderer/src/Feature.test.tsx",
    "clients/gui/renderer/src/Feature.spec.ts",
    "clients/gui/packages/ui-web/src/Feature.test.tsx",
    "clients/gui/packages/remote/src/feature.test.mjs",
  ])("allows bridge mocks in test files: %s", (_, result) => {
    expect(result.status).toBe(0);
  });
  const testViolations = casesFor((source) =>
    fixture("no-renderer-desktop-bridge", source, "clients/gui/renderer/src/Feature.test.tsx"),
  );
  testViolations([
    "window.arealDesktop;",
    'import type { DesktopBridge } from "@areal/workbench/desktop-contract";',
    'import { validateCommand } from "@areal/workbench/desktop-contract/transport";',
    "window.arealDesktop ||= {};",
  ])("rejects boundary violations in test files: %s", (_, result) => {
    expect(result.status, result.output).toBe(1);
  });
  const write = fixture("no-renderer-desktop-bridge", "window.arealDesktop = {};", rendererFile);
  test("rejects bridge writes in production", () => {
    expect(write.status).toBe(1);
  });
  const helper = fixture(
    "no-renderer-desktop-bridge",
    "window.arealDesktop;",
    "clients/gui/renderer/src/bridge.test-helper.ts",
  );
  test("a production helper does not inherit the test-file exception", () => {
    expect(helper.status).toBe(1);
  });
});

describe("no-restyle", () => {
  const header =
    'import { Button, DialogContent } from "@areal/ui-web";\nimport { ChevronIcon } from "@areal/ui-web/icons";\n';
  const cases = casesFor((jsx) => fixture("no-restyle", `${header}export const A = () => ${jsx};`));
  cases([
    '<Button variant="ghost" />',
    '<Button className="w-full sm:max-w-md flex-1" />',
    "<Button className={cn('mt-2', open && 'hidden')} />",
    '<Button className={open ? undefined : "ml-auto"} />',
    '<Button className="absolute top-1/2 right-1.5 -translate-y-1/2 pointer-events-auto truncate" />',
    '<ChevronIcon className="text-muted size-3" />',
    '<button className="text-red-500" style={{ color: "red" }} />',
  ])("accepts %s", (_, result) => {
    expect(result.status).toBe(0);
  });
  cases([
    '<Button className="rounded-full px-2" />',
    '<Button className="composer-primary-action" />',
    "<Button className={classes} />",
    "<DialogContent style={{ width: 400 }} />",
  ])("rejects %s", (_, result) => {
    expect(result.status).toBe(1);
    expect(result.output).toContain("R-CHECK-022");
  });
  const packageHeader =
    'import { Button } from "@areal/ui-web";\nimport { DialogContent } from "@areal/harness-ui/compositions";\n';
  const component = (jsx: string) =>
    fixture("no-restyle", `${packageHeader}export const A = () => ${jsx};`);
  const allowed = component('<Button className="w-full" />');
  const badButton = component('<Button className="icon-button" />');
  const badDialog = component('<DialogContent className="custom-dialog" />');
  test("tracks web and composition imports", () => {
    expect(allowed.status).toBe(0);
    expect(badButton.status).toBe(1);
    expect(badButton.output).toContain("R-CHECK-022");
    expect(badDialog.status).toBe(1);
    expect(badDialog.output).toContain("R-CHECK-022");
  });
});

describe("no-unchecked-array-method", () => {
  test.each([
    {
      source:
        "export function view(item: Data) {\n  return (item.input ?? []).filter(Boolean);\n}\n",
      diagnostic: "areal(no-unchecked-array-method)",
      warning: true,
    },
    { source: "const unused = 1;\nexport {};\n", diagnostic: "no-unused-vars", warning: false },
    { source: "export const value=1", diagnostic: "format", warning: false },
  ])("project check handles $diagnostic", ({ source, diagnostic, warning }) => {
    const file = "renderer/src/fixture.ts";
    const project = projectFixture({ [file]: source });
    const result = runVp(project, "check", file);
    const { output } = result;
    if (warning) {
      expect(result.status, output).toBe(0);
      expect(output).toContain(diagnostic);
    } else {
      expect(result.status, output).not.toBe(0);
      expect(output.toLowerCase()).toContain(diagnostic);
    }
  });

  const cases = casesFor((source) => fixture("no-unchecked-array-method", source));
  cases([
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
  ])("rejects unchecked collection: %s", (_, result) => {
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain("areal(no-unchecked-array-method)");
  });
  cases([
    "function view(items: Item[] | undefined) { return (items ?? []).map(render); }",
    "function view(items: Array<Item>) { return items.filter(test); }",
    "function view(item: Data) { return (Array.isArray(item.input) ? item.input : []).map(render); }",
    "function view(item: Data) { if (Array.isArray(item.input)) return item.input.map(render); }",
    "function view(item: Data) { return Array.isArray(item.input) && item.input.map(render); }",
    "function view(item: Data) { return parsedItems(item.input).map(render); }",
    "function view(item: Data) { return item.title.trim(); }",
    "function view(item: Data[]) { return item.map(render); }",
    "function outer(item: Data) { function inner(item: Item[]) { return item.map(render); } }",
  ])("accepts typed or checked collection: %s", (_, result) => {
    expect(result.status, result.output).toBe(0);
  });
});

describe("no-silent-idb-tx-abort", () => {
  const cases = casesFor((source) => fixture("no-silent-idb-tx-abort", source, "fixture.ts"));
  cases([
    'new Promise<void>((resolve) => { const tx = db.transaction("s", "readwrite"); tx.objectStore("s").delete(k); tx.onabort = () => resolve(); });',
    'new Promise<void>((resolve) => { const tx = db.transaction("s", "readwrite"); tx.objectStore("s").put(v, k); tx.onerror = () => { resolve(); }; });',
    'new Promise<void>((resolve) => { const tx = db.transaction("s", "readwrite"); tx.objectStore("s").clear(); tx.onerror = tx.onabort = () => resolve(); });',
  ])("rejects silent mutating IDB abort/error resolve: %s", (_, result) => {
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain("areal(no-silent-idb-tx-abort)");
  });

  cases([
    'new Promise<boolean>((resolve) => { const tx = db.transaction("s", "readwrite"); tx.objectStore("s").delete(k); tx.oncomplete = () => resolve(true); tx.onabort = () => resolve(false); tx.onerror = () => resolve(false); });',
    'new Promise<void>((resolve, reject) => { const tx = db.transaction("s", "readwrite"); tx.objectStore("s").put(v, k); tx.oncomplete = () => resolve(); tx.onabort = tx.onerror = () => reject(tx.error); });',
    'new Promise<void>((resolve) => { const tx = db.transaction("s", "readonly"); tx.objectStore("s").get(k); tx.oncomplete = () => resolve(); tx.onabort = () => resolve(); tx.onerror = () => resolve(); });',
    "new Promise<void>((resolve) => { socket.onerror = () => resolve(); });",
  ])("accepts explicit failure or readonly IDB handler: %s", (_, result) => {
    expect(result.status, result.output).toBe(0);
  });
});

describe("no-functional-error-boundary", () => {
  const cases = casesFor((source) =>
    fixture("no-functional-error-boundary", source, "fixture.tsx"),
  );
  cases([
    "function LexicalErrorBoundary({ children }: { children: any }) { return <>{children}</>; }",
    "export const PanelErrorBoundary = ({ children }: { children: any }) => <div>{children}</div>;",
    "const MemoErrorBoundary = React.memo(function ({ children }: { children: any }) { return <>{children}</>; });",
    "function RecursiveErrorBoundary({ children }: { children: any }) { return <RecursiveErrorBoundary>{children}</RecursiveErrorBoundary>; }",
  ])("rejects functional ErrorBoundary shell: %s", (_, result) => {
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain("areal(no-functional-error-boundary)");
  });

  cases([
    "class AppErrorBoundary extends React.Component { render() { return this.props.children; } }",
    "function LexicalErrorBoundary({ children }: { children: any }) { return <ErrorBoundary>{children}</ErrorBoundary>; }",
    "const PanelErrorBoundary = ({ children }: { children: any }) => <Resilience.ErrorBoundary>{children}</Resilience.ErrorBoundary>;",
    "function ErrorFallback({ message }: { message: string }) { return <div>{message}</div>; }",
  ])("accepts class ErrorBoundary or delegating wrapper: %s", (_, result) => {
    expect(result.status, result.output).toBe(0);
  });
});

describe("no-raw-timer", () => {
  const cases = casesFor((source) => fixture("no-raw-timer", source, "fixture.tsx"));
  cases([
    "setTimeout(() => {}, 100)",
    "window.setTimeout(() => {}, 100)",
    'globalThis["setInterval"](() => {}, 1000)',
    "self.requestIdleCallback(() => {})",
    'window["requestIdleCallback"](() => {})',
  ])("rejects raw timer call: %s", (_, result) => {
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain("areal(no-raw-timer)");
    expect(result.output).toContain("scheduleIdleTask");
  });

  cases([
    "scheduleIdleTask(() => {})",
    "usePolling(async () => {}, { intervalMs: 2000 })",
    "useTransientFlag(1500)",
    "clock.setTimeout(() => {}, 100)",
    "clearTimeout(timer)",
  ])("accepts managed primitive or non-global method: %s", (_, result) => {
    expect(result.status, result.output).toBe(0);
  });

  test("project vite.config.mts blocks raw timers in new renderer files", () => {
    const file = "renderer/src/NewFeature.tsx";
    const project = projectFixture({ [file]: "window.setTimeout(() => {}, 150);\n" });
    const rejected = runVp(project, "check", file);
    expect(rejected.status, rejected.output).not.toBe(0);
    expect(rejected.output).toContain("areal(no-raw-timer)");
  });
  test("project vite.config.mts allows the timer primitive", () => {
    const file = "renderer/src/lib/scheduleIdle.ts";
    const project = projectFixture({
      [file]: "export const t = () => setTimeout(() => {}, 150);\n",
    });
    const allowed = runVp(project, "check", file);
    expect(allowed.status, allowed.output).toBe(0);
  });
});

describe("no-smoke-exports-scrape", () => {
  const cases = casesFor((source) =>
    fixture("no-smoke-exports-scrape", source, "scripts/sample-smoke.mjs"),
  );
  cases([
    "createServer({ optimizeDeps: { include: Object.keys(workbench.exports).map((p) => p) } });",
    "createServer({ optimizeDeps: { include: Object.entries(pkg.exports).filter(Boolean).map(([k]) => k) } });",
    "createServer({ optimizeDeps: { include: ['@areal/workbench/history-projection', ...Object.keys(require('../packages/workbench/package.json').exports)] } });",
    "createServer({ optimizeDeps: { include: Object.keys(JSON.parse(raw).exports) } });",
    "const deps = Object.keys(workbench.exports).map((p) => p); createServer({ optimizeDeps: { include: deps } });",
    "const { exports: pkgExports } = workbench; createServer({ optimizeDeps: { include: Object.values(pkgExports) } });",
  ])("rejects package exports scrape in optimizeDeps: %s", (_, result) => {
    expect(result.status).toBe(1);
    expect(result.output).toContain("areal(no-smoke-exports-scrape)");
    expect(result.output).toContain("vite-smoke-server.mjs");
  });

  cases([
    'createServer({ optimizeDeps: { include: ["@areal/workbench/history-projection"] } });',
    "createRendererSmokeServer({ entry: 'test-fixtures/reading-checkpoint.tsx' });",
    "const keys = Object.keys(workbench.exports); console.log(keys.length);",
  ])("accepts explicit optimizeDeps or non-optimizeDeps reads: %s", (_, result) => {
    expect(result.status).toBe(0);
  });

  test("project vite.config.mts allows vite-smoke-server.mjs", () => {
    const helperCheck = runVp(root, "lint", "scripts/support/vite-smoke-server.mjs");
    expect(helperCheck.status, helperCheck.output).toBe(0);
  });

  test("project vite.config.mts enforces the rule on scripts", () => {
    const file = "scripts/bad-smoke.mjs";
    const project = projectFixture({
      [file]: "export const config = { optimizeDeps: { include: Object.keys(pkg.exports) } };\n",
    });
    const rejected = runVp(project, "lint", file);
    expect(rejected.status, rejected.output).toBe(1);
    expect(rejected.output).toContain("no-smoke-exports-scrape");
  });
});

describe("no-direct-vite-smoke-server", () => {
  const cases = casesFor((source) =>
    fixture("no-direct-vite-smoke-server", source, "scripts/sample-smoke.mjs"),
  );
  cases([
    'import { createServer } from "vite";',
    'import { createServer } from "vite-plus";',
    'import { createServer as startVite, transformWithOxc } from "vite-plus";',
    'import * as vite from "vite-plus"; vite.createServer({});',
    'const { createServer } = require("vite");',
    'const { createServer } = await import("vite-plus");',
    'const { createServer } = await import(pathToFileURL(rendererRequire.resolve("vite")).href);',
  ])("rejects direct vite createServer imports in scripts: %s", (_, result) => {
    expect(result.status).toBe(1);
    expect(result.output).toContain("areal(no-direct-vite-smoke-server)");
    expect(result.output).toContain("createRendererSmokeServer");
  });

  cases([
    'import { createServer } from "node:http";',
    'import { createServer } from "node:net";',
    'import { build, transformWithOxc } from "vite-plus";',
    'import { createRendererSmokeServer } from "./support/vite-smoke-server.mjs";',
  ])("accepts non-vite createServer or shared smoke helper: %s", (_, result) => {
    expect(result.status).toBe(0);
  });

  test("project vite.config.mts allows vite-smoke-server.mjs", () => {
    const helperCheck = runVp(root, "lint", "scripts/support/vite-smoke-server.mjs");
    expect(helperCheck.status, helperCheck.output).toBe(0);
  });

  test("project vite.config.mts enforces the rule on scripts", () => {
    const file = "scripts/bad-vite-smoke.mjs";
    const project = projectFixture({
      [file]:
        'import { createServer } from "vite-plus";\nexport const server = createServer({});\n',
    });
    const rejected = runVp(project, "lint", file);
    expect(rejected.status, rejected.output).toBe(1);
    expect(rejected.output).toContain("no-direct-vite-smoke-server");
    expect(rejected.output).toContain("createRendererSmokeServer");
  });
});

describe("no-disabled-test", () => {
  const rule = "no-disabled-test";
  const cases = casesFor((source) => fixture(rule, source, "suite.spec.ts"));
  cases([
    'import { test } from "vitest"; test.skip("lost", () => {});',
    'import { it as check } from "node:test"; check.only("single", () => {});',
    'import run from "node:test"; run["skip"]("lost", () => {});',
    'import * as v from "vitest"; v.describe.only("single", () => {});',
    'import { describe } from "vitest"; describe.skip("lost", () => {});',
  ])("blocks imported test filters: %s", (_, result) => {
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain("areal(no-disabled-test)");
  });

  test.each(
    [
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
    ].map(([source, file]) => [source, fixture(rule, source, file)] as const),
  )("allows unrelated calls and conditional skips: %s", (_, result) => {
    expect(result.status, result.output).toBe(0);
  });

  const path = "scripts/reading-stream-p0.test.mjs";
  const scenario = (id: string, assertion: string) =>
    `test("P0-${id} (order)", async () => { const probe = await stopFrameProbe(page); ${assertion} });`;
  const imports =
    'import { test } from "node:test"; import { assertHoldingDriftContract as hold } from "./support/reading-frame-probe.mjs";';
  const a = scenario("A", 'hold(probe, "P0-A")');
  const b = scenario("B", 'hold(probe, "P0-B")');
  const both = fixture(rule, imports + a + b, path);
  test("keeps both direct default drift contracts", () => {
    expect(both.status, both.output).toBe(0);
  });
  const scenarios = casesFor((body) => fixture(rule, imports + body, path));
  scenarios([
    a,
    b,
    a + scenario("B", '// hold(probe,"P0-B")\n'),
    scenario("A", 'hold(probe, "P0-A", { maxDriftPx: 4 })') + b,
    a + scenario("B", 'if (false) hold(probe, "P0-B")'),
    a + scenario("B", 'hold(other, "P0-B")'),
    a + scenario("B", 'hold(probe, ...["P0-B", {maxDriftPx: 4}])'),
  ])("requires each scenario's measured probe: %s", (_, result) => {
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain("areal(no-disabled-test)");
  });
});

describe("no-raw-chromium-launch", () => {
  const cases = casesFor((source) =>
    fixture("no-raw-chromium-launch", source, "scripts/support/sample.ts"),
  );
  cases([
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
  ])("rejects %s", (_, result) => {
    expect(result.status).toBe(1);
    expect(result.output).toContain("areal(no-raw-chromium-launch)");
  });
  const allowed = fixture(
    "no-raw-chromium-launch",
    "launchTestChromium(); playwright.chromium.connect(url); electron.launch()",
  );
  test("preserves connection and unrelated launch APIs", () => {
    expect(allowed.status).toBe(0);
  });
  const scripts = casesFor((file) => {
    const check = (src: string) => fixture("no-raw-chromium-launch", src, "scripts/" + file);
    return {
      helper: check("launchTestChromium()"),
      launch: check("chromium.launch()"),
      server: check("chromium.launchServer()"),
      persistent: check("chromium.launchPersistentContext(dir)"),
      repeated: check("chromium.launch(); chromium.launch()"),
    };
  });
  scripts(["ux-journeys.mjs", "ui-audit-probe.mjs"])(
    "rejects even the first raw launch in %s",
    (_, results) => {
      expect(results.helper.status).toBe(0);
      expect(results.launch.status).toBe(1);
      expect(results.server.status).toBe(1);
      expect(results.persistent.status).toBe(1);
      expect(results.repeated.status).toBe(1);
    },
  );
});

describe("valid-layout-role", () => {
  let button = 0;
  const check = (source: string, path = `packages/ui-web/src/case-${button++}/button.tsx`) =>
    fixture("valid-layout-role", source, path);
  const literals = casesFor((value) => check(`<div data-layout-role="${value}" />`));
  literals(["skip", "ignore", "exempt", "other"])("rejects %s", (_, result) => {
    expect(result.status).toBe(1);
  });
  const dynamic = casesFor((source) => check(source));
  dynamic([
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
  ])("rejects dynamic %s", (_, result) => {
    expect(result.output).toContain("areal(valid-layout-role)");
  });
  const src = '<div data-layout-role="fade-mask" />';
  const computed = 'root["setAttributeNS"](null, `data-layout-role`, "fade-mask")';
  const shared = check(src);
  const sharedComputed = check(computed);
  const view = check(computed, "renderer/src/view.tsx");
  const sidePane = check(src, "renderer/src/app-shell/SidePane.tsx");
  const others = [
    "renderer/src/SidePane.tsx",
    "renderer/src/nested/packages/ui-web/src/view.tsx",
    "packages/other/src/view.tsx",
    "docs/packages/ui-web/src/view.tsx",
    "view.tsx",
  ].map((path) => check(src, path));
  test("limits owners to shared components and exact shell paths", () => {
    expect(shared.status).toBe(0);
    expect(sharedComputed.status).toBe(0);
    expect(view.status).toBe(1);
    expect(sidePane.status).toBe(0);
    for (const result of others) expect(result.status).toBe(1);
  });
});

describe("no-silent-catch-fallback", () => {
  const rule = "no-silent-catch-fallback";
  const fallbacks = casesFor((body) => fixture(rule, `load().catch(() => ${body})`));
  fallbacks([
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
  ])("rejects %s", (_, result) => {
    expect(result.status).toBe(1);
    expect(result.output).toContain("areal(no-silent-catch-fallback)");
    expect(result.output).toContain("Propagate the error");
  });
  const handled = casesFor((source) => fixture(rule, source));
  handled([
    "load().catch(error => { throw error; })",
    "load().catch(error => { recordDiagnostic(error); return null; })",
    "load().catch(error => ({error}))",
    "load().then(() => null)",
  ])("accepts %s", (_, result) => {
    expect(result.status).toBe(0);
  });
  const empty = casesFor((source) => fixture(rule, source, "renderer/src/settings/Example.tsx"));
  empty(["try { load(); } catch {}", "try { load(); } catch (error) { /* ignored */ }"])(
    "rejects empty handlers %s",
    (_, result) => {
      expect(result.status).toBe(1);
      expect(result.output).toContain("areal(no-silent-catch-fallback)");
    },
  );
  const cleanFiles = casesFor((file) =>
    fixture(rule, "load().catch(() => {}); try { save(); } catch {}", "renderer/src/" + file),
  );
  cleanFiles([
    "settings/WorktreesSettings.tsx",
    "settings/HostServiceSettings.tsx",
    "settings/MobileSettings.tsx",
    "settings/MobileDevices.tsx",
    "settings/ScopedSettingsWorkspace.tsx",
    "settings/plugin-center/usePluginCatalog.ts",
    "ScheduledTasks.tsx",
    "ScheduledTaskEditDialog.tsx",
    "UpdateIndicator.tsx",
  ])("keeps %s free of both kinds of silent handler", (_, result) => {
    expect(result.status).toBe(1);
    expect(result.output).toContain("silently convert a rejection");
    expect(result.output).toContain("silently ignore an exception");
  });
  let example = 0;
  const returns = casesFor((fallback) =>
    fixture(
      rule,
      `function read() {try {load();} catch {return ${fallback};}}`,
      `renderer/src/settings/case-${example++}/Example.tsx`,
    ),
  );
  returns(["null", "false", "[]", "undefined", "", "{}", "void 0", "null as unknown"])(
    "rejects silent catch return %s",
    (_, result) => {
      expect(result.status).toBe(1);
      expect(result.output).toContain("silently ignore an exception");
    },
  );
  const removed = fixture(
    rule,
    "const value = Promise.resolve(1);",
    "renderer/src/terminal/TerminalPane.tsx",
  );
  const partial = fixture(rule, "load().catch(() => null);", "renderer/src/host-services.ts");
  test("tightens a baseline when old fallbacks are removed", () => {
    expect(removed.status).toBe(1);
    expect(removed.output).toContain(
      "Baseline count for renderer/src/terminal/TerminalPane.tsx is too high",
    );
    expect(removed.output).toContain("Tighten it to 0");
    expect(partial.status).toBe(1);
    expect(partial.output).toContain("Tighten it to 1");
  });
  const source = "load().catch(() => null);";
  const exempt = ["example.test.ts", "example.spec.js", "__tests__/example.ts"].map((file) =>
    fixture(rule, source, file),
  );
  const file = "renderer/src/terminal/TerminalPane.tsx";
  const existing = fixture(rule, source, file);
  const extra = fixture(rule, source.repeat(2), file);
  test("exempts tests and rejects an additional fallback in an existing file", () => {
    for (const result of exempt) expect(result.status).toBe(0);
    expect(existing.status).toBe(0);
    expect(extra.status).toBe(1);
  });
});
