import type { ComponentProps, ReactNode } from "react";
import { Button } from "@areal/ui-web";
import { cn } from "@areal/ui-web/cn";

/** Leading and trailing actions are supplied by the host. */
export function ComposerToolbar({
  leading,
  trailing,
  className,
  ...props
}: Omit<ComponentProps<"div">, "children"> & { leading: ReactNode; trailing: ReactNode }) {
  return (
    <div {...props} className={cn("group/toolbar composer-toolbar", className)}>
      <div className="flex min-w-0 flex-1 items-center" data-composer-leading-actions>
        <div className="flex shrink-0 items-center gap-1" data-composer-leading-content>
          {leading}
        </div>
      </div>
      <div
        className="ml-auto flex shrink-0 items-center justify-end gap-1.5"
        data-composer-trailing-actions
      >
        {trailing}
      </div>
    </div>
  );
}

// 输入区主动作（发送/继续）的外观属于对话组合，不进入基础 Button 的变体表。
// 发送、停止与禁用条件仍由宿主决定；当上方已有审批/提问卡承担主按钮时，可降权为 secondary 避免单屏双实心主按钮争抢焦点。
const composerActionClasses =
  "composer-primary-action rounded-pill gap-1 bg-foreground text-ui-base text-background hover:bg-foreground/90 disabled:bg-secondary disabled:text-foreground-subtlest disabled:opacity-100";
const composerSecondaryActionClasses =
  "composer-secondary-action rounded-pill gap-1 border border-border bg-secondary text-ui-base text-foreground-subtle hover:bg-hover hover:text-foreground disabled:opacity-50";

/** Primary composer action (send/continue/stop). Behavior stays with the host. */
export function ComposerActionButton({
  className,
  size = "icon",
  mode,
  emphasis = "primary",
  children,
  ...props
}: ComponentProps<typeof Button> & {
  mode?: "send" | "stop" | "continue";
  emphasis?: "primary" | "secondary";
}) {
  return (
    <Button
      {...props}
      size={size}
      data-action-mode={mode}
      data-action-emphasis={emphasis}
      className={cn(
        // 透明命中层止于按钮边界，保留背景圆角和相邻控件的间隙。
        size === "icon" && "relative after:absolute after:inset-0",
        emphasis === "secondary" ? composerSecondaryActionClasses : composerActionClasses,
        className,
      )}
    >
      {children ??
        (mode ? (
          <svg
            width="16"
            height="16"
            viewBox="0 0 16 16"
            fill="none"
            aria-hidden="true"
            className="composer-action-morph"
          >
            {mode === "stop" ? (
              <rect x="4" y="4" width="8" height="8" rx="1.5" fill="currentColor" />
            ) : (
              <path
                d="M8 12.5V3.5M8 3.5L4.25 7.25M8 3.5L11.75 7.25"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            )}
          </svg>
        ) : null)}
    </Button>
  );
}
