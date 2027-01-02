import { statusText, tr } from "../../shared/i18n";
import {
  Canvas,
  Overlay,
  Text,
  View,
  cleanup,
  colorScheme,
  computed,
  effect,
  keymap,
  linkedSignal,
  signal,
  type CanvasRenderingContext2D,
  type ViewRef,
} from "nsh";
import { Icon } from "nsh-icon";
import {
  Check,
  ChevronDown,
  ChevronUp,
  CircleOff,
  Lightbulb,
  ListChecks,
  RefreshCw,
  Search,
  Settings,
  Shield,
  ShieldCheck,
  ShieldAlert,
  History,
  Plus,
  Paperclip,
  FolderOpen,
  MessageSquare,
  Users,
  Sparkles,
  Target,
  TriangleAlert,
  X,
  Zap,
} from "nsh-icon-lucide";
import {
  Alert,
  AlertAction,
  AlertDescription,
  AlertTitle,
  Button,
  Card,
  CardContent,
  Input,
  ScrollArea,
  Separator,
  Spinner,
  Tooltip,
} from "nsh-longbridge";
import {
  SUBTLE_COLOR_TRANSITION,
  SUBTLE_POPOVER_TRANSITION,
  calmNoticeColors,
  iconClassFor,
  navSelectedFill,
} from "../../ui-kit/design";
import { floatingMaterialStyle } from "../../ui-kit/material";
import {
  focusIfWindowActive,
  usePopoverOptionList,
  type PopoverOptionItem,
} from "../../ui-kit/popoverOptionList";
import { surfacePalette, tokens } from "../../ui-kit/desktopTokens";
import type { Model, Permission } from "./types";
import {
  modelAvailable,
  modelGroups,
  type Candidate,
  type Catalog,
  type Effort,
  type ModelOption,
  type PermissionDisplay,
  type permissionMenu,
  type projectUsage,
} from "./composer/catalog";
import {
  contextPartLabel,
  contextUnavailableText,
  effortDescriptionText,
  effortLabel,
  formatTokenCount,
  modelUnavailableLabel,
  permissionDescriptionText,
  permissionLabelText,
  providerDisplayName,
  type ModeRestrictions,
} from "./composer/uiHelpers";

export type CatalogLoadState =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "ready"; catalog: Catalog }
  | { kind: "error"; message: string };

export type UsageViewState =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "ready"; value: ReturnType<typeof projectUsage> }
  | { kind: "error"; error: unknown };

function findActiveModelOption(
  catalog: Catalog | null,
  selected: Model | undefined,
): ModelOption | undefined {
  if (!catalog || !selected) return undefined;
  return modelGroups(catalog)
    .get(selected.providerId)
    ?.find((entry) => entry.modelId === selected.modelId);
}

/**
 * 生产模型触发器与紧凑锚定弹层：
 * - 按 Provider 分组、实时搜索过滤、`available=false` 明确展示不可用原因；
 * - 无可用模型时提供一键跳转 Models 设置页；
 * - 弹层通过原生 `<Overlay>` 锚定在输入卡上方，绝不挤压上方对话流。
 */
export function ComposerModelTrigger(props: {
  catalog: () => Catalog | null;
  selectedModel: () => Model | undefined;
  open: () => boolean;
  disabled?: () => boolean;
  pending?: () => boolean;
  anchorRef?: (node: ViewRef | undefined) => void;
  onToggle: () => void;
}) {
  return (
    <View
      ref={(node) => {
        props.anchorRef?.(node);
      }}
    >
      {() => {
        const model = props.selectedModel();
        const opt = findActiveModelOption(props.catalog(), model);
        const isPending = Boolean(props.pending?.());
        const isDisabled = Boolean(props.disabled?.());
        const label = isPending
          ? tr("Updating…")
          : opt?.label ?? model?.modelId ?? tr("Select model");
        return (
          <Button
            variant="ghost"
            size="xs"
            expanded={props.open()}
            hasPopup
            class={`group h-7 rounded-(--radius-nav) px-2 hover:bg-nav-hover active:bg-nav-selected-hover ${SUBTLE_COLOR_TRANSITION}`}
            labelClass="text-[12px] text-foreground"
            testID="composer.modelMenu"
            disabled={isDisabled || isPending}
            accessibilityLabel={tr("Model · {0}", label)}
            onPress={props.onToggle}
          >
            {label}
            <Icon
              icon={props.open() ? ChevronUp : ChevronDown}
              size={13}
              class={props.open() ? "text-foreground" : "text-muted-foreground group-hover:text-foreground"}
            />
          </Button>
        );
      }}
    </View>
  );
}

/** 独立推理强度触发器（位于模型按钮右侧，严格服从当前模型 `efforts` 能力位）。 */
export function ComposerEffortTrigger(props: {
  running?: () => boolean;
  cold?: () => boolean;
  catalog: () => Catalog | null;
  selectedModel: () => Model | undefined;
  selectedEffort: () => Effort | "default" | undefined;
  selectedTier: () => "default" | "fast" | undefined;
  open: () => boolean;
  disabled?: () => boolean;
  pending?: () => boolean;
  anchorRef?: (node: ViewRef | undefined) => void;
  onToggle: () => void;
}) {
  return (
    <View
      ref={(node) => {
        props.anchorRef?.(node);
      }}
    >
      {() => {
        const opt = findActiveModelOption(props.catalog(), props.selectedModel());
        const effort = props.selectedEffort() ?? "default";
        const hasEfforts = Boolean(opt?.available && (opt.efforts.length > 0 || opt.fast));
        const isPending = Boolean(props.pending?.());
        const isDisabled = props.running?.() || Boolean(props.disabled?.()) || (!hasEfforts && !props.cold?.());
        const fast = props.selectedTier() === "fast" && opt?.available && opt.fast;
        const label = fast ? `Fast · ${effortLabel(effort)}` : effortLabel(effort);
        return (
          <Button
            variant="ghost"
            size="xs"
            expanded={props.open()}
            hasPopup
            class={`group h-7 rounded-(--radius-nav) px-2 hover:bg-nav-hover active:bg-nav-selected-hover ${SUBTLE_COLOR_TRANSITION}`}
            labelClass={
              props.open()
                ? "text-[12px] font-normal text-foreground"
                : "text-[12px] font-normal text-muted-foreground group-hover:text-foreground"
            }
            testID="composer.effortMenu"
            tooltip={props.running?.() ? <Tooltip>{tr("Wait for the turn to finish before changing reasoning effort.")}</Tooltip> : undefined}
            disabled={isDisabled || isPending}
            accessibilityLabel={tr("Reasoning effort · {0}", label)}
            onPress={props.onToggle}
          >
            {fast ? (
              <Icon icon={Zap} size={13} class="text-ring" />
            ) : (
              <Icon
                icon={Lightbulb}
                size={13}
                class={props.open() ? "text-foreground" : "text-muted-foreground group-hover:text-foreground"}
              />
            )}
            {label}
          </Button>
        );
      }}
    </View>
  );
}

