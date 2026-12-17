import {
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
  type CSSProperties,
  type ReactNode,
} from "react";
import { observeResize } from "@areal/ui-web/observe-resize";
import { usePanelMotion } from "./panel-motion.js";
import { cn } from "@areal/ui-web/cn";

/** Layout only: the host owns navigation, preferred width and persistence. */
export function WorkbenchShell({
  windowInset,
  className,
  style,
  ...props
}: ComponentProps<"div"> & { windowInset?: number }) {
  return (
    <div
      {...props}
      className={cn("areal-workbench", className)}
      style={
        {
          ...(windowInset === undefined ? {} : { "--window-inset": `${windowInset}px` }),
          ...style,
        } as CSSProperties
      }
    />
  );
}

export function WorkspaceHeader({ className, ...props }: ComponentProps<"header">) {
  return <header {...props} className={cn("workspace-header", className)} />;
}

/** Animate the conversation's real layout; tabs, input and reading keep their owners. */
export function WorkSurface({
  panelOpen,
  split,
  children,
  reducedMotion = false,
}: {
  panelOpen: boolean;
  split: boolean;
  children: ReactNode;
  reducedMotion?: boolean;
}) {
  const surface = useRef<HTMLDivElement>(null);
  usePanelMotion(surface, panelOpen, split, reducedMotion);
  return (
    <div ref={surface} className="work-surface">
      {children}
    </div>
  );
}

export function NavigationSidebar({
  chrome,
  footer,
  rail,
  railOnly = false,
  width = 320,
  onWidthChange,
  className,
  children,
  resizeLabel = "Resize sidebar",
  ...props
}: Omit<ComponentProps<"aside">, "width"> & {
  chrome: ReactNode;
  rail?: ReactNode;
  railOnly?: boolean;
  footer: ReactNode;
  width?: number;
  onWidthChange?: (width: number) => void;
  resizeLabel?: string;
}) {
  const ref = useRef<HTMLElement>(null);
  const drag = useRef<{ x: number; width: number } | null>(null);
  const [maximum, setMaximum] = useState(520);
  useLayoutEffect(() => {
    const parent = ref.current?.parentElement;
    if (!parent) return;
    return observeResize(parent, ([entry]) =>
      setMaximum(Math.max(240, Math.min(520, entry.contentRect.width - 320))),
    );
  }, []);
  const actual = railOnly ? 52 : Math.min(maximum, Math.max(240, width));
  const resize = (next: number) => onWidthChange?.(Math.min(maximum, Math.max(240, next)));
  return (
    <aside
      {...props}
      ref={ref}
      className={cn("sidebar", rail && "sidebar-with-rail", className)}
      style={{ "--sidebar-width": `${actual}px`, ...props.style } as CSSProperties}
    >
      <div className="sidebar-chrome">{!railOnly && chrome}</div>
      {rail ? (
        <div className="sidebar-body">
          {rail}
          {!railOnly && (
            <div className="sidebar-content">
              {children}
              {footer != null && <div className="sidebar-footer">{footer}</div>}
            </div>
          )}
        </div>
      ) : (
        <>
          {children}
          {footer != null && <div className="sidebar-footer">{footer}</div>}
        </>
      )}
      {onWidthChange && !railOnly && (
        <div
          role="separator"
          aria-label={resizeLabel}
          aria-orientation="vertical"
          aria-valuemin={240}
          aria-valuemax={maximum}
          aria-valuenow={actual}
          tabIndex={0}
          data-layout-role="edge-resizer"
          className="sidebar-resize"
          onPointerDown={(event) => {
            if (event.button !== 0) return;
            event.preventDefault();
            event.currentTarget.focus();
            event.currentTarget.setPointerCapture(event.pointerId);
            drag.current = { x: event.clientX, width: actual };
          }}
          onPointerMove={(event) => {
            if (drag.current) resize(drag.current.width + event.clientX - drag.current.x);
          }}
          onPointerUp={(event) => {
            drag.current = null;
            event.currentTarget.releasePointerCapture(event.pointerId);
          }}
          onLostPointerCapture={() => {
            drag.current = null;
          }}
          onKeyDown={(event) => {
            const next = (
              {
                ArrowLeft: actual - 16,
                ArrowRight: actual + 16,
                Home: 240,
                End: maximum,
              } as Record<string, number>
            )[event.key];
            if (next !== undefined) {
              event.preventDefault();
              resize(next);
            }
          }}
        />
      )}
    </aside>
  );
}

export function StartupSurface({ children }: { children: ReactNode }) {
  return (
    <div className="startup-screen" data-testid="startup-loading">
      <div className="startup-drag-region" aria-hidden="true" />
      {children}
    </div>
  );
}
