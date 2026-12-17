import { usePortalContainer } from "../../provider.js";
import * as React from "react";
import { Menu as DropdownMenuPrimitive } from "@base-ui/react/menu";
import {
  DisclosureChevronIcon as ChevronRightIcon,
  MenuSelectedIcon as CheckIcon,
} from "../../icons.js";

import { cn } from "../../lib/utils.js";

type StyledProps<T extends React.ElementType> = Omit<React.ComponentProps<T>, "className"> & {
  className?: string;
};

function DropdownMenu({ ...props }: StyledProps<typeof DropdownMenuPrimitive.Root>) {
  return (
    <DropdownMenuPrimitive.Root
      data-aui-slot="dropdown-menu"
      data-slot="dropdown-menu"
      {...props}
    />
  );
}

function DropdownMenuPortal({ ...props }: StyledProps<typeof DropdownMenuPrimitive.Portal>) {
  return (
    <DropdownMenuPrimitive.Portal
      container={usePortalContainer()}
      data-aui-slot="dropdown-menu-portal"
      data-slot="dropdown-menu-portal"
      {...props}
    />
  );
}

function DropdownMenuTrigger({ ...props }: StyledProps<typeof DropdownMenuPrimitive.Trigger>) {
  return (
    <DropdownMenuPrimitive.Trigger
      data-aui-slot="dropdown-menu-trigger"
      data-slot="dropdown-menu-trigger"
      {...props}
    />
  );
}

function DropdownMenuContent({
  className,
  side = "bottom",
  align = "start",
  sideOffset = 2,
  ...props
}: StyledProps<typeof DropdownMenuPrimitive.Popup> &
  Pick<
    React.ComponentProps<typeof DropdownMenuPrimitive.Positioner>,
    "side" | "align" | "sideOffset"
  >) {
  const portalLabel = props["aria-label"];
  return (
    <DropdownMenuPrimitive.Portal
      container={usePortalContainer()}
      role={portalLabel ? "region" : undefined}
      aria-label={portalLabel}
    >
      <DropdownMenuPrimitive.Positioner
        side={side}
        align={align}
        sideOffset={sideOffset}
        collisionPadding={8}
        className="aui-dropdown-menu-trigger"
      >
        <DropdownMenuPrimitive.Popup
          data-aui-slot="dropdown-menu-content"
          data-slot="dropdown-menu-content"
          className={cn("aui-dropdown-menu-content ui-popup", className)}
          {...props}
        />
      </DropdownMenuPrimitive.Positioner>
    </DropdownMenuPrimitive.Portal>
  );
}

function DropdownMenuGroup({
  className,
  ...props
}: StyledProps<typeof DropdownMenuPrimitive.Group>) {
  return (
    <DropdownMenuPrimitive.Group
      data-aui-slot="dropdown-menu-group"
      data-slot="dropdown-menu-group"
      className={cn("aui-dropdown-menu-group", className)}
      {...props}
    />
  );
}

function DropdownMenuItem({
  className,
  inset,
  variant = "default",
  ...props
}: StyledProps<typeof DropdownMenuPrimitive.Item> & {
  inset?: boolean;
  variant?: "default" | "destructive";
}) {
  return (
    <DropdownMenuPrimitive.Item
      data-aui-group="dropdown-menu-item"
      data-aui-slot="dropdown-menu-item"
      data-slot="dropdown-menu-item"
      data-inset={inset}
      data-variant={variant}
      className={cn("aui-dropdown-menu-item", className)}
      {...props}
    />
  );
}

function DropdownMenuCheckboxItem({
  className,
  children,
  checked,
  inset,
  ...props
}: StyledProps<typeof DropdownMenuPrimitive.CheckboxItem> & {
  inset?: boolean;
}) {
  return (
    <DropdownMenuPrimitive.CheckboxItem
      data-aui-slot="dropdown-menu-checkbox-item"
      data-slot="dropdown-menu-checkbox-item"
      data-inset={inset}
      className={cn("aui-dropdown-menu-checkbox-item", className)}
      closeOnClick
      checked={checked}
      {...props}
    >
      <span
        className="aui-dropdown-menu-checkbox-item-mark"
        data-aui-slot="dropdown-menu-checkbox-item-indicator"
        data-slot="dropdown-menu-checkbox-item-indicator"
      >
        <DropdownMenuPrimitive.CheckboxItemIndicator>
          <CheckIcon className="aui-dropdown-menu-checkbox-item-indicator" />
        </DropdownMenuPrimitive.CheckboxItemIndicator>
      </span>
      {children}
    </DropdownMenuPrimitive.CheckboxItem>
  );
}

