import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const NSH_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const readNsh = (rel) => readFileSync(resolve(NSH_ROOT, rel), "utf8");

test("App and NativeSettingsWindow wire Window transparent alongside WINDOW_BACKDROP", () => {
  for (const rel of ["App.tsx", "features/settings/NativeSettingsWindow.tsx"]) {
    const src = readNsh(rel);
    assert.match(src, /backdrop=\{WINDOW_BACKDROP\}/, `${rel} must set backdrop={WINDOW_BACKDROP}`);
    assert.match(
      src,
      /transparent=\{transparentNavigation\(\)\}/,
      `${rel} must wire transparent={transparentNavigation()}`,
    );
  }
});

test("SidebarShell uses dual-theme vibrancy and AppShell keeps the main canvas opaque", () => {
  const sidebar = readNsh("app-shell/SidebarShell.tsx");
  assert.doesNotMatch(sidebar, /\bsidebarPanel\b/, "SidebarShell must not smother Light vibrancy with opaque sidebarPanel");
  assert.match(
    sidebar,
    /backgroundColor:\s*sidebarSurfaceTint\(colorScheme\(\),\s*windowState\(\)\?\.focused\s*\?\?\s*true\)/,
  );

  const shell = readNsh("app-shell/AppShell.tsx");
  assert.match(
    shell,
    /<ResizablePanel\s+class="flex-1 relative bg-background">/,
    "Main conversation/content pane must retain solid bg-background canvas",
  );
  assert.match(
    shell,
    /backgroundColor:\s*transparentNavigation\(\)\s*\?\s*"transparent"\s*:\s*surfacePalette\(colorScheme\(\)\)\.bg/,
    "ResizablePanelGroup must stay transparent when navigation vibrancy is enabled",
  );
});

test("floatingMaterialStyle configures Liquid Glass, blur fallback, continuous corners, and solid opaquePopover", () => {
  const material = readNsh("ui-kit/material.ts");
  assert.match(material, /FLOATING_GLASS_EFFECT\s*=\s*"regular"/);
  assert.match(material, /FLOATING_BACKDROP_FILTER\s*=\s*"blur\(24px\)"/);
  assert.match(material, /glassEffect:\s*FLOATING_GLASS_EFFECT/);
  assert.match(material, /backdropFilter:\s*FLOATING_BACKDROP_FILTER/);
  assert.match(material, /borderCurve:\s*tokens\.cornerCurve/);
});

test("Transcript restores bottom fadingEdgeLength and core chat cards use continuous corners", () => {
  const transcript = readNsh("features/chat/Transcript.tsx");
  assert.match(transcript, /fadingEdgeLength=\{EDGE_FADE\}/);
  assert.doesNotMatch(transcript, /fadingEdgeLength=\{\{[^}]*end:\s*0/);

  const userBubble = readNsh("features/chat/UserBubble.tsx");
  assert.match(userBubble, /borderCurve:\s*tokens\.cornerCurve/);
  assert.match(userBubble, /palette\.surfaceElevated/);
  assert.doesNotMatch(userBubble, /palette\.userBubble/);
});