const fallbackEfforts: Effort[] = ["low", "medium", "high"];
export function ComposerEffortPopoverPanel(props: {
  onColdEffort?: () => ((effort: Effort | "default") => void) | undefined;
  open: () => boolean;
  catalog: () => Catalog | null;
  selection: () => ComposerModelPopoverSelection;
  anchor?: () => ViewRef | undefined;
  onSelect: (row: ModelOption, effort: Effort | "default", tier?: "default" | "fast") => void;
  onClose: () => void;
}) {
  effect(() => {
    if (!props.open()) return;
    const row = findActiveModelOption(props.catalog(), props.selection().model);
    if (!row?.available && !props.onColdEffort?.()) props.onClose();
  });
  const chooseEffort = (value: Effort | "default") => {
    const sel = props.selection();
    if (sel.pending) return;
    const edit = props.onColdEffort?.();
    const activeOption = findActiveModelOption(props.catalog(), sel.model);
    const fast = (sel.tier ?? "default") === "fast" && activeOption?.fast;
    if (edit) edit(value);
    else if (activeOption) props.onSelect(activeOption, value, fast ? "fast" : undefined);
    props.onClose();
  };
  const nav = usePopoverOptionList({
    open: props.open,
    selectedId: () => props.selection().effort ?? "default",
    items: () => {
      const sel = props.selection();
      const activeOption = findActiveModelOption(props.catalog(), sel.model);
      const isPending = Boolean(sel.pending);
      const efforts = activeOption?.efforts ?? fallbackEfforts;
      const rows: PopoverOptionItem[] = [
        ...efforts.map((value) => ({
          id: value,
          disabled: isPending,
          onSelect: () => chooseEffort(value),
        })),
        {
          id: "default",
          disabled: isPending,
          onSelect: () => chooseEffort("default"),
        },
      ];
      return rows;
    },
  });
  return (
    <View style={props.anchor ? { position: "absolute" } : {}}>
      {() => {
        if (!props.open()) return null;
        const sel = props.selection();
        const activeOption = findActiveModelOption(props.catalog(), sel.model);
        const edit = props.onColdEffort?.();
        if (!activeOption?.available && !edit) return null;
        const scheme = colorScheme();
        const currentEffort = sel.effort ?? "default";
        const currentTier = sel.tier ?? "default";
        const isPending = Boolean(sel.pending);
        const efforts = activeOption?.efforts ?? fallbackEfforts;
        const fast = currentTier === "fast" && activeOption?.fast;
        const fastAction = fast
          ? tr("Disable Fast. Use standard quota and pricing")
          : tr("Enable Fast. May use more quota or cost more");
        const identity = activeOption
          ? `${activeOption.label} · ${providerDisplayName(activeOption.providerId, [activeOption])}`
          : sel.model?.modelId;

        const renderOption = (
          value: Effort | "default",
          title: string,
          desc: string,
          isSelected: boolean,
        ) => {
          const highlighted = () => nav.isHighlighted(value);
          return (
            <Button
              ref={(node) => nav.registerItemRef(value, node)}
              variant="ghost"
              size="sm"
              testID={`composer.effortOption.${value}`}
              accessibilityLabel={title}
              accessibilityState={{ selected: isSelected }}
              disabled={isPending}
              onMouseEnter={() => nav.onHover(value)}
              onMouseLeave={() => nav.onLeave(value)}
              onPress={() => chooseEffort(value)}
              class={`group w-full h-auto justify-start rounded-(--radius-nav) px-2 py-1.5 active:bg-nav-selected-hover ${SUBTLE_COLOR_TRANSITION}`}
              classList={{ "bg-nav-selected": highlighted() }}
            >
              <View class="flex-1 min-w-0 flex-row items-start gap-2">
                <View
                  class={
                    isSelected
                      ? "w-4 h-4 mt-0.5 rounded-[4px] border border-primary bg-primary items-center justify-center"
                      : "w-4 h-4 mt-0.5 rounded-[4px] border border-input items-center justify-center"
                  }
                >
                  {isSelected ? <Icon icon={Check} size={11} class="text-primary-foreground" /> : null}
                </View>
                <View class="flex-1 min-w-0 gap-0.5">
                  <View class="flex-row items-center gap-1.5">
                    <Icon
                      icon={value === "none" ? CircleOff : Lightbulb}
                      size={13}
                      class={isSelected || highlighted() ? "text-foreground" : "text-muted-foreground"}
                    />
                    <Text class={isSelected ? "text-[12.5px] font-semibold text-foreground" : "text-[12.5px] font-medium text-foreground"}>
                      {title}
                    </Text>
                  </View>
                  <Text class="text-[11px] text-muted-foreground">
                    {desc}
                  </Text>
                </View>
              </View>
            </Button>
          );
        };

        const panel = (
          <View
            testID="composer.effortPopover"
            role="group"
            accessibilityLabel={tr("Reasoning effort")}
            onMouseLeave={() => nav.onLeave()}
            onKeyDown={(e) => { nav.handleKeyDown(e); }}
            style={{
              width: 252,
              ...floatingMaterialStyle(scheme),
              borderRadius: tokens.radius.md,
              padding: 6,
              gap: 4,
            }}
          >
            <View class="px-2 pt-1 pb-1 gap-0.5">
              <Text class="text-[13px] font-semibold text-foreground">
                {tr("Reasoning")}
              </Text>
              <Text class="text-[11.5px] text-muted-foreground truncate">
                {identity ?? tr("Adjust reasoning effort for supported models")}
              </Text>
            </View>
            <Separator />
            <View testID="composer.effortGroup" class="gap-0.5">
              {efforts.map((value) =>
                renderOption(
                  value,
                  effortLabel(value),
                  effortDescriptionText(value),
                  currentEffort === value,
                ),
              )}
              {renderOption(
                "default",
                tr("Service default"),
                effortDescriptionText("default"),
                currentEffort === "default",
              )}
            </View>
            {activeOption?.fast && !edit ? (
              <View class="gap-1 pt-0.5">
                <Separator />
                <Button
                  testID="composer.fastSwitch"
                  variant="ghost"
                  size="sm"
                  class={`group w-full h-auto justify-start rounded-(--radius-nav) px-2 py-1.5 hover:bg-nav-hover active:bg-nav-selected-hover ${SUBTLE_COLOR_TRANSITION}`}
                  accessibilityLabel={fastAction}
                  accessibilityState={{ selected: Boolean(fast) }}
                  tooltip={<Tooltip>{fastAction}</Tooltip>}
                  disabled={isPending}
                  onPress={() => props.onSelect(activeOption, currentEffort, fast ? "default" : "fast")}
                >
                  <View class="flex-1 min-w-0 flex-row items-center justify-between gap-2">
                    <View class="flex-1 min-w-0 gap-0.5">
                      <View class="flex-row items-center gap-1.5">
                        <Icon
                          icon={Zap}
                          size={13}
                          class={fast ? "text-ring" : "text-muted-foreground group-hover:text-foreground"}
                        />
                        <Text class="text-[12.5px] font-medium text-foreground">
                          {tr("Fast")}
                        </Text>
                      </View>
                      <Text class="text-[11px] text-muted-foreground truncate">
                        {tr("Faster, uses more quota")}
                      </Text>
                    </View>
                    <View
                      class={
                        fast
                          ? "shrink-0 w-7 h-4 rounded-full p-0.5 flex-row items-center justify-end bg-ring"
                          : "shrink-0 w-7 h-4 rounded-full p-0.5 flex-row items-center justify-start bg-input"
                      }
                    >
                      <View class={scheme === "dark" ? "w-3 h-3 rounded-full bg-foreground" : "w-3 h-3 rounded-full bg-background"} />
                    </View>
                  </View>
                </Button>
              </View>
            ) : null}
          </View>
        );

        const anchorNode = props.anchor?.();
        if (!anchorNode) return props.anchor ? null : panel;
        return (
          <Overlay
            anchor={anchorNode}
            placement="top"
            align="end"
            offset={6}
            margin={12}
            class={SUBTLE_POPOVER_TRANSITION}
            onPressOutside={props.onClose}
            onCancel={props.onClose}
          >
            {panel}
          </Overlay>
        );
      }}
    </View>
  );
}

export type ComposerModelPopoverSelection = {
  model: Model | undefined;
  effort: Effort | "default";
  tier: "default" | "fast";
  pending?: boolean;
};

