import type { SessionDraft } from "./editors";
import type {
  WorkbenchEnvironment,
  WorkbenchSnapShotSettings,
  LocalDesktopResourceHook,
} from "../../../../gui/packages/client/generated/host-protocol";

// 仅供视觉演示。测试入口对生成快照所用的传输帧逐一做协议校验。
export const settingsPreviewHook: LocalDesktopResourceHook = {
  name: "Format files",
  event: "PostToolUse",
  matcher: "Write",
  argv: ["formatter", "--check"],
  timeoutMs: 10000,
};
export const settingsPreviewSession: SessionDraft = {
  baseRevision: 4,
  model: { providerId: "local", modelId: "default" },
  options: {
    permissionPreset: "ask",
    readOnly: false,
    maxModelRounds: 64,
    appendInstructions: "Run the focused tests first.",
  },
  skillMode: "custom",
  selectedSkills: [{ id: "review", revision: "1" }],
  parameters: { temperature: 0.7, maxOutputTokens: 4096 },
};
export const settingsPreviewEnvironment: WorkbenchEnvironment = {
  id: "dev",
  name: "Development",
  setup: {
    default: "pnpm install",
    macos: "pnpm install --offline",
    linux: "pnpm install --frozen-lockfile",
  },
  cleanup: { default: "" },
  actions: [{ id: "test", name: "Test", script: { default: "pnpm test" } }],
};
export const settingsPreviewCapture: WorkbenchSnapShotSettings = {
  snapShotEnabled: false,
  snapShotIncludeAccessibility: false,
  snapShotShortcut: { kind: "both-shift-keys" },
  snapShotPlaySound: true,
  snapShotSound: "soft-pop",
  snapShotFlash: true,
  snapShotAnimations: true,
};
