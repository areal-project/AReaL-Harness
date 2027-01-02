import { statusText, tr, uiLocale } from "../../shared/i18n";
import { Storage, Text, View, cleanup, colorScheme, effect, signal, untracked } from "nsh";
import { Tab, Tabs, Terminal, type TerminalRef } from "nsh/base";
import { Icon } from "nsh-icon";
import { Eraser, Plus, Terminal as TerminalIcon, X } from "nsh-icon-lucide";
import { Button, Tooltip } from "nsh-longbridge";
import type { WindowFocusGuard } from "../../shared/focusGuard";
import { iconClassFor, statusDotColors } from "../../ui-kit/design";
import { elevationLadder, hairlineTokens, surfacePalette, tokens } from "../../ui-kit/desktopTokens";
import {
  Session,
  StartRejected,
  discardPendingRequest,
  hasPendingOwnerSettlement,
  reconcile,
  type Channel,
} from "./session";

export const terminalOptions = { sendComposing: false } as const;

export type TerminalChannelLike = Channel;

type TerminalProps = {
  hostId: string;
  principal: string;
  projectId: string;
  threadId: string;
  focusGuard: WindowFocusGuard;
  visible?: () => boolean;
  focusRequest?: () => number;
  close(): void;
  onStateChange?: (summary: { tabCount: number; runningCount: number }) => void;
  /** 由所属主窗口提供连接，预览不派发请求。 */
  connectChannel?: () => TerminalChannelLike;
  /** 可选初始预览输出与诊断（仅视觉矩阵用于确定性状态复现）。 */
  initialPreview?: {
    state: "Ready" | "Running" | "Cleanup unknown";
    output?: string;
    rejection?: string;
    rejectionSubcode?: string;
    exitCode?: number | null;
    truncated?: boolean;
  };
};

type TerminalState = "Checking" | "Ready" | "Starting" | "Running" | "Cleanup unknown";
function createTab(slot: number, preview?: TerminalProps["initialPreview"]) {
  return {
    slot,
    state: signal<TerminalState>(preview?.state ?? "Checking"),
    exitCode: signal<number | null>(preview?.exitCode ?? null),
    rejection: signal(preview?.rejection ?? ""),
    rejectionSubcode: signal<string | undefined>(preview?.rejectionSubcode),
    ref: undefined as TerminalRef | undefined,
  };
}
type TerminalTab = ReturnType<typeof createTab>;

function terminalStatusLabel(tab: TerminalTab): string {
  if (tab.state() === "Cleanup unknown") return statusText("Cleanup unknown");
  if (tab.rejectionSubcode() === "CONNECTION_PROCESSES_DISABLED") return tr("Unavailable");
  if (tab.rejection()) return tr("Failed");
  return statusText(tab.state());
}
type ClosingSlot = { requestId?: string; done?: Promise<void> };

const maxTabs = 4;
export function TerminalPane(props: TerminalProps) {
  // 组件属性可原地更新，标签、启动队列和清理中的槽位必须随归属一起换代。
  return (
    <Each of={[JSON.stringify([props.hostId, props.principal, props.projectId, props.threadId])]} key={id => id}>
      {() => <ScopedTerminalPane {...props} />}
    </Each>
  );
}

