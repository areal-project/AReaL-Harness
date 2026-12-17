import { TitleTooltip } from "@areal/ui";
import { Input } from "@areal/ui";
import { ChevronDown, Cpu, Zap } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { useI18n } from "./i18n/IntlProvider.js";
import { useOpenSettings } from "./settings/openSettingsContext.js";
import { MenuSelectedIcon } from "./interfaceIcons.js";
import { Button } from "./components/ui/button.js";
import { Popover, PopoverContent, PopoverTrigger } from "./components/ui/popover.js";
import { Tooltip, TooltipContent, TooltipTrigger } from "./components/ui/tooltip.js";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "./components/ui/tabs.js";
import { defaultReasoningEfforts, sortReasoningEfforts } from "./lib/draftModelSelection.js";

const modelIcon = (
  <Cpu
    aria-hidden="true"
    className="hidden size-3.5 group-data-[composer-model-icon]/toolbar:block"
  />
);

const effortMessages = {
  none: "chat.composer.effort.none",
  minimal: "chat.composer.effort.minimal",
  low: "chat.composer.effort.low",
  medium: "chat.composer.effort.medium",
  high: "chat.composer.effort.high",
  xhigh: "chat.composer.effort.xhigh",
  max: "chat.composer.effort.max",
} as const;
export interface ComposerModelOption {
  value: string;
  label: string;
  providerId?: string;
  providerName?: string;
  efforts?: readonly string[];
  reasoning?: boolean;
  effortsKnown?: boolean;
  unavailableReason?: string;
  historical?: boolean;
}
export { composerModelOption } from "./lib/draftModelSelection.js";

/**
 * 仅当焦点仍在关闭中的触发器、弹层内或已退回 body 时才归还给输入框；
 * 若用户已在退场动画结束前点中其他控件（如工作区弹窗触发器），不得抢回焦点。
 */
export function shouldRestoreComposerFocus(
  trigger: Node | null | undefined,
  content: Node | null | undefined,
  active: Element | null = typeof document === "undefined" ? null : document.activeElement,
): boolean {
  if (
    !active ||
    (typeof document !== "undefined" &&
      (active === document.body || active === document.documentElement))
  )
    return true;
  if (trigger?.contains(active)) return true;
  if (content?.contains(active)) return true;
  return false;
}

export function resolveEffortSliderIndex({
  pointerIndex,
  committedEffort,
  modelValue,
  efforts,
  confirmedIndex,
}: {
  pointerIndex: number | null;
  committedEffort: { model: string; effort: string } | null;
  modelValue: string;
  efforts: readonly string[];
  confirmedIndex: number;
}): number {
  if (pointerIndex !== null) return pointerIndex;
  if (committedEffort && committedEffort.model === modelValue) {
    const resolved = efforts.indexOf(committedEffort.effort);
    if (resolved >= 0) return resolved;
  }
  return confirmedIndex;
}

export function shouldClearCommittedEffort({
  committedEffort,
  modelValue,
  selectedEffort,
  efforts,
  committing,
  pending,
}: {
  committedEffort: { model: string; effort: string } | null;
  modelValue: string;
  selectedEffort: string | undefined;
  efforts: readonly string[];
  committing: boolean;
  pending: boolean;
}): boolean {
  if (!committedEffort) return false;
  return (
    committedEffort.model !== modelValue ||
    selectedEffort === committedEffort.effort ||
    !efforts.includes(committedEffort.effort) ||
    (!committing && !pending)
  );
}

