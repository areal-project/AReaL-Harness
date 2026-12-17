import { NumberField } from "@base-ui/react/number-field";
import type { Ref } from "react";
import { inputVariants } from "../input/input.js";

type Props = Pick<
  NumberField.Root.Props,
  | "min"
  | "max"
  | "step"
  | "value"
  | "defaultValue"
  | "onValueChange"
  | "onValueCommitted"
  | "required"
  | "disabled"
  | "name"
  | "id"
  | "readOnly"
  | "aria-label"
  | "aria-labelledby"
> & { ref?: Ref<HTMLInputElement>; placeholder?: string; className?: string };

export function NumberInput({
  ref,
  placeholder,
  className,
  "aria-label": label,
  "aria-labelledby": labelledBy,
  ...props
}: Props) {
  return (
    <NumberField.Root {...props} className={className} format={{ useGrouping: false }}>
      <NumberField.Input
        ref={ref}
        aria-label={label}
        aria-labelledby={labelledBy}
        placeholder={placeholder}
        className={inputVariants()}
      />
    </NumberField.Root>
  );
}
