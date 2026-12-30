import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { attributeFeature, checkBudget, lint, measure, measureTree } from "../verification/style.mjs";

test("Oxlint catches state overrides, including classList, part props and reversed attributes", (t) => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "nsh-style-")));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, "oxlint-plugin-nsh"));
  copyFileSync(join(import.meta.dirname, "index.mjs"), join(cwd, "oxlint-plugin-nsh/index.mjs"));
  copyFileSync(
    join(import.meta.dirname, "../oxlint.nsh-style.json"),
    join(cwd, "oxlint.nsh-style.json"),
  );
  const sides = ["Top", "Right", "Bottom", "Left"];
  const corners = ["TopLeft", "TopRight", "BottomLeft", "BottomRight"];
  const fixtures = {
    "features/Borders.tsx": [
      ...sides.map((s) => `<View class="focus-visible:border" style={{ border${s}Width: 1 }} />;`),
      ...sides.map((s) => `<View class="hover:border-muted" style={{ border${s}Color: ink }} />;`),
      ...corners.map((c) => `<View class="hover:rounded-sm" style={{ border${c}Radius: 2 }} />;`),
    ].join("\n"),
    "features/Expressions.tsx": `
      <View class={"hover:bg-muted " + extra} style={{ backgroundColor }} />;
      <View class={extra + " hover:bg-muted"} style={{ backgroundColor }} />;
      <View class={enabled && "hover:bg-muted"} style={{ backgroundColor }} />;
      <View class={"hover:bg-muted" || extra} style={{ backgroundColor }} />;
      <View class={extra ?? "hover:bg-muted"} style={{ backgroundColor }} />;
    `,
    "features/Bad.tsx": `
      <Button style={{ backgroundColor: selected ? fill : "transparent" }} class="hover:bg-muted" />;
      <View classList={{ "active:opacity-50": busy }} style={{ opacity }} />;
      <Tree itemClass="focus-visible:border focus-visible:border-foreground" itemStyle={{ borderColor, borderWidth: 0 }} />;
      <Text class={ok ? "group-hover:text-muted-foreground" : ""} style={{ color: ink }} />;
      <View class="selected:rounded-sm" style={{ borderRadius: 4 }} />;
    `,
    "features/Clean.tsx": `
      <View class={mode === "hover:bg-muted" && "bg-surface"} style={{ backgroundColor }} />;
      <View class={"hover:bg-muted" && "bg-surface"} style={{ backgroundColor }} />;
      <View class={mode === "hover:bg-muted"} style={{ backgroundColor }} />;
      <View class="focus-visible:border" style={{ borderTopColor: ink, borderTopLeftRadius: 1 }} />;
      <Button class="bg-surface hover:bg-muted focus-visible:border-foreground" style={{ borderWidth: 1 }} />;
      <View classList={{ "bg-nav-selected": selected }} hoverStyle={{ backgroundColor: fill }} />;
      <View class="hover:!bg-muted active:opacity-40! hover:text-sm" style={{ backgroundColor, opacity, color }} />;
      <View class="hover:bg-muted" style={{ paddingLeft: 10 + depth * 14 }} />;
      // #abc rgb(1,2,3) text-white
    `,
    "app-shell/colors.ts": `
      const colors = ["#abc", "#aabbcc", "#aabbccdd", "rgb(0 0 0)", "rgba(0,0,0,1)", "hsl(0 0% 0%)", "oklch(1 0 0)"];
      const valid = ["#12345", "text-primary-foreground", "bg-nav-selected"];
    `,
    "components/Palette.tsx": `
      const icon = dark ? "text-white" : "text-neutral-900";
      <View class="hover:bg-black/5 dark:hover:bg-white/10" classList={{ "bg-zinc-50": bad }} />;
    `,
    "ui-kit/tokens.ts": 'export const color = "#fff";',
    "ui-kit/desktopTokens.ts": 'export const color = "#556677";',
    "ui-kit/View.tsx": 'const color = "#121212";',
  };
  for (const [name, source] of Object.entries(fixtures)) {
    mkdirSync(join(cwd, dirname(name)), { recursive: true });
    writeFileSync(join(cwd, name), source);
  }
  const results = lint(Object.keys(fixtures), cwd);
  const codes = (name) => results.filter((d) => d.filename === name).map((d) => d.code);
  for (const [file, count, rule] of [
    ["features/Borders.tsx", 12, "no-style-override-state-class"],
    ["features/Expressions.tsx", 5, "no-style-override-state-class"],
    ["features/Bad.tsx", 6, "no-style-override-state-class"],
    ["app-shell/colors.ts", 7, "no-raw-color-literal"],
    ["components/Palette.tsx", 5, "no-palette-classes"],
    ["ui-kit/View.tsx", 1, "no-raw-color-literal"],
  ])
    assert.deepEqual(codes(file), Array(count).fill("areal-nsh(" + rule + ")"), file);
  for (const file of ["features/Clean.tsx", "ui-kit/tokens.ts", "ui-kit/desktopTokens.ts"])
    assert.deepEqual(codes(file), [], file);
});

