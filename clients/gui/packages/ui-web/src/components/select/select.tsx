"use client";
import { usePortalContainer } from "../../provider.js";

import * as React from "react";
import { Select as SelectPrimitive } from "@base-ui/react/select";
import { cva, type VariantProps } from "class-variance-authority";

import { cn } from "../../lib/utils.js";
import { ChevronDownIcon } from "lucide-react";
import { MenuSelectedIcon as CheckIcon } from "../../icons.js";

type StyledProps<T extends React.ElementType> = Omit<React.ComponentProps<T>, "className"> & {
  className?: string;
};

// resize 大会话时 Select trigger 跟随基础控件批量重排，
// transition-all 会把布局/滚动条相关属性也动画化；这里限定为颜色过渡。
const selectTriggerVariants = cva("aui-select ui-control", {
  variants: {
    variant: {
      input: "aui-select-input",
      default: "aui-select-default",
      outline: "aui-select-outline",
      secondary: "aui-select-secondary",
      ghost: "aui-select-ghost",
      destructive: "aui-select-destructive",
    },
    size: {
      xs: "aui-select-xs",
      sm: "aui-select-sm",
      default: "aui-select-default-size",
      lg: "aui-select-lg",
    },
  },
  defaultVariants: {
    variant: "input",
    size: "default",
  },
});

const Select = SelectPrimitive.Root;

function SelectGroup({ className, ...props }: StyledProps<typeof SelectPrimitive.Group>) {
  return (
    <SelectPrimitive.Group
      data-aui-slot="select-group"
      data-slot="select-group"
      className={cn("aui-select-group", className)}
      {...props}
    />
  );
}

function SelectValue({ className, ...props }: StyledProps<typeof SelectPrimitive.Value>) {
  return (
    <SelectPrimitive.Value
      data-aui-slot="select-value"
      data-slot="select-value"
      className={cn("aui-select-value", className)}
      {...props}
    />
  );
}

function SelectTrigger({
  className,
  variant = "input",
  size = "default",
  children,
  indicator,
  ...props
}: StyledProps<typeof SelectPrimitive.Trigger> &
  VariantProps<typeof selectTriggerVariants> & {
    indicator?: React.ReactNode;
  }) {
  return (
    <SelectPrimitive.Trigger
      data-aui-slot="select-trigger"
      data-slot="select-trigger"
      data-variant={variant}
      data-size={size}
      className={cn(selectTriggerVariants({ variant, size }), className)}
      {...props}
    >
      {children}
      <SelectPrimitive.Icon>
        {indicator ?? <ChevronDownIcon className="aui-select-trigger" />}
      </SelectPrimitive.Icon>
    </SelectPrimitive.Trigger>
  );
}

/** Popup placement and layering belong to the component, never the consumer. */
function SelectContent({
  className,
  children,
  align = "start",
  alignItemWithTrigger = false,
  ...props
}: StyledProps<typeof SelectPrimitive.Popup> &
  Pick<React.ComponentProps<typeof SelectPrimitive.Positioner>, "align" | "alignItemWithTrigger">) {
  const portalLabel = props["aria-label"];
  return (
    <SelectPrimitive.Portal
      container={usePortalContainer()}
      role={portalLabel ? "region" : undefined}
      aria-label={portalLabel}
    >
      <SelectPrimitive.Positioner
        align={align}
        alignItemWithTrigger={alignItemWithTrigger}
        sideOffset={2}
        className="aui-select-trigger-chevron"
      >
        <SelectPrimitive.Popup
          data-aui-slot="select-content"
          data-slot="select-content"
          className={cn("aui-select-content ui-popup", className)}
          {...props}
        >
          <SelectPrimitive.List className="aui-select-content-list">
            {children}
          </SelectPrimitive.List>
        </SelectPrimitive.Popup>
      </SelectPrimitive.Positioner>
    </SelectPrimitive.Portal>
  );
}

function SelectLabel({ className, ...props }: StyledProps<typeof SelectPrimitive.GroupLabel>) {
  return (
    <SelectPrimitive.GroupLabel
      data-aui-slot="select-label"
      data-slot="select-label"
      className={cn("aui-select-label", className)}
      {...props}
    />
  );
}

type SelectItemProps = StyledProps<typeof SelectPrimitive.Item> & {
  trailing?: React.ReactNode;
};

const SelectItem = React.forwardRef<React.ElementRef<typeof SelectPrimitive.Item>, SelectItemProps>(
  ({ className, children, trailing, ...props }, ref) => {
    return (
      <SelectPrimitive.Item
        ref={ref}
        data-aui-slot="select-item"
        data-slot="select-item"
        className={cn("aui-select-item", className)}
        {...props}
      >
        {trailing ? <span className="aui-select-item-trailing">{trailing}</span> : null}
        <span className="aui-select-item-indicator">
          <SelectPrimitive.ItemIndicator>
            <CheckIcon className="aui-select-item-check" />
          </SelectPrimitive.ItemIndicator>
        </span>
        <SelectPrimitive.ItemText>{children}</SelectPrimitive.ItemText>
      </SelectPrimitive.Item>
    );
  },
);

SelectItem.displayName = "SelectItem";

function SelectSeparator({ className, ...props }: StyledProps<typeof SelectPrimitive.Separator>) {
  return (
    <SelectPrimitive.Separator
      data-layout-role="bleed-divider"
      data-aui-slot="select-separator"
      data-slot="select-separator"
      className={cn("aui-select-separator", className)}
      {...props}
    />
  );
}

export {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
  selectTriggerVariants,
};
