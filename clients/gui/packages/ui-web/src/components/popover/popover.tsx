"use client";
import { usePortalContainer } from "../../provider.js";

import * as React from "react";
import { Popover as PopoverPrimitive } from "@base-ui/react/popover";
import { cn } from "../../lib/utils.js";

type StyledProps<T extends React.ElementType> = Omit<React.ComponentProps<T>, "className"> & {
  className?: string;
};
const Popover = PopoverPrimitive.Root;
const PopoverTrigger = PopoverPrimitive.Trigger;

function PopoverContent({
  className,
  align = "center",
  side = "bottom",
  sideOffset = 4,
  anchor,
  variant = "default",
  keepMounted = false,
  ...props
}: StyledProps<typeof PopoverPrimitive.Popup> &
  Pick<
    React.ComponentProps<typeof PopoverPrimitive.Positioner>,
    "align" | "side" | "sideOffset" | "anchor"
  > & {
    variant?: "default" | "menu" | "compact" | "flush";
    keepMounted?: boolean;
  }) {
  return (
    <PopoverPrimitive.Portal container={usePortalContainer()} keepMounted={keepMounted}>
      <PopoverPrimitive.Positioner
        anchor={anchor}
        align={align}
        side={side}
        sideOffset={sideOffset}
        collisionPadding={8}
        className="aui-popover"
      >
        <PopoverPrimitive.Popup
          data-aui-slot="popover-content"
          data-slot="popover-content"
          className={cn(
            "aui-popover-content ui-popup scrollbar-hide",
            variant === "menu"
              ? "aui-popover-content-menu"
              : variant === "compact"
                ? "aui-popover-content-compact"
                : variant === "flush"
                  ? "aui-popover-content-flush"
                  : "aui-popover-content-default",
            className,
          )}
          {...props}
        />
      </PopoverPrimitive.Positioner>
    </PopoverPrimitive.Portal>
  );
}
function PopoverHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-aui-slot="popover-header"
      data-slot="popover-header"
      className={cn("aui-popover-header", className)}
      {...props}
    />
  );
}
function PopoverTitle({ className, ...props }: StyledProps<typeof PopoverPrimitive.Title>) {
  return (
    <PopoverPrimitive.Title
      data-aui-slot="popover-title"
      data-slot="popover-title"
      className={cn("aui-popover-title", className)}
      {...props}
    />
  );
}
function PopoverDescription({
  className,
  tone = "muted",
  ...props
}: StyledProps<typeof PopoverPrimitive.Description> & { tone?: "muted" | "foreground" }) {
  return (
    <PopoverPrimitive.Description
      data-aui-slot="popover-description"
      data-slot="popover-description"
      className={cn(
        tone === "foreground" ? "aui-popover-description" : "aui-popover-description-muted",
        className,
      )}
      {...props}
    />
  );
}
export { Popover, PopoverContent, PopoverDescription, PopoverHeader, PopoverTitle, PopoverTrigger };
