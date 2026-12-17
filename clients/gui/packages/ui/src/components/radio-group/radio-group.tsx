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
      data-slot="radio"
      className={cn(
        children
          ? "inline-flex min-h-6 min-w-6 items-center gap-inline text-left focus-visible:ring-2 focus-visible:ring-brand data-disabled:opacity-(--opacity-disabled)"
          : "inline-flex size-6 shrink-0 items-center justify-center rounded-full align-middle focus-visible:ring-2 focus-visible:ring-brand data-disabled:opacity-(--opacity-disabled)",
        variant === "row" &&
          "flex w-full min-h-control-lg cursor-pointer justify-between rounded-dialog px-inline py-[calc(var(--spacing-inline)*3/4)] text-ui-base enabled:hover:bg-hover focus-visible:bg-hover disabled:cursor-default disabled:text-foreground-subtle",
        className,
      )}
    >
      {variant !== "row" && (
        <span className="flex size-4 shrink-0 items-center justify-center rounded-full border border-input-border bg-input">
          <Base.Indicator data-slot="radio-indicator" className="size-2 rounded-full bg-primary" />
        </span>
      )}
      {children}
    </Base.Root>
  );
}
