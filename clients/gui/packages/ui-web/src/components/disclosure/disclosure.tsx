import { useUiLabels } from "../../provider.js";
import { useId, useState, type ReactNode, type Ref } from "react";
import { Collapsible } from "@base-ui/react/collapsible";
import { ChevronRightIcon } from "lucide-react";
import { Button } from "../button/button.js";
import { cn } from "../../lib/utils.js";

export type DisclosureProps = {
  label: string;
  presentation?: "collapsible" | "inline";
  displayLabel?: string;
  /** 可选低对比度行内元信息（如耗时汇总），位于标题之后、展开箭头之前。 */
  meta?: ReactNode;
  children: ReactNode;
  icon?: ReactNode;
  indicator?: ReactNode;
  /** 允许把展开入口放在同一条提示的正文旁或操作行内。 */
  renderHeader?: (trigger: ReactNode) => ReactNode;
  triggerRef?: Ref<HTMLButtonElement>;
  keepMounted?: boolean;
  className?: string;
  textRole?: "content" | "interface";
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
};

/** Reading state only. Execution state and attention content belong to the caller. */
function CollapsibleDisclosure({
  label,
  displayLabel,
  meta,
  children,
  icon,
  indicator,
  renderHeader,
  triggerRef,
  keepMounted = false,
  className,
  textRole = "content",
  presentation = "collapsible",
  open: controlledOpen,
  onOpenChange,
}: DisclosureProps) {
  const [localOpen, setOpen] = useState(false);
  const open = controlledOpen ?? localOpen;
  const id = useId();
  const trigger = (
    <Collapsible.Trigger
      ref={triggerRef}
      render={<Button variant="ghost" className="areal-disclosure-trigger" />}
      aria-controls={id}
      aria-label={label}
    >
      {icon}
      <span>{displayLabel ?? label}</span>
      {meta}
      <span className="areal-disclosure-indicator">
        {indicator ?? <ChevronRightIcon size={14} />}
      </span>
    </Collapsible.Trigger>
  );
  return (
    <Collapsible.Root
      open={presentation === "inline" || open}
      onOpenChange={(next) => {
        if (controlledOpen === undefined) setOpen(next);
        onOpenChange?.(next);
      }}
      className={cn("areal-disclosure", className)}
      data-text-role={textRole}
      data-presentation={presentation}
    >
      {renderHeader ? renderHeader(trigger) : trigger}
      <Collapsible.Panel id={id} keepMounted={keepMounted} className="areal-disclosure-panel">
        {children}
      </Collapsible.Panel>
    </Collapsible.Root>
  );
}

export const DisclosureRoot = Collapsible.Root;
export const DisclosurePanel = Collapsible.Panel;
export const DisclosureTrigger = Collapsible.Trigger;
import type { ComponentProps } from "react";
type TextProps = Omit<ComponentProps<"details">, "title"> & {
  title: ReactNode;
  expandLabel?: string;
  collapseLabel?: string;
};
export function Disclosure(
  props: (DisclosureProps & { variant?: "default" }) | (TextProps & { variant: "text-action" }),
) {
  if (props.variant === "text-action") {
    const { variant: _variant, ...details } = props;
    return <TextAction {...details} />;
  }
  return <CollapsibleDisclosure {...props} />;
}
function TextAction({
  title,
  children,
  className,
  onToggle,
  open,
  expandLabel,
  collapseLabel,
  ref,
  ...props
}: TextProps) {
  const labels = useUiLabels();
  const [expanded, setExpanded] = useState(open === true);
  const id = useId();
  return (
    <details
      {...props}
      ref={ref}
      open={open}
      className={cn("settings-disclosure", className)}
      onToggle={(event) => {
        setExpanded(event.currentTarget.open);
        onToggle?.(event);
      }}
    >
      <summary aria-expanded={expanded} aria-controls={id}>
        <span className="settings-disclosure-title">{title}</span>
        <span className="settings-disclosure-action">
          {expanded
            ? (collapseLabel ?? labels.disclosure.collapse)
            : (expandLabel ?? labels.disclosure.expand)}
        </span>
      </summary>
      <div id={id}>{children}</div>
    </details>
  );
}
