import { Text, View, colorScheme, computed, signal } from "nsh";
import { Bar, Grid, Plot, PlotAxis } from "nsh/base/plot";
import { Button, ToggleGroup, ToggleGroupItem } from "nsh-longbridge";
import type { WorkbenchAnalyticsSummary } from "../../../../gui/packages/client/generated/host-protocol";
import { SettingsGroup } from "../../../components/settings-kit";
import { tr } from "../../../shared/i18n";
import { hairlineTokens, surfacePalette, tokens } from "../../../ui-kit/desktopTokens";
import type { SharedSettingsPageContext } from "./GeneralAndAppearancePages";
import { formatDurationMs } from "./slice5aSupport";
import { buildUsagePlotSeries, usageReadoutDay } from "./usagePlotSeries";

type UsageProps = { ctx: SharedSettingsPageContext; summary: () => WorkbenchAnalyticsSummary | undefined };
const palette = () => surfacePalette(colorScheme());
const { spacing, typography } = tokens;
const count = (n?: number) => n?.toLocaleString("en-US") ?? "—";

function Stat(props: { id: string; title: string; value: string; detail?: string }) {
  return (
    <View testID={"settings.usage." + props.id} style={{ flex: 1, minWidth: 124, gap: spacing.xs,
      padding: spacing.md, borderRadius: tokens.radius.sm, backgroundColor: palette().bg,
      borderColor: palette().borderStrong, borderWidth: tokens.border.hairline }}>
      <Text style={{ fontSize: typography.meta, color: palette().muted }}>{props.title}</Text>
      <Text style={{ fontSize: typography.title, fontWeight: "600", color: palette().text }}>{props.value}</Text>
      <If when={!!props.detail}>
        <Text style={{ fontSize: typography.micro, color: palette().muted }}>{props.detail}</Text>
      </If>
    </View>
  );
}

export function UsageStats(props: UsageProps) {
  const summary = props.summary;
  const copy = () => props.ctx.copy().usage;
  const today = () => summary()?.days[summary()!.today];
  const tokenDetail = () => {
    const s = summary();
    if (!s?.today) return "";
    const tokens = today()?.tokens ?? 0;
    if (!s.yesterday) return copy().today + " · " + count(tokens);
    const delta = tokens - (s.days[s.yesterday]?.tokens ?? 0);
    const separator = props.ctx.locale() === "zh-CN" ? "" : " ";
    return (delta > 0 ? "+" : "") + count(delta) + separator + copy().vsYesterday;
  };
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: spacing.sm, paddingVertical: spacing.md }}>
      <Stat id="tokens" title={copy().totalTokens} value={count(summary()?.tokens)}
        detail={tokenDetail()} />
      <Stat id="activeTime" title={copy().activeTime}
        value={summary() ? formatDurationMs(summary()!.activeMs, props.ctx.locale()) : "—"}
        detail={summary() ? copy().activeDays + " · " + count(summary()?.activeDays) : ""} />
      <Stat id="streak" title={tr("Turns")} value={count(summary()?.reportedTurns)}
        detail={summary() ? copy().streak + " · " + summary()!.streak + " / " + summary()!.longestStreak : ""} />
      <Stat id="skillCalls" title={copy().skillCalls} value={count(summary()?.skillCalls)}
        detail={summary()?.today ? copy().today + " · " + count(today()?.skillCalls ?? 0) : ""} />
    </View>
  );
}

type Metric = "tokens" | "activeMinutes" | "skillCalls";

function axisLabel(n: number) {
  for (const [divisor, unit] of [[1e9, "B"], [1e6, "M"], [1e3, "k"]] as const) {
    if (n >= divisor) return Number((n / divisor).toFixed(1)) + unit;
  }
  return String(Number(n.toPrecision(3)));
}

