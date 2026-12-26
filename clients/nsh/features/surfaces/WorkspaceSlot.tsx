import { tr } from "../../shared/i18n";
import { Text, View, WebView, cleanup, colorScheme, signal } from "nsh";
import { TitleBar } from "nsh/base";
import { Icon } from "nsh-icon";
import { ArrowLeft, PanelLeft, RefreshCw } from "nsh-icon-lucide";
import { Button, Tooltip } from "nsh-longbridge";
import type { HostThreadResolution, ShellHostAdapter } from "../chat/types";
import { StatusPill } from "../../ui-kit/SurfacePrimitives";
import { TITLE_BAR_HEIGHT, iconClassFor } from "../../ui-kit/design";
import { surfacePalette, tokens } from "../../ui-kit/desktopTokens";
import {
  MODE_A_BRIDGE_SCRIPT,
  ManageUnavailableCard,
  managementEntry,
  type ManageSessionStatus,
  type ManageTerminateReason,
  type ManageWindowObserver,
  type ManageWindowSession,
  type ScopedOpenSourceHint,
} from "./ManageWindow";

export type WorkspaceSurfaceOwner = "chat" | "tasks" | "bots" | "trajectory";
export type WorkspaceSlotSurface = Exclude<WorkspaceSurfaceOwner, "chat">;

export type OpenSourceResolutionOutcome =
  | {
      outcome: "navigated";
      projectId: string;
      serviceGeneration: string;
      threadId: string;
    }
  | { outcome: "inspector_only"; reason: string }
  | { outcome: "rejected_stale"; reason: string }
  | { outcome: "rpc_error"; error: string };

/**
 * 零信任 Host 权威点击回跳 Chat（B7 + U5 + R5b-R1 P1-1）：
 * 1. 同步核验源表面、当前槽位会话、未关闭、routeEpoch、loadEpoch/docGen 与父连接/代次一致，并分配统一单调导航序号；
 * 2. 经可信父连接发无 context、无 commandId、省略 sourceId 的只读 Host 解析请求；
 * 3. 跨 await 强制复验统一导航序号、活跃槽位、routeEpoch、loadEpoch/docGen、parentConnectionId 与 hostGeneration，任何变更立即丢弃迟到结果；
 * 4. 仅当 Host 返回 coreThread、目标项目实时 serviceGeneration 一致且提交回调明确返回 true 时上报 navigated；
 *    回调在撤权/刷新/flush 后若被新导航取代则返回 false（上报 rejected_stale）；inspectorOnly 或任何错误留在原 Inspector，绝不误跳无关线程。
 */
