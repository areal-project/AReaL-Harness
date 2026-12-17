import { Slider as Base } from "@base-ui/react/slider";
import { cn } from "../../lib/utils.js";

type Props = Omit<
  Base.Root.Props<number>,
  "children" | "className" | "orientation" | "thumbAlignment"
> & { className?: string; customTrack?: boolean; "aria-label": string };
export function Slider({
  customTrack,
  className,
  "aria-label": label,
  "aria-valuetext": text,
  ...props
}: Props) {
  return (
    <Base.Root
      {...props}
      thumbAlignment="edge"
      className={cn("w-full min-w-control-lg", className)}
    >
      <Base.Control
        data-slot="slider-control"
        className="relative flex h-control w-full touch-none items-center select-none"
      >
        {!customTrack && (
          <Base.Track className="h-1 w-full rounded-full bg-foreground/15">
            <Base.Indicator className="h-full rounded-full bg-brand" />
          </Base.Track>
        )}
        <Base.Thumb
          data-slot="slider-thumb"
          aria-label={label}
          aria-valuetext={text}
          className="size-control rounded-full border border-border bg-control-thumb shadow-subtle has-focus-visible:ring-2 has-focus-visible:ring-brand"
        />
      </Base.Control>
    </Base.Root>
  );
}
