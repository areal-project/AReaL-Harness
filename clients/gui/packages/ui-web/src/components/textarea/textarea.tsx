import { forwardRef, type ComponentProps } from "react";

import { cn } from "../../lib/utils.js";

const Textarea = forwardRef<
  HTMLTextAreaElement,
  ComponentProps<"textarea"> & { variant?: "default" | "bare"; mono?: boolean }
>(function Textarea({ className, variant = "default", mono = false, ...props }, ref) {
  return (
    <textarea
      ref={ref}
      data-aui-slot="textarea"
      data-slot="textarea"
      data-variant={variant}
      className={cn(
        variant === "bare" ? "aui-textarea" : "aui-textarea-field",
        mono && "aui-textarea-mono",
        className,
      )}
      {...props}
    />
  );
});
Textarea.displayName = "Textarea";

export { Textarea };
