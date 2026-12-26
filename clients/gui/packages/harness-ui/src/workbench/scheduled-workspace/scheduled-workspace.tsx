import { TitleTooltip } from "@areal/ui-web";
import { ChevronRight } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";
import { cn } from "@areal/ui-web/cn";
function Root({ className, ...props }: ComponentProps<"div">) {
  return <div {...props} className={cn("scheduled-workspace", className)} />;
}
function Group({ label, count, children }: { label: string; count?: number; children: ReactNode }) {
  return (
    <section role="group" aria-label={label} className="scheduled-group">
      <div className="scheduled-group-header">
        <h2>{label}</h2>
        {count !== undefined && <span className="scheduled-group-count">{count}</span>}
      </div>
      <div className="scheduled-group-card">{children}</div>
    </section>
  );
}
function Item({
  title,
  description,
  meta,
  actions,
  chevron = false,
  state,
  className,
  ...props
}: Omit<ComponentProps<"button">, "title"> & {
  title: string;
  description: string;
  meta?: ReactNode;
  actions?: ReactNode;
  chevron?: boolean;
  state?: TaskState;
}) {
  const button = (
    <TitleTooltip title={`${title} · ${description}`}>
      <button
        type="button"
        aria-description={meta ? description : undefined}
        {...props}
        className={cn("scheduled-item", className)}
      >
        <span className="scheduled-item-title">{title}</span>
        {meta ? (
          <span className="scheduled-item-meta" aria-hidden="true">
            {meta}
          </span>
        ) : (
          <small className="scheduled-item-description">{description}</small>
        )}
      </button>
    </TitleTooltip>
  );
  if (!actions && !chevron && !meta && !state) return button;
  return (
    <div
      className="scheduled-item-row"
      data-state={state}
      data-selected={props["aria-pressed"] ? "true" : undefined}
    >
      {button}
      {actions && <div className="scheduled-item-actions">{actions}</div>}
      {chevron && (
        <span className="scheduled-item-chevron" aria-hidden="true">
          <ChevronRight size={15} />
        </span>
      )}
    </div>
  );
}
function Welcome({
  icon,
  title,
  description,
  children,
}: {
  icon: ReactNode;
  title: string;
  description: string;
  children: ReactNode;
}) {
  return (
    <section className="scheduled-welcome" aria-label={title}>
      <div className="scheduled-intro">
        <span>{icon}</span>
        <h2>{title}</h2>
        <p>{description}</p>
      </div>
      <div className="scheduled-templates">{children}</div>
    </section>
  );
}
function Template({
  icon,
  title,
  description,
  ...props
}: Omit<ComponentProps<"button">, "title"> & {
  icon: ReactNode;
  title: string;
  description: string;
}) {
  return (
    <button type="button" {...props} className="scheduled-template">
      <span>{icon}</span>
      <span>
        <strong>{title}</strong>
        <small>{description}</small>
      </span>
    </button>
  );
}
type TaskState =
  | "enabled"
  | "running"
  | "waiting"
  | "paused"
  | "attention"
  | "finished"
  | "deleted";
function Status({
  state,
  label,
  className,
}: {
  state: TaskState;
  label: string;
  className?: string;
}) {
  return (
    <span role="status" className={cn("scheduled-status", className)} data-state={state}>
      {label}
    </span>
  );
}
/** 会话卡片与右侧面板共用的一行任务：图标、名称、摘要、状态和操作槽。 */
function TaskRow({
  icon,
  title,
  summary,
  state,
  stateLabel,
  actions,
  variant = "card",
  onOpen,
  openLabel,
  className,
  ...props
}: Omit<ComponentProps<"div">, "title"> & {
  icon: ReactNode;
  title: string;
  summary: string;
  state: TaskState;
  stateLabel: string;
  actions?: ReactNode;
  variant?: "card" | "compact";
  onOpen?: () => void;
  openLabel?: string;
}) {
  const body = (
    <>
      <span className="scheduled-row-icon" aria-hidden="true">
        {icon}
      </span>
      <span className="scheduled-row-text">
        <span className="scheduled-row-title">{title}</span>
        <small>{summary}</small>
      </span>
    </>
  );
  return (
    <div
      {...props}
      className={cn("scheduled-row", className)}
      data-variant={variant}
      data-state={state}
    >
      {onOpen ? (
        <TitleTooltip title={`${title} · ${summary}`}>
          <button
            type="button"
            className="scheduled-row-main"
            aria-description={openLabel}
            onClick={onOpen}
          >
            {body}
          </button>
        </TitleTooltip>
      ) : (
        <TitleTooltip title={`${title} · ${summary}`}>
          <div className="scheduled-row-main">{body}</div>
        </TitleTooltip>
      )}
      {(variant === "card" || state !== "enabled") && <Status state={state} label={stateLabel} />}
      {actions && <span className="scheduled-row-actions">{actions}</span>}
    </div>
  );
}
export const ScheduledWorkspace = Object.assign(Root, {
  Group,
  Item,
  Welcome,
  Template,
  TaskRow,
  Status,
});