function ScopedTerminalPane(props: TerminalProps) {
  const first = createTab(1, props.initialPreview);
  const tabs = signal([first]);
  const active = signal(first);
  const closingSlots = new Map<number, ClosingSlot>();
  let wasVisible = Boolean(props.visible?.() ?? true);
  let lastFocusRequest = untracked(() => props.focusRequest?.() ?? 0);
  effect(() => {
    const currentTabs = tabs();
    let runningCount = 0;
    for (const tab of currentTabs) {
      if (tab.state() === "Running") runningCount += 1;
    }
    props.onStateChange?.({ tabCount: currentTabs.length, runningCount });
  });
  cleanup(() => {
    props.onStateChange?.({ tabCount: 0, runningCount: 0 });
  });
  effect(() => {
    const nowVisible = Boolean(props.visible?.() ?? true);
    const req = props.focusRequest?.() ?? 0;
    const becameVisible = nowVisible && !wasVisible;
    const requestedFocus = nowVisible && req !== lastFocusRequest;
    wasVisible = nowVisible;
    lastFocusRequest = req;
    if (becameVisible || requestedFocus) {
      focusTerminalTab(active());
    }
  });
  // 各标签独占请求和租约，只串行启动握手。切换标签不会取消前一个在途请求。
  let starts = Promise.resolve();
  function enqueue(work: () => Promise<void>) {
    starts = starts.then(work).catch(() => console.warn("Terminal startup interrupted"));
  }
  function focusTerminalTab(tab: TerminalTab) {
    if (props.focusGuard.isComposing()) return;
    const current = props.focusGuard.getFirstResponder();
    if (current !== "palette" && current !== "find") {
      props.focusGuard.setFirstResponder("other");
    }
    if (tab.state() === "Running") {
      props.focusGuard.restoreIfSafe(props.focusGuard.captureToken(), () => tab.ref?.focus(), "terminal");
    }
  }
  function add() {
    if (tabs().length >= maxTabs) return;
    const available = Array.from({ length: maxTabs }, (_, i) => i + 1)
      .filter(slot => !tabs().some(t => t.slot === slot));
    const slot = available.find(slot => !closingSlots.get(slot)?.done) ?? available[0];
    const tab = createTab(slot, props.initialPreview);
    tabs.set([...tabs(), tab]);
    active.set(tab);
  }
  function close() {
    if (tabs().length === 1) return props.close();
    const index = tabs().indexOf(active());
    const remaining = tabs().filter(t => t !== active());
    active.set(remaining[Math.min(index, remaining.length - 1)]);
    tabs.set(remaining);
  }
  return (
    <View testID="terminal.pane" accessibilityLabel={tr("Terminal") + " · " + terminalStatusLabel(active())}
      style={{ height: 224, borderTopWidth: hairlineTokens(colorScheme()).width,
        borderColor: hairlineTokens(colorScheme()).resting, backgroundColor: surfacePalette(colorScheme()).bg }}>
      <View testID="terminal.header" style={{
        height: 36, flexDirection: "row", alignItems: "center", gap: tokens.spacing.xs,
        paddingLeft: 10, paddingRight: 8, borderBottomWidth: hairlineTokens(colorScheme()).width,
        borderColor: hairlineTokens(colorScheme()).resting, backgroundColor: elevationLadder(colorScheme()).L1,
      }}>
        <Tabs orientation="horizontal" accessibilityLabel={tr("Terminal")}
          style={{ flexDirection: "row", gap: 2 }}
          indicatorStyle={{ bottom: 0, height: 2, marginHorizontal: 4, borderRadius: 1,
            backgroundColor: surfacePalette(colorScheme()).text }}>
          <Each of={tabs()}>
            {(tab) => (
              <Tab testID={"terminal.tab." + tab().slot} selected={active() === tab()}
                accessibilityLabel={tr("Terminal") + " " + tab().slot}
                style={{ flexDirection: "row", height: 24, paddingLeft: 6, paddingRight: 6, alignItems: "center", gap: 4 }}
                class="hover:bg-muted focus-visible:border-foreground focus-visible:border"
                onPress={() => {
                  active.set(tab());
                  focusTerminalTab(tab());
                }}>
                <Icon icon={TerminalIcon} size={13} class={iconClassFor(colorScheme(), "muted")} />
                <Text style={{ fontSize: tokens.typography.meta, fontWeight: active() === tab() ? "600" : "400",
                  color: active() === tab() ? surfacePalette(colorScheme()).text : surfacePalette(colorScheme()).muted }}>
                  {tabs().length === 1 ? tr("Terminal") : String(tab().slot)}
                </Text>
                {() => tab().state() === "Running" ? (
                  <View testID="terminal.statusDot" style={{ width: 6, height: 6, borderRadius: tokens.radius.pill,
                    backgroundColor: statusDotColors(colorScheme()).running }} />
                ) : null}
              </Tab>
            )}
          </Each>
        </Tabs>
        <Button variant="ghost" size="xs" iconOnly testID="terminal.add"
          accessibilityLabel={tr("New terminal")} tooltip={<Tooltip>{tr("New terminal")}</Tooltip>}
          disabled={tabs().length >= maxTabs} onPress={add}>
          <Icon icon={Plus} size={14} class={iconClassFor(colorScheme(), "muted")} />
        </Button>
        <View style={{ flex: 1, minWidth: 0 }}>
          {() => active().state() === "Ready" && active().exitCode() !== null ? (
            <Text testID="terminal.exit.label" style={{ fontSize: tokens.typography.micro,
              color: surfacePalette(colorScheme()).muted, numberOfLines: 1 }}>
              {tr("Exited (code {0}) · Cleanup confirmed", active().exitCode())}
            </Text>
          ) : null}
        </View>
        <Button variant="ghost" size="xs" iconOnly testID="terminal.clear"
          accessibilityLabel={tr("Clear terminal")} tooltip={<Tooltip>{tr("Clear terminal")}</Tooltip>}
          onPress={() => active().ref?.reset()}>
          <Icon icon={Eraser} size={13} class={iconClassFor(colorScheme(), "muted")} />
        </Button>
        <Button variant="ghost" size="xs" iconOnly testID="terminal.close"
          accessibilityLabel={tr("Close terminal")} tooltip={<Tooltip>{tr("Close terminal")}</Tooltip>} onPress={close}>
          <Icon icon={X} size={14} class={iconClassFor(colorScheme(), "muted")} />
        </Button>
      </View>
      <Each of={tabs()}>
        {(tab) => (
          <TerminalSession owner={props} tab={tab()} enqueue={enqueue} closingSlots={closingSlots} selected={() => tab() === active()} />
        )}
      </Each>
    </View>
  );
}

