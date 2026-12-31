import { statusText, tr } from "../../../shared/i18n";
import { View, cleanup, computed, linkedSignal, signal, type Signal } from "nsh";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Badge,
  Button,
  Input,
  Textarea,
} from "nsh-longbridge";
import type {
  WorkbenchEnvironment,
  WorkbenchWorktreeSettings,
} from "../../../../client-ts/generated/host-protocol";
import {
  InlinePathField,
  SettingsGroup,
  SettingsNotice,
  SettingsRow,
  SettingsSwitch,
} from "../../../components/settings-kit";
import { tokens } from "../../../ui-kit/desktopTokens";
import { createWorktreeController } from "../controls";
import { executeGuardedSettingsWrite } from "../settingsController";
import {
  PendingUnknownBannerList,
  type SharedSettingsPageContext,
} from "./GeneralAndAppearancePages";
import {
  ControllerOperationBar,
  buildSettingsContext,
  useScopedController,
} from "./slice5aSupport";
export { ModelsPage } from "./ModelsWorkbench";

type WorktreeItem = {
  requestId?: string;
  branch?: string;
  projectId?: string;
  state?: string;
};

type WorktreeProjectItem = {
  id: string;
  name?: string;
  environmentRevision?: number;
  environments?: WorkbenchEnvironment[];
};

type WorktreeListing = {
  revision?: number;
  defaultRoot?: string;
  settings?: WorkbenchWorktreeSettings;
  projects?: WorktreeProjectItem[];
  worktrees?: WorktreeItem[];
};

