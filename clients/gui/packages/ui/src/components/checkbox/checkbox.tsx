import { Checkbox as Base } from "@base-ui/react/checkbox";
import { Check, Minus } from "lucide-react";

export function Checkbox({
  indeterminate,
  chipLabel,
  ...props
}: Omit<Base.Root.Props, "render" | "nativeButton" | "children" | "className"> & {
  chipLabel?: string;
}) {
  return (
    <Base.Root
      {...props}
      nativeButton
      render={<button type="button" />}
      indeterminate={indeterminate}
      data-slot="checkbox"
      className={
        chipLabel
          ? "inline-flex min-h-control min-w-[calc(var(--spacing-field)*3)] cursor-pointer items-center justify-center rounded-control border border-border bg-background px-[calc(var(--spacing-inline)*1.5)] py-[calc(var(--spacing-inline)*0.75)] text-muted-foreground hover:bg-accent hover:text-foreground data-checked:border-foreground data-checked:bg-accent data-checked:text-foreground focus-visible:ring-2 focus-visible:ring-ring data-disabled:opacity-(--opacity-disabled)"
          : "inline-flex size-6 shrink-0 items-center justify-center rounded-sm align-middle focus-visible:ring-2 focus-visible:ring-brand data-disabled:opacity-(--opacity-disabled)"
      }
    >
      {chipLabel || (
        <span className="flex size-4 items-center justify-center rounded-sm border border-input-border bg-input">
          <Base.Indicator className="rounded-sm bg-primary text-primary-foreground">
            {indeterminate ? (
              <Minus aria-hidden className="size-4" />
            ) : (
              <Check aria-hidden className="size-4" />
            )}
          </Base.Indicator>
        </span>
      )}
    </Base.Root>
  );
}
