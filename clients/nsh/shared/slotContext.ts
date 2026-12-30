import { keymap } from "nsh";
import {
  createScopedDomainTransport,
  type DomainConnectionState,
  type DomainTransport,
} from "./domainTransport";
import {
  translateFeatureKey,
  translateWithCatalog,
  type FeatureLocaleCatalog,
} from "./featureI18n";
import type { FocusDecision, WindowFocusGuard } from "./focusGuard";
import { preDispatchError } from "./hostRpcError";
import { uiLocale } from "./i18n";

export type SlotKind = "RightPaneTab" | "SettingsSection" | "CommandAction";

export interface SlotFocusScope {
  readonly scopeId: string;
  readonly windowId: string;
  isComposing(): boolean;
  setComposing(composing: boolean): void;
  canRestoreFocus(): FocusDecision;
  restoreFocusIfSafe(applyFocus: () => void): FocusDecision;
  requestComposerFocus(): FocusDecision;
}

export interface SlotContext {
  readonly featureId: string;
  readonly slotKind: SlotKind;
  readonly slotId: string;
  readonly projectId: string | null;
  readonly navigationEpoch: number;
  readonly serviceGeneration: string | null;
  isCurrent(): boolean;
  onDispose(cleanupFn: () => void): () => void;
  registerShortcut(
    shortcut: string,
    handler: () => void,
    options?: { readonly description?: string },
  ): () => void;
  readonly focusScope: SlotFocusScope;
  readonly transport: DomainTransport;
  t(key: string, ...args: unknown[]): string;
}

const OFFLINE_CONNECTION_STATE: DomainConnectionState = Object.freeze({
  phase: "disconnected",
  connectionEpoch: 0,
  hostId: null,
  hostGeneration: null,
  connectionId: null,
  domainsV1Negotiated: false,
  nativeParent: false,
  readOnly: false,
});

export function createUnavailableDomainTransport(
  reason = "DomainTransport unavailable",
): DomainTransport {
  return {
    getConnectionState: () => OFFLINE_CONNECTION_STATE,
    onConnectionStateChange: () => () => {},
    async call() {
      throw Object.assign(preDispatchError(reason), {
        code: "CAPABILITY_UNAVAILABLE",
        submissionUnknown: false,
      });
    },
    async mutate() {
      throw Object.assign(preDispatchError(reason), {
        code: "CAPABILITY_UNAVAILABLE",
        submissionUnknown: false,
      });
    },
    async receipt() {
      throw Object.assign(preDispatchError(reason), {
        code: "CAPABILITY_UNAVAILABLE",
        submissionUnknown: false,
      });
    },
    async watch() {
      throw Object.assign(preDispatchError(reason), {
        code: "CAPABILITY_UNAVAILABLE",
        submissionUnknown: false,
      });
    },
    async subscribe() {
      throw Object.assign(preDispatchError(reason), {
        code: "CAPABILITY_UNAVAILABLE",
        submissionUnknown: false,
      });
    },
    async unsubscribe() {
      throw Object.assign(preDispatchError(reason), {
        code: "CAPABILITY_UNAVAILABLE",
        submissionUnknown: false,
      });
    },
  };
}

export type KeymapBinder = (shortcut: string, handler: () => void) => () => void;

function defaultBindKeymap(shortcut: string, handler: () => void): () => void {
  try {
    if (typeof keymap?.bind === "function") {
      return keymap.bind(shortcut, handler, { when: "always" });
    }
  } catch {
    // Headless unit tests without an active NSH root fall back to manual dispatch.
  }
  return () => {};
}

export interface CreateScopedSlotContextOptions {
  readonly featureId: string;
  readonly slotKind: SlotKind;
  readonly slotId: string;
  readonly projectId: string | null;
  readonly navigationEpoch: number;
  readonly serviceGeneration: string | null;
  readonly focusGuard: WindowFocusGuard;
  readonly getCurrentProjectId: () => string | null;
  readonly getCurrentNavigationEpoch: () => number;
  readonly getCurrentServiceGeneration: (projectId: string | null) => string | null;
  readonly isShellDisposed?: () => boolean;
  readonly requestComposerFocus?: () => FocusDecision;
  readonly baseTransport?: DomainTransport;
  readonly i18nCatalog?: FeatureLocaleCatalog;
  readonly bindKeymap?: KeymapBinder;
}

export interface ManagedSlotContext {
  readonly context: SlotContext;
  dispose(): void;
  isDisposed(): boolean;
  dispatchShortcut(shortcut: string): boolean;
}

let nextSlotScopeSeq = 0;

/**
 * Creates a strictly scoped `SlotContext` (`D4`) for `RightPaneTab`, `SettingsSection`, and `CommandAction`:
 * - invalidates across `Project A -> B -> A` switches, cold-project activation (`null -> gen`), and unmount,
 * - blocks shortcut execution and async focus theft during CJK IME composition (`focusGuard.isComposing()`),
 * - deterministically runs all registered `onDispose` callbacks, unbinds shortcuts, and disposes domain watches.
 */
