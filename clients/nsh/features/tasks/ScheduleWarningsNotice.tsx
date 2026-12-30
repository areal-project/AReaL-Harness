import { Text, View, colorScheme, signal } from "nsh";
import { Icon } from "nsh-icon";
import { ChevronDown, ChevronUp } from "nsh-icon-lucide";
import { Button } from "nsh-longbridge";
import type {
  ScheduleProjectRef,
  ScheduleWarningRecord,
} from "../../../client-ts/src/schedules/index.ts";
import type { SettingsLocale } from "../../components/settings-kit/types";
import { iconClassFor } from "../../ui-kit/design";
import {
  formatLocalizedWarningReason,
  resolveProjectName,
  schedulesCopy,
} from "./schedulesCopy";

export type ScheduleWarningsNoticeProps = {
  warnings: readonly ScheduleWarningRecord[];
  projects: readonly ScheduleProjectRef[];
  locale: SettingsLocale;
  testID?: string;
};

/** 折叠式项目调度配置告警栏（● N 个项目配置需检查 ⌄），对齐 Electron ScheduleWarningsNotice。 */
export function ScheduleWarningsNotice(props: ScheduleWarningsNoticeProps) {
  const expanded = signal(false);

  return (
    <>
      {() => {
        if (!props.warnings.length) return null;
        const copy = schedulesCopy(props.locale);
        const summary = copy.warningsSummary(props.warnings.length);
        const scheme = colorScheme();
        const isOpen = expanded();

        return (
          <View
            testID={props.testID ?? "tasks.warnings.notice"}
            class="w-full rounded-lg border border-border bg-surface overflow-hidden"
          >
            <Button
              variant="ghost"
              size="sm"
              expandable
              expanded={isOpen}
              testID="tasks.warnings.toggle"
              accessibilityLabel={summary}
              class="w-full justify-between px-3 py-2 rounded-none"
              onPress={() => expanded.set(!isOpen)}
            >
              <View class="flex-1 flex-row items-center justify-between gap-2">
                <View class="flex-row items-center gap-2 min-w-0 flex-1">
                  <View class="size-2 rounded-full bg-warning shrink-0" />
                  <Text class="text-[13px] text-foreground truncate">{summary}</Text>
                </View>
                <Icon
                  icon={isOpen ? ChevronUp : ChevronDown}
                  size={14}
                  class={iconClassFor(scheme, "muted")}
                />
              </View>
            </Button>
            {isOpen ? (
              <View
                testID="tasks.warnings.list"
                class="flex-col gap-1.5 px-3 pb-2.5 pt-1 border-t border-border"
              >
                {props.warnings.map((warning, idx) => {
                  const projectName = resolveProjectName(warning.projectId, props.projects);
                  const reasonText = formatLocalizedWarningReason(warning.reason, props.locale);
                  return (
                    <View
                      testID={`tasks.warnings.item.${warning.projectId}`}
                      class="flex-row items-center justify-between gap-3 py-0.5"
                    >
                      <Text class="text-[12.5px] font-medium text-foreground shrink-0">
                        {projectName}
                      </Text>
                      <Text class="text-[12.5px] text-muted-foreground flex-1 text-right truncate">
                        {reasonText}
                      </Text>
                    </View>
                  );
                })}
              </View>
            ) : null}
          </View>
        );
      }}
    </>
  );
}
