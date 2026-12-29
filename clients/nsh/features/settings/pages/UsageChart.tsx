import { Icon } from "nsh-icon";
import { Activity, Clock3, Flame, Sparkles, Zap } from "nsh-icon-lucide";
import { Text, View, colorScheme, computed, signal } from "nsh";
import { Bar, Grid, Plot, PlotAxis } from "nsh/base/plot";
import { Button, ToggleGroup, ToggleGroupItem } from "nsh-longbridge";
import type { WorkbenchAnalyticsSummary } from "../../../../gui/packages/client/generated/host-protocol";
import { SettingsGroup, segmentedItemStyle } from "../../../components/settings-kit";
import { tr } from "../../../shared/i18n";
import { iconClassFor } from "../../../ui-kit/design";
import { hairlineTokens, surfacePalette, tokens } from "../../../ui-kit/desktopTokens";
import type { SharedSettingsPageContext } from "./GeneralAndAppearancePages";
import { formatDurationMs } from "./slice5aSupport";
import { buildUsagePlotSeries, usageReadoutDay } from "./usagePlotSeries";

type UsageProps = { ctx: SharedSettingsPageContext; summary: () => WorkbenchAnalyticsSummary | undefined };
const palette = () => surfacePalette(colorScheme());
const { spacing, typography } = tokens;
const count = (n?: number) => n?.toLocaleString("en-US") ?? "—";

function Stat(props: { id: string; icon: string; title: string; value: string; detail?: string }) {
  return (
    <View testID={"settings.usage." + props.id} style={{ flex: 1, minWidth: 124, gap: spacing.xs,
      padding: spacing.md, borderRadius: tokens.radius.sm, backgroundColor: palette().bg,
      borderColor: palette().borderStrong, borderWidth: tokens.border.hairline }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <Icon icon={props.icon} size={14} class={iconClassFor(colorScheme(), "muted")} />
        <Text style={{ fontSize: typography.meta, color: palette().muted }}>{props.title}</Text>
      </View>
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
  const zh = () => props.ctx.locale() === "zh-CN";
  const dayTokens = (day?: string) => count(summary() && day ? summary()!.days[day]?.tokens ?? 0 : undefined);
  return (
    <View style={{ gap: spacing.sm }}>
      <View style={{ flexDirection: "row", gap: spacing.sm }}>
        <Stat id="activeTime" icon={Clock3} title={zh() ? "活跃时长" : "Active time"} value={summary() ? formatDurationMs(summary()!.activeMs, props.ctx.locale()) : "—"} detail={summary() ? (zh() ? `${count(summary()?.activeDays)} 个活跃日` : `${count(summary()?.activeDays)} active days`) : ""} />
        <Stat id="streak" icon={Flame} title={zh() ? "连续使用" : "Current streak"} value={summary() ? (zh() ? `${summary()!.streak} 天` : `${summary()!.streak}d`) : "—"} detail={summary() ? (zh() ? `最长 ${summary()!.longestStreak} 天` : `Longest: ${summary()!.longestStreak}d`) : ""} />
        <Stat id="tokens" icon={Zap} title={copy().totalTokens} value={count(summary()?.tokens)} detail={summary() ? (zh() ? `${count(summary()?.reportedTurns)} 轮` : `${count(summary()?.reportedTurns)} turns`) : ""} />
      </View>
      <View style={{ flexDirection: "row", gap: spacing.sm }}>
        <Stat id="todayTokens" icon={Activity} title={zh() ? "今日 Token" : "Today's tokens"} value={dayTokens(summary()?.today)} detail={summary()?.today ?? ""} />
        <Stat id="yesterdayTokens" icon={Activity} title={zh() ? "昨日 Token" : "Yesterday's tokens"} value={dayTokens(summary()?.yesterday)} detail={summary()?.yesterday ?? ""} />
        <Stat id="skillCalls" icon={Sparkles} title={copy().skillCalls} value={count(summary()?.skillCalls)} detail={summary() ? (zh() ? `${summary()!.skills.length} 个技能` : `${summary()!.skills.length} skills`) : ""} />
      </View>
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

export function usageCeiling(max: number) {
  if (max <= 0) return 1;
  const unit = 10 ** Math.floor(Math.log10(max));
  return ([1, 2, 4, 5, 8, 10].find(n => n * unit >= max) ?? 10) * unit;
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
    if (!day) return props.summary() ? copy().noDayActivity : "—";
    const time = formatDurationMs(Math.round(day.activeMinutes * 60000), props.ctx.locale());
    return `${day.date} — ${count(day.tokens)} tokens, ${time}, ${count(day.skillCalls)} skills`;
  };
  const title = () => ({ tokens: "Tokens", activeMinutes: copy().activeTime, skillCalls: tr("Skills") })[metric()];
  const activeStyle = (selected: boolean) => segmentedItemStyle(selected).style;
  const label = () => ({ color: palette().muted, fontSize: typography.micro });

  return (
    <SettingsGroup title={copy().calendarGroup} testID="settings.usage.calendar">
      <View style={{ gap: spacing.md, padding: spacing.md, borderWidth: hairlineTokens(colorScheme()).width, borderColor: hairlineTokens(colorScheme()).resting, borderRadius: tokens.radius.md, borderCurve: "continuous" }}>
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
              yScale={{ type: "linear", domain: [0, usageCeiling(Math.max(...series().map(day => day[metric()])))] }}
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
          <Button testID="settings.usage.previous" size="sm" style={{ minWidth: 32 }} variant="outline" disabled={index() <= 0}
            accessibilityLabel={copy().previousDay} onPress={() => selected.set(series()[index() - 1].date)}>‹</Button>
          <Text style={{ flex: 1, textAlign: "center", color: palette().text, fontSize: typography.meta }}>{readout()}</Text>
          <Button testID="settings.usage.next" size="sm" style={{ minWidth: 32 }} variant="outline" disabled={index() >= series().length - 1}
            accessibilityLabel={copy().nextDay} onPress={() => selected.set(series()[index() + 1].date)}>›</Button>
        </View>
      </View>
    </SettingsGroup>
  );
}