test("ratchet counts JSX once and rejects any increase independently", () => {
  const counts = measure(
    "example.tsx",
    `
    // style={{ width: 456 }}
    <View style={{ gap: 2, top: -1, paddingLeft: depth * 14 }} classList={{ foo: ok }} />;
    <View style={material()} hoverStyle={{ width: 100 }} />;
  `,
  );
  assert.deepEqual(counts, { styles: 2, layoutNumbers: 2, overlaps: 1 });
  assert.deepEqual(checkBudget(counts, counts), { lowered: [], message: null });
  for (const key of Object.keys(counts)) {
    assert.throws(() => checkBudget({ ...counts, [key]: counts[key] + 1 }, counts), /increased/);
    const lowered = checkBudget({ ...counts, [key]: counts[key] - 1 }, counts);
    assert.deepEqual(lowered.lowered, [key]);
    assert.match(lowered.message, /Lower verification\/style-budget\.json/);
    assert.throws(
      () => checkBudget({ ...counts, [key]: counts[key] - 1 }, counts, { strictRatchet: true }),
      /Lower verification\/style-budget\.json/,
    );
  }
});

test("style CLI hard-fails increases, warns on decreases by default, and enforces or writes with ratchet flags", (t) => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "nsh-style-cli-")));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, "oxlint-plugin-nsh"));
  copyFileSync(join(import.meta.dirname, "index.mjs"), join(cwd, "oxlint-plugin-nsh/index.mjs"));
  copyFileSync(
    join(import.meta.dirname, "../oxlint.nsh-style.json"),
    join(cwd, "oxlint.nsh-style.json"),
  );
  writeFileSync(
    join(cwd, "Sample.tsx"),
    `<View style={{ gap: 4 }} class="bg-surface" />;\n`,
    "utf8",
  );
  const styleScript = join(import.meta.dirname, "../verification/style.mjs");
  const budgetPath = join(cwd, "style-budget.json");
  const runCli = (...extraArgs) =>
    spawnSync(process.execPath, [styleScript, "--root", cwd, "--budget", budgetPath, ...extraArgs], {
      encoding: "utf8",
    });

  // 1. 超过上限仍然严格失败。
  writeFileSync(budgetPath, JSON.stringify({ styles: 0, layoutNumbers: 1, overlaps: 1 }, null, 2));
  const increased = runCli();
  assert.notEqual(increased.status, 0);
  assert.match(increased.stderr, /styles increased: 1 > 0/);

  // 2. 低于上限时默认仅告警并退出 0，不修改 budget 文件。
  const looseBudget = JSON.stringify({ styles: 3, layoutNumbers: 2, overlaps: 1 }, null, 2) + "\n";
  writeFileSync(budgetPath, looseBudget);
  const loweredDefault = runCli();
  assert.equal(loweredDefault.status, 0, loweredDefault.stderr);
  assert.match(loweredDefault.stderr, /WARN: Lower verification\/style-budget\.json/);
  assert.equal(readFileSync(budgetPath, "utf8"), looseBudget);

  // 3. 显式 --strict-ratchet 在上限陈旧时严格失败。
  const loweredStrict = runCli("--strict-ratchet");
  assert.notEqual(loweredStrict.status, 0);
  assert.match(loweredStrict.stderr, /Lower verification\/style-budget\.json/);
  assert.equal(readFileSync(budgetPath, "utf8"), looseBudget);

  // 4. 显式 --write-ratchet 自动收紧 budget 文件并退出 0。
  const tightened = runCli("--write-ratchet");
  assert.equal(tightened.status, 0, tightened.stderr);
  assert.deepEqual(JSON.parse(readFileSync(budgetPath, "utf8")), {
    styles: 1,
    layoutNumbers: 1,
    overlaps: 1,
  });
});