export function ComposerModelPopoverPanel(props: {
  cold?: () => boolean;
  open: () => boolean;
  catalogState: () => CatalogLoadState;
  selection: () => ComposerModelPopoverSelection;
  anchor?: () => ViewRef | undefined;
  onRetry: () => void;
  onSelect: (row: ModelOption, effort?: Effort | "default", tier?: "default" | "fast") => void;
  onOpenModelsSettings?: () => void;
  onClose: () => void;
}) {
  const query = linkedSignal<string>(() => {
    props.open();
    return "";
  });
  const composing = linkedSignal<boolean>(() => {
    props.open();
    return false;
  });
  let searchInputRef: Pick<ViewRef, "focus"> | undefined;

  const modelOptionId = (providerId: string, modelId: string) => `${providerId}:${modelId}`;
  const selectModel = (opt: ModelOption) => {
    const sel = props.selection();
    if (!opt.available || sel.pending) return;
    const currentEffort = sel.effort ?? "default";
    const currentTier = sel.tier ?? "default";
    const nextEffort =
      currentEffort !== "default" && opt.efforts.includes(currentEffort as Effort)
        ? currentEffort
        : undefined;
    const nextTier = currentTier === "fast" && opt.fast ? "fast" : undefined;
    if (props.cold?.()) props.onSelect(opt);
    else props.onSelect(opt, nextEffort, nextTier);
  };

  const nav = usePopoverOptionList({
    open: props.open,
    isComposing: () => composing(),
    fallbackFirstOnEnter: () => query().trim().length > 0,
    selectedId: () => {
      const m = props.selection().model;
      return m ? modelOptionId(m.providerId, m.modelId) : null;
    },
    items: () => {
      const state = props.catalogState();
      if (state.kind !== "ready") return [];
      const isPending = Boolean(props.selection().pending);
      const groups = modelGroups(state.catalog, query());
      const list: PopoverOptionItem[] = [];
      for (const [, options] of groups.entries()) {
        for (const opt of options) {
          list.push({
            id: modelOptionId(opt.providerId, opt.modelId),
            disabled: !opt.available || isPending,
            onSelect: () => selectModel(opt),
          });
        }
      }
      return list;
    },
  });

  effect(() => {
    if (!props.open()) return;
    const sel = props.selection().model;
    const state = props.catalogState();
    const selectedKey = sel ? modelOptionId(sel.providerId, sel.modelId) : null;
    queueMicrotask(() => {
      if (!props.open()) return;
      focusIfWindowActive(searchInputRef);
      if (state.kind === "ready" && selectedKey) {
        nav.revealItem(selectedKey);
      }
    });
  });

  return (
    <View style={props.anchor ? { position: "absolute" } : {}}>
      {() => {
        if (!props.open()) return null;
        const scheme = colorScheme();
        const palette = surfacePalette(scheme);
        const state = props.catalogState();
        const catalog = state.kind === "ready" ? state.catalog : null;
        const sel = props.selection();
        const selected = sel.model;
        const isPending = Boolean(sel.pending);
        const groups = catalog ? modelGroups(catalog, query()) : new Map<string, ModelOption[]>();
        const groupEntries = Array.from(groups.entries());
        const providerWidth = 104;
        const columnGap = tokens.spacing.sm;
        const totalCatalogModels = catalog?.models.length ?? 0;

        const panel = (
          <View
            testID="composer.modelPopover"
            role="group"
            accessibilityLabel={tr("Select model")}
            onMouseLeave={() => nav.onLeave()}
            onKeyDown={(e) => { nav.handleKeyDown(e); }}
            style={{
              width: 352,
              ...floatingMaterialStyle(scheme),
              borderRadius: tokens.radius.md,
            }}
          >
            <View class="p-1.5 gap-1">
              {groupEntries.length > 1 || query().trim().length > 0 ? (
                <View class="gap-1">
                  <View class="flex-row items-center gap-1.5 h-7 px-2">
                    <Icon icon={Search} size={13} class="text-muted-foreground" />
                    <Input
                      ref={(node) => {
                        searchInputRef = node;
                        if (node && props.open()) {
                          queueMicrotask(() => {
                            if (props.open()) focusIfWindowActive(node);
                          });
                        }
                      }}
                      testID="composer.modelSearch"
                      variant="unstyled"
                      size="sm"
                      class="flex-1"
                      inputClass="text-[12px] text-foreground"
                      inputStyle={{ placeholderColor: palette.muted }}
                      role="search"
                      accessibilityLabel={tr("Filter models or providers…")}
                      placeholder={tr("Search models…")}
                      value={query()}
                      onCompositionChange={(event) => composing.set(event.composing)}
                      onChange={(e) => query.set(e.value)}
                      onSubmit={() => {
                        if (!composing()) nav.selectActive();
                      }}
                    />
                  </View>
                  <Separator />
                </View>
              ) : null}
              {/* 目录状态 */}
              {state.kind === "loading" ? (
                <View
                  testID="composer.modelCatalog.loading"
                  class="flex-row items-center gap-1 p-2"
                >
                  <Spinner size="sm" />
                  <Text class="text-[12px] text-muted-foreground">
                    {tr("Loading available models…")}
                  </Text>
                </View>
              ) : null}

              {state.kind === "error" ? (
                <Alert variant="destructive" testID="composer.modelCatalog.error">
                  <AlertTitle>{tr("Could not load model catalog")}</AlertTitle>
                  <AlertDescription>{statusText(state.message)}</AlertDescription>
                  <AlertAction>
                    <Button variant="outline" size="xs" testID="composer.retryCatalog" onPress={props.onRetry}>
                      {tr("Retry")}
                    </Button>
                  </AlertAction>
                </Alert>
              ) : null}

              {catalog && !totalCatalogModels && !props.onOpenModelsSettings ? (
                <Button variant="outline" size="xs" testID="composer.retryCatalog" onPress={props.onRetry}>
                  {tr("Retry")}
                </Button>
              ) : null}
              {state.kind === "ready" && totalCatalogModels === 0 ? (
                <View
                  testID="composer.modelCatalog.empty"
                  class="p-2 gap-1"
                >
                  <Text class="text-[12px] text-muted-foreground">
                    {tr("No models available.")}
                  </Text>
                  {props.onOpenModelsSettings ? (
                    <View class="flex-row">
                      <Button
                        variant="outline"
                        size="xs"
                        testID="composer.openModelsSettings"
                        onPress={() => {
                          props.onClose();
                          props.onOpenModelsSettings?.();
                        }}
                      >
                        <Icon icon={Settings} size={12} class={iconClassFor(scheme, "default")} />
                        {tr("Open Models settings")}
                      </Button>
                      <Button variant="ghost" size="xs" testID="composer.retryCatalog" onPress={props.onRetry}>{tr("Retry")}</Button>
                    </View>
                  ) : null}
                </View>
              ) : null}

              {state.kind === "ready" && totalCatalogModels > 0 ? (
                <ScrollArea style={{ maxHeight: 320 }}>
                  <View class="gap-2">
                    {groupEntries.length > 0 ? (
                      <View
                        testID="composer.modelColumnDivider"
                        style={{
                          position: "absolute", top: 0, bottom: 0, left: providerWidth + columnGap,
                          width: tokens.border.hairline, backgroundColor: palette.borderStrong,
                          pointerEvents: "none",
                        }}
                      />
                    ) : null}
                    {groupEntries.length === 0 ? (
                      <Text class="text-[12px] text-muted-foreground p-1">
                        {query().trim() ? tr("No models match “{0}”.", query()) : tr("No models available.")}
                      </Text>
                    ) : (
                      groupEntries.map(([providerId, options]) => (
                        <View
                          testID={`composer.modelGroup.${providerId}`}
                          class="flex-row items-start gap-4"
                        >
                          <View testID={`composer.provider.${providerId}`} accessibilityState={{ selected: selected?.providerId === providerId }}
                            style={{ width: providerWidth, minHeight: 32, justifyContent: "center", paddingLeft: 10,
                              borderRadius: tokens.radius.sm, backgroundColor: selected?.providerId === providerId ? navSelectedFill(scheme) : "transparent" }}>
                            <Text style={{ fontSize: 13, fontWeight: selected?.providerId === providerId ? "600" : "400", numberOfLines: 1, textOverflow: "ellipsis",
                              color: selected?.providerId === providerId ? palette.text : palette.muted }}>
                              {providerDisplayName(providerId, options)}
                            </Text>
                          </View>
                          <View class="flex-1 min-w-0">
                            {options.map((opt) => {
                              const optKey = modelOptionId(opt.providerId, opt.modelId);
                              const isSelected =
                                selected?.providerId === opt.providerId &&
                                selected?.modelId === opt.modelId;
                              const highlighted = () => nav.isHighlighted(optKey);
                              return (
                                <Button
                                  ref={(node) => {
                                    nav.registerItemRef(optKey, node);
                                    if (node && isSelected && props.open()) {
                                      queueMicrotask(() => {
                                        if (props.open()) nav.revealItem(optKey);
                                      });
                                    }
                                  }}
                                  variant="ghost"
                                  accessibilityState={{ selected: isSelected }}
                                  size="sm"
                                  testID={`composer.modelOption.${opt.providerId}.${opt.modelId}`}
                                  disabled={!opt.available || isPending}
                                  onMouseEnter={() => {
                                    if (opt.available && !isPending) nav.onHover(optKey);
                                  }}
                                  onMouseLeave={() => nav.onLeave(optKey)}
                                  onPress={() => selectModel(opt)}
                                  class={`w-full justify-between rounded-(--radius-nav) px-2 active:bg-nav-selected-hover ${SUBTLE_COLOR_TRANSITION}`}
                                  classList={{
                                    "h-7": opt.available,
                                    "h-[42px]": !opt.available,
                                    "bg-nav-selected": highlighted(),
                                  }}
                                >
                                  <View class="flex-1 min-w-0 gap-0.5">
                                    <Text
                                      style={{
                                        fontSize: tokens.typography.meta,
                                        fontWeight: isSelected ? "600" : "400",
                                        color: palette.text,
                                        numberOfLines: 1,
                                        textOverflow: "ellipsis",
                                      }}
                                    >
                                      {opt.label}
                                    </Text>
                                    {!opt.available ? (
                                      <Text
                                        testID={`composer.modelUnavailable.${opt.providerId}.${opt.modelId}`}
                                        class="text-[11px] text-muted-foreground line-clamp-1 text-ellipsis"
                                      >
                                        {modelUnavailableLabel(opt.reason)}
                                      </Text>
                                    ) : null}
                                  </View>
                                  {isSelected ? (
                                    <View testID={`composer.modelSelected.${opt.providerId}.${opt.modelId}`}>
                                      <Icon
                                        icon={Check}
                                        size={14}
                                        class={iconClassFor(scheme, "default")}
                                      />
                                    </View>
                                  ) : null}
                                </Button>
                              );
                            })}
                          </View>
                        </View>
                      ))
                    )}
                  </View>
                </ScrollArea>
              ) : null}

              {catalog && totalCatalogModels > 0 && !catalog.models.some(modelAvailable) ? (
              <View class="flex-row items-center justify-between">
                {props.onOpenModelsSettings ? (
                  <Button
                    variant="ghost"
                    size="xs"
                    testID="composer.openModelsSettings"
                    onPress={() => {
                      props.onClose();
                      props.onOpenModelsSettings?.();
                    }}
                  >
                    <Icon icon={Settings} size={12} class={iconClassFor(scheme, "muted")} />
                    {tr("Open Models settings")}
                  </Button>
                ) : <View />}
                <Button
                  variant="ghost"
                  size="xs"
                  testID="composer.retryCatalog"
                  onPress={props.onRetry}
                >
                  {tr("Retry")}
                </Button>
              </View>
              ) : null}
            </View>
          </View>
        );

        const anchorNode = props.anchor?.();
        if (!anchorNode) return props.anchor ? null : panel;
        return (
          <Overlay
            anchor={anchorNode}
            placement="top"
            align="end"
            offset={8}
            margin={12}
            class={SUBTLE_POPOVER_TRANSITION}
            onPressOutside={props.onClose}
            onCancel={props.onClose}
          >
            {panel}
          </Overlay>
        );
      }}
    </View>
  );
}

