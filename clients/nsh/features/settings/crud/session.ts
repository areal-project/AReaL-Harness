import type { ShellHostAdapter } from "../../chat/types";
import type {
  WorkbenchProviderCommandParams,
  WorkbenchPluginsCommandParams,
} from "../../../../gui/packages/client/generated/host-protocol";

export function notDispatchedError(message: string): Error & { notDispatched: true } {
  return Object.assign(new Error(message), { notDispatched: true as const });
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/** 同步纯 TS SHA-256（仅用于 UNKNOWN 锁非明文内容摘要比对，不落明文）。 */
export function sha256Hex(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + temp1) >>> 0;
      d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map((n) => n.toString(16).padStart(8, "0")).join("");
}

/** 剥离 SKILL.md 可选 YAML frontmatter 并规范化正文用于摘要核对。 */
export function normalizeSkillBody(raw: string): string {
  return raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "").trim();
}

export function requireValue(ok: unknown, message = "Invalid settings data"): asserts ok {
  if (!ok) throw Error(message);
}
export function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype;
}
export function safeObject(value: unknown) {
  if (Array.isArray(value)) return value.forEach(safeObject);
  if (
    value === null ||
    value === undefined ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  )
    return;
  requireValue(record(value));
  for (const [key, child] of Object.entries(value)) {
    requireValue(!["__proto__", "prototype", "constructor"].includes(key), "Unsafe settings key");
    safeObject(child);
  }
}
export function text(s: unknown): asserts s is string {
  requireValue(typeof s === "string" && s.trim() && !s.includes("\0"), "Missing or invalid text");
}
export function endpoint(raw: unknown): asserts raw is string {
  text(raw);
  requireValue(/^https?:\/\/[^\s/?#@\\]+(?:[/?][^\s#\\]*)?$/i.test(raw), "Invalid endpoint");
  const url = new URL(raw);
  requireValue(url.hostname && !url.username && !url.password, "Invalid endpoint");
}
export function revision(n: unknown): asserts n is number {
  requireValue(typeof n === "number" && Number.isSafeInteger(n) && n >= 0, "Invalid revision");
}
// 早期回执把凭据写入的未知结果包在 subscriptionUnavailable 中，查原请求时也不能释锁。
export function subscriptionUnknown(error: unknown) {
  if (!record(error)) return false;
  if (error.code === "outcomeUnknown") return true;
  const message = error.message;
  return error.code === "subscriptionUnavailable" && typeof message === "string" &&
    (message.includes("outcomeUnknown") || message.includes("credential write helper timed out") ||
      (message.includes("stage=read-header") && message.includes("category=timeout")));
}

export function subscriptionResult(value: unknown, operation: string, sourceId: string) {
  return (
    record(value) &&
    (operation === "probe"
      ? value.state === "connected"
      : value.sourceId === sourceId &&
        typeof value.generation === "string" &&
        value.owner === "nativeV1" &&
        Number.isSafeInteger(value.accountRevision) &&
        Number.isSafeInteger(value.transportRevision))
  );
}
export type SettingsTarget = { sourceId: string; projectId?: string };
type Domain = "providers" | "plugins" | "subscription" | "cancelLogin" | "skills";
type Method =
  | "providers.command"
  | "plugins.command"
  | "subscription.command"
  | "subscription.handoff"
  | "resources"
  | "manage";
type PendingReconcile =
  | {
      kind: "skillSave";
      scope: "user" | "project";
      skillId: string;
      expectedRevision: number;
      bodySha256: string;
      nameSha256: string;
      descriptionSha256: string;
    }
  | {
      kind: "skillToggle";
      scope: "user" | "project";
      skillId: string;
      expectedRevision: number;
      targetEnabled: boolean;
    }
  | {
      kind: "pluginAuth";
      pluginId: string;
      server: string;
      authOperation: "start" | "cancel";
    };

/** Host desktop.command（无 submissionUnknown 注解）上的确定性业务拒绝错误码。 */
const DEFINITE_DESKTOP_REJECTION_CODES = new Set([
  "INVALID_PARAMS",
  "FORBIDDEN",
  "STALE_GENERATION",
  "STALE_EPOCH",
  "CONTROL_BUSY",
  "ID_CONFLICT",
  "GRANT_CHANGED",
  "TARGET_CHANGED",
  "COMMAND_CONFLICT",
  "CAPABILITY_UNAVAILABLE",
  "RESOURCE_UNAVAILABLE",
  "COMMAND_FAILED",
]);
type Pending = {
  id: string;
  method: Method;
  operation: string;
  sending: boolean;
  projectId?: string;
  sourceId: string;
  threadId?: string;
  reconcile?: PendingReconcile;
  checkNote?: string;
};
// manage_service::journaled_mutation_spec 对应的 Core 方法，恢复时校验原操作身份。
export const journalMethods: ReadonlyMap<string, string> = new Map([
  ["pluginArchiveImport", "areal/plugin/importArchive"],
  ["pluginHooksConfigure", "areal/plugin/hooks/configure"],
  ["pluginAuthCredential", "areal/plugin/auth/configure"],
  ["pluginConnection", "areal/plugin/connection"],
  ["pluginComponentConfigure", "areal/plugin/component/configure"],
  ["pluginSetup", "areal/plugin/setup"],
  ["pluginUserConfigSave", "areal/plugin/userConfig/set"],
  ["pluginDevelopmentLink", "areal/plugin/development/link"],
  ["pluginDevelopmentUnlink", "areal/plugin/development/unlink"],
]);
const locks = new Map<string, Pending>();
const listeners = new Map<string, Set<() => void>>();
function emit(key: string) {
  for (const cb of [...(listeners.get(key) ?? [])]) cb();
}

export class SettingsReader<T> {
  private epoch = 0;
  state:
    { kind: "idle" | "loading" } | { kind: "ready"; value: T } | { kind: "error"; error: unknown } =
    { kind: "idle" };
  invalidate() {
    this.epoch++;
    this.state = { kind: "idle" };
  }
  async load(read: () => Promise<T>) {
    const epoch = ++this.epoch;
    this.state = { kind: "loading" };
    try {
      const value = await read();
      if (epoch === this.epoch) this.state = { kind: "ready", value };
    } catch (error) {
      if (epoch === this.epoch) this.state = { kind: "error", error };
    }
    return this.state;
  }
}

// 仅记录操作身份。密钥、配置正文与请求载荷不进入跨视图锁。
export abstract class CrudSession {
  private readonly owner: string;
  private readonly key: string;
  readonly target: Readonly<SettingsTarget>;
  constructor(
    readonly host: ShellHostAdapter,
    target: SettingsTarget,
    domain: Domain,
  ) {
    safeObject(target);
    text(target.sourceId);
    if (target.projectId !== undefined) text(target.projectId);
    this.target = Object.freeze({ sourceId: target.sourceId, projectId: target.projectId });
    this.owner = this.identity();
    this.key = JSON.stringify([this.owner, domain, domain === "plugins" ? null : target.sourceId]);
  }
  private identity() {
    const a = this.host.authority?.();
    text(a?.hostId);
    text(a?.principal);
    return JSON.stringify([a?.hostId, a?.principal]);
  }
  protected connection() {
    requireValue(this.identity() === this.owner, "Settings owner changed");
    const c = this.host.connectionIdentity?.();
    requireValue(c?.connectionId, "Host unavailable");
    return c;
  }
  protected project() {
    const p = this.target.projectId;
    text(p);
    return p;
  }
  get pending() {
    const p = locks.get(this.key);
    return p && { ...p };
  }
  subscribe(cb: () => void) {
    const set = listeners.get(this.key) ?? new Set();
    set.add(cb);
    listeners.set(this.key, set);
    return () => {
      set.delete(cb);
      if (!set.size && listeners.get(this.key) === set) listeners.delete(this.key);
    };
  }
  protected async read<T>(
    method: "providers.read" | "plugins.read" | "manage.read",
    params: Record<string, unknown>,
  ) {
    const c = this.connection();
    safeObject(params);
    const read = () => this.host.workbenchRead!<T>(
      method,
      method === "plugins.read" ? params : { ...params, sourceId: this.target.sourceId },
    );
    // 停机准入锁可能短暂拒绝读取。只在原连接上重读插件信息，写入绝不重放。
    const value = await read().catch(async (error: unknown) => {
      if (!(error instanceof Error) || error.message !== "stopInProgress" ||
          (method !== "plugins.read" && method !== "manage.read")) throw error;
      await new Promise(resolve => setTimeout(resolve, 250));
      requireValue(this.connection().connectionId === c.connectionId, "Stale or invalid response");
      return read();
    });
    requireValue(
      this.connection().connectionId === c.connectionId && record(value),
      "Stale or invalid response",
    );
    return value;
  }
  protected desktop(command: "manage" | "resources", request: Record<string, unknown>) {
    safeObject(request);
    return this.host.settingsDesktop!(
      this.target.sourceId,
      command,
      request,
      this.connection().connectionId,
    );
  }
  protected async guarded<T>(
    method: Method,
    operation: string,
    send: (id: string) => Promise<T>,
    threadId?: string,
    retain?: (value: T) => boolean,
    reconcile?: PendingReconcile,
  ) {
    this.connection();
    requireValue(!this.pending, "Check the original settings operation");
    const transport =
      method === "manage" || method === "resources"
        ? this.host.settingsDesktop
        : method.startsWith("subscription.")
          ? this.host.localSettings
          : this.host.workbenchWrite;
    requireValue(typeof transport === "function", "Settings operation unavailable");
    const entry: Pending = {
      ...this.target,
      id: crypto.randomUUID(),
      method,
      operation,
      sending: true,
      threadId,
      ...(reconcile ? { reconcile } : {}),
    };
    locks.set(this.key, entry);
    try {
      emit(this.key);
      const value = await send(entry.id);
      if (retain?.(value)) entry.sending = false;
      else if (locks.get(this.key) === entry) locks.delete(this.key);
      return value;
    } catch (e) {
      const definitePreDispatch =
        e &&
        typeof e === "object" &&
        Object.hasOwn(e, "notDispatched") &&
        Reflect.get(e, "notDispatched") === true;
      const definiteCommandRejection =
        e &&
        typeof e === "object" &&
        Object.hasOwn(e, "submissionUnknown") &&
        Reflect.get(e, "submissionUnknown") === false &&
        Object.hasOwn(e, "commandId") &&
        Reflect.get(e, "commandId") === entry.id;
      // 对无客户端 requestId 的 resources 写与 pluginAuth：
      // 真实 Host desktop.command 业务拒绝返回 { rpcError: true, code } 且不带 submissionUnknown；
      // 仅当明确为 Host RPC 拒绝且非未知/超时/断连（submissionUnknown !== true）时释锁，传输断连与未知码严格保留 UNKNOWN。
      const errObj = e && typeof e === "object" ? e : null;
      const errSubUnknown =
        errObj && Object.hasOwn(errObj, "submissionUnknown")
          ? Reflect.get(errObj, "submissionUnknown")
          : undefined;
      const errCode =
        errObj && Object.hasOwn(errObj, "code") && typeof Reflect.get(errObj, "code") === "string"
          ? (Reflect.get(errObj, "code") as string)
          : undefined;
      const errCmdId =
        errObj && Object.hasOwn(errObj, "commandId") ? Reflect.get(errObj, "commandId") : undefined;
      const definiteNonReceiptedRpcRejection =
        (method === "resources" || (method === "manage" && operation === "pluginAuth")) &&
        Boolean(
          errObj &&
            Object.hasOwn(errObj, "rpcError") &&
            Reflect.get(errObj, "rpcError") === true &&
            errSubUnknown !== true &&
            (errSubUnknown === false ||
              (errSubUnknown === undefined &&
                errCode !== undefined &&
                DEFINITE_DESKTOP_REJECTION_CODES.has(errCode))) &&
            (errCmdId === undefined || errCmdId === entry.id),
        );
      if (
        (definitePreDispatch || definiteCommandRejection || definiteNonReceiptedRpcRejection) &&
        locks.get(this.key) === entry
      )
        locks.delete(this.key);
      else entry.sending = false;
      throw e;
    } finally {
      emit(this.key);
    }
  }
  protected write<T>(
    method: "providers.command" | "plugins.command",
    params: WorkbenchProviderCommandParams | WorkbenchPluginsCommandParams,
    validate: (v: unknown) => boolean,
  ) {
    safeObject(params);
    if ("expectedRevision" in params) {
      if (method === "plugins.command") revision(params.expectedRevision);
      else text(params.expectedRevision);
    }
    const expectedConnectionId = this.connection().connectionId;
    return this.guarded(method, params.operation, async (commandId) => {
      const r = await this.host.workbenchWrite!<T>(
        method,
        method === "providers.command" ? { ...params, sourceId: this.target.sourceId } : params,
        { commandId, expectedConnectionId },
      );
      requireValue(
        record(r) &&
          r.commandId === commandId &&
          r.method === method &&
          r.submissionUnknown === false &&
          r.admissionState === "accepted" &&
          record(r.receipt) &&
          validate(r.receipt),
        "Unconfirmed settings receipt",
      );
      return r.receipt;
    });
  }
  async check(): Promise<"accepted" | "rejected" | "unknown"> {
    const p = locks.get(this.key);
    if (!p || p.sending) return "unknown";
    const prevNote = p.checkNote;
    const c = this.connection();
    let status: "accepted" | "rejected" | "unknown" = "unknown";
    if(this.host.readNativeReceipt && (p.method==="resources" || p.operation==="pluginArchiveImport")){
      const method = p.method==="resources" ? "resources.command" : "plugins.importArchive";
      const proof=await this.host.readNativeReceipt(p.id,method,c.connectionId);
      status=proof.status==="stillUnknown"?"unknown":proof.status;
    } else if (p.method === "providers.command" || p.method === "plugins.command") {
      const result = await this.host.readWorkbenchCommandReceipt!(p.id, p.method, c.connectionId);
      if (record(result)) {
        if (result.status === "rejected") {
          status = "rejected";
        } else if (result.status === "accepted") {
          // 本机无 context 的 command.read 对 providers.command 返回 WorkbenchProviderCommandResult（revision 为字符串）。
          const rec = result.receipt;
          const validProviderReceipt =
            p.method === "providers.command" &&
            (rec === undefined ||
              (record(rec) &&
                (typeof rec.revision === "string" ||
                  (typeof rec.revision === "number" && Number.isSafeInteger(rec.revision)) ||
                  rec.state === "connected" ||
                  Array.isArray(rec.models) ||
                  rec.storageReset === true)));
          const validPluginReceipt =
            p.method === "plugins.command" &&
            (rec === undefined || (record(rec) && Object.keys(rec).length > 0));
          if (validProviderReceipt || validPluginReceipt) status = "accepted";
        }
      }
    } else if (p.method === "manage" && p.operation !== "pluginAuth") {
      const r = await this.host.settingsDesktop!(
        p.sourceId,
        "manage",
        {
          operation: "pluginSubmission",
          mutation: p.operation === "pluginAuthCredential" ? "pluginAuthConfigure" : p.operation,
          projectId: p.projectId,
          requestId: p.id,
          ...(p.threadId && { threadId: p.threadId }),
        },
        c.connectionId,
      );
      if (
        record(r) &&
        r.confirmed === true &&
        record(r.operation) &&
        r.operation.requestId === p.id &&
        r.operation.method === journalMethods.get(p.operation)
      ) {
        if (r.status === "failed" && (r.accepted === false || record(r.error))) status = "rejected";
        else if (r.status === "completed" && r.accepted === true && record(r.result) && !r.error)
          status = "accepted";
      }
    } else if (p.method === "resources" && p.reconcile && (p.reconcile.kind === "skillSave" || p.reconcile.kind === "skillToggle")) {
      const rec = p.reconcile;
      const ownerParams = {
        scope: rec.scope,
        ...(p.projectId ? { projectId: p.projectId } : {}),
      };
      const r = await this.host.settingsDesktop!(
        p.sourceId,
        "resources",
        {
          operation: "skills",
          ...(rec.scope === "project" && { includeDefaultSelection: true }),
          ...ownerParams,
        },
        c.connectionId,
      );
      if (record(r) && Array.isArray(r.data) && Number.isSafeInteger(r.revision)) {
        const rev = r.revision as number;
        const found = r.data.find(
          (item) => record(item) && item.scope === rec.scope && item.id === rec.skillId,
        ) as Record<string, unknown> | undefined;
        if (rec.kind === "skillToggle") {
          if (rev === rec.expectedRevision + 1 && found && found.enabled === rec.targetEnabled) {
            status = "accepted";
          } else if (rev === rec.expectedRevision) {
            p.checkNote =
              "Standalone skill writes do not have a per-request receipt ID; Host revision is still unchanged. Verify the skill state on Host before retrying.";
          } else {
            p.checkNote =
              "Host skill revision changed without a per-request receipt ID; inspect the skill list manually to confirm whether your edit took effect.";
          }
        } else {
          // skillSave 必须重读目标作用域实际正文并核对非明文 SHA-256 摘要，绝不把并发客户端写入的同 ID 不同内容误判为本次确认。
          if (rev === rec.expectedRevision + 1 && found && !found.error) {
            let bodyRes: unknown;
            try {
              bodyRes = await this.host.settingsDesktop!(
                p.sourceId,
                "resources",
                {
                  operation: "skillRead",
                  id: rec.skillId,
                  ...ownerParams,
                },
                c.connectionId,
              );
            } catch {
              // 读取异常和截断同属证据不足，不能断言另一端修改过内容。
              bodyRes = undefined;
            }
            if (
              !record(bodyRes) ||
              typeof bodyRes.content !== "string" ||
              bodyRes.truncated !== false ||
              typeof found.name !== "string" ||
              typeof found.description !== "string"
            ) {
              p.checkNote =
                "Could not read the complete skill and metadata from Host. Check again to confirm the pending save.";
            } else {
              const bodyHash = sha256Hex(normalizeSkillBody(bodyRes.content));
              const nameHash = sha256Hex(found.name);
              const descriptionHash = sha256Hex(found.description);
              if (
                bodyHash === rec.bodySha256 &&
                nameHash === rec.nameSha256 &&
                descriptionHash === rec.descriptionSha256
              ) {
                status = "accepted";
              } else {
                p.checkNote =
                  "Host contains a skill with this ID whose content or metadata does not match the pending save. Check for a concurrent write.";
              }
            }
          } else if (rev === rec.expectedRevision) {
            p.checkNote =
              "Standalone skill saves do not have a per-request receipt ID; Host revision is still unchanged. Verify the skill list on Host before retrying.";
          } else {
            p.checkNote =
              "Host skill revision changed without a per-request receipt ID; inspect the skill list manually to confirm whether your save took effect.";
          }
        }
      }
    } else if (p.method === "manage" && p.operation === "pluginAuth" && p.reconcile?.kind === "pluginAuth") {
      const rec = p.reconcile;
      const r = await this.host.settingsDesktop!(
        p.sourceId,
        "manage",
        {
          operation: "pluginAuth",
          authOperation: "status",
          projectId: p.projectId,
          id: rec.pluginId,
          server: rec.server,
        },
        c.connectionId,
      );
      const authState = record(r) && typeof r.status === "string" ? r.status : null;
      if (rec.authOperation === "start") {
        if (authState === "pending" || authState === "ready") status = "accepted";
        else if (authState === "failed") status = "rejected";
        else
          p.checkNote =
            "Plugin authorization has no per-request receipt ID and no active authorization session was observed on Host.";
      } else {
        if (r === null || authState === "cancelled") status = "accepted";
        else if (authState === "failed") status = "rejected";
        else
          p.checkNote =
            "Plugin authorization cancellation has no per-request receipt ID and authorization is still reported active on Host.";
      }
    } else if (p.method === "subscription.command" || p.method === "subscription.handoff") {
      const r = await this.host.localSettings!(
        "host.operation",
        { requestId: p.id },
        c.connectionId,
      );
      if (
        record(r) &&
        record(r.operation) &&
        r.operation.requestId === p.id &&
        r.operation.method === p.method
      ) {
        if (
          r.operation.state === "completed" &&
          subscriptionResult(r.operation.result, p.operation, p.sourceId)
        )
          status = "accepted";
        if (
          r.operation.state === "blocked" &&
          record(r.operation.error) &&
          r.operation.error.code === "subscriptionUnavailable" && !subscriptionUnknown(r.operation.error)
        )
          status = "rejected";
      }
    }
    if (this.connection().connectionId !== c.connectionId || locks.get(this.key) !== p)
      return "unknown";
    if (status !== "unknown") {
      locks.delete(this.key);
      emit(this.key);
    } else if (p.checkNote !== prevNote) {
      emit(this.key);
    }
    return status;
  }
}
