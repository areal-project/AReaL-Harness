import { requireLowerUuid } from "./commandIdentity";
import { isPlainRecord, preDispatchError, transportError } from "./hostRpcError";

const DOMAIN_NAME_PATTERN = /^[a-z_][a-z0-9_-]{0,63}$/;
const METHOD_NAME_PATTERN = /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/;

export type DomainScope =
  | { readonly kind: "host" }
  | {
      readonly kind: "project";
      readonly projectId: string;
      readonly serviceGeneration?: string;
      readonly gatewayGeneration?: string;
      readonly grantRevision?: number;
    };

export type DomainWireContext = {
  readonly projectId: string;
  readonly serviceGeneration?: string;
  readonly gatewayGeneration?: string;
  readonly grantRevision?: number;
};

export type DomainConnectionPhase = "connecting" | "connected" | "disconnected";

export interface DomainConnectionState {
  readonly phase: DomainConnectionPhase;
  readonly connectionEpoch: number;
  readonly hostId: string | null;
  readonly hostGeneration: string | null;
  readonly connectionId: string | null;
  readonly domainsV1Negotiated: boolean;
  readonly nativeParent: boolean;
  readonly readOnly: boolean;
}

export type DomainCallSpec<TParams extends Record<string, unknown> = Record<string, unknown>> =
  | {
      readonly kind: "query";
      readonly domain: string;
      readonly method: string;
      readonly scope: DomainScope;
      readonly params: TParams;
    }
  | {
      readonly kind: "mutation";
      readonly domain: string;
      readonly method: string;
      readonly scope: DomainScope;
      readonly commandId: string;
      readonly params: TParams;
    };

export interface DomainReceiptQuery {
  readonly commandId: string;
  readonly scope: DomainScope;
  readonly expectedDomain?: string;
  readonly expectedMethod?: string;
  readonly expectedTarget?: string;
  readonly expectedPayloadSha256?: string;
}

export interface DomainReceiptError {
  readonly code: string;
  readonly message: string;
  readonly noMutation: boolean;
}

export interface DomainReceiptResponse<TResult = unknown> {
  readonly commandId: string;
  readonly admissionState: "accepted" | "rejected" | "unknown" | "notFound";
  readonly submissionUnknown: boolean;
  readonly domain?: string;
  readonly method?: string;
  readonly target?: string;
  readonly payloadSha256?: string;
  readonly result?: TResult;
  readonly error?: DomainReceiptError;
}

export type DomainInvalidationReason =
  | "SEQ_GAP"
  | "STALE_GENERATION"
  | "GRANT_CHANGED"
  | "BACKPRESSURE_OVERFLOW"
  | "TRANSPORT_DISCONNECTED";

export interface DomainInvalidationEvent {
  readonly subscriptionId: string;
  readonly domain: string;
  readonly method: string;
  readonly hostGeneration: string;
  readonly reason: DomainInvalidationReason;
  readonly latestSeq?: number;
}

export interface DomainDeltaEvent<TDelta = unknown> {
  readonly subscriptionId: string;
  readonly domain: string;
  readonly method: string;
  readonly hostGeneration: string;
  readonly serviceGeneration?: string;
  readonly seq: number;
  readonly replaceable: boolean;
  readonly payload: TDelta;
}

export interface DomainSubscribeSpec<
  TParams extends Record<string, unknown> = Record<string, unknown>,
  TBaseline = unknown,
  TDelta = TBaseline,
> {
  readonly domain: string;
  readonly method: string;
  readonly scope: DomainScope;
  readonly params: TParams;
  readonly onBaseline?: (snapshot: TBaseline, meta: { subscriptionId: string; baselineSeq: number; hostGeneration: string; serviceGeneration?: string }) => void;
  readonly onDelta: (payload: TDelta, event: DomainDeltaEvent<TDelta>) => void;
  readonly onInvalidate?: (event: DomainInvalidationEvent) => void;
}

export interface DomainSubscriptionHandle<TBaseline = unknown> {
  readonly subscriptionId: string;
  readonly domain: string;
  readonly method: string;
  readonly hostGeneration: string;
  readonly serviceGeneration?: string;
  readonly baselineSeq: number;
  readonly snapshot: TBaseline;
  isDisposed(): boolean;
  dispose(): Promise<void>;
}

export interface DomainMutationSpec<
  TParams extends Record<string, unknown> = Record<string, unknown>,
> {
  readonly domain: string;
  readonly method: string;
  readonly scope: DomainScope;
  readonly commandId: string;
  readonly params: TParams;
}

