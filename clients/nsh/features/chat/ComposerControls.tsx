import { statusText, tr } from "../../shared/i18n";
import {
  Canvas,
  Overlay,
  Text,
  View,
  cleanup,
  colorScheme,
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
  Badge,
  Button,
  Card,
  CardContent,
  Input,
  ScrollArea,
  Separator,
  Spinner,
  Switch,
  ToggleGroup,
  ToggleGroupItem,
  Tooltip,
} from "nsh-longbridge";
import { calmNoticeColors, iconClassFor, navSelectedFill } from "../../ui-kit/design";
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
  selectedEffort?: () => Effort | "default" | undefined;
  selectedTier: () => "default" | "fast" | undefined;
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
        const tier = props.selectedTier();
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
            {tier === "fast" && opt?.fast && opt.available ? (
              <Badge variant="info">
                {tr("Fast")}
              </Badge>
            ) : null}
            <Icon icon={ChevronDown} size={13} class={iconClassFor(scheme, "muted")} />
          </Button>
        );
      }}
    </View>
  );
}

/** 独立推理强度触发器（位于模型按钮右侧，严格服从当前模型 `efforts` 能力位）。 */
export function ComposerEffortTrigger(props: {
  cold?: () => boolean;
  catalog: () => Catalog | null;
  selectedModel: () => Model | undefined;
  selectedEffort: () => Effort | "default" | undefined;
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
        const hasEfforts = Boolean(opt?.available);
        const isPending = Boolean(props.pending?.());
        const isDisabled = Boolean(props.disabled?.()) || (!hasEfforts && !props.cold?.());
        const label = effort !== "default" ? effortLabel(effort) : tr("Default");
        return (
          <Button
            variant={props.open() ? "secondary" : "ghost"}
            size="xs"
            style={{ height: 28 }}
            testID="composer.effortMenu"
            disabled={isDisabled || isPending}
            accessibilityLabel={tr("Reasoning effort · {0}", label)}
            onPress={props.onToggle}
            labelStyle={{ fontSize: tokens.typography.meta, color: palette.muted }}
          >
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
        const items: Array<{ value: Effort | "default"; label: string }> = [
          { value: "default", label: tr("Default") },
          ...(activeOption?.efforts ?? fallbackEfforts).map((eff) => ({ value: eff, label: effortLabel(eff) })),
        ];

        const panel = (
          <Card
            testID="composer.effortPopover"
            style={{
              width: 184,
              ...floatingMaterialStyle(scheme),
              backgroundColor: palette.popoverBg,
              borderRadius: tokens.radius.md,
            }}
          >
            <CardContent style={{ padding: tokens.spacing.xs, gap: 2 }}>
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  paddingLeft: 6,
                  paddingRight: 2,
                  paddingBottom: 2,
                }}
              >
                <Text
                  style={{
                    fontSize: tokens.typography.micro,
                    fontWeight: "600",
                    color: palette.muted,
                  }}
                >
                  {tr("Reasoning effort")}
                </Text>
                <Button
                  variant="ghost"
                  size="xs"
                  iconOnly
                  testID="composer.effortPopover.close"
                  accessibilityLabel={tr("Close reasoning effort menu")}
                  onPress={props.onClose}
                >
                  <Icon icon={X} size={12} class={iconClassFor(scheme, "muted")} />
                </Button>
              </View>
              {items.map((item) => {
                const selected = currentEffort === item.value;
                return (
                  <Button
                    variant="ghost"
                    size="sm"
                    testID={`composer.effortOption.${item.value}`}
                    accessibilityState={{ selected }}
                    disabled={isPending}
                    onPress={() => {
                      if (edit) edit(item.value);
                      else if (activeOption) {
                        const tierArg = currentTier === "fast" && activeOption.fast ? "fast" : undefined;
                        props.onSelect(activeOption, item.value, tierArg);
                      }
                      props.onClose();
                    }}
                    style={{
                      width: "100%",
                      justifyContent: "space-between",
                      backgroundColor: selected ? navSelectedFill(scheme) : "transparent",
                    }}
                  >
                    <Text
                      style={{
                        flex: 1,
                        fontSize: tokens.typography.meta,
                        fontWeight: selected ? "600" : "400",
                        color: palette.text,
                      }}
                    >
                      {item.label}
                    </Text>
                    {selected ? (
                      <Icon icon={Check} size={13} class={iconClassFor(scheme, "default")} />
                    ) : null}
                  </Button>
                );
              })}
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
            offset={8}
            margin={12}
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
        const totalCatalogModels = catalog?.models.length ?? 0;

        const panel = (
          <View
            testID="composer.modelPopover"
            role="group"
            accessibilityLabel={tr("Model & Reasoning")}
            style={{
              width: 340,
              ...floatingMaterialStyle(scheme),
              backgroundColor: palette.popoverBg,
              borderRadius: tokens.radius.md,
            }}
          >
            <View style={{ padding: 6, gap: 4 }}>
              {groupEntries.length > 1 || query().trim().length > 0 ? (
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                  <Icon icon={Search} size={13} class={iconClassFor(scheme, "muted")} />
                  <Input testID="composer.modelSearch" size="sm" style={{ flex: 1 }}
                    role="search"
                    accessibilityLabel={tr("Filter models or providers…")}
                    placeholder={tr("Filter models or providers…")} value={query()}
                    onChange={(e) => query.set(e.value)} />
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
                    <Button variant="outline" size="xs" onPress={props.onRetry}>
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
                  <View style={{ gap: tokens.spacing.xs }}>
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
                      groupEntries.map(([providerId, options], groupIdx) => (
                        <View
                          testID={`composer.modelGroup.${providerId}`}
                          style={{ gap: 2 }}
                        >
                          {groupIdx > 0 ? <Separator style={{ marginBottom: 4 }} /> : null}
                          <View style={{ flexDirection: "row", alignItems: "flex-start" }}>
                            <View testID={`composer.provider.${providerId}`} accessibilityState={{ selected: selected?.providerId === providerId }}
                              style={{ width: 120, minHeight: 32, justifyContent: "center", paddingLeft: 10,
                                borderRadius: tokens.radius.sm, backgroundColor: selected?.providerId === providerId ? navSelectedFill(scheme) : "transparent" }}>
                              <Text style={{ fontSize: 13, fontWeight: selected?.providerId === providerId ? "600" : "400", numberOfLines: 1, textOverflow: "ellipsis",
                                color: selected?.providerId === providerId ? palette.text : palette.muted }}>
                                {providerDisplayName(providerId, options)}
                              </Text>
                            </View>
                            <View style={{ flex: 1, minWidth: 0, paddingLeft: 6, borderLeftWidth: 1, borderColor: palette.border }}>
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
                                    style={{
                                      width: "100%", height: 32,
                                      justifyContent: "space-between",
                                      backgroundColor: isSelected
                                        ? navSelectedFill(scheme)
                                        : "transparent",
                                    }}
                                  >
                                    <Text
                                      style={{
                                        flex: 1,
                                        fontSize: tokens.typography.meta,
                                        fontWeight: isSelected ? "600" : "400",
                                        color: opt.available ? palette.text : palette.muted,
                                        numberOfLines: 1,
                                        textOverflow: "ellipsis",
                                      }}
                                    >
                                      {opt.label}
                                    </Text>
                                    <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                                      {opt.fast && opt.available ? (
                                        <Badge variant="outline">
                                          {tr("Fast")}
                                        </Badge>
                                      ) : null}
                                      {!opt.available ? (
                                        <Badge
                                          variant="warning"
                                          testID={`composer.modelUnavailable.${opt.providerId}.${opt.modelId}`}
                                        >
                                          {modelUnavailableLabel(opt.reason)}
                                        </Badge>
                                      ) : null}
                                      {isSelected ? (
                                        <View testID={`composer.modelSelected.${opt.providerId}.${opt.modelId}`}>
                                          <Icon
                                            icon={Check}
                                            size={14}
                                            class={iconClassFor(scheme, "default")}
                                          />
                                        </View>
                                      ) : null}
                                    </View>
                                  </Button>
                                );
                              })}
                            </View>
                          </View>
                        </View>
                      ))
                    )}
                  </View>
                </ScrollArea>
              ) : null}

              {/* 推理强度分段条 + Fast 开关（严格服从当前选中模型能力位） */}
              {activeOption?.available && (activeOption.efforts.length > 0 || activeOption.fast) ? (
                <View style={{ gap: tokens.spacing.xs }}>
                  <Separator />
                  {activeOption.efforts.length > 0 ? (
                    <View style={{ gap: 4 }}>
                      <Text
                        style={{
                          fontSize: tokens.typography.micro,
                          fontWeight: "600",
                          color: palette.muted,
                        }}
                      >
                        {tr("Reasoning effort")}
                      </Text>
                      <ToggleGroup
                        testID="composer.effortGroup"
                        variant="outline"
                        value={[currentEffort]}
                        size="xs"
                        disabled={isPending}
                        onChange={(e) => {
                          const val = (e.value?.[0] || "default") as Effort | "default";
                          const tierArg =
                            currentTier === "fast" && activeOption.fast ? "fast" : undefined;
                          props.onSelect(activeOption, val, tierArg);
                        }}
                      >
                        <ToggleGroupItem
                          value="default"
                          testID="composer.effort.default"
                        >
                          {tr("Default")}
                        </ToggleGroupItem>
                        {activeOption.efforts.map((eff) => (
                          <ToggleGroupItem
                            value={eff}
                            testID={`composer.effort.${eff}`}
                          >
                            {effortLabel(eff)}
                          </ToggleGroupItem>
                        ))}
                      </ToggleGroup>
                    </View>
                  ) : null}

                  {activeOption.fast && !props.cold?.() ? (
                    <View
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: tokens.spacing.sm,
                      }}
                    >
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1 }}>
                        <Icon icon={Zap} size={13} class={iconClassFor(scheme, "muted")} />
                        <Text style={{ fontSize: tokens.typography.meta, color: palette.text }}>
                          {tr("Fast service tier")}
                        </Text>
                      </View>
                      <Switch
                        testID="composer.fastSwitch"
                        checked={currentTier === "fast" && activeOption.fast}
                        disabled={!activeOption.fast || isPending}
                        onChange={(e) => {
                          const nextTier: "default" | "fast" = e.checked ? "fast" : "default";
                          const effArg =
                            currentEffort !== "default" &&
                            activeOption.efforts.includes(currentEffort as Effort)
                              ? currentEffort
                              : undefined;
                          props.onSelect(activeOption, effArg, nextTier);
                        }}
                      />
                    </View>
                  ) : null}
                </View>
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
                      {side ? group(tr("Commands")) : null}
                      {side || null}
                      {actions.length ? group(tr("Features")) : null}
                      {actions}
                      {skills.length ? group(tr("Skills")) : null}
                      {skills}
                      {recent.length ? group(tr("Recent conversations")) : null}
                      {recent}
                      {!side && !actions.length && !skills.length && !recent.length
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
 * 纯几何计算上下文圆环弧度（零虚构占位弧、零人为下限、零重叠）：
 * - `idle` / `loading` / `error` / `unavailable` / `unlimited (window <= 0)` / 真实 `0%`：返回 `{ primary: null, reserve: null }`，仅绘制底环轨道；
 * - 真实 `used > 0`：按精确占比 `clamp(used / window, 0, 1)` 从 `-π/2` 顺时针绘制主弧；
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
  const primaryEnd = RING_START_ANGLE + usedFraction * FULL_TURN;
  const primary = {
    startAngle: RING_START_ANGLE,
    endAngle: primaryEnd,
    fraction: usedFraction,
    warning: usedFraction >= 0.85,
  };
  const reserveFraction =
    Number.isFinite(reserve) && reserve > 0
      ? Math.min(Math.max(0, 1 - usedFraction), reserve / win)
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
  return (
    <View
      ref={(node) => {
        props.anchorRef?.(node);
      }}
    >
      {() => {
        const state = props.usage();
        const ready =
          state.kind === "ready" && state.value.kind === "ready" ? state.value : null;
        const pct =
          ready && ready.window > 0
            ? Math.min(100, Math.round((ready.used / ready.window) * 100))
            : null;
        const label =
          state.kind === "loading"
            ? "…"
            : ready
              ? ready.window === 0
                ? `${formatTokenCount(ready.used)} · ∞`
                : `${pct}%`
              : tr("Context");
        const tooltipLabel = ready
          ? tr("Context usage {0}", label)
          : tr("Context usage · Click to inspect");

        return (
          <Button
            variant={props.open() ? "secondary" : "ghost"}
            size="xs"
            iconOnly
            testID="composer.contextMeter"
            disabled={Boolean(props.disabled?.())}
            accessibilityLabel={tr("Context usage {0}", label)}
            tooltip={<Tooltip>{tooltipLabel}</Tooltip>}
            onPress={props.onToggle}
            style={{ width: 28, height: 28, paddingLeft: 0, paddingRight: 0 }}
          >
            <Canvas
              testID="composer.contextRing"
              style={{ width: 18, height: 18 }}
              draw={(cx, size) => drawContextRing(cx, size, colorScheme(), props.usage())}
            />
          </Button>
        );
      }}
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
                <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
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
            </CardContent>
          </Card>
        );

        const anchorNode = props.anchor?.();
        if (!anchorNode) return props.anchor ? null : panel;
        return (
          <Overlay
            anchor={anchorNode}
            placement="top"
            align="center"
            offset={8}
            margin={12}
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
