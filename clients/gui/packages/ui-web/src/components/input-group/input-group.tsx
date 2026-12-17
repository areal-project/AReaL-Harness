"use client";

import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";

import { cn } from "../../lib/utils.js";
import { Button } from "../button/button.js";
import { Input, type InputProps } from "../input/input.js";
import { Textarea } from "../textarea/textarea.js";

function InputGroup({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-aui-group="input-group"
      data-aui-slot="input-group"
      data-slot="input-group"
      role="group"
      className={cn("aui-input-group", className)}
      {...props}
    />
  );
}

const inputGroupAddonVariants = cva("aui-input-group-adornment", {
  variants: {
    align: {
      "inline-start": "aui-input-group-inline-start",
      "inline-end": "aui-input-group-inline-end",
      "block-start": "aui-input-group-block-start",
      "block-end": "aui-input-group-block-end",
    },
  },
  defaultVariants: {
    align: "inline-start",
  },
});

function InputGroupAddon({
  className,
  align = "inline-start",
  ...props
}: React.ComponentProps<"div"> & VariantProps<typeof inputGroupAddonVariants>) {
  return (
    <div
      role="group"
      data-aui-slot="input-group-addon"
      data-slot="input-group-addon"
      data-align={align}
      className={cn(inputGroupAddonVariants({ align }), className)}
      onClick={(e) => {
        if ((e.target as HTMLElement).closest("button")) {
          return;
        }
        e.currentTarget.parentElement?.querySelector("input")?.focus();
      }}
      onKeyDown={(e) => {
        if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
          e.preventDefault();
          e.currentTarget.parentElement?.querySelector("input")?.focus();
        }
      }}
      {...props}
    />
  );
}

const inputGroupButtonVariants = cva("aui-input-group-addon", {
  variants: {
    size: {
      xs: "aui-input-group-addon-xs",
      sm: "aui-input-group-addon-sm",
      "icon-xs": "aui-input-group-addon-icon-xs",
      "icon-sm": "aui-input-group-addon-icon-sm",
    },
  },
  defaultVariants: {
    size: "xs",
  },
});

function InputGroupButton({
  className,
  type = "button",
  variant = "ghost",
  size = "xs",
  ...props
}: Omit<React.ComponentProps<typeof Button>, "size"> &
  VariantProps<typeof inputGroupButtonVariants>) {
  return (
    <Button
      type={type}
      data-size={size}
      variant={variant}
      className={cn(inputGroupButtonVariants({ size }), className)}
      {...props}
    />
  );
}

function InputGroupText({ className, ...props }: React.ComponentProps<"span">) {
  return <span className={cn("aui-input-group-addon-text", className)} {...props} />;
}

function InputGroupInput({ className, ...props }: InputProps) {
  return (
    <Input
      data-aui-slot="input-group-control"
      data-slot="input-group-control"
      className={cn("aui-input-group-control", className)}
      {...props}
    />
  );
}

function InputGroupTextarea({ className, ...props }: React.ComponentProps<"textarea">) {
  return (
    <Textarea
      data-aui-slot="input-group-control"
      data-slot="input-group-control"
      className={cn("aui-input-group-control-textarea", className)}
      {...props}
    />
  );
}

export {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupText,
  InputGroupInput,
  InputGroupTextarea,
};