/**
 * Neutral transport-agnostic `domainsV1` interface shared across macOS NSH (`LoopbackWsTransport`)
 * and iOS Mobile NSH (wrapping native Rust `HarnessCoordinator`).
 */
export interface DomainTransport {
  getConnectionState(): DomainConnectionState;
  onConnectionStateChange(listener: (state: DomainConnectionState) => void): () => void;
  call<TParams extends Record<string, unknown>, TResult = unknown>(
    spec: DomainCallSpec<TParams>,
  ): Promise<TResult>;
  mutate<TParams extends Record<string, unknown>, TResult = unknown>(
    spec: DomainMutationSpec<TParams>,
  ): Promise<TResult>;
  receipt<TResult = unknown>(query: DomainReceiptQuery): Promise<DomainReceiptResponse<TResult>>;
  watch<
    TParams extends Record<string, unknown>,
    TBaseline = unknown,
    TDelta = TBaseline,
  >(
    spec: DomainSubscribeSpec<TParams, TBaseline, TDelta>,
  ): Promise<DomainSubscriptionHandle<TBaseline>>;
  subscribe<
    TParams extends Record<string, unknown>,
    TBaseline = unknown,
    TDelta = TBaseline,
  >(
    spec: DomainSubscribeSpec<TParams, TBaseline, TDelta>,
  ): Promise<DomainSubscriptionHandle<TBaseline>>;
  unsubscribe(subscriptionId: string): Promise<void>;
}

export function formatDomainWireMethod(domain: string, method: string): {
  domain: string;
  method: string;
  wireMethod: string;
} {
  let cleanDomain = domain.trim();
  let cleanMethod = method.trim();
  if (cleanMethod.startsWith("domain.")) {
    const parts = cleanMethod.split(".");
    if (parts.length !== 3) {
      throw preDispatchError(`Invalid domain method name: ${method}`);
    }
    if (cleanDomain && cleanDomain !== parts[1]) {
      throw preDispatchError(`Domain mismatch between "${cleanDomain}" and "${cleanMethod}"`);
    }
    cleanDomain = parts[1];
    cleanMethod = parts[2];
  }
  if (!DOMAIN_NAME_PATTERN.test(cleanDomain) || !METHOD_NAME_PATTERN.test(cleanMethod)) {
    throw preDispatchError(`Invalid domain/method identifier: ${cleanDomain}.${cleanMethod}`);
  }
  return {
    domain: cleanDomain,
    method: cleanMethod,
    wireMethod: `domain.${cleanDomain}.${cleanMethod}`,
  };
}

export function buildDomainWireContext(
  scope: DomainScope,
  options?: { projectOnly?: boolean },
): DomainWireContext | undefined {
  if (scope.kind === "host") {
    return undefined;
  }
  const projectId = typeof scope.projectId === "string" ? scope.projectId.trim() : "";
  if (!projectId) {
    throw preDispatchError("ProjectScope domain operation requires a non-empty projectId");
  }
  if (options?.projectOnly) {
    return { projectId };
  }
  return {
    projectId,
    ...(scope.serviceGeneration ? { serviceGeneration: scope.serviceGeneration } : {}),
    ...(scope.gatewayGeneration ? { gatewayGeneration: scope.gatewayGeneration } : {}),
    ...(scope.grantRevision !== undefined ? { grantRevision: scope.grantRevision } : {}),
  };
}

function validateDomainParams(params: unknown, label: string): Record<string, unknown> {
  if (!isPlainRecord(params)) {
    throw preDispatchError(`${label} requires a plain JSON object params payload`);
  }
  return params;
}

export interface LoopbackDomainActiveSession {
  readonly connectionEpoch: number;
  readonly hostId: string;
  readonly hostGeneration: string;
  readonly connectionId: string;
  readonly domainsV1Negotiated: boolean;
  readonly nativeParent: boolean;
  readonly readOnly: boolean;
  rpc<T>(
    method: string,
    params: Record<string, unknown>,
    extra?: { context?: DomainWireContext; commandId?: string },
  ): Promise<T>;
  resolveServiceGeneration?(projectId: string, explicit?: string): string | undefined;
}

export interface LoopbackDomainDriver {
  ensureConnected(): Promise<LoopbackDomainActiveSession>;
}

type ActiveWatchEntry = {
  subscriptionId: string;
  connectionEpoch: number;
  domain: string;
  method: string;
  hostGeneration: string;
  expectedServiceGeneration?: string;
  lastSeq: number;
  disposed: boolean;
  onDelta: (payload: unknown, event: DomainDeltaEvent<unknown>) => void;
  onInvalidate?: (event: DomainInvalidationEvent) => void;
};