function DropdownMenuRadioGroup({
  className,
  ...props
}: StyledProps<typeof DropdownMenuPrimitive.RadioGroup>) {
  return (
    <DropdownMenuPrimitive.RadioGroup
      data-aui-slot="dropdown-menu-radio-group"
      data-slot="dropdown-menu-radio-group"
      className={cn("aui-dropdown-menu-group", className)}
      {...props}
    />
  );
}

function DropdownMenuRadioItem({
  className,
  children,
  inset,
  multiline = false,
  ...props
}: StyledProps<typeof DropdownMenuPrimitive.RadioItem> & {
  inset?: boolean;
  multiline?: boolean;
}) {
  return (
    <DropdownMenuPrimitive.RadioItem
      closeOnClick
      data-aui-slot="dropdown-menu-radio-item"
      data-slot="dropdown-menu-radio-item"
      data-inset={inset}
      className={cn(
        "aui-dropdown-menu-radio-item",
        multiline
          ? "aui-dropdown-menu-radio-item-multiline"
          : "aui-dropdown-menu-radio-item-single",
        className,
      )}
      {...props}
    >
      <span
        className="aui-dropdown-menu-checkbox-item-mark"
        data-aui-slot="dropdown-menu-radio-item-indicator"
        data-slot="dropdown-menu-radio-item-indicator"
      >
        <DropdownMenuPrimitive.RadioItemIndicator>
          <CheckIcon className="aui-dropdown-menu-checkbox-item-indicator" />
        </DropdownMenuPrimitive.RadioItemIndicator>
      </span>
      {children}
    </DropdownMenuPrimitive.RadioItem>
  );
}

function DropdownMenuLabel({
  className,
  inset,
  wrap = false,
  tone = "subtlest",
  ...props
}: StyledProps<typeof DropdownMenuPrimitive.GroupLabel> & {
  inset?: boolean;
  wrap?: boolean;
  tone?: "subtlest" | "subtle" | "default";
}) {
  return (
    <DropdownMenuPrimitive.GroupLabel
      data-aui-slot="dropdown-menu-label"
      data-slot="dropdown-menu-label"
      data-inset={inset}
      className={cn(
        "aui-dropdown-menu-label",
        wrap ? "aui-dropdown-menu-label-wrap" : "aui-dropdown-menu-label-truncate",
        tone === "default"
          ? "aui-dropdown-menu-label-default"
          : tone === "subtle"
            ? "aui-dropdown-menu-label-subtle"
            : "aui-dropdown-menu-label-subtlest",
        className,
      )}
      {...props}
    />
  );
}

function DropdownMenuSeparator({
  className,
  ...props
}: StyledProps<typeof DropdownMenuPrimitive.Separator>) {
  return (
    <DropdownMenuPrimitive.Separator
      data-layout-role="bleed-divider"
      data-aui-slot="dropdown-menu-separator"
      data-slot="dropdown-menu-separator"
      className={cn("aui-dropdown-menu-separator", className)}
      {...props}
    />
  );
}

function DropdownMenuShortcut({ className, ...props }: React.ComponentProps<"span">) {
  return (
    <span
      data-aui-slot="dropdown-menu-shortcut"
      data-slot="dropdown-menu-shortcut"
      className={cn("aui-dropdown-menu-shortcut", className)}
      {...props}
    />
  );
}

function DropdownMenuSub({ ...props }: StyledProps<typeof DropdownMenuPrimitive.SubmenuRoot>) {
  return (
    <DropdownMenuPrimitive.SubmenuRoot
      data-aui-slot="dropdown-menu-sub"
      data-slot="dropdown-menu-sub"
      {...props}
    />
  );
}

function DropdownMenuSubTrigger({
  className,
  inset,
  children,
  ...props
}: StyledProps<typeof DropdownMenuPrimitive.SubmenuTrigger> & {
  inset?: boolean;
}) {
  return (
    <DropdownMenuPrimitive.SubmenuTrigger
      data-aui-group="dropdown-menu-sub-trigger"
      data-aui-slot="dropdown-menu-sub-trigger"
      data-slot="dropdown-menu-sub-trigger"
      data-inset={inset}
      className={cn("aui-dropdown-menu-sub-trigger", className)}
      {...props}
    >
      {children}
      <ChevronRightIcon className="aui-dropdown-menu-sub-trigger-chevron" />
    </DropdownMenuPrimitive.SubmenuTrigger>
  );
}

function DropdownMenuSubContent(props: React.ComponentProps<typeof DropdownMenuContent>) {
  return (
    <DropdownMenuContent
      side="right"
      align="start"
      sideOffset={2}
      data-aui-slot="dropdown-menu-sub-content"
      data-slot="dropdown-menu-sub-content"
      {...props}
    />
  );
}

export {
  DropdownMenu,
  DropdownMenuPortal,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuItem,
  DropdownMenuCheckboxItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubTrigger,
  DropdownMenuSubContent,
};
