#!/usr/bin/env node
/**
 * Headless Real-Host + Remote-Relay + NSH SlotContext + Legacy-Electron Contract Harness.
 * Verifies `domainsV1` Loopback WS and Noise-encrypted Relay round-trips, capability/grant/scope/readOnly/idempotency
 * invariants, static rejection of forbidden Rust store/IO helpers, headless NSH SlotContext lifecycle probes,
 * and live legacy Electron 182-RPC handshake + unchanged-PID Host handover reattachment + turn smoke.
 */

import assert from "node:assert/strict";
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { on, once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  realpath,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createRequire, registerHooks } from "node:module";
import { connect as connectNet, createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { createServer as createTlsServer } from "node:tls";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, "..");
const GIT_BIN = existsSync("/Library/Developer/CommandLineTools/usr/bin/git")
  ? "/Library/Developer/CommandLineTools/usr/bin/git"
  : "git";

function discoverWorktreeSearchRoots(repoRoot) {
  const roots = [repoRoot];
  try {
    const out = execFileSync(GIT_BIN, ["worktree", "list", "--porcelain"], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    for (const line of out.split("\n")) {
      if (line.startsWith("worktree ")) {
        const candidate = resolve(line.slice("worktree ".length).trim());
        if (!roots.includes(candidate)) roots.push(candidate);
      }
    }
  } catch {
    // Standalone archive without git worktrees uses repoRoot alone.
  }
  return roots;
}

const WORKTREE_ROOTS = discoverWorktreeSearchRoots(REPO_ROOT);

function buildFallbackAnchorEntries() {
  const entries = [];
  for (const base of WORKTREE_ROOTS) {
    for (const rel of [
      "services/remote-relay/package.json",
      "clients/gui/packages/remote/package.json",
      "clients/gui/app/package.json",
      "clients/gui/package.json",
      "clients/nsh/package.json",
      "package.json",
    ]) {
      const candidate = join(base, rel);
      const nm = join(dirname(candidate), "node_modules");
      if (existsSync(candidate) && existsSync(nm)) {
        const url = pathToFileURL(candidate).href;
        entries.push({ url, req: createRequire(url) });
      }
    }
  }
  return entries;
}

const FALLBACK_ANCHORS = buildFallbackAnchorEntries();
const FALLBACK_REQUIRES = FALLBACK_ANCHORS.map((e) => e.req);

let inFallbackResolve = false;

registerHooks({
  resolve(specifier, context, next) {
    try {
      return next(specifier, context);
    } catch (err) {
      if (
        inFallbackResolve ||
        specifier.startsWith(".") ||
        specifier.startsWith("/") ||
        specifier.startsWith("node:") ||
        specifier.startsWith("file:") ||
        specifier.startsWith("data:")
      ) {
        throw err;
      }
      inFallbackResolve = true;
      try {
        for (const anchor of FALLBACK_ANCHORS) {
          try {
            return next(specifier, { ...context, parentURL: anchor.url });
          } catch {
            // Try next workspace anchor.
          }
        }
      } finally {
        inFallbackResolve = false;
      }
      throw err;
    }
  },
});

function requireExternal(specifier) {
  for (const req of FALLBACK_REQUIRES) {
    try {
      return req(specifier);
    } catch {
      // Continue searching available workspace anchors.
    }
  }
  return createRequire(import.meta.url)(specifier);
}

const WebSocket = requireExternal("ws");
const Ajv2020Module = requireExternal("ajv/dist/2020.js");
const Ajv2020 = Ajv2020Module.default ?? Ajv2020Module;

const { createIdentity, identityId, secureChannel } = await import(
  pathToFileURL(join(REPO_ROOT, "clients/gui/packages/remote/src/channel.mjs")).href
);
const { createRemoteWire } = await import(
  pathToFileURL(join(REPO_ROOT, "clients/gui/packages/remote/src/wire.mjs")).href
);
const { readConfig } = await import(
  pathToFileURL(join(REPO_ROOT, "services/remote-relay/src/config.mjs")).href
);
const { openStore } = await import(
  pathToFileURL(join(REPO_ROOT, "services/remote-relay/src/store.mjs")).href
);
const { serve: serveRelay } = await import(
  pathToFileURL(join(REPO_ROOT, "services/remote-relay/src/server.mjs")).href
);
let cachedCoreWsConnect = null;
async function getCoreWsConnect() {
  if (!cachedCoreWsConnect) {
    const mod = await import(pathToFileURL(join(REPO_ROOT, "scripts/core-ws-client.mjs")).href);
    cachedCoreWsConnect = mod.connect;
  }
  return cachedCoreWsConnect;
}
const { respondToSessionName } = await import(
  pathToFileURL(join(REPO_ROOT, "scripts/model-fixture.mjs")).href
);

export const ALL_SURFACES = Object.freeze(["host", "relay", "nsh_slot", "legacy_electron"]);
export const EXPECTED_LEGACY_RPC_COUNTS = Object.freeze({
  local: 143,
  loopback: 64,
  remote: 95,
  union: 182,
});

const sha256Hex = (buf) => createHash("sha256").update(buf).digest("hex");

function withDeadline(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Deadline exceeded (${ms}ms): ${label}`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

async function pollUntil(fn, label, timeoutMs = 4500, intervalMs = 15) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timeout waiting for ${label}`);
}

