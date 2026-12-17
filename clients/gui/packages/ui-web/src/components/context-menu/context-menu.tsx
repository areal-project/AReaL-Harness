import { usePortalContainer } from "../../provider.js";
import * as React from "react";
import { ContextMenu as ContextMenuPrimitive } from "@base-ui/react/context-menu";
import { DisclosureChevronIcon as ChevronRightIcon } from "../../icons.js";

import { cn } from "../../lib/utils.js";

type StyledProps<T extends React.ElementType> = Omit<React.ComponentProps<T>, "className"> & {
  className?: string;
};

function ContextMenu({ ...props }: StyledProps<typeof ContextMenuPrimitive.Root>) {
  return (
    <ContextMenuPrimitive.Root data-aui-slot="context-menu" data-slot="context-menu" {...props} />
  );
}

function ContextMenuTrigger({ ...props }: StyledProps<typeof ContextMenuPrimitive.Trigger>) {
  return (
    <ContextMenuPrimitive.Trigger
      data-aui-slot="context-menu-trigger"
      data-slot="context-menu-trigger"
      {...props}
    />
  );
}

function ContextMenuContent({
  className,
  side,
  align,
  sideOffset,
  ...props
}: StyledProps<typeof ContextMenuPrimitive.Popup> &
  Pick<
    React.ComponentProps<typeof ContextMenuPrimitive.Positioner>,
    "side" | "align" | "sideOffset"
  >) {
  const portalLabel = props["aria-label"];
  return (
    <ContextMenuPrimitive.Portal
      container={usePortalContainer()}
      role={portalLabel ? "region" : undefined}
      aria-label={portalLabel}
    >
      <ContextMenuPrimitive.Positioner
        side={side}
        align={align}
        sideOffset={sideOffset}
        collisionPadding={8}
        className="aui-context-menu-trigger"
      >
        <ContextMenuPrimitive.Popup
          data-aui-slot="context-menu-content"
          data-slot="context-menu-content"
          className={cn("aui-context-menu-content ui-popup", className)}
          {...props}
        />
      </ContextMenuPrimitive.Positioner>
    </ContextMenuPrimitive.Portal>
  );
}

function ContextMenuItem({
  className,
  inset,
  variant = "default",
  ...props
}: StyledProps<typeof ContextMenuPrimitive.Item> & {
  inset?: boolean;
  variant?: "default" | "destructive";
}) {
  return (
    <ContextMenuPrimitive.Item
      data-aui-group="context-menu-item"
      data-aui-slot="context-menu-item"
      data-slot="context-menu-item"
      data-inset={inset}
      data-variant={variant}
      className={cn("aui-context-menu-item", className)}
      {...props}
    />
  );
}

function ContextMenuSeparator({
  className,
  ...props
}: StyledProps<typeof ContextMenuPrimitive.Separator>) {
  return (
    <ContextMenuPrimitive.Separator
      data-layout-role="bleed-divider"
      data-aui-slot="context-menu-separator"
      data-slot="context-menu-separator"
      className={cn("aui-context-menu-separator", className)}
      {...props}
    />
  );
}

function ContextMenuSub({ ...props }: StyledProps<typeof ContextMenuPrimitive.SubmenuRoot>) {
  return (
    <ContextMenuPrimitive.SubmenuRoot
      data-aui-slot="context-menu-sub"
      data-slot="context-menu-sub"
      {...props}
    />
  );
}

function ContextMenuSubTrigger({
  className,
  inset,
  children,
  ...props
}: StyledProps<typeof ContextMenuPrimitive.SubmenuTrigger> & {
  inset?: boolean;
}) {
  return (
    <ContextMenuPrimitive.SubmenuTrigger
      data-aui-group="context-menu-sub-trigger"
      data-aui-slot="context-menu-sub-trigger"
      data-slot="context-menu-sub-trigger"
      data-inset={inset}
      className={cn("aui-context-menu-sub-trigger", className)}
      {...props}
    >
      {children}
      <ChevronRightIcon className="aui-context-menu-sub-trigger-chevron" />
    </ContextMenuPrimitive.SubmenuTrigger>
  );
}

function ContextMenuSubContent(props: React.ComponentProps<typeof ContextMenuContent>) {
  return (
    <ContextMenuContent
      side="right"
      align="start"
      sideOffset={2}
      data-aui-slot="context-menu-sub-content"
      data-slot="context-menu-sub-content"
      {...props}
    />
  );
}

export {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
};