type StagedPushFrame =
  | { kind: "domain.event"; raw: Record<string, unknown> }
  | { kind: "domain.invalidated"; raw: Record<string, unknown> };

/**
 * Desktop `LoopbackWsTransport` binding over a single shared `connectHost` WebSocket adapter:
 * - enforces closed `domainsV1` JSON-RPC envelopes (`HostScope` omits `context`; `Query`/`Watch`/`domain.receipt`/`domain.unsubscribe` omit `commandId`),
 * - buffers baseline-racing delta frames and enforces monotonic `seq` / replaceable coalescing / sequence-gap invalidation,
 * - deterministically disposes stale slot subscriptions across HMR edits, project switches, and reconnects.
 */
export class LoopbackWsTransport implements DomainTransport {
  private readonly driver: LoopbackDomainDriver;
  private state: DomainConnectionState = {
    phase: "connecting",
    connectionEpoch: 0,
    hostId: null,
    hostGeneration: null,
    connectionId: null,
    domainsV1Negotiated: false,
    nativeParent: false,
    readOnly: false,
  };
  private currentSession: LoopbackDomainActiveSession | null = null;
  private epochCounter = 0;
  private pendingSubscribesInEpoch = 0;
  private readonly stateListeners = new Set<(state: DomainConnectionState) => void>();
  private readonly watches = new Map<string, ActiveWatchEntry>();
  private readonly stagedPushes = new Map<string, StagedPushFrame[]>();

  constructor(driver: LoopbackDomainDriver) {
    this.driver = driver;
  }

  getConnectionState(): DomainConnectionState {
    return this.state;
  }

