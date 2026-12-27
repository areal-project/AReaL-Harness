import * as rpc from "@areal/client-ts/transport";
import { randomUUID, createHash, createHmac } from "node:crypto";
import type {
  LocalMethodMap,
  LocalHostActivityResult,
  LocalHelloResult,
  ProjectRegistration,
} from "@areal/client/protocol";
import { constants } from "node:fs";
import { open, lstat, realpath, mkdir, readFile } from "node:fs/promises";
import { connect } from "node:net";
import { execFile } from "node:child_process";
import { join, isAbsolute, relative, sep } from "node:path";
const MAX_FRAME = 1024 * 1024;

type VaultSlot =
  | { kind: "providerCredential"; sourceId: string; reference: string }
  | { kind: "subscriptionAccount"; sourceId: string; providerId: string }
  | { kind: "subscriptionTransport"; sourceId: string };
export type HostActivity = LocalHostActivityResult;

async function privateJson(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (
      !stat.isFile() ||
      stat.size > 256 * 1024 ||
      stat.uid !== process.getuid?.() ||
      (stat.mode & 0o077) !== 0
    )
      throw new Error("Host discovery file must be private and owned by this user");
    const buffer = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await file.read(buffer);
    if (bytesRead !== stat.size) throw new Error("Host discovery file changed");
    return JSON.parse(buffer.toString("utf8", 0, bytesRead));
  } finally {
    await file.close();
  }
}

async function executableSha256(path: string) {
  return createHash("sha256")
    .update(await readFile(path))
    .digest("hex");
}

function hostIdentityChanged(message: string, cause?: unknown) {
  const error = Object.assign(new Error(message), { code: "HOST_IDENTITY_CHANGED" });
  if (cause !== undefined) error.cause = cause;
  return error;
}

async function checkedExecutableSha256(path: string) {
  try {
    return await executableSha256(path);
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      ["ENOENT", "ENOTDIR"].includes(String(error.code))
    )
      throw hostIdentityChanged("Desktop Host executable disappeared", error);
    throw error;
  }
}

async function prepareHostHome(home: string) {
  await mkdir(home, { recursive: true, mode: 0o700 });
  const directory = await open(
    home,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    const stat = await directory.stat();
    if (!stat.isDirectory() || stat.uid !== process.getuid?.())
      throw new Error("Host home must be owned by the current user");
    const mode = stat.mode & 0o7777;
    if (mode === 0o755) {
      await directory.chmod(0o700);
      console.warn(`Restricted legacy Host home permissions to 700: ${home}`);
    } else if ((mode & 0o7077) !== 0) {
      throw new Error("Host home must be private or legacy mode 755");
    }
    const after = await directory.stat();
    const named = await lstat(home);
    if (
      !named.isDirectory() ||
      after.uid !== process.getuid?.() ||
      (after.mode & 0o7077) !== 0 ||
      after.dev !== named.dev ||
      after.ino !== named.ino
    )
      throw new Error("Host home changed during initialization");
  } finally {
    await directory.close();
  }
}

async function openHostLog(home: string) {
  const log = await open(
    join(home, "host.log"),
    constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW,
    0o600,
  );
  const logStat = await log.stat();
  if (!logStat.isFile() || logStat.uid !== process.getuid?.() || (logStat.mode & 0o077) !== 0) {
    await log.close();
    throw new Error("Host log must be private and owned by this user");
  }
  return log;
}
const HOST_PASSTHROUGH_ENV_KEYS = [
  "AREAL_GUI_USER_DATA",
  "AREAL_CORE_HOME",
  "AREAL_CORE_USER_HOME",
  "AREAL_CORE_CONFIG",
  "AREAL_CORE_CONFIG_HOME",
  "AREAL_HARNESS_TOOL_EXTENSIONS",
  "AREAL_CORE_DESKTOP_CONFIG",
  "AREAL_CORE_SANDBOX_PROFILE",
  "AREAL_CORE_WORKGROUP_POLICY",
  "AREAL_CORE_WORKGROUP_TOOLCHAIN",
  "HOME",
  "PATH",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "TERM",
  "SHELL",
  "USER",
  "LOGNAME",
  "SSH_AUTH_SOCK",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "REQUESTS_CA_BUNDLE",
  "CURL_CA_BUNDLE",
  "GIT_SSL_CAINFO",
  "XDG_DATA_HOME",
  "XDG_CONFIG_HOME",
  "NVM_DIR",
  "FNM_DIR",
  "VOLTA_HOME",
  "MISE_DATA_DIR",
  "MISE_CONFIG_DIR",
  "MISE_INSTALLS_DIR",
  "ASDF_DATA_DIR",
  "PYENV_ROOT",
  "RBENV_ROOT",
  "RUSTUP_HOME",
  "CARGO_HOME",
  "PNPM_HOME",
  "BUN_INSTALL",
  "DENO_INSTALL",
  "RUSTUP_TOOLCHAIN",
  "PYENV_VERSION",
  "RBENV_VERSION",
  "AREAL_HOST_WEBSOCKET",
  "AREAL_STAGED_RUNTIME_CACHE",
  "AREAL_STAGED_RUNTIME_CHANNEL",
  "AREAL_STAGED_RUNTIME_SHA256",
] as const;

