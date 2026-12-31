import { View, reduceMotion, signal, type ViewProps, type ViewStyle } from "nsh";
import { Icon } from "nsh-icon";

export type NavIconMotion = "spin" | "nudge" | "pop" | "tilt";

export const NAV_ICON_SPRING = "spring(360, 26)" as const;

export interface AnimatedNavIconProps {
  icon: string;
  size?: number;
  strokeWidth?: number;
  class?: string;
  motion?: NavIconMotion;
  hovered?: boolean;
  reducedMotion?: boolean;
  testID?: string;
}

export interface HoverRevealProps {
  visible: boolean;
  reducedMotion?: boolean;
  testID?: string;
  onFocusIn?: () => void;
  onFocusOut?: () => void;
  children?: ViewProps["children"];
}

/**
 * 计算侧栏项目操作等 hover 浮现控件的原生弹簧样式：
 * 静止态保持挂载（opacity: 0 + 轻微右移缩放，0 FPS），hover/focus 时按 spring(360, 26) 平滑显现；
 * 开启 reducedMotion 时立即关闭过渡与位移动效，直接切换可见性。
 */
export function hoverRevealStyle(visible: boolean, reduced: boolean): ViewStyle {
  if (reduced) {
    return {
      alignItems: "center",
      justifyContent: "center",
      flexShrink: 0,
      opacity: visible ? 1 : 0,
      transform: "none",
    };
  }
  return {
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
    opacity: visible ? 1 : 0,
    transitionProperty: "opacity, transform",
    transitionTimingFunction: NAV_ICON_SPRING,
    transform: visible ? "none" : "translateX(2px) scale(0.86)",
  };
}

/**
 * 保持子元素常驻节点树（确保自动化与键盘焦点可达），在静止态隐藏并在 hover/focus 时以原生弹簧显现。
 */
export function HoverReveal(props: HoverRevealProps) {
  const isReduced = () => Boolean(props.reducedMotion) || reduceMotion();
  return (
    <View
      testID={props.testID}
      onFocusIn={props.onFocusIn}
      onFocusOut={props.onFocusOut}
      style={hoverRevealStyle(props.visible, isReduced())}
    >
      {props.children}
    </View>
  );
}

/**
 * 计算原生 NSH 图标微动效样式：静止态零开销（transform: "none"），hover 时按 spring(360, 26)
 * 驱动轻量 transform；开启 reducedMotion 时立即关闭过渡与变换。
 */
export function animatedNavIconStyle(
  motion: NavIconMotion,
  active: boolean,
  reduced: boolean,
): ViewStyle {
  if (reduced) {
    return {
      alignItems: "center",
      justifyContent: "center",
      flexShrink: 0,
      opacity: 1,
      transform: "none",
    };
  }
  let transform = "none";
  if (active) {
    switch (motion) {
      case "spin":
        transform = "rotate(36deg)";
        break;
      case "tilt":
        transform = "rotate(-10deg) scale(1.06)";
        break;
      case "pop":
        transform = "scale(1.1)";
        break;
      case "nudge":
      default:
        transform = "translateX(1.5px) scale(1.06)";
        break;
    }
  }
  return {
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
    opacity: 1,
    transitionProperty: "opacity, transform",
    transitionTimingFunction: NAV_ICON_SPRING,
    transform,
  };
}

/**
 * 基于 MIT `nsh-icon-lucide` 与 NSH 0.11.1 原生 spring transition 的轻量导航图标容器。
 * 零新增依赖、静止态 0 FPS，并严格遵循系统与显式 `reducedMotion` 门控。
 */
export function AnimatedNavIcon(props: AnimatedNavIconProps) {
  const selfHovered = signal(false);
  const isHovered = () =>
    props.hovered !== undefined ? props.hovered : selfHovered();
  const isReduced = () => Boolean(props.reducedMotion) || reduceMotion();
  const motion = () => props.motion ?? "nudge";

  return (
    <View
      testID={props.testID}
      onMouseEnter={props.hovered === undefined ? () => selfHovered.set(true) : undefined}
      onMouseLeave={props.hovered === undefined ? () => selfHovered.set(false) : undefined}
      style={animatedNavIconStyle(motion(), isHovered(), isReduced())}
    >
      <Icon
        icon={props.icon}
        size={props.size ?? 15}
        strokeWidth={props.strokeWidth}
        class={props.class}
      />
    </View>
  );
}
