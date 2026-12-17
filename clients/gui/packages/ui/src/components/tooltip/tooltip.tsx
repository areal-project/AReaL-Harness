"use client";

import * as React from "react";
import { Tooltip as TooltipPrimitive } from "@base-ui/react/tooltip";
import { cn } from "../../lib/utils.js";

// 沿用 Base UI 的分组节奏：首个提示悬停约 600ms 才出现，之后 400ms 内移到相邻触发器立即切换。
// 0 延迟会让鼠标划过工具栏时接连弹出提示。
const TooltipProvider = TooltipPrimitive.Provider;

type CloseTooltip = () => void;
type ScrollTarget = Pick<Document, "addEventListener" | "removeEventListener">;
type ScrollableNode = { contains?: (node: unknown) => boolean };

// 滚动后指针下已是别的内容，悬停打开的提示会指向错位的触发器；键盘聚焦打开的保留。
// 仅当滚动容器包含触发器（或整页滚动）时关闭，避免对话流自动滚动打断固定 Composer 上的提示。
export function createHoverTooltipTracker(target: () => ScrollTarget | undefined) {
  const open = new Map<CloseTooltip, Element | undefined>();
  let listening: ScrollTarget | undefined;
  const dismissForScroll = (event?: Event) => {
    const scrollContainer = event?.target as ScrollableNode | null | undefined;
    const closing: CloseTooltip[] = [];
    for (const [close, trigger] of open) {
      const unrelatedContainer =
        trigger != null &&
        scrollContainer != null &&
        scrollContainer !== listening &&
        typeof scrollContainer.contains === "function" &&
        !scrollContainer.contains(trigger);
      if (unrelatedContainer) continue;
      open.delete(close);
      closing.push(close);
    }
    if (open.size === 0) stop();
    for (const close of closing) close();
  };
  const dismissAll = () => {
    const closing = [...open.keys()];
    open.clear();
    stop();
    for (const close of closing) close();
  };
  const stop = () => {
    listening?.removeEventListener("scroll", dismissForScroll, { capture: true });
    listening = undefined;
  };
  return {
    opened(close: CloseTooltip, trigger?: Element) {
      open.set(close, trigger);
      if (listening) return;
      listening = target();
      listening?.addEventListener("scroll", dismissForScroll, { capture: true, passive: true });
    },
    closed(close: CloseTooltip) {
      open.delete(close);
      if (open.size === 0) stop();
    },
    dismissAll,
  };
}

const hoverTooltips = createHoverTooltipTracker(() =>
  typeof document === "undefined" ? undefined : document,
);

function Tooltip<Payload>({
  actionsRef,
  onOpenChange,
  ...props
}: TooltipPrimitive.Root.Props<Payload>) {
  const localActionsRef = React.useRef<TooltipPrimitive.Root.Actions | null>(null);
  const actions = actionsRef ?? localActionsRef;
  const [close] = React.useState(() => () => actions.current?.close());
  React.useEffect(() => () => hoverTooltips.closed(close), [close]);
  return (
    <TooltipPrimitive.Root
      {...props}
      actionsRef={actions}
      onOpenChange={(open, details) => {
        // 程序回焦（如关闭弹窗回到触发按钮）不弹出滞留提示，保留真实键盘焦点提示能力。
        if (
          open &&
          details.reason === "trigger-focus" &&
          details.trigger instanceof HTMLElement &&
          details.trigger.dataset.suppressFocusTooltip === "true"
        ) {
          details.cancel();
          return;
        }
        if (open && details.reason === "trigger-hover")
          hoverTooltips.opened(close, details.trigger);
        else hoverTooltips.closed(close);
        onOpenChange?.(open, details);
      }}
    />
  );
}
const TooltipTrigger = TooltipPrimitive.Trigger;

function TooltipContent({
  className,
  side = "top",
  align = "center",
  anchor,
  portalLabel,
  sideOffset = 0,
  children,
  ...props
}: Omit<React.ComponentProps<typeof TooltipPrimitive.Popup>, "className"> & {
  className?: string;
  portalLabel?: string;
} & Pick<
    React.ComponentProps<typeof TooltipPrimitive.Positioner>,
    "side" | "align" | "sideOffset" | "anchor"
  >) {
  const landmark =
    portalLabel ?? props["aria-label"] ?? (typeof children === "string" ? children : undefined);
  return (
    <TooltipPrimitive.Portal role={landmark ? "region" : undefined} aria-label={landmark}>
      <TooltipPrimitive.Positioner
        side={side}
        anchor={anchor}
        align={align}
        sideOffset={sideOffset}
        collisionPadding={8}
        className="z-(--layer-tooltip)"
      >
        <TooltipPrimitive.Popup
          data-slot="tooltip-content"
          role="tooltip"
          className={cn(
            "ui-popup inline-flex w-fit max-w-[min(calc(var(--reading-width)/2),var(--available-width))] items-center gap-inline rounded-overlay border border-border bg-tooltip px-[calc(var(--spacing-inline)*1.5)] py-[calc(var(--spacing-inline)/2)] text-ui-sm/(--line-height-ui-sm) font-medium text-tooltip-foreground shadow-overlay has-data-[slot=kbd]:pr-[calc(var(--spacing-inline)/2)] **:data-[slot=kbd]:relative",
            className,
          )}
          {...props}
        >
          {children}
        </TooltipPrimitive.Popup>
      </TooltipPrimitive.Positioner>
    </TooltipPrimitive.Portal>
  );
}
/**
 * 代替浏览器原生 title：延迟、外观和位置与应用提示一致。title 为空时原样返回元素。
 * 元素本身成为触发器，不额外包一层 DOM。文字 title 同时写入 aria-description，
 * 保留原生 title 给辅助技术的说明；与 aria-label 相同时不重复。
 */
function TitleTooltip({
  title,
  children,
}: {
  title?: React.ReactNode;
  children: React.ReactElement<{ "aria-label"?: string }>;
}) {
  if (title === undefined || title === null || title === false || title === "") return children;
  const description =
    typeof title === "string" && children.props["aria-label"] !== title ? title : undefined;
  return (
    <Tooltip>
      <TooltipTrigger render={children} aria-description={description} />
      <TooltipContent sideOffset={2} className="text-left">
        <span className="whitespace-pre-line break-words">{title}</span>
      </TooltipContent>
    </Tooltip>
  );
}
export { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger, TitleTooltip };
