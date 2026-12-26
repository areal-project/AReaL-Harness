import { localizedStatus, tr } from "../../../shared/i18n";
import { Storage, View, cleanup, signal } from "nsh";
import { Badge, Button } from "nsh-longbridge";
import { SettingsNotice, type SettingsLocale } from "../../../components/settings-kit";
import { tokens } from "../../../ui-kit/desktopTokens";
import type { ShellHostAdapter } from "../../chat/types";
import type {
  SettingsContext,
  SettingsControlTarget,
  SettingsSnapshot,
  SettingsStorage,
  SettingsTransport,
} from "../controls";
import type { SettingsCopy } from "../copy";
import type { SharedSettingsPageContext } from "./GeneralAndAppearancePages";

export type SettingsPageHost = ShellHostAdapter & Partial<SettingsTransport>;

export function hasSettingsTransport(host: unknown): host is SettingsTransport {
  if (!host || typeof host !== "object") return false;
  const candidate = host as Partial<SettingsTransport>;
  return (
    typeof candidate.settingsRequest === "function" &&
    typeof candidate.connectionIdentity === "function"
  );
}

/**
 * 统一构造 Stage A 控制器的 SettingsContext：
 * - 优先消费真实 `host.settingsRequest` 与 `host.authority()?.hostId` / `host.connectionIdentity()`；
 * - 若测试夹具未注入 `settingsRequest`（如旧版只读 mock），仅允许本地偏好操作，所有远程调用在派发前 fail-closed 拒绝；
 * - 默认挂接 NSH Storage 持久化本地草稿/偏好（永不把整个快照或敏感 token 写入 Storage）。
 */
export function buildSettingsContext(
  ctx: Pick<SharedSettingsPageContext, "host" | "storage" | "native" | "sourceId">,
  targetOverrides?: Partial<
    Pick<SettingsControlTarget, "projectId" | "serviceGeneration" | "aliasProjectId" | "threadId">
  >,
): { context: SettingsContext; transportAvailable: boolean; targetKey: string } {
  const hostCandidate = ctx.host as SettingsPageHost;
  const transportAvailable = hasSettingsTransport(hostCandidate);
  const authority = ctx.host.authority?.();
  const identity = ctx.host.connectionIdentity?.() ?? {
    connectionId: "disconnected",
    generation: "offline",
  };
  const target: SettingsControlTarget = {
    hostId: authority?.hostId || "local-host",
    generation: identity.generation || "offline",
    connectionId: identity.connectionId || "disconnected",
    sourceId: ctx.sourceId?.() || "local",
    ...(targetOverrides?.projectId ? { projectId: targetOverrides.projectId } : {}),
    ...(targetOverrides?.serviceGeneration
      ? { serviceGeneration: targetOverrides.serviceGeneration }
      : {}),
    ...(targetOverrides?.aliasProjectId ? { aliasProjectId: targetOverrides.aliasProjectId } : {}),
    ...(targetOverrides?.threadId ? { threadId: targetOverrides.threadId } : {}),
  };

  const fallbackTransport: SettingsTransport = {
    settingsLocalAvailable: false,
    connectionIdentity: () => ({
      connectionId: target.connectionId,
      generation: target.generation,
    }),
    async settingsRequest() {
      const err = new Error(tr("Settings transport unavailable")) as Error & {
        notDispatched?: boolean;
        code?: string;
      };
      err.notDispatched = true;
      err.code = "UNAVAILABLE";
      throw err;
    },
  };

  const storage: SettingsStorage | undefined =
    ctx.storage !== undefined ? ctx.storage : (Storage as unknown as SettingsStorage);

  const targetKey = JSON.stringify([
    target.hostId,
    target.generation,
    target.connectionId,
    target.sourceId,
    target.projectId ?? null,
    target.serviceGeneration ?? null,
    target.aliasProjectId ?? null,
    target.threadId ?? null,
    transportAvailable,
  ]);

  return {
    context: {
      host: transportAvailable ? hostCandidate : fallbackTransport,
      target,
      storage,
      native: ctx.native,
    },
    transportAvailable,
    targetKey,
  };
}

export type BaseSettingsController = {
  snapshot(): SettingsSnapshot;
  subscribe(listener: () => void): () => void;
  checkReceipt(): Promise<boolean>;
  abandon(requestId: string): boolean;
  flushed(): Promise<void>;
};

