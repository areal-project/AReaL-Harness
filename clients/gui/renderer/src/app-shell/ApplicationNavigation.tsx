import type { ReactNode } from "react";
import { FileMenuChevronIcon } from "../interfaceIcons.js";
import { useI18n } from "../i18n/IntlProvider.js";
import { NavSearchIcon } from "../navigationIcons.js";
import { Button } from "../components/ui/button.js";

type ApplicationEntry = {
  id: string;
  label: string;
  icon: ReactNode;
  onSelect: () => void;
  disabled?: boolean;
};

/** Presentation only: each host supplies real navigation actions and guards. */
export function ApplicationRail({
  items,
  activeId,
  footer,
}: {
  items: readonly ApplicationEntry[];
  activeId: string;
  footer?: ReactNode;
}) {
  const { t } = useI18n();
  return (
    <nav className="application-rail" aria-label={t("common.navigation.appNav")}>
      {items.map((item) => (
        <Button
          key={item.id}
          variant="ghost-subtle"
          size="rail"
          data-kubai-trigger
          active={activeId === item.id}
          aria-label={item.label}
          title={item.label}
          aria-current={activeId === item.id ? "page" : undefined}
          disabled={item.disabled}
          onClick={item.onSelect}
        >
          {item.icon}
        </Button>
      ))}
      {footer && <div className="application-rail-footer">{footer}</div>}
    </nav>
  );
}

export function SidebarWorkspaceHeader({
  title,
  onSearch,
}: {
  title: string;
  onSearch: () => void;
}) {
  const { t } = useI18n();
  return (
    <div className="sidebar-workspace-header">
      <strong>{title}</strong>
      <Button
        variant="ghost"
        size="icon"
        data-kubai-trigger
        aria-label={t("common.navigation.searchTasks")}
        title={t("common.navigation.searchTasks")}
        onClick={onSearch}
      >
        <NavSearchIcon />
      </Button>
    </div>
  );
}

/** Display disclosure only; the caller retains navigation and task ownership. */
export function SidebarSectionToggle({
  label,
  ariaLabel,
  controls,
  expanded,
  onToggle,
}: {
  label: string;
  ariaLabel: string;
  controls: string;
  expanded: boolean;
  onToggle: () => void;
}) {
  return (
    <Button
      variant="ghost-subtle"
      size="xs"
      align="start"
      type="button"
      className="min-w-0 flex-1 gap-1"
      title={label}
      aria-label={ariaLabel}
      aria-expanded={expanded}
      aria-controls={controls}
      onClick={onToggle}
    >
      <span className="truncate">{label}</span>
      <FileMenuChevronIcon
        size={12}
        className={
          expanded ? "size-3 transition-transform" : "size-3 -rotate-90 transition-transform"
        }
        aria-hidden="true"
      />
    </Button>
  );
}
