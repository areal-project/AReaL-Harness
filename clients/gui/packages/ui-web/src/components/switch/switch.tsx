import * as React from "react";
import { Switch as SwitchPrimitive } from "@base-ui/react/switch";

import { cn } from "../../lib/utils.js";

function Switch({
  className,
  size = "default",
  ...props
}: Omit<React.ComponentProps<typeof SwitchPrimitive.Root>, "className"> & { className?: string } & {
  size?: "sm" | "default";
}) {
  return (
    <SwitchPrimitive.Root
      nativeButton
      render={<button type="button" />}
      data-aui-group="switch"
      data-aui-slot="switch"
      data-slot="switch"
      data-size={size}
      className={cn("aui-switch peer", className)}
      {...props}
    >
      <span className="aui-switch-track ui-control">
        <SwitchPrimitive.Thumb
          data-aui-slot="switch-thumb"
          data-slot="switch-thumb"
          className="aui-switch-thumb ui-control"
        />
      </span>
    </SwitchPrimitive.Root>
  );
}

export { Switch };