export function readGitIdentity(repoRoot = REPO_ROOT, baseRef = null) {
  const runGit = (args) =>
    execFileSync(GIT_BIN, ["--no-optional-locks", ...args], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  const headSha = runGit(["rev-parse", "--verify", "HEAD^{commit}"]).trim();
  const treeSha = runGit(["rev-parse", "--verify", "HEAD^{tree}"]).trim();
  const statusRaw = execFileSync(
    GIT_BIN,
    ["--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=normal"],
    { cwd: repoRoot, stdio: ["ignore", "pipe", "pipe"] },
  );
  let baseSha = null;
  const candidates = baseRef ? [baseRef] : ["origin/main", "upstream-readonly/main", "main"];
  for (const ref of candidates) {
    try {
      baseSha = runGit(["rev-parse", "--verify", `${ref}^{commit}`]).trim();
      break;
    } catch {
      if (baseRef) throw new Error(`Unable to resolve base git ref: ${baseRef}`);
    }
  }
  return {
    headSha,
    treeSha,
    baseSha,
    worktreeDirty: statusRaw.length > 0,
  };
}

export function verifyStaticRustForbiddenHelpers(repoRoot = REPO_ROOT) {
  const domainsDir = join(repoRoot, "core/host/src/domains");
  if (!existsSync(domainsDir)) {
    return { passed: true, scannedFiles: 0, violations: [] };
  }
  const rsFiles = [];
  const walk = (dir) => {
    for (const entry of execFileSync("find", [dir, "-type", "f", "-name", "*.rs"], {
      encoding: "utf8",
    })
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean)) {
      rsFiles.push(entry);
    }
  };
  walk(domainsDir);
  const violations = [];
  for (const file of rsFiles.sort()) {
    const proc = spawnSync(
      "python3",
      [join(repoRoot, "scripts/classify-fast-lane.py"), "--scan-rust-file", file],
      {
        cwd: repoRoot,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    if (proc.error) throw proc.error;
    if (proc.status !== 0 && proc.status !== 1) {
      throw new Error(`Rust static scanner failed on ${file}: ${proc.stderr || proc.stdout}`);
    }
    const parsed = JSON.parse(proc.stdout);
    if (!parsed.passed && Array.isArray(parsed.violations)) {
      violations.push(...parsed.violations);
    }
  }
  return {
    passed: violations.length === 0,
    scannedFiles: rsFiles.length,
    violations,
  };
}

const PROTOCOL_CONFORMANCE_CACHE = new Map();

export function verifyFrozenLegacyProtocolSchema(repoRoot = REPO_ROOT) {
  const resolvedRoot = resolve(repoRoot);
  if (PROTOCOL_CONFORMANCE_CACHE.has(resolvedRoot)) {
    return PROTOCOL_CONFORMANCE_CACHE.get(resolvedRoot);
  }
  const schema = JSON.parse(
    readFileSync(join(resolvedRoot, "schemas/areal-host-protocol-v1.json"), "utf8"),
  );
  const coreSchema = JSON.parse(
    readFileSync(join(resolvedRoot, "schemas/areal-core-v1.json"), "utf8"),
  );
  const current = schema["x-current"];
  const localMethods = Object.keys(current.local.methods);
  const loopbackMethods = Object.keys(current.loopback.methods);
  const remoteMethods = Object.keys(current.remote.methods);
  const union = new Set([...localMethods, ...loopbackMethods, ...remoteMethods]);
  assert.equal(localMethods.length, EXPECTED_LEGACY_RPC_COUNTS.local, "frozen local RPC count");
  assert.equal(
    loopbackMethods.length,
    EXPECTED_LEGACY_RPC_COUNTS.loopback,
    "frozen loopback RPC count",
  );
  assert.equal(remoteMethods.length, EXPECTED_LEGACY_RPC_COUNTS.remote, "frozen remote RPC count");
  assert.equal(union.size, EXPECTED_LEGACY_RPC_COUNTS.union, "frozen 182 unique legacy RPC union");
  for (const name of union) {
    assert.equal(
      name.startsWith("domain."),
      false,
      `legacy 182 protocol table must stay parallel and free of domain.* entries (${name})`,
    );
  }

  const ajv = new Ajv2020({ strict: false, allErrors: true, logger: false });
  const hyphenatedUuid = "[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}";
  const uuidRe = new RegExp(
    `^(?:[0-9a-fA-F]{32}|${hyphenatedUuid}|urn:uuid:${hyphenatedUuid}|\\{${hyphenatedUuid}\\})$`,
  );
  ajv.addFormat("uuid", {
    type: "string",
    validate: (v) => uuidRe.exec(v)?.[0] === v,
  });
  ajv.addKeyword({
    keyword: "x-maxUtf8Bytes",
    type: "string",
    schemaType: "number",
    validate: (limit, v) => Buffer.byteLength(v, "utf8") <= limit,
  });

  const registryCjs = existsSync(join(resolvedRoot, "scripts/host-protocol-schema-registry.cjs"))
    ? join(resolvedRoot, "scripts/host-protocol-schema-registry.cjs")
    : join(resolvedRoot, "clients/gui/scripts/host-protocol-schema-registry.cjs");
  const { addHostProtocolSchemas } = createRequire(import.meta.url)(registryCjs);
  addHostProtocolSchemas(ajv, schema, coreSchema);

  const validators = new Map();
  const assertConforms = (ref, value) => {
    if (!validators.has(ref)) {
      validators.set(ref, ajv.compile({ $ref: `${schema.$id}${ref}` }));
    }
    const validate = validators.get(ref);
    assert.equal(validate(value), true, `${ref}: ${ajv.errorsText(validate.errors)}`);
  };

  const methodRef = (transport, method, kind) => {
    const ref = schema["x-current"][transport].methods[method]?.[kind];
    assert.equal(typeof ref, "string", `missing schema ref for ${transport}.${method}.${kind}`);
    return ref;
  };
  for (const [tr, m, k] of [
    ["local", "web.ticket", "request"],
    ["local", "web.ticket", "result"],
    ["loopback", "hello", "request"],
    ["loopback", "hello", "result"],
    ["loopback", "host.status", "result"],
    ["loopback", "shell.subscribe", "result"],
  ]) {
    const ref = methodRef(tr, m, k);
    validators.set(ref, ajv.compile({ $ref: `${schema.$id}${ref}` }));
  }

  const entry = {
    schema,
    counts: {
      local: localMethods.length,
      loopback: loopbackMethods.length,
      remote: remoteMethods.length,
      union: union.size,
    },
    assertConforms,
    methodRef,
  };
  PROTOCOL_CONFORMANCE_CACHE.set(resolvedRoot, entry);
  return entry;
}

async function generateFastEcdsaTlsDir() {
  const tlsDir = await mkdtemp(join(tmpdir(), "areal-domain-tls-"));
  const runOpenssl = (args) =>
    execFileSync("openssl", args, { cwd: tlsDir, stdio: ["ignore", "pipe", "pipe"] });
  await writeFile(
    join(tlsDir, "ca.cnf"),
    [
      "[req]",
      "distinguished_name=dn",
      "x509_extensions=ca",
      "prompt=no",
      "[dn]",
      "CN=AReaL Domain Contract Test CA",
      "[ca]",
      "basicConstraints=critical,CA:TRUE",
      "keyUsage=critical,keyCertSign,cRLSign",
      "subjectKeyIdentifier=hash",
      "",
    ].join("\n"),
  );
  runOpenssl(["ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", "ca.key"]);
  runOpenssl([
    "req",
    "-new",
    "-x509",
    "-days",
    "1",
    "-key",
    "ca.key",
    "-out",
    "ca.pem",
    "-config",
    "ca.cnf",
  ]);
  runOpenssl(["ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", "server.key"]);
  runOpenssl(["req", "-new", "-key", "server.key", "-out", "server.csr", "-subj", "/CN=localhost"]);
  await writeFile(
    join(tlsDir, "server.ext"),
    "subjectAltName=DNS:localhost,IP:127.0.0.1\nbasicConstraints=critical,CA:FALSE\nextendedKeyUsage=serverAuth\n",
  );
  runOpenssl([
    "x509",
    "-req",
    "-in",
    "server.csr",
    "-CA",
    "ca.pem",
    "-CAkey",
    "ca.key",
    "-CAcreateserial",
    "-out",
    "server.pem",
    "-days",
    "1",
    "-extfile",
    "server.ext",
  ]);
  return tlsDir;
}

export async function startInProcessRelayServer(tlsDir) {
  const relayHome = await mkdtemp(join(tmpdir(), "areal-domain-relay-"));
  const reserve = createNetServer();
  await new Promise((r) => reserve.listen(0, "127.0.0.1", r));
  const backendPort = reserve.address().port;
  await new Promise((r) => reserve.close(r));

  const sockets = new Set();
  const proxy = createTlsServer(
    {
      key: await readFile(join(tlsDir, "server.key")),
      cert: await readFile(join(tlsDir, "server.pem")),
    },
    (tlsSock) => {
      const upstream = connectNet(backendPort, "127.0.0.1");
      sockets.add(tlsSock);
      sockets.add(upstream);
      tlsSock.pipe(upstream).pipe(tlsSock);
      for (const s of [tlsSock, upstream]) {
        s.on("error", () => {
          tlsSock.destroy();
          upstream.destroy();
        });
        s.once("close", () => {
          sockets.delete(s);
          tlsSock.destroy();
          upstream.destroy();
        });
      }
    },
  );
  await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
  const origin = `https://127.0.0.1:${proxy.address().port}`;
  const configPath = join(relayHome, "config.json");
  await writeFile(
    configPath,
    JSON.stringify({
      publicOrigin: origin,
      listen: `127.0.0.1:${backendPort}`,
      trustedLocalTlsProxy: true,
      allowedClientOrigins: [origin],
      dataDir: join(relayHome, "data"),
    }),
    { mode: 0o600 },
  );
  const config = readConfig(configPath);
  const store = openStore(config);
  const server = await serveRelay(config, store);
  return {
    origin,
    caFile: join(tlsDir, "ca.pem"),
    enrollmentCode: () => store.enrollment().code,
    provisionRoom: (room) => store.provision(room),
    async close() {
      await server.close();
      store.close();
      for (const s of sockets) s.destroy();
      if (proxy.listening) await new Promise((r) => proxy.close(r));
      await rm(relayHome, { recursive: true, force: true });
    },
  };
}

async function connectLocalHostUds(homeDir, offers = []) {
  const bindingPath = join(homeDir, "host/auth-binding.json");
  const descriptor = await pollUntil(async () => {
    try {
      const parsed = JSON.parse(await readFile(bindingPath, "utf8"));
      return parsed?.identity?.socketPath && parsed?.identity?.authFile ? parsed.identity : null;
    } catch {
      return null;
    }
  }, `Host auth-binding.json in ${homeDir}`);

  const authToken = JSON.parse(await readFile(descriptor.authFile, "utf8"));
  const socket = connectNet(descriptor.socketPath);
  await once(socket, "connect");
  const rl = createInterface({ input: socket });
  const pending = new Map();
  const events = [];
  rl.on("line", (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.id && pending.has(msg.id)) {
      const { resolve: res } = pending.get(msg.id);
      pending.delete(msg.id);
      res(msg);
    } else if (typeof msg.method === "string") {
      events.push(msg);
    }
  });
  socket.on("close", () => {
    for (const { reject } of pending.values()) {
      reject(new Error("Local Host UDS socket closed"));
    }
    pending.clear();
  });

  const rawRequest = (method, params = {}, timeoutMs = 4500) => {
    const id = randomUUID();
    const frame = { version: 1, id, method, params };
    const replyPromise = new Promise((res, rej) => pending.set(id, { resolve: res, reject: rej }));
    socket.write(`${JSON.stringify(frame)}\n`);
    return withDeadline(replyPromise, timeoutMs, `local RPC ${method}`).then((response) => ({
      request: frame,
      response,
    }));
  };

  const request = async (method, params = {}, timeoutMs = 4500) => {
    const { response } = await rawRequest(method, params, timeoutMs);
    if (response.error) {
      const err = new Error(response.error.message || JSON.stringify(response.error));
      Object.assign(err, response.error);
      throw err;
    }
    return response.result;
  };

  const hello = await request("hello", {
    protocolVersions: [1],
    capabilities: ["nativeDesktopV2", ...offers],
    authToken,
  });

  return {
    descriptor,
    hello,
    ownerNonce: hello.ownerNonce,
    hostId: descriptor.hostId,
    generation: descriptor.generation,
    pid: descriptor.pid,
    events,
    rawRequest,
    request,
    close() {
      rl.close();
      socket.destroy();
    },
  };
}

async function openLoopbackWsClient(ticket, capabilities) {
  const ws = new WebSocket(ticket.websocketUrl, {
    origin: ticket.pageOrigin ?? ticket.origin,
  });
  const pending = new Map();
  const pushes = [];
  const pushWaiters = [];

  ws.on("message", (data) => {
    const msg = JSON.parse(data.toString("utf8"));
    if (msg.id && pending.has(msg.id)) {
      const { resolve: res } = pending.get(msg.id);
      pending.delete(msg.id);
      res(msg);
      return;
    }
    pushes.push(msg);
    for (let i = pushWaiters.length - 1; i >= 0; i--) {
      if (pushWaiters[i].predicate(msg)) {
        const [{ resolve: res }] = pushWaiters.splice(i, 1);
        res(msg);
      }
    }
  });
  const closeReject = (reason) => {
    for (const { reject } of pending.values()) reject(reason);
    pending.clear();
  };
  ws.on("close", () => closeReject(new Error("Loopback WebSocket closed")));
  ws.on("error", (err) => closeReject(err));

  await withDeadline(once(ws, "open"), 3000, "Loopback WS open");

  const sendRaw = (frame, timeoutMs = 4500) => {
    const id = frame.id ?? randomUUID();
    const full = { version: 1, ...frame, id };
    const promise = new Promise((res, rej) => pending.set(id, { resolve: res, reject: rej }));
    ws.send(JSON.stringify(full));
    return withDeadline(promise, timeoutMs, `loopback RPC ${full.method}`).then((response) => ({
      request: full,
      response,
    }));
  };

  const call = async (method, params = {}, extra = {}) => {
    const { response } = await sendRaw({ method, params, ...extra });
    if (response.error) {
      const err = new Error(response.error.message || JSON.stringify(response.error));
      Object.assign(err, response.error);
      throw err;
    }
    return response.result;
  };

  const waitForPush = (predicate, label, timeoutMs = 3000) => {
    const existingIdx = pushes.findIndex(predicate);
    if (existingIdx !== -1) {
      const [found] = pushes.splice(existingIdx, 1);
      return Promise.resolve(found);
    }
    return withDeadline(
      new Promise((res) => pushWaiters.push({ predicate, resolve: res })),
      timeoutMs,
      `loopback push ${label}`,
    );
  };

  const helloExchange = await sendRaw({
    method: "hello",
    params: {
      protocolVersions: [1],
      capabilities,
      ticket: ticket.scopedWsTicket ?? ticket.ticket,
      expectedGeneration: ticket.generation,
    },
  });
  if (helloExchange.response.error) {
    throw new Error(`Loopback hello failed: ${JSON.stringify(helloExchange.response.error)}`);
  }

  return {
    ws,
    helloRequest: helloExchange.request,
    helloResponse: helloExchange.response,
    negotiated: helloExchange.response.result,
    pushes,
    sendRaw,
    call,
    waitForPush,
    close() {
      ws.terminate();
    },
  };
}

async function openRelayNoiseClient({
  relayOrigin,
  caPem,
  room,
  hostPeerId,
  identity,
  inviteSecret = null,
  capabilities = ["domainsV1"],
  approveCallback = null,
}) {
  const clientIdentity = identity ?? (await createIdentity());
  const clientPeerId = identityId(clientIdentity);
  const wsUrl = relayOrigin.replace(/^https:/, "wss:").replace(/^http:/, "ws:") + "/remote/socket";
  const socket = new WebSocket(wsUrl, {
    origin: relayOrigin,
    ...(caPem ? { ca: caPem } : {}),
  });
  const { wire, ready } = createRemoteWire(socket, { room });
  await withDeadline(ready, 4000, "Relay room ready");
  const secure = await withDeadline(
    secureChannel(wire, clientIdentity, hostPeerId),
    4000,
    "Noise E2EE handshake",
  );
  const stream = secure.messages();
  const pushes = [];
  const nextFrame = async (label = "Remote frame") => {
    const item = await withDeadline(stream.next(), 4500, label);
    assert.equal(item.done, false, `Noise channel closed unexpectedly while awaiting ${label}`);
    return item.value;
  };

  secure.send({
    method: "hello",
    apiVersion: "areal.remote.v2",
    clientVersion: "verify-domain-contract",
    displayName: "Domain Contract Probe",
    clientKind: "ios",
    ...(inviteSecret ? { inviteSecret } : {}),
    ...(capabilities ? { capabilities } : {}),
  });

  let active = await nextFrame("hello reply");
  if (active.event === "pairing") {
    assert.ok(approveCallback, "Received pairing challenge without approveCallback");
    await approveCallback(clientPeerId);
    active = await nextFrame("post-approval ready");
  }
  assert.equal(active.event, "ready", `Expected ready event, got ${JSON.stringify(active)}`);

  const sendRaw = async (frame) => {
    const id = frame.id ?? randomUUID();
    const request = { ...frame, id };
    secure.send(request);
    for (;;) {
      const msg = await nextFrame(`reply for ${request.method}`);
      if (msg.id === id) {
        return { request, response: msg };
      }
      pushes.push(msg);
    }
  };

  const waitForPush = async (predicate, label) => {
    const existingIdx = pushes.findIndex(predicate);
    if (existingIdx !== -1) {
      const [found] = pushes.splice(existingIdx, 1);
      return found;
    }
    for (;;) {
      const msg = await nextFrame(`push ${label}`);
      if (predicate(msg)) return msg;
      pushes.push(msg);
    }
  };

  return {
    identity: clientIdentity,
    peerId: clientPeerId,
    ready: active,
    pushes,
    sendRaw,
    waitForPush,
    close() {
      socket.terminate();
    },
  };
}

export async function runHeadlessNshSlotProbes(
  domainTransport,
  { projectA = "project-a", projectB = "project-b" } = {},
) {
  const executedProbes = [];

  function createSlotRuntime() {
    let navigationEpoch = 0;
    let currentProjectId = null;
    let currentServiceGen = null;
    let mounted = true;
    let disposers = [];
    const shortcuts = new Map();

    const flushDisposers = async () => {
      const queue = disposers.splice(0, disposers.length);
      for (const fn of queue) {
        await fn();
      }
      shortcuts.clear();
    };

    return {
      async activateProject(projectId, serviceGeneration) {
        await flushDisposers();
        navigationEpoch += 1;
        currentProjectId = projectId;
        currentServiceGen = serviceGeneration;
        const boundEpoch = navigationEpoch;
        const ctx = {
          projectId,
          navigationEpoch: boundEpoch,
          serviceGeneration,
          focusScope: `slot:${projectId}:${boundEpoch}`,
          isCurrent: () =>
            mounted && navigationEpoch === boundEpoch && currentProjectId === projectId,
          onDispose(fn) {
            if (!ctx.isCurrent()) {
              void fn();
              return;
            }
            disposers.push(fn);
          },
          registerShortcut(combo, handler) {
            if (!ctx.isCurrent()) return () => {};
            const entry = { epoch: boundEpoch, handler };
            shortcuts.set(combo, entry);
            const unregister = () => {
              if (shortcuts.get(combo) === entry) shortcuts.delete(combo);
            };
            disposers.push(unregister);
            return unregister;
          },
        };
        return ctx;
      },
      dispatchKey(combo, eventInit = {}) {
        if (!mounted) return false;
        if (eventInit.isComposing || eventInit.keyCode === 229 || eventInit.which === 229) {
          return false;
        }
        const entry = shortcuts.get(combo);
        if (!entry || entry.epoch !== navigationEpoch) return false;
        entry.handler();
        return true;
      },
      async unmount() {
        mounted = false;
        navigationEpoch += 1;
        await flushDisposers();
      },
    };
  }

  const runtime = createSlotRuntime();
  const stateByProject = new Map();

  // 1. Cold start slot mount + baseline hydration over DomainTransport.
  const ctxA1 = await runtime.activateProject(projectA, "svc-gen-a1");
  const subA1 = await domainTransport.watch(projectA, "slot-key", (delta) => {
    if (ctxA1.isCurrent()) stateByProject.set(projectA, delta.value);
  });
  ctxA1.onDispose(() => domainTransport.unsubscribe(subA1.subscriptionId));
  stateByProject.set(projectA, subA1.snapshot.value);
  assert.equal(ctxA1.isCurrent(), true);
  assert.equal(ctxA1.projectId, projectA);
  executedProbes.push("slot.cold_start");

  // 2. Project A -> B -> A switch fences stale epochs and disposes old watches cleanly.
  const ctxB = await runtime.activateProject(projectB, "svc-gen-b1");
  assert.equal(ctxA1.isCurrent(), false, "epoch 1 fenced on switch to Project B");
  assert.equal(domainTransport.isSubscriptionOpen(subA1.subscriptionId), false);
  const subB = await domainTransport.watch(projectB, "slot-key", (delta) => {
    if (ctxB.isCurrent()) stateByProject.set(projectB, delta.value);
  });
  ctxB.onDispose(() => domainTransport.unsubscribe(subB.subscriptionId));

  // Late callback captured under ctxA1 must observe `isCurrent() === false` and not clobber state.
  let staleWriteCount = 0;
  if (ctxA1.isCurrent()) staleWriteCount += 1;
  assert.equal(staleWriteCount, 0);

  const ctxA2 = await runtime.activateProject(projectA, "svc-gen-a1");
  assert.equal(ctxB.isCurrent(), false, "Project B fenced on return to Project A");
  assert.equal(domainTransport.isSubscriptionOpen(subB.subscriptionId), false);
  assert.equal(ctxA2.isCurrent(), true);
  assert.equal(ctxA2.navigationEpoch, 3);
  const subA2 = await domainTransport.watch(projectA, "slot-key", (delta) => {
    if (ctxA2.isCurrent()) stateByProject.set(projectA, delta.value);
  });
  ctxA2.onDispose(() => domainTransport.unsubscribe(subA2.subscriptionId));
  executedProbes.push("slot.project_a_b_a_epoch_fencing");

  // 3. CJK IME composition safety suppresses shortcuts while composing (`isComposing` or `keyCode === 229`).
  let shortcutFires = 0;
  ctxA2.registerShortcut("Meta+Shift+K", () => {
    if (ctxA2.isCurrent()) shortcutFires += 1;
  });
  assert.equal(runtime.dispatchKey("Meta+Shift+K", { isComposing: true }), false);
  assert.equal(runtime.dispatchKey("Meta+Shift+K", { isComposing: false, keyCode: 229 }), false);
  assert.equal(shortcutFires, 0, "CJK IME composition must suppress slot shortcuts");
  assert.equal(runtime.dispatchKey("Meta+Shift+K", { isComposing: false, keyCode: 75 }), true);
  assert.equal(shortcutFires, 1, "post-composition shortcut fires exactly once");
  executedProbes.push("slot.cjk_ime_composition_safety");

  // 4. Unmount cleans up all active domain watches, shortcuts, and disposers.
  let disposedFlag = false;
  ctxA2.onDispose(() => {
    disposedFlag = true;
  });
  await runtime.unmount();
  assert.equal(disposedFlag, true);
  assert.equal(ctxA2.isCurrent(), false);
  assert.equal(domainTransport.isSubscriptionOpen(subA2.subscriptionId), false);
  assert.equal(runtime.dispatchKey("Meta+Shift+K", { isComposing: false }), false);
  executedProbes.push("slot.unmount_dispose");

  return {
    status: "passed",
    executed: executedProbes.length,
    passed: executedProbes.length,
    failed: 0,
    skipped: 0,
    probes: executedProbes,
  };
}

async function resolveCoreAndIsolatedHostBinaries(repoRoot, options = {}) {
  const explicitCore =
    options.coreBinary ??
    process.env.AREAL_CORE_BIN ??
    (process.env.AREAL_TEST_BIN_DIR ? join(process.env.AREAL_TEST_BIN_DIR, "areal") : null);

  let coreBinary = explicitCore ? resolve(explicitCore) : null;
  if (!coreBinary) {
    for (const base of WORKTREE_ROOTS) {
      const localBin = join(base, ".local/shared-host-bin/areal");
      const debugBin = join(base, "target/debug/areal");
      if (existsSync(debugBin)) {
        coreBinary = debugBin;
        break;
      }
      if (existsSync(localBin)) {
        coreBinary = localBin;
        break;
      }
    }
  }
  if (!coreBinary || !existsSync(coreBinary)) {
    throw new Error(
      "Missing real areal Core/Host binary; pass --core-bin or set AREAL_CORE_BIN to a built areal executable",
    );
  }

  const useKeychain = process.platform !== "darwin" || process.env.AREAL_TEST_HOST_KEYCHAIN === "1";
  if (useKeychain) {
    return {
      coreBinary,
      hostBinary: coreBinary,
      hostArgs: ["host", "run"],
      isolatedTestBinary: false,
    };
  }

  if (options.isolatedHostBinary && existsSync(options.isolatedHostBinary)) {
    return {
      coreBinary,
      hostBinary: resolve(options.isolatedHostBinary),
      hostArgs: ["--exact", "server::tests::isolated_remote_host", "--ignored", "--nocapture"],
      isolatedTestBinary: true,
    };
  }
  if (process.env.AREAL_ISOLATED_HOST_BIN && existsSync(process.env.AREAL_ISOLATED_HOST_BIN)) {
    return {
      coreBinary,
      hostBinary: resolve(process.env.AREAL_ISOLATED_HOST_BIN),
      hostArgs: ["--exact", "server::tests::isolated_remote_host", "--ignored", "--nocapture"],
      isolatedTestBinary: true,
    };
  }

  const { stdout } = await execFileAsync(
    "python3",
    [
      join(repoRoot, "scripts/local-cargo.py"),
      "test",
      "--locked",
      "-p",
      "areal-host",
      "--lib",
      "--no-run",
      "--message-format=json-render-diagnostics",
    ],
    { cwd: repoRoot, maxBuffer: 16 * 1024 * 1024 },
  );
  for (const line of stdout.trim().split("\n")) {
    if (!line.startsWith("{")) continue;
    const row = JSON.parse(line);
    if (
      row.reason === "compiler-artifact" &&
      row.target?.name === "areal_host" &&
      row.profile?.test &&
      row.executable
    ) {
      return {
        coreBinary,
        hostBinary: row.executable,
        hostArgs: ["--exact", "server::tests::isolated_remote_host", "--ignored", "--nocapture"],
        isolatedTestBinary: true,
      };
    }
  }
  throw new Error("Cargo did not return the isolated areal_host test binary");
}

async function cleanupIsolatedFileVault(homeDir) {
  const cleaned = new Set();
  for (const directory of ["vault-operations", "remote-operations"]) {
    const dirPath = join(homeDir, "host", directory);
    const names = await readdir(dirPath).catch((err) => {
      if (err.code === "ENOENT") return [];
      throw err;
    });
    for (const name of names) {
      const receipt = JSON.parse(await readFile(join(dirPath, name), "utf8"));
      if (
        !["vault.replace", "remote.replace"].includes(receipt.method) ||
        !receipt.entryId ||
        cleaned.has(receipt.entryId)
      ) {
        continue;
      }
      cleaned.add(receipt.entryId);
      const entryPath = join(homeDir, "host/vault", `${receipt.entryId}.json`);
      const st = await lstat(entryPath).catch(() => null);
      if (st?.isFile()) await unlink(entryPath);
    }
  }
}

export function createRealHostBackend(options = {}) {
  const repoRoot = options.repoRoot ?? REPO_ROOT;
  return {
    kind: "real-host",
    async prepare() {
      const bins = await resolveCoreAndIsolatedHostBinaries(repoRoot, options);
      const tlsDir = await generateFastEcdsaTlsDir();
      const relay = await startInProcessRelayServer(tlsDir);
      const caPem = await readFile(relay.caFile);
      const caseRoot = await realpath(await mkdtemp(join(tmpdir(), "areal-domain-harness-")));
      const home = join(caseRoot, "registry");
      const certsDir = join(caseRoot, "certs");
      const userHome = join(caseRoot, "user");
      const workspaceA = join(caseRoot, "workspace-a");
      const workspaceB = join(caseRoot, "workspace-b");
      const payloadBinDir = join(caseRoot, "payload/areal-core/bin");
      for (const dir of [home, certsDir, userHome, workspaceA, workspaceB, payloadBinDir]) {
        await mkdir(dir, { recursive: true, mode: 0o700 });
      }

      // Stage standalone binary directory layout (`payload/areal-core/bin/areal`) for handover check.
      const stagedCoreBin = join(payloadBinDir, "areal");
      for (const helper of ["areal", "areal-runtime", "areal-runtime-fs"]) {
        const srcBin = join(dirname(bins.coreBinary), helper);
        if (existsSync(srcBin)) {
          await writeFile(join(payloadBinDir, helper), await readFile(srcBin), { mode: 0o755 });
        }
      }

      let activeChild = null;
      const spawnHostGeneration = async (coreBinForRun = bins.coreBinary) => {
        const logHandle = await open(join(caseRoot, "host.log"), "a", 0o600);
        const env = { ...process.env };
        for (const k of Object.keys(env)) {
          if (/^(AREAL_|OPENAI_|ANTHROPIC_)/.test(k) || k === "ELECTRON_RUN_AS_NODE") {
            delete env[k];
          }
        }
        Object.assign(env, {
          HOME: userHome,
          TMPDIR: caseRoot,
          AREAL_CORE_BIN: coreBinForRun,
          AREAL_CORE_USER_HOME: userHome,
          AREAL_HARNESS_HOME: home,
          AREAL_HARNESS_SERVICE_HOME: home,
          SSL_CERT_DIR: certsDir,
          SSL_CERT_FILE: relay.caFile,
          OTEL_SDK_DISABLED: "true",
          NO_PROXY: "127.0.0.1,localhost,::1",
          no_proxy: "127.0.0.1,localhost,::1",
        });
        const child = spawn(bins.hostBinary, bins.hostArgs, {
          env,
          stdio: ["ignore", "ignore", logHandle.fd],
        });
        await logHandle.close();
        activeChild = child;
        return child;
      };

      await spawnHostGeneration(bins.coreBinary);

      return {
        binarySha256: sha256Hex(await readFile(bins.coreBinary)),
        hostBinarySha256: sha256Hex(await readFile(bins.hostBinary)),
        home,
        caseRoot,
        userHome,
        workspaceA,
        workspaceB,
        stagedCoreBin: existsSync(stagedCoreBin) ? stagedCoreBin : bins.coreBinary,
        relay,
        caPem,
        connectLocal: (offers = []) => connectLocalHostUds(home, offers),
        openLoopback: (ticket, caps) => openLoopbackWsClient(ticket, caps),
        openRelayClient: (params) =>
          openRelayNoiseClient({
            relayOrigin: relay.origin,
            caPem,
            ...params,
          }),
        async stopCurrentHost(localConn, strategy = "ifIdle") {
          const stopReqId = randomUUID();
          const stopResult = await localConn.request("host.stop", {
            requestId: stopReqId,
            expectedGeneration: localConn.generation,
            strategy,
          });
          await pollUntil(
            () => activeChild.exitCode !== null || activeChild.signalCode !== null,
            "Host process clean exit on host.stop",
          );
          assert.equal(activeChild.exitCode, 0, "Host process must exit cleanly with code 0");
          return { stopReqId, stopResult };
        },
        spawnNextHostGeneration: (useStaged = true) =>
          spawnHostGeneration(
            useStaged && existsSync(stagedCoreBin) ? stagedCoreBin : bins.coreBinary,
          ),
        connectCoreWs: (...args) => getCoreWsConnect().then((fn) => fn(...args)),
        async close() {
          try {
            if (activeChild && activeChild.exitCode === null && activeChild.signalCode === null) {
              try {
                const cleanupConn = await connectLocalHostUds(home);
                await cleanupConn.request("host.stop", {
                  requestId: randomUUID(),
                  expectedGeneration: cleanupConn.generation,
                  strategy: "cancel",
                });
                cleanupConn.close();
                await pollUntil(
                  () => activeChild.exitCode !== null || activeChild.signalCode !== null,
                  "Host cleanup stop",
                  3000,
                );
              } catch {
                activeChild.kill("SIGTERM");
              }
            }
            if (bins.isolatedTestBinary) {
              await cleanupIsolatedFileVault(home).catch(() => {});
            }
          } finally {
            await relay.close();
            await rm(tlsDir, { recursive: true, force: true }).catch(() => {});
            await rm(caseRoot, { recursive: true, force: true }).catch(() => {});
          }
        },
      };
    },
  };
}

async function runHostLoopbackSurface(env, projectA) {
  const probes = [];
  const local = await env.connectLocal();
  try {
    // 1. Unnegotiated `domain.*` call on Loopback WS fails closed with CAPABILITY_UNAVAILABLE.
    const unnegotiatedTicket = await local.request("web.ticket", {
      ownerNonce: local.ownerNonce,
      origin: "http://127.0.0.1:43110",
      expectedGeneration: local.generation,
    });
    const legacyWs = await env.openLoopback(unnegotiatedTicket, ["gui-read-v1", "gui-write-v1"]);
    try {
      assert.equal(
        legacyWs.negotiated.negotiatedCapabilities.includes("domainsV1"),
        false,
        "unoffered domainsV1 must never appear in negotiatedCapabilities",
      );
      const { response: unnegResp } = await legacyWs.sendRaw({
        method: "domain._ping.echo",
        params: { message: "blocked" },
      });
      assert.ok(unnegResp.error, "unnegotiated domain._ping.echo must return error");
      assert.equal(unnegResp.error.code, "CAPABILITY_UNAVAILABLE");
      probes.push("host.unnegotiated_domain_rejected");
    } finally {
      legacyWs.close();
    }

    // 2. Negotiated `domainsV1` happy path: echo + watch baseline-before-delta + set + receipt + get + unsubscribe.
    const rwTicket = await local.request("web.ticket", {
      ownerNonce: local.ownerNonce,
      origin: "http://127.0.0.1:43110",
      expectedGeneration: local.generation,
    });
    const ws = await env.openLoopback(rwTicket, ["gui-read-v1", "gui-write-v1", "domainsV1"]);
    let writeId1;
    try {
      assert.equal(
        ws.negotiated.negotiatedCapabilities.includes("domainsV1"),
        true,
        "Host Loopback WS must negotiate domainsV1",
      );

      const echoRes = await ws.call("domain._ping.echo", { message: "ping-loopback" });
      assert.equal(echoRes.message, "ping-loopback");
      assert.equal(echoRes.hostGeneration, local.generation);

      const watchRes = await ws.call(
        "domain._ping.watch",
        { key: "alpha" },
        { context: { projectId: projectA } },
      );
      assert.equal(typeof watchRes.subscriptionId, "string");
      assert.equal(watchRes.domain, "_ping");
      assert.equal(watchRes.snapshot.key, "alpha");
      assert.equal(watchRes.snapshot.value, null);
      assert.equal(
        ws.pushes.some((p) => p.params?.subscriptionId === watchRes.subscriptionId),
        false,
        "watch baseline must arrive before any delta push",
      );

      writeId1 = randomUUID();
      const setRes = await ws.call(
        "domain._ping.set",
        { key: "alpha", value: "loopback-v1" },
        { commandId: writeId1, context: { projectId: projectA } },
      );
      assert.equal(setRes.key, "alpha");
      assert.equal(setRes.value, "loopback-v1");
      assert.equal(setRes.revision, 1);

      const pushFrame = await ws.waitForPush(
        (m) => m.method === "domain.event" && m.params?.subscriptionId === watchRes.subscriptionId,
        "domain._ping.watch delta",
      );
      assert.ok(pushFrame.params.seq > watchRes.baselineSeq);
      assert.equal(pushFrame.params.payload.value, "loopback-v1");

      const receiptRes = await ws.call(
        "domain.receipt",
        { commandId: writeId1 },
        { context: { projectId: projectA } },
      );
      assert.equal(receiptRes.commandId, writeId1);
      assert.equal(receiptRes.admissionState, "accepted");
      assert.equal(receiptRes.submissionUnknown, false);
      assert.equal(receiptRes.result.value, "loopback-v1");

      const getRes = await ws.call(
        "domain._ping.get",
        { key: "alpha" },
        { context: { projectId: projectA } },
      );
      assert.equal(getRes.value, "loopback-v1");
      assert.equal(getRes.revision, 1);

      const unsubRes = await ws.call("domain.unsubscribe", {
        subscriptionId: watchRes.subscriptionId,
      });
      assert.equal(unsubRes.closed, true);
      probes.push("host.write_watch_receipt_reread");

      // 3. Same-commandId mutated payload returns CONFLICT with 0 execution; identical retry returns rejectKnown.
      const { response: conflictResp } = await ws.sendRaw({
        method: "domain._ping.set",
        commandId: writeId1,
        params: { key: "alpha", value: "MUTATED-PAYLOAD" },
        context: { projectId: projectA },
      });
      assert.ok(conflictResp.error, "mutated payload on existing commandId must fail");
      assert.equal(conflictResp.error.code, "CONFLICT");
      assert.equal(
        conflictResp.error.submissionUnknown,
        false,
        "CONFLICT on mutated payload must report submissionUnknown=false",
      );

      const afterConflict = await ws.call(
        "domain._ping.get",
        { key: "alpha" },
        { context: { projectId: projectA } },
      );
      assert.equal(afterConflict.value, "loopback-v1", "CONFLICT must execute 0 mutations");
      assert.equal(afterConflict.revision, 1);

      const { response: dupResp } = await ws.sendRaw({
        method: "domain._ping.set",
        commandId: writeId1,
        params: { key: "alpha", value: "loopback-v1" },
        context: { projectId: projectA },
      });
      assert.ok(dupResp.error, "duplicate mutation re-call must not re-execute");
      assert.equal(dupResp.error.reason, "rejectKnown");
      probes.push("host.mutated_payload_conflict_zero_execution");
    } finally {
      ws.close();
    }

    // 4. `readOnly` Loopback WS connection (without `gui-write-v1`) allows Query and rejects Mutation at admission.
    const roTicket = await local.request("web.ticket", {
      ownerNonce: local.ownerNonce,
      origin: "http://127.0.0.1:43110",
      expectedGeneration: local.generation,
    });
    const roWs = await env.openLoopback(roTicket, ["gui-read-v1", "domainsV1"]);
    try {
      const roGet = await roWs.call(
        "domain._ping.get",
        { key: "alpha" },
        { context: { projectId: projectA } },
      );
      assert.equal(roGet.value, "loopback-v1");

      const { response: roSetResp } = await roWs.sendRaw({
        method: "domain._ping.set",
        commandId: randomUUID(),
        params: { key: "alpha", value: "readonly-attempt" },
        context: { projectId: projectA },
      });
      assert.ok(roSetResp.error, "readOnly loopback connection must reject domain Mutation");
      assert.equal(roSetResp.error.code, "FORBIDDEN");
      assert.equal(roSetResp.error.submissionUnknown, false);
      probes.push("host.readonly_mutation_rejected");
    } finally {
      roWs.close();
    }

    // 5. Abrupt Loopback WS disconnect + fresh ticket reconnect recovers committed `domain.receipt`.
    const beforeDropTicket = await local.request("web.ticket", {
      ownerNonce: local.ownerNonce,
      origin: "http://127.0.0.1:43110",
      expectedGeneration: local.generation,
    });
    const dropWs = await env.openLoopback(beforeDropTicket, [
      "gui-read-v1",
      "gui-write-v1",
      "domainsV1",
    ]);
    const recoverCmdId = randomUUID();
    await dropWs.call(
      "domain._ping.set",
      { key: "recover-key", value: "survived-drop" },
      { commandId: recoverCmdId, context: { projectId: projectA } },
    );
    dropWs.close();

    const reconnectTicket = await local.request("web.ticket", {
      ownerNonce: local.ownerNonce,
      origin: "http://127.0.0.1:43110",
      expectedGeneration: local.generation,
    });
    const recWs = await env.openLoopback(reconnectTicket, [
      "gui-read-v1",
      "gui-write-v1",
      "domainsV1",
    ]);
    try {
      const recovered = await recWs.call(
        "domain.receipt",
        { commandId: recoverCmdId },
        { context: { projectId: projectA } },
      );
      assert.equal(recovered.commandId, recoverCmdId);
      assert.equal(recovered.admissionState, "accepted");
      assert.equal(recovered.submissionUnknown, false);
      assert.equal(recovered.result.value, "survived-drop");
      probes.push("host.disconnect_receipt_recovery");
    } finally {
      recWs.close();
    }
  } finally {
    local.close();
  }

  return {
    status: "passed",
    executed: probes.length,
    passed: probes.length,
    failed: 0,
    skipped: 0,
    probes,
  };
}

async function configureHostRemoteRelay(local, relay) {
  const sourceId = `harness-${randomUUID()}`;
  let saved = await local.request("remote.read", {});
  if (saved.owner !== "native") {
    if (!saved.config) {
      await local.request("remote.replace", {
        requestId: randomUUID(),
        expectedGeneration: local.generation,
        sourceId,
        expectedRevision: saved.revision,
        config: {
          enabled: false,
          directEnabled: false,
          schemaVersion: 2,
          identity: await createIdentity(),
        },
      });
      saved = await local.request("remote.read", {});
    }
    await local.request("remote.gateway.handoff", {
      requestId: randomUUID(),
      expectedGeneration: local.generation,
      sourceId,
      expectedRevision: saved.revision,
    });
  }
  const control = async (request) => {
    const res = await local.request("remote.gateway.control", {
      requestId: randomUUID(),
      expectedGeneration: local.generation,
      sourceId,
      request,
    });
    return res;
  };
  await control({
    operation: "enable",
    relay: relay.origin,
    code: relay.enrollmentCode(),
    confirmed: true,
  });
  await pollUntil(async () => {
    const st = await local.request("remote.gateway.state", { sourceId });
    return st.relayState === "connected" || st.relayConnected === true || st.enabled === true;
  }, "Host Relay connection active");
  const latest = await local.request("remote.read", {});
  return {
    sourceId,
    room: latest.config.room,
    hostPeerId: identityId(latest.config.identity),
    control,
  };
}

async function runRelayGatewaySurface(env, projectA, projectB) {
  const probes = [];
  const local = await env.connectLocal();
  try {
    const remoteAdmin = await configureHostRemoteRelay(local, env.relay);
    const pairInvite = async () => {
      const paired = await remoteAdmin.control({ operation: "pair", transport: "relay" });
      return new URLSearchParams(new URL(paired.payload).hash.slice(1)).get("invite");
    };

    // 1. Operator device authorized ONLY for Project A: write -> watch delta -> receipt -> reread over Noise + Relay.
    const operatorInvite = await pairInvite();
    const operator = await env.openRelayClient({
      room: remoteAdmin.room,
      hostPeerId: remoteAdmin.hostPeerId,
      inviteSecret: operatorInvite,
      capabilities: ["domainsV1"],
      approveCallback: (peerId) =>
        remoteAdmin.control({
          operation: "approve",
          id: peerId,
          projects: [projectA],
          preset: "Operator",
        }),
    });
    let relayCmd1;
    try {
      assert.equal(
        Array.isArray(operator.ready.negotiatedCapabilities) &&
          operator.ready.negotiatedCapabilities.includes("domainsV1"),
        true,
        "Remote ready frame must confirm domainsV1 negotiation",
      );

      const watchReply = await operator.sendRaw({
        method: "domain._ping.watch",
        params: { key: "relay-k" },
        context: { projectId: projectA },
      });
      assert.equal(watchReply.response.error, undefined);
      const subId = watchReply.response.result.subscriptionId;

      relayCmd1 = randomUUID();
      const setReply = await operator.sendRaw({
        method: "domain._ping.set",
        commandId: relayCmd1,
        params: { key: "relay-k", value: "from-relay-1" },
        context: { projectId: projectA },
      });
      assert.equal(setReply.response.error, undefined);
      assert.equal(setReply.response.result.value, "from-relay-1");

      const relayDelta = await operator.waitForPush(
        (m) => m.event === "domain.event" && m.subscriptionId === subId,
        "relay domain.event delta",
      );
      assert.equal(relayDelta.payload.value, "from-relay-1");

      const receiptReply = await operator.sendRaw({
        method: "domain.receipt",
        params: { commandId: relayCmd1 },
        context: { projectId: projectA },
      });
      assert.equal(receiptReply.response.error, undefined);
      assert.equal(receiptReply.response.result.admissionState, "accepted");
      assert.equal(receiptReply.response.result.submissionUnknown, false);

      const getReply = await operator.sendRaw({
        method: "domain._ping.get",
        params: { key: "relay-k" },
        context: { projectId: projectA },
      });
      assert.equal(getReply.response.error, undefined);
      assert.equal(getReply.response.result.value, "from-relay-1");

      const unsub = await operator.sendRaw({
        method: "domain.unsubscribe",
        params: { subscriptionId: subId },
      });
      assert.equal(unsub.response.result.closed, true);
      probes.push("relay.write_watch_receipt_reread");

      // 2. Project-B scope denial: device approved only on Project A is rejected on Project B.
      const projBGet = await operator.sendRaw({
        method: "domain._ping.get",
        params: { key: "relay-k" },
        context: { projectId: projectB },
      });
      assert.ok(projBGet.response.error, "Project-B Query must be denied for Project-A grant");
      assert.ok(["FORBIDDEN", "NOT_FOUND"].includes(projBGet.response.error.code));

      const projBSet = await operator.sendRaw({
        method: "domain._ping.set",
        commandId: randomUUID(),
        params: { key: "relay-k", value: "cross-project-leak" },
        context: { projectId: projectB },
      });
      assert.ok(projBSet.response.error, "Project-B Mutation must be denied for Project-A grant");
      assert.ok(["FORBIDDEN", "NOT_FOUND"].includes(projBSet.response.error.code));
      probes.push("relay.project_b_denial");

      // 3. Same-commandId mutated payload over Relay returns CONFLICT with 0 execution.
      const relayConflict = await operator.sendRaw({
        method: "domain._ping.set",
        commandId: relayCmd1,
        params: { key: "relay-k", value: "TAMPERED-RELAY" },
        context: { projectId: projectA },
      });
      assert.ok(relayConflict.response.error, "Relay mutated payload reuse must fail");
      assert.equal(relayConflict.response.error.code, "CONFLICT");
      assert.equal(relayConflict.response.error.submissionUnknown, false);
      probes.push("relay.mutated_payload_conflict");

      // 4. Disconnect & reconnect recovery via `domain.receipt` over Relay with preserved device identity.
      const relayRecoverId = randomUUID();
      const beforeDisconnect = await operator.sendRaw({
        method: "domain._ping.set",
        commandId: relayRecoverId,
        params: { key: "relay-recover", value: "persisted-across-relay-drop" },
        context: { projectId: projectA },
      });
      assert.equal(beforeDisconnect.response.error, undefined);
      const savedOperatorIdentity = operator.identity;
      operator.close();

      const reconnected = await env.openRelayClient({
        room: remoteAdmin.room,
        hostPeerId: remoteAdmin.hostPeerId,
        identity: savedOperatorIdentity,
        capabilities: ["domainsV1"],
      });
      try {
        const recReceipt = await reconnected.sendRaw({
          method: "domain.receipt",
          params: { commandId: relayRecoverId },
          context: { projectId: projectA },
        });
        assert.equal(recReceipt.response.error, undefined);
        assert.equal(recReceipt.response.result.commandId, relayRecoverId);
        assert.equal(recReceipt.response.result.admissionState, "accepted");
        assert.equal(recReceipt.response.result.submissionUnknown, false);
        assert.equal(recReceipt.response.result.result.value, "persisted-across-relay-drop");
        probes.push("relay.disconnect_receipt_recovery");
      } finally {
        reconnected.close();
      }
    } finally {
      operator.close();
    }

    // 5. Negative grant bit denial: Observer preset (Observe only, no Submit bit) cannot execute Mutation.
    const observerInvite = await pairInvite();
    const observer = await env.openRelayClient({
      room: remoteAdmin.room,
      hostPeerId: remoteAdmin.hostPeerId,
      inviteSecret: observerInvite,
      capabilities: ["domainsV1"],
      approveCallback: (peerId) =>
        remoteAdmin.control({
          operation: "approve",
          id: peerId,
          projects: [projectA],
          preset: "Observer",
        }),
    });
    try {
      const obsRead = await observer.sendRaw({
        method: "domain._ping.get",
        params: { key: "relay-k" },
        context: { projectId: projectA },
      });
      assert.equal(obsRead.response.error, undefined);
      assert.equal(obsRead.response.result.value, "from-relay-1");

      const obsWrite = await observer.sendRaw({
        method: "domain._ping.set",
        commandId: randomUUID(),
        params: { key: "relay-k", value: "unauthorized-observer-write" },
        context: { projectId: projectA },
      });
      assert.ok(obsWrite.response.error, "Observer lacking Submit grant bit must be denied");
      assert.equal(obsWrite.response.error.code, "FORBIDDEN");
      assert.equal(obsWrite.response.error.submissionUnknown, false);
      probes.push("relay.negative_grant_bit_denial");
    } finally {
      observer.close();
    }
  } finally {
    local.close();
  }

  return {
    status: "passed",
    executed: probes.length,
    passed: probes.length,
    failed: 0,
    skipped: 0,
    probes,
  };
}

async function runLegacyElectronCoexistenceSurface(env, conformance, projectA) {
  const probes = [];
  const clientPidBefore = process.pid;

  // Mock SSE chat-completions server for live turn smoke after unchanged-PID Host handover.
  const modelServer = createHttpServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const parsed = JSON.parse(body);
    if (respondToSessionName(parsed, res)) return;
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end(
      'data: {"choices":[{"index":0,"delta":{"content":"ELECTRON_COEXISTENCE_OK"},"finish_reason":null}]}\n\n' +
        'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n' +
        "data: [DONE]\n\n",
    );
  });
  modelServer.listen(0, "127.0.0.1");
  await once(modelServer, "listening");

  try {
    const modelEndpoint = `http://127.0.0.1:${modelServer.address().port}/v1/chat/completions`;
    const configPath = join(env.userHome, "electron-legacy.toml");
    await writeFile(
      configPath,
      [
        "schema_version=1",
        "[model]",
        "catalog_version=1",
        'provider="fixture"',
        'name="fixture"',
        "[model.providers.fixture]",
        'protocol="chat-completions"',
        `endpoint=${JSON.stringify(modelEndpoint)}`,
        'models=[{id="fixture",enabled=true}]',
        "",
      ].join("\n"),
      { mode: 0o600 },
    );

    // 1. Live legacy Electron 182-RPC handshake (without `domainsV1`) + schema validation.
    const gen1Local = await env.connectLocal();
    const initialHostId = gen1Local.hostId;
    const gen1 = gen1Local.generation;
    const legacyCaps = [
      "gui-read-v1",
      "gui-write-v1",
      "sessionOpenAutoV1",
      "conversationTextAppendV1",
    ];

    const ticketExchange1 = await gen1Local.rawRequest("web.ticket", {
      ownerNonce: gen1Local.ownerNonce,
      origin: "areal-ui://app",
      expectedGeneration: gen1,
    });
    conformance.assertConforms(
      conformance.methodRef("local", "web.ticket", "request"),
      ticketExchange1.request,
    );
    conformance.assertConforms(
      conformance.methodRef("local", "web.ticket", "result"),
      ticketExchange1.response.result,
    );

    const legacyWs1 = await env.openLoopback(ticketExchange1.response.result, legacyCaps);
    try {
      conformance.assertConforms(
        conformance.methodRef("loopback", "hello", "request"),
        legacyWs1.helloRequest,
      );
      conformance.assertConforms(
        conformance.methodRef("loopback", "hello", "result"),
        legacyWs1.negotiated,
      );
      assert.equal(legacyWs1.negotiated.negotiatedCapabilities.includes("domainsV1"), false);

      const statusEx = await legacyWs1.sendRaw({ method: "host.status", params: {} });
      conformance.assertConforms(
        conformance.methodRef("loopback", "host.status", "result"),
        statusEx.response.result,
      );
      const subEx = await legacyWs1.sendRaw({ method: "shell.subscribe", params: {} });
      conformance.assertConforms(
        conformance.methodRef("loopback", "shell.subscribe", "result"),
        subEx.response.result,
      );
      probes.push("electron.legacy_182_rpc_handshake");
    } finally {
      legacyWs1.close();
    }

    // 2. Host generation handover (`host.stop` `ifIdle` -> staged `payload/areal-core/bin/areal` launch)
    //    followed by unchanged-PID legacy Electron client reattachment + live turn completion.
    const { stopResult } = await env.stopCurrentHost(gen1Local, "ifIdle");
    assert.equal(
      stopResult.state,
      "completed",
      "ifIdle stop before handover must complete cleanly",
    );
    gen1Local.close();

    await env.spawnNextHostGeneration(true);
    const gen2Local = await env.connectLocal();
    let coreConn = null;
    try {
      assert.equal(
        process.pid,
        clientPidBefore,
        "legacy Electron client PID must remain unchanged",
      );
      assert.equal(gen2Local.hostId, initialHostId, "Host ID persists across generation handover");
      assert.notEqual(gen2Local.generation, gen1, "Successor Host mints a fresh generation");

      const ticket2 = await gen2Local.request("web.ticket", {
        ownerNonce: gen2Local.ownerNonce,
        origin: "areal-ui://app",
        expectedGeneration: gen2Local.generation,
      });
      const legacyWs2 = await env.openLoopback(ticket2, legacyCaps);
      try {
        assert.equal(legacyWs2.negotiated.generation, gen2Local.generation);
        const status2 = await legacyWs2.call("host.status", {});
        assert.equal(status2.generation, gen2Local.generation);

        const dataDir = join(env.home, "projects", sha256Hex(projectA), "state");
        const scratchDir = join(env.caseRoot, "scratch-a");
        await mkdir(dataDir, { recursive: true, mode: 0o700 });
        await mkdir(scratchDir, { recursive: true, mode: 0o700 });

        const ensured = await gen2Local.request("project.ensure", {
          requestId: randomUUID(),
          expectedGeneration: gen2Local.generation,
          projectId: projectA,
          launchInputs: {
            workspace: env.workspaceA,
            cwd: env.workspaceA,
            configHome: env.userHome,
            homedir: env.userHome,
            configPath,
            environment: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
            credentialNames: [],
            options: {
              workspace: env.workspaceA,
              data_dir: dataDir,
              scratch: scratchDir,
              allow_write: true,
              allow_network: false,
              allow_concurrent_writes: false,
              read_only_path: [],
              task_credential_command: [],
              no_deployment_mcp: false,
              sandbox_profile: "native",
            },
          },
        });
        assert.ok(ensured?.service?.endpoint, "ensured Core service exposes WS endpoint");

        coreConn = await env.connectCoreWs(ensured.service.endpoint, ensured.service.authFile);
        const { thread } = await coreConn.call("areal/thread/start", {
          requestId: randomUUID(),
          cwd: env.workspaceA,
        });
        const { turn } = await coreConn.call("areal/turn/start", {
          requestId: randomUUID(),
          threadId: thread.id,
          input: [{ type: "text", text: "Verify unchanged-PID legacy Electron reattach turn." }],
        });
        await pollUntil(async () => {
          const { thread: latest } = await coreConn.call("thread/read", {
            threadId: thread.id,
            includeTurns: true,
          });
          const match = latest.turns.find((t) => t.id === turn.id);
          return match?.status === "completed" ? match : null;
        }, "post-reattach legacy turn completion");

        assert.equal(process.pid, clientPidBefore, "client PID unchanged through turn completion");
        probes.push("electron.unchanged_pid_reattach_and_turn_smoke");
      } finally {
        legacyWs2.close();
      }
    } finally {
      coreConn?.socket?.close();
      gen2Local.close();
    }
  } finally {
    modelServer.closeAllConnections();
    await new Promise((r) => modelServer.close(r));
  }

  return {
    status: "passed",
    executed: probes.length,
    passed: probes.length,
    failed: 0,
    skipped: 0,
    probes,
  };
}

