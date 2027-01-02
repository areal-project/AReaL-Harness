import { Text, View, colorScheme } from "nsh";
import { Icon } from "nsh-icon";
import { Badge, Button, Spinner } from "nsh-longbridge";
import type {
  WorkbenchProviderConfig,
  WorkbenchProviderStatus,
} from "../../../../client-ts/generated/host-protocol";
import { statusText, tr } from "../../../shared/i18n";
import { iconClassFor } from "../../../ui-kit/design";
import type { SharedSettingsPageContext } from "./GeneralAndAppearancePages";

export type ProviderSemanticStatus = "ready" | "needs_key" | "error" | "off" | "checking";

export interface SemanticStatusInfo {
  kind: ProviderSemanticStatus;
  label: string;
  errorDetail?: string;
}

export function resolveProviderStatus(
  provider: WorkbenchProviderConfig,
  status: WorkbenchProviderStatus | null,
  opts: { probing?: boolean; saving?: boolean; locale?: SharedSettingsPageContext["locale"] } = {},
): SemanticStatusInfo {
  const zh = opts.locale?.() === "zh-CN";
  if (opts.probing || opts.saving) {
    return { kind: "checking", label: tr("Checking…") };
  }
  const credState = status?.credentialStates?.[provider.id];
  if (credState === "checking") {
    return { kind: "checking", label: tr("Checking…") };
  }
  if (provider.enabled === false) {
    return { kind: "off", label: zh ? "已停用" : "Off" };
  }
  const credError = status?.credentialErrors?.[provider.id];
  if (credError) {
    return {
      kind: "error",
      label: zh ? "错误" : "Error",
      errorDetail: statusText(credError),
    };
  }
  if (provider.connection?.authentication !== "none" && credState !== "available") {
    return { kind: "needs_key", label: zh ? "需配置密钥" : "Needs key" };
  }
  return { kind: "ready", label: zh ? "就绪" : "Ready" };
}

function statusDotClass(kind: ProviderSemanticStatus): string | null {
  switch (kind) {
    case "ready":
      return "w-[7px] h-[7px] rounded-full bg-success shrink-0";
    case "needs_key":
      return "w-[7px] h-[7px] rounded-full bg-warning shrink-0";
    case "error":
      return "w-[7px] h-[7px] rounded-full bg-destructive shrink-0";
    default:
      return null;
  }
}

function statusTextClass(kind: ProviderSemanticStatus): string {
  switch (kind) {
    case "error":
      return "text-[11px] font-medium text-destructive";
    case "needs_key":
      return "text-[11px] font-medium text-warning";
    default:
      return "text-[11px] font-medium text-muted-foreground";
  }
}

export function StatusIndicator(props: {
  kind: ProviderSemanticStatus;
  label: string;
  testID?: string;
}) {
  return (
    <View testID={props.testID} class="flex-row items-center gap-1.5 shrink-0">
      {() => {
        if (props.kind === "checking") return <Spinner size="xs" />;
        const dot = statusDotClass(props.kind);
        return dot ? <View class={dot} /> : null;
      }}
      <Text class={statusTextClass(props.kind)}>{props.label}</Text>
    </View>
  );
}

/**
 * Compact left-column master list row for Option A 2-column Providers workbench.
 * Uses monochrome currentColor SVG icons and optional `*` badge for custom/cloned instances.
 */
export function ProviderListItem(props: {
  testID: string;
  iconUri: string;
  iconTestID?: string;
  name: string;
  selected: boolean;
  statusKind?: ProviderSemanticStatus;
  statusTestID?: string;
  statusLabel?: string;
  customBadge?: boolean;
  badgeTestID?: string;
  onSelect: () => void;
}) {
  const scheme = () => colorScheme();
  const isMuted = () => props.statusKind === "off";

  return (
    <Button
      variant="ghost"
      size="sm"
      selected={props.selected}
      testID={props.testID}
      accessibilityLabel={
        props.statusLabel ? `${props.name}, ${props.statusLabel}` : props.name
      }
      accessibilityState={{ selected: props.selected }}
      onPress={props.onSelect}
      class={
        props.selected
          ? "w-full h-9 justify-between px-2 rounded-sm bg-nav-selected hover:bg-nav-selected-hover"
          : "w-full h-9 justify-between px-2 rounded-sm hover:bg-nav-hover"
      }
    >
      <View class="flex-row items-center gap-2 flex-1 min-w-0">
        <View
          testID={props.iconTestID}
          class={isMuted() ? "w-5 h-5 items-center justify-center shrink-0 opacity-55" : "w-5 h-5 items-center justify-center shrink-0"}
        >
          <Icon
            icon={props.iconUri}
            size={15}
            class={iconClassFor(scheme(), isMuted() ? "muted" : "default")}
          />
        </View>
        <View class="flex-row items-center gap-1 flex-1 min-w-0">
          <Text
            class={
              isMuted()
                ? "text-xs font-normal text-muted-foreground truncate"
                : props.selected
                  ? "text-xs font-semibold text-foreground truncate"
                  : "text-xs font-medium text-foreground truncate"
            }
          >
            {props.name}
          </Text>
          {props.customBadge ? (
            <Text
              testID={props.badgeTestID}
              class="text-xs font-semibold text-muted-foreground shrink-0"
            >
              {"*"}
            </Text>
          ) : null}
        </View>
      </View>
      {() => {
        if (!props.statusKind) return null;
        if (props.statusKind === "checking") {
          return <Spinner size="xs" />;
        }
        const dot = statusDotClass(props.statusKind);
        if (!dot) return null;
        return (
          <View
            testID={props.statusTestID}
            class={dot}
          />
        );
      }}
    </Button>
  );
}

/**
 * Left-column row for `On this computer` detected local runtimes, Codex CLI, or env vars,
 * with inline 1-click atomic `Use` action button.
 */
export function LocalSourceRow(props: {
  testID: string;
  useTestID: string;
  iconUri: string;
  name: string;
  sourceLabel: string;
  useLabel: string;
  busy: boolean;
  disabled: boolean;
  onUse: () => void;
}) {
  const scheme = () => colorScheme();

  return (
    <View
      testID={props.testID}
      class="flex-row items-center justify-between gap-1.5 px-2 py-1.5 rounded-sm bg-surface"
    >
      <View class="flex-row items-center gap-2 flex-1 min-w-0">
        <View class="w-5 h-5 items-center justify-center shrink-0">
          <Icon icon={props.iconUri} size={15} class={iconClassFor(scheme(), "default")} />
        </View>
        <View class="flex-1 min-w-0">
          <Text class="text-xs font-medium text-foreground truncate">{props.name}</Text>
          <Text class="text-[10px] text-muted-foreground truncate">{props.sourceLabel}</Text>
        </View>
      </View>
      <Button
        variant="outline"
        size="sm"
        testID={props.useTestID}
        disabled={props.disabled || props.busy}
        onPress={props.onUse}
      >
        {props.busy ? <Spinner size="xs" /> : null}
        {props.useLabel}
      </Button>
    </View>
  );
}

export function ProviderGroupHeader(props: { title: string; count?: number; testID?: string }) {
  return (
    <View testID={props.testID} class="flex-row items-center justify-between px-2 pt-2 pb-1">
      <Text class="text-[11px] font-semibold text-muted-foreground">{props.title}</Text>
      {typeof props.count === "number" ? (
        <Badge variant="secondary">{String(props.count)}</Badge>
      ) : null}
    </View>
  );
}
