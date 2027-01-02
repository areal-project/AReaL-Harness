import { tr } from "../../shared/i18n";
import { Overlay, Text, View, cleanup, colorScheme, effect, signal, untracked, type ViewRef } from "nsh";
import { Icon } from "nsh-icon";
import { Gauge, RefreshCw, X } from "nsh-icon-lucide";
import { Badge, Button, Card, CardContent, Separator, Spinner } from "nsh-longbridge";
import { SUBTLE_POPOVER_TRANSITION, calmNoticeColors, iconClassFor } from "../../ui-kit/design";
import { surfacePalette, tokens } from "../../ui-kit/desktopTokens";
import type { AdvancedSnapshot } from "./advancedController";
import type { turnUsage } from "./advancedProjection";
import { formatDurationMs, formatTokenCount, modelUsageLabel } from "./chatFormat";

function formatSafeInt(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return "—";
  return Math.round(value).toLocaleString("en-US");
}

function formatSafeRate(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return "—";
  return `${value.toFixed(1)} tok/s`;
}

export type TurnUsagePopoverProps = {
  turnId: string;
  providerName?: (id: string) => string | undefined;
  usage: () => ReturnType<typeof turnUsage>;
  session?: () => AdvancedSnapshot["session"];
  sessionReadState?: () => "loading" | "failed" | undefined;
  inherited?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  onReadSessionUsage?: () => void;
};

/**
 * 单轮用量触发器与弹层：
 * - 无有效用量（如进行中或缺失）不捏造占位数字，严格隐藏；
 * - 所有缺测指标渲染可读占位 `—`，绝不输出 `NaN`；
 * - 支持在“本轮”与“会话累计”间切换，切换会话视图时触发 `readUsage()`。
 */