function permissionIcon(preset?: PermissionDisplay) {
  return preset === "ask"
    ? ShieldCheck
    : preset === "autoReview"
      ? Shield
      : preset === "fullAccess"
        ? ShieldAlert
        : Shield;
}

function permissionIconClass(preset: PermissionDisplay | undefined, open: boolean): string {
  if (preset === "ask") return "text-success";
  if (preset === "autoReview") return "text-ring";
  if (preset === "fullAccess") return "text-warning";
  return open ? "text-foreground" : "text-muted-foreground group-hover:text-foreground";
}

/**
 * 独立权限触发器与单行紧凑菜单：
 * 严格接入 Stage A `permissionMenu(catalog.features, config, lockedReadOnly)`，展示三项预设与能力降级原因。
 */
export function ComposerPermissionTrigger(props: {
  value: () => PermissionDisplay | undefined;
  menu: () => ReturnType<typeof permissionMenu>;
  open: () => boolean;
  disabled?: () => boolean;
  pending?: () => boolean;
  anchorRef?: (node: ViewRef | undefined) => void;
  onToggle: () => void;
}) {
  return (
    <View
      ref={(node) => {
        props.anchorRef?.(node);
      }}
    >
      {() => {
        const preset = props.value();
        const m = props.menu();
        const choice = m.choices.find((c) => c.id === preset);
        const label = choice ? permissionLabelText(choice.labelId, choice.id)
          : preset === "plan" ? tr("Plan")
          : preset === "readOnly" ? tr("Read-only")
          : preset === "restricted" ? tr("Permissions restricted")
          : preset === "unsupported" ? tr("Permission mode unsupported")
          : preset === "custom" ? tr("Custom permissions")
          : tr("Permissions");
        const isDisabled = Boolean(props.disabled?.());
        const isPending = Boolean(props.pending?.());
        const showStatusText = m.lockedReadOnly || preset === "unsupported";
        return (
          <Button
            variant="ghost"
            size="xs"
            iconOnly={!showStatusText}
            expanded={props.open()}
            hasPopup
            class={
              showStatusText
                ? `group h-7 rounded-(--radius-nav) px-2 hover:bg-nav-hover active:bg-nav-selected-hover ${SUBTLE_COLOR_TRANSITION}`
                : `group w-7 h-7 rounded-(--radius-nav) hover:bg-nav-hover active:bg-nav-selected-hover ${SUBTLE_COLOR_TRANSITION}`
            }
            labelClass={showStatusText ? "text-[12px] text-muted-foreground group-hover:text-foreground" : undefined}
            testID="composer.permissionMenu"
            disabled={isDisabled || isPending}
            accessibilityLabel={tr("Permissions · {0}", label)}
            tooltip={<Tooltip>{tr("{0} · Click to switch", label)}</Tooltip>}
            onPress={props.onToggle}
          >
            <Icon icon={permissionIcon(preset)} size={15} class={permissionIconClass(preset, props.open())} />
            {showStatusText
              ? (m.lockedReadOnly ? tr("Read-only") : tr("Unsupported"))
              : null}
          </Button>
        );
      }}
    </View>
  );
}

