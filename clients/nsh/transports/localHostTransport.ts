import { Viewport, type Request } from "../features/browser/viewport";
import { SessionBridge } from "areal-nsh-native";
import { sessionActions } from "../features/chat/actions";
import { connect } from "websocket";
import type {
  OpenSessionResult,
  ReceiptCheckResult,
  ShellFrame,
  ShellHostAdapter,
} from "../features/chat/types";

export type LocalTicket = {
  origin: string;
  websocketUrl: string;
  hostId: string;
  generation: string;
  ticket: string;
  principal: string;
};
type Socket = Pick<Awaited<ReturnType<typeof connect>>, "write" | "read" | "close">;
type OpenSocket = (...args: Parameters<typeof connect>) => Promise<Socket>;
type Fields = Record<string, unknown>;
type OpenResult = OpenSessionResult["identity"] & {
  snapshot: OpenSessionResult["snapshot"];
  access?: OpenSessionResult["access"];
};
/** 每个连接独立持有等待队列；重连只重新协商和订阅，不重放请求。 */
export function createOrdinaryHostWsAdapter(
  bootstrap: () => LocalTicket | Promise<LocalTicket>,
  openSocket: OpenSocket = connect,
): ShellHostAdapter & { browser(project: string, thread: string): Viewport | undefined } {
  let browser: Viewport | undefined;
  // 仅保留同一主体、代际下的页面标识和控制状态，不保留图像或命令。
  const pages = new Map<string, Pick<Viewport["view"], "state" | "pages">>();
  let browserKey = "";
  function remember() {
    if (browser?.view.state) {
      const { state, pages: tabs } = browser.view;
      pages.set(browserKey, { state, pages: tabs });
      if (pages.size > 32) pages.delete(pages.keys().next().value!);
    } else if (browser) pages.delete(browserKey);
  }
  function detach() {
    remember();
    const old = browser;
    browser = undefined;
    if (old) {
      void old.hide().catch(() => {});
      old.disconnect();
    }
  }
  const listeners = new Set<(event: string) => void>();
  const disconnectListeners = new Set<() => void>();
  let shellListener: ((frame: ShellFrame) => void) | undefined;
  let current: ReturnType<typeof start> | undefined;
  let socket: Socket | undefined;
  let closed = false;
  const bridge = new SessionBridge();
  let owner: string | undefined;
  let authority: ReturnType<NonNullable<ShellHostAdapter["authority"]>>;
  let live: OpenSessionResult["identity"] | undefined;
  let selected: typeof live;
  let origin: string | null = null;
  let selection = 0;
  let shell: ShellFrame | undefined;
  function receipt(
    value: unknown,
    id: string,
    project: string,
    thread: string,
  ): ReceiptCheckResult {
    if (!authority) return { outcome: "stillUnknown" };
    return JSON.parse(
      bridge.sendReceipt(authority.hostId, project, thread, id, JSON.stringify(value)),
    );
  }

  async function start() {
    const ticket = await bootstrap();
    if (closed) throw Error("Host connection closed");
    const key = JSON.stringify([ticket.hostId, ticket.principal]);
    if (
      !/^http:\/\/127\.0\.0\.1:[0-9]+$/.test(ticket.origin) ||
      ticket.websocketUrl !== `ws${ticket.origin.slice(4)}/host/socket` ||
      !ticket.hostId ||
      !ticket.generation ||
      !/^[a-f0-9]{64}$/.test(ticket.ticket) ||
      !ticket.principal ||
      (owner && key !== owner)
    )
      throw Error("Invalid local Host ticket");
    const ws = await openSocket(ticket.websocketUrl, { headers: { Origin: ticket.origin } });
    if (closed) {
      await ws.close();
      throw Error("Host connection closed");
    }
    socket = ws;
    let established = false;
    let sequence = 0;
    const pending = new Map<
      string,
      { resolve(value: unknown): void; reject(reason: Error): void }
    >();
    function rpc<T>(method: string, params: Fields, extra: Fields = {}): Promise<T> {
      const id = String(++sequence);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(Error(`Host timeout (${method})`));
        }, 30000);
        const done = () => {
          clearTimeout(timer);
          pending.delete(id);
        };
        pending.set(id, {
          resolve(value) {
            done();
            resolve(value as T);
          },
          reject(e) {
            done();
            reject(e);
          },
        });
        void ws.write(JSON.stringify({ version: 1, id, method, params, ...extra })).catch(() => {
          pending.get(id)?.reject(Error("Host write failed"));
        });
      });
    }
    async function receive() {
      try {
        for (;;) {
          const raw = await ws.read();
          if (closed || socket !== ws) break;
          if (raw === null) break;
          if (typeof raw !== "string") {
            browser?.frame(raw);
            continue;
          }
          const frame = JSON.parse(raw);
          if (frame.version !== 1) break;
          if (frame.id) {
            const waiter = pending.get(frame.id);
            if (frame.error)
              waiter?.reject(
                Object.assign(Error(frame.error.code), {
                  code: frame.error.code,
                  commandId: frame.error.commandId,
                  submissionUnknown: frame.error.submissionUnknown,
                }),
              );
            else waiter?.resolve(frame.result);
          } else if (frame.params?.event === frame.method) {
            const event = frame.params;
            // 浏览器通知的身份由当前 socket 与独立订阅共同确定。
            if (frame.method === "browser.updated" || frame.method === "browser.invalidated") {
              browser?.event(event);
              continue;
            }
            if (
              !shell ||
              event.connectionId !== shell.connectionId ||
              event.gatewayGeneration !== shell.gatewayGeneration
            )
              continue;
            if (frame.method.startsWith("shell.") && event.subscriptionId !== shell.subscriptionId)
              continue;
            if (frame.method === "shell.updated") shellListener?.(event);
            if (frame.method === "shell.invalidated") break;
            if (frame.method === "session.updated" || frame.method === "session.invalidated") {
              if (
                !live ||
                event.subscriptionId !== live.subscriptionId ||
                event.projectId !== live.projectId ||
                event.threadId !== live.threadId ||
                event.serviceGeneration !== live.serviceGeneration
              )
                continue;
              const { event: name, patch, view, error, ...identity } = event;
              const json = JSON.stringify({ event: name, patch, view, error, identity });
              for (const listener of listeners) listener(json);
            }
          }
        }
      } finally {
        for (const waiter of pending.values()) waiter.reject(Error("Host disconnected"));
        if (socket === ws) {
          remember();
          browser?.disconnect();
          browser = undefined;
          current = undefined;
          socket = undefined;
          selected = live = shell = authority = undefined;
          origin = null;
          selection++;
          if (established) for (const notify of disconnectListeners) notify();
        }
        await ws.close().catch(() => {});
      }
    }
    void receive().catch(() => {});
    try {
      const capabilities = [
        "gui-read-v1",
        "gui-write-v1",
        "sessionOpenAutoV1",
        "conversationTextAppendV1",
        "browserServiceV1",
        "browserRuntimeV1",
        "browserFramesV1",
        "browserPageV1",
        "browserAnnotationV1",
      ];
      const hello = await rpc<{
        version: number;
        transport: string;
        scopes: string[];
        grantRevision?: number;
        hostId: string;
        generation: string;
        gatewayGeneration: string;
        connectionId: string;
        methods: string[];
        negotiatedCapabilities: string[];
        writeMethods?: string[];
      }>("hello", {
        ticket: ticket.ticket,
        expectedGeneration: ticket.generation,
        protocolVersions: [1],
        capabilities,
      });
      ticket.ticket = "";
      if (
        hello.version !== 1 ||
        hello.transport !== "loopback" ||
        !Array.isArray(hello.scopes) ||
        !hello.scopes.includes("observe") ||
        !Array.isArray(hello.methods) ||
        !Array.isArray(hello.negotiatedCapabilities) ||
        (hello.writeMethods !== undefined && !Array.isArray(hello.writeMethods)) ||
        (hello.grantRevision !== undefined && hello.grantRevision !== 0) ||
        hello.hostId !== ticket.hostId ||
        hello.generation !== ticket.generation ||
        hello.gatewayGeneration !== ticket.generation ||
        !hello.connectionId ||
        !["session.open", "shell.subscribe"].every((method) => hello.methods.includes(method)) ||
        !["gui-read-v1", "sessionOpenAutoV1", "conversationTextAppendV1"].every((cap) =>
          hello.negotiatedCapabilities?.includes(cap),
        )
      )
        throw Error("Host grant or capabilities unavailable");
      const first = await rpc<ShellFrame>("shell.subscribe", {});
      if (
        closed ||
        socket !== ws ||
        first.connectionId !== hello.connectionId ||
        first.gatewayGeneration !== hello.generation ||
        !first.subscriptionId ||
        !first.snapshot
      )
        throw Error("Foreign shell snapshot");
      const permitted = (method: string) =>
        hello.negotiatedCapabilities.includes("gui-write-v1") &&
        hello.writeMethods?.includes(method) === true;
      const writable =
        hello.scopes.includes("submit") && permitted("session.send") && permitted("command.read");
      owner = key;
      origin = ticket.origin;
      shell = first;
      authority = {
        hostId: hello.hostId,
        principal: ticket.principal,
        capabilities: {
          canSend: writable,
          canCheckReceipt: permitted("command.read"),
          canLoadHistory: hello.methods.includes("session.history"),
          canInterrupt: hello.scopes.includes("submit") && permitted("turn.stop"),
          canApprove: hello.scopes.includes("approve") && permitted("interaction.respond"),
          canManage: hello.scopes.includes("manage") && permitted("manage.command"),
        },
      };
      established = true;
      shellListener?.(first);
      return {
        rpc,
        permitted,
        methods: hello.methods,
        scopes: hello.scopes,
        generation: hello.generation,
        connectionId: hello.connectionId,
        writable,
        ws,
      };
    } catch (error) {
      await ws.close().catch(() => {});
      throw error;
    }
  }
  function ready() {
    if (closed) throw Error("Host connection closed");
    if (!current) {
      const connecting = start();
      current = connecting;
      void connecting.catch(() => {
        if (current === connecting) current = undefined;
      });
    }
    return current;
  }
  // 所有补充操作只使用已协商的连接；等待期间切换目标即作废。
  async function scoped<T>(
    write: boolean,
    method: string,
    fields: Fields = {},
    target = selected,
  ): Promise<T> {
    const active = current && (await current);
    if (!active || closed || socket !== active.ws || selected !== target || !authority)
      throw Error("Host unavailable");
    const { projectId = target?.projectId, serviceGeneration, commandId, ...params } = fields;
    const history = method === "session.history";
    const mutation = write || method === "attachment.upload";
    const chat = [
      "turn.stop",
      "interaction.respond",
      "session.control",
      "attention.read",
      "attachment.upload",
    ].includes(method);
    const allowed = write
      ? [
          "session.create",
          "library.command",
          "manage.command",
          "turn.stop",
          "interaction.respond",
          "session.control",
        ]
      : [
          "desktop.command",
          "session.history",
          "attention.read",
          "attachment.upload",
          "project.models",
          "review.read",
          "manage.read",
          "command.read",
          "worktree.read",
        ];
    if (
      !allowed.includes(method) ||
      !projectId ||
      !(history ? active.methods.includes(method) : active.permitted(method)) ||
      ((chat || history) &&
        (!target || projectId !== target.projectId || params.threadId !== target.threadId)) ||
      (chat && (!live || live !== target)) ||
      (serviceGeneration &&
        target?.projectId === projectId &&
        serviceGeneration !== target.serviceGeneration)
    )
      throw Error("Operation unavailable");
    const workspace = method === "desktop.command";
    const library = method === "library.command" || method === "manage.command";
    if (workspace) {
      const request = params.request as Fields;
      if (
        !target ||
        target.projectId !== projectId ||
        params.threadId !== target.threadId ||
        request?.threadId !== target.threadId ||
        !request.projectId ||
        params.command !== "workspace" ||
        !["review", "turnReview"].includes(String(request.operation))
      )
        throw Error("Review target changed");
      delete params.threadId;
    }
    if (library) params.projectId = projectId;
    const scope = method === "interaction.respond" ? "approve" : library ? "manage" : "submit";
    if (mutation && !active.scopes.includes(scope)) throw Error("Permission required");
    const generation =
      serviceGeneration ?? (target?.projectId === projectId ? target.serviceGeneration : undefined);
    if (method === "session.create" && (typeof generation !== "string" || !generation))
      throw Object.assign(Error("Operation unavailable"), { submissionUnknown: false });
    const context = {
      projectId,
      ...(!["project.models", "command.read"].includes(method) && {
        serviceGeneration: generation,
      }),
      ...(mutation && { gatewayGeneration: active.generation, grantRevision: 0 }),
    };
    const id = write ? (commandId ?? crypto.randomUUID()) : undefined;
    const result = await active.rpc<T>(method, params, {
      context: workspace || library ? undefined : context,
      commandId: id,
    });
    if (closed || socket !== active.ws || target !== selected) throw Error("Session changed");
    if (write && (result as Fields)?.commandId !== id) throw Error("UNKNOWN");
    return result;
  }
  return {
    browser(project, thread) {
      return browser?.target.projectId === project && browser.target.threadId === thread
        ? browser
        : undefined;
    },
    httpOrigin: () => origin,
    request: (method, params) => scoped(false, method, params),
    command: (method, params) => scoped(true, method, params),
    actions: (identity) =>
      sessionActions(
        identity,
        (method, params) => scoped(false, method, params, identity),
        (method, params) => scoped(true, method, params, identity),
      ),
    authority: () => authority,
    async subscribeShell(listener) {
      shellListener = listener;
      await ready();
    },
    async openThread(projectId, threadId) {
      const token = ++selection;
      const { rpc, writable, generation, connectionId, ws, permitted, methods } = await ready();
      if (token !== selection) throw Error("Session changed");
      detach();
      const previous = selected;
      selected = live = undefined;
      if (previous) {
        await rpc(
          "subscription.close",
          { subscriptionId: previous.subscriptionId },
          {
            context: {
              projectId: previous.projectId,
              serviceGeneration: previous.serviceGeneration,
            },
          },
        );
        if (token !== selection || ws !== socket) throw Error("Session changed");
      }
      const { snapshot, access, ...identity } = await rpc<OpenResult>(
        "session.open",
        { threadId, view: "conversation", mode: "auto" },
        { context: { projectId } },
      );
      if (
        closed ||
        ws !== socket ||
        token !== selection ||
        !identity.serviceGeneration ||
        !identity.subscriptionId ||
        (snapshot.thread as { id?: string })?.id !== threadId ||
        identity.connectionId !== connectionId ||
        identity.gatewayGeneration !== generation ||
        identity.projectId !== projectId ||
        identity.threadId !== threadId
      )
        throw Error("Foreign session snapshot");
      selected = identity;
      live = access && access.kind !== "live" ? undefined : identity;
      if (
        live &&
        methods.includes("browser.session.subscribe") &&
        permitted("browser.session.open")
      ) {
        const context = { projectId, serviceGeneration: identity.serviceGeneration };
        const request: Request = async <T>(method: string, params: Fields, commandId?: string) => {
          const close = method === "subscription.close",
            receipt = method === "command.read";
          if (closed || socket !== ws || (!close && live !== identity))
            throw Error("Browser disconnected");
          const runtimeRead = method === "browser.runtime.status" && methods.includes(method);
          if (
            !close &&
            !runtimeRead &&
            method !== "browser.session.subscribe" &&
            !permitted(method)
          )
            throw Error("Permission required");
          const result = await rpc<T>(method, params, {
            commandId,
            context: close
              ? context
              : receipt
                ? { projectId }
                : { ...context, gatewayGeneration: generation, grantRevision: 0 },
          });
          if (!close && (closed || socket !== ws || live !== identity)) {
            if (method === "browser.session.subscribe" && ws === socket && !closed)
              await rpc(
                "subscription.close",
                { subscriptionId: (result as Fields).subscriptionId },
                { context },
              );
            throw Error("Browser disconnected");
          }
          return result;
        };
        browserKey = JSON.stringify([
          owner,
          generation,
          projectId,
          identity.serviceGeneration,
          threadId,
        ]);
        browser = new Viewport(
          { ...context, threadId },
          request,
          undefined,
          pages.get(browserKey),
          methods.includes("browser.runtime.status"),
        );
      }
      return { snapshot, writable, access: access ?? { kind: "live" }, identity };
    },
    async sendTurn({
      requestId,
      connectionId,
      subscriptionId,
      projectId,
      threadId,
      text,
      attachments,
      expectedTurnId,
      expectedConfigRevision,
      serviceGeneration,
      gatewayGeneration,
    }) {
      const active = current && (await current);
      if (
        closed ||
        !active?.writable ||
        active.ws !== socket ||
        !live ||
        live.connectionId !== connectionId ||
        live.subscriptionId !== subscriptionId ||
        live.projectId !== projectId ||
        live.threadId !== threadId ||
        live.serviceGeneration !== serviceGeneration ||
        !Number.isSafeInteger(expectedConfigRevision) ||
        !serviceGeneration ||
        active.generation !== gatewayGeneration
      )
        return {
          outcome: "rejected",
          code: "RESYNC_REQUIRED",
          message: "Reopen the conversation",
          noMutation: true,
        };
      const context = { projectId, gatewayGeneration, serviceGeneration, grantRevision: 0 };
      try {
        return receipt(
          await active.rpc<unknown>(
            "session.send",
            {
              threadId,
              text,
              expectedConfigRevision,
              attachments,
              ...(expectedTurnId && { enqueue: true, expectedTurnId }),
            },
            { commandId: requestId, context },
          ),
          requestId,
          projectId,
          threadId,
        );
      } catch (error) {
        const failure = error as { code?: string; submissionUnknown?: boolean; commandId?: string };
        if (failure.code && failure.commandId === requestId && failure.submissionUnknown === false)
          return {
            outcome: "rejected",
            code: failure.code,
            message: failure.code,
            noMutation: false,
          };
        throw error;
      }
    },
    async checkCommandReceipt(requestId, projectId, threadId) {
      const active = await ready();
      if (
        !authority?.capabilities.canCheckReceipt ||
        !live ||
        live.projectId !== projectId ||
        live.threadId !== threadId
      )
        return { outcome: "stillUnknown" };
      return receipt(
        await active.rpc<unknown>(
          "command.read",
          { commandId: requestId },
          { context: { projectId } },
        ),
        requestId,
        projectId,
        threadId,
      );
    },
    onDisconnect(listener) {
      disconnectListeners.add(listener);
      return () => {
        disconnectListeners.delete(listener);
      };
    },
    onSessionEvent(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    close() {
      if (closed) return;
      detach();
      if (socket && shell) {
        const release = (method: string, subscriptionId: string, context?: Fields) =>
          void socket
            ?.write(
              JSON.stringify({
                version: 1,
                id: method,
                method,
                params: { subscriptionId },
                context,
              }),
            )
            .catch(() => {});
        if (live)
          release("subscription.close", live.subscriptionId, {
            projectId: live.projectId,
            serviceGeneration: live.serviceGeneration,
          });
        release("shell.unsubscribe", shell.subscriptionId);
      }
      closed = true;
      origin = null;
      selected = undefined;
      live = shell = authority = shellListener = undefined;
      listeners.clear();
      disconnectListeners.clear();
      void socket?.close().catch(() => {});
    },
  };
}

