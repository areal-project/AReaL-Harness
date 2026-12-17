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
      className={chipLabel ? "aui-checkbox" : "aui-checkbox-2"}
    >
      {chipLabel || (
        <span className="aui-checkbox-3">
          <Base.Indicator className="aui-checkbox-4">
            {indeterminate ? (
              <Minus aria-hidden className="aui-checkbox-5" />
            ) : (
              <Check aria-hidden className="aui-checkbox-5" />
            )}
          </Base.Indicator>
        </span>
      )}
    </Base.Root>
  );
}
