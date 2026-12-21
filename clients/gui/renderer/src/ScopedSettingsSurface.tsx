import { useCallback, useEffect, useRef, useState } from "react";
import { useI18n } from "./i18n/IntlProvider.js";
import {
  call,
  outcomeUnknown,
  type Action,
  type CommandName,
  type CommandParams,
  type CommandResponse,
  type PlatformServices,
  type Snapshot,
} from "./services.js";
import { GeneralSettings } from "./settings/DisplaySettings.js";
import {
  ScopedSettingsWorkspace,
  type PendingUnknownEntry,
  type ReconcileBanner,
  type ScopedWriteDomain,
} from "./settings/ScopedSettingsWorkspace.js";
import { SettingsPage } from "./settings/SettingsWorkspace.js";

const SCOPED_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SCOPED_NIL_UUID = "00000000-0000-0000-0000-000000000000";

const SCOPED_CONTROL_KEYS_BY_DOMAIN: Record<ScopedWriteDomain, ReadonlySet<string>> = {
  library: new Set([
    "preventSleep",
    "terminalFontFamily",
    "terminalInheritSystemProfile",
    "browserFullAddress",
    "browserLinkTarget",
    "browserLocalTarget",
    "busyEnter",
    "turnNotifications",
    "notificationSound",
    "permissionNotifications",
    "questionNotifications",
    "taskNotifications",
  ]),
  worktree: new Set(["branchPrefix"]),
  providers: new Set(["default"]),
  trajectory: new Set(["setEnabled", "retry"]),
};

type ScopedPendingUnknownDelivery = {
  commandId: string;
  domain: ScopedWriteDomain;
  controlKey?: string;
};

type ScopedReconcileDelivery = ScopedPendingUnknownDelivery & {
  status: "accepted" | "rejected" | "stillUnknown";
};

type ScopedReconcileWindow = Window & {
  arealApplyScopedReconcile?: (payload: ScopedReconcileDelivery) => boolean;
  arealApplyScopedPendingUnknowns?: (records: ScopedPendingUnknownDelivery[]) => boolean;
  __arealPendingScopedUnknowns?: ScopedPendingUnknownDelivery[];
};

function resolveScopedWriteDescriptor(
  name: string,
  params: unknown,
): { domain: ScopedWriteDomain; controlKey: string; token: string } | null {
  const obj = params && typeof params === "object" ? (params as Record<string, unknown>) : null;
  const op = obj && "operation" in obj ? String(obj.operation) : "";
  if (name === "library" && op === "settings" && typeof obj?.key === "string") {
    const key = obj.key;
    if (SCOPED_CONTROL_KEYS_BY_DOMAIN.library.has(key)) {
      return { domain: "library", controlKey: `library:${key}`, token: key };
    }
    return { domain: "library", controlKey: "library:*", token: "" };
  }
  if (name === "workspace" && op === "worktreeSettings") {
    return { domain: "worktree", controlKey: "worktree:branchPrefix", token: "branchPrefix" };
  }
  if (name === "providers" && (op === "default" || op === "defaultAndApply")) {
    return { domain: "providers", controlKey: "providers:default", token: "default" };
  }
  if (name === "trajectory" && (op === "setEnabled" || op === "retry")) {
    return { domain: "trajectory", controlKey: `trajectory:${op}`, token: op };
  }
  return null;
}

function buildReconcileHintMessage(
  commandId: string,
  domain: ScopedWriteDomain,
  controlKey: string,
): string {
  const suffix = controlKey.startsWith(`${domain}:`) ? controlKey.slice(domain.length + 1) : "";
  if (suffix && SCOPED_CONTROL_KEYS_BY_DOMAIN[domain].has(suffix)) {
    return `hint:reconcileCommand:${commandId}:${domain}:${suffix}`;
  }
  return `hint:reconcileCommand:${commandId}:${domain}`;
}

