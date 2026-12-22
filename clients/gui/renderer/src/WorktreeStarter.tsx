import { currentErrorText } from "./errors/currentErrorText.js";
import {
  TitleTooltip,
  Button,
  Popover,
  PopoverContent,
  PopoverTrigger,
  DelayedVisible,
} from "@areal/ui-web";
import { WorktreePicker } from "@areal/harness-ui/compositions";
import { useEffect, useRef, useState } from "react";
import { GitBranch, GitFork, LoaderCircle, Settings } from "lucide-react";
import { SettingsSearchInput } from "./settings/SettingsSearchInput.js";
import { SettingsSwitch } from "./settings/SettingsPageParts.js";
import { useI18n } from "./i18n/IntlProvider.js";
import type { Action, Data } from "./services.js";
import "@areal/harness-ui/worktree.css";
import "./Worktree.layout.css";
import "@areal/harness-ui/starter.css";

export type WorktreeSelection = {
  sourceRoot: string;
  ref: string;
  worktreeRoot: string;
  branch: string;
  branchPrefix: string;
  mode: "source" | "worktree";
  environmentId?: string;
  environmentRevision?: number;
};
type Options = import("./services.js").WorktreeOptions;

type PickerPage = "main" | "branch" | "environment";

export function WorktreeStarter({
  project,
  action,
  value,
  onChange,
  onConfigureEnvironments,
  disabled = false,
}: {
  project: Data;
  action: Action;
  value?: WorktreeSelection;
  onChange: (value: WorktreeSelection | undefined) => void;
  onConfigureEnvironments?: () => void;
  disabled?: boolean;
}) {
  const { t } = useI18n();
  const sourceRoot = project.logicalRoot ?? project.root;
  const [open, setOpen] = useState(false);
  const [page, setPage] = useState<PickerPage>("main");
  const [query, setQuery] = useState("");
  const [response, setResponse] = useState<{ owner: string; options: Options }>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const search = useRef<HTMLInputElement>(null);
  const branchTrigger = useRef<HTMLButtonElement>(null);
  const environmentTrigger = useRef<HTMLButtonElement>(null);
  const request = useRef(action);
  request.current = action;
  const owner = JSON.stringify([project.id, sourceRoot]);
  const options = response?.owner === owner ? response.options : undefined;
  useEffect(() => {
    if (!open) return;
    let active = true;
    setLoading(true);
    setError("");
    void request
      .current("workspace", { projectId: project.id, operation: "worktreeOptions", sourceRoot })
      .then(
        (options: Options) => {
          if (active) setResponse({ owner, options });
        },
        (cause) => {
          if (active) setError(currentErrorText(cause));
        },
      )
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [open, owner, retry]);
  useEffect(() => {
    if (page === "branch") search.current?.focus();
  }, [page]);
  const selected: WorktreeSelection = value ?? {
    sourceRoot,
    ref: "HEAD",
    worktreeRoot: options?.settings.worktreeRoot ?? "",
    branch: "",
    branchPrefix: options?.settings.branchPrefix ?? "areal",
    mode: "source",
  };
  const enabled = value?.mode === "worktree";
  const change = (patch: Partial<WorktreeSelection>) => {
    const next = { ...selected, ...patch };
    if (next.environmentId === undefined) delete next.environmentId;
    if (next.environmentRevision === undefined) delete next.environmentRevision;
    onChange(next);
  };
  const busy = disabled || loading || !options || !!error;
  const allBranches = [...new Set(["HEAD", ...(options?.branches ?? [])])];
  const branches = allBranches.filter((branch) =>
    branch.toLowerCase().includes(query.toLowerCase()),
  );
  const environments = options?.environments ?? [];
  const selectedEnvironment = environments.find((item) => item.id === selected.environmentId);
  const staleEnvironment = !!selected.environmentId && !selectedEnvironment;
  const sourceBranch = options?.worktrees?.find(
    (item) => sourceRoot === item.root || sourceRoot.startsWith(item.root + "/"),
  )?.branch;
  const back = () => {
    const previous = page;
    setPage("main");
    setQuery("");
    requestAnimationFrame(() =>
      (previous === "branch" ? branchTrigger : environmentTrigger).current?.focus(),
    );
  };
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) {
          setPage("main");
          setQuery("");
        }
      }}
    >
      <PopoverTrigger
        render={
          <Button
            variant="ghost"
            size="icon"
            disabled={disabled || !project.state?.connected}
            aria-label={t("worktree.configure")}
            title={t("worktree.configure")}
          />
        }
      >
        <Settings className="size-4" aria-hidden="true" />
      </PopoverTrigger>
      <PopoverContent
        side="top"
        align="end"
        variant="menu"
        className="w-80"
        aria-label={t("worktree.configure")}
        onKeyDownCapture={(event) => {
          if (event.key === "Escape" && page !== "main" && !event.nativeEvent.isComposing) {
            event.preventDefault();
            event.stopPropagation();
            back();
          }
        }}
      >
        <div className="worktree-picker">
          <WorktreePicker>
            {page === "main" ? (
              <>
                <p className="worktree-picker-heading flex items-center gap-2">
                  {t("worktree.configureLocal")}
                  <DelayedVisible active={loading}>
                    <LoaderCircle
                      className="size-3 shrink-0 animate-spin motion-reduce:animate-none"
                      aria-hidden="true"
                    />
                  </DelayedVisible>
                </p>
                <WorktreePicker.Row
                  icon={<GitFork aria-hidden="true" />}
                  label={t("worktree.new")}
                  control={
                    <SettingsSwitch
                      className="worktree-picker-toggle"
                      aria-label={t("worktree.workInNew")}
                      checked={enabled}
                      disabled={busy}
                      onCheckedChange={(checked) =>
                        change({
                          mode: checked ? "worktree" : "source",
                          ...(checked
                            ? {}
                            : { environmentId: undefined, environmentRevision: undefined }),
                        })
                      }
                    />
                  }
                />
                <WorktreePicker.Row
                  ref={branchTrigger}
                  icon={<GitBranch aria-hidden="true" />}
                  label={t("worktree.branchLabel")}
                  value={
                    <TitleTooltip
                      title={selected.ref === "HEAD" ? (sourceBranch ?? undefined) : selected.ref}
                    >
                      <span>
                        {selected.ref === "HEAD" ? (sourceBranch ?? selected.ref) : selected.ref}
                      </span>
                    </TitleTooltip>
                  }
                  disabled={busy}
                  aria-label={`${t("worktree.startBranch")} ${t("worktree.branchLabel")} ${selected.ref === "HEAD" ? (sourceBranch ?? selected.ref) : selected.ref}`}
                  onClick={() => setPage("branch")}
                />
                <WorktreePicker.Row
                  ref={environmentTrigger}
                  icon={<Settings aria-hidden="true" />}
                  label={t("worktree.environments")}
                  value={
                    staleEnvironment
                      ? t("worktree.selectedUnavailable")
                      : (selectedEnvironment?.name ?? t("worktree.noEnvironment"))
                  }
                  disabled={busy || !enabled}
                  aria-label={`${t("worktree.environment")} ${t("worktree.environments")} ${staleEnvironment ? t("worktree.selectedUnavailable") : (selectedEnvironment?.name ?? t("worktree.noEnvironment"))}`}
                  onClick={() => setPage("environment")}
                />
                {staleEnvironment && enabled && (
                  <p role="alert" className="worktree-picker-feedback">
                    {t("worktree.selectedUnavailable")}
                  </p>
                )}
              </>
            ) : (
              <>
                <WorktreePicker.Page
                  label={t(page === "branch" ? "worktree.branchLabel" : "worktree.environments")}
                  backLabel={t("worktree.back")}
                  onBack={back}
                >
                  {page === "branch" ? (
                    <>
                      <SettingsSearchInput
                        ref={search}
                        aria-label={t("worktree.searchBranches")}
                        placeholder={t("worktree.searchBranches")}
                        value={query}
                        onChange={(event) => setQuery(event.target.value)}
                        onClear={() => {
                          setQuery("");
                          search.current?.focus();
                        }}
                        clearLabel={t("worktree.clearSearch")}
                        containerClassName="worktree-branch-search"
                      />
                      <p className="worktree-picker-note">{t("worktree.commitOnly")}</p>
                      <WorktreePicker.Options
                        label={t("worktree.startBranch")}
                        disabled={busy}
                        heading={t("worktree.branches")}
                        empty={t("worktree.noBranches")}
                        items={branches.map((branch) => ({
                          id: branch,
                          label:
                            branch === "HEAD" && sourceBranch
                              ? `${branch} · ${sourceBranch}`
                              : branch,
                          title: branch,
                          icon: <GitBranch aria-hidden="true" />,
                          selected: selected.ref === branch,
                        }))}
                        onSelect={(ref) => {
                          change({ ref });
                          back();
                        }}
                      />
                    </>
                  ) : (
                    <>
                      <WorktreePicker.Options
                        label={t("worktree.environment")}
                        disabled={busy}
                        items={[
                          { id: "none", name: t("worktree.noEnvironment") },
                          ...environments,
                        ].map((item) => ({
                          id: item.id,
                          label: item.name,
                          icon: <Settings aria-hidden="true" />,
                          selected: item.id === (selected.environmentId ?? "none"),
                        }))}
                        onSelect={(id) => {
                          change({
                            environmentId: id === "none" ? undefined : id,
                            environmentRevision:
                              id === "none" ? undefined : options?.environmentRevision,
                          });
                          back();
                        }}
                      />
                      {!environments.length && (
                        <p className="worktree-picker-note">{t("worktree.noEnvironment")}</p>
                      )}
                      {onConfigureEnvironments && (
                        <Button
                          variant="ghost"
                          align="start"
                          className="mt-(--spacing-inline) w-full gap-(--spacing-inline)"
                          onClick={() => {
                            setOpen(false);
                            setPage("main");
                            onConfigureEnvironments();
                          }}
                        >
                          <Settings aria-hidden="true" />
                          {t("worktree.configureEnvironments")}
                        </Button>
                      )}
                    </>
                  )}
                </WorktreePicker.Page>
              </>
            )}
            <DelayedVisible active={loading}>
              <p role="status" className="sr-only">
                {t("worktree.loading")}
              </p>
            </DelayedVisible>
            {error && (
              <div className="worktree-picker-feedback">
                <p role="alert">{error}</p>
                <Button variant="ghost" size="sm" onClick={() => setRetry((value) => value + 1)}>
                  {t("worktree.retryOptions")}
                </Button>
              </div>
            )}
          </WorktreePicker>
        </div>
      </PopoverContent>
    </Popover>
  );
}
