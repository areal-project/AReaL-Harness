import {
  Button,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  TitleTooltip,
} from "@areal/ui-web";
import type { RefObject } from "react";
import {
  Clock,
  Filter,
  MinusSquare,
  PlusSquare,
  RefreshCw,
  RotateCcw,
  Search,
  X,
} from "lucide-react";
import { CopyTextAction } from "../MessageActions.js";
import { useI18n, type MessageId } from "../i18n/IntlProvider.js";

export type TrajectoryToolbarProps = {
  actualDuration: boolean;
  onActualDurationChange: (value: boolean) => void;
  allTurnsCollapsed: boolean;
  hasCollapsibleTurns: boolean;
  onToggleAllTurns: () => void;
  allAssistantsCollapsed: boolean;
  hasCollapsibleAssistants: boolean;
  onToggleAllAssistants: () => void;
  filtersOpen: boolean;
  onToggleFilters: () => void;
  hasActiveFilter: boolean;
  query: string;
  onQueryChange: (value: string) => void;
  searchRef: RefObject<HTMLInputElement | null>;
  filter: string;
  onFilterChange: (value: string) => void;
  threshold: string;
  onThresholdChange: (value: string) => void;
  customThreshold: string;
  onCustomThresholdChange: (value: string) => void;
  sort: "chronological" | "duration";
  onSortChange: (value: "chronological" | "duration") => void;
  onResetFilters: () => void;
  allCopy: () => string;
  filteredCopy: () => string;
  busy: boolean;
  hasRoot: boolean;
  onRefresh: () => void;
  onClose: () => void;
};