export default function ScopedSettingsSurface({
  services,
  snapshot,
  scoped,
  onExit,
}: {
  services: PlatformServices;
  snapshot?: Snapshot;
  scoped?: boolean;
  onExit: () => void;
}) {
  const { t } = useI18n();
  // 限域未决锁存于外层，重连与重载均不丢失。
  const [pendingUnknowns, setPendingUnknowns] = useState<Record<string, PendingUnknownEntry>>({});
  const pendingUnknownsRef = useRef(pendingUnknowns);
  pendingUnknownsRef.current = pendingUnknowns;
  const [reconcileBanners, setReconcileBanners] = useState<
    Partial<Record<ScopedWriteDomain, ReconcileBanner>>
  >({});
  const [reconcileRefreshSeq, setReconcileRefreshSeq] = useState(0);

  const registerUnknownWrite = useCallback(
    (controlKey: string, domain: ScopedWriteDomain, commandId: string) => {
      if (pendingUnknownsRef.current[controlKey]?.commandId === commandId) return;
      const entry: PendingUnknownEntry = {
        commandId,
        domain,
        controlKey,
        checking: true,
        stillPending: false,
      };
      pendingUnknownsRef.current = { ...pendingUnknownsRef.current, [controlKey]: entry };
      setReconcileBanners((prev) => {
        if (!(domain in prev)) return prev;
        const next = { ...prev };
        delete next[domain];
        return next;
      });
      setPendingUnknowns((prev) => {
        if (prev[controlKey]?.commandId === commandId) return prev;
        return { ...prev, [controlKey]: entry };
      });
      window.nsh?.postMessage(buildReconcileHintMessage(commandId, domain, controlKey));
    },
    [],
  );

  const requestReconcile = useCallback((controlKey: string) => {
    setPendingUnknowns((prev) => {
      const entry = prev[controlKey];
      if (!entry) return prev;
      window.nsh?.postMessage(
        buildReconcileHintMessage(entry.commandId, entry.domain, entry.controlKey),
      );
      return {
        ...prev,
        [controlKey]: { ...entry, checking: true },
      };
    });
  }, []);

  useEffect(() => {
    if (!scoped) return;
    const bridgeWindow = window as ScopedReconcileWindow;
    const applyPending = (records: ScopedPendingUnknownDelivery[]) => {
      if (!Array.isArray(records)) return false;
      const valid: PendingUnknownEntry[] = [];
      for (const item of records) {
        if (
          !item ||
          typeof item !== "object" ||
          typeof item.commandId !== "string" ||
          item.commandId === SCOPED_NIL_UUID ||
          !SCOPED_UUID_PATTERN.test(item.commandId)
        ) {
          continue;
        }
        if (
          item.domain !== "library" &&
          item.domain !== "worktree" &&
          item.domain !== "providers" &&
          item.domain !== "trajectory"
        ) {
          continue;
        }
        const suffix =
          typeof item.controlKey === "string" &&
          SCOPED_CONTROL_KEYS_BY_DOMAIN[item.domain].has(item.controlKey)
            ? item.controlKey
            : "*";
        valid.push({
          commandId: item.commandId,
          domain: item.domain,
          controlKey: `${item.domain}:${suffix}`,
          checking: false,
          stillPending: true,
        });
      }
      if (valid.length === 0) return false;
      setPendingUnknowns((prev) => {
        const next = { ...prev };
        for (const entry of valid) {
          if (!Object.values(next).some((row) => row.commandId === entry.commandId)) {
            next[entry.controlKey] = entry;
          }
        }
        return next;
      });
      return true;
    };
    const applyReconcile = (payload: ScopedReconcileDelivery) => {
      if (!payload || typeof payload !== "object") return false;
      if (
        typeof payload.commandId !== "string" ||
        payload.commandId === SCOPED_NIL_UUID ||
        !SCOPED_UUID_PATTERN.test(payload.commandId)
      ) {
        return false;
      }
      if (
        payload.domain !== "library" &&
        payload.domain !== "worktree" &&
        payload.domain !== "providers" &&
        payload.domain !== "trajectory"
      ) {
        return false;
      }
      if (
        payload.status !== "accepted" &&
        payload.status !== "rejected" &&
        payload.status !== "stillUnknown"
      ) {
        return false;
      }
      setPendingUnknowns((prev) => {
        const matchKey = Object.keys(prev).find((k) => prev[k].commandId === payload.commandId);
        if (!matchKey) return prev;
        if (payload.status === "stillUnknown") {
          return {
            ...prev,
            [matchKey]: { ...prev[matchKey], checking: false, stillPending: true },
          };
        }
        const next = { ...prev };
        delete next[matchKey];
        return next;
      });
      if (payload.status === "accepted") {
        setReconcileBanners((prev) => ({
          ...prev,
          [payload.domain]: { tone: "info", message: t("settings.scoped.unknownConfirmed") },
        }));
        setReconcileRefreshSeq((seq) => seq + 1);
      } else if (payload.status === "rejected") {
        setReconcileBanners((prev) => ({
          ...prev,
          [payload.domain]: { tone: "error", message: t("settings.scoped.unknownRejected") },
        }));
      }
      return true;
    };
    bridgeWindow.arealApplyScopedReconcile = applyReconcile;
    bridgeWindow.arealApplyScopedPendingUnknowns = applyPending;
    if (bridgeWindow.__arealPendingScopedUnknowns) {
      const queued = bridgeWindow.__arealPendingScopedUnknowns;
      delete bridgeWindow.__arealPendingScopedUnknowns;
      applyPending(queued);
    }
    return () => {
      if (bridgeWindow.arealApplyScopedReconcile === applyReconcile) {
        delete bridgeWindow.arealApplyScopedReconcile;
      }
      if (bridgeWindow.arealApplyScopedPendingUnknowns === applyPending) {
        delete bridgeWindow.arealApplyScopedPendingUnknowns;
      }
    };
  }, [scoped, t]);
  const action = useCallback<Action>(
    async <N extends CommandName, P extends CommandParams<N>>(
      name: N,
      params: P,
    ): Promise<CommandResponse<N, P>> => {
      const writeDesc = scoped ? resolveScopedWriteDescriptor(name, params) : null;
      try {
        const value =
          scoped && services.workbench
            ? await (async () => {
                const routed = await services.workbench!.call(
                  name,
                  params as Record<string, unknown>,
                );
                if (routed) return routed.value;
                const result = await services.command(name, params);
                if (!result.ok) throw Object.assign(new Error(result.error.message), result.error); // raw-error-ok: 传输层解码，不上屏
                return result.value;
              })()
            : await call(services, name, params);
        if (writeDesc) window.nsh?.postMessage("hint:refresh");
        return value as CommandResponse<N, P>;
      } catch (error) {
        if (writeDesc && outcomeUnknown(error) && error && typeof error === "object") {
          const commandId = (error as { commandId?: unknown }).commandId;
          if (
            typeof commandId === "string" &&
            commandId !== SCOPED_NIL_UUID &&
            SCOPED_UUID_PATTERN.test(commandId)
          ) {
            // 即使 WS 断开已先卸载 ScopedSettingsWorkspace，外层仍捕获原 commandId 并上交受信任父壳锁定核对。
            registerUnknownWrite(writeDesc.controlKey, writeDesc.domain, commandId);
          }
        }
        throw error;
      }
    },
    [services, scoped, registerUnknownWrite],
  );

  if (scoped && snapshot?.connection?.state !== "ready") {
    return <output aria-live="polite">{t("workspace.connecting")}</output>;
  }
  return scoped ? (
    <ScopedSettingsWorkspace
      services={services}
      snapshot={snapshot}
      action={action}
      pendingUnknowns={pendingUnknowns}
      reconcileBanners={reconcileBanners}
      reconcileRefreshSeq={reconcileRefreshSeq}
      onUnknownWrite={registerUnknownWrite}
      onReconcile={requestReconcile}
      onExit={onExit}
    />
  ) : (
    <div className="h-screen overflow-auto">
      <SettingsPage title={t("settings.title")}>
        <GeneralSettings
          settings={snapshot?.library?.settings}
          action={action}
          connected={services.capabilities?.library === true}
        />
      </SettingsPage>
    </div>
  );
}
