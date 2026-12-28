import { statusText, tr } from "../../shared/i18n";
import { Storage, Text, View, cleanup, colorScheme, effect, signal } from "nsh";
import { Terminal, type TerminalRef } from "nsh/base";
import { Icon } from "nsh-icon";
import { Eraser, Terminal as TerminalIcon, X } from "nsh-icon-lucide";
import { Button, Tooltip } from "nsh-longbridge";
import type { WindowFocusGuard } from "../../shared/focusGuard";
import { calmNoticeColors, iconClassFor, statusDotColors } from "../../ui-kit/design";
import { elevationLadder, hairlineTokens, surfacePalette, tokens } from "../../ui-kit/desktopTokens";
import { Session, StartRejected, reconcile } from "./session";

export const terminalOptions = { sendComposing: false } as const;

export type TerminalChannelLike = {
  call(operation: string, params: string): Promise<string>;
  close(): void;
};

export function TerminalPane(props: {
  hostId: string;
  principal: string;
  projectId: string;
  threadId: string;
  focusGuard: WindowFocusGuard;
  visible?: () => boolean;
  close(): void;
  /** 由所属主窗口提供连接，预览不派发请求。 */
  connectChannel?: () => TerminalChannelLike;
  /** 可选初始预览输出与诊断（仅视觉矩阵用于确定性状态复现）。 */
  initialPreview?: {
    state: "Ready" | "Running" | "Cleanup unknown";
    output?: string;
    rejection?: string;
    exitCode?: number | null;
    truncated?: boolean;
  };
}) {
  const target = { projectId: props.projectId, threadId: props.threadId };
  const key = JSON.stringify([
    "areal:nsh",
    props.hostId,
    props.principal,
    "terminal",
    target.projectId,
    target.threadId,
  ]);
  const connect = props.connectChannel ?? (() => { throw Error("Terminal unavailable"); });
  const state = signal<"Checking" | "Ready" | "Starting" | "Running" | "Cleanup unknown">(
    props.initialPreview ? props.initialPreview.state : "Checking",
  );
  let session: Session | undefined;
  let ref: TerminalRef | undefined;
  let size: { cols: number; rows: number } | undefined;
  const lifetime = new AbortController();
  const rejection = signal(props.initialPreview?.rejection ?? "");
  const retryAllowed = signal(false);
  const reconcileAllowed = signal(false);
  const lastExitCode = signal<number | null>(props.initialPreview?.exitCode ?? null);
  const partialOutput = signal(Boolean(props.initialPreview?.truncated));
  const visible = () => !lifetime.signal.aborted && (props.visible?.() ?? true);
  let autoStarted = false;
  const check = async (terminated?: string) => {
    if (lifetime.signal.aborted) return;
    state.set("Checking");
    const clear = await reconcile(
      Storage,
      key,
      target,
      connect,
      lifetime.signal,
      terminated,
    ).catch(() => false);
    if (!lifetime.signal.aborted) {
      if (clear && reconcileAllowed()) {
        reconcileAllowed.set(false);
        rejection.set("");
      }
      state.set(clear ? "Ready" : "Cleanup unknown");
    }
  };
  const start = async () => {
    if (state() !== "Ready" || !visible()) return;
    autoStarted = true;
    const token = props.focusGuard.captureToken();
    rejection.set("");
    retryAllowed.set(false);
    reconcileAllowed.set(false);
    lastExitCode.set(null);
    partialOutput.set(false);
    state.set("Starting");
    ref?.reset();
    const current = new Session(
      Storage,
      key,
      target,
      connect,
      (text) => {
        if (!lifetime.signal.aborted && text) ref?.write(text);
      },
      (terminated) => {
        session = undefined;
        void check(terminated);
      },
      (meta) => {
        if (lifetime.signal.aborted) return;
        if (meta.truncated || meta.gap) partialOutput.set(true);
        if (meta.closed && meta.exitCode !== null) lastExitCode.set(meta.exitCode);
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
      if (visible()) props.focusGuard.restoreIfSafe(token, () => ref?.focus(), "terminal");
    } catch (error) {
      if (!lifetime.signal.aborted && error instanceof StartRejected) {
        rejection.set(error.message);
        retryAllowed.set(error.code === "NOT_SENT" && !error.enteredPossibleDispatchZone);
        reconcileAllowed.set(error.code === "SUBMISSION_UNKNOWN");
      }
      current.stop();
    }
  };
  if (!props.initialPreview) {
    effect(() => {
      if (state() === "Ready" && visible() && !autoStarted && !rejection()) void start();
    });
    void Promise.resolve().then(() => check());
  }
  cleanup(() => {
    lifetime.abort();
    session?.stop();
  });

  const showStatusStrip = () =>
    Boolean(rejection()) ||
    state() === "Cleanup unknown" ||
    partialOutput();

  const statusSummary = () => {
    const parts: string[] = [];
    if (state() === "Cleanup unknown") {
      parts.push(tr("Cleanup unconfirmed · verify before restarting"));
    }
    if (partialOutput()) parts.push(tr("Output truncated or gapped"));
    return parts.join(" · ");
  };

  return (
    <View
      testID="terminal.pane"
      accessibilityLabel={`${tr("Terminal")} · ${statusText(state())}`}
      style={{
        height: 224,
        borderTopWidth: hairlineTokens(colorScheme()).width,
        borderColor: hairlineTokens(colorScheme()).resting,
        backgroundColor: surfacePalette(colorScheme()).bg,
      }}
    >
      {/* 紧凑单行顶栏（对标 Electron TerminalPane panel-toolbar，0.5pt 细线 + 状态圆点 + 清屏） */}
      <View
        testID="terminal.header"
        style={{
          height: 36,
          flexDirection: "row",
          alignItems: "center",
          gap: tokens.spacing.xs,
          paddingLeft: 10,
          paddingRight: 8,
          borderBottomWidth: hairlineTokens(colorScheme()).width,
          borderColor: hairlineTokens(colorScheme()).resting,
          backgroundColor: elevationLadder(colorScheme()).L1,
        }}
      >
        <View
          testID="terminal.tab"
          style={{
            height: 24,
            paddingLeft: 8,
            paddingRight: 10,
            borderRadius: 6,
            borderCurve: "continuous",
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            backgroundColor: elevationLadder(colorScheme()).L2,
            borderWidth: hairlineTokens(colorScheme()).width,
            borderColor: hairlineTokens(colorScheme()).resting,
          }}
        >
          <Icon icon={TerminalIcon} size={13} class={iconClassFor(colorScheme(), "muted")} />
          <Text
            style={{
              fontSize: tokens.typography.meta,
              fontWeight: "500",
              color: surfacePalette(colorScheme()).text,
            }}
          >
            {tr("Terminal")}
          </Text>
          {() =>
            state() === "Running" ? (
              <View
                testID="terminal.statusDot"
                style={{
                  width: 6,
                  height: 6,
                  borderRadius: tokens.radius.pill,
                  backgroundColor: statusDotColors(colorScheme()).running,
                }}
              />
            ) : null
          }
        </View>
        {() =>
          state() === "Ready" && lastExitCode() !== null ? (
            <Text
              testID="terminal.exit.label"
              style={{
                fontSize: tokens.typography.micro,
                color: surfacePalette(colorScheme()).muted,
                marginLeft: 4,
              }}
            >
              {tr("Exited (code {0}) · Cleanup confirmed", lastExitCode())}
            </Text>
          ) : null
        }
        <View style={{ flex: 1 }} />
        {() =>
          state() === "Ready" && rejection() && retryAllowed() ? (
            <Button
              variant="outline"
              size="xs"
              testID="terminal.start"
              onPress={() => void start()}
            >
              {tr("Retry")}
            </Button>
          ) : state() === "Cleanup unknown" || reconcileAllowed() ? (
            <Button variant="outline" size="xs" disabled={state() === "Checking"} onPress={() => void check()}>
              {reconcileAllowed() ? tr("Check submission") : tr("Check again")}
            </Button>
          ) : null
        }
        <Button
          variant="ghost"
          size="xs"
          iconOnly
          testID="terminal.clear"
          accessibilityLabel={tr("Clear terminal")}
          tooltip={<Tooltip>{tr("Clear terminal")}</Tooltip>}
          onPress={() => ref?.reset()}
        >
          <Icon icon={Eraser} size={13} class={iconClassFor(colorScheme(), "muted")} />
        </Button>
        <Button
          variant="ghost"
          size="xs"
          iconOnly
          testID="terminal.close"
          accessibilityLabel={tr("Close terminal")}
          tooltip={<Tooltip>{tr("Close terminal")}</Tooltip>}
          onPress={props.close}
        >
          <Icon icon={X} size={14} class={iconClassFor(colorScheme(), "muted")} />
        </Button>
      </View>

      {/* 独立运行状态、退出码、清理与阶段诊断行（对齐 Electron 状态条） */}
      {() => {
        if (!showStatusStrip()) return null;
        const scheme = colorScheme();
        const palette = surfacePalette(scheme);
        const isWarning = Boolean(rejection()) || state() === "Cleanup unknown";
        return (
          <View
            testID="terminal.status"
            style={{
              flexDirection: "row",
              flexWrap: "wrap",
              alignItems: "center",
              gap: 10,
              paddingLeft: 12,
              paddingRight: 12,
              paddingTop: 5,
              paddingBottom: 5,
              borderBottomWidth: hairlineTokens(scheme).width,
              borderColor: isWarning ? calmNoticeColors(scheme).border : hairlineTokens(scheme).resting,
              backgroundColor: isWarning ? calmNoticeColors(scheme).bg : elevationLadder(scheme).L1,
            }}
          >
            <Text
              role="status"
              style={{
                fontSize: tokens.typography.micro,
                color: isWarning ? calmNoticeColors(scheme).text : palette.muted,
              }}
            >
              {statusSummary()}
            </Text>
            {rejection() ? (
              <Text
                testID="terminal.diagnostic"
                role="alert"
                style={{
                  fontSize: tokens.typography.micro,
                  color: calmNoticeColors(scheme).text,
                }}
              >
                {rejection().split(" (")[0].split(" · ").map(part => /^(connect|hello|capability|attach|processStart)\/[A-Z_]+$/.test(part) ? part : statusText(part)).join(" · ")}
              </Text>
            ) : null}
            {reconcileAllowed() ? (
              <Text
                testID="terminal.reconcile-hint"
                style={{ fontSize: tokens.typography.micro, color: calmNoticeColors(scheme).text }}
              >
                {tr("The original terminal request is still being reconciled. It will clear only after confirmed cleanup.")}
              </Text>
            ) : null}
          </View>
        );
      }}

      {/* 终端视口区（带克制内边距，避免文字紧贴面板边缘） */}
      <View style={{ flex: 1, padding: 8, backgroundColor: surfacePalette(colorScheme()).bg }}>
        <Terminal
          ref={(value) => {
            ref = value;
            if (value && props.initialPreview?.output) {
              value.write(props.initialPreview.output);
            }
          }}
          style={{ flex: 1 }}
          accessibilityLabel={tr("Local terminal")}
          sendComposing={terminalOptions.sendComposing}
          readOnly={state() !== "Running"}
          onData={({ data }) => {
            if (state() === "Running") session?.input.write(data);
          }}
          onResize={(value) => {
            size = value;
            if (state() === "Running") session?.input.resize(value);
          }}
        />
      </View>
    </View>
  );
}
