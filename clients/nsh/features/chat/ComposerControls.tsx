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
import { Slider } from "nsh/base";
import { Icon } from "nsh-icon";
import {
  Check,
  ChevronDown,
  ListChecks,
  RefreshCw,
  Search,
  Settings,
  Shield,
  ShieldCheck,
  ShieldAlert,
  Hand,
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
import { SUBTLE_POPOVER_TRANSITION, calmNoticeColors, iconClassFor, navSelectedFill } from "../../ui-kit/design";
import { floatingMaterialStyle } from "../../ui-kit/material";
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
  onToggle: () => void;
}) {
  return (
    <View>
      {() => {
        const scheme = colorScheme();
        const palette = surfacePalette(scheme);
        const model = props.selectedModel();
        const opt = findActiveModelOption(props.catalog(), model);
        const isPending = Boolean(props.pending?.());
        const isDisabled = Boolean(props.disabled?.());
        const label = isPending
          ? tr("Updating…")
          : opt?.label ?? model?.modelId ?? tr("Select model");
        return (
          <Button
            variant={props.open() ? "secondary" : "ghost"}
            size="xs"
            style={{ height: 28 }}
            testID="composer.modelMenu"
            disabled={isDisabled || isPending}
            accessibilityLabel={tr("Model · {0}", label)}
            onPress={props.onToggle}
            labelStyle={{ fontSize: tokens.typography.meta, color: palette.text }}
          >
            {label}
            <Icon icon={ChevronDown} size={13} class={iconClassFor(scheme, "muted")} />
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
        const scheme = colorScheme();
        const palette = surfacePalette(scheme);
        const opt = findActiveModelOption(props.catalog(), props.selectedModel());
        const effort = props.selectedEffort() ?? "default";
        const hasEfforts = Boolean(opt?.available && (opt.efforts.length > 0 || opt.fast));
        const isPending = Boolean(props.pending?.());
        const isDisabled = props.running?.() || Boolean(props.disabled?.()) || (!hasEfforts && !props.cold?.());
        const fast = props.selectedTier() === "fast" && opt?.available && opt.fast;
        const label = fast ? `Fast · ${effortLabel(effort)}` : effortLabel(effort);
        return (
          <Button
            variant={props.open() ? "secondary" : "ghost"}
            size="xs"
            style={{ height: 28 }}
            testID="composer.effortMenu"
            tooltip={props.running?.() ? <Tooltip>{tr("Wait for the turn to finish before changing reasoning effort.")}</Tooltip> : undefined}
            disabled={isDisabled || isPending}
            accessibilityLabel={tr("Reasoning effort · {0}", label)}
            onPress={props.onToggle}
            labelStyle={{ fontSize: tokens.typography.meta, fontWeight: "400", color: palette.muted }}
          >
            {fast ? <Icon icon={Zap} size={14} class="text-ring" /> : null}
            {label}
            <Icon icon={ChevronDown} size={12} class={iconClassFor(scheme, "muted")} />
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
  return (
    <View style={props.anchor ? { position: "absolute" } : {}}>
      {() => {
        if (!props.open()) return null;
        const sel = props.selection();
        const activeOption = findActiveModelOption(props.catalog(), sel.model);
        const edit = props.onColdEffort?.();
        if (!activeOption?.available && !edit) return null;
        const scheme = colorScheme();
        const palette = surfacePalette(scheme);
        const currentEffort = sel.effort ?? "default";
        const currentTier = sel.tier ?? "default";
        const isPending = Boolean(sel.pending);
        const efforts = activeOption?.efforts ?? fallbackEfforts;
        const selected = efforts.findIndex(value => value === currentEffort);
        const preview = signal(selected);
        const fast = currentTier === "fast" && activeOption?.fast;
        const fastAction = fast
          ? tr("Disable Fast. Use standard quota and pricing")
          : tr("Enable Fast. May use more quota or cost more");
        const identity = activeOption
          ? `${activeOption.label} · ${providerDisplayName(activeOption.providerId, [activeOption])}`
          : sel.model?.modelId;
        const choose = (value: Effort | "default") => {
          if (isPending) return;
          if (edit) edit(value);
          else if (activeOption) props.onSelect(activeOption, value, fast ? "fast" : undefined);
          props.onClose();
        };

        const panel = (
          <View
            testID="composer.effortPopover"
            role="group"
            accessibilityLabel={tr("Reasoning effort")}
            style={{
              width: 254,
              ...floatingMaterialStyle(scheme),
              backgroundColor: palette.popoverBg,
              borderRadius: tokens.radius.md,
              padding: tokens.spacing.md,
              gap: tokens.spacing.sm,
            }}
          >
            <View class="items-center px-7 gap-0.5">
              <Text class="text-[14px] font-medium text-ring">
                {() => preview() < 0 ? tr("Service default") : effortLabel(efforts[preview()])}
              </Text>
              {identity ? (
                <Text style={{ fontSize: tokens.typography.meta, color: palette.muted, numberOfLines: 1, textOverflow: "ellipsis" }}>
                  {identity}
                </Text>
              ) : null}
            </View>
            {activeOption?.fast && !edit ? (
              <Button
                testID="composer.fastSwitch"
                variant={fast ? "secondary" : "ghost"}
                size="sm"
                iconOnly
                class="absolute top-2 left-2 w-7 h-7"
                accessibilityLabel={fastAction}
                accessibilityState={{ selected: Boolean(fast) }}
                tooltip={<Tooltip>{fastAction}</Tooltip>}
                disabled={isPending}
                onPress={() => props.onSelect(activeOption, currentEffort, fast ? "default" : "fast")}
              >
                <Icon icon={Zap} size={16} class={fast ? "text-ring" : iconClassFor(scheme, "muted")} />
              </Button>
            ) : null}
            {efforts.length > 0 ? (
              <View testID="composer.effortGroup" class="h-7 justify-center">
                <View class="absolute left-0 right-0 top-1 h-5 rounded-full bg-input" />
                {selected >= 0 && efforts.length > 1 ? (
                  <View class="absolute left-0 top-1 h-5 w-3.5 rounded-l-full bg-ring" />
                ) : null}
                {/* 未指定强度时不伪造滑块位置。首次点选后再由原生滑块处理拖动和键盘。 */}
                {selected >= 0 && efforts.length > 1 ? (
                  <Slider
                    testID="composer.effortSlider"
                    accessibilityLabel={tr("Reasoning effort · {0}", effortLabel(currentEffort))}
                    min={0} max={efforts.length - 1} step={1} defaultValue={selected}
                    disabled={isPending}
                    trackClass="h-7 px-3.5 justify-center"
                    indicatorClass="h-5 bg-transparent"
                    rangeClass="bg-ring"
                    thumbStyle={{ width: 26, height: 26, borderRadius: tokens.radius.pill,
                      backgroundColor: surfacePalette("light").bg, borderWidth: 1, borderColor: palette.border }}
                    onChange={({ value }) => { if (typeof value === "number") preview.set(value); }}
                    onChangeEnd={({ value }) => {
                      if (typeof value === "number" && value !== selected && efforts[value]) choose(efforts[value]);
                    }}
                  />
                ) : null}
                <View style={{
                  position: "absolute", left: 0, right: 0, top: 0, height: 28,
                  flexDirection: "row", justifyContent: efforts.length === 1 ? "center" : "space-between",
                  alignItems: "center", pointerEvents: selected >= 0 && efforts.length > 1 ? "none" : "auto",
                }}>
                  {efforts.map((value, index) => {
                    const dot = () => <View style={{ width: 4, height: 4, borderRadius: 2,
                      backgroundColor: index === preview() ? palette.focusBorder : index < preview() ? surfacePalette("light").bg : palette.faint }} />;
                    return selected >= 0 && efforts.length > 1 ? (
                      <View class="w-7 h-7 items-center justify-center">
                        {() => index === preview() ? null : dot()}
                      </View>
                    ) : (
                      <Button
                        variant="ghost" size="sm" iconOnly
                        class="w-7 h-7 rounded-full"
                        testID={`composer.effortOption.${value}`}
                        accessibilityLabel={effortLabel(value)}
                        accessibilityState={{ selected: index === selected }}
                        tooltip={<Tooltip>{effortLabel(value)}</Tooltip>}
                        disabled={isPending}
                        onPress={() => choose(value)}
                      >
                        {dot()}
                      </Button>
                    );
                  })}
                </View>
              </View>
            ) : null}
            <Button
              variant="ghost" size="sm"
              labelStyle={{ fontSize: tokens.typography.meta, fontWeight: "400", color: palette.text }}
              testID="composer.effortOption.default"
              accessibilityState={{ selected: currentEffort === "default" }}
              disabled={isPending}
              onPress={() => choose("default")}
            >
              {tr("Service default")}
            </Button>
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
        const activeOption = findActiveModelOption(catalog, selected);
        const currentEffort = sel.effort ?? "default";
        const currentTier = sel.tier ?? "default";
        const isPending = Boolean(sel.pending);
        const groups = catalog ? modelGroups(catalog, query()) : new Map<string, ModelOption[]>();
        const groupEntries = Array.from(groups.entries());
        const providerWidth = 112;
        const columnGap = tokens.spacing.sm;
        const totalCatalogModels = catalog?.models.length ?? 0;

        const panel = (
          <View
            testID="composer.modelPopover"
            role="group"
            accessibilityLabel={tr("Select model")}
            style={{
              width: 376,
              ...floatingMaterialStyle(scheme),
              backgroundColor: palette.popoverBg,
              borderRadius: tokens.radius.md,
            }}
          >
            <View style={{ padding: 6, gap: 4 }}>
              {groupEntries.length > 1 || query().trim().length > 0 ? (
                <View class="flex-row items-center gap-1.5 h-7 px-2.5">
                  <Icon icon={Search} size={13} class={iconClassFor(scheme, "muted")} />
                  <Input
                    testID="composer.modelSearch"
                    variant="unstyled"
                    size="sm"
                    class="flex-1"
                    inputClass="text-[12px] text-foreground"
                    inputStyle={{ placeholderColor: palette.muted }}
                    role="search"
                    accessibilityLabel={tr("Filter models or providers…")}
                    placeholder={tr("Search")}
                    value={query()}
                    onChange={(e) => query.set(e.value)}
                  />
                </View>
              ) : null}
              {/* 目录状态 */}
              {state.kind === "loading" ? (
                <View
                  testID="composer.modelCatalog.loading"
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: tokens.spacing.xs,
                    padding: tokens.spacing.sm,
                  }}
                >
                  <Spinner size="sm" />
                  <Text style={{ fontSize: tokens.typography.meta, color: palette.muted }}>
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
                  style={{
                    padding: tokens.spacing.sm,
                    gap: tokens.spacing.xs,
                  }}
                >
                  <Text style={{ fontSize: tokens.typography.meta, color: palette.muted }}>
                    {tr("No models available.")}
                  </Text>
                  {props.onOpenModelsSettings ? (
                    <View style={{ flexDirection: "row" }}>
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
                      <Text
                        style={{
                          fontSize: tokens.typography.meta,
                          color: palette.muted,
                          padding: tokens.spacing.xs,
                        }}
                      >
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
                              const isSelected =
                                selected?.providerId === opt.providerId &&
                                selected?.modelId === opt.modelId;
                              return (
                                <Button
                                  variant="ghost"
                                  accessibilityState={{ selected: isSelected }}
                                  size="sm"
                                  testID={`composer.modelOption.${opt.providerId}.${opt.modelId}`}
                                  disabled={!opt.available || isPending}
                                  onPress={() => {
                                    const nextEffort =
                                      currentEffort !== "default" &&
                                      opt.efforts.includes(currentEffort as Effort)
                                        ? currentEffort
                                        : undefined;
                                    const nextTier =
                                      currentTier === "fast" && opt.fast ? "fast" : undefined;
                                    if (props.cold?.()) props.onSelect(opt);
                                    else props.onSelect(opt, nextEffort, nextTier);
                                  }}
                                  class="w-full justify-between"
                                  classList={{
                                    "h-8": opt.available,
                                    "h-[42px]": !opt.available,
                                    "bg-nav-selected hover:bg-nav-selected-hover": isSelected,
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
                                        style={{ fontSize: tokens.typography.micro, color: palette.muted, numberOfLines: 1, textOverflow: "ellipsis" }}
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
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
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
  return preset === "ask" ? Hand : preset === "autoReview" ? ShieldCheck
    : preset === "fullAccess" ? ShieldAlert : Shield;
}

/**
 * 独立权限触发器与双行说明菜单：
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
        const scheme = colorScheme();
        const palette = surfacePalette(scheme);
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
        return (
          <Button
            variant={props.open() ? "secondary" : "ghost"}
            size="xs"
            style={{ height: 28 }}
            testID="composer.permissionMenu"
            disabled={isDisabled || isPending}
            accessibilityLabel={tr("Permissions · {0}", label)}
            onPress={props.onToggle}
            labelStyle={{ fontSize: tokens.typography.meta, color: palette.muted }}
          >
            <Icon icon={permissionIcon(preset)} size={15} class={iconClassFor(scheme, "muted")} />
            {m.lockedReadOnly ? tr("Read-only") : preset === "unsupported" ? tr("Unsupported") : label}
            <Icon icon={ChevronDown} size={12} class={iconClassFor(scheme, "muted")} />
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
  onSelect: (preset: Permission) => void;
  onClose: () => void;
}) {
  return (
    <View style={props.anchor ? { position: "absolute" } : {}}>
      {() => {
        if (!props.open()) return null;
        const scheme = colorScheme();
        const palette = surfacePalette(scheme);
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
            style={{
              width: 300,
              ...floatingMaterialStyle(scheme),
              backgroundColor: palette.popoverBg,
              borderRadius: tokens.radius.md,
            }}
          >
            <View style={{ padding: 5, gap: 2 }}>
              <View style={{ gap: 4 }}>
                {m.choices.map((choice) => {
                  const selected = current === choice.id;
                  const disabled =
                    choice.disabled ||
                    isPending ||
                    (capPending && choice.id === "fullAccess");
                  const title = permissionLabelText(choice.labelId, choice.id);
                  const desc = permissionDescriptionText(choice.descriptionId, {
                    preset: choice.id,
                    permissionsSupported: m.permissionsSupported,
                    fullAccessAvailable: m.fullAccessAvailable,
                  });
                  return (
                    <Button
                      variant="ghost"
                      accessibilityState={{ selected }}
                      size="md"
                      testID={`composer.permission.${choice.id}`}
                      disabled={disabled}
                      onPress={() => props.onSelect(choice.id)}
                      style={{
                        width: "100%",
                        minHeight: 56,
                        height: "auto",
                        justifyContent: "flex-start",
                        alignItems: "center",
                        paddingLeft: 8,
                        paddingRight: 8,
                        paddingTop: 6,
                        paddingBottom: 6,
                      }}
                    >
                      <View
                        style={{
                          flexDirection: "row",
                          alignItems: "flex-start",
                          gap: 8,
                          flex: 1, minWidth: 0,
                        }}
                      >
                        <View style={{ width: 14, paddingTop: 2 }}>
                          <Icon icon={permissionIcon(choice.id)} size={15} class={iconClassFor(scheme, "muted")} />
                        </View>
                        <View style={{ width: 226, minWidth: 0, gap: 2 }}>
                          <Text
                            style={{
                              fontSize: 13,
                              fontWeight: selected ? "600" : "500",
                              color: disabled ? palette.muted : palette.text,
                            }}
                          >
                            {title}
                          </Text>
                          <Text
                            style={{
                              width: 226, numberOfLines: 3, fontSize: 12,
                              color: palette.muted,
                            }}
                          >
                            {desc}
                          </Text>
                        </View>
                        <View style={{ width: 14, alignSelf: "center" }}>
                          {selected ? (
                            <Icon
                              icon={Check}
                              size={13}
                              class={iconClassFor(scheme, "default")}
                            />
                          ) : null}
                        </View>
                      </View>
                    </Button>
                  );
                })}
              </View>

              <Separator />
              <View style={{ flexDirection: "row", alignItems: "center", paddingLeft: 8, gap: 4, paddingVertical: 4 }}>
                <Text testID={footerNotice ? "composer.permissionNotice" : "composer.permissionLimits"}
                  style={{ flex: 1, minWidth: 0, numberOfLines: 3, fontSize: 12, color: palette.muted }}>
                  {footerNotice || tr("Deployment and agent preset limits always apply. Queued messages keep their original permissions.")}
                </Text>
                <Button
                  variant="ghost"
                  size="xs"
                  iconOnly
                  testID="composer.permissionPopover.close"
                  accessibilityLabel={tr("Close permission menu")}
                  onPress={props.onClose}
                >
                  <Icon icon={X} size={13} class={iconClassFor(scheme, "muted")} />
                </Button>
              </View>
            </View>
          </View>
        );

        const anchorNode = props.anchor?.();
        if (!anchorNode) return props.anchor ? null : panel;
        return (
          <Overlay
            anchor={anchorNode}
            placement="top"
            align="start"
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
    <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
      {() => {
        const planOn = props.planActive();
        const goalOn = props.goalActive();
        if (!planOn && !goalOn) return null;
        const scheme = colorScheme();
        const isPending = Boolean(props.pending?.());

        return (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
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
        const scheme = colorScheme();
        const active = props.planActive() || props.goalActive();
        return (
          <Button
            variant={props.open() ? "secondary" : "ghost"}
            size="sm"
            iconOnly
            testID="composer.modeMenu"
            accessibilityLabel={tr("Add features and Skills")}
            tooltip={<Tooltip>{tr("Add features and Skills")}</Tooltip>}
            disabled={Boolean(props.disabled?.())}
            onPress={props.onToggle}
          >
            <Icon
              icon={Plus}
              size={17}
              class={iconClassFor(scheme, active ? "default" : "muted")}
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
  const matches = (text: string) => text.toLowerCase().includes(query().trim().toLowerCase());
  return (
    <View style={props.anchor ? { position: "absolute" } : {}}>
      {() => {
        if (!props.open()) return null;
        const scheme = colorScheme();
        const palette = surfacePalette(scheme);
        const planOn = props.planActive();
        const goalOn = props.goalActive();
        const rest = props.restrictions();
        const isPending = Boolean(props.pending?.());
        const planDisabled = isPending || (!planOn && Boolean(rest.planDisabledReason));
        const goalDisabled = isPending || (!goalOn && Boolean(rest.goalDisabledReason));

        const panel = (
          <Card
            testID="composer.modePopover"
            role="group"
            accessibilityLabel={tr("Add features and Skills")}
            style={{
              width: props.width?.() || 420,
              ...floatingMaterialStyle(scheme),
              backgroundColor: palette.popoverBg,
              borderRadius: tokens.radius.md,
            }}
          >
            <CardContent style={{ padding: tokens.spacing.sm, gap: tokens.spacing.xs }}>
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                }}
              >
                <Input
                  testID="composer.mode.search"
                  size="sm"
                  role="search"
                  accessibilityLabel={tr("Search features and Skills")}
                  placeholder={tr("Search features and Skills")}
                  value={query()}
                  onChange={e => query.set(e.value)}
                  style={{ flex: 1 }}
                />
                <Button
                  variant="ghost"
                  size="xs"
                  iconOnly
                  testID="composer.modePopover.close"
                  accessibilityLabel={tr("Close modes menu")}
                  onPress={props.onClose}
                >
                  <Icon icon={X} size={13} class={iconClassFor(scheme, "muted")} />
                </Button>
              </View>

              {/* 三个分组标题与八个完整操作行，首屏末行不能只露出半行。 */}
              <Separator />
              <ScrollArea style={{ maxHeight: 3 * 16 + 8 * 32 }}>
                {() => {
                  const group = (label: string) => (
                    <Text style={{ paddingLeft: 8, height: 16, paddingTop: 1, fontSize: tokens.typography.micro, color: palette.muted }}>
                      {label}
                    </Text>
                  );
                  const row = (
                    id: string, icon: typeof MessageSquare, title: string, detail: string,
                    select: () => void, disabled = isPending, selected = false,
                  ) => (
                    <Button variant={selected ? "secondary" : "ghost"} size="sm"
                      testID={"composer.mode." + id}
                      accessibilityLabel={title}
                      accessibilityState={{ selected }}
                      disabled={disabled}
                      onPress={() => { props.onClose(); select(); }}
                      style={{ width: "100%", height: 32, overflow: "hidden", justifyContent: "flex-start" }}>
                      <View style={{ flex: 1, minWidth: 0, alignItems: "center", flexDirection: "row", gap: 8 }}>
                        <Icon icon={icon} size={14} class={iconClassFor(scheme, "muted")} />
                        <Text style={{
                          maxWidth: "50%", fontSize: tokens.typography.meta, color: palette.text,
                          numberOfLines: 1, textOverflow: "ellipsis",
                        }}>{title}</Text>
                        <Text style={{
                          flex: 1, minWidth: 0, fontSize: tokens.typography.meta,
                          numberOfLines: 1, textOverflow: "ellipsis", color: palette.muted,
                        }}>{detail}</Text>
                        {selected ? <Icon icon={Check} size={13} class={iconClassFor(scheme, "default")} /> : null}
                      </View>
                    </Button>
                  );
                  const command = (id: string, icon: typeof MessageSquare, title: string, detail: string) =>
                    matches(title + " " + id + " " + detail) ? row(id, icon, title, detail,
                      () => props.choose?.({ kind: "command", label: title, id })) : null;
                  const entries = props.entries?.() ?? [];
                  const side = !props.draft && command("side", MessageSquare, tr("/side"), tr("New chat on the right"));
                  const swarm = entries.some(item => item.kind === "command" && item.id === "swarm") &&
                    command("swarm", Users, tr("/swarm <task>"), tr("Coordinate parallel workers on this task"));
                  const actions = [
                    command("upload", Paperclip, tr("Upload file"), tr("Add images, documents or other files")),
                    command("files", FolderOpen, tr("Workspace files and folders"), tr("Choose a file or folder to reference")),
                    matches(tr("Plan mode") + " plan") ? row("planToggle", ListChecks, tr("Plan mode"),
                      rest.planDisabledReason ?? (planOn ? tr("Exit Plan mode") : tr("Plan first, then execute")),
                      () => props.onTogglePlan(!planOn), planDisabled, planOn) : null,
                    matches(tr("Set goal") + " goal") ? row("goalToggle", Target, tr("Set goal"),
                      rest.goalDisabledReason ?? (goalOn ? tr("Exit Goal mode") : tr("Continue until the goal is met")),
                      () => props.onToggleGoal(!goalOn), goalDisabled, goalOn) : null,
                    !props.draft && entries.some(item => item.kind === "command" && item.id === "compact")
                      ? command("compact", Sparkles, tr("Compact"), tr("Compact the current context")) : null,
                  ].filter(Boolean);
                  const choices = (kind: "conversation" | "skill") => entries
                    .filter(item => item.kind === kind && matches(item.label + " " + (item.description ?? "")))
                    .map(item => row(kind + "." + item.id, kind === "conversation" ? History : Sparkles,
                      item.label.replace(/\s+/g, " "),
                      kind === "conversation" ? tr("Read this conversation on demand") : (item.description ?? "").replace(/\s+/g, " "),
                      () => props.choose?.(item)));
                  const skills = choices("skill");
                  const recent = choices("conversation");
                  return (
                    <View>
                      {side || swarm ? group(tr("Commands")) : null}
                      {side || null}
                      {swarm || null}
                      {actions.length ? group(tr("Features")) : null}
                      {actions}
                      {skills.length ? group(tr("Skills")) : null}
                      {skills}
                      {recent.length ? group(tr("Recent conversations")) : null}
                      {recent}
                      {!side && !swarm && !actions.length && !skills.length && !recent.length
                        ? group(tr("No matches for \"{0}{1}\"", "", query())) : null}
                    </View>
                  );
                }}
              </ScrollArea>
            </CardContent>
          </Card>
        );

        const anchorNode = props.anchor?.();
        if (!anchorNode) return props.anchor ? null : panel;
        return (
          <Overlay
            anchor={anchorNode}
            placement="top"
            align="start"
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
        const palette = surfacePalette(scheme);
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
              paddingTop: 8,
              paddingBottom: 8,
              borderRadius: tokens.radius.md,
              borderWidth: 1,
              borderColor: notice.border,
              backgroundColor: notice.bg,
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1 }}>
              <Icon icon={Sparkles} size={14} class={iconClassFor(scheme, "default")} />
              <View style={{ flex: 1, gap: 1 }}>
                <Text
                  style={{
                    fontSize: tokens.typography.meta,
                    fontWeight: "600",
                    color: palette.text,
                  }}
                >
                  {tr("Plan mode active")}
                </Text>
                <Text style={{ fontSize: tokens.typography.micro, color: palette.muted }}>
                  {reason || tr("Approve to leave read-only mode and execute the plan.")}
                </Text>
              </View>
            </View>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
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
        variant={props.open() ? "secondary" : "ghost"}
        size="xs"
        iconOnly
        testID="composer.contextMeter"
        disabled={Boolean(props.disabled?.())}
        accessibilityLabel={labels().name}
        tooltip={<Tooltip>{() => labels().tooltip}</Tooltip>}
        onPress={props.onToggle}
        style={{
          width: 28,
          height: 28,
          paddingTop: 0,
          paddingBottom: 0,
          paddingLeft: 0,
          paddingRight: 0,
          alignItems: "center",
          justifyContent: "center",
        }}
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
              backgroundColor: palette.popoverBg,
              borderRadius: tokens.radius.md,
            }}
          >
            <CardContent style={{ padding: tokens.spacing.sm, gap: tokens.spacing.xs }}>
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: tokens.spacing.xs,
                }}
              >
                <Text
                  style={{
                    fontSize: tokens.typography.meta,
                    fontWeight: "600",
                    color: palette.text,
                  }}
                >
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
                  style={{ flexDirection: "row", alignItems: "center", gap: 6, padding: 4 }}
                >
                  <Spinner size="sm" />
                  <Text style={{ fontSize: tokens.typography.meta, color: palette.muted }}>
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
                  <View style={{ flex: 1, gap: 2 }}>
                    <Text
                      style={{
                        fontSize: tokens.typography.meta,
                        fontWeight: "600",
                        color: palette.text,
                      }}
                    >
                      {tr("Context estimate unavailable")}
                    </Text>
                    <Text style={{ fontSize: tokens.typography.micro, color: palette.muted }}>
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
                    <View testID="composer.context.ready" style={{ gap: tokens.spacing.xs }}>
                      {"historical" in u && u.historical ? (
                        <Text style={{ fontSize: tokens.typography.micro, color: palette.muted }}>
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
                        <Text
                          style={{
                            fontSize: tokens.typography.title,
                            fontWeight: "700",
                            color: palette.text,
                          }}
                        >
                          {unlimited ? tr("Unlimited") : `${pct}%`}
                        </Text>
                        <Text style={{ fontSize: tokens.typography.meta, color: palette.muted }}>
                          {tr("{0} / {1} tokens", formatTokenCount(u.used), unlimited ? tr("Unlimited") : formatTokenCount(u.window))}
                        </Text>
                      </View>

                      {!unlimited ? (
                        <View
                          style={{
                            width: "100%",
                            height: 6,
                            borderRadius: 999,
                            overflow: "hidden",
                            flexDirection: "row",
                            backgroundColor: palette.border,
                          }}
                        >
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

                      <View
                        style={{
                          flexDirection: "row",
                          justifyContent: "space-between",
                          gap: tokens.spacing.sm,
                        }}
                      >
                        <Text style={{ fontSize: tokens.typography.micro, color: palette.muted }}>
                          {tr("Used: {0}", formatTokenCount(u.used))}
                        </Text>
                        {!("historical" in u) ? (
                          <Text style={{ fontSize: tokens.typography.micro, color: palette.muted }}>
                            {tr("Output reserve: {0}", formatTokenCount(u.reserve))}
                          </Text>
                        ) : null}
                      </View>

                      {u.parts.length > 0 ? (
                        <View style={{ gap: 4, paddingTop: 2 }}>
                          <Separator />
                          {u.parts.map((part) => (
                            <View
                              style={{
                                flexDirection: "row",
                                alignItems: "center",
                                justifyContent: "space-between",
                                gap: tokens.spacing.sm,
                              }}
                            >
                              <Text
                                style={{
                                  flex: 1,
                                  fontSize: tokens.typography.micro,
                                  color: palette.text,
                                }}
                              >
                                {contextPartLabel(part.kind, part.name)}
                              </Text>
                              <Text
                                style={{
                                  fontSize: tokens.typography.micro,
                                  color: palette.muted,
                                }}
                              >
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
