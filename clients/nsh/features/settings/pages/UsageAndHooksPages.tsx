import { statusText, tr } from "../../../shared/i18n";
import { View, cleanup, effect, signal } from "nsh";
import { Badge, Button, Input, Select, Textarea } from "nsh-longbridge";
import type {
  LocalDesktopResourceHook as Hook,
  WorkbenchAnalyticsSummary,
} from "../../../../client-ts/generated/host-protocol";
import { SettingsGroup, SettingsNotice, SettingsRow } from "../../../components/settings-kit";
import { tokens } from "../../../ui-kit/desktopTokens";
import { createHooksController, createUsageController, validateHooks } from "../controls";
import type { SharedSettingsPageContext } from "./GeneralAndAppearancePages";
import {
  ControllerOperationBar,
  NativeCapabilityBadge,
  buildSettingsContext,
  useScopedController,
} from "./slice5aSupport";
import { UsageChart, UsageStats } from "./UsageChart";

export function UsagePage(props: { ctx: SharedSettingsPageContext }) {
  const { controller, snapshot, transportAvailable } = useScopedController({
    resolve: () => buildSettingsContext(props.ctx),
    create: createUsageController,
    onStart: async (ctrl, canRemote) => {
      if (canRemote) {
        await ctrl.refresh();
      }
    },
  });

  const searchQuery = signal("");
  const errorText = signal("");

  let disposed = false;
  cleanup(() => {
    disposed = true;
  });

  const summary = () => snapshot().values.summary as WorkbenchAnalyticsSummary | undefined;
  const details = () => controller().details(summary()?.today ?? "", searchQuery().trim());
  const opLocked = () => {
    const st = snapshot().operation?.state;
    return st === "pending" || st === "unknown" || snapshot().loading.includes("summary");
  };

  effect(() => {
    const owner = controller();
    if (!transportAvailable() || !summary()?.syncing || snapshot().errors.summary || opLocked()) return;
    const timer = setTimeout(() => {
      if (owner === controller()) void owner.refresh();
    }, 2000);
    cleanup(() => clearTimeout(timer));
  });

  const handleSync = async () => {
    if (!transportAvailable() || opLocked()) return;
    errorText.set("");
    try {
      await controller().sync();
    } catch (err) {
      if (!disposed) errorText.set(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <View testID="settings.page.usage" style={{ gap: tokens.spacing.lg }}>
      <ControllerOperationBar
        olderHost={props.ctx.caps().olderHost}
        testIDPrefix="settings.usage.ctrl"
        controller={controller}
        snapshot={snapshot}
        copy={props.ctx.copy}
        locale={props.ctx.locale}
        localError={errorText}
      />

      {() => summary()?.error?.trim() ? (
        <SettingsNotice compact testID="settings.usage.error" tone="warning" message={summary()!.error!} />
      ) : null}
      <SettingsGroup
        title={props.ctx.copy().usage.summaryGroup}
        action={
          snapshot().errors.summary ? (
            <Button
              testID="settings.usage.refresh"
              variant="outline"
              size="sm"
              disabled={!transportAvailable() || opLocked()}
              onPress={() => void controller().refresh()}
            >
              {props.ctx.copy().refresh}
            </Button>
          ) : (
            <Button
              testID="settings.usage.sync"
              variant="outline"
              size="sm"
              disabled={!transportAvailable() || opLocked() || summary()?.syncing || props.ctx.caps().readOnly}
              onPress={() => void handleSync()}
            >
              {summary()?.syncing ? props.ctx.copy().usage.syncing : props.ctx.copy().usage.syncNow}
            </Button>
          )
        }
      >
        <UsageStats ctx={props.ctx} summary={summary} />
      </SettingsGroup>

      <UsageChart ctx={props.ctx} summary={summary} />

      <SettingsGroup
        title={props.ctx.copy().usage.skillsGroup}
        action={summary()?.skills.length ? (
            <Input
              testID="settings.usage.skillsSearch.input"
              size="xs" style={{ width: 180 }}
              value={searchQuery()}
              placeholder={props.ctx.copy().usage.searchPlaceholder}
              accessibilityLabel={props.ctx.copy().usage.searchPlaceholder}
              onChange={(e) => searchQuery.set(e.value)}
            />
        ) : undefined}
      >
        {() => {
          const skills = details().skills;
          if (skills.length === 0) {
            const zh = props.ctx.locale() === "zh-CN";
            if (summary()?.skills.length) return <SettingsRow title={zh ? "无匹配技能" : "No matching skills"} />;
            return <SettingsRow title={summary() ? (zh ? "暂无技能调用记录" : "No skill calls yet") : tr("Unavailable")} />;
          }
          return (
            <View>
              {skills.map((skill, idx) => (
                <SettingsRow
                  testID={`settings.usage.skill.${skill.name}`}
                  divider={idx > 0}
                  title={skill.name}
                  control={<Badge variant="secondary">{`${skill.calls}`}</Badge>}
                />
              ))}
            </View>
          );
        }}
      </SettingsGroup>
    </View>
  );
}

export function HooksPage(props: { ctx: SharedSettingsPageContext }) {
  const { controller, snapshot, transportAvailable } = useScopedController({
    resolve: () => buildSettingsContext(props.ctx),
    create: createHooksController,
    onStart: async (ctrl, canRemote) => {
      await ctrl.restore();
      if (canRemote) {
        await ctrl.refresh();
      }
    },
  });

  const editingIndex = signal<number | null>(null);
  const nameDraft = signal("");
  const eventDraft = signal<Hook["event"]>("PreToolUse");
  const matcherDraft = signal("*");
  const argvDraft = signal('["echo", "ok"]');
  const timeoutDraft = signal("10000");
  const errorText = signal("");
  const noticeText = signal("");

  let disposed = false;
  cleanup(() => {
    disposed = true;
  });

  const hooks = () => ((snapshot().values.draft as Hook[] | undefined) ?? []);
  const statusObj = () =>
    snapshot().values.status as
      | {
          path?: string;
          revision?: string;
          external?: boolean;
          projects?: Array<{
            projectId: string;
            root: string;
            connected: boolean;
            applied: boolean;
          }>;
        }
      | undefined;
  const dirty = () => snapshot().values.dirty === true;
  const conflict = () => snapshot().values.conflict === true;
  const opLocked = () => {
    const st = snapshot().operation?.state;
    return st === "pending" || st === "unknown";
  };
  const canWrite = () => transportAvailable() && !props.ctx.caps().readOnly && !opLocked();
  const hooksLoaded = () => Boolean(statusObj()?.revision);
  const hasRelaunch = () => snapshot().native.includes("relaunch");
  const relaunchGuidance = () => props.ctx.host.authority?.()?.capabilities.restartGuidance;

  const eventLabel = (ev: Hook["event"]) => {
    const copy = props.ctx.copy().hooks;
    if (ev === "PreToolUse") return copy.eventPre;
    if (ev === "PostToolUse") return copy.eventPost;
    return copy.eventFailure;
  };

  const openEditor = (index: number) => {
    errorText.set("");
    noticeText.set("");
    const existing = index >= 0 ? hooks()[index] : undefined;
    editingIndex.set(index);
    nameDraft.set(existing?.name ?? "");
    eventDraft.set(existing?.event ?? "PreToolUse");
    matcherDraft.set(existing?.matcher ?? "*");
    argvDraft.set(JSON.stringify(existing?.argv ?? ["echo", "hook"]));
    timeoutDraft.set(String(existing?.timeoutMs ?? 10000));
  };

  const commitEditorToDraft = () => {
    errorText.set("");
    noticeText.set("");
    const idx = editingIndex();
    if (idx === null) return;
    try {
      const parsedArgv: unknown = JSON.parse(argvDraft());
      if (!Array.isArray(parsedArgv) || parsedArgv.some((v) => typeof v !== "string")) {
        throw new Error(tr("Command argv must be a JSON array of strings"));
      }
      const nextHook: Hook = {
        name: nameDraft().trim(),
        event: eventDraft(),
        matcher: matcherDraft().trim(),
        argv: parsedArgv as string[],
        timeoutMs: Number(timeoutDraft()),
      };
      const current = hooks();
      const nextList =
        idx < 0 ? [...current, nextHook] : current.map((item, i) => (i === idx ? nextHook : item));
      validateHooks(nextList);
      controller().stage(nextList);
      editingIndex.set(null);
    } catch (err) {
      errorText.set(err instanceof Error ? err.message : String(err));
    }
  };

  const removeHook = (index: number) => {
    errorText.set("");
    noticeText.set("");
    try {
      const nextList = hooks().filter((_, i) => i !== index);
      controller().stage(nextList);
    } catch (err) {
      errorText.set(err instanceof Error ? err.message : String(err));
    }
  };

  const moveHook = (from: number, to: number) => {
    errorText.set("");
    noticeText.set("");
    try {
      controller().move(from, to);
    } catch (err) {
      errorText.set(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSave = async () => {
    if (!canWrite() || conflict()) return;
    errorText.set("");
    noticeText.set("");
    try {
      const ok = await controller().save();
      if (!disposed && ok) noticeText.set(props.ctx.copy().saved);
    } catch (err) {
      if (!disposed) errorText.set(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRelaunch = async () => {
    if (!hasRelaunch() || opLocked()) return;
    errorText.set("");
    noticeText.set("");
    try {
      const ok = await controller().relaunch();
      if (!disposed && ok) noticeText.set(props.ctx.copy().saved);
    } catch (err) {
      if (!disposed) errorText.set(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <View testID="settings.page.hooks" style={{ gap: tokens.spacing.lg }}>
      <ControllerOperationBar
        olderHost={props.ctx.caps().olderHost}
        testIDPrefix="settings.hooks.ctrl"
        controller={controller}
        snapshot={snapshot}
        copy={props.ctx.copy}
        locale={props.ctx.locale}
        localError={errorText}
        localNotice={noticeText}
        canCheckReceipt={true}
      />

      {() =>
        conflict() ? (
          <SettingsNotice
            testID="settings.hooks.conflict"
            tone="warning"
            message={props.ctx.copy().hooks.conflictNotice}
            action={
              <Button
                testID="settings.hooks.discardConflict"
                variant="outline"
                size="sm"
                onPress={() => controller().discard()}
              >
                {props.ctx.copy().discard}
              </Button>
            }
          />
        ) : null
      }

      {() =>
        dirty() && !conflict() ? (
          <SettingsNotice
            testID="settings.hooks.draftNotice"
            tone="info"
            message={props.ctx.copy().hooks.draftNotice}
            compact
            action={
              <Button
                testID="settings.hooks.discard"
                variant="ghost"
                size="sm"
                onPress={() => controller().discard()}
              >
                {props.ctx.copy().discard}
              </Button>
            }
          />
        ) : null
      }

      {() =>
        hooks().length >= 64 ? (
          <SettingsNotice
            testID="settings.hooks.limitReached"
            tone="warning"
            message={props.ctx.copy().hooks.limitReached}
            compact
          />
        ) : null
      }

      <SettingsGroup
        title={props.ctx.copy().hooks.listGroup}
        subtitle={
          statusObj()?.path
            ? `${statusObj()!.path} · ${props.ctx.copy().hooks.limitLabel(hooks().length)}`
            : props.ctx.copy().hooks.limitLabel(hooks().length)
        }
        action={
          <View style={{ flexDirection: "row", gap: tokens.spacing.xs }}>
            <Button
              testID="settings.hooks.refresh"
              variant="ghost"
              size="sm"
              disabled={!transportAvailable() || opLocked()}
              onPress={() => void controller().refresh()}
            >
              {props.ctx.copy().refresh}
            </Button>
            <Button
              testID="settings.hooks.add"
              variant="outline"
              size="sm"
              disabled={!canWrite() || !hooksLoaded() || hooks().length >= 64}
              onPress={() => openEditor(-1)}
            >
              {props.ctx.copy().hooks.addHook}
            </Button>
            <Button
              testID="settings.hooks.save"
              variant="default"
              size="sm"
              disabled={!canWrite() || conflict() || !dirty()}
              onPress={() => void handleSave()}
            >
              {props.ctx.copy().save}
            </Button>
          </View>
        }
      >
        {() =>
          hooks().length === 0 ? (
            <SettingsRow title={props.ctx.copy().emptyList} />
          ) : (
            <View>
              {hooks().map((hook, idx) => (
                <SettingsRow
                  testID={`settings.hooks.item.${idx}`}
                  divider={idx > 0}
                  title={hook.name}
                  description={tr("{0} · {1} · {2} ({3}ms)", eventLabel(hook.event), hook.matcher, hook.argv.join(" "), hook.timeoutMs)}
                  control={
                    <View style={{ flexDirection: "row", gap: tokens.spacing.xs }}>
                      <Button
                        testID={`settings.hooks.up.${idx}`}
                        variant="ghost"
                        size="sm"
                        disabled={!canWrite() || idx === 0}
                        onPress={() => moveHook(idx, idx - 1)}
                      >
                        {props.ctx.copy().hooks.moveUp}
                      </Button>
                      <Button
                        testID={`settings.hooks.down.${idx}`}
                        variant="ghost"
                        size="sm"
                        disabled={!canWrite() || idx === hooks().length - 1}
                        onPress={() => moveHook(idx, idx + 1)}
                      >
                        {props.ctx.copy().hooks.moveDown}
                      </Button>
                      <Button
                        testID={`settings.hooks.edit.${idx}`}
                        variant="outline"
                        size="sm"
                        disabled={!canWrite()}
                        onPress={() => openEditor(idx)}
                      >
                        {props.ctx.copy().edit}
                      </Button>
                      <Button
                        testID={`settings.hooks.delete.${idx}`}
                        variant="destructive"
                        size="sm"
                        disabled={!canWrite()}
                        onPress={() => removeHook(idx)}
                      >
                        {props.ctx.copy().delete}
                      </Button>
                    </View>
                  }
                />
              ))}
            </View>
          )
        }
      </SettingsGroup>

      {() =>
        editingIndex() !== null ? (
          <SettingsGroup
            testID="settings.hooks.editor"
            title={
              editingIndex()! < 0
                ? props.ctx.copy().hooks.addHook
                : props.ctx.copy().hooks.editHook
            }
            action={
              <View style={{ flexDirection: "row", gap: tokens.spacing.xs }}>
                <Button
                  testID="settings.hooks.editor.cancel"
                  variant="ghost"
                  size="sm"
                  onPress={() => editingIndex.set(null)}
                >
                  {props.ctx.copy().cancel}
                </Button>
                <Button
                  testID="settings.hooks.editor.apply"
                  variant="outline"
                  size="sm"
                  onPress={commitEditorToDraft}
                >
                  {props.ctx.copy().confirm}
                </Button>
              </View>
            }
          >
            <SettingsRow
              title={props.ctx.copy().hooks.nameLabel}
              control={
                <Input
                  testID="settings.hooks.editor.name"
                  size="sm"
                  style={{ width: 220 }}
                  value={nameDraft()}
                  accessibilityLabel={props.ctx.copy().hooks.nameLabel}
                  onChange={(e) => nameDraft.set(e.value)}
                />
              }
            />
            <SettingsRow
              divider
              title={props.ctx.copy().hooks.eventLabel}
              control={
                <Select
                  testID="settings.hooks.editor.event"
                  size="sm"
                  value={eventDraft()}
                  items={[
                    { value: "PreToolUse", title: props.ctx.copy().hooks.eventPre },
                    { value: "PostToolUse", title: props.ctx.copy().hooks.eventPost },
                    { value: "PostToolUseFailure", title: props.ctx.copy().hooks.eventFailure },
                  ]}
                  onChange={(e) => {
                    if (
                      e.value === "PreToolUse" ||
                      e.value === "PostToolUse" ||
                      e.value === "PostToolUseFailure"
                    ) {
                      eventDraft.set(e.value);
                    }
                  }}
                />
              }
            />
            <SettingsRow
              divider
              title={props.ctx.copy().hooks.matcherLabel}
              control={
                <Input
                  testID="settings.hooks.editor.matcher"
                  size="sm"
                  style={{ width: 160 }}
                  value={matcherDraft()}
                  accessibilityLabel={props.ctx.copy().hooks.matcherLabel}
                  onChange={(e) => matcherDraft.set(e.value)}
                />
              }
            />
            <SettingsRow
              divider
              title={props.ctx.copy().hooks.timeoutLabel}
              control={
                <Input
                  testID="settings.hooks.editor.timeout"
                  size="sm"
                  style={{ width: 120 }}
                  value={timeoutDraft()}
                  accessibilityLabel={props.ctx.copy().hooks.timeoutLabel}
                  onChange={(e) => timeoutDraft.set(e.value)}
                />
              }
            />
            <SettingsRow
              divider
              title={props.ctx.copy().hooks.argvLabel}
              detail={
                <Textarea
                  testID="settings.hooks.editor.argv"
                  size="sm"
                  value={argvDraft()}
                  accessibilityLabel={props.ctx.copy().hooks.argvLabel}
                  onChange={(e) => argvDraft.set(e.value)}
                />
              }
            />
          </SettingsGroup>
        ) : null
      }

      <SettingsGroup title={props.ctx.copy().hooks.relaunchTitle}>
        <SettingsRow
          testID="settings.hooks.relaunch"
          title={props.ctx.copy().hooks.relaunchAction}
          description={!hasRelaunch() && relaunchGuidance() ? statusText(relaunchGuidance()!) : undefined}
          control={
            hasRelaunch() ? (
              <Button
                testID="settings.hooks.relaunch.button"
                variant="outline"
                size="sm"
                disabled={opLocked()}
                onPress={() => void handleRelaunch()}
              >
                {props.ctx.copy().hooks.relaunchAction}
              </Button>
            ) : (
              <NativeCapabilityBadge
                testID="settings.hooks.relaunch.unavailable"
                available={false}
                copy={props.ctx.copy()}
              />
            )
          }
        />
      </SettingsGroup>

      <SettingsGroup title={props.ctx.copy().hooks.projectsGroup}>
        {() => {
          const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
          const projs = (statusObj()?.projects ?? []).filter((proj) => {
            const name = (proj.root || proj.projectId).split(/[\\/]/).at(-1) || proj.root || proj.projectId;
            return !uuidPattern.test(name);
          });
          if (projs.length === 0) return <SettingsRow title={props.ctx.caps().olderHost ? tr("Project details are unavailable on this Host.") : props.ctx.copy().noProjects} />;
          return (
            <View>
              {projs.map((proj, idx) => (
                <SettingsRow
                  divider={idx > 0}
                  title={statusText(proj.root || proj.projectId)}
                  control={
                    <Badge variant={proj.applied ? "success" : "outline"}>
                      {proj.applied ? props.ctx.copy().enabled : props.ctx.copy().disabled}
                    </Badge>
                  }
                />
              ))}
            </View>
          );
        }}
      </SettingsGroup>
    </View>
  );
}