test("Oxlint bans imports from clients/gui, ../gui and GUI packages", (t) => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "nsh-gui-ban-")));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, "oxlint-plugin-nsh"));
  copyFileSync(join(import.meta.dirname, "index.mjs"), join(cwd, "oxlint-plugin-nsh/index.mjs"));
  copyFileSync(
    join(import.meta.dirname, "../oxlint.nsh-style.json"),
    join(cwd, "oxlint.nsh-style.json"),
  );
  const fixtures = {
    "features/ForbiddenGuiImports.ts": `
      import { Button } from "@areal/ui-web";
      import type { ButtonProps } from "@areal/ui-web/button";
      import { Shell } from "@areal/harness-ui";
      import { HostClient } from "@areal/client";
      import type { Transport } from "@areal/client/node";
      import { App } from "clients/gui/renderer/src/App";
      import { helper } from "../gui/scripts/ux-checks.mjs";
      import { catalog } from "../../gui/packages/client/src/model-catalog";
      import type { TaskChannelResponse } from "../../../gui/packages/workbench/client/desktop-contract/generated/management-tasks-protocol";
      import type { ContextUsageResponse } from "../../../gui/packages/runtime-client/core";
      import type { RendererState } from "../../gui/renderer/src/state";
      import { runtimeValue } from "../../gui/packages/client/generated/host-protocol";
      import type { GatewayControl } from "../../gui/packages/client/generated/host-protocol";
      export { foo } from "../gui/foo";
      export * from "../../gui/renderer/src/bar";
      export const lazy = () => import("../gui/scripts/ux-checks.mjs");
      export const req = require("../../gui/package.json");
      export const creq = createRequire(new URL("../../gui/package.json", import.meta.url));
    `,
    "features/AllowedImports.ts": `
      import { readModelCatalog } from "../../client-ts/src/model-catalog/index";
      import { DEFAULT_THEME_INPUTS } from "../../../packages/ui-tokens/src/generated/theme-defaults";
      import type { GatewayControl } from "../../client-ts/generated/host-protocol";
      import type { TaskChannelResponse } from "../../../client-ts/src/management-protocol";
      import type { ContextUsageResponse } from "../../../client-ts/src/usage";
      export type { GatewayControl, TaskChannelResponse, ContextUsageResponse };
      export { readModelCatalog, DEFAULT_THEME_INPUTS };
    `,
  };
  for (const [name, source] of Object.entries(fixtures)) {
    mkdirSync(join(cwd, dirname(name)), { recursive: true });
    writeFileSync(join(cwd, name), source);
  }
  const results = lint(Object.keys(fixtures), cwd);
  const codes = (name) => results.filter((d) => d.filename === name).map((d) => d.code);
  assert.deepEqual(
    codes("features/ForbiddenGuiImports.ts"),
    Array(18).fill("areal-nsh(no-gui-imports)"),
  );
  assert.deepEqual(codes("features/AllowedImports.ts"), []);
});

