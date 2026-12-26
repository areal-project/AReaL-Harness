import { View, signal } from "nsh";
import { Button, Select, Switch } from "nsh-longbridge";
import { tokens } from "../../ui-kit/desktopTokens";
import { InlinePathField } from "./InlinePathField";
import { RunStatusBadge } from "./RunStatusBadge";
import { SettingsGroup } from "./SettingsGroup";
import { SettingsNotice } from "./SettingsNotice";
import { SettingsRow } from "./SettingsRow";
import { SettingsShell } from "./SettingsShell";
import { TaskListRow } from "./TaskListRow";
import type { SettingsLocale, SettingsNavItem } from "./types";

export interface SettingsKitGalleryProps {
  locale?: SettingsLocale;
  testID?: string;
}

const GALLERY_NAV: readonly SettingsNavItem[] = [
  { id: "controls", label: "Controls & States", icon: "settings" },
  { id: "notices", label: "Notices & Paths", icon: "info" },
  { id: "tasks", label: "Task Rows & Badges", icon: "activity", badge: "3" },
];

export function SettingsKitGallery(props: SettingsKitGalleryProps) {
  const activeTab = signal("controls");
  const preventSleep = signal(true);
  const worktreeRoot = signal("/workspace/areal-worktrees");
  const mode = signal("autoReview");

  return (
    <SettingsShell
      testID={props.testID ?? "settings-kit.gallery"}
      navItems={GALLERY_NAV}
      activeId={activeTab()}
      onSelect={(id) => activeTab.set(id)}
      header={{
        title: "NSH Settings Kit Gallery",
        subtitle:
          "Multi-state verification surface for normal, disabled, error, long-title, and read-only primitives.",
        trailing: (
          <Button variant="outline" size="sm" testID="gallery.reset" onPress={() => mode.set("autoReview")}>
            Reset demo
          </Button>
        ),
      }}
    >
      <View style={{ gap: tokens.spacing.md }}>
        <SettingsNotice
          testID="gallery.notice.readonly"
          tone="info"
          compact
          title="Read-only paired session"
          message="Write controls stay disabled when the Host grants observe-only permissions."
        />
        <SettingsNotice
          testID="gallery.notice.error"
          tone="error"
          compact
          title="Catalog refresh failed"
          message="Model catalog request timed out. Currently selected default model was preserved."
          action={
            <Button variant="outline" size="xs" testID="gallery.notice.retry" onPress={() => {}}>
              Retry
            </Button>
          }
        />

        <SettingsGroup
          testID="gallery.group.controls"
          title="Atomic Controls & Inline Path"
          subtitle="Official nsh-longbridge controls with semantic tokens and native focus rings."
        >
          <SettingsRow
            testID="gallery.row.normal"
            title="Prevent system sleep while running"
            description="Keep the Mac awake while active turns or scheduled tasks execute."
            control={
              <Switch
                testID="gallery.switch.sleep"
                size="sm"
                checked={preventSleep()}
                accessibilityLabel="Prevent system sleep while running"
                onChange={(e) => preventSleep.set(e.checked)}
              />
            }
          />
          <SettingsRow
            testID="gallery.row.select"
            divider
            title="Default permission policy"
            description="Controls how tool approvals are prompted for new conversations."
            control={
              <Select
                testID="gallery.select.policy"
                size="sm"
                value={mode()}
                items={[
                  { value: "ask", title: "Ask before tools" },
                  { value: "autoReview", title: "Auto-review" },
                  { value: "fullAccess", title: "Full access" },
                ]}
                onChange={(e) => {
                  if (e.value) mode.set(e.value);
                }}
              />
            }
          />
          <SettingsRow
            testID="gallery.row.disabled"
            divider
            disabled
            title="Disabled read-only toggle"
            description="Locked while an earlier write command awaits receipt verification."
            control={
              <Switch
                testID="gallery.switch.disabled"
                size="sm"
                checked={false}
                disabled
                accessibilityLabel="Disabled read-only toggle"
              />
            }
          />
          <SettingsRow
            testID="gallery.row.path"
            divider
            title="Default worktree root"
            description="Folder picker triggers native macOS NSOpenPanel right beside the path field."
            detail={
              <InlinePathField
                testID="gallery.path.worktree"
                value={worktreeRoot()}
                placeholder="/path/to/worktrees"
                browseLabel="Choose…"
                onChange={(next) => worktreeRoot.set(next)}
                onPickFolder={() => {}}
              />
            }
          />
        </SettingsGroup>

        <SettingsGroup
          testID="gallery.group.tasks"
          title="Task Rows & Status Badges"
          subtitle="Full readable titles without premature truncation across all run states."
          action={
            <View style={{ flexDirection: "row", gap: tokens.spacing.xs }}>
              <RunStatusBadge status="running" />
              <RunStatusBadge status="completed" />
              <RunStatusBadge status="failed" />
              <RunStatusBadge status="paused" />
            </View>
          }
        >
          <View
            style={{
              paddingTop: tokens.spacing.md,
              paddingBottom: tokens.spacing.md,
              gap: tokens.spacing.sm,
            }}
          >
            <TaskListRow
              testID="gallery.task.long"
              title="Run nightly regression benchmark across Rust Core, Host protocol contract, and macOS NSH visual matrix without truncating this descriptive task title"
              scheduleText="Daily at 02:30 · Asia/Shanghai"
              workspaceLabel="AReaL-Harness"
              status="running"
              metaText="12 runs · Last 4m ago"
              enabled={true}
              actions={{
                locale: props.locale ?? "en",
                onToggleEnabled: () => {},
                onRunNow: () => {},
                onSelect: () => {},
              }}
            />
            <TaskListRow
              testID="gallery.task.paused"
              title="Audit stale local worktrees and summarize cleanup candidates"
              scheduleText="Weekly Mon 09:00 · Independent"
              workspaceLabel="Independent"
              status="paused"
              metaText="Paused · 4 runs"
              enabled={false}
              actions={{
                locale: props.locale ?? "en",
                toggleDisabled: true,
                runDisabled: true,
                onToggleEnabled: () => {},
                onRunNow: () => {},
                onSelect: () => {},
              }}
            />
          </View>
        </SettingsGroup>
      </View>
    </SettingsShell>
  );
}
