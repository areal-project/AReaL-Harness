import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { Button as ButtonPrimitive } from "@base-ui/react/button";

import { cn } from "../../lib/utils.js";
import { TitleTooltip } from "../tooltip/tooltip.js";

// 大会话窗口 resize trace 显示基础按钮的 transition-all 会批量启动
// scrollbar-color/尺寸等非合成动画，放大主线程 style/layout 压力；只过渡颜色和合成层的 scale。
// 按下缩放给出即时反馈；菜单触发器跳过，避免与弹出的菜单同时变形。
const buttonVariants = cva("aui-button ui-control", {
  variants: {
    variant: {
      default: "aui-button-default",
      outline: "aui-button-outline",
      surface: "aui-button-surface",
      "destructive-subtle": "aui-button-destructive-subtle",
      secondary: "aui-button-secondary",
      ghost: "aui-button-ghost",
      "ghost-subtle": "aui-button-ghost-subtle",
      floating: "aui-button-floating",
      "inline-link": "aui-button-inline-link",
      "prose-link": "aui-button-prose-link",
      row: "aui-button-row",
      "media-trigger": "aui-button-media-trigger",
      "media-overlay": "aui-button-media-overlay",
      destructive: "aui-button-destructive",
      warning: "aui-button-warning",
      link: "aui-button-link",
    },
    size: {
      default: "aui-button-size-default",
      xs: "aui-button-xs",
      sm: "aui-button-sm",
      lg: "aui-button-lg",
      chip: "aui-button-chip",
      auto: "aui-button-auto",
      rail: "aui-button-rail",
      icon: "aui-button-icon",
      "icon-xs": "aui-button-icon-xs",
      "icon-sm": "aui-button-icon-sm",
      "icon-lg": "aui-button-icon-lg",
      none: "aui-button-none",
    },
    shape: {
      default: "",
      pill: "aui-button-pill",
    },
    align: {
      center: "aui-button-center",
      start: "aui-button-start",
    },
    active: {
      false: "",
      true: "aui-button-active",
    },
    wrap: {
      false: "",
      true: "aui-button-wrap",
    },
    revealOnGroupHover: {
      false: "",
      true: "aui-button-reveal",
    },
  },
  defaultVariants: {
    variant: "default",
    size: "default",
    shape: "default",
    align: "center",
    active: false,
    wrap: false,
    revealOnGroupHover: false,
  },
});

function Button({
  className,
  variant = "default",
  size = "default",
  shape = "default",
  align = "center",
  active = false,
  wrap = false,
  revealOnGroupHover = false,
  unstyled = false,
  title,
  ...props
}: Omit<React.ComponentProps<typeof ButtonPrimitive>, "className"> &
  VariantProps<typeof buttonVariants> & {
    className?: string;
    /** Retain Base UI behavior when an existing composition owns all appearance. */
    unstyled?: boolean;
  }) {
  const button = (
    <ButtonPrimitive
      {...(!unstyled && variant === "media-trigger" && { "data-layout-role": "clipped-media" })}
      data-aui-group="button"
      data-aui-slot="button"
      data-slot="button"
      data-variant={unstyled ? undefined : variant}
      data-size={unstyled ? undefined : size}
      data-active={active || undefined}
      className={
        unstyled
          ? className
          : cn(
              buttonVariants({
                variant,
                size,
                shape,
                align,
                active,
                wrap,
                revealOnGroupHover,
                className,
              }),
            )
      }
      {...props}
    />
  );
  // 原生 title 的延迟、外观和位置都与应用提示不同；title 统一渲染为共享提示。
  return <TitleTooltip title={title}>{button}</TitleTooltip>;
}

export { Button, buttonVariants };