export function UsageChart(props: UsageProps) {
  const copy = () => props.ctx.copy().usage;
  const metric = signal<Metric>("tokens");
  const range = signal<14 | 30>(14);
  const series = computed(() => buildUsagePlotSeries(props.summary(), range()));
  const xFormat = computed(() => {
    const rows = series();
    return (i: number) => rows[Math.round(i)]?.label ?? "";
  });
  const selected = signal("");
  const hovered = signal<number | null>(null);
  const index = () => {
    const i = series().findIndex(day => day.date === selected());
    return i < 0 ? series().length - 1 : i;
  };
  const readout = () => {
    const day = usageReadoutDay(series(), hovered(), index());
    if (!day) return copy().noDayActivity;
    const time = formatDurationMs(Math.round(day.activeMinutes * 60000), props.ctx.locale());
    return [tr("{0} · {1} tokens", day.date, count(day.tokens)), time, tr("{0} skills", count(day.skillCalls))].join(" · ");
  };
  const title = () => ({ tokens: "Tokens", activeMinutes: copy().activeTime, skillCalls: tr("Skills") })[metric()];
  const activeStyle = (selected: boolean) => selected ? { backgroundColor: palette().userBubble } : {};
  const label = () => ({ color: palette().muted, fontSize: typography.micro });

  return (
    <SettingsGroup title={copy().calendarGroup} testID="settings.usage.calendar">
      <View style={{ gap: spacing.md, paddingVertical: spacing.md }}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between", gap: spacing.sm }}>
          <ToggleGroup size="xs" variant="outline" role="radiogroup" value={[metric()]} onChange={e => {
            const key = e.value[0];
            if (key === "tokens" || key === "activeMinutes" || key === "skillCalls") metric.set(key);
          }}>
            <ToggleGroupItem testID="settings.usage.metric.tokens" value="tokens"
              style={activeStyle(metric() === "tokens")}>Tokens</ToggleGroupItem>
            <ToggleGroupItem testID="settings.usage.metric.activeMinutes" value="activeMinutes"
              style={activeStyle(metric() === "activeMinutes")}>{copy().activeTime}</ToggleGroupItem>
            <ToggleGroupItem testID="settings.usage.metric.skillCalls" value="skillCalls"
              style={activeStyle(metric() === "skillCalls")}>{tr("Skills")}</ToggleGroupItem>
          </ToggleGroup>
          <ToggleGroup size="xs" variant="outline" role="radiogroup" value={[String(range())]} onChange={e => {
            const days = Number(e.value[0]);
            if (days === 14 || days === 30) {
              hovered.set(null);
              range.set(days);
            }
          }}>
            <ToggleGroupItem testID="settings.usage.range.14" value="14"
              style={activeStyle(range() === 14)}>14d</ToggleGroupItem>
            <ToggleGroupItem testID="settings.usage.range.30" value="30"
              style={activeStyle(range() === 30)}>30d</ToggleGroupItem>
          </ToggleGroup>
        </View>
        <If when={series().length > 0}>
          <View style={{ height: 170, paddingLeft: 48, paddingRight: spacing.sm, paddingTop: spacing.sm, paddingBottom: spacing.xl }}>
            <Plot testID="settings.usage.plot" style={{ flex: 1 }} data={series()} y={metric()}
              xScale={{ type: "band", paddingInner: 0.28, paddingOuter: 0.1 }}
              accessibilityLabel={title() + " · " + range() + "d"} accessibilityValue={{ text: readout() }}
              onHoverChange={e => hovered.set(e.index)}>
              <Grid ticks={4} style={{ stroke: hairlineTokens(colorScheme()).resting }} />
              <PlotAxis placement="left" ticks={4} format={metric() === "activeMinutes" ? value => axisLabel(value) + "m" : axisLabel}
                labelStyle={{ ...label(), paddingRight: spacing.sm }} />
              <PlotAxis placement="bottom" ticks={6} format={xFormat()}
                labelStyle={{ ...label(), paddingTop: spacing.xs }} />
              <Bar value={metric()} cornerRadii={{ topLeft: 3, topRight: 3 }} inactiveOpacity={0.5}
                style={{ fill: palette().focusBorder }} />
            </Plot>
          </View>
        </If>
        <View testID="settings.usage.dayDetail" style={{ flexDirection: "row", alignItems: "center", gap: spacing.sm }}>
          <Button testID="settings.usage.previous" size="xs" variant="outline" disabled={index() <= 0}
            accessibilityLabel={copy().previousDay} onPress={() => selected.set(series()[index() - 1].date)}>‹</Button>
          <Text style={{ flex: 1, textAlign: "center", color: palette().text, fontSize: typography.meta }}>{readout()}</Text>
          <Button testID="settings.usage.next" size="xs" variant="outline" disabled={index() >= series().length - 1}
            accessibilityLabel={copy().nextDay} onPress={() => selected.set(series()[index() + 1].date)}>›</Button>
        </View>
      </View>
    </SettingsGroup>
  );
}
