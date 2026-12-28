import { secureChannel } from "@areal/remote";
import { createRemoteWire } from "@areal/remote/wire";

export class RemoteConnection {
  constructor({
    socket,
    identity,
    host,
    room = /** @type {string | null} */ (null),
    hello,
    isCurrent,
    onClose,
  }) {
    this.socket = socket;
    this.identity = identity;
    this.host = host;
    this.room = room;
    this.hello = hello;
    this.isCurrent = isCurrent;
    this.onClose = onClose;
    this.pending = new Map();
    /** @type {Map<string, { projectId: string; serviceGeneration?: string } | undefined>} */
    this.timedOutOpens = new Map();
    this.sequence = 0;
    this.closed = false;
    socket.onclose = () => {
      clearTimeout(this.deadline);
      this.closed = true;
      this.wire?.close();
      this.rejectPending();
      this.onClose();
    };
  }
  check() {
    if (this.closed || !this.isCurrent()) throw new Error("此连接尝试已失效");
  }
  rejectPending() {
    for (const value of this.pending.values()) {
      clearTimeout(value.timer);
      value.reject(
        value.isWrite
          ? Object.assign(new Error("Host 已断开，原提交需核对"), {
              code: "SUBMISSION_UNKNOWN",
              submissionUnknown: true,
            })
          : Object.assign(new Error("Host 已断开"), { code: "CONNECTION_CLOSED" }),
      );
    }
    this.pending.clear();
  }
  async connect({ onHandshake, onReady, onSession }) {
    try {
      const transport = createRemoteWire(this.socket, { room: this.room });
      this.wire = transport.wire;
      this.deadline = setTimeout(() => this.socket.close(), 15000);
      await transport.ready;
      this.check();
      this.secure = await secureChannel(this.wire, this.identity, this.host, {
        maxMessageBytes: 256 * 1024,
        maxBufferedBytes: 2 * 1024 * 1024,
      });
      this.check();
      /** @type {import('../../client/generated/host-protocol').RemoteHello} */
      const hello = {
        method: "hello",
        apiVersion: "areal.remote.v2",
        clientVersion: "0.1.32",
        ...this.hello,
      };
      this.secure.send(hello);
      this.hello = null;
      onHandshake("hello");
      const messages = this.secure.messages();
      let first = await messages.next();
      this.check();
      if (first.value?.event === "pairing") {
        // 人工确认由 Host 的邀请期限约束，不沿用传输握手期限。
        clearTimeout(this.deadline);
        onHandshake("pairing");
        first = await messages.next();
        this.check();
      }
      if (first.done || first.value?.error)
        throw Object.assign(
          new Error(first.value?.error?.message ?? "连接失败"),
          first.value?.error,
        );
      if (first.value?.event !== "ready" || first.value.hostId !== this.host)
        throw Object.assign(new Error("Host 身份不匹配"), { code: "HOST_MISMATCH" });
      await onReady(first.value);
      this.check();
      /** @type {import('../../client/generated/host-protocol').RemoteReady} */
      this.ready = first.value;
      void this.receive(messages, onSession).catch(() => this.socket.close());
      return this.ready;
    } finally {
      clearTimeout(this.deadline);
    }
  }
  request(envelope, onResult) {
    return new Promise((resolve, reject) => {
      if (this.closed || !this.ready || !this.isCurrent())
        return reject(
          Object.assign(new Error("连接已失效，请重新读取状态"), {
            code: "LOCAL_NOT_SENT",
          }),
        );
      const id = String(++this.sequence);
      const isWrite = Boolean(envelope.commandId);
      const isSessionOpen = envelope.method === "session.open";
      const isCloudProject =
        typeof envelope.context?.projectId === "string" &&
        envelope.context.projectId.startsWith("cloud-session:");
      const isCloudOpen =
        (isSessionOpen && (envelope.params?.mode === "auto" || isCloudProject)) ||
        (envelope.method === "project.activate" && isCloudProject);
      // 与 Host 端到端预算对齐（Cloud 135s < 150s，本地 25s < 35s），超时不再关闭整条远程连接。
      const timeoutMs = isCloudOpen ? 150000 : isSessionOpen ? 35000 : isWrite ? 30000 : 15000;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        if (isSessionOpen) {
          if (this.timedOutOpens.size >= 32) {
            const oldest = this.timedOutOpens.keys().next().value;
            if (oldest !== undefined) this.timedOutOpens.delete(oldest);
          }
          this.timedOutOpens.set(id, envelope.context);
        }
        const error = Object.assign(new Error("读取超时，请刷新或核对原命令"), {
          code: "REQUEST_TIMEOUT",
          ...(isWrite ? { submissionUnknown: true } : {}),
        });
        reject(error);
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, onResult, isWrite });
      try {
        /** @type {import('../../client/generated/host-protocol').RemoteRequest} */
        const request = { id, ...envelope };
        this.secure.send(request);
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(
          Object.assign(new Error("LOCAL_NOT_SENT", { cause: error }), { code: "LOCAL_NOT_SENT" }),
        );
      }
    });
  }
  async receive(messages, onSession) {
    try {
      for await (const message of messages) {
        if (this.closed || !this.isCurrent()) continue;
        if (
          message.event?.startsWith("session.") ||
          (message.event === "command.updated" &&
            this.ready?.negotiatedCapabilities?.includes("deferredSendV1")) ||
          (this.ready?.negotiatedCapabilities?.includes("gui-read-v1") &&
            message.event?.startsWith("shell."))
        ) {
          onSession(message);
          continue;
        }
        const handler = this.pending.get(message.id);
        if (!handler) {
          if (this.timedOutOpens.has(message.id)) {
            const context = this.timedOutOpens.get(message.id);
            this.timedOutOpens.delete(message.id);
            const subscriptionId = message.result?.subscriptionId;
            if (typeof subscriptionId === "string" && subscriptionId && context?.projectId) {
              void this.request({
                method: "subscription.close",
                params: { subscriptionId },
                context: {
                  projectId: context.projectId,
                  ...(typeof message.result?.serviceGeneration === "string"
                    ? { serviceGeneration: message.result.serviceGeneration }
                    : {}),
                },
              }).catch(() => {});
            }
          }
          continue;
        }
        this.pending.delete(message.id);
        clearTimeout(handler.timer);
        if (message.error) {
          handler.reject(Object.assign(new Error(message.error.message), message.error));
          if (message.error.code === "GRANT_CHANGED") this.socket.close();
        } else {
          try {
            handler.onResult?.(message.result);
            handler.resolve(message.result);
          } catch (error) {
            handler.reject(error);
          }
        }
      }
    } finally {
      this.rejectPending();
    }
  }
}