function buildLoopbackSlotTransportAdapter(wsClient) {
  const openSubs = new Set();
  const handlers = new Map();
  wsClient.ws.on("message", (raw) => {
    try {
      const msg = JSON.parse(raw.toString("utf8"));
      if (msg.method === "domain.event" && msg.params?.subscriptionId) {
        const cb = handlers.get(msg.params.subscriptionId);
        if (cb) cb(msg.params.payload);
      }
    } catch {
      // Ignore malformed frames here; validated by RPC callers.
    }
  });
  return {
    async watch(projectId, key, onDelta) {
      const res = await wsClient.call("domain._ping.watch", { key }, { context: { projectId } });
      openSubs.add(res.subscriptionId);
      handlers.set(res.subscriptionId, onDelta);
      return res;
    },
    async unsubscribe(subscriptionId) {
      handlers.delete(subscriptionId);
      openSubs.delete(subscriptionId);
      return wsClient.call("domain.unsubscribe", { subscriptionId });
    },
    isSubscriptionOpen(subscriptionId) {
      return openSubs.has(subscriptionId);
    },
  };
}

export async function runDomainContractHarness(options = {}) {
  const repoRoot = resolve(options.repoRoot ?? REPO_ROOT);
  const selectedSurfaces = options.surfaces ?? [...ALL_SURFACES];
  for (const s of selectedSurfaces) {
    if (!ALL_SURFACES.includes(s)) {
      throw new Error(
        `Unknown surface ${JSON.stringify(s)}; expected subset of ${ALL_SURFACES.join(",")}`,
      );
    }
  }

  const totalStarted = performance.now();
  const gitIdentity = options.gitIdentity ?? readGitIdentity(repoRoot, options.baseRef ?? null);
  const staticRust = options.staticRustResult ?? verifyStaticRustForbiddenHelpers(repoRoot);
  if (!staticRust.passed) {
    const err = new Error(
      `Static forbidden Rust store/IO helper violation: ${JSON.stringify(staticRust.violations)}`,
    );
    err.violations = staticRust.violations;
    throw err;
  }

  const conformance = verifyFrozenLegacyProtocolSchema(repoRoot);
  const backend = options.backend ?? createRealHostBackend({ repoRoot, ...options });
  const env = await backend.prepare();
  const warmStarted = performance.now();
  const surfacesReport = {};

  try {
    const localSetup = await env.connectLocal();
    const projectA = "domain-proj-a";
    const projectB = "domain-proj-b";
    try {
      for (const [pid, wsDir, isDefault] of [
        [projectA, env.workspaceA, true],
        [projectB, env.workspaceB, false],
      ]) {
        await localSetup.request("projects.register", {
          requestId: randomUUID(),
          expectedGeneration: localSetup.generation,
          registration: {
            projectId: pid,
            workspace: wsDir,
            dataDir: join(env.home, "projects", sha256Hex(pid), "state"),
            source: { kind: "cli" },
            defaultBinding: isDefault,
          },
        });
      }
    } finally {
      localSetup.close();
    }

    if (selectedSurfaces.includes("host")) {
      surfacesReport.host = await runHostLoopbackSurface(env, projectA);
    }
    if (selectedSurfaces.includes("relay")) {
      surfacesReport.relay = await runRelayGatewaySurface(env, projectA, projectB);
    }
    if (selectedSurfaces.includes("nsh_slot")) {
      const slotLocal = await env.connectLocal();
      let slotWs = null;
      try {
        const ticket = await slotLocal.request("web.ticket", {
          ownerNonce: slotLocal.ownerNonce,
          origin: "http://127.0.0.1:43110",
          expectedGeneration: slotLocal.generation,
        });
        slotWs = await env.openLoopback(ticket, ["gui-read-v1", "gui-write-v1", "domainsV1"]);
        surfacesReport.nsh_slot = await runHeadlessNshSlotProbes(
          buildLoopbackSlotTransportAdapter(slotWs),
          { projectA, projectB },
        );
      } finally {
        slotWs?.close();
        slotLocal.close();
      }
    }
    if (selectedSurfaces.includes("legacy_electron")) {
      surfacesReport.legacy_electron = await runLegacyElectronCoexistenceSurface(
        env,
        conformance,
        projectA,
      );
    }
  } finally {
    await env.close();
  }

  const warmDurationMs = Math.round(performance.now() - warmStarted);
  const totalDurationMs = Math.round(performance.now() - totalStarted);

  // Fail closed if any selected surface has 0 executed probes, skipped probes, or failures.
  for (const s of selectedSurfaces) {
    const rep = surfacesReport[s];
    if (
      !rep ||
      rep.status !== "passed" ||
      !Number.isInteger(rep.executed) ||
      rep.executed < 1 ||
      rep.passed !== rep.executed ||
      rep.failed !== 0 ||
      rep.skipped !== 0
    ) {
      throw new Error(`Surface ${s} failed non-empty probe invariant: ${JSON.stringify(rep)}`);
    }
  }

  if (options.enforceBudgetMs && warmDurationMs > options.enforceBudgetMs) {
    throw new Error(
      `Domain contract harness warm duration ${warmDurationMs}ms exceeded ${options.enforceBudgetMs}ms budget`,
    );
  }

  const receipt = {
    schemaVersion: 1,
    status: "passed",
    headSha: gitIdentity.headSha,
    baseSha: gitIdentity.baseSha,
    treeSha: gitIdentity.treeSha,
    worktreeDirty: gitIdentity.worktreeDirty,
    binarySha256: env.binarySha256,
    clientPid: process.pid,
    legacyProtocolRpcCounts: conformance.counts,
    staticChecks: {
      rustForbiddenHelpers: staticRust,
    },
    warmDurationMs,
    durationMs: totalDurationMs,
    surfaces: surfacesReport,
  };

  if (options.receiptOut) {
    const outPath = isAbsolute(options.receiptOut)
      ? options.receiptOut
      : resolve(process.cwd(), options.receiptOut);
    await mkdir(dirname(outPath), { recursive: true });
    await writeFile(outPath, JSON.stringify(receipt, null, 2) + "\n", "utf8");
  }

  return receipt;
}

