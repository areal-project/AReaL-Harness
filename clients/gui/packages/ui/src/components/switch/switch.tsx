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
      data-slot="switch"
      data-size={size}
      className={cn(
        "peer group/switch relative inline-flex min-h-6 shrink-0 items-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-input-border-focused/30 aria-invalid:ring-2 aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40 data-[disabled]:cursor-not-allowed data-[disabled]:opacity-(--opacity-disabled)",
        className,
      )}
      {...props}
    >
      <span className="pointer-events-none inline-flex items-center rounded-full ui-control transition-colors group-data-[size=default]/switch:p-[calc(var(--spacing-inline)/4)] group-data-[size=default]/switch:h-(--line-height-ui) group-data-[size=default]/switch:w-(--spacing-control-lg) group-data-[size=sm]/switch:p-px group-data-[size=sm]/switch:h-4 group-data-[size=sm]/switch:w-7 group-data-[checked]/switch:bg-brand group-data-[unchecked]/switch:bg-foreground/10">
        <SwitchPrimitive.Thumb
          data-slot="switch-thumb"
          className="pointer-events-none block rounded-full bg-control-thumb ring-0 ui-control transition-transform group-data-[size=default]/switch:size-(--icon-size-control) group-data-[size=sm]/switch:size-3.5 group-data-[size=default]/switch:data-[checked]:translate-x-[calc(var(--spacing-control-lg)-var(--icon-size-control)-var(--spacing-inline)/2)] group-data-[size=sm]/switch:data-[checked]:translate-x-[calc(100%-2px)] group-data-[size=default]/switch:data-[unchecked]:translate-x-0 group-data-[size=sm]/switch:data-[unchecked]:translate-x-0"
        />
      </span>
    </SwitchPrimitive.Root>
  );
}

export { Switch };