export function ComposerPermissionPanel(props: {
  open: () => boolean;
  value: () => PermissionDisplay | undefined;
  menu: () => ReturnType<typeof permissionMenu>;
  capabilitiesPending?: () => boolean;
  pending?: () => boolean;
  anchor?: () => ViewRef | undefined;
  offset?: number;
  onSelect: (preset: Permission) => void;
  onClose: () => void;
}) {
  const nav = usePopoverOptionList({
    open: props.open,
    selectedId: () => props.value() ?? null,
    items: () => {
      const m = props.menu();
      const capPending = Boolean(props.capabilitiesPending?.());
      const isPending = Boolean(props.pending?.());
      return m.choices.map((choice) => ({
        id: choice.id,
        disabled: choice.disabled || isPending || (capPending && choice.id === "fullAccess"),
        onSelect: () => props.onSelect(choice.id),
      }));
    },
  });
  return (
    <View style={props.anchor ? { position: "absolute" } : {}}>
      {() => {
        if (!props.open()) return null;
        const scheme = colorScheme();
        const m = props.menu();
        const current = props.value();
        const capPending = Boolean(props.capabilitiesPending?.());
        const isPending = Boolean(props.pending?.());

        const footerNotice = m.lockedReadOnly
          ? tr("Permissions are locked because this session is read-only.")
          : capPending
            ? tr("Waiting for runtime capabilities before changing high-risk permissions.")
            : !m.permissionsSupported
              ? tr("Permission presets are not supported by this project runtime.")
              : !m.fullAccessAvailable
                ? tr("Full access is disabled by project runtime policy.")
                : "";

        const panel = (
          <View
            testID="composer.permissionPopover"
            role="group"
            accessibilityLabel={tr("Permissions")}
            onMouseLeave={() => nav.onLeave()}
            onKeyDown={(e) => { nav.handleKeyDown(e); }}
            style={{
              width: 256,
              ...floatingMaterialStyle(scheme),
              borderRadius: tokens.radius.md,
              padding: 6,
              gap: 2,
            }}
          >
            <Text class="px-2 pt-1 pb-1.5 text-[11.5px] text-muted-foreground">
              {tr("Permission mode")}
            </Text>
            <View class="gap-0.5">
              {m.choices.map((choice) => {
                const selected = current === choice.id;
                const disabled =
                  choice.disabled ||
                  isPending ||
                  (capPending && choice.id === "fullAccess");
                const highlighted = () => nav.isHighlighted(choice.id);
                const title = permissionLabelText(choice.labelId, choice.id);
                const desc = permissionDescriptionText(choice.descriptionId, {
                  preset: choice.id,
                  permissionsSupported: m.permissionsSupported,
                  fullAccessAvailable: m.fullAccessAvailable,
                });
                return (
                  <Button
                    ref={(node) => nav.registerItemRef(choice.id, node)}
                    variant="ghost"
                    accessibilityState={{ selected }}
                    size="sm"
                    testID={`composer.permission.${choice.id}`}
                    disabled={disabled}
                    onMouseEnter={() => {
                      if (!disabled) nav.onHover(choice.id);
                    }}
                    onMouseLeave={() => nav.onLeave(choice.id)}
                    onPress={() => props.onSelect(choice.id)}
                    class={`group w-full h-auto min-h-[42px] justify-start rounded-(--radius-nav) px-2 py-1.5 active:bg-nav-selected-hover ${SUBTLE_COLOR_TRANSITION}`}
                    classList={{ "bg-nav-selected": highlighted() }}
                  >
                    <View class="flex-1 min-w-0 flex-row items-center gap-2.5">
                      <Icon
                        icon={permissionIcon(choice.id)}
                        size={15}
                        class={disabled ? "text-muted-foreground" : permissionIconClass(choice.id, false)}
                      />
                      <View class="flex-1 min-w-0 gap-0.5">
                        <Text
                          class={
                            disabled
                              ? "text-[13px] font-medium text-muted-foreground"
                              : selected
                                ? "text-[13px] font-semibold text-foreground"
                                : "text-[13px] font-medium text-foreground"
                          }
                        >
                          {title}
                        </Text>
                        <Text class="text-[11.5px] text-muted-foreground">
                          {desc}
                        </Text>
                      </View>
                      <View class="w-4 items-end">
                        {selected ? <Icon icon={Check} size={13} class="text-foreground" /> : null}
                      </View>
                    </View>
                  </Button>
                );
              })}
            </View>

            {footerNotice ? (
              <View class="gap-1 pt-1">
                <Separator />
                <Text
                  testID="composer.permissionNotice"
                  class="px-2 py-1 text-[11.5px] text-muted-foreground"
                >
                  {footerNotice}
                </Text>
              </View>
            ) : null}
          </View>
        );

        const anchorNode = props.anchor?.();
        if (!anchorNode) return props.anchor ? null : panel;
        return (
          <Overlay
            anchor={anchorNode}
            placement="top"
            align="start"
            offset={props.offset ?? 6}
            margin={12}
            class={SUBTLE_POPOVER_TRANSITION}
            onPressOutside={props.onClose}
            onCancel={props.onClose}
          >
            {panel}
          </Overlay>
        );
      }}
    </View>
  );
}

/**
 * 仅在模式激活时于输入底栏展示退出胶囊；
 * 未激活的 Plan / Goal 入口统一收纳于 `ComposerModeMenuTrigger` + `ComposerModeMenuPanel`，保证默认空闲态极简（对齐 ANCHORS.md）。
 */
export function ComposerModeChips(props: {
  planActive: () => boolean;
  goalActive: () => boolean;
  restrictions?: () => ModeRestrictions;
  pending?: () => boolean;
  onTogglePlan: (next: boolean) => void;
  onToggleGoal: (next: boolean) => void;
}) {
  return (
    <View class="flex-row items-center gap-1">
      {() => {
        const planOn = props.planActive();
        const goalOn = props.goalActive();
        if (!planOn && !goalOn) return null;
        const scheme = colorScheme();
        const isPending = Boolean(props.pending?.());

        return (
          <View class="flex-row items-center gap-1">
            {planOn ? (
              <Button
                variant="secondary"
                size="xs"
                testID="composer.mode.planExit"
                disabled={isPending}
                tooltip={<Tooltip>{tr("Exit Plan mode")}</Tooltip>}
                onPress={() => props.onTogglePlan(false)}
                style={{ backgroundColor: navSelectedFill(scheme) }}
              >
                <Icon icon={ListChecks} size={12} class={iconClassFor(scheme, "default")} />
                {tr("Plan")}<Icon icon={X} size={11} class={iconClassFor(scheme, "muted")} />
              </Button>
            ) : null}

            {goalOn ? (
              <Button
                variant="secondary"
                size="xs"
                testID="composer.mode.goalExit"
                disabled={isPending}
                tooltip={<Tooltip>{tr("Exit Goal mode")}</Tooltip>}
                onPress={() => props.onToggleGoal(false)}
                style={{ backgroundColor: navSelectedFill(scheme) }}
              >
                <Icon icon={Target} size={12} class={iconClassFor(scheme, "default")} />
                {tr("Goal")}<Icon icon={X} size={11} class={iconClassFor(scheme, "muted")} />
              </Button>
            ) : null}
          </View>
        );
      }}
    </View>
  );
}

/** 紧凑模式菜单触发器（收纳未激活的 Plan / Goal 入口，保持空闲底栏干净）。 */
export function ComposerModeMenuTrigger(props: {
  open: () => boolean;
  planActive: () => boolean;
  goalActive: () => boolean;
  disabled?: () => boolean;
  anchorRef?: (node: ViewRef | undefined) => void;
  onToggle: () => void;
}) {
  return (
    <View
      ref={(node) => {
        props.anchorRef?.(node);
      }}
    >
      {() => {
        const active = props.planActive() || props.goalActive();
        return (
          <Button
            variant="ghost"
            size="sm"
            iconOnly
            expanded={props.open()}
            hasPopup
            class={`group w-7 h-7 rounded-(--radius-nav) hover:bg-nav-hover active:bg-nav-selected-hover ${SUBTLE_COLOR_TRANSITION}`}
            testID="composer.modeMenu"
            accessibilityLabel={tr("Add features and Skills")}
            tooltip={<Tooltip>{tr("Add features and Skills")}</Tooltip>}
            disabled={Boolean(props.disabled?.())}
            onPress={props.onToggle}
          >
            <Icon
              icon={Plus}
              size={16}
              class={active || props.open() ? "text-foreground" : "text-muted-foreground group-hover:text-foreground"}
            />
          </Button>
        );
      }}
    </View>
  );
}

