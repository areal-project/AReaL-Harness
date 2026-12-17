export const FONT_SIZES = Object.freeze([14, 18]);
export const STRESS_LABELS = Object.freeze({
  terminal: "AReaL-Harness 调度记录 #2026-12-17",
  files: "文件",
  "browser:a": "subdomain.example-workspace.internal",
  changes: "审查",
  "file:a": "very-long-workspace-configuration-file-name.tsx",
  "terminal:b": "项目工作区上下文与多代理调度状态总览",
});

// 在应用模块首次读取偏好之前写入，也支持没有挂载 useWorkbenchAppearance 的组件夹具。
export function seedPreferences({ fontSize, ...preferences }) {
  const key = "areal-gui:application-preferences";
  try {
    const raw = localStorage.getItem(key);
    let current = {};
    if (raw) {
      try {
        current = JSON.parse(raw);
      } catch {
        // 损坏的偏好由夹具重建。
      }
    }
    localStorage.setItem(
      key,
      JSON.stringify({ ...current, ...preferences, contentSize: fontSize }),
    );
    localStorage.setItem("areal-gui:font-size", String(fontSize));
  } catch {
    // 初始化脚本也会在禁止访问存储的沙箱子帧中执行。
  }
}

export async function applyDirtyEnvironment(page, fontSize) {
  await page.evaluate(seedPreferences, { fontSize });
  await page.evaluate(async (size) => {
    const root = document.documentElement;
    root.style.setProperty("--ui-font-size", size + "px");
    root.style.setProperty("--content-font-size", size + "px");
    root.getBoundingClientRect();
    await document.fonts.ready;
  }, fontSize);
}
