import { useUiLabels } from "../../provider.js";
import { useRef, useState, type ReactNode } from "react";
import { Disclosure } from "../disclosure/disclosure.js";
import { ChevronDown, CircleAlert, Copy, Info, OctagonAlert, TriangleAlert, X } from "lucide-react";
import { Button } from "../button/button.js";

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
  [key: `data-${string}`]: string | undefined;
  dismissLabel?: string;
  detailsLabel?: string;
  expandLabel?: string;
  collapseLabel?: string;
};

export function FeedbackNotice(props: FeedbackNoticeProps) {
  const labels = useUiLabels();
  if (!props.message) return null;
  if (props.layout) return <CompactNotice {...props} />;
  const {
    tone,
    title,
    message,
    detail,
    actions,
    onDismiss,
    id,
    copyLabel: _copy,
    copiedLabel: _copied,
    manualCopyLabel: _manual,
    busy: _busy,
    layout: _layout,
    dismissLabel,
    detailsLabel,
    expandLabel,
    collapseLabel,
    ...data
  } = props;
  const Icon = tone === "info" ? Info : CircleAlert;
  return (
    <div
      id={id}
      data-testid="feedback-notice"
      data-tone={tone}
      {...data}
      className="aui-feedback-notice"
    >
      <div className="aui-feedback-notice-row">
        <div
          className="aui-feedback-notice-status"
          role={tone === "error" ? "alert" : "status"}
          aria-live={tone === "error" ? "assertive" : "polite"}
          aria-atomic="true"
        >
          <Icon
            size={16}
            aria-hidden="true"
            className={
              tone === "error"
                ? "aui-feedback-notice-error-icon"
                : "aui-feedback-notice-text-destructive"
            }
          />
          <span className="aui-feedback-notice-message">
            {title && <strong>{title} </strong>}
            {message}
          </span>
        </div>
        {actions && <div className="aui-feedback-notice-actions">{actions}</div>}
        {onDismiss && (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="aui-feedback-notice-dismiss"
            aria-label={dismissLabel ?? labels.feedbackNotice.dismiss}
            onClick={onDismiss}
          >
            <X size={14} />
          </Button>
        )}
      </div>
      {detail && (
        <Disclosure
          variant="text-action"
          className="aui-feedback-notice-disclosure"
          title={detailsLabel ?? labels.feedbackNotice.details}
          expandLabel={expandLabel ?? labels.disclosure.expand}
          collapseLabel={collapseLabel ?? labels.disclosure.collapse}
        >
          <div className="aui-feedback-notice-detail">{detail}</div>
        </Disclosure>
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

  onDismiss,
  busy,
  dismissLabel,
  detailsLabel,
  copyLabel,
  copiedLabel,
  manualCopyLabel,
  expandLabel: _expand,
  collapseLabel: _collapse,
  ...data
}: FeedbackNoticeProps) {
  const labels = useUiLabels();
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
              aria-label={dismissLabel ?? labels.feedbackNotice.dismiss}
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
      {...data}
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
          label={detailsLabel ?? labels.feedbackNotice.details}
          open={open}
          onOpenChange={setOpen}
          triggerRef={trigger}
          renderHeader={header}
          indicator={<ChevronDown aria-hidden="true" />}
          textRole="interface"
          keepMounted
        >
          <Diagnostics
            key={open ? "open" : "closed"}
            {...{ copyLabel, copiedLabel, manualCopyLabel }}
          >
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
  copyLabel,
  copiedLabel,
  manualCopyLabel,
}: Pick<FeedbackNoticeProps, "copyLabel" | "copiedLabel" | "manualCopyLabel"> & {
  children: ReactNode;
}) {
  const labels = useUiLabels();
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
        {result === "copied"
          ? (copiedLabel ?? labels.feedbackNotice.copied)
          : (copyLabel ?? labels.feedbackNotice.copy)}
      </Button>
      {result === "manual" && (
        <span role="status">{manualCopyLabel ?? labels.feedbackNotice.manualCopy}</span>
      )}
    </div>
  );
}