/** 离线演示与 headless `nsh test` 使用的确定性本地适配器，可精准注入流式增量与响应丢失。 */
export function createDeterministicTestAdapter(options?: {
  dropFirstSend?: boolean;
}): ShellHostAdapter & {
  emitEvent(event: Record<string, unknown>): void;
  sendCount(): number;
} {
  const listeners = new Set<(eventJson: string) => void>();
  let sends = 0;
  let droppedOnce = false;

  return {
    async subscribeShell(listener) {
      listener({
        connectionId: "conn-demo",
        gatewayGeneration: "gw-1",
        subscriptionId: "shell",
        sequence: 0,
        snapshot: {
          projects: [
            {
              projectId: "proj-stage0",
              summaries: {
                items: [
                  { id: "thread-stage0" },
                  { id: "thread-stage0-alt", name: "Secondary Thread" },
                ],
              },
            },
          ],
          navigation: [],
        },
      });
    },
    close() {
      listeners.clear();
    },
    async openThread(projectId, threadId) {
      return {
        identity: {
          connectionId: "conn-stage0",
          gatewayGeneration: "gw-1",
          subscriptionId: "sub-stage0",
          projectId,
          serviceGeneration: "svc-1",
          threadId,
          sequence: 1,
        },
        access: { kind: "live" },
        snapshot: {
          thread: {
            id: threadId,
            updatedAt: 1,
            turns: [
              {
                id: "turn-0",
                status: "completed",
                items: [
                  { id: "item-0", type: "agentMessage", text: "Stage 0 Host history loaded" },
                ],
              },
            ],
          },
          history: { view: "own", complete: true },
        },
      };
    },
    async sendTurn() {
      sends += 1;
      if (options?.dropFirstSend && !droppedOnce) {
        droppedOnce = true;
        throw new Error("socket_eof_after_admission");
      }
      return { outcome: "accepted", turnId: `turn-${sends}` };
    },
    async checkCommandReceipt() {
      return { outcome: "accepted", turnId: "turn-recovered" };
    },
    onSessionEvent(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    emitEvent(event) {
      const payload = JSON.stringify(event);
      for (const listener of listeners) listener(payload);
    },
    sendCount() {
      return sends;
    },
  };
}
