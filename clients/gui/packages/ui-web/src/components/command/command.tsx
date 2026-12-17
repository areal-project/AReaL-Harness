import { useUiLabels } from "../../provider.js";
import * as React from "react";
import { Command as CommandPrimitive } from "cmdk";

import { cn } from "../../lib/utils.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "../dialog/dialog.js";
import { InputGroup, InputGroupAddon } from "../input-group/input-group.js";
import { SearchIcon, CheckIcon } from "lucide-react";

function Command({
  className,
  loop = false,
  variant = "default",
  ...props
}: React.ComponentProps<typeof CommandPrimitive> & {
  variant?: "default" | "embedded";
}) {
  return (
    <CommandPrimitive
      data-aui-slot="command"
      data-slot="command"
      loop={loop}
      className={cn(variant === "embedded" ? "aui-command" : "aui-command-panel", className)}
      {...props}
    />
  );
}

function CommandDialog({
  title,
  description,
  children,
  className,
  showCloseButton = false,
  ...props
}: Omit<React.ComponentProps<typeof Dialog>, "children"> & {
  children?: React.ReactNode;
  title?: string;
  description?: string;
  className?: string;
  showCloseButton?: boolean;
}) {
  const labels = useUiLabels();
  return (
    <Dialog {...props}>
      <DialogContent
        className={cn("aui-command-dialog", className)}
        showCloseButton={showCloseButton}
      >
        <DialogHeader className="aui-command-heading">
          <DialogTitle>{title ?? labels.command.title}</DialogTitle>
          <DialogDescription>{description ?? labels.command.description}</DialogDescription>
        </DialogHeader>
        {children}
      </DialogContent>
    </Dialog>
  );
}

function CommandInput({
  className,
  inputGroupClassName,
  ...props
}: React.ComponentProps<typeof CommandPrimitive.Input> & {
  inputGroupClassName?: string;
}) {
  return (
    <div
      data-aui-slot="command-input-wrapper"
      data-slot="command-input-wrapper"
      className="aui-command-input-wrapper"
    >
      <InputGroup className={cn("aui-command-input-wrapper-field", inputGroupClassName)}>
        <CommandPrimitive.Input
          data-aui-slot="command-input"
          data-slot="command-input"
          className={cn("aui-command-input", className)}
          {...props}
        />
        <InputGroupAddon>
          <SearchIcon className="aui-command-input-icon" />
        </InputGroupAddon>
      </InputGroup>
    </div>
  );
}

function CommandList({ className, ...props }: React.ComponentProps<typeof CommandPrimitive.List>) {
  return (
    <CommandPrimitive.List
      data-aui-slot="command-list"
      data-slot="command-list"
      className={cn("aui-command-list scrollbar-hide", className)}
      {...props}
    />
  );
}

function CommandEmpty({
  className,
  density = "default",
  ...props
}: React.ComponentProps<typeof CommandPrimitive.Empty> & {
  density?: "default" | "compact";
}) {
  return (
    <CommandPrimitive.Empty
      data-aui-slot="command-empty"
      data-slot="command-empty"
      className={cn(
        density === "compact" ? "aui-command-empty" : "aui-command-empty-default",
        className,
      )}
      {...props}
    />
  );
}

function CommandGroup({
  className,
  divided = false,
  ...props
}: React.ComponentProps<typeof CommandPrimitive.Group> & {
  divided?: boolean;
}) {
  return (
    <CommandPrimitive.Group
      data-aui-slot="command-group"
      data-slot="command-group"
      className={cn("aui-command-group", divided && "aui-command-group-divided", className)}
      {...props}
    />
  );
}

function CommandSeparator({
  className,
  ...props
}: React.ComponentProps<typeof CommandPrimitive.Separator>) {
  return (
    <CommandPrimitive.Separator
      data-layout-role="bleed-divider"
      data-aui-slot="command-separator"
      data-slot="command-separator"
      className={cn("aui-command-separator", className)}
      {...props}
    />
  );
}

function CommandItem({
  className,
  children,
  active = false,
  size = "default",
  ...props
}: React.ComponentProps<typeof CommandPrimitive.Item> & {
  active?: boolean;
  size?: "default" | "md" | "icon";
}) {
  return (
    <CommandPrimitive.Item
      data-aui-group="command-item"
      data-aui-slot="command-item"
      data-slot="command-item"
      data-active={active || undefined}
      className={cn(
        // cmdk 键盘上下键只会切换 data-selected，之前没有同步背景色，
        // 导致键盘选中态和鼠标 hover 态看起来不是同一个状态。这里让两者共用 menu-hover。
        "aui-command-item",
        size === "icon"
          ? "aui-command-item-icon"
          : size === "md"
            ? "aui-command-item-medium"
            : "aui-command-item-default",
        active && "aui-command-item-active",
        className,
      )}
      {...props}
    >
      {children}
      <CheckIcon className="aui-command-item-mark" />
    </CommandPrimitive.Item>
  );
}

function CommandShortcut({ className, ...props }: React.ComponentProps<"span">) {
  return (
    <span
      data-aui-slot="command-shortcut"
      data-slot="command-shortcut"
      className={cn("aui-command-shortcut", className)}
      {...props}
    />
  );
}

export {
  Command,
  CommandDialog,
  CommandInput,
  CommandList,
  CommandEmpty,
  CommandGroup,
  CommandItem,
  CommandShortcut,
  CommandSeparator,
};