test("whole-tree AST walk attributes per-feature sub-budgets while keeping global ceiling enforced", () => {
  assert.equal(attributeFeature("features/notes/NotesPane.tsx"), "notes");
  assert.equal(attributeFeature("./features/chat/ChatFeature.tsx"), "chat");
  assert.equal(attributeFeature("app-shell/AppShell.tsx"), null);
  assert.equal(attributeFeature("features/registry.json"), null);

  const sources = new Map([
    ["app-shell/Shell.tsx", `<View style={{ width: 240 }} />;`],
    ["features/alpha/Alpha.tsx", `<View style={{ gap: 8 }} class="bg-surface" />;`],
    ["features/beta/Beta.tsx", `<View class="flex-1 bg-surface" />;`],
  ]);
  const { counts, features } = measureTree([...sources.keys()], (file) => sources.get(file));
  assert.deepEqual(counts, { styles: 2, layoutNumbers: 2, overlaps: 1 });
  assert.deepEqual(features, {
    alpha: { styles: 1, layoutNumbers: 1, overlaps: 1 },
    beta: { styles: 0, layoutNumbers: 0, overlaps: 0 },
  });

  const exactBudget = {
    styles: 2,
    layoutNumbers: 2,
    overlaps: 1,
    features: {
      alpha: { styles: 1, layoutNumbers: 1, overlaps: 1 },
      beta: { styles: 0, layoutNumbers: 0, overlaps: 0 },
    },
  };
  assert.deepEqual(checkBudget(counts, exactBudget, { featureCounts: features }), {
    lowered: [],
    message: null,
  });

  // Per-feature ceiling breach fails even if global ceiling has spare room.
  assert.throws(
    () =>
      checkBudget(
        counts,
        {
          styles: 10,
          layoutNumbers: 10,
          overlaps: 10,
          features: {
            alpha: { styles: 0, layoutNumbers: 1, overlaps: 1 },
          },
        },
        { featureCounts: features },
      ),
    /feature "alpha" styles increased: 1 > 0/,
  );

  // Unlisted net-new feature defaults to 0/0/0 ceiling unless reviewed in style-budget.json.
  assert.throws(
    () =>
      checkBudget(
        counts,
        {
          styles: 10,
          layoutNumbers: 10,
          overlaps: 10,
          features: {},
        },
        { featureCounts: features },
      ),
    /feature "alpha" styles increased: 1 > 0/,
  );
});

test("Oxlint bans feature imports of transports, areal-nsh-native, ext/, and app-shell", (t) => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "nsh-feature-boundary-")));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const files = {
    "features/notes/NativeLeak.ts": `import { SessionBridge } from "areal-nsh-native";\nexport const x = SessionBridge;\n`,
    "features/notes/ExtLeak.ts": `import { NativeBridge } from "../../ext/areal-nsh-native/bridge";\nexport const x = NativeBridge;\n`,
    "features/notes/TransportLeak.ts": `import { createOrdinaryHostWsAdapter } from "../../transports/localHostTransport";\nexport const x = createOrdinaryHostWsAdapter;\n`,
    "features/notes/ShellLeak.ts": `import { AppShell } from "../../app-shell/AppShell";\nexport const x = AppShell;\n`,
    "features/notes/AllowedShared.ts": `import type { DomainTransport } from "../../shared/domainTransport";\nimport type { SlotContext } from "../../shared/slotContext";\nexport type Ok = [DomainTransport, SlotContext];\n`,
    "transports/NativeAllowed.ts": `import { SessionBridge } from "areal-nsh-native";\nexport const x = SessionBridge;\n`,
  };
  for (const [path, source] of Object.entries(files)) {
    const file = join(cwd, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, source);
  }
  const config = JSON.parse(
    readFileSync(new URL("../oxlint.nsh-style.json", import.meta.url), "utf8"),
  );
  config.jsPlugins[0].specifier = new URL("./index.mjs", import.meta.url).pathname;
  writeFileSync(join(cwd, "oxlint.nsh-style.json"), JSON.stringify(config));

  const diagnostics = lint(Object.keys(files), cwd);
  const codes = (file) => diagnostics.filter((d) => d.filename === file).map((d) => d.code);
  assert.deepEqual(codes("features/notes/NativeLeak.ts"), [
    "areal-nsh(no-feature-boundary-imports)",
  ]);
  assert.deepEqual(codes("features/notes/ExtLeak.ts"), [
    "areal-nsh(no-feature-boundary-imports)",
  ]);
  assert.deepEqual(codes("features/notes/TransportLeak.ts"), [
    "areal-nsh(no-feature-boundary-imports)",
  ]);
  assert.deepEqual(codes("features/notes/ShellLeak.ts"), [
    "areal-nsh(no-feature-boundary-imports)",
  ]);
  assert.deepEqual(codes("features/notes/AllowedShared.ts"), []);
  assert.deepEqual(codes("transports/NativeAllowed.ts"), []);
});
