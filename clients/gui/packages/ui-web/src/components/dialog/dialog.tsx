import { usePortalContainer, UiLabel } from "../../provider.js";
import * as React from "react";
import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";

import { cn } from "../../lib/utils.js";
import { Button } from "../button/button.js";
import { CloseIcon as XIcon } from "../../icons.js";

function Dialog({ ...props }: React.ComponentProps<typeof DialogPrimitive.Root>) {
  return <DialogPrimitive.Root {...props} />;
}

function DialogTrigger({ ...props }: React.ComponentProps<typeof DialogPrimitive.Trigger>) {
  return (
    <DialogPrimitive.Trigger data-aui-slot="dialog-trigger" data-slot="dialog-trigger" {...props} />
  );
}

function DialogPortal({ ...props }: React.ComponentProps<typeof DialogPrimitive.Portal>) {
  return (
    <DialogPrimitive.Portal
      container={usePortalContainer()}
      data-aui-slot="dialog-portal"
      data-slot="dialog-portal"
      {...props}
    />
  );
}

function DialogClose({ ...props }: React.ComponentProps<typeof DialogPrimitive.Close>) {
  return <DialogPrimitive.Close data-aui-slot="dialog-close" data-slot="dialog-close" {...props} />;
}

function DialogOverlay({
  className,
  ...props
}: Omit<React.ComponentProps<typeof DialogPrimitive.Backdrop>, "className"> & {
  className?: string;
}) {
  return (
    <DialogPrimitive.Backdrop
      data-aui-slot="dialog-overlay"
      data-slot="dialog-overlay"
      className={cn(
        // Linux 旧标题栏避让让模态遮罩从 48px 以下开始，窗口顶部仍保持高亮且 tooltip 可见。
        // renderer 自绘窗控位于同一窗口，模态态应与其它平台一致覆盖完整视口。
        "aui-dialog-overlay",
        className,
      )}
      {...props}
    />
  );
}

// 圆角规范迁移：默认外壳统一 2xl，三个截图/附件预览入口显式保留 xl，内容层级独立计算。
function DialogContent({
  className,
  children,
  placement = "center",
  size = "default",
  showCloseButton = true,
  showOverlay = true,
  overlayClassName,
  closeLabel,
  ...props
}: Omit<React.ComponentProps<typeof DialogPrimitive.Popup>, "className"> & {
  className?: string;
  placement?: "center" | "bottom";
  size?: "sm" | "default" | "md" | "lg" | "fullscreen";
  showCloseButton?: boolean;
  showOverlay?: boolean;
  overlayClassName?: string;
  closeLabel?: string;
}) {
  return (
    <DialogPortal>
      {showOverlay ? <DialogOverlay className={overlayClassName} /> : null}
      <DialogPrimitive.Popup
        data-aui-slot="dialog-content"
        data-slot="dialog-content"
        data-size={size}
        className={cn(
          // Electron 自绘标题栏下，弹窗可能会落进窗口顶部的 drag 区域。
          // 如果不把弹窗内容整体标成 no-drag，右上角关闭按钮这类交互会被窗口拖拽命中吞掉。
          size === "fullscreen" ? "aui-dialog-content" : "aui-dialog-panel ui-popup",
          size !== "fullscreen" &&
            (placement === "bottom" ? "aui-dialog-bottom" : "aui-dialog-center"),
          // 居中模态弹窗默认内置宽度上限与视口留白，避免调用方漏传 size 时撑成全屏横幅。
          !className?.split(/\s+/).some((token) => token.startsWith("max-w-")) &&
            size === "default" &&
            placement === "center" &&
            "aui-dialog-default",
          size === "sm" && placement === "center" && "aui-dialog-sm",
          size === "md" && "aui-dialog-md",
          size === "lg" && "aui-dialog-lg",
          className,
        )}
        {...props}
      >
        {children}
        {showCloseButton && (
          <DialogPrimitive.Close
            data-aui-slot="dialog-close"
            data-slot="dialog-close"
            render={
              <Button
                type="button"
                variant="ghost"
                data-layout-role="overlay-affordance"
                className="aui-dialog-close"
                size="icon-sm"
              />
            }
          >
            <XIcon />
            <span className="aui-dialog-close-label">{closeLabel ?? <UiLabel name="close" />}</span>
          </DialogPrimitive.Close>
        )}
      </DialogPrimitive.Popup>
    </DialogPortal>
  );
}

function DialogHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-aui-slot="dialog-header"
      data-slot="dialog-header"
      className={cn("aui-dialog-header", className)}
      {...props}
    />
  );
}

function DialogFooter({
  className,
  showCloseButton = false,
  closeLabel,
  children,
  ...props
}: React.ComponentProps<"div"> & {
  showCloseButton?: boolean;
  closeLabel?: string;
}) {
  return (
    <div
      data-aui-slot="dialog-footer"
      data-slot="dialog-footer"
      className={cn("aui-dialog-footer", className)}
      {...props}
    >
      {children}
      {showCloseButton && (
        <DialogPrimitive.Close render={<Button variant="outline" />}>
          {closeLabel ?? <UiLabel name="action" />}
        </DialogPrimitive.Close>
      )}
    </div>
  );
}

function DialogTitle({
  className,
  ...props
}: Omit<React.ComponentProps<typeof DialogPrimitive.Title>, "className"> & { className?: string }) {
  return (
    <DialogPrimitive.Title
      data-aui-slot="dialog-title"
      data-slot="dialog-title"
      className={cn("aui-dialog-title", className)}
      {...props}
    />
  );
}

function DialogDescription({
  className,
  ...props
}: Omit<React.ComponentProps<typeof DialogPrimitive.Description>, "className"> & {
  className?: string;
}) {
  return (
    <DialogPrimitive.Description
      data-aui-slot="dialog-description"
      data-slot="dialog-description"
      className={cn("aui-dialog-description", className)}
      {...props}
    />
  );
}

export {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogOverlay,
  DialogPortal,
  DialogTitle,
  DialogTrigger,
};

export const DialogViewport = DialogPrimitive.Viewport;
export const DialogPopup = DialogPrimitive.Popup;