export async function resolveOpenSourceHint(params: {
  hint: ScopedOpenSourceHint;
  session: ManageWindowSession;
  getActiveSession: () => ManageWindowSession | null;
  getCurrentRouteEpoch: () => number;
  allocateNavEpoch?: () => number;
  getCurrentNavEpoch?: () => number;
  isDisposed: () => boolean;
  getParentIdentity: () => { connectionId: string; generation: string } | null;
  resolveTaskRunThread?: ShellHostAdapter["resolveTaskRunThread"];
  resolveWatchTarget?: ShellHostAdapter["resolveWatchTarget"];
  getLiveServiceGeneration: (projectId: string) => string | null;
  leaveSlotAndOpenThread: (target: {
    projectId: string;
    serviceGeneration: string;
    threadId: string;
    expectedNavEpoch?: number;
  }) => Promise<boolean>;
}): Promise<OpenSourceResolutionOutcome> {
  const { hint, session } = params;
  const startIdentity = params.getParentIdentity();
  const startLoadEpoch = session.getLoadEpoch();
  const startDocGen = session.getCommittedDocumentGeneration();
  if (
    params.isDisposed() ||
    session.isClosed() ||
    params.getActiveSession() !== session ||
    hint.sourceSurface !== session.target.surface ||
    hint.routeEpoch !== session.routeEpoch ||
    hint.routeEpoch !== params.getCurrentRouteEpoch() ||
    !startIdentity ||
    startIdentity.connectionId !== session.parentConnectionId ||
    startIdentity.generation !== session.parentGeneration
  ) {
    return { outcome: "rejected_stale", reason: "pre_flight_mismatch" };
  }

  const expectedNavEpoch = params.allocateNavEpoch?.();

  let resolution: HostThreadResolution;
  try {
    if (hint.kind === "taskRun") {
      if (!params.resolveTaskRunThread) {
        return { outcome: "rpc_error", error: "resolveTaskRunThread unavailable" };
      }
      resolution = await params.resolveTaskRunThread(
        {
          sourceProjectId: hint.sourceProjectId,
          taskId: hint.taskId,
          ...(hint.runId !== undefined ? { runId: hint.runId } : {}),
        },
        session.parentConnectionId,
      );
    } else {
      if (!params.resolveWatchTarget) {
        return { outcome: "rpc_error", error: "resolveWatchTarget unavailable" };
      }
      resolution = await params.resolveWatchTarget(
        {
          botId: hint.botId,
          watchId: hint.watchId,
        },
        session.parentConnectionId,
      );
    }
  } catch (error) {
    return {
      outcome: "rpc_error",
      error: error instanceof Error ? error.message : String(error),
    };
  }

  // 跨 await 强制复验统一导航序号、活动槽位、routeEpoch、重载纪元、父连接与 Host 代次，任何迟到结果立即丢弃。
  const afterIdentity = params.getParentIdentity();
  if (
    params.isDisposed() ||
    session.isClosed() ||
    params.getActiveSession() !== session ||
    params.getCurrentRouteEpoch() !== hint.routeEpoch ||
    (expectedNavEpoch !== undefined && params.getCurrentNavEpoch?.() !== expectedNavEpoch) ||
    session.getLoadEpoch() !== startLoadEpoch ||
    session.getCommittedDocumentGeneration() !== startDocGen ||
    !afterIdentity ||
    afterIdentity.connectionId !== startIdentity.connectionId ||
    afterIdentity.generation !== startIdentity.generation ||
    afterIdentity.connectionId !== session.parentConnectionId ||
    afterIdentity.generation !== session.parentGeneration
  ) {
    return { outcome: "rejected_stale", reason: "post_await_mismatch" };
  }

  if (resolution.kind === "inspectorOnly") {
    return { outcome: "inspector_only", reason: resolution.reason };
  }

  const liveServiceGeneration = params.getLiveServiceGeneration(resolution.projectId);
  if (!liveServiceGeneration || liveServiceGeneration !== resolution.serviceGeneration) {
    return { outcome: "rejected_stale", reason: "service_generation_mismatch" };
  }

  const committed = await params.leaveSlotAndOpenThread({
    projectId: resolution.projectId,
    serviceGeneration: resolution.serviceGeneration,
    threadId: resolution.threadId,
    expectedNavEpoch,
  });
  if (!committed) {
    return { outcome: "rejected_stale", reason: "aborted_before_commit" };
  }

  return {
    outcome: "navigated",
    projectId: resolution.projectId,
    serviceGeneration: resolution.serviceGeneration,
    threadId: resolution.threadId,
  };
}

function slotDisplayTitle(surface: WorkspaceSlotSurface): string {
  switch (surface) {
    case "tasks":
      return tr("Tasks");
    case "bots":
      return "Bots";
    case "trajectory":
      return tr("Trajectory");
  }
}

export type WorkspaceSlotProps = {
  session: ManageWindowSession;
  sidebarVisible: boolean;
  headerPaddingLeft: number;
  onExpandSidebar?: () => void;
  onBackToChat: (reason: ManageTerminateReason) => void;
  observer?: ManageWindowObserver;
};

/**
 * 主窗口受控管理槽（R5b）：
 * 在主 `<Window id="main">` 内以唯一 incognito `<WebView>` 承载 Tasks / Bots / Trajectory，
 * 每次进入分配新 UUID 并经 G1 `windowRole: "main_slot"` 守卫注册；Settings 永久保留独立窗。
 */