// 与 runtime/host-tools UNRESTRICTED_RUNTIME_ENVIRONMENT 对齐；仅在 fullAccess 执行下由 Runtime 放行。
const HOST_UNRESTRICTED_RUNTIME_ENV_KEYS = [
  "PYTHONPATH",
  "PYTHONDONTWRITEBYTECODE",
  "VIRTUAL_ENV",
  "CONDA_PREFIX",
  "CONDA_DEFAULT_ENV",
  "LD_LIBRARY_PATH",
  "LIBRARY_PATH",
  "CPATH",
  "C_INCLUDE_PATH",
  "CPLUS_INCLUDE_PATH",
  "PKG_CONFIG_PATH",
  "CMAKE_PREFIX_PATH",
  "JAVA_HOME",
  "GOPATH",
  "GOROOT",
  "OPAMROOT",
  "OPAM_SWITCH_PREFIX",
  "CAML_LD_LIBRARY_PATH",
  "OCAML_TOPLEVEL_PATH",
  "FREECAD_LIB",
  "MANPATH",
  "PIP_FIND_LINKS",
  "PIP_NO_INDEX",
  "PIP_CERT",
  "UV_FIND_LINKS",
  "UV_NO_INDEX",
  "UV_NATIVE_TLS",
  "HF_HOME",
  "HF_HUB_OFFLINE",
  "TRANSFORMERS_OFFLINE",
  "TORCH_HOME",
] as const;

export function hostEnvironment(home: string, sourceEnv: NodeJS.ProcessEnv = process.env) {
  return {
    ...Object.fromEntries(
      HOST_PASSTHROUGH_ENV_KEYS.flatMap((key) =>
        sourceEnv[key] && !sourceEnv[key].includes("\0") ? [[key, sourceEnv[key]]] : [],
      ),
    ),
    ...Object.fromEntries(
      HOST_UNRESTRICTED_RUNTIME_ENV_KEYS.flatMap((key) => {
        const value = sourceEnv[key];
        return value && value.length <= 4096 && !value.includes("\0") ? [[key, value]] : [];
      }),
    ),
    AREAL_HARNESS_HOME: home,
    AREAL_HARNESS_SERVICE_HOME: home,
  };
}