/**
 * 统一绑定 Stage A 控制器生命周期：
 * - 目标/连接变更时自动重建控制器，并清理旧订阅与旧轮询；
 * - 卸载时同步调用 `unsubscribe()` 与 `stopWatch()`；
 * - 启动时严格按 `await restore()` -> `init()` 顺序执行。
 */
export function useScopedController<T extends BaseSettingsController>(params: {
  resolve: () => { context: SettingsContext; targetKey: string; transportAvailable: boolean };
  create: (ctx: SettingsContext) => T;
  onStart?: (controller: T, transportAvailable: boolean) => Promise<(() => void) | void> | (() => void) | void;
}): {
  controller: () => T;
  snapshot: () => SettingsSnapshot;
  transportAvailable: () => boolean;
} {
  const initialResolved = params.resolve();
  let disposed = false;
  let activeKey = initialResolved.targetKey;
  let activeController: T = params.create(initialResolved.context);
  let unsubscribe: (() => void) | null = null;
  let stopWatch: (() => void) | null = null;
  let startSeq = 0;

  const snap = signal({ owner: activeController, value: activeController.snapshot() });
  const avail = signal<boolean>(initialResolved.transportAvailable);

  const tearDown = () => {
    startSeq += 1;
    if (stopWatch) {
      stopWatch();
      stopWatch = null;
    }
    if (unsubscribe) {
      unsubscribe();
      unsubscribe = null;
    }
  };

  const wireActive = (ctrl: T, transportAvailable: boolean) => {
    unsubscribe = ctrl.subscribe(() => {
      if (!disposed && activeController === ctrl) {
        snap.set({ owner: ctrl, value: ctrl.snapshot() });
      }
    });
    const mySeq = ++startSeq;
    if (params.onStart) {
      queueMicrotask(() => {
        if (disposed || startSeq !== mySeq || activeController !== ctrl) return;
        void Promise.resolve(params.onStart?.(ctrl, transportAvailable))
          .then((stopper) => {
            if (typeof stopper === "function") {
              if (disposed || startSeq !== mySeq || activeController !== ctrl) {
                stopper();
              } else {
                stopWatch = stopper;
              }
            }
          })
          .catch(() => {});
      });
    }
  };

  wireActive(activeController, initialResolved.transportAvailable);

  const ensureController = (): T => {
    const resolved = params.resolve();
    if (activeKey === resolved.targetKey) {
      return activeController;
    }
    tearDown();
    activeKey = resolved.targetKey;
    const next = params.create(resolved.context);
    activeController = next;
    queueMicrotask(() => {
      if (!disposed && activeController === next) {
        avail.set(resolved.transportAvailable);
        snap.set({ owner: next, value: next.snapshot() });
      }
    });
    wireActive(next, resolved.transportAvailable);
    return next;
  };

  cleanup(() => {
    disposed = true;
    tearDown();
  });

  return {
    controller: ensureController,
    snapshot: () => {
      const c = ensureController();
      const s = snap();
      return s.owner === c ? s.value : c.snapshot();
    },
    transportAvailable: () => {
      ensureController();
      return avail();
    },
  };
}

export function formatSettingsError(code: string | undefined, locale: SettingsLocale): string {
  return localizedStatus(code ?? "", locale);
}