export function createScopedSlotContext(
  options: CreateScopedSlotContextOptions,
): ManagedSlotContext {
  const scopeId = `${options.featureId}:${options.slotKind}:${options.slotId}#${++nextSlotScopeSeq}`;
  const capturedProjectId = options.projectId;
  const capturedNavEpoch = options.navigationEpoch;
  const capturedServiceGeneration = options.serviceGeneration;
  const capturedWindowGeneration = options.focusGuard.getWindowGeneration();
  const capturedFocusToken = options.focusGuard.captureToken();
  const bindKeymap = options.bindKeymap ?? defaultBindKeymap;

  let disposed = false;
  const disposers = new Set<() => void>();
  const shortcutHandlers = new Map<string, Set<() => void>>();

  const isCurrent = (): boolean => {
    if (disposed) return false;
    if (options.isShellDisposed?.()) return false;
    if (options.getCurrentNavigationEpoch() !== capturedNavEpoch) return false;
    if (options.getCurrentProjectId() !== capturedProjectId) return false;
    if (options.getCurrentServiceGeneration(capturedProjectId) !== capturedServiceGeneration) {
      return false;
    }
    if (options.focusGuard.getWindowGeneration() !== capturedWindowGeneration) {
      return false;
    }
    return true;
  };

  const onDispose = (cleanupFn: () => void): (() => void) => {
    if (disposed) {
      try {
        cleanupFn();
      } catch {
        // Isolate disposer failure.
      }
      return () => {};
    }
    disposers.add(cleanupFn);
    return () => {
      disposers.delete(cleanupFn);
    };
  };

  const canDispatchShortcut = (): boolean => {
    if (!isCurrent()) return false;
    if (options.focusGuard.isComposing()) return false;
    return options.focusGuard.canDispatchAction("create", capturedWindowGeneration).allowed;
  };

  const registerShortcut = (shortcut: string, handler: () => void): (() => void) => {
    const normalized = shortcut.trim().toLowerCase();
    if (!normalized) {
      throw preDispatchError("SlotContext.registerShortcut requires a non-empty shortcut");
    }
    if (disposed) return () => {};

    const guarded = () => {
      if (!canDispatchShortcut()) return;
      handler();
    };

    let bucket = shortcutHandlers.get(normalized);
    if (!bucket) {
      bucket = new Set();
      shortcutHandlers.set(normalized, bucket);
    }
    bucket.add(guarded);
    const unbindNative = bindKeymap(shortcut.trim(), guarded);

    let active = true;
    const unregister = () => {
      if (!active) return;
      active = false;
      const currentBucket = shortcutHandlers.get(normalized);
      if (currentBucket) {
        currentBucket.delete(guarded);
        if (currentBucket.size === 0) shortcutHandlers.delete(normalized);
      }
      try {
        unbindNative();
      } catch {
        // Ignore duplicate native unbind errors.
      }
    };
    const removeOnDispose = onDispose(unregister);
    return () => {
      removeOnDispose();
      unregister();
    };
  };

  const focusScope: SlotFocusScope = Object.freeze({
    scopeId,
    windowId: options.focusGuard.windowId,
    isComposing: () => options.focusGuard.isComposing(),
    setComposing(composing: boolean) {
      if (disposed && composing) return;
      options.focusGuard.setSlotComposing(scopeId, composing);
    },
    canRestoreFocus(): FocusDecision {
      if (!isCurrent()) {
        return { allowed: false, reason: "thread_generation_mismatch" };
      }
      return options.focusGuard.canRestoreFocus(capturedFocusToken, "other");
    },
    restoreFocusIfSafe(applyFocus: () => void): FocusDecision {
      if (!isCurrent()) {
        return { allowed: false, reason: "thread_generation_mismatch" };
      }
      return options.focusGuard.restoreIfSafe(capturedFocusToken, applyFocus, "other");
    },
    requestComposerFocus(): FocusDecision {
      if (!isCurrent()) {
        return { allowed: false, reason: "thread_generation_mismatch" };
      }
      if (options.focusGuard.isComposing()) {
        return { allowed: false, reason: "ime_composing" };
      }
      if (options.requestComposerFocus) {
        return options.requestComposerFocus();
      }
      return options.focusGuard.canRestoreFocus(capturedFocusToken, "composer");
    },
  });

  const transport = createScopedDomainTransport(
    options.baseTransport ?? createUnavailableDomainTransport(),
    {
      projectId: capturedProjectId,
      serviceGeneration: capturedServiceGeneration,
      isCurrent,
      onDispose,
    },
  );

  const t = (key: string, ...args: unknown[]): string => {
    if (options.i18nCatalog) {
      return translateWithCatalog(options.i18nCatalog, key, uiLocale(), ...args);
    }
    return translateFeatureKey(options.featureId, key, ...args);
  };

  const context: SlotContext = Object.freeze({
    featureId: options.featureId,
    slotKind: options.slotKind,
    slotId: options.slotId,
    projectId: capturedProjectId,
    navigationEpoch: capturedNavEpoch,
    serviceGeneration: capturedServiceGeneration,
    isCurrent,
    onDispose,
    registerShortcut,
    focusScope,
    transport,
    t,
  });

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    options.focusGuard.setSlotComposing(scopeId, false);
    const pending = [...disposers];
    disposers.clear();
    for (let i = pending.length - 1; i >= 0; i -= 1) {
      try {
        pending[i]();
      } catch {
        // Isolate disposer errors so all teardowns run.
      }
    }
    shortcutHandlers.clear();
  };

  const dispatchShortcut = (shortcut: string): boolean => {
    const normalized = shortcut.trim().toLowerCase();
    const handlers = shortcutHandlers.get(normalized);
    if (!handlers || handlers.size === 0 || !canDispatchShortcut()) {
      return false;
    }
    for (const fn of [...handlers]) {
      fn();
    }
    return true;
  };

  return {
    context,
    dispose,
    isDisposed: () => disposed,
    dispatchShortcut,
  };
}
