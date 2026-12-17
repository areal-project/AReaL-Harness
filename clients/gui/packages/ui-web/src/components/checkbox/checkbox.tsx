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
      data-aui-slot="checkbox"
      data-slot="checkbox"
      className={chipLabel ? "aui-checkbox" : "aui-checkbox-standalone"}
    >
      {chipLabel || (
        <span className="aui-checkbox-box">
          <Base.Indicator className="aui-checkbox-indicator">
            {indeterminate ? (
              <Minus aria-hidden className="aui-checkbox-mark" />
            ) : (
              <Check aria-hidden className="aui-checkbox-mark" />
            )}
          </Base.Indicator>
        </span>
      )}
    </Base.Root>
  );
}
