import { Text, View, cleanup, colorScheme, computed, signal, untracked } from "nsh";
import { Button as BaseButton, Input } from "nsh/base";
import { windowState } from "nsh/desktop";
import { Icon } from "nsh-icon";
import { ArrowUp, Check, ChevronDown, FolderPlus, Plus, ShieldCheck, X } from "nsh-icon-lucide";
import {
  Button,
  DropdownMenu,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  Spinner,
} from "nsh-longbridge";
import { statusText, tr } from "../../shared/i18n";
import {
  BREAKPOINTS,
  SUBTLE_COLOR_TRANSITION,
  SUBTLE_OPACITY_TRANSITION,
  composerSurfaceColors,
  iconClassFor,
  transcriptHorizontalPadding,
} from "../../ui-kit/design";
import { surfacePalette, tokens } from "../../ui-kit/desktopTokens";
import { ContextMeterTrigger } from "./ComposerControls";
import { SessionBridge } from "../../shared/sessionStateRuntime";
import { effortLabel, MAX_ATTACHMENTS } from "./composer/uiHelpers";
import type { Draft } from "./composer/draft";
import { isPlainRecord } from "../../shared/hostRpcError";
import { modelAvailable, resolveDraftModel, type NewConversationCatalog } from "./composer/catalog";
import type { Model, ShellHostAdapter, Upload } from "./types";

type Choice = Model & { label: string; providerName?: string };
type CatalogState = "loading" | "error" | (NewConversationCatalog & { choices: Choice[] });

const INTERNAL_PROVIDER_ID_RE = /^(?:(?:app|prov|provider)_[a-f0-9]{8,}|[a-f0-9]{8}-[a-f0-9-]{27,}|[a-f0-9]{16,})$/i;

export function formatProjectlessProviderName(providerId: string, providerName?: string): string {
  const named = providerName?.trim();
  if (named) return named;
  if (INTERNAL_PROVIDER_ID_RE.test(providerId)) return "";
  if (providerId === "areal_openai" || providerId === "openai") return "OpenAI";
  if (providerId === "anthropic") return "Anthropic";
  if (providerId === "google_gemini" || providerId === "gemini") return "Google Gemini";
  return providerId;
}

function rememberedModel(raw: unknown): NewConversationCatalog["lastAcceptedModel"] {
  if (raw == null) return null;
  if (!isPlainRecord(raw)) throw Error("Invalid preference");
  const ref = raw.model;
  const model = isPlainRecord(ref) && typeof ref.providerId === "string" && typeof ref.modelId === "string"
    ? { providerId: ref.providerId, modelId: ref.modelId } : null;
  const modelId = raw.modelId ?? model?.modelId;
  if (typeof modelId !== "string" || (model && model.modelId !== modelId)) throw Error("Invalid preference");
  return { model, modelId, reasoningEffort: typeof raw.reasoningEffort === "string" ? raw.reasoningEffort : null };
}

export function createProjectlessDraft() {
  const initial = (): Draft => ({ text: "", permission: "autoReview", files: [] });
  const value = signal(initial());
  const preparing = signal(false);
  const error = signal("");
  const allocation = signal<{
    requestId: string;
    projectId?: string;
    hostId: string;
    principal: string;
  } | null>(null);
  let revision = 0;
  const change = (fields: Partial<Draft>) => {
    revision++;
    value.set({ ...untracked(value), ...fields });
  };
  return {
    value,
    change,
    preparing,
    error,
    allocation,
    snapshot: () => ({ draft: value(), revision }),
    remainder(submitted: { draft: Draft; revision: number }) {
      if (revision === submitted.revision) return "";
      const text = value().text;
      return text.startsWith(submitted.draft.text) ? text.slice(submitted.draft.text.length) : text;
    },
    reset() {
      allocation.set(null);
      value.set(initial());
      error.set("");
      revision++;
    },
  };
}

