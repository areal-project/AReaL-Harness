import { useUiLabels } from "../../provider.js";
import { cn } from "../../lib/utils.js";
import { LoaderIcon } from "lucide-react";
import { observeVisibleAnimation } from "../../lib/visible-animation.js";

function Spinner({ className, label, ...props }: React.ComponentProps<"svg"> & { label?: string }) {
  const labels = useUiLabels();
  return (
    <LoaderIcon
      ref={observeVisibleAnimation}
      role="status"
      aria-label={label ?? labels.spinner.loading}
      className={cn("aui-spinner areal-visible-spin", className)}
      {...props}
    />
  );
}

export { Spinner };
