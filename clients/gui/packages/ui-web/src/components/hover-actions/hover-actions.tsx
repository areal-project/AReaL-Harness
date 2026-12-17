import * as React from "react";
import { cn } from "../../lib/utils.js";

// 操作区必须是行的直接子元素；显隐只改透明度，弹出层的锚点位置因此始终不变。
function HoverActions({
  className,
  overlay = false,
  ...props
}: React.ComponentProps<"span"> & { overlay?: boolean }) {
  return (
    <span
      {...(overlay && { "data-layout-role": "overlay-affordance" })}
      data-aui-slot="hover-actions"
      data-slot="hover-actions"
      className={cn("areal-hover-actions", className)}
      {...props}
    />
  );
}

export { HoverActions };