/** 锚定浮层模式菜单（Plan / Goal 切换与禁用原因说明，支持 Esc 与外点关闭）。 */
export function ComposerModeMenuPanel(props: {
  width?: () => number;
  entries?: () => Candidate[];
  choose?: (item: Candidate) => void;
  draft?: boolean;
  open: () => boolean;
  planActive: () => boolean;
  goalActive: () => boolean;
  restrictions: () => ModeRestrictions;
  pending?: () => boolean;
  anchor?: () => ViewRef | undefined;
  onTogglePlan: (next: boolean) => void;
  onToggleGoal: (next: boolean) => void;
  onClose: () => void;
}) {
  const query = linkedSignal<string>(() => {
    props.open();
    return "";
  });
  const composing = linkedSignal<boolean>(() => {
    props.open();
    return false;
  });
  const matches = (text: string) => text.toLowerCase().includes(query().trim().toLowerCase());

  type ModeRowEntry = {
    id: string;
    section: "commands" | "features" | "skills" | "recent";
    icon: typeof MessageSquare;
    title: string;
    detail: string;
    disabled: boolean;
    selected: boolean;
    select: () => void;
  };

  const buildRows = (): ModeRowEntry[] => {
    const planOn = props.planActive();
    const goalOn = props.goalActive();
    const rest = props.restrictions();
    const isPending = Boolean(props.pending?.());
    const planDisabled = isPending || (!planOn && Boolean(rest.planDisabledReason));
    const goalDisabled = isPending || (!goalOn && Boolean(rest.goalDisabledReason));
    const entries = props.entries?.() ?? [];
    const list: ModeRowEntry[] = [];
    const pushCmd = (
      id: string,
      section: "commands" | "features",
      icon: typeof MessageSquare,
      title: string,
      detail: string,
    ) => {
      if (!matches(title + " " + id + " " + detail)) return;
      list.push({
        id,
        section,
        icon,
        title,
        detail,
        disabled: isPending,
        selected: false,
        select: () => props.choose?.({ kind: "command", label: title, id }),
      });
    };
    if (!props.draft) {
      pushCmd("side", "commands", MessageSquare, tr("/side"), tr("New chat on the right"));
    }
    if (entries.some((item) => item.kind === "command" && item.id === "swarm")) {
      pushCmd("swarm", "commands", Users, tr("/swarm <task>"), tr("Coordinate parallel workers on this task"));
    }
    pushCmd("upload", "features", Paperclip, tr("Upload file"), tr("Add images, documents or other files"));
    pushCmd("files", "features", FolderOpen, tr("Workspace files and folders"), tr("Choose a file or folder to reference"));
    if (matches(tr("Plan mode") + " plan")) {
      list.push({
        id: "planToggle",
        section: "features",
        icon: ListChecks,
        title: tr("Plan mode"),
        detail: rest.planDisabledReason ?? (planOn ? tr("Exit Plan mode") : tr("Plan first, then execute")),
        disabled: planDisabled,
        selected: planOn,
        select: () => props.onTogglePlan(!planOn),
      });
    }
    if (matches(tr("Set goal") + " goal")) {
      list.push({
        id: "goalToggle",
        section: "features",
        icon: Target,
        title: tr("Set goal"),
        detail: rest.goalDisabledReason ?? (goalOn ? tr("Exit Goal mode") : tr("Continue until the goal is met")),
        disabled: goalDisabled,
        selected: goalOn,
        select: () => props.onToggleGoal(!goalOn),
      });
    }
    if (!props.draft && entries.some((item) => item.kind === "command" && item.id === "compact")) {
      pushCmd("compact", "features", Sparkles, tr("Compact"), tr("Compact the current context"));
    }
    for (const kind of ["skill", "conversation"] as const) {
      for (const item of entries) {
        if (item.kind !== kind || !matches(item.label + " " + (item.description ?? ""))) continue;
        list.push({
          id: `${kind}.${item.id}`,
          section: kind === "skill" ? "skills" : "recent",
          icon: kind === "conversation" ? History : Sparkles,
          title: item.label.replace(/\s+/g, " "),
          detail:
            kind === "conversation"
              ? tr("Read this conversation on demand")
              : (item.description ?? "").replace(/\s+/g, " "),
          disabled: isPending,
          selected: false,
          select: () => props.choose?.(item),
        });
      }
    }
    return list;
  };

  const nav = usePopoverOptionList({
    open: props.open,
    isComposing: () => composing(),
    fallbackFirstOnEnter: () => query().trim().length > 0,
    selectedId: () => (props.planActive() ? "planToggle" : props.goalActive() ? "goalToggle" : null),
    items: () =>
      buildRows().map((entry) => ({
        id: entry.id,
        disabled: entry.disabled,
        onSelect: () => {
          props.onClose();
          entry.select();
        },
      })),
  });

  return (
    <View style={props.anchor ? { position: "absolute" } : {}}>
      {() => {
        if (!props.open()) return null;
        const scheme = colorScheme();
        const palette = surfacePalette(scheme);
        const cardW = props.width?.() || 296;
        const panelWidth = Math.max(260, Math.min(cardW, 300));

        const panel = (
          <View
            testID="composer.modePopover"
            role="group"
            accessibilityLabel={tr("Add features and Skills")}
            onMouseLeave={() => nav.onLeave()}
            onKeyDown={(e) => { nav.handleKeyDown(e); }}
            style={{
              width: panelWidth,
              ...floatingMaterialStyle(scheme),
              borderRadius: tokens.radius.md,
              padding: 6,
              gap: 4,
            }}
          >
            <View class="flex-row items-center gap-1.5 h-7 px-2">
              <Icon icon={Search} size={13} class="text-muted-foreground" />
              <Input
                testID="composer.mode.search"
                variant="unstyled"
                size="sm"
                class="flex-1"
                inputClass="text-[12px] text-foreground"
                inputStyle={{ placeholderColor: palette.muted }}
                role="search"
                accessibilityLabel={tr("Search features and Skills")}
                placeholder={tr("Search features and Skills")}
                value={query()}
                onCompositionChange={(event) => composing.set(event.composing)}
                onChange={e => query.set(e.value)}
                onSubmit={() => {
                  if (!composing()) nav.selectActive();
                }}
              />
            </View>

            {/* 三个分组标题与八个完整操作行，首屏末行不能只露出半行。 */}
            <Separator />
            <ScrollArea style={{ maxHeight: 3 * 16 + 8 * 30 }}>
              {() => {
                const group = (label: string) => (
                  <Text class="px-2 pt-1 pb-0.5 text-[11px] text-muted-foreground">
                    {label}
                  </Text>
                );
                const renderRow = (entry: ModeRowEntry) => {
                  const highlighted = () => nav.isHighlighted(entry.id);
                  return (
                    <Button
                      ref={(node) => nav.registerItemRef(entry.id, node)}
                      variant="ghost"
                      size="sm"
                      testID={"composer.mode." + entry.id}
                      accessibilityLabel={entry.title}
                      accessibilityState={{ selected: entry.selected }}
                      disabled={entry.disabled}
                      onMouseEnter={() => {
                        if (!entry.disabled) nav.onHover(entry.id);
                      }}
                      onMouseLeave={() => nav.onLeave(entry.id)}
                      onPress={() => {
                        props.onClose();
                        entry.select();
                      }}
                      class={`group w-full h-[30px] overflow-hidden justify-start rounded-(--radius-nav) px-2 active:bg-nav-selected-hover ${SUBTLE_COLOR_TRANSITION}`}
                      classList={{ "bg-nav-selected": highlighted() }}
                    >
                      <View class="flex-1 min-w-0 items-center flex-row gap-2">
                        <Icon
                          icon={entry.icon}
                          size={14}
                          class={entry.selected || highlighted() ? "text-foreground" : "text-muted-foreground"}
                        />
                        <Text class="max-w-[54%] text-[12px] text-foreground truncate">{entry.title}</Text>
                        <Text class="flex-1 min-w-0 text-[11.5px] text-muted-foreground truncate">{entry.detail}</Text>
                        {entry.selected ? <Icon icon={Check} size={13} class="text-foreground" /> : null}
                      </View>
                    </Button>
                  );
                };
                const rows = buildRows();
                const commands = rows.filter((entry) => entry.section === "commands");
                const actions = rows.filter((entry) => entry.section === "features");
                const skills = rows.filter((entry) => entry.section === "skills");
                const recent = rows.filter((entry) => entry.section === "recent");
                return (
                  <View class="gap-0.5">
                    {commands.length ? group(tr("Commands")) : null}
                    {commands.map(renderRow)}
                    {actions.length ? group(tr("Features")) : null}
                    {actions.map(renderRow)}
                    {skills.length ? group(tr("Skills")) : null}
                    {skills.map(renderRow)}
                    {recent.length ? group(tr("Recent conversations")) : null}
                    {recent.map(renderRow)}
                    {!rows.length ? group(tr("No matches for \"{0}{1}\"", "", query())) : null}
                  </View>
                );
              }}
            </ScrollArea>
          </View>
        );

        const anchorNode = props.anchor?.();
        if (!anchorNode) return props.anchor ? null : panel;
        return (
          <Overlay
            anchor={anchorNode}
            placement="top"
            align="start"
            offset={6}
            margin={12}
            class={SUBTLE_POPOVER_TRANSITION}
            onPressOutside={props.onClose}
            onCancel={props.onClose}
          >
            {panel}
          </Overlay>
        );
      }}
    </View>
  );
}

/** 计划完成后顶部确认条：严格走 `Composer.approve(config, message, currentRevision)`。 */
export function PlanApprovalBar(props: {
  visible: () => boolean;
  pending?: () => boolean;
  disabledReason?: () => string | undefined;
  onApprove: () => void;
  onExitPlan: () => void;
}) {
  return (
    <View>
      {() => {
        if (!props.visible()) return null;
        const scheme = colorScheme();
        const notice = calmNoticeColors(scheme);
        const isPending = Boolean(props.pending?.());
        const reason = props.disabledReason?.();
        return (
          <View
            testID="composer.planApproveBar"
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: tokens.spacing.sm,
              paddingLeft: tokens.spacing.sm,
              paddingRight: tokens.spacing.sm,
              paddingTop: tokens.spacing.sm,
              paddingBottom: tokens.spacing.sm,
              borderRadius: tokens.radius.md,
              borderWidth: 1,
              borderColor: notice.border,
              backgroundColor: notice.bg,
            }}
          >
            <View class="flex-row items-center gap-1.5 flex-1">
              <Icon icon={Sparkles} size={14} class={iconClassFor(scheme, "default")} />
              <View class="flex-1 gap-[1px]">
                <Text class="text-[12px] font-semibold text-foreground">
                  {tr("Plan mode active")}
                </Text>
                <Text class="text-[11px] text-muted-foreground">
                  {reason || tr("Approve to leave read-only mode and execute the plan.")}
                </Text>
              </View>
            </View>
            <View class="flex-row items-center gap-1.5">
              <Button
                variant="ghost"
                size="xs"
                testID="composer.planApprove.exit"
                disabled={isPending}
                onPress={props.onExitPlan}
              >
                {tr("Exit plan")}
              </Button>
              <Button
                variant="default"
                size="xs"
                testID="composer.planApprove"
                disabled={isPending || Boolean(reason)}
                onPress={props.onApprove}
              >
                {isPending ? tr("Approving…") : tr("Approve & Execute")}
              </Button>
            </View>
          </View>
        );
      }}
    </View>
  );
}

