import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { Tabs as TabsPrimitive } from "@base-ui/react/tabs";

import { cn } from "../../lib/utils.js";

type StyledProps<T extends React.ElementType> = Omit<React.ComponentProps<T>, "className"> & {
  className?: string;
};

function Tabs({
  className,
  orientation = "horizontal",
  ...props
}: StyledProps<typeof TabsPrimitive.Root>) {
  return (
    <TabsPrimitive.Root
      data-aui-group="tabs"
      data-aui-slot="tabs"
      data-slot="tabs"
      orientation={orientation}
      className={cn("aui-tabs", className)}
      {...props}
    />
  );
}

const tabsListVariants = cva("aui-tabs-list", {
  variants: {
    variant: {
      default: "aui-tabs-default",
      line: "aui-tabs-line",
      strip: "aui-tabs-strip scrollbar-hide",
    },
  },
  defaultVariants: {
    variant: "default",
  },
});

function TabsList({
  className,
  variant = "default",
  activateOnFocus = true,
  ...props
}: StyledProps<typeof TabsPrimitive.List> & VariantProps<typeof tabsListVariants>) {
  return (
    <TabsPrimitive.List
      activateOnFocus={activateOnFocus}
      data-aui-group="tabs-list"
      data-aui-slot="tabs-list"
      data-slot="tabs-list"
      data-variant={variant}
      className={cn(tabsListVariants({ variant }), className)}
      {...props}
    />
  );
}

function TabsTrigger({ className, ...props }: StyledProps<typeof TabsPrimitive.Tab>) {
  return (
    <TabsPrimitive.Tab
      data-aui-slot="tabs-trigger"
      data-slot="tabs-trigger"
      className={cn(
        "aui-tabs-trigger ui-control",
        "aui-tabs-trigger-line",
        "aui-tabs-trigger-strip",
        "aui-tabs-trigger-active",
        "aui-tabs-trigger-indicator",
        className,
      )}
      {...props}
    />
  );
}

function TabsContent({ className, ...props }: StyledProps<typeof TabsPrimitive.Panel>) {
  return (
    <TabsPrimitive.Panel
      data-aui-slot="tabs-content"
      data-slot="tabs-content"
      className={cn("aui-tabs-content", className)}
      {...props}
    />
  );
}

export { Tabs, TabsList, TabsTrigger, TabsContent, tabsListVariants };
