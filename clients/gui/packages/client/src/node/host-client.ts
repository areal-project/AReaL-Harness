import { randomUUID, createHash, createHmac } from "node:crypto";
import type {
  LocalMethodMap,
  LocalHostActivityResult,
  LocalGuiSourceResult,
  LocalHelloResult,
  ProjectRegistration,
  Source,
} from "@areal/client/protocol";
import { constants } from "node:fs";
import { open, lstat, realpath, mkdir } from "node:fs/promises";
import { connect } from "node:net";
import { once } from "node:events";
import { spawn, execFile } from "node:child_process";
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
  "AREAL_SPACES_TEST_ROOT",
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
  #intentKey = "";
  #gatewaySubscription: {
    id: string;
    generation: string;
    sequence: number;
    onState: (state: unknown) => void;
  } | null = null;
  readonly desktopCore: boolean;
  readonly stopBlockers: boolean;
  readonly maxFrame: number;
  pending = new Map<
    string,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  socket?: import("node:net").Socket;
  bytes = Buffer.alloc(0);
  generation = "";
  hostId = "";
  capabilities: string[] = [];
  home = "";
  identity?: { pid: number; executableDigest?: string };
  hello?: LocalHelloResult;
  desktopCoreEvent: ((event: unknown) => void) | null = null;
  desktopCoreClosed: (() => void) | null = null;
  journals = new Map<string, HostJournal>();
  constructor(options: { desktopCore?: boolean; stopBlockers?: boolean } = {}) {
    this.stopBlockers = options.stopBlockers === true;
    this.desktopCore = options.desktopCore === true;
    this.maxFrame = this.desktopCore ? 64 * 1024 * 1024 : MAX_FRAME;
  }
  async connect(home: string) {
    if (this.socket) throw new Error("Host client already connected");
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
    this.home = canonical;
    const descriptor = await privateJson(join(canonical, "host", "host.json"));
    if (
      descriptor.version !== 1 ||
      typeof descriptor.generation !== "string" ||
      typeof descriptor.hostId !== "string" ||
      !isAbsolute(descriptor.socketPath) ||
      descriptor.authFile !== join(canonical, "host", "auth.json")
    )
      throw new Error("Invalid Host descriptor");
    const token = await privateJson(descriptor.authFile);
    if (typeof token !== "string" || !token) throw new Error("Invalid Host authentication token");
    const stat = await lstat(descriptor.socketPath);
    if (!stat.isSocket() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0)
      throw new Error("Host socket must be private and owned by this user");
    const socket = (this.socket = connect(descriptor.socketPath));
    socket.on("data", (bytes) => {
      if (this.socket === socket) this.receive(bytes);
    });
    socket.on("error", (error) => {
      if (this.socket === socket) this.fail(error);
    });
    socket.on("close", () => {
      if (this.socket === socket)
        this.fail(new Error("Host connection closed; mutation outcome may be unknown"));
    });
    const hello = await this.request("hello", {
      protocolVersions: [1],
      capabilities: [
        ...(process.env.AREAL_STAGED_RUNTIME_CACHE ? ["runtimeMetadataV1"] : []),
        ...(this.desktopCore ? ["desktopCore"] : []),
        ...(this.stopBlockers ? ["stopBlockersV1"] : []),
      ],
      authToken: token,
    });
    if (
      !Number.isSafeInteger(descriptor.pid) ||
      descriptor.pid <= 1 ||
      (hello.pid !== undefined && hello.pid !== descriptor.pid) ||
      hello.version !== 1 ||
      hello.hostId !== descriptor.hostId ||
      hello.generation !== descriptor.generation ||
      !Array.isArray(hello.capabilities)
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
  async connectOrStart(home: string, binary: string) {
    await prepareHostHome(home);
    try {
      return await this.connect(home);
    } catch {
      this.close();
    }
    const log = await openHostLog(home);
    const child = spawn(binary, ["host", "run"], {
      env: {
        ...hostEnvironment(home),
      },
      detached: true,
      stdio: ["ignore", "ignore", log.fd],
      windowsHide: true,
    });
    let failure;
    child.on("error", (error) => {
      failure = error;
    });
    child.unref();
    await log.close();
    const deadline = Date.now() + 15000;
    for (;;) {
      if (failure) throw failure;
      try {
        return await this.connect(home);
      } catch (error) {
        this.close();
        if (Date.now() >= deadline) throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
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
        if (response.method === "desktop.core.event" && this.desktopCoreEvent) {
          this.desktopCoreEvent(response.params);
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
            }),
          );
        else if (Object.hasOwn(response, "result")) request.resolve(response.result);
        else request.reject(new Error("Host response lacks result"));
      } catch (error) {
        return this.fail(error instanceof Error ? error : new Error("Invalid Host response"));
      }
    }
  }
  fail(error: Error) {
    this.#intentKey = "";
    this.#gatewaySubscription = null;
    this.desktopCoreClosed?.();
    this.desktopCoreEvent = null;
    this.desktopCoreClosed = null;
    for (const request of this.pending.values()) request.reject(error);
    this.pending.clear();
    this.socket?.destroy();
  }
  request<M extends keyof LocalMethodMap>(
    method: M,
    params: unknown,
  ): Promise<LocalMethodMap[M]["result"]> {
    const socket = this.socket;
    if (!socket || socket.destroyed) return Promise.reject(new Error("Host is disconnected"));
    const id = randomUUID();
    const bytes = Buffer.from(JSON.stringify({ version: 1, id, method, params }) + "\n");
    if (bytes.length > this.maxFrame)
      return Promise.reject(new Error("Host request exceeds 1 MiB"));
    return new Promise((resolve, reject) => {
      // Cloud 沙箱冷启动或休眠唤醒可能超过 30 秒，避免过早断开 Host 控制连接。
      const timeoutMs =
        method === "desktop.command" &&
        params &&
        typeof params === "object" &&
        "command" in params &&
        params.command === "cloudSession"
          ? 150000
          : 30000;
      const timeout = setTimeout(
        () => this.fail(new Error("Host request timed out; mutation outcome may be unknown")),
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
        reject: (error) => {
          clearTimeout(timeout);
          reject(error);
        },
      });
      socket.write(bytes, (error) => {
        if (error) this.fail(error);
      });
    });
  }
  requireCapability(capability: string) {
    if (!this.capabilities.includes(capability))
      throw new Error(`Host does not support ${capability}`);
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
  attachSource(source: unknown) {
    this.requireCapability("guiImport");
    return this.request("gui.attachSource", { source });
  }
  sourceState(source: Source): Promise<LocalGuiSourceResult | null> {
    return this.request("gui.source", { source });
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
  importSource(requestId: string, source: unknown) {
    return this.request("gui.import", {
      requestId,
      expectedGeneration: this.generation,
      source,
    });
  }
  importStatus(migrationId: string) {
    return this.request("gui.importStatus", { migrationId });
  }
  retirementPrepare(requestId: string, migrationId: string) {
    return this.request("gui.retirementPrepare", {
      requestId,
      migrationId,
      expectedGeneration: this.generation,
    });
  }
  retirementConfirm(requestId: string, migrationId: string, planId: string) {
    return this.request("gui.retirementConfirm", {
      requestId,
      migrationId,
      planId,
      expectedGeneration: this.generation,
    });
  }
  retirementStatus(migrationId: string) {
    return this.request("gui.retirementStatus", { migrationId });
  }
  importSecret(
    migrationId: string,
    secret: { slot: unknown; sourceDigest: string; requestId?: string },
    value: unknown,
  ) {
    return this.request("gui.importSecret", {
      requestId: secret.requestId ?? randomUUID(),
      expectedGeneration: this.generation,
      migrationId,
      slot: secret.slot,
      sourceDigest: secret.sourceDigest,
      value,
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
    this.fail(new Error("Host client disconnected; mutation outcome may be unknown"));
    this.socket = undefined;
    this.bytes = Buffer.alloc(0);
  }
}

function unavailable(error: unknown) {
  return (
    error instanceof Error &&
    "code" in error &&
    ["ENOENT", "ECONNREFUSED", "ECONNRESET"].includes(String(error.code))
  );
}
async function discover(client: HostClient, home: string) {
  try {
    try {
      await client.connect(home);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "HOST_IDENTITY_CHANGED"))
        throw error;
      // 目录与握手之间发生换代。重读一次，丢弃旧授权，外层从 ifIdle 重新判断。
      client.close();
      await client.connect(home);
      return "rediscovered" as const;
    }
    return true;
  } catch (error) {
    client.close();
    if (unavailable(error)) return false;
    throw error;
  }
}
const pause = () => new Promise<void>((resolve) => setTimeout(resolve, 50));

async function waitForHostLease(binary: string, home: string, generation: string) {
  try {
    await executeHost(binary, ["host", "wait-released", "--generation", generation], {
      env: hostEnvironment(home),
      timeout: 16000,
    });
  } catch {
    throw Object.assign(new Error("Original Host lease release is unconfirmed"), {
      code: "LIFECYCLE_INCOMPLETE",
    });
  }
}

/** Electron Main 独占子进程及生命周期写端。短连接可以重建，退出凭据始终留在同一 owner。 */
export class DesktopHostOwner {
  readonly appRunId: string;
  target?: { home: string; hostId: string; generation: string };
  get authenticated() {
    return !!this.target;
  }
  private child?: import("node:child_process").ChildProcess;
  private generation?: string;
  private launch?: { home: string; binary: string };
  private pendingTakeover?: {
    requestId: string;
    hostId: string;
    generation: string;
    strategy: "ifIdle" | "cancel";
  };
  constructor(
    appRunId: string = randomUUID(),
    private readonly canStart: () => boolean = () => true,
  ) {
    this.appRunId = appRunId;
  }
  get running() {
    return !!this.child?.pid && this.child.exitCode === null && this.child.signalCode === null;
  }
  assertOwned(client: HostClient) {
    if (
      !this.running ||
      client.hello?.appRunId !== this.appRunId ||
      client.hello.pid !== this.child?.pid ||
      (process.env.AREAL_STAGED_RUNTIME_CACHE &&
        (!client.hello.capabilities.includes("runtimeMetadataV1") ||
          client.hello.stagedRuntime !== true ||
          !/^[a-f0-9]{64}$/.test(client.hello.bundleDigest ?? "") ||
          !client.hello.executableDigest ||
          client.hello.executableDigest !== client.identity?.executableDigest ||
          client.hello.runtimeVersion !== client.hello.executableVersion)) ||
      client.generation !== this.generation
    )
      throw Object.assign(new Error("Desktop Host changed"), { code: "HOST_IDENTITY_CHANGED" });
  }
  private requireStart() {
    if (!this.canStart())
      throw Object.assign(new Error("Restart Desktop to use the replacement build"), {
        code: "credentialHostRestartRequired",
      });
  }
  private async spawn(home: string, binary: string) {
    this.requireStart();
    const log = await openHostLog(home);
    try {
      this.target = undefined;
      this.generation = randomUUID();
      this.launch = { home, binary };
      const child = spawn(
        binary,
        ["host", "run", "--desktop-owner", this.appRunId, "--desktop-generation", this.generation],
        {
          env: hostEnvironment(home),
          stdio: ["ignore", "ignore", log.fd, "pipe"],
          windowsHide: true,
        },
      );
      this.child = child;
      await once(child, "spawn");
    } finally {
      await log.close();
    }
  }
  async connect(
    client: HostClient,
    home: string,
    binary: string,
    confirmBusy: () => Promise<boolean>,
    allowTakeover = true,
  ) {
    await prepareHostHome(home);
    const cache = process.env.AREAL_STAGED_RUNTIME_CACHE;
    let cacheRoot: string | undefined;
    async function resolveCache() {
      if (!cache || !isAbsolute(cache)) throw new Error("Staged runtime cache must be absolute");
      if (cacheRoot) return cacheRoot;
      const info = await lstat(cache);
      if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0)
        throw new Error("Staged runtime cache must be private");
      cacheRoot = await realpath(cache);
      return cacheRoot;
    }
    if (cache) {
      if (!isAbsolute(cache)) throw new Error("Staged runtime cache must be absolute");
      try {
        await lstat(join(home, "host", "service-install.json"));
        throw new Error("Installed service owns this Host");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    let deadline = Date.now() + 20000;
    let started = false;
    try {
      for (;;) {
        if (Date.now() >= deadline) throw new Error("Desktop Host startup timed out");
        if (!(await discover(client, home))) {
          if (!this.running) {
            // 登记完成到派生之间也可能输掉锁。macOS 的竞争退出码为 0，只等赢家发布，不重复启动。
            if (started && cache && this.child?.exitCode === 0) {
              await pause();
              continue;
            }
            if (started) throw new Error("Desktop Host exited during startup");
            let executable = binary;
            if (cache) {
              // 准备大体积浏览器资产独立于启动握手。只接受摘要，本地重建固定入口。
              this.requireStart();
              const { stdout } = await executeHost(binary, ["host", "stage-runtime"], {
                env: hostEnvironment(home),
                timeout: 120000,
              });
              const parsed: unknown = JSON.parse(stdout);
              if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
                throw new Error("Invalid staged runtime response");
              if ("alreadyRunning" in parsed && parsed.alreadyRunning === true) {
                await pause();
                continue;
              }
              const digest = "bundleDigest" in parsed ? parsed.bundleDigest : undefined;
              if (typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest))
                throw new Error("Invalid staged runtime digest");
              executable = join(
                await resolveCache(),
                digest,
                "Contents/Resources/areal-core/bin/areal",
              );
              deadline = Date.now() + 20000;
            }
            await this.spawn(home, executable);
            started = true;
          }
          await pause();
          continue;
        }
        if (client.hello?.appRunId) {
          this.assertOwned(client);
          if (cache) {
            const channel = process.env.AREAL_STAGED_RUNTIME_CHANNEL || "stable";
            const selected = (await privateJson(join(client.home, "runtime-selector.json")))[
              channel
            ];
            const homeKey = createHash("sha256").update(client.home).digest("hex");
            const digest = client.hello.bundleDigest!;
            const lease = await privateJson(
              join(await resolveCache(), "leases", digest, `${homeKey}.lease`),
            );
            if (
              selected?.digest !== digest ||
              lease.digest !== digest ||
              selected.version !== client.hello.runtimeVersion ||
              lease.version !== selected.version
            )
              throw new Error("Staged Host identity changed");
            this.assertOwned(client);
          }
          this.target = { home: client.home, hostId: client.hostId, generation: client.generation };
          return;
        }
        // CLI 可能抢先拿锁。先撤销仍在等锁的子进程，避免用户取消后它迟到启动。
        if (started) {
          await this.finish();
          started = false;
        }
        if (!allowTakeover)
          throw Object.assign(new Error("Original stop requires reconciliation"), {
            code: "LIFECYCLE_INCOMPLETE",
          });
        const { hostId, generation } = client;
        const pid = client.identity!.pid;
        const stop = async (strategy: "ifIdle" | "cancel") => {
          const pending = this.pendingTakeover;
          const same = pending?.hostId === hostId && pending.generation === generation;
          const original = same
            ? pending
            : { requestId: randomUUID(), hostId, generation, strategy };
          this.pendingTakeover = original;
          const lookup = async () => {
            const { stdout } = await executeHost(
              binary,
              ["host", "operation", original.requestId, "--json"],
              {
                env: hostEnvironment(home),
                timeout: 10000,
              },
            );
            return JSON.parse(stdout).operation as LocalMethodMap["host.stop"]["result"] | null;
          };
          // 响应丢失时只查同一请求，包括用户稍后重试连接的情况。
          const result = same
            ? await lookup()
            : await client.stop(original.requestId, generation, strategy).catch(lookup);
          if (
            !result ||
            result.requestId !== original.requestId ||
            result.hostId !== hostId ||
            result.generation !== generation ||
            result.strategy !== original.strategy ||
            !["blocked", "partial", "completed"].includes(result.state)
          )
            throw Object.assign(new Error("Original Host stop is unconfirmed"), {
              code: "LIFECYCLE_INCOMPLETE",
              requestId: original.requestId,
            });
          this.pendingTakeover = undefined;
          return result;
        };
        let receipt = await stop("ifIdle");
        if (receipt.state === "blocked" || String(receipt.state) === "partial") {
          if (!(await confirmBusy()))
            throw Object.assign(new Error("Desktop startup canceled"), {
              code: "LIFECYCLE_CANCELED",
            });
          deadline = Date.now() + 20000;
          client.close();
          const discovered = await discover(client, home);
          if (!discovered) continue;
          if (
            discovered === "rediscovered" ||
            client.hostId !== hostId ||
            client.generation !== generation ||
            client.identity?.pid !== pid ||
            client.hello?.appRunId
          ) {
            client.close();
            continue;
          }
          receipt = await stop("cancel");
        }
        if (
          receipt.state !== "completed" ||
          receipt.hostId !== hostId ||
          receipt.generation !== generation
        )
          throw Object.assign(new Error("Original Host stop incomplete"), {
            code: "LIFECYCLE_INCOMPLETE",
            ...(receipt.state === "blocked" ? { reason: "HOST_TAKEOVER_BLOCKED" } : {}),
            pid,
            stopState: receipt.state,
          });
        client.close();
        const exitDeadline = Date.now() + 15000;
        for (;;) {
          try {
            process.kill(pid, 0);
          } catch (error) {
            if (error instanceof Error && "code" in error && error.code === "ESRCH") break;
            throw error;
          }
          if (Date.now() >= exitDeadline) throw new Error("Original Host did not exit");
          await pause();
        }
        await waitForHostLease(binary, home, generation);
        deadline = Date.now() + 20000;
      }
    } catch (error) {
      client.close();
      if (started && !this.authenticated) await this.finish();
      throw error;
    }
  }
  async finish() {
    const { child, launch, generation, authenticated } = this;
    if (!child) return;
    child.stdio[3]?.destroy();
    const deadline = Date.now() + 35000;
    while (child.pid && child.exitCode === null && child.signalCode === null) {
      if (Date.now() >= deadline) {
        // 只清理本次启动且尚未退出的直接子进程，租约检查仍决定能否完成退出。
        const exited = once(child, "exit", { signal: AbortSignal.timeout(4000) });
        child.kill("SIGKILL");
        await exited;
        break;
      }
      await pause();
    }
    if (launch && generation && authenticated)
      await waitForHostLease(launch.binary, launch.home, generation);
    if (this.child !== child)
      throw Object.assign(new Error("Desktop Host changed"), { code: "HOST_IDENTITY_CHANGED" });
    this.child = undefined;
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
  options: { env: NodeJS.ProcessEnv; timeout?: number; maxBuffer?: number },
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
          "stage-runtime",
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