export function WorkspaceSlot(props: WorkspaceSlotProps) {
  const { session } = props;
  const status = signal<ManageSessionStatus>(session.getStatus());
  const errorText = signal("");
  const entry = managementEntry(session);
  const stopStatus = session.subscribeStatus((next, message) => {
    status.set(next);
    if (next === "ready" || next === "loading" || next === "authenticating") {
      errorText.set("");
    } else if (next === "error" && message) {
      errorText.set(message);
    }
  });

  cleanup(() => {
    stopStatus();
    props.observer?.onWebViewAttach?.(null, session.windowInstanceId);
    if (!session.isClosed()) {
      void session.terminate("unmount");
    }
  });

  const palette = () => surfacePalette(colorScheme());
  const surface = session.target.surface as WorkspaceSlotSurface;
  const transientStatusLabel = () => {
    switch (status()) {
      case "loading":
        return tr("Loading…");
      case "authenticating":
        return tr("Connecting…");
      default:
        return "";
    }
  };

  return (
    <View testID={`slot.surface.${surface}`} style={{ flex: 1, backgroundColor: palette().bg }}>
      <TitleBar
        testID="slot.titlebar"
        style={{
          height: TITLE_BAR_HEIGHT,
          borderBottomWidth: 1,
          borderColor: palette().border,
          backgroundColor: palette().bg,
          paddingLeft: props.headerPaddingLeft,
          paddingRight: 12,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
        }}
      >
        <View
          style={{
            flex: 1,
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
            minWidth: 0,
          }}
        >
          {!props.sidebarVisible && props.onExpandSidebar ? (
            <Button
              variant="ghost"
              size="sm"
              iconOnly
              testID="sidebar.expand"
              accessibilityLabel="Show sidebar"
              tooltip={<Tooltip>Show sidebar</Tooltip>}
              onPress={props.onExpandSidebar}
            >
              <Icon icon={PanelLeft} size={15} class={iconClassFor(colorScheme(), "muted")} />
            </Button>
          ) : null}
          <Button
            variant="ghost"
            size="sm"
            testID="slot.backToChat"
            accessibilityLabel={tr("Back to Chat")}
            onPress={() => props.onBackToChat("button_close")}
          >
            <Icon icon={ArrowLeft} size={14} class={iconClassFor(colorScheme(), "muted")} />
            <Text style={{ fontSize: 12.5, fontWeight: "500", color: palette().text }}>{tr("Chat")}</Text>
          </Button>
          <Text
            testID="slot.title"
            style={{
              fontSize: 14,
              fontWeight: "500",
              color: palette().text,
              numberOfLines: 1,
              textOverflow: "ellipsis",
            }}
          >
            {slotDisplayTitle(surface)}
          </Text>
          {() => {
            const label = transientStatusLabel();
            return label ? <StatusPill label={label} /> : null;
          }}
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
          <Button
            variant="ghost"
            size="sm"
            iconOnly
            testID="slot.reload"
            accessibilityLabel={tr("Reload {0}", slotDisplayTitle(surface))}
            tooltip={<Tooltip>{tr("Reload")}</Tooltip>}
            onPress={entry.reload}
          >
            <Icon icon={RefreshCw} size={14} class={iconClassFor(colorScheme(), "muted")} />
          </Button>
        </View>
      </TitleBar>

      <View style={{ flex: 1, position: "relative" }}>
        {() => entry.visible() ? (
          <WebView
            {...session.webViewProps}
            testID="slot.webview"
            style={{ flex: 1 }}
            src={session.expectedUrl}
            injectedJavaScriptBeforeContentLoaded={MODE_A_BRIDGE_SCRIPT}
            ref={(node) => {
              session.attachWebView(node);
              props.observer?.onWebViewAttach?.(node, session.windowInstanceId);
            }}
            onLoadStart={(e) => {
              errorText.set("");
              status.set("loading");
              session.onLoadStart(e.url);
            }}
            onLoad={(e) => {
              if (!session.isClosed() && session.getStatus() !== "error") return entry.load(e.url);
            }}
            onError={(e) => {
              props.observer?.onWebViewError?.(e);
              session.onWebViewError(e);
              if (!session.isClosed()) {
                status.set(session.getStatus());
                if (e.code === "ERR_ACCESS_DENIED") {
                  errorText.set("Blocked navigation outside this management surface.");
                }
              }
            }}
            onMessage={(e) => {
              if (props.observer?.onWebViewMessage?.(e.data)) return;
              session.handleMessage(e.data);
            }}
          />
        ) : null}
        {() =>
          errorText() ? (
            <ManageUnavailableCard
              surface={surface}
              testID="slot.error"
              onRetry={entry.reload}
              onDismiss={() => props.onBackToChat("button_close")}
            />
          ) : null
        }
      </View>
    </View>
  );
}
