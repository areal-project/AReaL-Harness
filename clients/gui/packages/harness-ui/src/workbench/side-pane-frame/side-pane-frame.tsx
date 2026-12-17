import { Button } from "@areal/ui-web";
import type { ComponentProps } from "react";
import { cn } from "@areal/ui-web/cn";
function Frame({
  className,
  widthPercent,
  open,
  style,
  ...props
}: ComponentProps<"section"> & { widthPercent?: number; open?: boolean }) {
  return (
    <section
      {...props}
      className={cn("side-panel workspace-side-panel", className)}
      style={{
        ...(widthPercent !== undefined ? { flexBasis: `${widthPercent}%` } : {}),
        ...(open === false ? { display: "none" } : {}),
        ...style,
      }}
    />
  );
}
function Header({ className, ...props }: ComponentProps<"div">) {
  return <div {...props} className={cn("panel-header", className)} />;
}
function Layout({ className, ...props }: ComponentProps<"div">) {
  return <div {...props} className={cn("panel-resource-layout", className)} />;
}
function Content({
  className,
  fullHeight,
  ...props
}: ComponentProps<"div"> & { fullHeight?: boolean }) {
  return <div {...props} className={cn("panel-content", fullHeight && "full-height", className)} />;
}
function Auxiliary({ className, ...props }: ComponentProps<"aside">) {
  return <aside {...props} className={cn("panel-resource-tree", className)} />;
}
function Retained({ visible, style, ...props }: ComponentProps<"div"> & { visible: boolean }) {
  return (
    <div
      {...props}
      className="side-pane-retained-content"
      style={{
        display: visible ? "flex" : "none",
        flex: 1,
        minHeight: 0,
        height: "100%",
        flexDirection: "column",
        ...style,
      }}
    />
  );
}
function BrowserButton({ className, ...props }: ComponentProps<typeof Button>) {
  return (
    <Button {...props} variant="ghost" size="none" className={cn("browser-icon", className)} />
  );
}
function BrowserNavigation({ children }: Pick<ComponentProps<"div">, "children">) {
  return <div className="browser-navigation-controls">{children}</div>;
}
function ReviewTree({ children }: Pick<ComponentProps<"section">, "children">) {
  return (
    <section className="review-file-tree" data-testid="review-file-tree">
      {children}
    </section>
  );
}
export const SidePaneFrame = Object.assign(Frame, {
  BrowserNavigation,
  ReviewTree,
  BrowserButton,
  Header,
  Layout,
  Content,
  Auxiliary,
  Retained,
});