export function WorktreePage(props: {
  ctx: SharedSettingsPageContext;
  onPickFolder?: () => Promise<string | null>;
}) {
  const { controller, snapshot, transportAvailable } = useScopedController({
    resolve: () => buildSettingsContext(props.ctx),
    create: createWorktreeController,
    onStart: async (ctrl, canRemote) => {
      if (canRemote) {
        await ctrl.refresh();
      }
    },
  });

  // 兼容未注入 settingsRequest 的旧版 Slice 2 测试夹具。
  const directListing = signal<WorktreeListing | null>(null);
  const directRoot = signal("");
  const directPrefix = signal("");
  const directFetch = signal(true);
  const directAutoCleanup = signal(false);
  const directKeepCount = signal("10");

  const errorText = signal("");
  const savedNotice = signal("");
  const addProjectPath = signal("");
  const deleteWorktreeOpen = signal(false);
  const deleteWorktreeTarget = signal<{ projectId: string; requestId: string; branch: string } | null>(
    null,
  );
  const deleteEnvOpen = signal(false);
  const deleteEnvTarget = signal<{
    projectId: string;
    expectedRevision: number;
    envId: string;
    envName: string;
  } | null>(null);

  // 环境编辑器表单草稿
  const editingEnvProject = signal<{ projectId: string; expectedRevision: number } | null>(null);
  const envIdDraft = signal("");
  const envNameDraft = signal("");
  const envSetupDefault = signal("");
  const envSetupMacos = signal("");
  const envSetupLinux = signal("");
  const envCleanupDefault = signal("");
  const envActionsDraft = signal<Array<{ id: string; name: Signal<string>; command: Signal<string> }>>([]);

  let disposed = false;
  cleanup(() => {
    disposed = true;
  });

  const directRead = props.ctx.host.workbenchRead;
  if (!transportAvailable() && directRead) {
    queueMicrotask(() => {
      if (disposed) return;
      void directRead<WorktreeListing>("worktree.read", { operation: "worktreeList" })
        .then((val) => {
          if (disposed || !val) return;
          directListing.set(val);
          directRoot.set(String(val.settings?.worktreeRoot ?? ""));
          directPrefix.set(String(val.settings?.branchPrefix ?? ""));
          directFetch.set(val.settings?.fetchBeforeCreate !== false);
          directAutoCleanup.set(val.settings?.autoCleanup === true);
          directKeepCount.set(String(val.settings?.keepCount ?? 10));
        })
        .catch((err) => {
          if (!disposed) errorText.set(err instanceof Error ? err.message : String(err));
        });
    });
  }

  const listing = (): WorktreeListing =>
    transportAvailable()
      ? ((snapshot().values.listing as WorktreeListing | undefined) ?? {})
      : (directListing() ?? {});

  const defaults = (): WorkbenchWorktreeSettings => {
    if (transportAvailable()) {
      const d = snapshot().values.defaults as WorkbenchWorktreeSettings | undefined;
      return {
        worktreeRoot: String(d?.worktreeRoot ?? ""),
        branchPrefix: String(d?.branchPrefix ?? ""),
        fetchBeforeCreate: d?.fetchBeforeCreate !== false,
        autoCleanup: d?.autoCleanup === true,
        keepCount: typeof d?.keepCount === "number" ? d.keepCount : 10,
      };
    }
    return {
      worktreeRoot: directRoot(),
      branchPrefix: directPrefix(),
      fetchBeforeCreate: directFetch(),
      autoCleanup: directAutoCleanup(),
      keepCount: Number(directKeepCount()) || 10,
    };
  };

  const branchPrefix = computed(() => defaults().branchPrefix);
  const keepCount = computed(() => String(defaults().keepCount));
  const keepCountDraft = linkedSignal(keepCount);
  const validCount = (raw: string) => /^\d+$/.test(raw) && Number(raw) >= 1 && Number(raw) <= 1000;

  const opLocked = () => {
    const st = snapshot().operation?.state;
    return st === "pending" || st === "unknown";
  };
  const loading = () => snapshot().loading.includes("listing");
  const canWrite = () => props.ctx.caps().canWriteWorktree && !opLocked();
  const isDirty = () => snapshot().values.dirty === true || keepCountDraft() !== keepCount();

  const stageDefaults = (patch: Partial<WorkbenchWorktreeSettings>) => {
    errorText.set("");
    savedNotice.set("");
    const next = { ...defaults(), ...patch };
    if (transportAvailable()) {
      controller().stage(next);
    } else {
      if (patch.worktreeRoot !== undefined) directRoot.set(patch.worktreeRoot);
      if (patch.branchPrefix !== undefined) directPrefix.set(patch.branchPrefix);
      if (patch.fetchBeforeCreate !== undefined) directFetch.set(patch.fetchBeforeCreate);
      if (patch.autoCleanup !== undefined) directAutoCleanup.set(patch.autoCleanup);
      if (patch.keepCount !== undefined) directKeepCount.set(String(patch.keepCount));
    }
  };

  const handleSave = async () => {
    if (!canWrite() || !validCount(keepCountDraft())) return;
    errorText.set("");
    savedNotice.set("");
    if (transportAvailable()) {
      try {
        const ok = await controller().save();
        if (disposed) return;
        if (ok) {
          savedNotice.set(props.ctx.copy().saved);
          void controller().refresh();
        }
      } catch (err) {
        if (!disposed) errorText.set(err instanceof Error ? err.message : String(err));
      }
      return;
    }
    const d = defaults();
    const outcome = await executeGuardedSettingsWrite({
      host: props.ctx.host,
      allowed: canWrite(),
      controlKey: "worktree:worktreeSettings",
      method: "worktree.command",
      payload: {
        operation: "worktreeSettings",
        expectedRevision: Number(listing().revision ?? 0),
        ...d,
      },
      isLocked: props.ctx.isLocked,
      onUnknown: props.ctx.recordUnknown,
    });
    if (disposed) return;
    if (outcome.status === "accepted") savedNotice.set(props.ctx.copy().saved);
    else if (outcome.status === "rejected") errorText.set(outcome.error);
  };

  const pickRootFolder = async () => {
    if (!canWrite() || !props.onPickFolder) return;
    const picked = await props.onPickFolder();
    if (disposed || !picked) return;
    stageDefaults({ worktreeRoot: picked });
  };

  const confirmDeleteWorktree = async () => {
    const target = deleteWorktreeTarget();
    deleteWorktreeOpen.set(false);
    deleteWorktreeTarget.set(null);
    if (!target || !transportAvailable()) return;
    errorText.set("");
    savedNotice.set("");
    try {
      const deleted = await controller().deleteWorktree(target.projectId, target.requestId, true);
      if (disposed) return;
      if (deleted) {
        savedNotice.set(props.ctx.copy().saved);
        void controller().refresh();
      }
    } catch (err) {
      if (!disposed) errorText.set(err instanceof Error ? err.message : String(err));
    }
  };

  const openEnvEditor = (project: WorktreeProjectItem, env?: WorkbenchEnvironment) => {
    errorText.set("");
    savedNotice.set("");
    editingEnvProject.set({
      projectId: project.id,
      expectedRevision: Number(project.environmentRevision ?? 0),
    });
    envIdDraft.set(env?.id ?? "");
    envNameDraft.set(env?.name ?? "");
    envSetupDefault.set(env?.setup?.default ?? "");
    envSetupMacos.set(env?.setup?.macos ?? "");
    envSetupLinux.set(env?.setup?.linux ?? "");
    envCleanupDefault.set(env?.cleanup?.default ?? "");
    envActionsDraft.set(
      (env?.actions ?? []).map((a) => ({
        id: a.id,
        name: signal(a.name),
        command: signal(a.script?.default ?? ""),
      })),
    );
  };

  const saveEnvEditor = async () => {
    const target = editingEnvProject();
    if (!target || !transportAvailable()) return;
    errorText.set("");
    savedNotice.set("");
    const env: WorkbenchEnvironment = {
      id: envIdDraft().trim(),
      name: envNameDraft().trim(),
      setup: {
        default: envSetupDefault(),
        ...(envSetupMacos() ? { macos: envSetupMacos() } : {}),
        ...(envSetupLinux() ? { linux: envSetupLinux() } : {}),
      },
      cleanup: { default: envCleanupDefault() },
      actions: envActionsDraft().map((a) => ({
        id: a.id.trim(),
        name: a.name().trim(),
        script: { default: a.command() },
      })),
    };
    try {
      controller().editEnvironment(target.projectId, target.expectedRevision, env);
      const ok = await controller().saveEnvironment();
      if (disposed) return;
      if (ok) {
        editingEnvProject.set(null);
        savedNotice.set(props.ctx.copy().saved);
        void controller().refresh();
      }
    } catch (err) {
      if (!disposed) errorText.set(err instanceof Error ? err.message : String(err));
    }
  };

  const confirmDeleteEnv = async () => {
    const target = deleteEnvTarget();
    deleteEnvOpen.set(false);
    deleteEnvTarget.set(null);
    if (!target || !transportAvailable()) return;
    errorText.set("");
    savedNotice.set("");
    try {
      const ok = await controller().deleteEnvironment(
        target.projectId,
        target.expectedRevision,
        target.envId,
        true,
      );
      if (disposed) return;
      if (ok) {
        savedNotice.set(props.ctx.copy().saved);
        void controller().refresh();
      }
    } catch (err) {
      if (!disposed) errorText.set(err instanceof Error ? err.message : String(err));
    }
  };

  const handleAddProject = async () => {
    if (!canWrite() || !transportAvailable() || !addProjectPath().trim()) return;
    errorText.set("");
    savedNotice.set("");
    try {
      const ok = await controller().addProject(addProjectPath().trim());
      if (disposed) return;
      if (ok) {
        addProjectPath.set("");
        savedNotice.set(props.ctx.copy().saved);
        void controller().refresh();
        void props.ctx.onRefreshShell?.().catch(() => {});
      }
    } catch (err) {
      if (!disposed) errorText.set(err instanceof Error ? err.message : String(err));
    }
  };

  const worktreeUnknowns = () =>
    Object.values(props.ctx.pendingUnknowns()).filter(
      (entry) => entry.method === "worktree.command",
    );

  const deletion = () =>
    snapshot().values.deletion as
      | { deleted?: boolean; deletion?: { blockers?: string[] } }
      | undefined;

  const worktrees = () => (Array.isArray(listing().worktrees) ? listing().worktrees! : []);
  const projects = () => (Array.isArray(listing().projects) ? listing().projects! : []);

  return (
    <View testID="settings.page.worktree" style={{ gap: tokens.spacing.lg }}>
      <ControllerOperationBar
        olderHost={props.ctx.caps().olderHost}
        testIDPrefix="settings.worktree.ctrl"
        controller={controller}
        snapshot={snapshot}
        copy={props.ctx.copy}
        locale={props.ctx.locale}
        localError={errorText}
        localNotice={savedNotice}
      />
      {() =>
        worktreeUnknowns().length > 0 ? (
          <PendingUnknownBannerList
            entries={worktreeUnknowns()}
            copy={props.ctx.copy()}
            onReconcile={(k) => void props.ctx.reconcileControl(k)}
          />
        ) : null
      }
      {() => {
        const del = deletion();
        if (!del || del.deleted !== false) return null;
        const blockers = del.deletion?.blockers ?? [];
        return (
          <SettingsNotice
            testID="settings.worktree.deletionBlockers"
            tone="warning"
            title={props.ctx.copy().worktree.deleteBlockedTitle}
            message={blockers.length ? blockers.join(" · ") : props.ctx.copy().unavailable}
          />
        );
      }}

      <SettingsGroup
        title={props.ctx.copy().worktree.defaultsGroup}
        action={
          <View style={{ flexDirection: "row", gap: tokens.spacing.xs }}>
            {() =>
              isDirty() ? (
                <Button
                  testID="settings.worktree.discard"
                  variant="ghost"
                  size="sm"
                  onPress={() => {
                    if (transportAvailable()) controller().discard();
                    keepCountDraft.set(keepCount());
                  }}
                >
                  {props.ctx.copy().discard}
                </Button>
              ) : null
            }
            <Button
              testID="settings.worktree.save"
              variant="default"
              size="sm"
              disabled={!canWrite() || loading() || !branchPrefix().trim() || !validCount(keepCountDraft())}
              onPress={() => void handleSave()}
            >
              {props.ctx.copy().save}
            </Button>
          </View>
        }
      >
        <SettingsRow
          testID="settings.worktree.root"
          title={props.ctx.copy().worktree.rootTitle}
          description={props.ctx.copy().worktree.rootDesc}
          disabled={!canWrite()}
          detail={
            <InlinePathField
              testID="settings.worktree.root.field"
              value={defaults().worktreeRoot}
              placeholder={listing().defaultRoot || props.ctx.copy().worktree.rootPlaceholder}
              browseLabel={props.ctx.copy().chooseFolder}
              disabled={!canWrite() || loading()}
              onChange={(next) => stageDefaults({ worktreeRoot: next })}
              onPickFolder={props.onPickFolder ? () => void pickRootFolder() : undefined}
            />
          }
        />
        <SettingsRow
          testID="settings.worktree.branchPrefix"
          divider
          title={props.ctx.copy().worktree.branchPrefixTitle}
          description={props.ctx.copy().worktree.branchPrefixDesc}
          disabled={!canWrite()}
          detail={
            <Input
              testID="settings.worktree.branchPrefix.input"
              size="sm"
              value={branchPrefix()}
              disabled={!canWrite() || loading()}
              accessibilityLabel={props.ctx.copy().worktree.branchPrefixTitle}
              onChange={(e) => stageDefaults({ branchPrefix: e.value })}
            />
          }
        />
        <SettingsRow
          testID="settings.worktree.keepCount"
          divider
          title={props.ctx.copy().worktree.keepCountTitle}
          description={props.ctx.copy().worktree.keepCountDesc}
          disabled={!canWrite()}
          control={
            <Input
              testID="settings.worktree.keepCount.input"
              size="sm"
              style={{ width: 96 }}
              value={keepCountDraft()}
              onBlur={() => {
                if (validCount(keepCountDraft())) keepCountDraft.set(keepCount());
              }}
              disabled={!canWrite() || loading()}
              accessibilityLabel={props.ctx.copy().worktree.keepCountTitle}
              onChange={(e) => {
                if (validCount(e.value)) stageDefaults({ keepCount: Number(e.value) });
                keepCountDraft.set(e.value);
              }}
            />
          }
        />
        <SettingsRow
          testID="settings.worktree.fetch"
          divider
          title={props.ctx.copy().worktree.fetchTitle}
          description={props.ctx.copy().worktree.fetchDesc}
          disabled={!canWrite()}
          control={
            <SettingsSwitch
              testID="settings.worktree.fetch.switch"
              size="sm"
              checked={defaults().fetchBeforeCreate}
              disabled={!canWrite() || loading()}
              accessibilityLabel={props.ctx.copy().worktree.fetchTitle}
              onChange={(e) => stageDefaults({ fetchBeforeCreate: e.checked })}
            />
          }
        />
        <SettingsRow
          testID="settings.worktree.autoCleanup"
          divider
          title={props.ctx.copy().worktree.autoCleanupTitle}
          description={props.ctx.copy().worktree.autoCleanupDesc}
          disabled={!canWrite()}
          control={
            <SettingsSwitch
              testID="settings.worktree.autoCleanup.switch"
              size="sm"
              checked={defaults().autoCleanup}
              disabled={!canWrite() || loading()}
              accessibilityLabel={props.ctx.copy().worktree.autoCleanupTitle}
              onChange={(e) => stageDefaults({ autoCleanup: e.checked })}
            />
          }
        />
      </SettingsGroup>

      <SettingsGroup title={props.ctx.copy().worktree.listGroup}>
        {() =>
          worktrees().length > 0 ? (
            <View>
              {worktrees().map((wt, idx) => (
                <SettingsRow
                  testID={`settings.worktree.item.${wt.requestId || idx}`}
                  divider={idx > 0}
                  title={wt.branch || tr("Worktree")}
                  description={wt.projectId ? statusText(wt.projectId) : undefined}
                  control={
                    <View style={{ flexDirection: "row", alignItems: "center", gap: tokens.spacing.xs }}>
                      <Badge variant="outline">{statusText(wt.state || "Ready")}</Badge>
                      {wt.projectId && wt.requestId && transportAvailable() ? (
                        <Button
                          testID={`settings.worktree.delete.${wt.requestId}`}
                          variant="destructive"
                          size="sm"
                          disabled={!canWrite()}
                          onPress={() => {
                            deleteWorktreeTarget.set({
                              projectId: wt.projectId!,
                              requestId: wt.requestId!,
                              branch: wt.branch || statusText(wt.requestId!),
                            });
                            deleteWorktreeOpen.set(true);
                          }}
                        >
                          {props.ctx.copy().delete}
                        </Button>
                      ) : null}
                    </View>
                  }
                />
              ))}
            </View>
          ) : (
            <SettingsRow
              title={loading() ? props.ctx.copy().loading : tr("No worktrees to show.")}
            />
          )
        }
      </SettingsGroup>

      <SettingsGroup title={props.ctx.copy().worktree.environmentsGroup}>
        {() =>
          projects().length === 0 ? (
            <SettingsRow title={props.ctx.caps().olderHost ? tr("Project details are unavailable on this Host.") : props.ctx.copy().noProjects} />
          ) : (
            <View>
              {projects().map((proj, pIdx) => {
                const envs = proj.environments ?? [];
                return (
                  <View>
                    <SettingsRow
                      testID={`settings.worktree.project.${proj.id}`}
                      divider={pIdx > 0}
                      title={proj.name || statusText(proj.id)}
                      description={tr("{0} env", envs.length)}
                      control={
                        <Button
                          testID={`settings.worktree.env.add.${proj.id}`}
                          variant="outline"
                          size="sm"
                          disabled={!canWrite() || !transportAvailable()}
                          onPress={() => openEnvEditor(proj)}
                        >
                          {props.ctx.copy().worktree.addEnvironment}
                        </Button>
                      }
                    />
                    {envs.map((env) => (
                      <SettingsRow
                        testID={`settings.worktree.env.${proj.id}.${env.id}`}
                        divider
                        title={env.name}
                        description={tr("{0} · {1} actions", statusText(env.id), env.actions.length)}
                        control={
                          <View style={{ flexDirection: "row", gap: tokens.spacing.xs }}>
                            <Button
                              testID={`settings.worktree.env.edit.${proj.id}.${env.id}`}
                              variant="outline"
                              size="sm"
                              disabled={!canWrite() || !transportAvailable()}
                              onPress={() => openEnvEditor(proj, env)}
                            >
                              {props.ctx.copy().edit}
                            </Button>
                            <Button
                              testID={`settings.worktree.env.delete.${proj.id}.${env.id}`}
                              variant="destructive"
                              size="sm"
                              disabled={!canWrite() || !transportAvailable()}
                              onPress={() => {
                                deleteEnvTarget.set({
                                  projectId: proj.id,
                                  expectedRevision: Number(proj.environmentRevision ?? 0),
                                  envId: env.id,
                                  envName: env.name,
                                });
                                deleteEnvOpen.set(true);
                              }}
                            >
                              {props.ctx.copy().delete}
                            </Button>
                          </View>
                        }
                      />
                    ))}
                  </View>
                );
              })}
            </View>
          )
        }
      </SettingsGroup>

      {() =>
        editingEnvProject() ? (
          <SettingsGroup
            testID="settings.worktree.envEditor"
            title={props.ctx.copy().worktree.editEnvironment}
            action={
              <View style={{ flexDirection: "row", gap: tokens.spacing.xs }}>
                <Button
                  testID="settings.worktree.envEditor.cancel"
                  variant="ghost"
                  size="sm"
                  onPress={() => editingEnvProject.set(null)}
                >
                  {props.ctx.copy().cancel}
                </Button>
                <Button
                  testID="settings.worktree.envEditor.save"
                  variant="outline"
                  size="sm"
                  disabled={!canWrite() || !envIdDraft().trim() || !envNameDraft().trim()}
                  onPress={() => void saveEnvEditor()}
                >
                  {props.ctx.copy().save}
                </Button>
              </View>
            }
          >
            <SettingsRow
              title={props.ctx.copy().worktree.envId}
              control={
                <Input
                  testID="settings.worktree.envEditor.id"
                  size="sm"
                  style={{ width: 180 }}
                  value={envIdDraft()}
                  accessibilityLabel={props.ctx.copy().worktree.envId}
                  onChange={(e) => envIdDraft.set(e.value)}
                />
              }
            />
            <SettingsRow
              divider
              title={props.ctx.copy().worktree.envName}
              control={
                <Input
                  testID="settings.worktree.envEditor.name"
                  size="sm"
                  style={{ width: 180 }}
                  value={envNameDraft()}
                  accessibilityLabel={props.ctx.copy().worktree.envName}
                  onChange={(e) => envNameDraft.set(e.value)}
                />
              }
            />
            <SettingsRow
              divider
              title={props.ctx.copy().worktree.setupDefault}
              detail={
                <Textarea
                  testID="settings.worktree.envEditor.setupDefault"
                  size="sm"
                  value={envSetupDefault()}
                  accessibilityLabel={props.ctx.copy().worktree.setupDefault}
                  onChange={(e) => envSetupDefault.set(e.value)}
                />
              }
            />
            <SettingsRow
              divider
              title={props.ctx.copy().worktree.setupMacos}
              detail={
                <Textarea
                  testID="settings.worktree.envEditor.setupMacos"
                  size="sm"
                  value={envSetupMacos()}
                  accessibilityLabel={props.ctx.copy().worktree.setupMacos}
                  onChange={(e) => envSetupMacos.set(e.value)}
                />
              }
            />
            <SettingsRow
              divider
              title={props.ctx.copy().worktree.setupLinux}
              detail={
                <Textarea
                  testID="settings.worktree.envEditor.setupLinux"
                  size="sm"
                  value={envSetupLinux()}
                  accessibilityLabel={props.ctx.copy().worktree.setupLinux}
                  onChange={(e) => envSetupLinux.set(e.value)}
                />
              }
            />
            <SettingsRow
              divider
              title={props.ctx.copy().worktree.cleanupDefault}
              detail={
                <Textarea
                  testID="settings.worktree.envEditor.cleanupDefault"
                  size="sm"
                  value={envCleanupDefault()}
                  accessibilityLabel={props.ctx.copy().worktree.cleanupDefault}
                  onChange={(e) => envCleanupDefault.set(e.value)}
                />
              }
            />
            <SettingsRow
              divider
              title={props.ctx.copy().worktree.actionsTitle}
              control={
                <Button
                  testID="settings.worktree.envEditor.addAction"
                  variant="outline"
                  size="sm"
                  onPress={() =>
                    envActionsDraft.set([
                      ...envActionsDraft(),
                      { id: `action-${envActionsDraft().length + 1}`, name: signal("Run"), command: signal("") },
                    ])
                  }
                >
                  {props.ctx.copy().worktree.addAction}
                </Button>
              }
              detail={
                <View style={{ gap: tokens.spacing.xs }}>
                  {envActionsDraft().map((act, aIdx) => (
                    <View
                      style={{
                        flexDirection: "row",
                        gap: tokens.spacing.xs,
                        alignItems: "center",
                      }}
                    >
                      <Input
                        size="xs"
                        style={{ width: 100 }}
                        value={act.name()}
                        placeholder={tr("Action")}
                        accessibilityLabel={tr("Action name")}
                        onChange={(e) => act.name.set(e.value)}
                      />
                      <Input
                        size="xs"
                        style={{ flex: 1 }}
                        value={act.command()}
                        placeholder="pnpm test"
                        accessibilityLabel={tr("Action script")}
                        onChange={(e) => act.command.set(e.value)}
                      />
                      <Button
                        variant="ghost"
                        size="sm"
                        onPress={() =>
                          envActionsDraft.set(envActionsDraft().filter((_, i) => i !== aIdx))
                        }
                      >
                        {props.ctx.copy().delete}
                      </Button>
                    </View>
                  ))}
                </View>
              }
            />
          </SettingsGroup>
        ) : null
      }

      <SettingsGroup title={props.ctx.copy().worktree.addProjectGroup}>
        <SettingsRow
          testID="settings.worktree.addProject"
          title={props.ctx.copy().worktree.addProjectTitle}
          control={
            <Button
              testID="settings.worktree.addProject.submit"
              variant="outline"
              size="sm"
              disabled={!canWrite() || !transportAvailable() || !addProjectPath().trim()}
              onPress={() => void handleAddProject()}
            >
              {props.ctx.copy().worktree.addProjectAction}
            </Button>
          }
          detail={
            <InlinePathField
              testID="settings.worktree.addProject.field"
              value={addProjectPath()}
              placeholder={props.ctx.copy().worktree.addProjectPlaceholder}
              browseLabel={props.ctx.copy().chooseFolder}
              disabled={!canWrite() || !transportAvailable()}
              onChange={(v) => addProjectPath.set(v)}
              onPickFolder={
                props.onPickFolder
                  ? async () => {
                      const picked = await props.onPickFolder?.();
                      if (!disposed && picked) addProjectPath.set(picked);
                    }
                  : undefined
              }
            />
          }
        />
      </SettingsGroup>

      <AlertDialog
        open={deleteWorktreeOpen()}
        onOpenChange={(e) => {
          if (!e.open) deleteWorktreeOpen.set(false);
        }}
      >
        <AlertDialogContent testID="settings.worktree.deleteDialog">
          <AlertDialogHeader>
            <AlertDialogTitle>{props.ctx.copy().worktree.deleteWorktreeTitle}</AlertDialogTitle>
            <AlertDialogDescription>
              {`${deleteWorktreeTarget()?.branch ?? ""} — ${props.ctx.copy().worktree.deleteWorktreeBody}`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel onPress={() => deleteWorktreeOpen.set(false)}>
              {props.ctx.copy().cancel}
            </AlertDialogCancel>
            <AlertDialogAction
              testID="settings.worktree.deleteConfirm"
              onPress={() => void confirmDeleteWorktree()}
            >
              {props.ctx.copy().delete}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={deleteEnvOpen()}
        onOpenChange={(e) => {
          if (!e.open) deleteEnvOpen.set(false);
        }}
      >
        <AlertDialogContent testID="settings.worktree.deleteEnvDialog">
          <AlertDialogHeader>
            <AlertDialogTitle>{props.ctx.copy().worktree.deleteEnvironmentTitle}</AlertDialogTitle>
            <AlertDialogDescription>
              {deleteEnvTarget()?.envName ?? ""}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel onPress={() => deleteEnvOpen.set(false)}>
              {props.ctx.copy().cancel}
            </AlertDialogCancel>
            <AlertDialogAction
              testID="settings.worktree.deleteEnvConfirm"
              onPress={() => void confirmDeleteEnv()}
            >
              {props.ctx.copy().delete}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </View>
  );
}
