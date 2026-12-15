import { useRef, useState, type ReactNode } from "react";
import { Disclosure } from "../disclosure/disclosure.js";
import { ChevronDown, CircleAlert, Copy, Info, OctagonAlert, TriangleAlert, X } from "lucide-react";
import { Button } from "../button/button.js";
import { SettingsDisclosure } from "../settings-disclosure/settings-disclosure.js";

type FeedbackNoticeProps = {
  layout?: "inline" | "stacked";
  title?: string;
  busy?: boolean;
  copyLabel?: string;
  copiedLabel?: string;
  manualCopyLabel?: string;
  tone: "info" | "warning" | "error";
  message: string;
  detail?: ReactNode;
  actions?: ReactNode;
  onDismiss?: () => void;
  id?: string;
  requestId?: string;
  dismissLabel?: string;
  detailsLabel?: string;
  expandLabel?: string;
  collapseLabel?: string;
};

export function FeedbackNotice(props: FeedbackNoticeProps) {
  if (props.layout) return <CompactNotice {...props} />;
  const {
    tone,
    title,
    message,
    detail,
    actions,
    onDismiss,
    id,
    requestId,
    dismissLabel = "Dismiss",
    detailsLabel = "Details",
    expandLabel = "Expand",
    collapseLabel = "Collapse",
  } = props;
  const Icon = tone === "info" ? Info : CircleAlert;
  return (
    <div
      id={id}
      data-testid="feedback-notice"
      data-tone={tone}
      data-recovery-request-id={requestId}
      className="pointer-events-auto mx-2 mb-2 min-w-0 shrink-0 rounded-lg border border-border bg-surface px-3 py-2 text-ui-caption text-foreground"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
        <div
          className="flex min-w-0 flex-1 basis-64 items-start gap-2"
          role={tone === "error" ? "alert" : "status"}
          aria-live={tone === "error" ? "assertive" : "polite"}
          aria-atomic="true"
        >
          <Icon
            size={16}
            aria-hidden="true"
            className={`mt-0.5 shrink-0 ${tone === "error" ? "text-destructive" : "text-foreground-subtle"}`}
          />
          <span className="min-w-0 break-words">
            {title && <strong>{title} </strong>}
            {message}
          </span>
        </div>
        {actions && <div className="flex flex-wrap items-center gap-1">{actions}</div>}
        {onDismiss && (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-7 shrink-0"
            aria-label={dismissLabel}
            onClick={onDismiss}
          >
            <X size={14} />
          </Button>
        )}
      </div>
      {detail && (
        <SettingsDisclosure
          className="mt-1 min-w-0"
          title={detailsLabel}
          expandLabel={expandLabel}
          collapseLabel={collapseLabel}
        >
          <div className="max-h-48 min-w-0 overflow-y-auto whitespace-pre-wrap text-foreground-subtle [overflow-wrap:anywhere] [&_pre]:whitespace-pre-wrap [&_pre]:[overflow-wrap:anywhere]">
            {detail}
          </div>
        </SettingsDisclosure>
      )}
    </div>
  );
}

function CompactNotice({
  layout,
  tone,
  title,
  message,
  detail,
  actions,
  id,
  requestId,
  onDismiss,
  busy,
  dismissLabel = "Dismiss",
  detailsLabel = "Details",
  ...labels
}: FeedbackNoticeProps) {
  const inline = layout === "inline";
  const Icon = tone === "error" ? OctagonAlert : tone === "warning" ? TriangleAlert : Info;
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const buttons = actions && <div className="feedback-actions">{actions}</div>;
  const header = (toggle: ReactNode) => (
    <>
      <div className="feedback-row">
        <Icon className="feedback-icon" aria-hidden="true" />
        <div className="feedback-statement">
          <span
            role={tone === "error" ? "alert" : "status"}
            aria-live={tone === "error" ? "assertive" : "polite"}
            aria-atomic="true"
          >
            {title && <strong>{title} </strong>}
            {message}
          </span>
          {inline && buttons}
        </div>
        <div className="feedback-end">
          {inline && toggle}
          {onDismiss && (
            <Button
              type="button"
              variant="ghost-subtle"
              size="icon-sm"
              aria-label={dismissLabel}
              onClick={onDismiss}
            >
              <X aria-hidden="true" />
            </Button>
          )}
        </div>
      </div>
      {!inline && (buttons || toggle) && (
        <div className="feedback-foot">
          {buttons}
          {toggle}
        </div>
      )}
    </>
  );
  return (
    <div
      id={id}
      className="areal-feedback-notice"
      data-testid="feedback-notice"
      data-layout={layout}
      data-tone={tone}
      data-recovery-request-id={requestId}
      role="group"
      aria-busy={busy}
      onKeyDown={(event) => {
        if (!open || event.key !== "Escape" || event.defaultPrevented) return;
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        trigger.current?.focus();
      }}
    >
      {detail ? (
        <Disclosure
          className="feedback-disclosure"
          label={detailsLabel}
          open={open}
          onOpenChange={setOpen}
          triggerRef={trigger}
          renderHeader={header}
          indicator={<ChevronDown aria-hidden="true" />}
          textRole="interface"
          keepMounted
        >
          <Diagnostics key={open ? "open" : "closed"} {...labels}>
            {detail}
          </Diagnostics>
        </Disclosure>
      ) : (
        header(null)
      )}
    </div>
  );
}

function Diagnostics({
  children,
  copyLabel = "Copy diagnostics",
  copiedLabel = "Copied",
  manualCopyLabel = "Copy the selected text manually",
}: Pick<FeedbackNoticeProps, "copyLabel" | "copiedLabel" | "manualCopyLabel"> & {
  children: ReactNode;
}) {
  const content = useRef<HTMLDivElement>(null);
  const [result, setResult] = useState<"copied" | "manual">();
  const copy = async () => {
    const node = content.current;
    if (!node) return;
    const text = node.innerText;
    try {
      await navigator.clipboard.writeText(text);
      if (node.isConnected && node.innerText === text) setResult("copied");
    } catch {
      if (!node.isConnected || node.innerText !== text) return;
      node.focus();
      node.ownerDocument.getSelection()?.selectAllChildren(node);
      setResult("manual");
    }
  };
  return (
    <div className="feedback-diagnostics">
      <div ref={content} tabIndex={-1} className="feedback-detail">
        {children}
      </div>
      <Button type="button" variant="ghost-subtle" size="sm" onClick={copy} aria-live="polite">
        <Copy aria-hidden="true" />
        {result === "copied" ? copiedLabel : copyLabel}
      </Button>
      {result === "manual" && <span role="status">{manualCopyLabel}</span>}
    </div>
  );
}
