import { Progress as Base } from "@base-ui/react/progress";

export function Progress(
  props: Pick<
    Base.Root.Props,
    "value" | "min" | "max" | "aria-label" | "aria-labelledby" | "aria-valuetext"
  >,
) {
  return (
    <Base.Root {...props} data-aui-slot="progress" data-slot="progress">
      <Base.Track className="aui-progress">
        <Base.Indicator className="aui-progress-2" />
      </Base.Track>
    </Base.Root>
  );
}