export function TrajectoryToolbar({
  actualDuration,
  onActualDurationChange,
  allTurnsCollapsed,
  hasCollapsibleTurns,
  onToggleAllTurns,
  allAssistantsCollapsed,
  hasCollapsibleAssistants,
  onToggleAllAssistants,
  filtersOpen,
  onToggleFilters,
  hasActiveFilter,
  query,
  onQueryChange,
  searchRef,
  filter,
  onFilterChange,
  threshold,
  onThresholdChange,
  customThreshold,
  onCustomThresholdChange,
  sort,
  onSortChange,
  onResetFilters,
  allCopy,
  filteredCopy,
  busy,
  hasRoot,
  onRefresh,
  onClose,
}: TrajectoryToolbarProps) {
  const { t } = useI18n();

  return (
    <header className="trajectory-toolbar-header">
      <div className="trajectory-toolbar-row" role="toolbar" aria-label={t("trace.toolbarAria")}>
        <div className="trajectory-toolbar-actions">
          <Button
            size="xs"
            variant="ghost-subtle"
            type="button"
            aria-pressed={actualDuration}
            title={t(actualDuration ? "trace.useEqualWidth" : "trace.useActualDuration")}
            onClick={() => onActualDurationChange(!actualDuration)}
          >
            <Clock size={12} aria-hidden="true" />
            <span>{t("trace.durationMode")}</span>
          </Button>
          <Button
            size="xs"
            variant="ghost-subtle"
            type="button"
            disabled={!hasCollapsibleTurns}
            aria-pressed={allTurnsCollapsed}
            title={t(allTurnsCollapsed ? "trace.expandTurns" : "trace.collapseTurns")}
            onClick={onToggleAllTurns}
          >
            {allTurnsCollapsed ? (
              <PlusSquare size={12} aria-hidden="true" />
            ) : (
              <MinusSquare size={12} aria-hidden="true" />
            )}
            <span>{t("trace.turnsToggle")}</span>
          </Button>
          <Button
            size="xs"
            variant="ghost-subtle"
            type="button"
            disabled={!hasCollapsibleAssistants}
            aria-pressed={allAssistantsCollapsed}
            title={t(allAssistantsCollapsed ? "trace.expandCalls" : "trace.collapseCalls")}
            onClick={onToggleAllAssistants}
          >
            {allAssistantsCollapsed ? (
              <PlusSquare size={12} aria-hidden="true" />
            ) : (
              <MinusSquare size={12} aria-hidden="true" />
            )}
            <span>{t("trace.callsToggle")}</span>
          </Button>
          <Button
            size="xs"
            variant="ghost-subtle"
            type="button"
            aria-expanded={filtersOpen}
            aria-pressed={filtersOpen || hasActiveFilter}
            title={t("trace.filterControls")}
            onClick={onToggleFilters}
          >
            <Filter size={12} aria-hidden="true" />
            <span>{t("trace.filterLabel")}</span>
          </Button>
        </div>

        <div className="trajectory-toolbar-trailing">
          <div className="trajectory-toolbar-search">
            <Search size={12} className="trajectory-toolbar-search-icon" aria-hidden="true" />
            <Input
              ref={searchRef}
              size="xs"
              type="search"
              aria-label={t("trace.search")}
              placeholder={t("trace.searchPlaceholder")}
              value={query}
              onChange={(event) => onQueryChange(event.target.value)}
            />
            {query && (
              <Button
                size="icon-xs"
                variant="ghost-subtle"
                type="button"
                aria-label={t("trace.clearSearch")}
                onClick={() => {
                  onQueryChange("");
                  searchRef.current?.focus();
                }}
              >
                <X size={11} />
              </Button>
            )}
          </div>
          <CopyTextAction text={allCopy} noun={t("trace.copyAll")} iconSize={13} />
          <TitleTooltip title={t("trace.refresh")}>
            <Button
              size="icon-xs"
              variant="ghost-subtle"
              type="button"
              aria-label={t("trace.refresh")}
              disabled={busy && !hasRoot}
              onClick={onRefresh}
            >
              <RefreshCw size={13} className={busy ? "animate-spin" : undefined} />
            </Button>
          </TitleTooltip>
          <TitleTooltip title={t("trace.close")}>
            <Button
              size="icon-xs"
              variant="ghost-subtle"
              type="button"
              aria-label={t("trace.close")}
              onClick={onClose}
            >
              <X size={13} />
            </Button>
          </TitleTooltip>
        </div>
      </div>

      {filtersOpen && (
        <div className="trajectory-filter-strip">
          <Select value={filter} onValueChange={(value) => onFilterChange(value ?? "all")}>
            <SelectTrigger aria-label={t("trace.statusFilter")}>
              <SelectValue>{t(`trace.${filter}` as MessageId)}</SelectValue>
            </SelectTrigger>
            <SelectContent>
              {["all", "running", "exceptions", "failed", "slow", "interrupted", "unknown"].map(
                (value) => (
                  <SelectItem key={value} value={value}>
                    {t(`trace.${value}` as MessageId)}
                  </SelectItem>
                ),
              )}
            </SelectContent>
          </Select>
          {filter === "slow" && (
            <>
              <Select value={threshold} onValueChange={(value) => onThresholdChange(value ?? "10")}>
                <SelectTrigger aria-label={t("trace.threshold")}>
                  <SelectValue>
                    {threshold === "custom"
                      ? t("trace.custom")
                      : `${threshold} ${t("trace.seconds")}`}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {["10", "30", "60"].map((value) => (
                    <SelectItem key={value} value={value}>
                      {value} {t("trace.seconds")}
                    </SelectItem>
                  ))}
                  <SelectItem value="custom">{t("trace.custom")}</SelectItem>
                </SelectContent>
              </Select>
              {threshold === "custom" && (
                <Input
                  size="xs"
                  type="number"
                  min={0}
                  aria-label={t("trace.custom")}
                  value={customThreshold}
                  onChange={(event) => onCustomThresholdChange(event.target.value)}
                />
              )}
            </>
          )}
          <Select
            value={sort}
            onValueChange={(value) =>
              onSortChange(value === "duration" ? "duration" : "chronological")
            }
          >
            <SelectTrigger aria-label={t("trace.sort")}>
              <SelectValue>
                {t(sort === "duration" ? "trace.descending" : "trace.chronological")}
              </SelectValue>
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="chronological">{t("trace.chronological")}</SelectItem>
              <SelectItem value="duration">{t("trace.descending")}</SelectItem>
            </SelectContent>
          </Select>
          <CopyTextAction text={filteredCopy} noun={t("trace.copyFiltered")} iconSize={13} />
          {hasActiveFilter && (
            <Button size="xs" variant="ghost-subtle" type="button" onClick={onResetFilters}>
              <RotateCcw size={11} aria-hidden="true" />
              {t("trace.clearFilters")}
            </Button>
          )}
        </div>
      )}
    </header>
  );
}