export function ControllerOperationBar(props: {
  testIDPrefix: string;
  controller: () => BaseSettingsController;
  snapshot: () => SettingsSnapshot;
  copy: () => SettingsCopy;
  locale: () => SettingsLocale;
  olderHost?: boolean;
  localError?: () => string;
  localNotice?: () => string;
  canCheckReceipt?: boolean;
}) {
  type Check = { owner: BaseSettingsController; requestId: string };
  const pending = signal<Check | null>(null);
  const checking = () => {
    const check = pending();
    return !!check && check.owner === props.controller() &&
      check.requestId === props.snapshot().operation?.requestId;
  };
  const receiptFeedback = signal<(Check & { tone: "info" | "success" | "error"; text: string }) | null>(null);
  let disposed = false;
  cleanup(() => { disposed = true; });

  const handleCheck = async () => {
    const owner = props.controller();
    const original = owner.snapshot().operation;
    if (checking() || original?.state !== "unknown") return;
    const check = { owner, requestId: original.requestId };
    pending.set(check);
    receiptFeedback.set(null);
    try {
      const settled = await owner.checkReceipt();
      if (disposed || pending() !== check || owner !== props.controller()) return;
      const { operation, lastRequestId } = owner.snapshot();
      if (operation && operation.requestId !== check.requestId) return;
      if (settled && operation?.state === "settled") {
        receiptFeedback.set({ ...check, tone: "error", text: props.copy().unknownRejected });
      } else if (settled && !operation && lastRequestId === check.requestId) {
        receiptFeedback.set({ ...check, tone: "success", text: props.copy().unknownConfirmed });
      } else if (operation?.state === "unknown") {
        receiptFeedback.set({ ...check, tone: "info", text: props.copy().unknownStillPending });
      }
    } finally {
      if (!disposed && pending() === check) pending.set(null);
    }
  };

  const handleAbandon = () => {
    const op = props.snapshot().operation;
    if (!op || op.state !== "unknown") return;
    props.controller().abandon(op.requestId);
    receiptFeedback.set(null);
  };

  return (
    <View style={{ gap: tokens.spacing.sm }}>
      {() => {
        const { operation, lastRequestId, errors } = props.snapshot();
        const feedback = receiptFeedback();
        // 切回原会话时，拒绝仍由原账本的 settled 记录证明。
        const fb = operation?.kind === "configure" && operation.state === "settled" && !errors.write
          ? { tone: "error" as const, text: props.copy().unknownRejected }
          : feedback?.owner === props.controller() &&
              feedback.requestId === (operation?.requestId ?? lastRequestId) ? feedback : null;
        return fb ? (
          <SettingsNotice
            testID={`${props.testIDPrefix}.receiptFeedback`}
            tone={fb.tone}
            message={fb.text}
            compact
          />
        ) : null;
      }}
      {() => {
        const op = props.snapshot().operation;
        if (!op || op.state !== "unknown") return null;
        return (
          <SettingsNotice
            testID={`${props.testIDPrefix}.unknown`}
            tone="warning"
            title={props.copy().unknownPendingTitle}
            message={`${props.copy().unknownPendingBody} ${props.copy().unknownAbandonHint}`}
            action={
              <View style={{ flexDirection: "row", gap: tokens.spacing.xs }}>
                {props.canCheckReceipt !== false ? (
                  <Button
                    testID={`${props.testIDPrefix}.checkReceipt`}
                    variant="outline"
                    size="xs"
                    disabled={checking()}
                    onPress={() => void handleCheck()}
                  >
                    {checking() ? props.copy().checkingStatus : props.copy().checkStatus}
                  </Button>
                ) : null}
                <Button
                  testID={`${props.testIDPrefix}.abandon`}
                  variant="destructive"
                  size="xs"
                  disabled={checking()}
                  onPress={handleAbandon}
                >
                  {props.copy().unknownAbandon}
                </Button>
              </View>
            }
          />
        );
      }}
      {() => {
        const localErr = props.localError?.() ?? "";
        const snapErrors = props.snapshot().errors;
        const firstErrKey = Object.keys(snapErrors).find(key =>
          !props.olderHost || key === "write" || snapErrors[key] !== "UNAVAILABLE");
        if (props.olderHost && localErr === "UNAVAILABLE" && !snapErrors.write) return null;
        const msg =
          localErr || (firstErrKey ? formatSettingsError(snapErrors[firstErrKey], props.locale()) : "");
        return msg ? (
          <SettingsNotice testID={`${props.testIDPrefix}.error`} tone="error" message={msg} compact />
        ) : null;
      }}
      {() => {
        const note = props.localNotice?.() ?? "";
        return note ? (
          <SettingsNotice
            testID={`${props.testIDPrefix}.notice`}
            tone="success"
            message={note}
            compact
          />
        ) : null;
      }}
    </View>
  );
}

export function NativeCapabilityBadge(props: {
  available: boolean;
  copy: SettingsCopy;
  testID?: string;
}) {
  return (
    <Badge
      testID={props.testID}
      variant={props.available ? "secondary" : "outline"}
      accessibilityHint={props.available ? undefined : props.copy.nativeUnavailable}
    >
      {props.available ? props.copy.enabled : props.copy.nativeUnavailableLabel}
    </Badge>
  );
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

export function formatDurationMs(ms: number, locale: SettingsLocale): string {
  const zh = locale === "zh-CN";
  if (!Number.isFinite(ms) || ms <= 0) return zh ? "0 分钟" : "0m";
  if (ms < 60_000) return zh ? "< 1 分钟" : "< 1m";
  const mins = Math.floor(ms / 60_000);
  const hours = Math.floor(mins / 60);
  const rem = mins % 60;
  if (hours === 0) return zh ? `${mins} 分钟` : `${mins}m`;
  return zh ? `${hours} 小时 ${rem} 分钟` : `${hours}h ${rem}m`;
}
