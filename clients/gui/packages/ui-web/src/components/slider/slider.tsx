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
      className={cn(
        "aui-slider",
        customTrack ? "aui-slider-custom" : "aui-slider-default",
        className,
      )}
    >
      <Base.Control
        data-aui-slot="slider-control"
        data-slot="slider-control"
        className="aui-slider-control"
      >
        {!customTrack && (
          <Base.Track className="aui-slider-control-track">
            <Base.Indicator className="aui-slider-control-indicator" />
          </Base.Track>
        )}
        <Base.Thumb
          data-aui-slot="slider-thumb"
          data-slot="slider-thumb"
          aria-label={label}
          aria-disabled={props["aria-disabled"]}
          // Base UI 只把 aria-disabled 留在拇指外层，键盘焦点实际在内部 range 上。
          inputRef={(input) => {
            if (input)
              input.ariaDisabled =
                props["aria-disabled"] == null ? null : String(props["aria-disabled"]);
          }}
          aria-valuetext={text}
          className="aui-slider-thumb"
        />
      </Base.Control>
    </Base.Root>
  );
}
