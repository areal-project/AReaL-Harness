import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";

import { cn } from "../../lib/utils.js";

const inputVariants = cva("aui-input ui-control", {
  variants: {
    variant: {
      default: "",
      bare: "aui-input-bare",
      "inline-heading": "aui-input-inline-heading",
      "inline-subtle": "aui-input-inline-subtle",
    },
    size: {
      xs: "aui-input-xs",
      sm: "aui-input-sm",
      default: "aui-input-default",
      lg: "aui-input-lg",
      touch: "aui-input-touch",
    },
    align: {
      start: "",
      center: "aui-input-center",
    },
    emphasis: {
      default: "",
      strong: "aui-input-strong",
    },
    endAction: {
      false: "",
      true: "aui-input-end-action",
    },
  },
  defaultVariants: {
    variant: "default",
    size: "default",
    align: "start",
    emphasis: "default",
    endAction: false,
  },
});

type InputVariantProps = VariantProps<typeof inputVariants>;

interface InputProps extends Omit<React.ComponentProps<"input">, "size">, InputVariantProps {
  htmlSize?: number;
}

const Input = React.forwardRef<HTMLInputElement, InputProps>(function Input(
  {
    className,
    htmlSize,
    variant = "default",
    size = "default",
    align = "start",
    emphasis = "default",
    endAction = false,
    type,
    ...props
  },
  ref,
) {
  return (
    <input
      ref={ref}
      type={type}
      size={htmlSize}
      data-aui-slot="input"
      data-slot="input"
      className={cn(inputVariants({ variant, size, align, emphasis, endAction }), className)}
      {...props}
    />
  );
});

export { Input, inputVariants, type InputProps };
