import { Progress as Base } from "@base-ui/react/progress";

export function Progress(
  props: Pick<
    Base.Root.Props,
    "value" | "min" | "max" | "aria-label" | "aria-labelledby" | "aria-valuetext"
  >,
) {
  return (
    <Base.Root {...props} data-slot="progress">
      <Base.Track className="h-2 overflow-hidden rounded-full bg-foreground/10">
        <Base.Indicator className="h-full bg-brand data-indeterminate:w-1/3 motion-safe:data-indeterminate:animate-pulse" />
      </Base.Track>
    </Base.Root>
  );
}
