import { ModeAWindow } from "areal-nsh-native";

export type ModeAPolicy = { windowInstanceId: string; boundPort: number } & (
  | { surface: "settings"; windowRole?: "child_window" }
  | { surface: "tasks" | "bots"; windowRole?: "main_slot" | "child_window" }
  | { surface: "trajectory"; windowRole?: "main_slot" | "child_window"; projectId: string; threadId: string }
);

export type ModeAWindowClass = {
  new(): Pick<ModeAWindow, "register" | "arm" | "revoke">;
  assetPort(): number;
  releaseIdleAssets?(): void;
};
export { ModeAWindow };

// 在创建窗口前调用。标记独占 allowNavigation，未打补丁的后端也不会允许回环 HTTP。
export function registerModeA(policy: ModeAPolicy, parent?: {
  connection: string; host: string; generation: string; origin: string;
}, Window: ModeAWindowClass = ModeAWindow) {
  const window = new Window();
  let marker: string;
  try {
    marker = window.register(JSON.stringify(policy));
  } catch (error) {
    Window.releaseIdleAssets?.();
    throw error;
  }
  if (parent) {
    try {
      if (!window.arm(parent.connection, parent.host, parent.generation, parent.origin))
        throw Error("Asset lease unavailable");
    } catch (error) {
      window.revoke();
      Window.releaseIdleAssets?.();
      throw error;
    }
  }
  return {
    props: { incognito: true, allowNavigation: [marker] },
    revoke: () => window.revoke(),
  };
}
