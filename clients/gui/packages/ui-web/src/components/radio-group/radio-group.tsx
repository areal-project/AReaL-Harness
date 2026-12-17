import { Radio as Base } from "@base-ui/react/radio";
export { RadioGroup } from "@base-ui/react/radio-group";

import { cn } from "../../lib/utils.js";
export function Radio<Value>({
  children,
  className,
  variant = "default",
  ...props
}: Omit<Base.Root.Props<Value>, "className" | "nativeButton" | "render"> & {
  className?: string;
  variant?: "row" | "default";
}) {
  return (
    <Base.Root
      {...props}
      nativeButton
      render={<button type="button" />}
      data-aui-slot="radio"
      data-slot="radio"
      className={cn(
        children ? "aui-radio" : "aui-radio-2",
        variant === "row" && "aui-radio-3",
        className,
      )}
    >
      {variant !== "row" && (
        <span className="aui-radio-4">
          <Base.Indicator
            data-aui-slot="radio-indicator"
            data-slot="radio-indicator"
            className="aui-radio-indicator"
          />
        </span>
      )}
      {children}
    </Base.Root>
  );
}