/**
 * 无项目工作台就绪态（1:1 对齐 Electron ProjectlessDraft）：
 * - 居中单行欢迎标题 + 底部圆角输入卡 + 贴合顶部的 "Work outside a project" 环境条；
 * - 真实接入 Host `projectless.command`（catalog 读取可用模型，提交时 prepare 申请真实项目外目录），绝不伪造输入。
 */
export function ProjectlessEmptyComposer(props: {
  host: ShellHostAdapter;
  canAddProject: boolean;
  busy: boolean;
  onAddProject: () => void;
  state: ReturnType<typeof createProjectlessDraft>;
  onSubmit: () => Promise<void>;
  pickUploads?: () => Promise<string>;
  onOpenModelsSettings?: () => void;
}) {
  const { value, change, preparing, error } = props.state;
  const text = () => value().text;
  const picking = signal(false);
  const composing = signal(false);
  const catalog = signal<CatalogState>("loading");
  const loaded = () => {
    const state = catalog();
    return typeof state === "string" ? null : state;
  };
  const models = () => loaded()?.choices ?? [];
  const selection = computed(() => resolveDraftModel(loaded(), value()));
  const selected = () => {
    const { sendable } = selection();
    return models().find(m => m.providerId === sendable?.providerId && m.modelId === sendable?.modelId);
  };
  let disposed = false;

  cleanup(() => {
    disposed = true;
  });

  const loadModels = async () => {
    catalog.set("loading");
    try {
      const raw = await props.host.projectlessCatalog?.();
      if (disposed) return;
      if (!raw || !Array.isArray(raw.models)) throw Error("Invalid catalog");
      const choices: Choice[] = [];
      const rows: NewConversationCatalog["models"] = [];
      for (const row of raw.models) {
        if (
          !isPlainRecord(row) ||
          typeof row.modelId !== "string" ||
          (row.providerId !== null && typeof row.providerId !== "string")
        )
          throw Error("Invalid model");
        const item = row as NewConversationCatalog["models"][number];
        rows.push(item);
        if (row.providerId && modelAvailable(item)) {
          const label = typeof row.displayName === "string" ? row.displayName.trim() : "";
          const providerName = typeof row.providerName === "string" ? row.providerName.trim() : "";
          choices.push({
            providerId: row.providerId,
            modelId: row.modelId,
            label: label || row.modelId,
            providerName: formatProjectlessProviderName(row.providerId, providerName) || undefined,
          });
        }
      }
      catalog.set({ models: rows, choices, lastAcceptedModel: rememberedModel(raw.lastAcceptedModel) });
      const choice = selection();
      if (!value().model && choice.sendable) change({ model: choice.sendable, effort: choice.effort });
    } catch {
      if (!disposed) catalog.set("error");
    }
  };
  void loadModels();

  const disabled = () =>
    !value().model ||
    !selected() ||
    (!text().trim() && !value().files?.length) ||
    preparing() ||
    picking() ||
    composing() ||
    props.busy;
  const handleSubmit = () => {
    if (!disabled()) void props.onSubmit();
  };
  const attach = async () => {
    if (picking() || preparing()) return;
    picking.set(true);
    try {
      const raw = await (props.pickUploads ? props.pickUploads() : SessionBridge.pickUploads());
      if (!raw || disposed) return;
      const files: Upload[] = JSON.parse(raw);
      const next = [...(value().files ?? []), ...files];
      if (next.length > MAX_ATTACHMENTS) return error.set(tr("Select up to 16 files"));
      change({ files: next });
      error.set("");
    } catch {
      if (!disposed) error.set(tr("Missing attachments in draft"));
    } finally {
      if (!disposed) picking.set(false);
    }
  };

  const horizontalPadding = () => transcriptHorizontalPadding(windowState()?.contentBounds.size.width ?? 1120);

  return (
    <View
      testID="workspace.empty"
      style={{
        flex: 1,
        backgroundColor: surfacePalette(colorScheme()).bg,
        justifyContent: "space-between",
      }}
    >
      {/* 居中欢迎标题 */}
      <View
        style={{
          flex: 1,
          justifyContent: "center",
          alignItems: "center",
          paddingLeft: horizontalPadding(),
          paddingRight: horizontalPadding(),
        }}
      >
        <Text
          style={{
            fontSize: 26,
            fontWeight: "500",
            color: surfacePalette(colorScheme()).text,
            textAlign: "center",
          }}
        >
          {tr("What would you like to build?")}
        </Text>
      </View>

      {/* 底部居中贴合式 "Work outside a project" 环境条 + 圆角 20pt 输入卡 */}
      <View
        style={{
          width: "100%",
          maxWidth: BREAKPOINTS.chatTrackWidth,
          alignSelf: "center",
          paddingLeft: horizontalPadding(),
          paddingRight: horizontalPadding(),
          paddingTop: 6,
          paddingBottom: 20,
          gap: 0,
        }}
      >
        {() =>
          error() ? (
            <View
              style={{
                paddingBottom: tokens.spacing.xs,
                flexDirection: "row",
                alignItems: "center",
                gap: tokens.spacing.sm,
              }}
            >
              <Text
                testID="projectless.error"
                role="alert"
                style={{ fontSize: tokens.typography.meta, color: surfacePalette(colorScheme()).warningText }}
              >
                {statusText(error())}
              </Text>
              {props.state.allocation() ? (
                <Button
                  testID="projectless.retry"
                  variant="ghost"
                  size="xs"
                  disabled={disabled()}
                  onPress={handleSubmit}
                >
                  {tr("Retry")}
                </Button>
              ) : null}
            </View>
          ) : null
        }

        {() => {
          const state = catalog();
          const phase = typeof state === "string" ? state : !state.models.length ? "empty"
            : state.choices.length ? "ready" : "unavailable";
          if (phase === "ready") return selection().reselect ? (
            <Text testID="projectless.catalog.reselect" role="alert" class="text-xs text-muted-foreground whitespace-normal">
              {tr("Select an available model before sending.")}
            </Text>
          ) : null;
          const label =
            phase === "loading"
              ? tr("Loading available models…")
              : phase === "error"
                ? tr("Could not load model catalog")
                : phase === "empty"
                  ? tr("No models configured.")
                  : tr("No models available.");
          const retryFirst = phase === "error" || !props.onOpenModelsSettings;
          return (
            <View testID="projectless.catalog.notice" class="flex-row flex-wrap items-center gap-2 px-3 pb-3">
              <Text testID={"projectless.catalog." + phase} class="text-xs text-muted-foreground whitespace-normal">
                {label}
              </Text>
              {phase !== "loading" ? (
                <View class="flex-row flex-wrap items-center gap-2">
                  {props.onOpenModelsSettings ? (
                    <Button
                      testID="projectless.catalog.settings"
                      variant={retryFirst ? "ghost" : "default"}
                      size="xs"
                      onPress={props.onOpenModelsSettings}
                    >
                      {tr("Open Models settings")}
                    </Button>
                  ) : null}
                  <Button
                    testID="projectless.catalog.retry"
                    variant={retryFirst ? "default" : "ghost"}
                    size="xs"
                    onPress={() => void loadModels()}
                  >
                    {tr("Retry")}
                  </Button>
                </View>
              ) : null}
            </View>
          );
        }}

        {/* 贴合在输入卡顶部的项目外环境条 */}
        <View
          testID="projectless.envStrip"
          style={{
            marginLeft: 12,
            marginRight: 12,
            height: 34,
            paddingLeft: 10,
            paddingRight: 10,
            borderTopLeftRadius: 12,
            borderTopRightRadius: 12,
            borderWidth: 1,
            borderBottomWidth: 0,
            borderColor: composerSurfaceColors(colorScheme()).border,
            backgroundColor: surfacePalette(colorScheme()).surface,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
          }}
        >
          <DropdownMenu
            placement="top"
            align="start"
            contentStyle={{
              backgroundColor: surfacePalette(colorScheme()).surfaceElevated,
              borderColor: surfacePalette(colorScheme()).borderStrong,
              borderWidth: 1,
            }}
            trigger={
              <Button
                variant="ghost"
                size="xs"
                testID="projectless.envTrigger"
                accessibilityLabel={tr("Work outside a project")}
                labelStyle={{ fontSize: tokens.typography.meta, color: surfacePalette(colorScheme()).muted }}
              >
                <Icon icon={X} size={12} class={iconClassFor(colorScheme(), "muted")} />
                {tr("Work outside a project")}
              </Button>
            }
          >
            <DropdownMenuItem
              testID="empty.addProject"
              disabled={!props.canAddProject || props.busy}
              labelStyle={{ color: surfacePalette(colorScheme()).text }}
              onSelect={props.onAddProject}
            >
              <Icon icon={FolderPlus} size={13} class={iconClassFor(colorScheme(), "muted")} />
              {tr("Open project")}
            </DropdownMenuItem>
            <DropdownMenuItem
              testID="projectless.stayProjectless"
              labelStyle={{ color: surfacePalette(colorScheme()).text }}
              onSelect={() => {}}
            >
              <Icon icon={Check} size={13} class={iconClassFor(colorScheme(), "default")} />
              {tr("Work outside a project")}
            </DropdownMenuItem>
          </DropdownMenu>
          {() =>
            preparing() ? (
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                <Spinner size="sm" />
                <Text style={{ fontSize: tokens.typography.micro, color: surfacePalette(colorScheme()).muted }}>
                  {tr("Preparing workspace…")}
                </Text>
              </View>
            ) : null
          }
        </View>

        {/* 圆角 20pt 输入卡 */}
        <View
          testID="projectless.composer.card"
          style={{
            borderRadius: 20,
            borderWidth: 1,
            borderColor: composerSurfaceColors(colorScheme()).border,
            backgroundColor: composerSurfaceColors(colorScheme()).bg,
            paddingLeft: 12,
            paddingRight: 8,
            paddingTop: 12,
            paddingBottom: 8,
            gap: 0,
          }}
        >
          {() =>
            (value().files ?? []).map((file, index) => (
              <Button
                variant="ghost"
                size="xs"
                disabled={preparing()}
                onPress={() => change({ files: value().files?.filter((f) => f !== file) })}
                testID={"projectless.file." + index}
              >
                {file.name}
                <Icon icon={X} size={12} class={iconClassFor(colorScheme(), "muted")} />
              </Button>
            ))
          }
          <Input
            testID="projectless.composer.input"
            role="textbox"
            accessibilityLabel={tr("New conversation message")}
            multiline
            submitBehavior="submit"
            placeholder={tr("Describe the task, @ to reference files, / for commands")}
            value={text()}
            onCompositionChange={(e) => composing.set(e.composing)}
            onChange={(e) => change({ text: e.value })}
            onSubmit={() => void handleSubmit()}
            style={{
              minHeight: 44,
              paddingTop: 4,
              paddingBottom: 4,
              fontSize: tokens.typography.body,
              color: surfacePalette(colorScheme()).text,
            }}
          />

          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <View style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 4 }}>
              <Button
                variant="ghost"
                size="xs"
                iconOnly
                class={`group w-7 h-7 rounded-(--radius-nav) hover:bg-nav-hover active:bg-nav-selected-hover ${SUBTLE_COLOR_TRANSITION}`}
                testID="projectless.attach"
                accessibilityLabel={tr("Attach files")}
                disabled={preparing() || picking() || props.busy}
                onPress={() => void attach()}
              >
                <Icon icon={Plus} size={15} class="text-muted-foreground group-hover:text-foreground" />
              </Button>
              <DropdownMenu
                placement="top"
                align="start"
                trigger={
                  <Button
                    variant="ghost"
                    size="xs"
                    class={`group h-7 rounded-(--radius-nav) px-2 hover:bg-nav-hover active:bg-nav-selected-hover ${SUBTLE_COLOR_TRANSITION}`}
                    labelClass="text-[12px] text-muted-foreground group-hover:text-foreground"
                    testID="projectless.permission"
                    disabled={preparing()}
                  >
                    <Icon icon={ShieldCheck} size={14} class={value().permission === "ask" ? "text-success" : "text-ring"} />
                    {value().permission === "ask" ? tr("Ask") : tr("Review for me")}
                    <Icon icon={ChevronDown} size={12} class="text-muted-foreground group-hover:text-foreground" />
                  </Button>
                }
              >
                {(["ask", "autoReview"] as const).map((permission) => (
                  <DropdownMenuItem
                    testID={"projectless.permission." + permission}
                    onSelect={() => change({ permission })}
                  >
                    {permission === "ask" ? tr("Ask") : tr("Review for me")}
                  </DropdownMenuItem>
                ))}
              </DropdownMenu>
            </View>

            <View style={{ flexDirection: "row", alignItems: "center", flexShrink: 0, gap: 2 }}>
              {() =>
                models().length ? (
                  <DropdownMenu
                    placement="top"
                    align="end"
                    trigger={
                      <Button
                        variant="ghost"
                        size="xs"
                        class={`group h-7 rounded-(--radius-nav) px-2 hover:bg-nav-hover active:bg-nav-selected-hover ${SUBTLE_COLOR_TRANSITION}`}
                        labelClass="text-[12px] font-medium text-foreground"
                        testID="projectless.modelLabel"
                        disabled={preparing()}
                      >
                        {selected()?.label ?? selection().model?.modelId ?? tr("Select model")}
                        <Icon icon={ChevronDown} size={12} class="text-muted-foreground group-hover:text-foreground" />
                      </Button>
                    }
                  >
                    <DropdownMenuRadioGroup
                      value={selected() ? `${selected()!.providerId}\0${selected()!.modelId}` : ""}
                      onChange={(e) => {
                        const hit = models().find((m) => `${m.providerId}\0${m.modelId}` === e.value);
                        if (!hit) return;
                        const { effort } = resolveDraftModel(loaded(), { model: hit, effort: value().effort });
                        change({ model: { providerId: hit.providerId, modelId: hit.modelId }, effort });
                      }}
                    >
                      {models().map((model) => (
                        <DropdownMenuRadioItem
                          value={`${model.providerId}\0${model.modelId}`}
                          testID={"projectless.model." + model.providerId + "." + model.modelId}
                        >
                          {model.providerName ? `${model.label} · ${model.providerName}` : model.label}
                        </DropdownMenuRadioItem>
                      ))}
                    </DropdownMenuRadioGroup>
                  </DropdownMenu>
                ) : null
              }
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 3,
                  paddingLeft: 6,
                  paddingRight: 6,
                  height: 26,
                }}
              >
                <Text style={{ fontSize: tokens.typography.meta, color: surfacePalette(colorScheme()).muted }}>
                  {effortLabel(value().effort)}
                </Text>
                <Icon icon={ChevronDown} size={12} class={iconClassFor(colorScheme(), "muted")} />
              </View>
              <ContextMeterTrigger
                usage={() => ({ kind: "idle" })}
                open={() => false}
                disabled={() => true}
                onToggle={() => {}}
              />
            </View>

            {() => {
              const scheme = colorScheme();
              const blocked = disabled();
              return (
                <BaseButton
                  testID="projectless.composer.send"
                  accessibilityLabel={tr("Send")}
                  disabled={blocked}
                  onPress={() => void handleSubmit()}
                  class={`w-7 h-7 rounded-full items-center justify-center bg-primary hover:opacity-90 active:opacity-80 disabled:opacity-40 disabled:hover:opacity-40 ${SUBTLE_OPACITY_TRANSITION}`}
                >
                  <Icon icon={ArrowUp} size={16} class={iconClassFor(scheme, "inverted")} />
                </BaseButton>
              );
            }}
          </View>
        </View>
      </View>
    </View>
  );
}