export function ComposerModelMenu({
  options,
  value,
  disabled,
  pending = false,
  effort,
  serviceTier,
  onServiceTierChange,
  onEffortChange,
  onChange,
  onClose,
}: {
  options: ComposerModelOption[];
  value: string;
  disabled?: boolean;
  pending?: boolean;
  effort?: string;
  serviceTier?: string;
  onServiceTierChange?: (value: "fast" | "default") => void | Promise<void>;
  onEffortChange?: (value: string) => void | Promise<void>;
  onChange: (value: string) => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const openSettings = useOpenSettings();
  const unspecified = t("chat.composer.effortUnspecified");
  const [modelOpen, setModelOpen] = useState(false);
  const [effortOpen, setEffortOpen] = useState(false);
  const [provider, setProvider] = useState("");
  const radioName = useId();
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);
  const [sliderFocused, setSliderFocused] = useState(false);
  const [pointerIndex, setPointerIndex] = useState<number | null>(null);
  const [committedEffort, setCommittedEffort] = useState<{
    model: string;
    effort: string;
  } | null>(null);
  const [committing, setCommitting] = useState(false);
  const pointerActive = useRef(false);
  const modelTriggerRef = useRef<HTMLButtonElement | null>(null);
  const modelMenuRef = useRef<HTMLDivElement | null>(null);
  const effortTriggerRef = useRef<HTMLButtonElement | null>(null);
  const effortMenuRef = useRef<HTMLDivElement | null>(null);
  const availableOptions = options.filter(
    (option) => !option.unavailableReason && !option.historical,
  );
  const unavailableOptions = options.filter(
    (option) => option.unavailableReason && !option.historical,
  );
  const providers = new Map<string, ComposerModelOption[]>();
  for (const option of availableOptions) {
    const providerId = option.providerId ?? "";
    const group = providers.get(providerId) ?? [];
    group.push(option);
    providers.set(providerId, group);
  }
  const unavailableGroups = new Map<string, ComposerModelOption[]>();
  for (const option of unavailableOptions) {
    const key = JSON.stringify([option.providerId, option.providerName, option.unavailableReason]);
    const group = unavailableGroups.get(key) ?? [];
    group.push(option);
    unavailableGroups.set(key, group);
  }
  const model = options.find((option) => option.value === value);
  const label = model?.label ?? t("chat.composer.chooseModel");
  const identityLabel = model?.providerId
    ? `${label} · ${model.providerName || model.providerId}`
    : label;
  const fast = serviceTier === "fast";
  const fastAction = t(fast ? "chat.composer.disableFast" : "chat.composer.enableFast");
  const efforts =
    model?.reasoning === false
      ? []
      : model?.effortsKnown || model?.efforts?.length
        ? sortReasoningEfforts(model.efforts ?? [])
        : defaultReasoningEfforts;
  const selectedEffort = effort && effort !== "default" ? effort : undefined;
  const index = efforts.findIndex((item) => item === selectedEffort);
  const busy = pending || committing;
  const sliderIndex = resolveEffortSliderIndex({
    pointerIndex,
    committedEffort,
    modelValue: value,
    efforts,
    confirmedIndex: index,
  });
  useEffect(() => {
    if (
      shouldClearCommittedEffort({
        committedEffort,
        modelValue: value,
        selectedEffort,
        efforts,
        committing,
        pending,
      })
    )
      setCommittedEffort(null);
  }, [committedEffort, value, selectedEffort, efforts, committing, pending]);
  const effortName = (item: string) => {
    return Object.hasOwn(effortMessages, item)
      ? t(effortMessages[item as keyof typeof effortMessages])
      : item;
  };
  const activeProvider = providers.has(provider) ? provider : (providers.keys().next().value ?? "");
  const commitEffort = async (next: number) => {
    const nextEffort = efforts[next];
    if (disabled || busy || !onEffortChange || !nextEffort) return;
    // 在 RPC 回执与配置投影到达之间按强度值保留目标位置，避免回弹旧档或档位列表刷新错位。
    setCommittedEffort({ model: value, effort: nextEffort });
    setPointerIndex(null);
    setCommitting(true);
    try {
      await onEffortChange(nextEffort);
    } catch {
      setCommittedEffort(null);
    } finally {
      setCommitting(false);
    }
  };
  const commitServiceDefault = async () => {
    if (disabled || busy || !onEffortChange) return;
    setCommittedEffort(null);
    setPointerIndex(null);
    setCommitting(true);
    try {
      await onEffortChange("default");
    } catch {
      // 错误由宿主配置回调展示；此处仅结束本地提交态。
    } finally {
      setCommitting(false);
    }
  };
  const feedbackIndex = Math.min(
    hoveredIndex ?? (sliderFocused ? sliderIndex : -1),
    efforts.length - 1,
  );
  const effortLabel =
    effort === "default"
      ? t("chat.composer.serviceDefault")
      : selectedEffort
        ? effortName(selectedEffort)
        : unspecified;
  const modelLabel = identityLabel;
  const emptyGuidance = `${model ? `${modelLabel}. ` : ""}${t("chat.composer.noModelsGuidance")}`;
  // 原生滑块拇指在半径内缩的两个端点之间移动。
  const sliderPosition = (step: number) => {
    const fraction = Math.max(0, step) / Math.max(1, efforts.length - 1);
    return `calc(${fraction * 100}% + ${14 - fraction * 28}px)`;
  };
  const modelOptions = (models: ComposerModelOption[]) => (
    <div role="radiogroup" aria-label={t("chat.composer.models")}>
      {models.map((option) => (
        <div className="flex items-center" key={option.value} data-model-value={option.value}>
          <label className="composer-model-option">
            <Input
              unstyled
              data-slot={undefined}
              type="radio"
              name={radioName}
              value={option.value}
              checked={value === option.value}
              disabled={disabled || busy}
              onClick={() => {
                if (option.value === value) {
                  onChange(option.value);
                  setModelOpen(false);
                }
              }}
              onChange={() => {
                onChange(option.value);
                setModelOpen(false);
              }}
            />
            <span className="composer-model-option-text">{option.label}</span>
            {value === option.value && <MenuSelectedIcon size={16} aria-hidden="true" />}
          </label>
        </div>
      ))}
    </div>
  );
  if (!availableOptions.length && !unavailableOptions.length && !model)
    return openSettings ? (
      <Button
        type="button"
        variant="ghost-subtle"
        size="none"
        data-composer-model
        className="h-control-sm min-w-0 w-(--composer-model-max-width) group-data-[composer-model-icon]/toolbar:w-7 max-w-40"
        aria-label={emptyGuidance}
        onClick={() => openSettings("providers")}
      >
        <span className="inline-flex min-w-0 items-center justify-center px-2 group-data-[composer-model-icon]/toolbar:px-0">
          {modelIcon}
          <span
            className="truncate group-data-[composer-model-icon]/toolbar:hidden"
            aria-label={emptyGuidance}
          >
            {t("chat.composer.noModels")}
          </span>
        </span>
      </Button>
    ) : (
      <TitleTooltip title={emptyGuidance}>
        <span
          className="composer-model-trigger composer-model-empty text-foreground-subtle text-ui-sm"
          aria-label={emptyGuidance}
        >
          {t("chat.composer.noModels")}
        </span>
      </TitleTooltip>
    );
  const chooseModelLabel = t("chat.composer.chooseModel");
  const characters = Array.from(label);
  const showSuffix = characters.length > 12;
  const modelTriggerAriaLabel =
    label === chooseModelLabel ? chooseModelLabel : `${chooseModelLabel} · ${label}`;
  const effortDisplayLabel = fast ? `Fast · ${effortLabel}` : effortLabel;
  const effortTriggerAriaLabel = `${t("chat.composer.chooseEffort")} · ${effortDisplayLabel}`;
  return (
    <div className="composer-model-controls">
      <Popover
        open={modelOpen}
        onOpenChange={(next) => {
          if (next && busy) return;
          setModelOpen(next);
          if (next) {
            setEffortOpen(false);
            setProvider(
              availableOptions.some((option) => option.providerId === model?.providerId)
                ? (model?.providerId ?? "")
                : (availableOptions[0]?.providerId ?? ""),
            );
          }
        }}
      >
        <PopoverTrigger
          render={
            <Button
              ref={modelTriggerRef}
              type="button"
              variant="ghost"
              aria-label={modelTriggerAriaLabel}
              title={modelLabel}
              disabled={disabled}
              aria-disabled={busy || undefined}
              aria-busy={busy || undefined}
              size="none"
              data-composer-model
              className={`h-control min-w-0 w-(--composer-model-max-width) group-data-[composer-model-icon]/toolbar:w-7 max-w-36 ${fast ? "@md/composer:max-w-55 @2xl/composer:max-w-85" : "@md/composer:max-w-55 @xl/composer:max-w-68 @2xl/composer:max-w-85"}`}
              data-testid="composer-model-trigger"
            />
          }
        >
          <span className="inline-flex min-w-0 items-center justify-center gap-1 px-2 group-data-[composer-model-icon]/toolbar:px-0">
            {modelIcon}
            <span className="composer-model-name flex min-w-0 flex-1 font-medium text-foreground group-data-[composer-model-icon]/toolbar:hidden">
              <span className="truncate">
                {showSuffix ? characters.slice(0, -6).join("") : label}
              </span>
              {showSuffix && <span className="shrink-0">{characters.slice(-6).join("")}</span>}
            </span>
            <ChevronDown
              size={13}
              className="size-3.5 shrink-0 text-foreground-subtle group-data-[composer-model-icon]/toolbar:hidden"
              aria-hidden="true"
            />
          </span>
        </PopoverTrigger>
        <PopoverContent
          aria-label={t("chat.composer.chooseModel")}
          variant="flush"
          side="top"
          align="end"
          sideOffset={8}
          finalFocus={() => {
            if (
              !effortOpen &&
              shouldRestoreComposerFocus(modelTriggerRef.current, modelMenuRef.current)
            )
              onClose();
            return false;
          }}
        >
          <div ref={modelMenuRef} className="composer-model-menu">
            {providers.size ? (
              <Tabs
                orientation="vertical"
                value={activeProvider}
                onValueChange={(next) => setProvider(String(next))}
                className="min-w-0 gap-(--spacing-inline)"
              >
                <div className="min-w-0 w-2/5 shrink-0 max-h-[min(360px,60dvh)] overflow-y-auto border-r border-border pr-2">
                  <TabsList
                    variant="line"
                    aria-label={t("chat.composer.providers")}
                    className="w-full"
                  >
                    {[...providers].map(([providerId, models]) => (
                      <TabsTrigger
                        key={providerId}
                        value={providerId}
                        disabled={disabled || busy}
                        className="min-h-control-lg flex-none"
                      >
                        <span className="whitespace-normal wrap-anywhere text-left">
                          {models[0]?.providerName ||
                            providerId ||
                            t("chat.composer.serviceDefault")}
                        </span>
                      </TabsTrigger>
                    ))}
                  </TabsList>
                </div>
                <div className="composer-model-list min-w-0 flex-1">
                  {[...providers].map(([providerId, models]) => (
                    <TabsContent key={providerId} value={providerId}>
                      {modelOptions(models)}
                    </TabsContent>
                  ))}
                </div>
              </Tabs>
            ) : unavailableOptions.length ? (
              <div className="composer-model-unavailable">
                <div className="composer-model-unavailable-groups">
                  {[...unavailableGroups].map(([key, models]) => (
                    <section key={key} className="composer-model-unavailable-group">
                      <div className="composer-model-unavailable-provider">
                        {models[0].providerName || models[0].providerId}
                      </div>
                      <p className="composer-model-source">{models[0].unavailableReason}</p>
                      <ul>
                        {models.map((option) => (
                          <li key={option.value} aria-disabled="true">
                            {option.label}
                          </li>
                        ))}
                      </ul>
                    </section>
                  ))}
                </div>
                {openSettings && (
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    aria-label={t("chat.composer.configureModels")}
                    onClick={() => {
                      setModelOpen(false);
                      openSettings("providers");
                    }}
                  >
                    {t("chat.composer.configureModels")}
                  </Button>
                )}
              </div>
            ) : (
              <p className="composer-effort-unavailable">{t("chat.composer.noModelsGuidance")}</p>
            )}
          </div>
        </PopoverContent>
      </Popover>
      {model && onEffortChange && (
        <Popover
          open={effortOpen}
          onOpenChange={(next) => {
            if (next && busy) return;
            setEffortOpen(next);
            setHoveredIndex(null);
            setSliderFocused(false);
            setPointerIndex(null);
            pointerActive.current = false;
            if (next) setModelOpen(false);
          }}
        >
          <PopoverTrigger
            render={
              <Button
                ref={effortTriggerRef}
                type="button"
                variant="ghost-subtle"
                aria-label={effortTriggerAriaLabel}
                title={effortDisplayLabel}
                disabled={disabled}
                aria-disabled={busy || undefined}
                aria-busy={busy || undefined}
                className={
                  fast
                    ? "min-w-16 @md/composer:min-w-37 max-w-55 shrink-0 gap-1"
                    : "min-w-16 @md/composer:min-w-23 max-w-55 shrink-0 gap-1"
                }
              />
            }
          >
            <span className="inline-flex min-w-0 flex-1 items-center justify-end gap-1">
              {fast && <Zap size={14} className="composer-fast-indicator" aria-hidden="true" />}
              <span className="truncate font-normal text-foreground-subtle">
                {effortDisplayLabel}
              </span>
              <ChevronDown
                size={14}
                className="shrink-0 text-foreground-subtle"
                aria-hidden="true"
              />
            </span>
          </PopoverTrigger>
          <PopoverContent
            aria-label={t("chat.composer.chooseEffort")}
            variant="flush"
            side="top"
            align="end"
            sideOffset={8}
            finalFocus={() => {
              if (
                !modelOpen &&
                shouldRestoreComposerFocus(effortTriggerRef.current, effortMenuRef.current)
              )
                onClose();
              return false;
            }}
          >
            <div ref={effortMenuRef} className="composer-effort-menu relative flex flex-col">
              {onServiceTierChange && (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        type="button"
                        variant="ghost-subtle"
                        size="icon"
                        active={fast}
                        className="absolute top-(--spacing-inline) left-(--spacing-inline)"
                        aria-label={fastAction}
                        aria-pressed={fast}
                        aria-disabled={busy || undefined}
                        disabled={disabled}
                        onClick={() => {
                          if (!busy) void onServiceTierChange(fast ? "default" : "fast");
                        }}
                      />
                    }
                  >
                    <Zap
                      size={16}
                      className={fast ? "composer-fast-indicator" : undefined}
                      aria-hidden="true"
                    />
                  </TooltipTrigger>
                  <TooltipContent role="tooltip" sideOffset={8}>
                    {fastAction}
                  </TooltipContent>
                </Tooltip>
              )}
              <div
                className="composer-effort-center"
                data-fast-toggle={onServiceTierChange ? "true" : undefined}
              >
                <strong>{effortLabel}</strong>
                <div className="composer-model-source">{identityLabel}</div>
              </div>
              {efforts.length > 0 && (
                <div
                  className="composer-slider-shell"
                  role="group"
                  aria-label={t("chat.composer.chooseEffort")}
                >
                  <div className="composer-slider-track" aria-hidden="true">
                    {sliderIndex >= 0 && <div style={{ width: sliderPosition(sliderIndex) }} />}
                    {efforts.map((item, i) => (
                      <i
                        key={item}
                        data-selected={sliderIndex >= i}
                        style={{ left: sliderPosition(i) }}
                      />
                    ))}
                  </div>
                  {index >= 0 ? (
                    <Tooltip open={feedbackIndex >= 0}>
                      <TooltipTrigger
                        render={
                          <Input
                            unstyled
                            data-slot={undefined}
                            type="range"
                            disabled={disabled}
                            aria-disabled={busy || undefined}
                            onKeyDown={(event) => {
                              if (
                                busy &&
                                [
                                  "ArrowLeft",
                                  "ArrowRight",
                                  "ArrowUp",
                                  "ArrowDown",
                                  "Home",
                                  "End",
                                  "PageUp",
                                  "PageDown",
                                ].includes(event.key)
                              )
                                event.preventDefault();
                            }}
                            aria-label={t("chat.composer.chooseEffort")}
                            aria-valuetext={effortName(efforts[sliderIndex])}
                            min={0}
                            max={efforts.length - 1}
                            step={1}
                            value={sliderIndex}
                            onFocus={() => setSliderFocused(true)}
                            onBlur={() => {
                              setSliderFocused(false);
                              setHoveredIndex(null);
                              setPointerIndex(null);
                              pointerActive.current = false;
                            }}
                            onPointerDown={(event) => {
                              if (busy) {
                                event.preventDefault();
                                return;
                              }
                              pointerActive.current = true;
                              setPointerIndex(sliderIndex >= 0 ? sliderIndex : index);
                              event.currentTarget.setPointerCapture(event.pointerId);
                            }}
                            onPointerUp={(event) => {
                              if (!pointerActive.current) return;
                              pointerActive.current = false;
                              const next = Number(event.currentTarget.value);
                              if (next !== index) void commitEffort(next);
                              else setPointerIndex(null);
                            }}
                            onPointerCancel={() => {
                              pointerActive.current = false;
                              setPointerIndex(null);
                              setHoveredIndex(null);
                            }}
                            onLostPointerCapture={() => {
                              if (pointerActive.current) {
                                pointerActive.current = false;
                                setPointerIndex(null);
                              }
                            }}
                            onPointerMove={(event) => {
                              const bounds = event.currentTarget.getBoundingClientRect();
                              const fraction =
                                (event.clientX - bounds.left - 14) / Math.max(1, bounds.width - 28);
                              setHoveredIndex(
                                Math.round(
                                  Math.max(0, Math.min(1, fraction)) * (efforts.length - 1),
                                ),
                              );
                            }}
                            onPointerLeave={() => setHoveredIndex(null)}
                            onChange={(event) => {
                              if (busy) return;
                              const next = Number(event.target.value);
                              if (pointerActive.current) {
                                setHoveredIndex(next);
                                setPointerIndex(next);
                              } else {
                                // 键盘变更不写入静态悬停索引，让提示始终跟随按值解析的 sliderIndex。
                                setHoveredIndex(null);
                                void commitEffort(next);
                              }
                            }}
                          />
                        }
                      />
                      <TooltipContent role="tooltip" sideOffset={8}>
                        {effortName(efforts[feedbackIndex])}
                      </TooltipContent>
                    </Tooltip>
                  ) : (
                    efforts.map((item, i) => (
                      <div
                        key={item}
                        className="composer-slider-option-slot absolute top-0 -translate-x-1/2"
                        style={{ left: sliderPosition(i) }}
                      >
                        <Tooltip>
                          <TooltipTrigger
                            render={
                              <Button
                                type="button"
                                disabled={disabled}
                                aria-disabled={busy || undefined}
                                variant="ghost"
                                size="icon"
                                shape="pill"
                                aria-label={effortName(item)}
                                aria-pressed={false}
                                onClick={() => {
                                  void commitEffort(i);
                                }}
                              />
                            }
                          />
                          <TooltipContent role="tooltip" sideOffset={8}>
                            {effortName(item)}
                          </TooltipContent>
                        </Tooltip>
                      </div>
                    ))
                  )}
                </div>
              )}
              <Button
                type="button"
                variant="ghost"
                disabled={disabled}
                aria-disabled={busy || undefined}
                aria-pressed={effort === "default"}
                onClick={() => {
                  void commitServiceDefault();
                }}
              >
                {t("chat.composer.serviceDefault")}
              </Button>
            </div>
          </PopoverContent>
        </Popover>
      )}
    </div>
  );
}