export type ContextRingArc = {
  startAngle: number;
  endAngle: number;
  fraction: number;
};

export type ContextRingGeometry = {
  primary: (ContextRingArc & { warning: boolean }) | null;
  reserve: ContextRingArc | null;
};

const RING_START_ANGLE = -Math.PI / 2;
const FULL_TURN = Math.PI * 2;

/**
 * 纯几何计算上下文圆环弧度（零虚构空态弧、零重叠、大窗口微弧可读下限）：
 * - `idle` / `loading` / `error` / `unavailable` / `unlimited (window <= 0)` / 真实 `0%`：返回 `{ primary: null, reserve: null }`，仅绘制底环轨道；
 * - 真实 `used > 0`：视觉弧占比取 `Math.max(usedFraction, 0.05)` 以保证大上下文窗口下依然可见；百分比文案与 `warning (>= 0.85)` 严格使用精确占比；
 * - 预留输出弧严格从主弧实际终点起画，总占比夹紧至 `1.0`。
 */
export function computeContextRingArcs(usage: UsageViewState): ContextRingGeometry {
  if (usage.kind !== "ready" || usage.value.kind !== "ready") {
    return { primary: null, reserve: null };
  }
  const { used, reserve, window: win } = usage.value;
  if (!Number.isFinite(win) || win <= 0) {
    return { primary: null, reserve: null };
  }
  const usedFraction = Number.isFinite(used) && used > 0 ? Math.min(1, used / win) : 0;
  if (usedFraction <= 0) {
    return { primary: null, reserve: null };
  }
  const visualFraction = Math.max(usedFraction, 0.05);
  const primaryEnd = RING_START_ANGLE + visualFraction * FULL_TURN;
  const primary = {
    startAngle: RING_START_ANGLE,
    endAngle: primaryEnd,
    fraction: visualFraction,
    warning: usedFraction >= 0.85,
  };
  const reserveFraction =
    Number.isFinite(reserve) && reserve > 0
      ? Math.min(Math.max(0, 1 - visualFraction), reserve / win)
      : 0;
  const reserveArc =
    reserveFraction > 0
      ? {
          startAngle: primaryEnd,
          endAngle: primaryEnd + reserveFraction * FULL_TURN,
          fraction: reserveFraction,
        }
      : null;
  return { primary, reserve: reserveArc };
}

export type ContextRingDrawContext = Pick<
  CanvasRenderingContext2D,
  "clearRect" | "save" | "restore" | "beginPath" | "arc" | "stroke" | "lineWidth" | "lineCap" | "globalAlpha" | "strokeStyle"
>;

/** 绘制上下文圆形进度环：全部弧段统一使用 `lineCap = "butt"`，杜绝圆头端帽越过 `endAngle` 覆盖预留弧。 */
export function drawContextRing(
  cx: ContextRingDrawContext,
  size: { width: number; height: number },
  scheme: "light" | "dark",
  usage: UsageViewState,
) {
  const pal = surfacePalette(scheme);
  const arcs = computeContextRingArcs(usage);

  const w = size.width;
  const h = size.height;
  const centerX = w / 2;
  const centerY = h / 2;
  const stroke = 2.2;
  const radius = Math.max(2, Math.min(w, h) / 2 - stroke / 2 - 1);

  cx.clearRect(0, 0, w, h);
  cx.lineWidth = stroke;

  // 底层完整圆环轨道（未知/加载/错误/无限/0% 仅绘制此轨道，绝不虚构弧段）
  cx.save();
  cx.lineCap = "butt";
  cx.globalAlpha = scheme === "dark" ? 0.34 : 0.24;
  cx.strokeStyle = pal.muted;
  cx.beginPath();
  cx.arc(centerX, centerY, radius, 0, FULL_TURN);
  cx.stroke();
  cx.restore();

  // 输出预留扇区：严格从主弧实际终点角度起画，零重叠
  if (arcs.reserve) {
    cx.save();
    cx.lineCap = "butt";
    cx.globalAlpha = 0.48;
    cx.strokeStyle = pal.muted;
    cx.beginPath();
    cx.arc(centerX, centerY, radius, arcs.reserve.startAngle, arcs.reserve.endAngle);
    cx.stroke();
    cx.restore();
  }

  // 真实已用占比主弧（无任何人为下限，平头端帽不溢出终点角）
  if (arcs.primary) {
    cx.save();
    cx.lineCap = "butt";
    cx.strokeStyle = arcs.primary.warning ? pal.warningText : pal.accent;
    cx.beginPath();
    cx.arc(centerX, centerY, radius, arcs.primary.startAngle, arcs.primary.endAngle);
    cx.stroke();
    cx.restore();
  }
}

/**
 * 上下文用量指示器（原生圆形进度环 + 语义悬浮提示）与锚定展开明细弹层：
 * - 明暗双主题严格消费 `surfacePalette(colorScheme())`，零硬编码色值；
 * - 仅在拥有真实有限用量占比时绘制进度弧，未知/无限/零值仅绘底环轨道；
 * - 外层 `ready` 内为 `unavailable` 时显式展示 `reason` 而非 `0%`；
 * - `window === 0` 显示无限制（`Unlimited`）。
 */
export function ContextMeterTrigger(props: {
  usage: () => UsageViewState;
  open: () => boolean;
  disabled?: () => boolean;
  anchorRef?: (node: ViewRef | undefined) => void;
  onToggle: () => void;
}) {
  // Fast 切换会异步刷新用量。保持按钮的原生身份，让按下和松开之间到达的回执只更新文案与进度环。
  const labels = computed(() => {
    const state = props.usage();
    const ready = state.kind === "ready" && state.value.kind === "ready" ? state.value : null;
    const pct = ready && ready.window > 0 ? Math.min(100, Math.round((ready.used / ready.window) * 100)) : null;
    const value = state.kind === "loading"
      ? "…"
      : !ready
        ? tr("Context")
        : ready.window === 0
          ? `${formatTokenCount(ready.used)} · ∞`
          : `${pct}%`;
    const name = tr("Context usage {0}", value);
    const tooltip =
      ready && ready.window > 0 && ready.used > 0
        ? tr("{0}% · {1} / {2} tokens", String(pct), formatTokenCount(ready.used), formatTokenCount(ready.window))
        : ready && ready.window === 0
          ? name
          : state.kind === "idle" || (ready && ready.used === 0)
            ? tr("Context · 0%")
            : tr("Context usage · Click to inspect");
    return { name, tooltip };
  });
  return (
    <View ref={(node) => props.anchorRef?.(node)}>
      <Button
        variant="ghost"
        size="xs"
        iconOnly
        expanded={props.open()}
        hasPopup
        testID="composer.contextMeter"
        disabled={Boolean(props.disabled?.())}
        accessibilityLabel={labels().name}
        tooltip={<Tooltip>{() => labels().tooltip}</Tooltip>}
        onPress={props.onToggle}
        class={`w-7 h-7 p-0 rounded-(--radius-nav) items-center justify-center hover:bg-nav-hover active:bg-nav-selected-hover ${SUBTLE_COLOR_TRANSITION}`}
      >
        <Canvas
          testID="composer.contextRing"
          style={{ width: 18, height: 18 }}
          draw={(cx, size) => drawContextRing(cx, size, colorScheme(), props.usage())}
        />
      </Button>
    </View>
  );
}