  onConnectionStateChange(listener: (state: DomainConnectionState) => void): () => void {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  activeSubscriptionCount(): number {
    let count = 0;
    for (const entry of this.watches.values()) {
      if (!entry.disposed) count += 1;
    }
    return count;
  }

  allocateConnectionEpoch(): number {
    this.epochCounter += 1;
    return this.epochCounter;
  }

  notifyConnected(session: LoopbackDomainActiveSession): void {
    this.currentSession = session;
    this.pendingSubscribesInEpoch = 0;
    this.stagedPushes.clear();
    this.state = Object.freeze({
      phase: "connected" as const,
      connectionEpoch: session.connectionEpoch,
      hostId: session.hostId,
      hostGeneration: session.hostGeneration,
      connectionId: session.connectionId,
      domainsV1Negotiated: session.domainsV1Negotiated,
      nativeParent: session.nativeParent,
      readOnly: session.readOnly,
    });
    this.emitState();
  }

  notifyDisconnected(): void {
    const staleWatches = [...this.watches.values()];
    this.watches.clear();
    this.stagedPushes.clear();
    this.pendingSubscribesInEpoch = 0;
    this.currentSession = null;
    if (this.state.phase !== "disconnected") {
      this.state = Object.freeze({
        phase: "disconnected" as const,
        connectionEpoch: this.state.connectionEpoch,
        hostId: this.state.hostId,
        hostGeneration: this.state.hostGeneration,
        connectionId: null,
        domainsV1Negotiated: false,
        nativeParent: false,
        readOnly: false,
      });
      this.emitState();
    }
    for (const watch of staleWatches) {
      if (watch.disposed) continue;
      watch.disposed = true;
      watch.onInvalidate?.({
        subscriptionId: watch.subscriptionId,
        domain: watch.domain,
        method: watch.method,
        hostGeneration: watch.hostGeneration,
        reason: "TRANSPORT_DISCONNECTED",
        latestSeq: watch.lastSeq,
      });
    }
  }

  handlePushFrame(method: string, params: unknown, connectionEpoch: number): boolean {
    if (method !== "domain.event" && method !== "domain.invalidated") {
      return false;
    }
    if (!this.currentSession || this.currentSession.connectionEpoch !== connectionEpoch) {
      return true;
    }
    if (!isPlainRecord(params) || typeof params.subscriptionId !== "string" || !params.subscriptionId) {
      return true;
    }
    const subId = params.subscriptionId;
    const entry = this.watches.get(subId);
    if (!entry) {
      if (this.pendingSubscribesInEpoch > 0) {
        let bucket = this.stagedPushes.get(subId);
        if (!bucket) {
          bucket = [];
          this.stagedPushes.set(subId, bucket);
        }
        if (bucket.length < 64) {
          bucket.push({ kind: method, raw: params });
        } else if (bucket[bucket.length - 1]?.kind !== "domain.invalidated") {
          bucket.push({
            kind: "domain.invalidated",
            raw: {
              subscriptionId: subId,
              reason: "BACKPRESSURE_OVERFLOW",
            },
          });
        }
      }
      return true;
    }
    this.applyPushToWatch(entry, method, params);
    return true;
  }

  async call<TParams extends Record<string, unknown>, TResult = unknown>(
    spec: DomainCallSpec<TParams>,
  ): Promise<TResult> {
    const { wireMethod } = formatDomainWireMethod(spec.domain, spec.method);
    const params = validateDomainParams(spec.params, wireMethod);
    const commandId =
      spec.kind === "mutation" ? requireLowerUuid(spec.commandId, "commandId") : undefined;
    const baseContext = buildDomainWireContext(spec.scope);

    const session = await this.requireNegotiatedSession(wireMethod);
    if (spec.kind === "mutation" && session.readOnly) {
      throw Object.assign(preDispatchError(`${wireMethod}/FORBIDDEN · readOnly`), {
        code: "FORBIDDEN",
        reason: "readOnly",
        submissionUnknown: false,
        ...(commandId ? { commandId } : {}),
      });
    }
    const context = this.resolveCallContext(session, spec.scope, baseContext, spec.kind === "mutation");
    const extra: { context?: DomainWireContext; commandId?: string } = {};
    if (context) extra.context = context;
    if (commandId) extra.commandId = commandId;

    try {
      return await session.rpc<TResult>(wireMethod, params, extra);
    } catch (error) {
      if (spec.kind !== "mutation" || !commandId) {
        throw error;
      }
      const failure = error as {
        notDispatched?: boolean;
        rpcError?: boolean;
        code?: string;
        reason?: string;
        submissionUnknown?: boolean;
        commandId?: string;
      };
      if (failure?.notDispatched) {
        throw error;
      }
      if (
        failure?.rpcError === true &&
        failure.submissionUnknown === false &&
        (failure.commandId === undefined || failure.commandId === commandId)
      ) {
        throw Object.assign(error instanceof Error ? error : new Error(String(error)), {
          commandId,
          submissionUnknown: false,
          noMutation: failure.code === "CONFLICT" || failure.reason === "readOnly",
        });
      }
      throw Object.assign(error instanceof Error ? error : new Error(String(error)), {
        commandId,
        submissionUnknown: true,
      });
    }
  }

  mutate<TParams extends Record<string, unknown>, TResult = unknown>(
    spec: DomainMutationSpec<TParams>,
  ): Promise<TResult> {
    return this.call<TParams, TResult>({
      kind: "mutation",
      domain: spec.domain,
      method: spec.method,
      scope: spec.scope,
      commandId: spec.commandId,
      params: spec.params,
    });
  }

  watch<
    TParams extends Record<string, unknown>,
    TBaseline = unknown,
    TDelta = TBaseline,
  >(
    spec: DomainSubscribeSpec<TParams, TBaseline, TDelta>,
  ): Promise<DomainSubscriptionHandle<TBaseline>> {
    return this.subscribe(spec);
  }

  async unsubscribe(subscriptionId: string): Promise<void> {
    const cleanId = typeof subscriptionId === "string" ? subscriptionId.trim() : "";
    if (!cleanId) {
      throw preDispatchError("domain.unsubscribe requires a non-empty subscriptionId");
    }
    const entry = this.watches.get(cleanId);
    this.stagedPushes.delete(cleanId);
    if (!entry) {
      return;
    }
    if (entry.disposed) return;
    entry.disposed = true;
    this.watches.delete(cleanId);
    if (this.currentSession && this.currentSession.connectionEpoch === entry.connectionEpoch) {
      await this.currentSession
        .rpc("domain.unsubscribe", { subscriptionId: cleanId })
        .catch(() => {});
    }
  }

  async receipt<TResult = unknown>(
    query: DomainReceiptQuery,
  ): Promise<DomainReceiptResponse<TResult>> {
    const commandId = requireLowerUuid(query.commandId, "commandId");
    const context = buildDomainWireContext(query.scope, { projectOnly: true });
    let expectedDomain: string | undefined;
    let expectedMethod: string | undefined;
    if (query.expectedDomain !== undefined || query.expectedMethod !== undefined) {
      const parsed = formatDomainWireMethod(
        query.expectedDomain ?? "",
        query.expectedMethod ?? "",
      );
      expectedDomain = parsed.domain;
      expectedMethod = parsed.method;
    }
    const expectedTarget = query.expectedTarget;
    const rawExpectedDigest = query.expectedPayloadSha256;
    const hasExpectedDigest = rawExpectedDigest !== undefined;
    const expectedPayloadSha256 =
      typeof rawExpectedDigest === "string" && rawExpectedDigest.length > 0
        ? rawExpectedDigest
        : undefined;

    const session = await this.requireNegotiatedSession("domain.receipt");
    const raw = await session.rpc<unknown>(
      "domain.receipt",
      { commandId },
      context ? { context } : undefined,
    );
    if (!isPlainRecord(raw) || raw.commandId !== commandId) {
      return {
        commandId,
        admissionState: "unknown",
        submissionUnknown: true,
      };
    }

    const wireDomain = typeof raw.domain === "string" ? raw.domain : undefined;
    const wireMethod = typeof raw.method === "string" ? raw.method : undefined;
    const wireTarget = typeof raw.target === "string" ? raw.target : undefined;
    const wirePayloadSha256 =
      typeof raw.payloadSha256 === "string" && raw.payloadSha256.length > 0
        ? raw.payloadSha256
        : typeof raw.canonicalPayloadSha256 === "string" &&
            raw.canonicalPayloadSha256.length > 0
          ? raw.canonicalPayloadSha256
          : undefined;
    if (expectedDomain && expectedMethod) {
      const expectedQualified = `domain.${expectedDomain}.${expectedMethod}`;
      const methodOk =
        (wireDomain === expectedDomain &&
          (wireMethod === expectedMethod || wireMethod === expectedQualified)) ||
        (wireDomain === undefined && wireMethod === expectedQualified);
      if (!methodOk) {
        return {
          commandId,
          admissionState: "unknown",
          submissionUnknown: true,
        };
      }
    }
    if (expectedTarget !== undefined && wireTarget !== expectedTarget) {
      return {
        commandId,
        admissionState: "unknown",
        submissionUnknown: true,
      };
    }

    const digestUnverified =
      hasExpectedDigest &&
      (expectedPayloadSha256 === undefined || wirePayloadSha256 !== expectedPayloadSha256);

    const admission = raw.admissionState;
    const submissionUnknown = raw.submissionUnknown !== false;
    if (admission === "accepted" && !submissionUnknown && !digestUnverified) {
      return {
        commandId,
        admissionState: "accepted",
        submissionUnknown: false,
        ...(wireDomain ? { domain: wireDomain } : {}),
        ...(wireMethod ? { method: wireMethod } : {}),
        ...(wireTarget ? { target: wireTarget } : {}),
        ...(wirePayloadSha256 ? { payloadSha256: wirePayloadSha256 } : {}),
        ...("result" in raw ? { result: raw.result as TResult } : {}),
      };
    }
    if (admission === "rejected" && !submissionUnknown && isPlainRecord(raw.error)) {
      const code = typeof raw.error.code === "string" ? raw.error.code : "";
      const message = typeof raw.error.message === "string" ? raw.error.message : "";
      if (code && message && (!digestUnverified || code === "CONFLICT")) {
        return {
          commandId,
          admissionState: "rejected",
          submissionUnknown: false,
          ...(wireDomain ? { domain: wireDomain } : {}),
          ...(wireMethod ? { method: wireMethod } : {}),
          ...(wireTarget ? { target: wireTarget } : {}),
          ...(wirePayloadSha256 ? { payloadSha256: wirePayloadSha256 } : {}),
          error: {
            code,
            message,
            noMutation:
              typeof raw.error.noMutation === "boolean"
                ? raw.error.noMutation
                : code === "CONFLICT" || code === "FORBIDDEN",
          },
        };
      }
    }
    return {
      commandId,
      admissionState: admission === "notFound" ? "notFound" : "unknown",
      submissionUnknown: true,
      ...(wireDomain ? { domain: wireDomain } : {}),
      ...(wireMethod ? { method: wireMethod } : {}),
      ...(wireTarget ? { target: wireTarget } : {}),
      ...(wirePayloadSha256 ? { payloadSha256: wirePayloadSha256 } : {}),
    };
  }

  async subscribe<
    TParams extends Record<string, unknown>,
    TBaseline = unknown,
    TDelta = TBaseline,
  >(
    spec: DomainSubscribeSpec<TParams, TBaseline, TDelta>,
  ): Promise<DomainSubscriptionHandle<TBaseline>> {
    const { domain, method, wireMethod } = formatDomainWireMethod(spec.domain, spec.method);
    const params = validateDomainParams(spec.params, wireMethod);
    const baseContext = buildDomainWireContext(spec.scope);

    const session = await this.requireNegotiatedSession(wireMethod);
    const context = this.resolveCallContext(session, spec.scope, baseContext, false);
    const subscribeEpoch = session.connectionEpoch;
    this.pendingSubscribesInEpoch += 1;
    let pendingReleased = false;
    const releasePendingSlot = () => {
      if (pendingReleased) return;
      pendingReleased = true;
      if (
        this.currentSession?.connectionEpoch === subscribeEpoch &&
        this.pendingSubscribesInEpoch > 0
      ) {
        this.pendingSubscribesInEpoch -= 1;
        if (this.pendingSubscribesInEpoch === 0) {
          this.stagedPushes.clear();
        }
      }
    };

    try {
      const raw = await session.rpc<unknown>(
        wireMethod,
        params,
        context ? { context } : undefined,
      );

      if (
        !isPlainRecord(raw) ||
        typeof raw.subscriptionId !== "string" ||
        !raw.subscriptionId ||
        typeof raw.hostGeneration !== "string" ||
        raw.hostGeneration !== session.hostGeneration ||
        typeof raw.baselineSeq !== "number" ||
        !Number.isSafeInteger(raw.baselineSeq) ||
        raw.baselineSeq < 0 ||
        (typeof raw.domain === "string" && raw.domain !== domain) ||
        (typeof raw.method === "string" && raw.method !== method && raw.method !== wireMethod)
      ) {
        const foreignId =
          isPlainRecord(raw) && typeof raw.subscriptionId === "string" ? raw.subscriptionId : "";
        if (foreignId && this.currentSession?.connectionEpoch === subscribeEpoch) {
          void session.rpc("domain.unsubscribe", { subscriptionId: foreignId }).catch(() => {});
        }
        throw new Error(`Invalid domain watch baseline for ${wireMethod}`);
      }

      const subscriptionId = raw.subscriptionId;
      const serviceGeneration =
        typeof raw.serviceGeneration === "string" ? raw.serviceGeneration : undefined;
      if (
        context?.serviceGeneration &&
        serviceGeneration &&
        serviceGeneration !== context.serviceGeneration
      ) {
        if (this.currentSession?.connectionEpoch === subscribeEpoch) {
          void session.rpc("domain.unsubscribe", { subscriptionId }).catch(() => {});
        }
        throw new Error("Project serviceGeneration mismatch on domain watch baseline");
      }

      if (!this.currentSession || this.currentSession.connectionEpoch !== subscribeEpoch) {
        throw transportError(
          "HOST_CONNECTION_CLOSED",
          "Host disconnected during domain watch",
          "beforeSend",
        );
      }

      if (this.watches.has(subscriptionId)) {
        void session.rpc("domain.unsubscribe", { subscriptionId }).catch(() => {});
        throw new Error(`Duplicate domain subscriptionId: ${subscriptionId}`);
      }

      const baseline = raw.snapshot as TBaseline;
      const entry: ActiveWatchEntry = {
        subscriptionId,
        connectionEpoch: subscribeEpoch,
        domain,
        method,
        hostGeneration: raw.hostGeneration,
        expectedServiceGeneration: serviceGeneration ?? context?.serviceGeneration,
        lastSeq: raw.baselineSeq,
        disposed: false,
        onDelta: (payload, event) =>
          spec.onDelta(payload as TDelta, event as DomainDeltaEvent<TDelta>),
        onInvalidate: spec.onInvalidate,
      };
      this.watches.set(subscriptionId, entry);

      spec.onBaseline?.(baseline, {
        subscriptionId,
        baselineSeq: raw.baselineSeq,
        hostGeneration: raw.hostGeneration,
        ...(serviceGeneration ? { serviceGeneration } : {}),
      });

      const buffered = this.stagedPushes.get(subscriptionId);
      this.stagedPushes.delete(subscriptionId);
      releasePendingSlot();
      if (buffered) {
        for (const frame of buffered) {
          if (entry.disposed) break;
          this.applyPushToWatch(entry, frame.kind, frame.raw);
        }
      }

      const dispose = async (): Promise<void> => {
        if (entry.disposed) return;
        entry.disposed = true;
        this.watches.delete(subscriptionId);
        this.stagedPushes.delete(subscriptionId);
        if (this.currentSession && this.currentSession.connectionEpoch === subscribeEpoch) {
          await this.currentSession
            .rpc("domain.unsubscribe", { subscriptionId })
            .catch(() => {});
        }
      };

      return {
        subscriptionId,
        domain,
        method,
        hostGeneration: raw.hostGeneration,
        ...(serviceGeneration ? { serviceGeneration } : {}),
        baselineSeq: raw.baselineSeq,
        snapshot: baseline,
        isDisposed: () => entry.disposed,
        dispose,
      };
    } finally {
      releasePendingSlot();
    }
  }

  private applyPushToWatch(
    entry: ActiveWatchEntry,
    kind: "domain.event" | "domain.invalidated",
    raw: Record<string, unknown>,
  ): void {
    if (entry.disposed) return;
    if (kind === "domain.invalidated") {
      entry.disposed = true;
      this.watches.delete(entry.subscriptionId);
      const reason =
        raw.reason === "SEQ_GAP" ||
        raw.reason === "STALE_GENERATION" ||
        raw.reason === "GRANT_CHANGED" ||
        raw.reason === "BACKPRESSURE_OVERFLOW"
          ? raw.reason
          : "STALE_GENERATION";
      entry.onInvalidate?.({
        subscriptionId: entry.subscriptionId,
        domain: entry.domain,
        method: entry.method,
        hostGeneration:
          typeof raw.hostGeneration === "string" ? raw.hostGeneration : entry.hostGeneration,
        reason,
        ...(typeof raw.latestSeq === "number" ? { latestSeq: raw.latestSeq } : {}),
      });
      return;
    }

    const hostGeneration = typeof raw.hostGeneration === "string" ? raw.hostGeneration : "";
    const serviceGeneration =
      typeof raw.serviceGeneration === "string" ? raw.serviceGeneration : undefined;
    const seq = typeof raw.seq === "number" ? raw.seq : NaN;
    const replaceable = raw.replaceable === true;

    if (
      hostGeneration !== entry.hostGeneration ||
      (entry.expectedServiceGeneration &&
        serviceGeneration &&
        serviceGeneration !== entry.expectedServiceGeneration)
    ) {
      this.invalidateAndUnsubscribe(entry, "STALE_GENERATION", Number.isSafeInteger(seq) ? seq : undefined);
      return;
    }
    if (!Number.isSafeInteger(seq)) {
      this.invalidateAndUnsubscribe(entry, "SEQ_GAP");
      return;
    }
    if (seq <= entry.lastSeq) {
      return;
    }
    if (!replaceable && seq !== entry.lastSeq + 1) {
      this.invalidateAndUnsubscribe(entry, "SEQ_GAP", seq);
      return;
    }
    entry.lastSeq = seq;
    entry.onDelta(raw.payload, {
      subscriptionId: entry.subscriptionId,
      domain: entry.domain,
      method: entry.method,
      hostGeneration,
      ...(serviceGeneration ? { serviceGeneration } : {}),
      seq,
      replaceable,
      payload: raw.payload,
    });
  }

  private invalidateAndUnsubscribe(
    entry: ActiveWatchEntry,
    reason: DomainInvalidationReason,
    latestSeq?: number,
  ): void {
    if (entry.disposed) return;
    entry.disposed = true;
    this.watches.delete(entry.subscriptionId);
    if (this.currentSession && this.currentSession.connectionEpoch === entry.connectionEpoch) {
      void this.currentSession
        .rpc("domain.unsubscribe", { subscriptionId: entry.subscriptionId })
        .catch(() => {});
    }
    entry.onInvalidate?.({
      subscriptionId: entry.subscriptionId,
      domain: entry.domain,
      method: entry.method,
      hostGeneration: entry.hostGeneration,
      reason,
      ...(latestSeq !== undefined ? { latestSeq } : {}),
    });
  }

  private resolveCallContext(
    session: LoopbackDomainActiveSession,
    scope: DomainScope,
    baseContext: DomainWireContext | undefined,
    isMutation: boolean,
  ): DomainWireContext | undefined {
    if (scope.kind === "host" || !baseContext) {
      return undefined;
    }
    const resolvedGen =
      session.resolveServiceGeneration?.(baseContext.projectId, baseContext.serviceGeneration) ??
      baseContext.serviceGeneration;
    return {
      projectId: baseContext.projectId,
      ...(resolvedGen ? { serviceGeneration: resolvedGen } : {}),
      ...(isMutation
        ? {
            gatewayGeneration: baseContext.gatewayGeneration ?? session.hostGeneration,
            grantRevision: baseContext.grantRevision ?? 0,
          }
        : {
            ...(baseContext.gatewayGeneration
              ? { gatewayGeneration: baseContext.gatewayGeneration }
              : {}),
            ...(baseContext.grantRevision !== undefined
              ? { grantRevision: baseContext.grantRevision }
              : {}),
          }),
    };
  }

  private async requireNegotiatedSession(method: string): Promise<LoopbackDomainActiveSession> {
    const session = this.currentSession ?? (await this.driver.ensureConnected());
    if (!session.domainsV1Negotiated) {
      throw Object.assign(preDispatchError(`${method}/CAPABILITY_UNAVAILABLE`), {
        code: "CAPABILITY_UNAVAILABLE",
        submissionUnknown: false,
      });
    }
    return session;
  }

  private emitState(): void {
    const snapshot = this.state;
    for (const listener of [...this.stateListeners]) {
      listener(snapshot);
    }
  }
}

export interface DomainScopeLifetimeGuard {
  readonly projectId: string | null;
  readonly serviceGeneration: string | null;
  isCurrent(): boolean;
  onDispose(cleanupFn: () => void): () => void;
}

/**
 * Wraps a shared `DomainTransport` in a slot-scoped lifetime guard:
 * - fails closed (`notDispatched=true`) if invoked after the slot unmounted or switched projects (`A -> B -> A`),
 * - binds the slot's `projectId` / `serviceGeneration` on `ProjectScope` requests,
 * - automatically disposes any opened `subscribe()` watches (including late in-flight opens!) when the slot disposes.
 */
export function createScopedDomainTransport(
  base: DomainTransport,
  guard: DomainScopeLifetimeGuard,
): DomainTransport {
  const bindScope = (scope: DomainScope): DomainScope => {
    if (scope.kind === "host") return scope;
    if (guard.projectId && scope.projectId !== guard.projectId) {
      throw preDispatchError(
        `Slot scoped to project "${guard.projectId}" cannot target "${scope.projectId}"`,
      );
    }
    return {
      ...scope,
      serviceGeneration: scope.serviceGeneration ?? guard.serviceGeneration ?? undefined,
    };
  };

  const ownedSubscriptions = new Map<string, () => Promise<void>>();

  const subscribeScoped = async <
    TParams extends Record<string, unknown>,
    TBaseline = unknown,
    TDelta = TBaseline,
  >(
    spec: DomainSubscribeSpec<TParams, TBaseline, TDelta>,
  ): Promise<DomainSubscriptionHandle<TBaseline>> => {
    if (!guard.isCurrent()) {
      throw preDispatchError("SlotContext is no longer current");
    }
    let cancelledBeforeOpen = false;
    const cancelEarly = guard.onDispose(() => {
      cancelledBeforeOpen = true;
    });
    let handle: DomainSubscriptionHandle<TBaseline>;
    try {
      handle = await base.subscribe<TParams, TBaseline, TDelta>({
        ...spec,
        scope: bindScope(spec.scope),
        onBaseline: spec.onBaseline
          ? (snapshot, meta) => {
              if (guard.isCurrent()) spec.onBaseline!(snapshot, meta);
            }
          : undefined,
        onDelta: (payload, event) => {
          if (guard.isCurrent()) spec.onDelta(payload, event);
        },
        onInvalidate: spec.onInvalidate
          ? (event) => {
              if (guard.isCurrent()) spec.onInvalidate!(event);
            }
          : undefined,
      });
    } finally {
      cancelEarly();
    }
    if (cancelledBeforeOpen || !guard.isCurrent()) {
      await handle.dispose();
      throw preDispatchError("SlotContext disposed before domain subscription completed");
    }
    const disposeOwned = async () => {
      ownedSubscriptions.delete(handle.subscriptionId);
      unregister();
      await handle.dispose();
    };
    const unregister = guard.onDispose(() => {
      ownedSubscriptions.delete(handle.subscriptionId);
      void handle.dispose();
    });
    ownedSubscriptions.set(handle.subscriptionId, disposeOwned);
    return {
      ...handle,
      dispose: disposeOwned,
    };
  };

  return {
    getConnectionState: () => base.getConnectionState(),
    onConnectionStateChange(listener) {
      let unregisterDispose: (() => void) | undefined;
      const unsubscribe = base.onConnectionStateChange((state) => {
        if (guard.isCurrent()) listener(state);
      });
      unregisterDispose = guard.onDispose(() => {
        unsubscribe();
      });
      return () => {
        unregisterDispose?.();
        unsubscribe();
      };
    },
    async call(spec) {
      if (!guard.isCurrent()) {
        throw preDispatchError("SlotContext is no longer current");
      }
      return base.call({
        ...spec,
        scope: bindScope(spec.scope),
      });
    },
    async mutate(spec) {
      if (!guard.isCurrent()) {
        throw preDispatchError("SlotContext is no longer current");
      }
      return base.mutate({
        ...spec,
        scope: bindScope(spec.scope),
      });
    },
    async receipt(query) {
      if (!guard.isCurrent()) {
        throw preDispatchError("SlotContext is no longer current");
      }
      return base.receipt({
        ...query,
        scope: bindScope(query.scope),
      });
    },
    watch: subscribeScoped,
    subscribe: subscribeScoped,
    async unsubscribe(subscriptionId) {
      const disposeOwned = ownedSubscriptions.get(subscriptionId);
      if (!disposeOwned) return;
      await disposeOwned();
    },
  };
}
