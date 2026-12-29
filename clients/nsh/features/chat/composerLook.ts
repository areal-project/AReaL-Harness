import type { ViewStyle } from "nsh";
import { cleanup, signal } from "nsh";
import { composerSurfaceColors } from "../../ui-kit/design";
import { hairlineTokens, surfacePalette, surfaceShadows, tokens } from "../../ui-kit/desktopTokens";

/** `#433` Option 1 底部右侧紧凑控件簇间距规范（pt）。 */
export const COMPOSER_CLUSTER_GAPS = {
  modelEffortGap: 2,
  pairToRingGap: 8,
  ringToActionGap: 6,
  actionButtonSize: 28,
} as const;

/** Send / Stop 按钮状态切换防抖阈值（ms），防止短轮次造成图标闪烁。 */
export const ACTION_HYSTERESIS_MS = 250;

/** 按 Stage 2 语义 Token 与 0.5pt 细线构建主输入卡片外框样式（零硬编码色值）。 */
export function composerCardStyle(
  scheme: "light" | "dark",
  options: { composing?: boolean; focused?: boolean; hasQueue?: boolean; dragging?: boolean } = {},
): ViewStyle {
  const palette = surfacePalette(scheme);
  const surface = composerSurfaceColors(scheme);
  const line = hairlineTokens(scheme);
  const borderColor = options.composing
    ? palette.warningText
    : options.focused
      ? line.strong
      : surface.border;
  return {
    borderRadius: 20,
    borderCurve: "continuous",
    borderWidth: options.composing ? 1 : line.width,
    borderColor: options.dragging ? undefined : borderColor,
    backgroundColor: surface.bg,
    boxShadow: [...surfaceShadows(scheme).composer],
    overflow: "hidden",
  };
}

/**
 * 250ms Send/Stop 迟滞控制器：
 * - 运行态进入/退出视觉指示默认经 `delayMs`（250ms）去抖，避免极短流式轮次造成按钮跳变；
 * - 用户显式触发 `commitImmediate`（如点击发送/停止）时立即生效不等待。
 */
export function createActionHysteresis(
  initialRunning: boolean,
  delayMs = ACTION_HYSTERESIS_MS,
) {
  const visualRunning = signal(initialRunning);
  let timer: ReturnType<typeof setTimeout> | null = null;
  let pendingTarget = initialRunning;

  const clear = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const sync = (actualRunning: boolean) => {
    pendingTarget = actualRunning;
    if (actualRunning === visualRunning()) {
      clear();
      return;
    }
    if (timer !== null) return;
    timer = setTimeout(() => {
      timer = null;
      visualRunning.set(pendingTarget);
    }, delayMs);
  };

  const commitImmediate = (nextRunning: boolean) => {
    clear();
    pendingTarget = nextRunning;
    visualRunning.set(nextRunning);
  };

  cleanup(clear);

  return {
    visualRunning,
    sync,
    commitImmediate,
    dispose: clear,
  };
}