function TerminalSession(options: {
  owner: TerminalProps;
  tab: TerminalTab;
  closingSlots: Map<number, ClosingSlot>;
  enqueue(work: () => Promise<void>): void;
  selected(): boolean;
}) {
  const props = options.owner;
  const tab = options.tab;
  const target = { projectId: props.projectId, threadId: props.threadId };
  const key = JSON.stringify([
    "areal:nsh",
    props.hostId,
    props.principal,
    "terminal",
    target.projectId,
    target.threadId,
    // 首标签沿用原键，复用槽位前仍须核对上次请求的清理回执。
    ...(tab.slot === 1 ? [] : [tab.slot]),
  ]);
  const connect = props.connectChannel ?? (() => { throw Error("Terminal unavailable"); });
  const state = tab.state;
  let session: Session | undefined;
  let size: { cols: number; rows: number } | undefined;
  const lifetime = new AbortController();
  const rejection = tab.rejection;
  const rejectionSubcode = tab.rejectionSubcode;
  const retryAllowed = signal(false);
  const reconcileAllowed = signal(false);
  const liveDetected = signal(false);
  const settlementBlocked = signal(false);
  const lastCheckCode = signal<string | undefined>(undefined);
  const checkCount = signal(0);
  const lastExitCode = tab.exitCode;
  const partialOutput = signal(Boolean(props.initialPreview?.truncated));
  const inputError = signal<{ operation: "processWrite" | "processResize"; message: string } | null>(null);
  const visible = () => !lifetime.signal.aborted && (props.visible?.() ?? true);
  let autoStarted = false;
  let checks = 0;
  const checkResult = signal("");
  const check = async (terminated?: string) => {
    if (lifetime.signal.aborted) return;
    const manual = state() === "Cleanup unknown";
    if (manual) {
      checks++;
      checkCount.set(checks);
    }
    state.set("Checking");
    checkResult.set("");
    liveDetected.set(false);
    lastCheckCode.set(undefined);
    let clear = false;
    let reason = tr("Cleanup unconfirmed. Check the service receipt.");
    try {
      clear = await reconcile(Storage, key, target, connect, lifetime.signal, terminated, () => {
        liveDetected.set(true);
        reason = uiLocale() === "zh-CN" ? "服务报告终端仍在运行。" : "Host reports the terminal is still running.";
      }, () => reconcileAllowed.set(true));
    } catch (error) {
      const code = (error as { code?: string } | undefined)?.code;
      const message = error instanceof Error ? error.message : String(error);
      const detail = error instanceof Error && "reason" in error ? error.reason : undefined;
      lastCheckCode.set(typeof code === "string" ? code : message);
      reason = statusText(message);
      if (typeof detail === "string" && detail !== message) reason += " · " + statusText(detail);
    }
    if (lifetime.signal.aborted) return;
    settlementBlocked.set(hasPendingOwnerSettlement(key));
    if (!clear) {
      const label = uiLocale() === "zh-CN" ? "第 " + checks + " 次检查" : "Check " + checks;
      checkResult.set(manual ? label + " · " + reason : reason);
    } else if (manual || reconcileAllowed()) {
      reconcileAllowed.set(false);
      liveDetected.set(false);
      settlementBlocked.set(false);
      lastCheckCode.set(undefined);
      checks = 0;
      checkCount.set(0);
      // 已确认清理只允许用户显式重试，不自动重放原来的启动。
      rejectionSubcode.set(undefined);
      rejection.set(tr("Cleanup confirmed"));
      retryAllowed.set(true);
    }
    state.set(clear ? "Ready" : "Cleanup unknown");
  };
  const start = () => {
    if (state() !== "Ready" || !visible()) return;
    state.set("Starting");
    options.enqueue(startSession);
  };
  const startSession = async () => {
    if (lifetime.signal.aborted) return;
    if (!visible()) {
      state.set("Ready");
      return;
    }
    autoStarted = true;
    const token = props.focusGuard.captureToken();
    rejection.set("");
    rejectionSubcode.set(undefined);
    retryAllowed.set(false);
    reconcileAllowed.set(false);
    liveDetected.set(false);
    settlementBlocked.set(false);
    lastCheckCode.set(undefined);
    checks = 0;
    checkCount.set(0);
    lastExitCode.set(null);
    partialOutput.set(false);
    inputError.set(null);
    tab.ref?.reset();
    const current = new Session(
      Storage,
      key,
      target,
      connect,
      (text) => {
        if (!lifetime.signal.aborted && text) tab.ref?.write(text);
      },
      (terminated, settlementPending) => {
        session = undefined;
        if (lifetime.signal.aborted) return;
        if (settlementPending) {
          settlementBlocked.set(true);
          state.set("Cleanup unknown");
          return;
        }
        void check(terminated);
      },
      (meta) => {
        if (lifetime.signal.aborted) return;
        if (meta.truncated || meta.gap) partialOutput.set(true);
        if (meta.closed && meta.exitCode !== null) lastExitCode.set(meta.exitCode);
      },
      (operation, detail) => {
        if (lifetime.signal.aborted || session !== current) return;
        // 写入围栏激活期间，不让后续尺寸调整错误覆盖写入失败告警。
        if (operation === "processResize" && inputError()?.operation === "processWrite") return;
        const prefix = tr(operation === "processWrite" ? "Terminal input failed" : "Terminal resize failed");
        inputError.set({
          operation,
          message: detail ? `${prefix} · ${statusText(detail)}` : prefix,
        });
      },
      (operation) => {
        if (lifetime.signal.aborted || session !== current) return;
        // 仅尺寸调整成功可清除尺寸告警；写入失败须由用户显式恢复后才能解除输入围栏。
        if (operation === "processResize" && inputError()?.operation === "processResize") {
          inputError.set(null);
        }
      },
    );
    session = current;
    try {
      if (await current.start(visible) === false) {
        autoStarted = false;
        current.stop();
        return;
      }
      if (lifetime.signal.aborted || session !== current) return;
      state.set("Running");
      if (size) current.input.resize(size);
      if (visible() && options.selected()) props.focusGuard.restoreIfSafe(token, () => tab.ref?.focus(), "terminal");
    } catch (error) {
      if (!lifetime.signal.aborted && session === current) {
        const rejected = error instanceof StartRejected ? error : undefined;
        rejection.set(rejected?.message ?? tr("Could not start terminal"));
        rejectionSubcode.set(rejected?.hostSubcode);
        retryAllowed.set(
          rejected !== undefined &&
            rejected.code !== "SUBMISSION_UNKNOWN" &&
            rejected.hostSubcode !== "CONNECTION_PROCESSES_DISABLED",
        );
        reconcileAllowed.set(rejected?.code === "SUBMISSION_UNKNOWN");
      }
      current.stop();
    }
  };
  if (!props.initialPreview) {
    effect(() => {
      if (state() === "Ready" && visible() && !autoStarted && !rejection()) void start();
    });
    // 旧窗口释放前，新窗口无权查询它的请求。释放后仍需等待 Core 回收 PTY。
    const previous = options.closingSlots.get(tab.slot);
    void (previous?.done ?? Promise.resolve()).then(async () => {
      await check(previous?.requestId);
      if (!lifetime.signal.aborted && previous && options.closingSlots.get(tab.slot) === previous)
        options.closingSlots.delete(tab.slot);
    });
  }
  cleanup(() => {
    lifetime.abort();
    if (!session) return;
    const closing: ClosingSlot = { requestId: session.requestId };
    closing.done = session.stop().then(() => { closing.done = undefined; });
    options.closingSlots.set(tab.slot, closing);
  });

  const showFailureBody = () =>
    Boolean(rejection()) || state() === "Cleanup unknown";

  const formattedRejection = () =>
    rejection()
      .split(" (")[0]
      .split(" · ")
      .map((part) =>
        /^(connect|hello|capability|attach|processStart)\/[A-Z_]+$/.test(part)
          ? part
          : statusText(part),
      )
      .join(" · ");

  const retryStart = () => {
    if (state() === "Ready") {
      void start();
    } else if (state() !== "Starting" && state() !== "Checking") {
      void check().then(() => {
        if (!lifetime.signal.aborted && state() === "Ready") void start();
      });
    }
  };

  const discardAndStart = () => {
    if (state() === "Checking" || state() === "Starting") return;
    void discardPendingRequest(Storage, key).then(() => {
      if (lifetime.signal.aborted) return;
      reconcileAllowed.set(false);
      liveDetected.set(false);
      settlementBlocked.set(false);
      lastCheckCode.set(undefined);
      checks = 0;
      checkCount.set(0);
      checkResult.set("");
      rejection.set("");
      rejectionSubcode.set(undefined);
      retryAllowed.set(true);
      state.set("Ready");
      void start();
    });
  };

  const canStartFresh = () =>
    reconcileAllowed() &&
    state() === "Cleanup unknown" &&
    !liveDetected() &&
    !settlementBlocked() &&
    lastCheckCode() !== "FORBIDDEN" &&
    (lastCheckCode() === "RESOURCE_UNAVAILABLE" || checkCount() >= 1);

  const resumeInput = () => {
    const currentError = inputError();
    inputError.set(null);
    if (currentError?.operation === "processWrite") {
      session?.input.resumeWrites();
      if (visible() && options.selected() && state() === "Running") {
        props.focusGuard.restoreIfSafe(props.focusGuard.captureToken(), () => tab.ref?.focus(), "terminal");
      }
    }
  };

  return (
    <View style={{ flex: 1, display: options.selected() ? "flex" : "none" }}>
      {/* 非故障态仅在输出被截断时显示克制中性提示；启动失败与清理未决改入正文区静默呈现 */}
      {() => {
        if (!partialOutput() || showFailureBody()) return null;
        const scheme = colorScheme();
        return (
          <View
            testID="terminal.status"
            style={{
              flexDirection: "row",
              alignItems: "center",
              paddingLeft: 12,
              paddingRight: 12,
              paddingTop: 4,
              paddingBottom: 4,
              borderBottomWidth: hairlineTokens(scheme).width,
              borderColor: hairlineTokens(scheme).resting,
              backgroundColor: elevationLadder(scheme).L1,
            }}
          >
            <Text
              role="status"
              style={{
                fontSize: tokens.typography.micro,
                color: surfacePalette(scheme).muted,
              }}
            >
              {tr("Output truncated or gapped")}
            </Text>
          </View>
        );
      }}

      {/* 写入或尺寸调整失败时于顶栏下方显式提示，保留运行中的 PTY 供显式恢复 */}
      {() => {
        const error = inputError();
        if (!error || showFailureBody()) return null;
        return (
          <View
            testID="terminal.inputError"
            class="flex-row items-center justify-between gap-2 px-3 py-1 border-b border-border bg-muted"
          >
            <Text role="alert" class="flex-1 text-xs text-destructive">
              {error.message}
            </Text>
            <Button
              variant="ghost"
              size="xs"
              testID="terminal.inputError.dismiss"
              onPress={resumeInput}
            >
              {error.operation === "processWrite" ? tr("Resume") : tr("Dismiss")}
            </Button>
          </View>
        );
      }}

      {/* 终端视口区（失败态直接于正文内静默展示消息 + 重试按钮，1:1 对齐 Electron） */}
      <View style={{ flex: 1, padding: showFailureBody() ? 12 : 8, backgroundColor: surfacePalette(colorScheme()).bg }}>
        {() => {
          if (state() === "Checking" || state() === "Starting") {
            return (
              <Text testID="terminal.progress" role="status" class="text-sm text-muted-foreground">
                {state() === "Starting"
                  ? uiLocale() === "zh-CN" ? tr("Starting shell…") : "Starting terminal…"
                  : uiLocale() === "zh-CN" ? tr("Checking cleanup…") : "Checking terminal…"}
              </Text>
            );
          }
          if (!showFailureBody()) return null;
          const scheme = colorScheme();
          const palette = surfacePalette(scheme);
          const failureText = checkResult() || (rejection()
            ? formattedRejection()
            : tr("Cleanup unconfirmed · verify before restarting"));
          return (
            <View
              testID="terminal.failure"
              style={{
                gap: tokens.spacing.sm,
                alignItems: "flex-start",
              }}
            >
              <Text
                testID="terminal.diagnostic"
                role="alert"
                style={{
                  fontSize: tokens.typography.body,
                  color: palette.text,
                }}
              >
                {failureText}
              </Text>
              {reconcileAllowed() ? (
                <Text
                  testID="terminal.reconcile-hint"
                  style={{ fontSize: tokens.typography.meta, color: palette.muted }}
                >
                  {tr("The original terminal request is still being reconciled. It will clear only after confirmed cleanup.")}
                </Text>
              ) : null}
              {rejectionSubcode() === "CONNECTION_PROCESSES_DISABLED" ? (
                <Text
                  testID="terminal.profile-guidance"
                  class="text-xs text-muted-foreground whitespace-normal"
                >
                  {tr("Terminal sessions are disabled by this conversation's execution profile. Changing permissions here does not override the profile. Start a new conversation in a managed project or update the project's profile to use the terminal.")}
                </Text>
              ) : state() === "Cleanup unknown" || reconcileAllowed() ? (
                <View class="flex-row items-center gap-2">
                  <Button
                    variant="outline"
                    size="sm"
                    testID="terminal.check"
                    disabled={state() === "Checking"}
                    onPress={() => void check()}
                  >
                    {reconcileAllowed() ? tr("Check submission") : tr("Check again")}
                  </Button>
                  {canStartFresh() ? (
                    <Button
                      variant="ghost"
                      size="sm"
                      testID="terminal.reset"
                      disabled={state() === "Checking" || state() === "Starting"}
                      onPress={discardAndStart}
                    >
                      {tr("Start new terminal")}
                    </Button>
                  ) : null}
                </View>
              ) : (
                <Button
                  variant="outline"
                  size="sm"
                  testID="terminal.start"
                  disabled={state() === "Starting" || state() === "Checking" || (state() !== "Ready" && !retryAllowed())}
                  onPress={retryStart}
                >
                  {tr("Retry starting terminal")}
                </Button>
              )}
            </View>
          );
        }}
        <View style={showFailureBody() ? { height: 0, overflow: "hidden" } : { flex: 1 }}>
          <Terminal
            ref={(value) => {
              tab.ref = value;
              if (value && props.initialPreview?.output) {
                value.write(props.initialPreview.output);
              }
            }}
            style={{ flex: 1 }}
            accessibilityLabel={tr("Local terminal")}
            sendComposing={terminalOptions.sendComposing}
            readOnly={!options.selected() || state() !== "Running" || inputError()?.operation === "processWrite"}
            onData={({ data }) => {
              if (options.selected() && state() === "Running") session?.input.write(data);
            }}
            onResize={(value) => {
              if (!options.selected() || value.cols < 1 || value.rows < 1) return;
              size = value;
              if (state() === "Running") session?.input.resize(value);
            }}
          />
        </View>
      </View>
    </View>
  );
}