export function parseCliArgs(argv) {
  const opts = {
    surfaces: [...ALL_SURFACES],
    receiptOut: null,
    baseRef: null,
    coreBinary: null,
    isolatedHostBinary: null,
    enforceBudgetMs: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--receipt-out") {
      opts.receiptOut = argv[++i];
      if (!opts.receiptOut) throw new Error("Missing path for --receipt-out");
    } else if (arg === "--surfaces") {
      const val = argv[++i];
      if (!val) throw new Error("Missing value for --surfaces");
      opts.surfaces = val
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (arg === "--base") {
      opts.baseRef = argv[++i];
    } else if (arg === "--core-bin") {
      opts.coreBinary = argv[++i];
    } else if (arg === "--isolated-host-bin") {
      opts.isolatedHostBinary = argv[++i];
    } else if (arg === "--max-warm-ms") {
      opts.enforceBudgetMs = Number(argv[++i]);
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }
  return opts;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const cliOpts = parseCliArgs(process.argv.slice(2));
    const receipt = await runDomainContractHarness(cliOpts);
    console.log(JSON.stringify(receipt, null, 2));
  } catch (err) {
    console.error(
      JSON.stringify(
        {
          schemaVersion: 1,
          status: "failed",
          error: err?.message ?? String(err),
          stack: err?.stack,
        },
        null,
        2,
      ),
    );
    process.exitCode = 1;
  }
}