function ContextUsageError(props: { error: unknown; onRefresh: () => void }) {
  const expanded = signal(false);
  const raw = props.error instanceof Error ? props.error.message : String(props.error);
  return (
    <Alert variant="destructive" testID="composer.context.error">
      <AlertTitle>{tr("Context usage failed")}</AlertTitle>
      <AlertDescription>
        {raw === "Context changed"
          ? tr("Context changed. Refresh and try again.")
          : tr("Could not read context usage. Try again.")}
      </AlertDescription>
      <AlertAction>
        <Button variant="outline" size="xs" onPress={props.onRefresh}>{tr("Retry")}</Button>
        <Button variant="ghost" size="xs" testID="composer.context.error.details"
          onPress={() => expanded.set(!expanded())}>
          {() => expanded() ? tr("Hide details") : tr("Technical details")}
        </Button>
      </AlertAction>
      {() => expanded() ? <AlertDescription>{statusText(raw)}</AlertDescription> : null}
    </Alert>
  );
}

export function ContextMeterPopoverPanel(props: {
  open: () => boolean;
  usage: () => UsageViewState;
  anchor?: () => ViewRef | undefined;
  offset?: number;
  canCompact?: () => boolean;
  onCompact?: () => void;
  onRefresh: () => void;
  onClose: () => void;
}) {
  return (
    <View style={props.anchor ? { position: "absolute" } : {}}>
      {() => {
        if (!props.open()) return null;
        const scheme = colorScheme();
        const palette = surfacePalette(scheme);
        const state = props.usage();
        const panel = (
          <Card
            testID="composer.contextPopover"
            style={{
              width: 300,
              paddingVertical: 0,
              ...floatingMaterialStyle(scheme),
              borderRadius: tokens.radius.md,
            }}
          >
            <CardContent style={{ padding: tokens.spacing.sm, gap: tokens.spacing.xs }}>
              <View class="flex-row items-center justify-between gap-1">
                <Text class="text-[12px] font-semibold text-foreground">
                  {tr("Context window")}
                </Text>
                <View class="flex-row items-center gap-1">
                  <Button
                    variant="ghost"
                    size="xs"
                    iconOnly
                    testID="composer.contextPopover.refresh"
                    accessibilityLabel={tr("Refresh context usage")}
                    onPress={props.onRefresh}
                  >
                    <Icon icon={RefreshCw} size={12} class={iconClassFor(scheme, "muted")} />
                  </Button>
                  <Button
                    variant="ghost"
                    size="xs"
                    iconOnly
                    testID="composer.contextPopover.close"
                    accessibilityLabel={tr("Close context popover")}
                    onPress={props.onClose}
                  >
                    <Icon icon={X} size={13} class={iconClassFor(scheme, "muted")} />
                  </Button>
                </View>
              </View>

              {state.kind === "loading" ? (
                <View
                  testID="composer.context.loading"
                  class="flex-row items-center gap-1.5 p-1"
                >
                  <Spinner size="sm" />
                  <Text class="text-[12px] text-muted-foreground">
                    {tr("Estimating context usage…")}
                  </Text>
                </View>
              ) : null}

              {state.kind === "error" ? (
                <ContextUsageError error={state.error} onRefresh={props.onRefresh} />
              ) : null}

              {state.kind === "ready" && state.value.kind === "unavailable" ? (
                <View
                  testID="composer.context.unavailable"
                  style={{
                    flexDirection: "row",
                    alignItems: "flex-start",
                    gap: 6,
                    padding: 8,
                    borderRadius: tokens.radius.sm,
                    backgroundColor: calmNoticeColors(scheme).bg,
                    borderWidth: 1,
                    borderColor: calmNoticeColors(scheme).border,
                  }}
                >
                  <Icon icon={TriangleAlert} size={14} class={iconClassFor(scheme, "muted")} />
                  <View class="flex-1 gap-0.5">
                    <Text class="text-[12px] font-semibold text-foreground">
                      {tr("Context estimate unavailable")}
                    </Text>
                    <Text class="text-[11px] text-muted-foreground">
                      {contextUnavailableText(state.value.reason)}
                    </Text>
                  </View>
                </View>
              ) : null}

              {state.kind === "ready" && state.value.kind === "ready" ? (
                (() => {
                  const u = state.value;
                  const unlimited = u.window === 0;
                  const pct = unlimited ? null : Math.min(100, Math.round((u.used / u.window) * 100));
                  const reservePct = unlimited
                    ? 0
                    : Math.min(100 - (pct ?? 0), Math.round((u.reserve / u.window) * 100));
                  return (
                    <View testID="composer.context.ready" class="gap-1">
                      {"historical" in u && u.historical ? (
                        <Text class="text-[11px] text-muted-foreground">
                          {tr("Last recorded request, including output. Current context may differ.")}
                        </Text>
                      ) : null}
                      <View
                        style={{
                          flexDirection: "row",
                          alignItems: "baseline",
                          justifyContent: "space-between",
                        }}
                      >
                        <Text class="text-[18px] font-bold text-foreground">
                          {unlimited ? tr("Unlimited") : `${pct}%`}
                        </Text>
                        <Text class="text-[12px] text-muted-foreground">
                          {tr("{0} / {1} tokens", formatTokenCount(u.used), unlimited ? tr("Unlimited") : formatTokenCount(u.window))}
                        </Text>
                      </View>

                      {!unlimited ? (
                        <View class="w-full h-1.5 rounded-[999px] overflow-hidden flex-row bg-border">
                          <View
                            style={{
                              width: `${pct ?? 0}%`,
                              height: 6,
                              backgroundColor:
                                (pct ?? 0) >= 85 ? palette.warningText : palette.accent,
                            }}
                          />
                          {reservePct > 0 ? (
                            <View
                              style={{
                                width: `${reservePct}%`,
                                height: 6,
                                backgroundColor: palette.borderStrong,
                              }}
                            />
                          ) : null}
                        </View>
                      ) : null}

                      <View class="flex-row justify-between gap-2">
                        <Text class="text-[11px] text-muted-foreground">
                          {tr("Used: {0}", formatTokenCount(u.used))}
                        </Text>
                        {!("historical" in u) ? (
                          <Text class="text-[11px] text-muted-foreground">
                            {tr("Output reserve: {0}", formatTokenCount(u.reserve))}
                          </Text>
                        ) : null}
                      </View>

                      {u.parts.length > 0 ? (
                        <View class="gap-1 pt-0.5">
                          <Separator />
                          {u.parts.map((part) => (
                            <View class="flex-row items-center justify-between gap-2">
                              <Text class="flex-1 text-[11px] text-foreground">
                                {contextPartLabel(part.kind, part.name)}
                              </Text>
                              <Text class="text-[11px] text-muted-foreground">
                                {`${formatTokenCount(part.tokens)} (${Math.round(part.share * 100)}%)`}
                              </Text>
                            </View>
                          ))}
                        </View>
                      ) : null}
                    </View>
                  );
                })()
              ) : null}

              {props.canCompact?.() && props.onCompact ? (
                <View class="pt-1 gap-1.5">
                  <Separator />
                  <View class="flex-row justify-end">
                    <Button
                      variant="ghost"
                      size="xs"
                      testID="composer.contextPopover.compact"
                      onPress={props.onCompact}
                    >
                      {tr("Compact context")}
                    </Button>
                  </View>
                </View>
              ) : null}
            </CardContent>
          </Card>
        );

        const anchorNode = props.anchor?.();
        if (!anchorNode) return props.anchor ? null : panel;
        return (
          <Overlay
            anchor={anchorNode}
            placement="top"
            align="end"
            offset={props.offset ?? 8}
            margin={12}
            class={SUBTLE_POPOVER_TRANSITION}
            onPressOutside={props.onClose}
            onCancel={props.onClose}
          >
            {panel}
          </Overlay>
        );
      }}
    </View>
  );
}

// 原生输入框会消费编辑键，不能只靠 onKeyDown 接收 Cmd+Enter。
export function composerSubmitKeys(submit: (modified: boolean) => void) {
  let unbind: (() => void) | undefined;
  const blur = () => {
    unbind?.();
    unbind = undefined;
  };
  cleanup(blur);
  return {
    focus() {
      blur();
      unbind = keymap.bind("mod+enter", () => submit(true), { when: "always", forFocus: true });
    },
    blur,
    submit: () => submit(false),
  };
}