// 断连不重放写入。调用者必须凭原 requestId 查询持久回执。
export class HostClient {
  #connection = { closed: false };
  #intentKey = "";
  #gatewaySubscription: {
    id: string;
    generation: string;
    sequence: number;
    onState: (state: unknown) => void;
  } | null = null;
  readonly nativeDesktop: boolean;
  readonly stopBlockers: boolean;
  readonly maxFrame: number;
  pending = new Map<
    string,
    {
      resolve: (value: unknown) => void;
      reject: (error: Error, code?: rpc.TransportCode) => void;
    }
  >();
  socket?: import("node:net").Socket;
  bytes = Buffer.alloc(0);
  generation = "";
  hostId = "";
  capabilities: string[] = [];
  home = "";
  identity?: { pid: number; executableDigest?: string; executableVersion: string };
  hello?: LocalHelloResult;
  shellEvent: ((event: unknown) => void) | null = null;
  shellClosed: (() => void) | null = null;
  journals = new Map<string, HostJournal>();
  constructor(options: { nativeDesktop?: boolean; stopBlockers?: boolean } = {}) {
    this.stopBlockers = options.stopBlockers === true;
    this.nativeDesktop = options.nativeDesktop === true;
    this.maxFrame = this.nativeDesktop ? 64 * 1024 * 1024 : MAX_FRAME;
  }
  async connect(home: string) {
    if (this.socket) throw new Error("Host client already connected");
    // 同一客户端允许显式重连，新连接不能复活仍在读取发现文件的旧请求。
    this.#connection.closed = true;
    const connection = (this.#connection = { closed: false });
    const homeStat = await lstat(home);
    if (
      !homeStat.isDirectory() ||
      homeStat.uid !== process.getuid?.() ||
      (homeStat.mode & 0o077) !== 0
    )
      throw new Error("Host home must be private and owned by this user");
    const canonical = await realpath(home);
    const hostStat = await lstat(join(canonical, "host"));
    if (
      !hostStat.isDirectory() ||
      hostStat.uid !== process.getuid?.() ||
      (hostStat.mode & 0o077) !== 0
    )
      throw new Error("Host discovery directory must be private and owned by this user");
    const binding = await privateJson(join(canonical, "host", "auth-binding.json"));
    const descriptor = binding.identity;
    const lock = await lstat(join(canonical, "host.lock"));
    if (
      !lock.isFile() ||
      lock.uid !== process.getuid?.() ||
      (lock.mode & 0o077) !== 0 ||
      binding.uid !== lock.uid ||
      binding.lock?.[0] !== lock.dev ||
      binding.lock?.[1] !== lock.ino ||
      typeof binding.bootUUID !== "string" ||
      !binding.bootUUID ||
      descriptor?.version !== 1 ||
      typeof descriptor.generation !== "string" ||
      typeof descriptor.hostId !== "string" ||
      !isAbsolute(descriptor.socketPath) ||
      descriptor.authFile !== join(canonical, "host", "auth.json")
    )
      throw new Error(
        "Invalid Host descriptor or incompatible protocol. Use the original version to manage this Host.",
      );
    const token = await privateJson(descriptor.authFile).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT")
        throw new Error("Host authentication is incomplete");
      throw error;
    });
    if (typeof token !== "string" || !token) throw new Error("Invalid Host authentication token");
    if (binding.tokenDigest !== createHash("sha256").update(token).digest("hex"))
      throw new Error("Host authentication binding changed");
    const stat = await lstat(descriptor.socketPath);
    if (!stat.isSocket() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0)
      throw new Error("Host socket must be private and owned by this user");
    if (connection.closed) throw new Error("Host client closed");
    this.home = canonical;
    const socket = (this.socket = connect(descriptor.socketPath));
    socket.on("data", (bytes) => {
      if (this.socket === socket) this.receive(bytes);
    });
    socket.on("error", (error) => {
      if (this.socket === socket) this.fail(error);
    });
    socket.on("close", () => {
      if (this.socket === socket)
        this.failTransport("HOST_CONNECTION_CLOSED", "Host connection closed");
    });
    if (connection.closed) throw new Error("Host client closed");
    const hello = await this.request("hello", {
      protocolVersions: [1],
      capabilities: [
        "runtimeMetadataV1",
        ...(this.nativeDesktop ? ["nativeDesktopV2"] : []),
        ...(this.stopBlockers ? ["stopBlockersV1"] : []),
      ],
      authToken: token,
    });
    if (connection.closed) throw new Error("Host client closed");
    if (
      !Number.isSafeInteger(descriptor.pid) ||
      descriptor.pid <= 1 ||
      (hello.pid !== undefined && hello.pid !== descriptor.pid) ||
      hello.version !== 1 ||
      hello.hostId !== descriptor.hostId ||
      hello.generation !== descriptor.generation ||
      !Array.isArray(hello.capabilities) ||
      (this.nativeDesktop && (!hello.capabilities.includes("nativeDesktopV2") || !hello.ownerNonce))
    ) {
      this.close();
      throw Object.assign(new Error("Host identity changed during authentication"), {
        code: "HOST_IDENTITY_CHANGED",
      });
    }
    this.hostId = hello.hostId;
    this.generation = hello.generation;
    this.capabilities = hello.capabilities;
    this.identity = descriptor;
    this.hello = hello;
    this.#intentKey = token;
    return hello;
  }
  async connectOrStart(home: string, binary: string, options: HostStartOptions = {}) {
    options.signal?.throwIfAborted();
    await prepareHostHome(home);
    try {
      return await this.connect(home);
    } catch (error) {
      this.close();
      if (!unavailable(error)) throw error;
    }
    const log = await openHostLog(home);
    await log.close();
    await ensureHost(binary, home, [], options);
    return this.connect(home);
  }
  status() {
    return this.request("host.status", {});
  }
  stopState(): Promise<import("@areal/client/protocol").LocalHostStopStateResult> {
    this.requireCapability("stopStateV1");
    return this.request("host.stopState", {});
  }
  activity(): Promise<HostActivity> {
    this.requireCapability("activity");
    return this.request("host.activity", {});
  }
  diagnosticsCollect() {
    this.requireCapability("diagnosticsV1");
    return this.request("diagnostics.collect", {});
  }
  diagnosticsHealthSummary() {
    this.requireCapability("diagnosticsV1");
    return this.request("diagnostics.healthSummary", {});
  }
  releaseWhenUnused(requestId: string) {
    this.requireCapability("idleReleaseV1");
    return this.request("host.release", { requestId, expectedGeneration: this.generation });
  }
  stop(requestId: string, generation: string, strategy: "ifIdle" | "cancel") {
    this.requireCapability("stopOperations");
    return this.request("host.stop", { requestId, expectedGeneration: generation, strategy });
  }
  ensureProject(
    requestId: string,
    projectId: string,
    launchInputs: unknown,
    credentials?: Record<string, string>,
    resumeScheduling: boolean = false,
  ) {
    this.requireCapability("scheduledActivation");
    return this.request("project.ensure", {
      requestId,
      expectedGeneration: this.generation,
      projectId,
      ...(launchInputs ? { launchInputs } : {}),
      ...(credentials ? { credentials } : {}),
      ...(resumeScheduling ? { resumeScheduling: true } : {}),
      noAutoRestart: true,
    });
  }
  stopProject(
    requestId: string,
    projectId: string,
    serviceGeneration: string,
    strategy: "ifIdle" | "cancel",
    suppressScheduling: boolean = true,
  ) {
    return this.request("project.stop", {
      requestId,
      expectedGeneration: this.generation,
      projectId,
      serviceGeneration,
      strategy,
      ...(suppressScheduling ? {} : { suppressScheduling: false }),
    });
  }
  receive(bytes: Buffer) {
    this.bytes = Buffer.concat([this.bytes, bytes]);
    for (;;) {
      const newline = this.bytes.indexOf(10);
      if (newline < 0) {
        if (this.bytes.length >= this.maxFrame) this.fail(new Error("Host frame exceeds 1 MiB"));
        return;
      }
      if (newline + 1 > this.maxFrame) return this.fail(new Error("Host frame exceeds 1 MiB"));
      const frame = this.bytes.subarray(0, newline);
      this.bytes = this.bytes.subarray(newline + 1);
      try {
        const response = JSON.parse(frame.toString("utf8"));
        if (response.version !== 1) throw new Error("Invalid Host response");
        if (response.method === "remote.gateway.stateChanged") {
          this.gatewayState(response.params, false);
          continue;
        }
        if (["host.shellSettings.changed", "host.notice"].includes(response.method)) {
          this.shellEvent?.(response);
          continue;
        }
        if (typeof response.id !== "string") throw new Error("Invalid Host response");
        const request = this.pending.get(response.id);
        if (!request) throw new Error("Unexpected Host response");
        this.pending.delete(response.id);
        if (response.error)
          request.reject(
            Object.assign(new Error(response.error.message), {
              code: response.error.code,
              hostReply: true,
            }),
          );
        else if (Object.hasOwn(response, "result")) request.resolve(response.result);
        else request.reject(new Error("Host response lacks result"));
      } catch (error) {
        return this.fail(error instanceof Error ? error : new Error("Invalid Host response"));
      }
    }
  }
  failTransport(code: rpc.TransportCode, message: string) {
    this.fail(new Error(message + "; mutation outcome may be unknown"), code);
  }
  fail(error: Error, code?: rpc.TransportCode) {
    this.#intentKey = "";
    this.#gatewaySubscription = null;
    const closed = this.shellClosed;
    this.shellEvent = null;
    this.shellClosed = null;
    closed?.();
    for (const request of this.pending.values()) request.reject(error, code);
    this.pending.clear();
    this.socket?.destroy();
  }
  request<M extends keyof LocalMethodMap>(
    method: M,
    params: unknown,
  ): Promise<LocalMethodMap[M]["result"]> {
    const socket = this.socket;
    if (!socket || socket.destroyed)
      return Promise.reject(
        rpc.transportError("HOST_CONNECTION_CLOSED", "Host is disconnected", "beforeSend"),
      );
    const phase = rpc.sentPhase(method, params);
    const id = randomUUID();
    const bytes = Buffer.from(JSON.stringify({ version: 1, id, method, params }) + "\n");
    if (bytes.length > this.maxFrame)
      return Promise.reject(rpc.preDispatchError("Host request exceeds 1 MiB"));
    return new Promise((resolve, reject) => {
      // Cloud 沙箱冷启动或休眠唤醒可能超过 30 秒，避免过早断开 Host 控制连接。
      const timeoutMs = method === "cloud.session" ? 150000 : 30000;
      const timeout = setTimeout(
        () => this.failTransport("HOST_REQUEST_TIMEOUT", "Host request timed out"),
        timeoutMs,
      );
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timeout);
          if (method === "remote.gateway.subscribe") {
            try {
              this.gatewayState(value, true);
            } catch (error) {
              const failure =
                error instanceof Error ? error : new Error("Invalid Gateway snapshot");
              reject(failure);
              this.fail(failure);
              return;
            }
          }
          resolve(value as LocalMethodMap[M]["result"]);
        },
        reject: (error, code) => {
          clearTimeout(timeout);
          reject(code ? rpc.transportError(code, error.message, phase) : error);
        },
      });
      socket.write(bytes, (error) => {
        if (error) this.fail(error);
      });
    });
  }
  requireCapability(capability: string) {
    if (!this.capabilities.includes(capability))
      throw new Error(
        `Host does not support ${capability}. Manage this Host with its original version.`,
      );
  }
  async subscribeGateway(sourceId: string, onState: (state: unknown) => void) {
    this.requireCapability("remoteGatewayV1");
    if (this.#gatewaySubscription) throw new Error("Gateway subscription already exists");
    const subscription = {
      id: "",
      generation: this.generation,
      sequence: 0,
      onState,
    };
    this.#gatewaySubscription = subscription;
    try {
      await this.request("remote.gateway.subscribe", { sourceId });
    } catch (error) {
      if (this.#gatewaySubscription === subscription) this.#gatewaySubscription = null;
      throw error;
    }
  }
  gatewayState(value: unknown, initial: boolean) {
    const subscription = this.#gatewaySubscription;
    if (
      !subscription ||
      !value ||
      typeof value !== "object" ||
      !("subscriptionId" in value) ||
      typeof value.subscriptionId !== "string" ||
      !value.subscriptionId ||
      !("generation" in value) ||
      value.generation !== subscription.generation ||
      !("sequence" in value) ||
      typeof value.sequence !== "number" ||
      !Number.isSafeInteger(value.sequence) ||
      !("state" in value) ||
      (initial
        ? subscription.id !== "" || value.sequence !== 0
        : value.subscriptionId !== subscription.id || value.sequence !== subscription.sequence + 1)
    )
      throw new Error("Gateway subscription identity or sequence changed");
    subscription.onState(value.state);
    subscription.id = value.subscriptionId;
    subscription.sequence = value.sequence;
  }
  intentDigest(method: string, sourceId: string, requestId: string, canonicalJson: string) {
    if (!this.#intentKey || !this.socket || this.socket.destroyed)
      throw new Error("Host is disconnected");
    return createHmac("sha256", this.#intentKey)
      .update(JSON.stringify(["areal.host.intent.v1", method, sourceId, requestId]))
      .update("\0")
      .update(canonicalJson)
      .digest("hex");
  }
  listProjects() {
    this.requireCapability("projects");
    return this.request("projects.list", {});
  }
  registerProject(requestId: string, registration: ProjectRegistration) {
    this.requireCapability("projects");
    return this.request("projects.register", {
      requestId,
      expectedGeneration: this.generation,
      registration,
    });
  }
  operation(requestId: string) {
    return this.request("host.operation", { requestId });
  }
  vaultRead(slot: VaultSlot, options: { interactionAllowed?: boolean } = {}) {
    this.requireCapability("credentialVault");
    if (options.interactionAllowed === false) {
      try {
        this.requireCapability("credentialVaultNoninteractiveV1");
      } catch {
        return Promise.reject(
          Object.assign(new Error("Host 需要升级后才能在后台读取凭据"), {
            code: "storageLocked",
          }),
        );
      }
    }
    return this.request("vault.read", { slot, ...options });
  }
  async vaultReplace(requestId: string, slot: VaultSlot, expectedRevision: number, value: unknown) {
    this.requireCapability("credentialVault");
    try {
      return await this.request("vault.replace", {
        requestId,
        expectedGeneration: this.generation,
        slot,
        expectedRevision,
        value,
      });
    } catch (error) {
      throw Object.assign(error instanceof Error ? error : new Error("Host vault write failed"), {
        requestId,
        operation: "vault.replace",
      });
    }
  }
  journal(projectId: string) {
    this.requireCapability("submissionJournal");
    let journal = this.journals.get(projectId);
    if (!journal) {
      journal = new HostJournal(this, projectId);
      this.journals.set(projectId, journal);
    }
    return journal;
  }
  async journalFile(path: string, flags: number) {
    const actual = await realpath(path);
    const within = relative(join(this.home, "host"), actual);
    if (!within || within === ".." || within.startsWith(".." + sep) || isAbsolute(within))
      throw new Error("Journal slot is outside Host storage");
    const file = await open(path, flags | constants.O_NOFOLLOW);
    const stat = await file.stat();
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
      await file.close();
      throw new Error("Journal slot must be private and owned by this user");
    }
    return file;
  }
  close() {
    this.#connection.closed = true;
    this.failTransport("HOST_CONNECTION_CLOSED", "Host client disconnected");
    this.socket = undefined;
    this.bytes = Buffer.alloc(0);
  }
}

function unavailable(error: unknown) {
  return (
    error instanceof Error &&
    "code" in error &&
    ["ENOENT", "ECONNREFUSED"].includes(String(error.code))
  );
}
export type HostTarget = {
  home: string;
  hostId: string;
  generation: string;
  pid: number;
  appRunId?: string;
  managed: boolean;
  version: string;
  bundleDigest?: string;
  executable?: string;
  runtimeMetadata?: boolean;
  executableDigest?: string;
};

export type LifecycleReply = {
  outcome: string;
  intent?: "stop-host" | "prepare-install" | "quit-interface";
  strategy?: "ifIdle" | "cancel";
  code?: string;
  target?: HostTarget;
  requestId?: string;
  targetHostId?: string;
  targetGeneration?: string;
  stopped: boolean;
  settled: boolean;
  readiness?: "ready" | "offline" | "blocked";
  runtime?: { pid: number; executable: string; generation: string };
  operation?: {
    requestId: string;
    kind: "stopHost";
    phase: string;
    targets: { projectId: string; phase: string; message?: string }[];
    blocker?: {
      projectId: string;
      method: string;
      blockerRequestId: string;
      generation: string;
      stage: string;
      reason: string;
      state?: string;
    };
  };
};

type DesktopConfig = { configHome?: string; config?: string };

export async function hostLifecycle(
  binary: string,
  home: string,
  command: "status" | "ensure-running" | "settle",
  args: string[] = [],
  profile?: string,
  signal?: AbortSignal,
  timeout = 20000,
  desktop?: DesktopConfig,
): Promise<LifecycleReply> {
  const { stdout } = await executeHost(
    binary,
    [
      "host",
      command,
      "--json",
      "--timeout-ms",
      String(timeout),
      ...(profile ? ["--profile", profile] : []),
      ...args,
    ],
    {
      env: {
        ...hostEnvironment(home),
        ...(desktop && profile ? { AREAL_GUI_USER_DATA: profile } : {}),
        ...(desktop?.configHome ? { AREAL_CORE_CONFIG_HOME: desktop.configHome } : {}),
        ...(desktop?.config ? { AREAL_CORE_CONFIG: desktop.config } : {}),
      },
      timeout: timeout + 1000,
      signal,
    },
  );
  const result: LifecycleReply = JSON.parse(stdout);
  if (!result || typeof result.outcome !== "string")
    throw new Error("Invalid Host lifecycle response");
  return result;
}

const MAX_ATTACH_RETRIES = 4;
type HostStartOptions = { signal?: AbortSignal; maxAttachRetries?: number };

async function ensureHost(
  binary: string,
  home: string,
  args: string[],
  options: HostStartOptions & DesktopConfig & { profile?: string },
) {
  const { profile, signal, maxAttachRetries = MAX_ATTACH_RETRIES } = options;
  const ensure = (flags: string[]) => {
    signal?.throwIfAborted();
    return hostLifecycle(binary, home, "ensure-running", flags, profile, signal, 140000, options);
  };
  let reply = await ensure(args);
  // 大型切换可能跨过多轮等待。后续只允许附着，启动者退出时不能再次拉起。
  const attach = args.includes("--attach-only") ? args : [...args, "--attach-only"];
  let remaining = Math.min(maxAttachRetries, MAX_ATTACH_RETRIES);
  while (
    remaining > 0 &&
    reply.outcome === "UNKNOWN" &&
    reply.code === "HOST_STARTING" &&
    !reply.operation &&
    !reply.requestId
  ) {
    remaining--;
    reply = await ensure(attach);
  }
  if (reply.outcome !== "attached" || !reply.target)
    throw Object.assign(new Error("后台尚未就绪，请检查原操作"), {
      code: reply.code ?? "LIFECYCLE_INCOMPLETE",
      lifecycle: reply,
    });
  return reply.target;
}

/** Main 只持有认证连接的代际，不持有共享后台的进程生命周期。 */
export class DesktopHostOwner {
  target?: HostTarget;
  get authenticated() {
    return !!this.target;
  }
  constructor(
    _appRunId?: string,
    private readonly canStart: () => boolean = () => true,
  ) {}
  assertOwned(client: HostClient) {
    const t = this.target;
    const hello = client.hello;
    if (
      !t ||
      !hello ||
      t.home !== client.home ||
      t.hostId !== client.hostId ||
      t.generation !== client.generation ||
      t.pid !== client.identity?.pid ||
      t.appRunId !== hello.appRunId ||
      t.version !== hello.executableVersion ||
      client.identity.executableVersion !== hello.executableVersion ||
      client.identity.executableDigest !== hello.executableDigest ||
      (t.runtimeMetadata && !hello.capabilities.includes("runtimeMetadataV1")) ||
      t.bundleDigest !== hello.bundleDigest ||
      t.executableDigest !== hello.executableDigest ||
      hello.pid !== t.pid ||
      (hello.stagedRuntime &&
        (!hello.capabilities.includes("runtimeMetadataV1") ||
          !/^[a-f0-9]{64}$/.test(hello.bundleDigest ?? "") ||
          !hello.executableDigest ||
          hello.executableDigest !== client.identity.executableDigest ||
          hello.runtimeVersion !== t.version))
    )
      throw Object.assign(new Error("Desktop Host changed"), { code: "HOST_IDENTITY_CHANGED" });
  }
  async authoritativeExecutable(binary: string) {
    const target = this.target;
    if (!target)
      throw Object.assign(new Error("Desktop Host is not attached"), {
        code: "HOST_IDENTITY_CHANGED",
      });
    if (target.bundleDigest) {
      if (!target.executable || !isAbsolute(target.executable) || target.managed || target.appRunId)
        throw hostIdentityChanged("后台运行包来源未确认");
      return target.executable;
    }
    if (!target.runtimeMetadata)
      throw Object.assign(
        new Error("Desktop Host is from an older release; restart it before attaching this GUI"),
        { code: "HOST_IDENTITY_CHANGED" },
      );
    // 过渡期 Host 可能声明运行时元数据却省略可执行文件摘要。
    // 保持附着兼容，并继续由 Host 自身的 workbench 校验作为权威。
    if (!target.executableDigest) return target.managed ? binary : undefined;
    if (target.managed) {
      let installation: Awaited<ReturnType<typeof privateJson>> | undefined;
      try {
        installation = await privateJson(join(target.home, "host/service-install.json"));
      } catch (error) {
        if (
          !(
            error instanceof Error &&
            "code" in error &&
            ["ENOENT", "ENOTDIR"].includes(String(error.code))
          )
        )
          throw error;
      }
      if (typeof installation?.executable === "string" && isAbsolute(installation.executable)) {
        let executable: string | undefined;
        try {
          executable = await realpath(installation.executable);
        } catch (error) {
          if (
            !(
              error instanceof Error &&
              "code" in error &&
              ["ENOENT", "ENOTDIR"].includes(String(error.code))
            )
          )
            throw error;
        }
        if (
          executable &&
          (!target.executableDigest ||
            (await checkedExecutableSha256(executable)) === target.executableDigest)
        )
          return executable;
      }
    }
    if (
      target.executableDigest &&
      (await checkedExecutableSha256(binary)) === target.executableDigest
    )
      return target.managed ? binary : undefined;
    throw Object.assign(
      new Error("Desktop Host executable differs from this GUI; restart it before attaching"),
      { code: "HOST_IDENTITY_CHANGED" },
    );
  }
  async connect(
    client: HostClient,
    home: string,
    binary: string,
    options: DesktopConfig & HostStartOptions & { profile?: string; automatic?: boolean } = {},
  ) {
    try {
      const target = await ensureHost(
        binary,
        home,
        [
          ...(this.canStart() ? [] : ["--attach-only"]),
          ...(options.automatic ? ["--automatic"] : []),
        ],
        options,
      );
      // CLI 已完成准入，连接只核对本次批准的同一代，不能在换代时自行重新选主。
      try {
        await client.connect(home);
      } catch (error) {
        client.close();
        if (!unavailable(error)) throw error;
        await client.connect(home);
      }
      this.target = target;
      this.assertOwned(client);
    } catch (error) {
      this.target = undefined;
      client.close();
      throw error;
    }
  }
  async finish() {
    this.target = undefined;
  }
}

type JournalSnapshot = { version: 1; pending: unknown[]; outcomes: Record<string, unknown> };
class HostJournal {
  client: HostClient;
  projectId: string;
  chain: Promise<unknown>;
  constructor(client: HostClient, projectId: string) {
    this.client = client;
    this.projectId = projectId;
    this.chain = Promise.resolve();
  }
  async read() {
    const result = await this.client.request("journal.read", { projectId: this.projectId });
    const file = await this.client.journalFile(result.snapshotPath, constants.O_RDONLY);
    let bytes;
    try {
      bytes = await file.readFile();
    } finally {
      await file.close();
    }
    if (
      bytes.length !== result.byteLength ||
      createHash("sha256").update(bytes).digest("hex") !== result.sha256
    )
      throw new Error("Host journal snapshot digest mismatch");
    const snapshot: JournalSnapshot = JSON.parse(bytes.toString("utf8"));
    if (
      snapshot.version !== 1 ||
      !Array.isArray(snapshot.pending) ||
      !snapshot.outcomes ||
      typeof snapshot.outcomes !== "object" ||
      Array.isArray(snapshot.outcomes)
    )
      throw new Error("Invalid Host journal snapshot");
    return { revision: result.revision, snapshot };
  }
  change(mutate: (snapshot: JournalSnapshot) => JournalSnapshot | Promise<JournalSnapshot>) {
    const result = this.chain.then(async () => {
      for (;;) {
        const current = await this.read();
        const next = await mutate(current.snapshot);
        const bytes = Buffer.from(JSON.stringify(next));
        const requestId = randomUUID();
        try {
          const prepared = await this.client.request("journal.prepare", {
            requestId,
            expectedGeneration: this.client.generation,
            projectId: this.projectId,
            expectedRevision: current.revision,
            sha256: createHash("sha256").update(bytes).digest("hex"),
            byteLength: bytes.length,
          });
          if (prepared.state === "blocked" && prepared.error?.code === "revisionConflict") continue;
          if (prepared.state !== "prepared" || typeof prepared.writePath !== "string")
            throw new Error("Host journal prepare is not complete");
          const file = await this.client.journalFile(prepared.writePath, constants.O_WRONLY);
          try {
            await file.truncate(0);
            await file.writeFile(bytes);
            await file.sync();
          } finally {
            await file.close();
          }
          const receipt = await this.client.request("journal.commit", {
            requestId,
            expectedGeneration: this.client.generation,
            slotId: prepared.slotId,
          });
          if (receipt.state === "blocked" && receipt.error?.code === "revisionConflict") continue;
          if (receipt.state !== "completed") throw new Error("Host journal commit is not complete");
          return receipt;
        } catch (error) {
          throw Object.assign(
            error instanceof Error ? error : new Error("Host journal commit failed"),
            { requestId, operation: "journal.commit" },
          );
        }
      }
    });
    this.chain = result.catch(() => {});
    return result;
  }
}

/** 原生外壳只可读取版本及运行 Host 安装/离线回执命令，不能借此启动 Core。 */
export function executeHost(
  binary: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv; timeout?: number; maxBuffer?: number; signal?: AbortSignal },
): Promise<{ stdout: string; stderr: string }> {
  if (
    !(
      (args.length === 1 && args[0] === "--version") ||
      (args[0] === "host" &&
        [
          "install",
          "uninstall",
          "service-status",
          "operation",
          "wait-released",
          "status",
          "settle",
          "ensure-running",
          "stage-update",
        ].includes(args[1] ?? ""))
    ) ||
    !isAbsolute(binary)
  )
    return Promise.reject(new Error("Unsupported native Host command"));
  return new Promise((resolve, reject) =>
    execFile(
      binary,
      args,
      { ...options, encoding: "utf8", maxBuffer: options.maxBuffer ?? 1024 * 1024 },
      (error, stdout, stderr) => (error ? reject(error) : resolve({ stdout, stderr })),
    ),
  );
}