export function TurnUsagePopover(props: TurnUsagePopoverProps) {
  const anchor = signal<ViewRef | undefined>(undefined);
  const open = signal(Boolean(props.defaultOpen));
  const scope = signal<"turn" | "session">("turn");

  const setOpen = (next: boolean) => {
    if (untracked(open) === next) return;
    open.set(next);
    props.onOpenChange?.(next);
  };

  if (props.defaultOpen) {
    props.onOpenChange?.(true);
  }

  effect(() => {
    if (!props.usage() && untracked(open)) {
      setOpen(false);
    }
  });

  cleanup(() => {
    open.set(false);
    props.onOpenChange?.(false);
  });

  const toggleOpen = () => {
    const next = !untracked(open);
    setOpen(next);
    if (next && !props.inherited && scope() === "session") {
      props.onReadSessionUsage?.();
    }
  };

  return (
    <View ref={node => { anchor.set(node); }}>
      {() => {
        const usage = props.usage();
        if (!usage) return null;

        const scheme = colorScheme();
        const palette = surfacePalette(scheme);
        const notice = calmNoticeColors(scheme);
        const isOpen = open();
        const isSession = !props.inherited && scope() === "session";
        const session = props.session?.();
        const sessionState = props.sessionReadState?.();

        const triggerLabel = `${formatTokenCount(usage.totalTokens)} tok`;

        const shownTotal = isSession ? session?.totalTokens : usage.totalTokens;
        const shownInput = isSession ? session?.inputTokens : usage.inputTokens;
        const shownCached = isSession ? session?.cachedInputTokens : usage.cachedInputTokens;
        const shownOutput = isSession ? session?.outputTokens : usage.outputTokens;
        const shownRate = isSession ? session?.tokensPerSecond : usage.tokensPerSecond;
        const shownDuration = isSession
          ? formatDurationMs(session?.generationMs ?? undefined)
          : formatDurationMs(usage.durationMs ?? usage.generationMs ?? undefined);
        const incomplete = isSession ? !session || session.partial : usage.partial;

        return (
          <View style={{ gap: 6 }}>
            <Button
              variant={isOpen ? "secondary" : "ghost"}
              size="xs"
              testID={`chat.usage.trigger.${props.turnId}`}
              labelClass="text-[11px] font-normal text-muted-foreground hover:text-foreground"
              accessible={true}
              role="button"
              accessibilityLabel={tr("Inspect turn usage")}
              accessibilityState={{ expanded: isOpen }}
              onPress={toggleOpen}
            >
              <Icon icon={Gauge} size={13} class={iconClassFor(scheme, "muted")} />
              {triggerLabel}
            </Button>

            {isOpen && anchor() ? (
              <Overlay anchor={anchor()!} placement="top" align="start" offset={6} margin={12}
                class={SUBTLE_POPOVER_TRANSITION}
                onCancel={() => setOpen(false)} onPressOutside={() => setOpen(false)}>
              <Card
                testID={`chat.usage.popover.${props.turnId}`}
                style={{
                  minWidth: 272,
                  maxWidth: 340,
                  backgroundColor: palette.surfaceElevated,
                  borderColor: palette.borderStrong,
                  borderWidth: 1,
                  borderRadius: tokens.radius.md,
                }}
              >
                <CardContent style={{ padding: tokens.spacing.sm, gap: tokens.spacing.sm }}>
                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: tokens.spacing.xs,
                    }}
                  >
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                      <Text
                        style={{
                          fontSize: tokens.typography.meta,
                          fontWeight: "600",
                          color: palette.text,
                        }}
                      >
                        {tr("Usage")}
                      </Text>
                      {props.inherited ? <Badge variant="secondary">{tr("Inherited")}</Badge> : null}
                    </View>
                    <Button
                      variant="ghost"
                      size="xs"
                      iconOnly
                      testID={`chat.usage.close.${props.turnId}`}
                      accessibilityLabel={tr("Close usage details")}
                      onPress={() => setOpen(false)}
                    >
                      <Icon icon={X} size={12} class={iconClassFor(scheme, "muted")} />
                    </Button>
                  </View>

                  {!props.inherited ? (
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                      <Button
                        variant={!isSession ? "secondary" : "ghost"}
                        size="xs"
                        testID={`chat.usage.scope.turn.${props.turnId}`}
                        accessibilityState={{ pressed: !isSession }}
                        onPress={() => scope.set("turn")}
                      >
                        {tr("This turn")}
                      </Button>
                      <Button
                        variant={isSession ? "secondary" : "ghost"}
                        size="xs"
                        testID={`chat.usage.scope.session.${props.turnId}`}
                        accessibilityState={{ pressed: isSession }}
                        onPress={() => {
                          scope.set("session");
                          props.onReadSessionUsage?.();
                        }}
                      >
                        {tr("Session")}
                      </Button>
                    </View>
                  ) : (
                    <Text style={{ fontSize: tokens.typography.micro, color: palette.muted }}>
                      {tr("Frozen read-only usage snapshot from the source thread.")}
                    </Text>
                  )}

                  <Separator />

                  <View style={{ gap: 5 }}>
                    <UsageMetricLine label={tr("Model")} value={modelUsageLabel(usage.model, props.providerName) || "—"} />
                    <UsageMetricLine
                      label={incomplete ? tr("Confirmed tokens") : tr("Total tokens")}
                      value={formatSafeInt(shownTotal)}
                    />
                    <UsageMetricLine label={tr("Input")} value={formatSafeInt(shownInput)} />
                    <UsageMetricLine label={tr("Cached input")} value={formatSafeInt(shownCached)} />
                    <UsageMetricLine label={tr("Output")} value={formatSafeInt(shownOutput)} />
                    <UsageMetricLine label={tr("Duration")} value={shownDuration ?? "—"} />
                    <UsageMetricLine label={tr("Speed")} value={formatSafeRate(shownRate)} />
                  </View>

                  {isSession && sessionState === "loading" ? (
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                      <Spinner size="xs" />
                      <Text style={{ fontSize: tokens.typography.micro, color: palette.muted }}>
                        {tr("Reading session usage…")}
                      </Text>
                    </View>
                  ) : isSession && sessionState === "failed" ? (
                    <View
                      testID={`chat.usage.error.${props.turnId}`}
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 6,
                        paddingLeft: tokens.spacing.xs,
                        paddingRight: tokens.spacing.xs,
                        paddingTop: 4,
                        paddingBottom: 4,
                        borderRadius: tokens.radius.sm,
                        borderWidth: 1,
                        borderColor: notice.border,
                        backgroundColor: notice.bg,
                      }}
                    >
                      <Text style={{ fontSize: tokens.typography.micro, color: notice.text }}>
                        {tr("Could not refresh session usage.")}
                      </Text>
                      {props.onReadSessionUsage ? (
                        <Button
                          variant="ghost"
                          size="xs"
                          testID={`chat.usage.retry.${props.turnId}`}
                          onPress={props.onReadSessionUsage}
                        >
                          <Icon icon={RefreshCw} size={11} class={iconClassFor(scheme, "muted")} />
                          {tr("Retry")}
                        </Button>
                      ) : null}
                    </View>
                  ) : incomplete ? (
                    <Text
                      testID={`chat.usage.partial.${props.turnId}`}
                      style={{ fontSize: tokens.typography.micro, color: palette.muted }}
                    >
                      {tr("Partial measurement — some requests omitted usage statistics.")}
                    </Text>
                  ) : null}
                </CardContent>
              </Card>
              </Overlay>
            ) : null}
          </View>
        );
      }}
    </View>
  );
}

function UsageMetricLine(props: { label: string; value: string }) {
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        gap: tokens.spacing.sm,
      }}
    >
      <Text style={{ fontSize: tokens.typography.micro, color: surfacePalette(colorScheme()).muted }}>
        {props.label}
      </Text>
      <Text
        style={{
          fontSize: tokens.typography.micro,
          fontWeight: "600",
          flexShrink: 1, numberOfLines: 1, textOverflow: "ellipsis",
          color: surfacePalette(colorScheme()).text,
        }}
      >
        {props.value}
      </Text>
    </View>
  );
}
