import assert from "node:assert/strict";
import { realpathSync, copyFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { checkBudget, lint, measure } from "../verification/style.mjs";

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
  checkBudget(counts, counts);
  for (const key of Object.keys(counts)) {
    assert.throws(() => checkBudget({ ...counts, [key]: counts[key] + 1 }, counts), /increased/);
    checkBudget({ ...counts, [key]: counts[key] - 1 }, counts);
  }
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
      import type { TaskChannelResponse } from "../../../gui/packages/workbench/client/desktop-contract/generated/management-tasks-protocol";
      import type { ContextUsageResponse } from "../../../gui/packages/runtime-client/core";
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
    Array(16).fill("areal-nsh(no-gui-imports)"),
  );
  assert.deepEqual(codes("features/AllowedImports.ts"), []);
});
