#!/usr/bin/env node
/**
 * Headless Real-Host + Remote-Relay + NSH SlotContext + Legacy-Electron Contract Harness.
 * Verifies `domainsV1` Loopback WS and Noise-encrypted Relay round-trips, capability/grant/scope/readOnly/idempotency
 * invariants, static rejection of forbidden Rust store/IO helpers, headless product NSH SlotContext lifecycle probes,
 * and persistent-process legacy Electron 182-RPC handshake + two-origin staged Host handover reattachment + turn smoke.
 */

import assert from "node:assert/strict";
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, createPrivateKey, randomUUID, sign as cryptoSign } from "node:crypto";
import { once } from "node:events";
import { constants as fsConstants, existsSync, readFileSync } from "node:fs";
import {
  access,
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createRequire, registerHooks } from "node:module";
import { connect as connectNet, createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { createInterface } from "node:readline";
import { createServer as createTlsServer } from "node:tls";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const SCRIPT_PATH = fileURLToPath(import.meta.url);
const SCRIPT_DIR = dirname(SCRIPT_PATH);
const REPO_ROOT = resolve(SCRIPT_DIR, "..");
const GIT_BIN = existsSync("/Library/Developer/CommandLineTools/usr/bin/git")
  ? "/Library/Developer/CommandLineTools/usr/bin/git"
  : "git";

export const NSH_DESKTOP_ORIGIN = "areal-nsh://app";
export const LEGACY_ELECTRON_ORIGIN = "areal-ui://app";
export const ALLOWED_DESKTOP_TICKET_ORIGINS = Object.freeze([
  NSH_DESKTOP_ORIGIN,
  LEGACY_ELECTRON_ORIGIN,
]);

export const ALL_SURFACES = Object.freeze(["host", "relay", "nsh_slot", "legacy_electron"]);
export const EXPECTED_LEGACY_RPC_COUNTS = Object.freeze({
  local: 143,
  loopback: 64,
  remote: 95,
  union: 182,
});

export const PRODUCT_NSH_SLOT_MODULE_CANDIDATES = Object.freeze([
  "clients/nsh/app-shell/slotContext.ts",
  "clients/nsh/app-shell/SlotContext.ts",
  "clients/nsh/app-shell/slotContext.mjs",
  "clients/nsh/shared/slotContext.ts",
  "clients/nsh/shared/SlotContext.ts",
  "clients/nsh/shared/slotContext.mjs",
  "clients/nsh/features/slotContext.ts",
]);

// Strictly search ONLY the current checkout (`REPO_ROOT`) — never leak across sibling git worktrees.
function buildRepoAnchorEntries(repoRoot) {
  const entries = [];
  for (const rel of [
    "services/remote-relay/package.json",
    "clients/gui/packages/remote/package.json",
    "clients/gui/app/package.json",
    "clients/gui/package.json",
    "clients/nsh/package.json",
    "core/sdk-typescript/package.json",
    "runtime/sdk-typescript/package.json",
    "package.json",
  ]) {
    const candidate = join(repoRoot, rel);
    const nm = join(dirname(candidate), "node_modules");
    if (existsSync(candidate) && existsSync(nm)) {
      const url = pathToFileURL(candidate).href;
      entries.push({ url, req: createRequire(url) });
    }
  }
  return entries;
}

const REPO_ANCHORS = buildRepoAnchorEntries(REPO_ROOT);
const REPO_REQUIRES = REPO_ANCHORS.map((e) => e.req);

const NSH_HEADLESS_STUB_URL = `data:text/javascript;base64,${Buffer.from(
  `
export function signal(initial) {
  let current = initial;
  const accessor = () => current;
  accessor.set = (next) => {
    current = next;
  };
  accessor.update = (fn) => {
    current = fn(current);
  };
  return accessor;
}
export function untracked(fn) {
  return fn();
}
export function batch(fn) {
  return fn();
}
export function memo(fn) {
  return () => fn();
}
export function effect(fn) {
  const cleanupFn = fn();
  return typeof cleanupFn === "function" ? cleanupFn : () => {};
}
export function cleanup() {}
const memStore = new Map();
export const Storage = {
  async getItem(key) {
    return memStore.has(key) ? memStore.get(key) : null;
  },
  async setItem(key, value) {
    memStore.set(String(key), String(value));
  },
  async removeItem(key) {
    memStore.delete(key);
  },
  async keys() {
    return [...memStore.keys()];
  },
  async clear() {
    memStore.clear();
  },
  on() {
    return () => {};
  },
};
export const keymap = {
  bind() {
    return () => {};
  },
};
`,
  "utf8",
).toString("base64")}`;

const NSH_DESKTOP_HEADLESS_STUB_URL = `data:text/javascript;base64,${Buffer.from(
  `
export const Window = Object.assign(() => null, {
  get() {
    return undefined;
  },
  open() {
    return undefined;
  },
});
export function focusedWindow() {
  return undefined;
}
export function windows() {
  return [];
}
export const Application = {
  on() {
    return () => {};
  },
  quit() {},
};
`,
  "utf8",
).toString("base64")}`;

let inAnchorResolve = false;

const ELECTRON_CLIENT_TS_PACKAGE_MAP = new Map([
  ["@areal/client-ts/transport", "clients/client-ts/src/host-errors/transport.ts"],
  ["@areal/client-ts/model-catalog", "clients/client-ts/src/model-catalog/index.ts"],
  [
    "@areal/client-ts/side-chat-session",
    "clients/client-ts/src/side-chat-session/side-chat-session.ts",
  ],
  ["@areal/client/protocol", "clients/gui/packages/client/src/protocol.ts"],
]);

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "nsh") {
      return { url: NSH_HEADLESS_STUB_URL, shortCircuit: true };
    }
    if (specifier === "nsh/desktop") {
      return { url: NSH_DESKTOP_HEADLESS_STUB_URL, shortCircuit: true };
    }
    const electronClientTarget = ELECTRON_CLIENT_TS_PACKAGE_MAP.get(specifier);
    if (electronClientTarget) {
      return {
        url: pathToFileURL(join(REPO_ROOT, electronClientTarget)).href,
        shortCircuit: true,
      };
    }
    try {
      return next(specifier, context);
    } catch (err) {
      if (
        specifier.startsWith(".") &&
        specifier.endsWith(".js") &&
        typeof context?.parentURL === "string" &&
        (context.parentURL.includes("/clients/gui/packages/client/src/") ||
          context.parentURL.includes("/clients/client-ts/src/"))
      ) {
        try {
          return next(`${specifier.slice(0, -3)}.ts`, context);
        } catch {
          // Fall through to standard resolution error handling.
        }
      }
      if (
        specifier.startsWith(".") &&
        typeof context?.parentURL === "string" &&
        context.parentURL.includes("/clients/nsh/") &&
        !/\.(?:[cm]?[jt]sx?|json)(?:[?#].*)?$/.test(specifier)
      ) {
        for (const candidateSuffix of [".ts", ".tsx", "/index.ts"]) {
          try {
            return next(`${specifier}${candidateSuffix}`, context);
          } catch {
            // Continue trying candidate TypeScript suffixes.
          }
        }
      }
      if (
        inAnchorResolve ||
        specifier.startsWith(".") ||
        specifier.startsWith("/") ||
        specifier.startsWith("node:") ||
        specifier.startsWith("file:") ||
        specifier.startsWith("data:")
      ) {
        throw err;
      }
      inAnchorResolve = true;
      try {
        for (const anchor of REPO_ANCHORS) {
          try {
            return next(specifier, { ...context, parentURL: anchor.url });
          } catch {
            // Try next repo-local package anchor.
          }
        }
      } finally {
        inAnchorResolve = false;
      }
      throw err;
    }
  },
});

function requireRepoExternal(specifier) {
  for (const req of REPO_REQUIRES) {
    try {
      return req(specifier);
    } catch {
      // Continue searching repo-local package anchors.
    }
  }
  return createRequire(import.meta.url)(specifier);
}

let cachedWebSocket = null;
function getWebSocket() {
  if (!cachedWebSocket) {
    const mod = requireRepoExternal("ws");
    cachedWebSocket = mod.WebSocket ?? mod.default ?? mod;
  }
  return cachedWebSocket;
}

let cachedAjv2020 = null;
function getAjv2020() {
  if (!cachedAjv2020) {
    const mod = requireRepoExternal("ajv/dist/2020.js");
    cachedAjv2020 = mod.default ?? mod;
  }
  return cachedAjv2020;
}

let cachedRemoteRelayDeps = null;
async function loadRemoteRelayDeps() {
  if (!cachedRemoteRelayDeps) {
    const channelMod = await import(
      pathToFileURL(join(REPO_ROOT, "clients/gui/packages/remote/src/channel.mjs")).href
    );
    const wireMod = await import(
      pathToFileURL(join(REPO_ROOT, "clients/gui/packages/remote/src/wire.mjs")).href
    );
    const configMod = await import(
      pathToFileURL(join(REPO_ROOT, "services/remote-relay/src/config.mjs")).href
    );
    const storeMod = await import(
      pathToFileURL(join(REPO_ROOT, "services/remote-relay/src/store.mjs")).href
    );
    const serverMod = await import(
      pathToFileURL(join(REPO_ROOT, "services/remote-relay/src/server.mjs")).href
    );
    cachedRemoteRelayDeps = {
      createIdentity: channelMod.createIdentity,
      identityId: channelMod.identityId,
      secureChannel: channelMod.secureChannel,
      createRemoteWire: wireMod.createRemoteWire,
      readConfig: configMod.readConfig,
      openStore: storeMod.openStore,
      serveRelay: serverMod.serve,
    };
  }
  return cachedRemoteRelayDeps;
}

let cachedModelFixture = null;
async function getRespondToSessionName() {
  if (!cachedModelFixture) {
    const mod = await import(pathToFileURL(join(REPO_ROOT, "scripts/model-fixture.mjs")).href);
    cachedModelFixture = mod.respondToSessionName;
  }
  return cachedModelFixture;
}

const sha256Hex = (buf) => createHash("sha256").update(buf).digest("hex");

function assertCanonicalDomainReceipt(
  receipt,
  { commandId, domain, method, expectedTarget, expectedPayloadSha256, expectedValue },
) {
  assert.equal(receipt.commandId, commandId);
  assert.equal(receipt.admissionState, "accepted");
  assert.equal(receipt.submissionUnknown, false);
  if (receipt.domain !== undefined) {
    assert.equal(receipt.domain, domain);
  }
  if (receipt.method !== undefined) {
    const expectedQualified = `domain.${domain}.${method}`;
    assert.ok(
      receipt.method === method || receipt.method === expectedQualified,
      `domain.receipt method must be ${method} or ${expectedQualified}, got ${JSON.stringify(receipt.method)}`,
    );
  }
  assert.equal(
    typeof receipt.target,
    "string",
    `domain.receipt target must be a canonical string (never an object), got ${JSON.stringify(receipt.target)}`,
  );
  assert.equal(receipt.target, expectedTarget);
  assert.equal(
    typeof receipt.payloadSha256,
    "string",
    `domain.receipt payloadSha256 must be a 64-hex string, got ${JSON.stringify(receipt.payloadSha256)}`,
  );
  assert.match(receipt.payloadSha256, /^[0-9a-f]{64}$/);
  assert.equal(receipt.payloadSha256, expectedPayloadSha256);
  assert.equal(receipt.result?.value, expectedValue);
}

function withDeadline(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Deadline exceeded (${ms}ms): ${label}`)), ms);
      timer.unref?.();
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
  for (const entry of execFileSync("find", [domainsDir, "-type", "f", "-name", "*.rs"], {
    encoding: "utf8",
  })
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean)) {
    rsFiles.push(entry);
  }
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

function canonicalizeLegacyMethodTable(xCurrent) {
  const normalizeTransport = (methodsObj) =>
    Object.fromEntries(
      Object.keys(methodsObj)
        .sort()
        .map((m) => {
          const entry = methodsObj[m] ?? {};
          return [
            m,
            {
              request: entry.request ?? null,
              result: entry.result ?? null,
              capability: entry.capability ?? null,
              lane: entry["x-lane"] ?? null,
            },
          ];
        }),
    );
  return {
    local: normalizeTransport(xCurrent.local.methods),
    loopback: normalizeTransport(xCurrent.loopback.methods),
    remote: normalizeTransport(xCurrent.remote.methods),
  };
}

export function verifyFrozenLegacyProtocolSchema(repoRoot = REPO_ROOT, options = {}) {
  const resolvedRoot = resolve(repoRoot);
  const baseRefKey = options.baseRef ?? "";
  const cacheKey = `${resolvedRoot}::${baseRefKey}`;
  if (PROTOCOL_CONFORMANCE_CACHE.has(cacheKey)) {
    return PROTOCOL_CONFORMANCE_CACHE.get(cacheKey);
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

  const candidateTable = canonicalizeLegacyMethodTable(current);
  const tableDigest = sha256Hex(JSON.stringify(candidateTable));

  // Verify exact method-table equivalence (not just counts!) against trusted baseline schema in git when available.
  const baseCandidates = options.baseRef
    ? [options.baseRef]
    : ["origin/main", "upstream-readonly/main", "main"];
  let verifiedAgainstBaseRef = null;
  for (const ref of baseCandidates) {
    try {
      const baseRaw = execFileSync(
        GIT_BIN,
        ["--no-optional-locks", "show", `${ref}:schemas/areal-host-protocol-v1.json`],
        {
          cwd: resolvedRoot,
          encoding: "utf8",
          maxBuffer: 16 * 1024 * 1024,
          stdio: ["ignore", "pipe", "ignore"],
        },
      );
      const baseSchema = JSON.parse(baseRaw);
      const baseTable = canonicalizeLegacyMethodTable(baseSchema["x-current"]);
      assert.deepEqual(
        candidateTable,
        baseTable,
        `frozen 182 legacy RPC method table drifted from ${ref}:schemas/areal-host-protocol-v1.json`,
      );
      verifiedAgainstBaseRef = ref;
      break;
    } catch (err) {
      if (
        err?.code === "ERR_ASSERTION" ||
        err instanceof assert.AssertionError ||
        options.baseRef
      ) {
        throw err;
      }
    }
  }

  const Ajv2020 = getAjv2020();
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
    ["loopback", "session.open", "request"],
    ["remote", "session.create", "request"],
    ["remote", "session.send", "request"],
  ]) {
    const ref = methodRef(tr, m, k);
    validators.set(ref, ajv.compile({ $ref: `${schema.$id}${ref}` }));
  }

  const entry = {
    schema,
    tableDigest,
    verifiedAgainstBaseRef,
    counts: {
      local: localMethods.length,
      loopback: loopbackMethods.length,
      remote: remoteMethods.length,
      union: union.size,
    },
    assertConforms,
    methodRef,
  };
  PROTOCOL_CONFORMANCE_CACHE.set(cacheKey, entry);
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
  const { readConfig, openStore, serveRelay } = await loadRemoteRelayDeps();
  const relayHome = await mkdtemp(join(tmpdir(), "areal-domain-relay-"));
  const sockets = new Set();
  let proxy = null;
  let store = null;
  let server = null;

  const closeAll = async () => {
    try {
      if (server) {
        await withDeadline(server.close(), 5000, "relay server close").catch(() => {});
        server = null;
      }
    } finally {
      try {
        store?.close();
        store = null;
      } catch {
        // Ignore store double-close errors.
      }
      for (const s of sockets) s.destroy();
      sockets.clear();
      if (proxy?.listening) {
        await withDeadline(new Promise((r) => proxy.close(r)), 5000, "relay TLS proxy close").catch(
          () => {},
        );
      }
      proxy?.unref?.();
      await rm(relayHome, { recursive: true, force: true }).catch(() => {});
    }
  };

  try {
    const reserve = createNetServer();
    await withDeadline(
      new Promise((r) => reserve.listen(0, "127.0.0.1", r)),
      5000,
      "reserve relay backend port",
    );
    const backendPort = reserve.address().port;
    await withDeadline(new Promise((r) => reserve.close(r)), 5000, "close port reservation server");

    proxy = createTlsServer(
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
    await withDeadline(
      new Promise((r) => proxy.listen(0, "127.0.0.1", r)),
      5000,
      "relay TLS proxy listen",
    );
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
    store = openStore(config);
    server = await withDeadline(serveRelay(config, store), 10000, "serve in-process relay");
    return {
      origin,
      caFile: join(tlsDir, "ca.pem"),
      enrollmentCode: () => store.enrollment().code,
      provisionRoom: (room) => store.provision(room),
      close: closeAll,
    };
  } catch (err) {
    await closeAll();
    throw err;
  }
}

async function connectLocalHostUds(homeDir, offers = [], timeoutMs = 15000, options = {}) {
  const { abortCheck = null } = options;
  const bindingPath = join(homeDir, "host/auth-binding.json");
  const descriptor = await pollUntil(
    async () => {
      if (abortCheck) {
        const abortReason = await abortCheck();
        if (abortReason) throw new Error(abortReason);
      }
      try {
        const parsed = JSON.parse(await readFile(bindingPath, "utf8"));
        return parsed?.identity?.socketPath && parsed?.identity?.authFile ? parsed.identity : null;
      } catch {
        return null;
      }
    },
    `Host auth-binding.json in ${homeDir}`,
    timeoutMs,
  );

  const authToken = JSON.parse(await readFile(descriptor.authFile, "utf8"));
  const socket = connectNet(descriptor.socketPath);
  try {
    await withDeadline(once(socket, "connect"), 5000, "Local Host UDS connect");
  } catch (err) {
    socket.destroy();
    socket.unref?.();
    throw err;
  }
  const rl = createInterface({ input: socket });
  const pending = new Map();
  const events = [];
  const rejectAllPending = (err) => {
    for (const { reject } of pending.values()) reject(err);
    pending.clear();
  };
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
  socket.on("error", (err) => rejectAllPending(err));
  socket.on("close", () => rejectAllPending(new Error("Local Host UDS socket closed")));

  const close = () => {
    rl.close();
    socket.destroy();
    socket.unref?.();
  };

  const rawRequest = (method, params = {}, reqTimeoutMs = 4500) => {
    const id = randomUUID();
    const frame = { version: 1, id, method, params };
    const replyPromise = new Promise((res, rej) => pending.set(id, { resolve: res, reject: rej }));
    socket.write(`${JSON.stringify(frame)}\n`);
    return withDeadline(replyPromise, reqTimeoutMs, `local RPC ${method}`).then((response) => ({
      request: frame,
      response,
    }));
  };

  const request = async (method, params = {}, reqTimeoutMs = 4500) => {
    const { response } = await rawRequest(method, params, reqTimeoutMs);
    if (response.error) {
      const err = new Error(response.error.message || JSON.stringify(response.error));
      Object.assign(err, response.error);
      throw err;
    }
    return response.result;
  };

  let hello;
  try {
    hello = await request("hello", {
      protocolVersions: [1],
      capabilities: ["nativeDesktopV2", ...offers],
      authToken,
    });
  } catch (err) {
    close();
    throw err;
  }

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
    close,
  };
}

async function openLoopbackWsClient(ticket, capabilities) {
  const WebSocket = getWebSocket();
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

  try {
    await withDeadline(once(ws, "open"), 5000, "Loopback WS open");
  } catch (err) {
    ws.terminate();
    throw err;
  }

  const sendRaw = (frame, timeoutMs = 6000) => {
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

  let helloExchange;
  try {
    helloExchange = await sendRaw({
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
  } catch (err) {
    ws.terminate();
    throw err;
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
  const { createIdentity, identityId, secureChannel, createRemoteWire } =
    await loadRemoteRelayDeps();
  const WebSocket = getWebSocket();
  const clientIdentity = identity ?? (await createIdentity());
  const clientPeerId = identityId(clientIdentity);
  const wsUrl = relayOrigin.replace(/^https:/, "wss:").replace(/^http:/, "ws:") + "/remote/socket";
  const socket = new WebSocket(wsUrl, {
    origin: relayOrigin,
    ...(caPem ? { ca: caPem } : {}),
  });
  try {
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
  } catch (err) {
    socket.terminate();
    throw err;
  }
}

function createReferenceSlotFixtureRuntime() {
  let navigationEpoch = 0;
  let currentProjectId = null;
  let mounted = true;
  const disposers = [];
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

export async function discoverProductNshSlotModule(repoRoot = REPO_ROOT, explicitRelPath = null) {
  const resolvedRoot = resolve(repoRoot);
  const candidates = explicitRelPath ? [explicitRelPath] : PRODUCT_NSH_SLOT_MODULE_CANDIDATES;
  for (const relPath of candidates) {
    const normalizedRel = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
    if (!normalizedRel.startsWith("clients/nsh/") || normalizedRel.includes("..")) {
      throw new Error(`Product SlotContext module must reside under clients/nsh/: ${relPath}`);
    }
    const fullPath = join(resolvedRoot, normalizedRel);
    if (!existsSync(fullPath)) continue;
    const cacheTag = `${Date.now()}-${randomUUID()}`;
    const mod = await import(`${pathToFileURL(fullPath).href}?t=${cacheTag}`);

    if (typeof mod.createScopedSlotContext === "function") {
      let WindowFocusGuardCtor = mod.WindowFocusGuard ?? null;
      let createWindowFocusGuardFn = mod.createWindowFocusGuard ?? null;
      if (
        typeof WindowFocusGuardCtor !== "function" &&
        typeof createWindowFocusGuardFn !== "function"
      ) {
        const siblingFocusGuardPath = join(dirname(fullPath), "focusGuard.ts");
        if (existsSync(siblingFocusGuardPath)) {
          const focusMod = await import(
            `${pathToFileURL(siblingFocusGuardPath).href}?t=${cacheTag}`
          );
          WindowFocusGuardCtor = focusMod.WindowFocusGuard ?? null;
          createWindowFocusGuardFn = focusMod.createWindowFocusGuard ?? null;
        }
      }
      if (
        typeof WindowFocusGuardCtor !== "function" &&
        typeof createWindowFocusGuardFn !== "function"
      ) {
        throw new Error(
          `Product SlotContext module ${normalizedRel} exports createScopedSlotContext without WindowFocusGuard in focusGuard.ts`,
        );
      }

      const createAdaptedProductRuntime = async () => {
        const focusGuard =
          typeof WindowFocusGuardCtor === "function"
            ? new WindowFocusGuardCtor()
            : createWindowFocusGuardFn();
        let navigationEpoch = 0;
        let currentProjectId = null;
        let currentServiceGen = null;
        let mounted = true;
        let activeManaged = null;

        return {
          async activateProject(projectId, serviceGen) {
            await activeManaged?.dispose?.();
            navigationEpoch += 1;
            currentProjectId = projectId;
            currentServiceGen = serviceGen;
            activeManaged = mod.createScopedSlotContext({
              featureId: "probe",
              slotKind: "RightPaneTab",
              slotId: "probe-tab",
              projectId,
              navigationEpoch,
              serviceGeneration: serviceGen,
              focusGuard,
              getCurrentProjectId: () => currentProjectId,
              getCurrentNavigationEpoch: () => navigationEpoch,
              getCurrentServiceGeneration: (pid) =>
                pid === currentProjectId ? currentServiceGen : null,
              isShellDisposed: () => !mounted,
            });
            return activeManaged.context;
          },
          dispatchKey(combo, eventInit = {}) {
            if (!mounted || !activeManaged) return false;
            const composing = Boolean(
              eventInit.isComposing || eventInit.keyCode === 229 || eventInit.which === 229,
            );
            activeManaged.context.focusScope.setComposing(composing);
            try {
              return Boolean(activeManaged.dispatchShortcut(combo));
            } finally {
              if (composing) {
                activeManaged.context.focusScope.setComposing(false);
              }
            }
          },
          async unmount() {
            mounted = false;
            navigationEpoch += 1;
            await activeManaged?.dispose?.();
            activeManaged = null;
          },
        };
      };

      return {
        relPath: normalizedRel,
        fullPath,
        createRuntime: createAdaptedProductRuntime,
      };
    }

    const factory =
      mod.createSlotRuntime ??
      mod.createSlotContextRuntime ??
      mod.createSlotHost ??
      mod.createSlotController ??
      (typeof mod.default === "function" ? mod.default : null);
    if (typeof factory !== "function") {
      throw new Error(
        `Product SlotContext module ${normalizedRel} does not export createScopedSlotContext() or createSlotRuntime()`,
      );
    }
    return {
      relPath: normalizedRel,
      fullPath,
      createRuntime: factory,
    };
  }
  return null;
}

export async function runHeadlessNshSlotProbes(
  domainTransport,
  {
    projectA = "project-a",
    projectB = "project-b",
    repoRoot = REPO_ROOT,
    backendMode = "product",
    productSlotModulePath = null,
    allowReferenceSlotFixture = false,
    allowUnverifiedMissingProduct = false,
  } = {},
) {
  const productModule = await discoverProductNshSlotModule(repoRoot, productSlotModulePath);
  let runtime;
  let effectiveBackendMode;
  let slotModulePath = null;

  if (productModule) {
    runtime = await productModule.createRuntime({ domainTransport });
    slotModulePath = productModule.relPath;
    effectiveBackendMode = backendMode === "product" ? "product" : "reference_fixture";
  } else if (backendMode !== "product" || allowReferenceSlotFixture) {
    runtime = createReferenceSlotFixtureRuntime();
    effectiveBackendMode = "reference_fixture";
  } else if (allowUnverifiedMissingProduct) {
    return {
      backendMode: "unverified_missing_product_module",
      status: "unverified_missing_product_module",
      slotModule: null,
      executed: 0,
      passed: 0,
      failed: 0,
      skipped: 0,
      probes: [],
    };
  } else {
    const err = new Error(
      `UNVERIFIED_MISSING_PRODUCT_MODULE: no product SlotContext module found under ${repoRoot}/clients/nsh/ (${PRODUCT_NSH_SLOT_MODULE_CANDIDATES.join(", ")})`,
    );
    err.code = "UNVERIFIED_MISSING_PRODUCT_MODULE";
    throw err;
  }

  if (
    !runtime ||
    typeof runtime.activateProject !== "function" ||
    typeof runtime.dispatchKey !== "function" ||
    typeof runtime.unmount !== "function"
  ) {
    throw new Error(
      "SlotContext runtime must expose activateProject(projectId, serviceGen), dispatchKey(combo, event), and unmount()",
    );
  }

  const executedProbes = [];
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
    backendMode: effectiveBackendMode,
    slotModule: slotModulePath,
    status: "passed",
    executed: executedProbes.length,
    passed: executedProbes.length,
    failed: 0,
    skipped: 0,
    probes: executedProbes,
  };
}

async function resolveCoreAndIsolatedHostBinaries(repoRoot, options = {}) {
  const resolvedRoot = resolve(repoRoot);
  const explicitCore =
    options.coreBinary ??
    process.env.AREAL_CORE_BIN ??
    (process.env.AREAL_TEST_BIN_DIR ? join(process.env.AREAL_TEST_BIN_DIR, "areal") : null);

  let coreBinary = explicitCore ? resolve(explicitCore) : null;
  if (!coreBinary) {
    for (const relCandidate of ["target/debug/areal", ".local/shared-host-bin/areal"]) {
      const candidate = join(resolvedRoot, relCandidate);
      if (existsSync(candidate)) {
        coreBinary = candidate;
        break;
      }
    }
  }
  if (!coreBinary || !existsSync(coreBinary)) {
    throw new Error(
      "Missing real areal Core/Host binary in this checkout; pass --core-bin or set AREAL_CORE_BIN to a built areal executable",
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
      join(resolvedRoot, "scripts/local-cargo.py"),
      "test",
      "--locked",
      "-p",
      "areal-host",
      "--lib",
      "--no-run",
      "--message-format=json-render-diagnostics",
    ],
    { cwd: resolvedRoot, maxBuffer: 16 * 1024 * 1024 },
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

async function copyExecutableFast(src, dst) {
  await mkdir(dirname(dst), { recursive: true, mode: 0o700 });
  if (process.platform === "darwin") {
    await execFileAsync("/bin/cp", ["-c", src, dst]).catch(async () => {
      await copyFile(src, dst, fsConstants.COPYFILE_FICLONE);
    });
  } else {
    await copyFile(src, dst, fsConstants.COPYFILE_FICLONE);
  }
  await chmod(dst, 0o700);
}

function signTestRuntimeManifest(manifestBytes) {
  // Matches `core/host/src/staged_runtime/signature.rs::test_key` (`Ed25519KeyPair::from_seed_unchecked(&[37; 32])`).
  const pkcs8Prefix = Buffer.from("302e020100300506032b657004220420", "hex");
  const seed = Buffer.alloc(32, 37);
  const privKey = createPrivateKey({
    key: Buffer.concat([pkcs8Prefix, seed]),
    format: "der",
    type: "pkcs8",
  });
  return cryptoSign(null, manifestBytes, privKey);
}

function readCoreBuildInfo(coreBinary) {
  const out = execFileSync(coreBinary, ["build-info"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return JSON.parse(out);
}

function readCoreCliVersion(coreBinary) {
  const out = execFileSync(coreBinary, ["--version"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  return out.replace(/^areal\s+/, "");
}

/**
 * Materialize a canonical `<cache>/<digest>/payload/areal-core/bin/areal` staged runtime bundle
 * matching `core/host/src/staged_runtime/bundle.rs` (`RES = "payload"`, `EXE = "payload/areal-core/bin/areal"`).
 */
export async function buildStagedRuntimePayloadBundle({
  cacheDir,
  homeDir,
  hostExecutable,
  coreBinary,
  version,
  channel = "stable",
  salt = "v1",
  commitSelector = true,
  publishOffer = false,
}) {
  await mkdir(cacheDir, { recursive: true, mode: 0o700 });
  const buildDir = join(cacheDir, `building.${process.pid}.${randomUUID()}`);
  const payloadDir = join(buildDir, "payload");
  await mkdir(payloadDir, { recursive: true, mode: 0o700 });

  const fileEntries = new Map();
  const writeAsset = async (relPath, content, executable = false) => {
    const full = join(payloadDir, relPath);
    await mkdir(dirname(full), { recursive: true, mode: 0o700 });
    const buf = Buffer.isBuffer(content)
      ? content
      : Buffer.from(typeof content === "string" ? content : JSON.stringify(content), "utf8");
    await writeFile(full, buf, { mode: executable ? 0o700 : 0o600 });
    const digest = sha256Hex(buf);
    fileEntries.set(relPath, { type: "file", sha256: digest, executable });
    return digest;
  };

  const hostTarget = join(payloadDir, "areal-core/bin/areal");
  await copyExecutableFast(hostExecutable, hostTarget);
  const hostDigest = sha256Hex(await readFile(hostTarget));
  fileEntries.set("areal-core/bin/areal", {
    type: "file",
    sha256: hostDigest,
    executable: true,
  });

  const coreFiles = { "bin/areal": hostDigest };
  for (const helper of ["areal-runtime", "areal-runtime-fs", "areal-runtime-reaper"]) {
    const helperSrc = join(dirname(coreBinary), helper);
    const relInCore = `libexec/areal/${helper}`;
    const fullHelper = join(payloadDir, "areal-core", relInCore);
    if (existsSync(helperSrc)) {
      await copyExecutableFast(helperSrc, fullHelper);
      const d = sha256Hex(await readFile(fullHelper));
      fileEntries.set(`areal-core/${relInCore}`, { type: "file", sha256: d, executable: true });
      coreFiles[relInCore] = d;
    } else {
      coreFiles[relInCore] = await writeAsset(
        `areal-core/${relInCore}`,
        `#!/bin/sh\nexit 0\n`,
        true,
      );
    }
  }

  let stateVersion = 1;
  let sourceRevision = "harness";
  let inputHash = "a".repeat(64);
  try {
    const info = readCoreBuildInfo(coreBinary);
    if (Number.isInteger(info.stateVersion)) stateVersion = info.stateVersion;
    if (typeof info.sourceRevision === "string") sourceRevision = info.sourceRevision;
    if (typeof info.inputHash === "string") inputHash = info.inputHash;
  } catch {
    // Reference or synthetic binary without `build-info` CLI subcommand.
  }

  await writeAsset("areal-core/manifest.json", {
    manifestVersion: 2,
    apiVersion: "areal.core.v1",
    files: coreFiles,
    stateVersion,
    coreBuild: {
      stateVersion,
      apiVersion: "areal.core.v1",
      inputHash,
      sourceRevision,
      workingTree: "false",
    },
    sourceRevision,
    workingTree: false,
  });

  const browserPins = {};
  for (const [key, relBrowser] of [
    ["runtime", "areal-browser-worker"],
    ["node", "node"],
    ["chromium", "Browser.app/Contents/MacOS/Google Chrome for Testing"],
    ["provider", "dist/modeBProvider.cjs"],
    ["worker", "dist/modeBWorker.cjs"],
  ]) {
    const digest = await writeAsset(`browser/${relBrowser}`, `#!/bin/sh\n# ${salt}\n`, true);
    browserPins[key] = { path: relBrowser, sha256: digest };
  }
  await writeAsset("browser/manifest.json", browserPins);
  await writeAsset("browser/versions.json", { salt });
  await writeAsset("browser/package.json", { private: true });
  await writeAsset("browser/playwright-core/package.json", { private: true });

  const relayFiles = [];
  for (const relRelay of ["src/host-runner.mjs", "node_modules/ws/package.json"]) {
    const d = await writeAsset(`areal-relay/${relRelay}`, `// ${salt}\n`);
    relayFiles.push({ path: relRelay, sha256: d });
  }
  await writeAsset("areal-relay/bundle.json", { version: "1", files: relayFiles });
  await writeAsset("web/index.html", `<!doctype html><!-- ${salt} -->`);
  await writeAsset("host-build.json", { salt });

  // Ensure every parent directory inside `payload` has strict private 0o700 permissions.
  const tightenDirs = async (dir) => {
    await chmod(dir, 0o700);
    for (const ent of await readdir(dir, { withFileTypes: true })) {
      if (ent.isDirectory()) await tightenDirs(join(dir, ent.name));
    }
  };
  await tightenDirs(payloadDir);

  const rustOs = process.platform === "darwin" ? "macos" : process.platform;
  const rustArch =
    process.arch === "arm64" ? "aarch64" : process.arch === "x64" ? "x86_64" : process.arch;
  const sortedFiles = Object.fromEntries(
    [...fileEntries.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
  const manifestObj = {
    protocol: 1,
    platform: `${rustOs}-${rustArch}`,
    version,
    files: sortedFiles,
  };
  const manifestBytes = Buffer.from(JSON.stringify(manifestObj), "utf8");
  const bundleDigest = sha256Hex(manifestBytes);
  const sigBytes = signTestRuntimeManifest(manifestBytes);

  await writeFile(join(buildDir, "manifest.json"), manifestBytes, { mode: 0o600 });
  await writeFile(join(buildDir, "manifest.sig"), sigBytes, { mode: 0o600 });
  await chmod(buildDir, 0o700);

  const finalRoot = join(cacheDir, bundleDigest);
  await rm(finalRoot, { recursive: true, force: true });
  await rename(buildDir, finalRoot);

  const candidate = { version, digest: bundleDigest };
  const homeReal = await realpath(homeDir);
  const leaseDir = join(cacheDir, "leases", bundleDigest);
  await mkdir(join(cacheDir, "leases"), { recursive: true, mode: 0o700 });
  await mkdir(leaseDir, { recursive: true, mode: 0o700 });
  const homeHash = sha256Hex(Buffer.from(homeReal, "utf8"));
  await writeFile(join(leaseDir, `${homeHash}.lease`), JSON.stringify(candidate), { mode: 0o600 });

  if (publishOffer) {
    await writeFile(
      join(homeReal, `runtime-offer-${channel}-${version}.json`),
      JSON.stringify(candidate),
      { mode: 0o600 },
    );
  }
  if (commitSelector) {
    const selectorPath = join(homeReal, "runtime-selector.json");
    let prevRevision = 0;
    let prevChannels = {};
    if (existsSync(selectorPath)) {
      const parsed = JSON.parse(await readFile(selectorPath, "utf8"));
      prevRevision = Number.isInteger(parsed.selection_revision) ? parsed.selection_revision : 0;
      prevChannels = parsed.channels ?? parsed;
    }
    await writeFile(
      selectorPath,
      JSON.stringify({
        selection_revision: prevRevision + 1,
        channels: { ...prevChannels, [channel]: candidate },
      }),
      { mode: 0o600 },
    );
  }

  return {
    bundleDigest,
    version,
    channel,
    root: finalRoot,
    executable: join(finalRoot, "payload/areal-core/bin/areal"),
  };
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

async function readRunningExecutablePath(pid, fallbackPath) {
  if (process.platform === "linux") {
    try {
      return await readlink(`/proc/${pid}/exe`);
    } catch {
      return fallbackPath;
    }
  }
  return fallbackPath;
}

export function createRealHostBackend(options = {}) {
  const repoRoot = resolve(options.repoRoot ?? REPO_ROOT);
  return {
    kind: "real-host",
    backendMode: "product",
    async prepare() {
      const bins = await resolveCoreAndIsolatedHostBinaries(repoRoot, options);
      const cliVersion = readCoreCliVersion(bins.coreBinary);
      let tlsDir = null;
      let relay = null;
      let caseRoot = null;
      let home = null;
      let activeChild = null;
      let activeExecutablePath = null;
      let activeSelectedDigest = null;

      const teardownAll = async () => {
        try {
          if (activeChild && activeChild.exitCode === null && activeChild.signalCode === null) {
            let cleanupConn = null;
            try {
              if (home) {
                cleanupConn = await connectLocalHostUds(home, [], 3000);
                await cleanupConn.request(
                  "host.stop",
                  {
                    requestId: randomUUID(),
                    expectedGeneration: cleanupConn.generation,
                    strategy: "cancel",
                  },
                  3000,
                );
                cleanupConn.close();
                cleanupConn = null;
                await pollUntil(
                  () => activeChild.exitCode !== null || activeChild.signalCode !== null,
                  "Host cleanup stop",
                  3000,
                );
              } else {
                throw new Error("no home");
              }
            } catch {
              cleanupConn?.close();
              try {
                activeChild.kill("SIGTERM");
              } catch {}
              await pollUntil(
                () => activeChild.exitCode !== null || activeChild.signalCode !== null,
                "Host SIGTERM exit",
                2000,
              ).catch(() => {
                try {
                  activeChild.kill("SIGKILL");
                } catch {}
              });
            }
          }
          activeChild?.unref?.();
          if (bins.isolatedTestBinary && home) {
            await cleanupIsolatedFileVault(home).catch(() => {});
          }
        } finally {
          if (relay) await relay.close().catch(() => {});
          if (tlsDir) await rm(tlsDir, { recursive: true, force: true }).catch(() => {});
          if (caseRoot) await rm(caseRoot, { recursive: true, force: true }).catch(() => {});
        }
      };

      try {
        tlsDir = await generateFastEcdsaTlsDir();
        relay = await startInProcessRelayServer(tlsDir);
        const caPem = await readFile(relay.caFile);
        caseRoot = await realpath(await mkdtemp(join(tmpdir(), "areal-domain-harness-")));
        home = join(caseRoot, "registry");
        const certsDir = join(caseRoot, "certs");
        const userHome = join(caseRoot, "user");
        const workspaceA = join(caseRoot, "workspace-a");
        const workspaceB = join(caseRoot, "workspace-b");
        const stagedCacheDir = join(caseRoot, "staged-cache");
        const appBundledBinDir = join(caseRoot, "AReaL.app/Contents/Resources/areal-core/bin");
        for (const dir of [
          home,
          certsDir,
          userHome,
          workspaceA,
          workspaceB,
          stagedCacheDir,
          appBundledBinDir,
        ]) {
          await mkdir(dir, { recursive: true, mode: 0o700 });
        }

        // Origin 1 starting layout: un-staged app-bundled executable (`.../AReaL.app/Contents/Resources/areal-core/bin/areal`).
        const appBundledHostBin = join(appBundledBinDir, "areal");
        await copyExecutableFast(bins.hostBinary, appBundledHostBin);
        const appBundledCoreBin = bins.isolatedTestBinary
          ? join(appBundledBinDir, "areal-core-cli")
          : appBundledHostBin;
        if (bins.isolatedTestBinary) {
          await copyExecutableFast(bins.coreBinary, appBundledCoreBin);
        }
        for (const helper of ["areal-runtime", "areal-runtime-fs", "areal-runtime-reaper"]) {
          const srcBin = join(dirname(bins.coreBinary), helper);
          if (existsSync(srcBin)) {
            await copyExecutableFast(srcBin, join(appBundledBinDir, helper));
          }
        }

        // `staged_runtime` (`.../payload/areal-core/bin/areal`) is enforced by Rust on macOS (`staged_runtime/mod.rs:310`)
        // and verified via `test_key()` in `areal_host` test builds or release trust anchors in signed macOS builds.
        const supportsMacosStagedRuntime =
          process.platform === "darwin" &&
          (bins.isolatedTestBinary || process.env.AREAL_SIGNED_HOST_BUNDLE === "1");

        let stagedV1 = null;
        let linuxInstalledV2Bin = null;
        if (supportsMacosStagedRuntime) {
          stagedV1 = await buildStagedRuntimePayloadBundle({
            cacheDir: stagedCacheDir,
            homeDir: home,
            hostExecutable: bins.hostBinary,
            coreBinary: bins.coreBinary,
            version: cliVersion,
            salt: "staged-v1",
            commitSelector: false,
            publishOffer: false,
          });
        } else {
          const linuxInstalledDir = join(caseRoot, "installed-v2/areal/bin");
          await mkdir(linuxInstalledDir, { recursive: true, mode: 0o700 });
          linuxInstalledV2Bin = join(linuxInstalledDir, "areal");
          await copyExecutableFast(bins.hostBinary, linuxInstalledV2Bin);
          for (const helper of ["areal-runtime", "areal-runtime-fs", "areal-runtime-reaper"]) {
            const srcBin = join(dirname(bins.coreBinary), helper);
            if (existsSync(srcBin)) {
              await copyExecutableFast(srcBin, join(linuxInstalledDir, helper));
            }
          }
        }

        const explicitV2TargetBin =
          options.stagedUpdateTargetBinary ?? process.env.AREAL_STAGED_UPDATE_TARGET_BIN ?? null;
        const supportsSecondOriginUpdate = Boolean(
          supportsMacosStagedRuntime && explicitV2TargetBin && existsSync(explicitV2TargetBin),
        );

        const buildHostEnv = (coreBinForRun, includeStagedCache = false) => {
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
          if (includeStagedCache) {
            env.AREAL_STAGED_RUNTIME_CACHE = stagedCacheDir;
          }
          return env;
        };

        const spawnHostExecutable = async ({
          hostExecPath,
          coreBinPath,
          includeStagedCache = false,
          expectedDigest = null,
        }) => {
          const logHandle = await open(join(caseRoot, "host.log"), "a", 0o600);
          const env = buildHostEnv(coreBinPath, includeStagedCache);
          let child = null;
          try {
            child = spawn(hostExecPath, bins.hostArgs, {
              env,
              stdio: ["ignore", logHandle.fd, logHandle.fd],
            });
            const spawnPromise = withDeadline(
              once(child, "spawn"),
              10000,
              `spawn host executable ${hostExecPath}`,
            );
            await logHandle.close();
            await spawnPromise;
          } catch (err) {
            await logHandle.close().catch(() => {});
            try {
              child?.kill("SIGKILL");
            } catch {}
            child?.unref?.();
            throw err;
          }
          activeChild = child;
          activeExecutablePath = await realpath(hostExecPath);
          activeSelectedDigest = expectedDigest;
          return child;
        };

        await spawnHostExecutable({
          hostExecPath: appBundledHostBin,
          coreBinPath: bins.coreBinary,
          includeStagedCache: false,
          expectedDigest: null,
        });

        const checkChildAlive = async () => {
          if (activeChild && (activeChild.exitCode !== null || activeChild.signalCode !== null)) {
            const logTail = await readFile(join(caseRoot, "host.log"), "utf8")
              .then((s) => s.slice(-1500))
              .catch(() => "");
            return `Host process exited prematurely (code=${activeChild.exitCode}, sig=${activeChild.signalCode}): ${logTail}`;
          }
          return null;
        };

        // Ensure the initial Host generation is booted and accepting local UDS requests before `prepare()` returns
        // so `warmDurationMs` measures warm contract execution rather than cold binary startup.
        const initialReadyConn = await connectLocalHostUds(home, [], 15000, {
          abortCheck: checkChildAlive,
        });
        initialReadyConn.close();

        return {
          backendMode: "product",
          binarySha256: sha256Hex(await readFile(bins.coreBinary)),
          hostBinarySha256: sha256Hex(await readFile(bins.hostBinary)),
          home,
          caseRoot,
          userHome,
          workspaceA,
          workspaceB,
          stagedCacheDir,
          supportsStagedRuntime: supportsMacosStagedRuntime,
          supportsSecondOriginUpdate,
          relay,
          caPem,
          getActiveHostProcessInfo: async () => ({
            pid: activeChild?.pid ?? null,
            executablePath: activeChild?.pid
              ? await readRunningExecutablePath(activeChild.pid, activeExecutablePath)
              : activeExecutablePath,
            expectedStagedDigest: activeSelectedDigest,
          }),
          connectLocal: (offers = []) =>
            connectLocalHostUds(home, offers, 15000, { abortCheck: checkChildAlive }),
          openLoopback: (ticket, caps) => openLoopbackWsClient(ticket, caps),
          openRelayClient: (params) =>
            openRelayNoiseClient({
              relayOrigin: relay.origin,
              caPem,
              ...params,
            }),
          async verifyNonMacosStagedRuntimeRejected() {
            if (process.platform === "darwin") return false;
            await assert.rejects(
              execFileAsync(bins.coreBinary, ["host", "stage-runtime"], {
                env: buildHostEnv(bins.coreBinary, true),
                timeout: 5000,
              }),
              /staged runtime requires macOS/,
            );
            return true;
          },
          async stopCurrentHostAndVerifyRelease(localConn, strategy = "ifIdle") {
            const stopReqId = randomUUID();
            const prevHostId = localConn.hostId;
            const prevGen = localConn.generation;
            const prevSocketPath = localConn.descriptor?.socketPath;
            const stopResult = await localConn.request(
              "host.stop",
              {
                requestId: stopReqId,
                expectedGeneration: prevGen,
                strategy,
              },
              10000,
            );
            assert.equal(stopResult.state, "completed", "host.stop must complete cleanly");
            await pollUntil(
              () => activeChild.exitCode !== null || activeChild.signalCode !== null,
              "Host process clean exit on host.stop",
              10000,
            );
            assert.equal(activeChild.exitCode, 0, "Host process must exit cleanly with code 0");

            // Verify discovery & socket teardown, offline persisted stop receipt, and lock/lease release!
            await assert.rejects(access(join(home, "host/auth-binding.json")), { code: "ENOENT" });
            if (prevSocketPath) {
              await assert.rejects(access(prevSocketPath), { code: "ENOENT" });
            }

            const opOut = await execFileAsync(
              bins.coreBinary,
              ["host", "operation", stopReqId, "--json"],
              {
                env: buildHostEnv(bins.coreBinary, false),
                timeout: 10000,
              },
            );
            const persistedOp = JSON.parse(opOut.stdout)?.operation;
            assert.ok(persistedOp, "Offline host operation stop receipt must exist");
            assert.equal(persistedOp.requestId, stopReqId);
            assert.equal(persistedOp.hostId, prevHostId);
            assert.equal(persistedOp.generation, prevGen);
            assert.equal(persistedOp.state, "completed");

            const releaseOut = await execFileAsync(
              bins.coreBinary,
              [
                "host",
                "wait-released",
                "--generation",
                prevGen,
                "--host-id",
                prevHostId,
                "--stop-request-id",
                stopReqId,
              ],
              {
                env: buildHostEnv(bins.coreBinary, false),
                timeout: 10000,
              },
            );
            const releaseProof = JSON.parse(releaseOut.stdout);
            assert.equal(releaseProof.released, true, "Original Host lock must be released");
            assert.equal(releaseProof.generation, prevGen);

            const serviceRun = JSON.parse(
              await readFile(join(home, "host/service-run.json"), "utf8"),
            );
            assert.equal(serviceRun.active, false);
            assert.equal(serviceRun.lastCleanExitHostId, prevHostId);
            assert.equal(serviceRun.lastCleanExitGeneration, prevGen);

            return { stopReqId, stopResult, persistedOp, releaseProof };
          },
          async spawnStagedSuccessorGeneration() {
            if (supportsMacosStagedRuntime && stagedV1) {
              // Commit selector for Origin 1 -> Staged v1 handover and spawn actual `.../payload/areal-core/bin/areal`!
              await writeFile(
                join(home, "runtime-selector.json"),
                JSON.stringify({
                  selection_revision: 1,
                  channels: {
                    [stagedV1.channel]: {
                      version: stagedV1.version,
                      digest: stagedV1.bundleDigest,
                    },
                  },
                }),
                { mode: 0o600 },
              );
              await spawnHostExecutable({
                hostExecPath: stagedV1.executable,
                coreBinPath: bins.isolatedTestBinary ? bins.coreBinary : stagedV1.executable,
                includeStagedCache: true,
                expectedDigest: stagedV1.bundleDigest,
              });
              return {
                stagedRuntimeExpected: true,
                expectedDigest: stagedV1.bundleDigest,
                executablePath: stagedV1.executable,
              };
            }
            // Linux non-staged distinct successor bundle path (`.../installed-v2/areal/bin/areal`).
            await spawnHostExecutable({
              hostExecPath: linuxInstalledV2Bin,
              coreBinPath: bins.isolatedTestBinary ? bins.coreBinary : linuxInstalledV2Bin,
              includeStagedCache: false,
              expectedDigest: null,
            });
            return {
              stagedRuntimeExpected: false,
              expectedDigest: null,
              executablePath: linuxInstalledV2Bin,
            };
          },
          async performStagedV1ToV2OfferPrepareApply(currentLocalConn) {
            if (!supportsSecondOriginUpdate) return null;
            const v2Bin = resolve(explicitV2TargetBin);
            const v2Version = readCoreCliVersion(v2Bin);
            const stagedV2 = await buildStagedRuntimePayloadBundle({
              cacheDir: stagedCacheDir,
              homeDir: home,
              hostExecutable: v2Bin,
              coreBinary: v2Bin,
              version: v2Version,
              salt: "staged-v2",
              commitSelector: false,
              publishOffer: true,
            });
            const prepReqId = randomUUID();
            const prepRes = await currentLocalConn.request(
              "host.update",
              {
                requestId: prepReqId,
                expectedGeneration: currentLocalConn.generation,
                action: "prepare",
                targetVersion: v2Version,
              },
              10000,
            );
            assert.equal(prepRes.state, "prepared");

            const applyReqId = randomUUID();
            const applyRes = await currentLocalConn.request(
              "host.update",
              {
                requestId: applyReqId,
                expectedGeneration: currentLocalConn.generation,
                action: "apply",
                targetVersion: v2Version,
                strategy: "ifIdle",
              },
              10000,
            );
            await pollUntil(
              () => activeChild.exitCode !== null || activeChild.signalCode !== null,
              "Host exit on host.update apply",
              10000,
            );
            assert.equal(
              activeChild.exitCode,
              0,
              "Host must exit cleanly with code 0 on host.update apply",
            );
            await assert.rejects(access(join(home, "host/auth-binding.json")), { code: "ENOENT" });
            if (applyRes?.stopRequestId) {
              const opOut = await execFileAsync(
                bins.coreBinary,
                ["host", "operation", applyRes.stopRequestId, "--json"],
                {
                  env: buildHostEnv(bins.coreBinary, false),
                  timeout: 10000,
                },
              );
              const persistedOp = JSON.parse(opOut.stdout)?.operation;
              assert.ok(persistedOp, "Offline host operation stop receipt must exist after apply");
              assert.equal(persistedOp.state, "completed");

              const releaseOut = await execFileAsync(
                bins.coreBinary,
                [
                  "host",
                  "wait-released",
                  "--generation",
                  currentLocalConn.generation,
                  "--host-id",
                  currentLocalConn.hostId,
                  "--stop-request-id",
                  applyRes.stopRequestId,
                ],
                {
                  env: buildHostEnv(bins.coreBinary, false),
                  timeout: 10000,
                },
              );
              const releaseProof = JSON.parse(releaseOut.stdout);
              assert.equal(
                releaseProof.released,
                true,
                "Original Host lock must be released after host.update apply",
              );
            }
            await spawnHostExecutable({
              hostExecPath: stagedV2.executable,
              coreBinPath: stagedV2.executable,
              includeStagedCache: true,
              expectedDigest: stagedV2.bundleDigest,
            });
            return {
              prepReqId,
              applyReqId,
              applyRes,
              expectedDigest: stagedV2.bundleDigest,
              executablePath: stagedV2.executable,
            };
          },
          close: teardownAll,
        };
      } catch (err) {
        await teardownAll();
        throw err;
      }
    },
  };
}

async function runHostLoopbackSurface(env, projectA) {
  const probes = [];
  const local = await env.connectLocal();
  try {
    // 0. Desktop `web.ticket` under `nativeDesktopV2` rejects arbitrary HTTP loopback origins with FORBIDDEN.
    const { response: forbiddenOriginResp } = await local.rawRequest("web.ticket", {
      ownerNonce: local.ownerNonce,
      origin: "http://127.0.0.1:43110",
      expectedGeneration: local.generation,
    });
    assert.ok(
      forbiddenOriginResp.error,
      "desktop web.ticket must reject http://127.0.0.1:43110 origin",
    );
    assert.equal(forbiddenOriginResp.error.code, "FORBIDDEN");
    probes.push("host.invalid_ticket_origin_forbidden");

    // 1. Verify Host Loopback WS negotiates `domainsV1` FIRST (fails closed with clear `domainsV1` error on pre-domainsV1 Host binaries).
    const rwTicket = await local.request("web.ticket", {
      ownerNonce: local.ownerNonce,
      origin: NSH_DESKTOP_ORIGIN,
      expectedGeneration: local.generation,
    });
    const ws = await env.openLoopback(rwTicket, ["gui-read-v1", "gui-write-v1", "domainsV1"]);
    let writeId1;
    try {
      if (!ws.negotiated.negotiatedCapabilities.includes("domainsV1")) {
        throw new Error("Host Loopback WS did not negotiate domainsV1 capability");
      }

      // 2. Unnegotiated `domain.*` call on Loopback WS fails closed with CAPABILITY_UNAVAILABLE.
      const unnegotiatedTicket = await local.request("web.ticket", {
        ownerNonce: local.ownerNonce,
        origin: NSH_DESKTOP_ORIGIN,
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

      // 3. Negotiated `domainsV1` happy path: echo + watch baseline-before-delta + set + receipt + get + unsubscribe.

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
      assertCanonicalDomainReceipt(receiptRes, {
        commandId: writeId1,
        domain: "_ping",
        method: "set",
        expectedTarget: "pingKey:alpha",
        expectedPayloadSha256: sha256Hex(JSON.stringify({ key: "alpha", value: "loopback-v1" })),
        expectedValue: "loopback-v1",
      });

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
      origin: NSH_DESKTOP_ORIGIN,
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
      origin: NSH_DESKTOP_ORIGIN,
      expectedGeneration: local.generation,
    });
    const dropWs = await env.openLoopback(beforeDropTicket, [
      "gui-read-v1",
      "gui-write-v1",
      "domainsV1",
    ]);
    const recoverCmdId = randomUUID();
    try {
      await dropWs.call(
        "domain._ping.set",
        { key: "recover-key", value: "survived-drop" },
        { commandId: recoverCmdId, context: { projectId: projectA } },
      );
    } finally {
      dropWs.close();
    }

    const reconnectTicket = await local.request("web.ticket", {
      ownerNonce: local.ownerNonce,
      origin: NSH_DESKTOP_ORIGIN,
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
      assertCanonicalDomainReceipt(recovered, {
        commandId: recoverCmdId,
        domain: "_ping",
        method: "set",
        expectedTarget: "pingKey:recover-key",
        expectedPayloadSha256: sha256Hex(
          JSON.stringify({ key: "recover-key", value: "survived-drop" }),
        ),
        expectedValue: "survived-drop",
      });
      probes.push("host.disconnect_receipt_recovery");
    } finally {
      recWs.close();
    }
  } finally {
    local.close();
  }

  return {
    backendMode: env.backendMode,
    status: "passed",
    executed: probes.length,
    passed: probes.length,
    failed: 0,
    skipped: 0,
    probes,
  };
}

async function configureHostRemoteRelay(local, relay) {
  const { createIdentity, identityId } = await loadRemoteRelayDeps();
  const { sourceId } = await local.request("host.shellSettings.read", {
    expectedGeneration: local.generation,
  });
  assert.ok(
    typeof sourceId === "string" && sourceId.length > 0,
    "Host host.shellSettings.read must return a non-empty sourceId",
  );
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
    return local.request(
      "remote.gateway.control",
      {
        requestId: randomUUID(),
        expectedGeneration: local.generation,
        sourceId,
        request,
      },
      15000,
    );
  };
  await control({
    operation: "enable",
    relay: relay.origin,
    code: relay.enrollmentCode(),
    confirmed: true,
  });
  await pollUntil(async () => {
    const st = await local.request("remote.gateway.state", { sourceId });
    return st.connected === true;
  }, "Host Relay connection active");
  const latest = await local.request("remote.read", {});
  return {
    sourceId,
    room: latest.config.room,
    hostPeerId: identityId(latest.config.identity),
  };
}

async function runRelayGatewaySurface(env, projectA, projectB, preconfiguredRemote = null) {
  const probes = [];
  const local = await env.connectLocal();
  try {
    const remoteMeta = preconfiguredRemote ?? (await configureHostRemoteRelay(local, env.relay));
    const control = (request) =>
      local.request(
        "remote.gateway.control",
        {
          requestId: randomUUID(),
          expectedGeneration: local.generation,
          sourceId: remoteMeta.sourceId,
          request,
        },
        15000,
      );
    const remoteAdmin = { ...remoteMeta, control };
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
      assertCanonicalDomainReceipt(receiptReply.response.result, {
        commandId: relayCmd1,
        domain: "_ping",
        method: "set",
        expectedTarget: "pingKey:relay-k",
        expectedPayloadSha256: sha256Hex(JSON.stringify({ key: "relay-k", value: "from-relay-1" })),
        expectedValue: "from-relay-1",
      });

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
      assert.ok(
        ["FORBIDDEN", "NOT_FOUND"].includes(projBSet.response.code ?? projBSet.response.error.code),
      );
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
        assertCanonicalDomainReceipt(recReceipt.response.result, {
          commandId: relayRecoverId,
          domain: "_ping",
          method: "set",
          expectedTarget: "pingKey:relay-recover",
          expectedPayloadSha256: sha256Hex(
            JSON.stringify({ key: "relay-recover", value: "persisted-across-relay-drop" }),
          ),
          expectedValue: "persisted-across-relay-drop",
        });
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
    backendMode: env.backendMode,
    status: "passed",
    executed: probes.length,
    passed: probes.length,
    failed: 0,
    skipped: 0,
    probes,
  };
}

const LEGACY_ELECTRON_CLIENT_MODULES = Object.freeze([
  "clients/gui/packages/client/src/node/host-client.ts",
  "clients/gui/packages/client/src/index.ts",
]);

/**
 * Persistent legacy Electron client child-process entrypoint (`--internal-legacy-electron-worker`).
 * Imports and drives the REAL repo Electron Main (`@areal/client/node` -> `src/node/host-client.ts`)
 * and Renderer (`@areal/client` -> `src/index.ts`) `HostClient` implementations inside ONE unchanged
 * OS PID across Host generation handovers, exercising `RendererHostClient.retry()` reconnect +
 * `session.create` -> `session.send` -> `selectSession` (`session.open`) THROUGH Host!
 */
async function runPersistentLegacyElectronWorkerLoop() {
  const nodeClientMod = await import(
    pathToFileURL(join(REPO_ROOT, LEGACY_ELECTRON_CLIENT_MODULES[0])).href
  );
  const rendererClientMod = await import(
    pathToFileURL(join(REPO_ROOT, LEGACY_ELECTRON_CLIENT_MODULES[1])).href
  );
  const NodeHostClient = nodeClientMod.HostClient;
  const RendererHostClient = rendererClientMod.HostClient;
  assert.equal(
    typeof NodeHostClient,
    "function",
    "Real Electron Main HostClient must be loaded from clients/gui/packages/client/src/node/host-client.ts",
  );
  assert.equal(
    typeof RendererHostClient,
    "function",
    "Real Electron Renderer HostClient must be loaded from clients/gui/packages/client/src/index.ts",
  );

  const WsClass = getWebSocket();
  const session = {
    sessionInstanceId: randomUUID(),
    home: null,
    nodeClient: null,
    rendererClient: null,
    hostId: null,
    lastVerifiedGeneration: null,
    lastConnectionId: null,
    connectionCount: 0,
    disconnectCount: 0,
    failNextBootstrap: false,
    lastBootstrapError: null,
    lastWebTicketRequest: null,
    lastWebTicketResult: null,
    captured: {
      helloRequest: null,
      helloResult: null,
      hostStatusResult: null,
      shellSubscribeResult: null,
      sessionCreateRequest: null,
      sessionSendRequest: null,
      sessionOpenRequest: null,
    },
  };

  // Provide the Electron renderer's DOM WebSocket global backed by repo `ws` with `Origin: areal-ui://app`
  // so `clients/gui/packages/client/src/websocket.ts` runs unmodified while passively capturing wire frames.
  class LegacyElectronRendererWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;

    constructor(url) {
      this.url = url;
      this.binaryType = "blob";
      this.onopen = null;
      this.onmessage = null;
      this.onerror = null;
      this.onclose = null;
      this._pending = new Map();
      const rawWs = new WsClass(url, { origin: LEGACY_ELECTRON_ORIGIN });
      this._rawWs = rawWs;

      rawWs.on("open", () => {
        this.onopen?.({});
      });
      rawWs.on("message", (data, isBinary) => {
        if (isBinary) {
          const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
          this.onmessage?.({
            data: buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
          });
          return;
        }
        const text = data.toString("utf8");
        try {
          const msg = JSON.parse(text);
          if (msg.id !== undefined && this._pending.has(String(msg.id))) {
            const req = this._pending.get(String(msg.id));
            this._pending.delete(String(msg.id));
            if (msg.result !== undefined) {
              if (req.method === "hello") session.captured.helloResult = msg.result;
              else if (req.method === "host.status") session.captured.hostStatusResult = msg.result;
              else if (req.method === "shell.subscribe")
                session.captured.shellSubscribeResult = msg.result;
            }
          }
        } catch {
          // Non-JSON frames are forwarded unmodified to the real Electron client parser.
        }
        this.onmessage?.({ data: text });
      });
      rawWs.on("error", (err) => {
        this.onerror?.(err);
      });
      rawWs.on("close", () => {
        session.disconnectCount += 1;
        this.onclose?.({});
      });
    }

    get readyState() {
      return this._rawWs.readyState;
    }

    send(data) {
      if (typeof data === "string") {
        try {
          const frame = JSON.parse(data);
          if (frame.id !== undefined && typeof frame.method === "string") {
            this._pending.set(String(frame.id), frame);
            if (frame.method === "hello") session.captured.helloRequest = frame;
            else if (frame.method === "session.create")
              session.captured.sessionCreateRequest = frame;
            else if (frame.method === "session.send") session.captured.sessionSendRequest = frame;
            else if (frame.method === "session.open") session.captured.sessionOpenRequest = frame;
          }
        } catch {
          // Forward unmodified.
        }
      }
      this._rawWs.send(data);
    }

    close() {
      if (this._rawWs.readyState === WsClass.CONNECTING) {
        this._rawWs.terminate();
      } else if (this._rawWs.readyState === WsClass.OPEN) {
        this._rawWs.close();
      }
    }
  }
  globalThis.WebSocket = LegacyElectronRendererWebSocket;

  async function bootstrapFromElectronMain() {
    if (session.failNextBootstrap) {
      session.failNextBootstrap = false;
      throw new Error("SIMULATED_LEGACY_ELECTRON_REATTACH_FAILURE");
    }
    const nextNodeClient = new NodeHostClient({ nativeDesktop: true });
    try {
      await nextNodeClient.connect(session.home);
      if (session.hostId === null) {
        session.hostId = nextNodeClient.hostId;
      } else {
        assert.equal(nextNodeClient.hostId, session.hostId, "Host ID must persist across handover");
      }
      const ticketParams = {
        ownerNonce: nextNodeClient.hello.ownerNonce,
        origin: LEGACY_ELECTRON_ORIGIN,
        expectedGeneration: nextNodeClient.generation,
      };
      const ticketResult = await nextNodeClient.request("web.ticket", ticketParams);
      session.nodeClient?.close();
      session.nodeClient = nextNodeClient;
      session.lastWebTicketRequest = {
        version: 1,
        id: randomUUID(),
        method: "web.ticket",
        params: ticketParams,
      };
      session.lastWebTicketResult = ticketResult;
      session.lastBootstrapError = null;
      return ticketResult;
    } catch (err) {
      session.lastBootstrapError = err?.message ?? String(err);
      nextNodeClient.close();
      throw err;
    }
  }

  function ensureRendererClientCreated() {
    if (!session.rendererClient) {
      session.rendererClient = new RendererHostClient({
        origin: LEGACY_ELECTRON_ORIGIN,
        writes: true,
        bootstrap: () => bootstrapFromElectronMain(),
      });
    }
    return session.rendererClient;
  }

  async function waitForRendererReady({ requireGenerationChange = false } = {}) {
    const client = ensureRendererClientCreated();
    const prevGen = session.lastVerifiedGeneration;
    const snap = client.snapshot();
    const alreadyReadyForTarget =
      snap.connection === "ready" &&
      client.readsSnapshot().shell.state === "fresh" &&
      (!requireGenerationChange || snap.identity.hostGeneration !== prevGen);

    if (!alreadyReadyForTarget) {
      void client.retry();
    }

    try {
      await pollUntil(
        () => {
          const curSnap = client.snapshot();
          const reads = client.readsSnapshot();
          if (curSnap.connection !== "ready" || reads.shell.state !== "fresh") return false;
          if (requireGenerationChange && curSnap.identity.hostGeneration === prevGen) return false;
          return Boolean(
            session.lastWebTicketResult &&
            session.captured.helloRequest &&
            session.captured.helloResult &&
            session.captured.hostStatusResult &&
            session.captured.shellSubscribeResult &&
            session.captured.helloResult.generation === curSnap.identity.hostGeneration,
          );
        },
        requireGenerationChange
          ? "Real Electron RendererHostClient reconnected to successor Host generation"
          : "Real Electron RendererHostClient initial handshake and shell.subscribe",
        12000,
        25,
      );
    } catch (err) {
      const snap = client.snapshot();
      const reads = client.readsSnapshot();
      throw new Error(
        `${err?.message ?? err} (conn=${snap.connection}, shell=${reads.shell.state}, lastBootstrapError=${session.lastBootstrapError})`,
      );
    }

    const readySnap = client.snapshot();
    const reads = client.readsSnapshot();
    assert.equal(
      session.captured.helloResult.negotiatedCapabilities.includes("domainsV1"),
      false,
      "Legacy Electron session must never negotiate domainsV1",
    );
    if (readySnap.identity.connectionId !== session.lastConnectionId) {
      session.connectionCount += 1;
      session.lastConnectionId = readySnap.identity.connectionId;
    }
    session.lastVerifiedGeneration = readySnap.identity.hostGeneration;

    return {
      pid: process.pid,
      sessionInstanceId: session.sessionInstanceId,
      realElectronClientModuleLoaded: true,
      electronClientModules: [...LEGACY_ELECTRON_CLIENT_MODULES],
      hostId: readySnap.identity.hostId,
      generation: readySnap.identity.hostGeneration,
      connectionCount: session.connectionCount,
      disconnectCount: session.disconnectCount,
      shellSubscriptionId: reads.shell.value.subscriptionId,
      exchanges: {
        webTicketRequest: session.lastWebTicketRequest,
        webTicketResult: session.lastWebTicketResult,
        helloRequest: session.captured.helloRequest,
        helloResult: session.captured.helloResult,
        hostStatusResult: session.captured.hostStatusResult,
        shellSubscribeResult: session.captured.shellSubscribeResult,
      },
    };
  }

  const rl = createInterface({ input: process.stdin });
  for await (const line of rl) {
    if (!line.trim()) continue;
    const cmd = JSON.parse(line);
    try {
      if (cmd.op === "connect_initial") {
        session.home = cmd.home;
        const info = await waitForRendererReady({ requireGenerationChange: false });
        process.stdout.write(JSON.stringify({ id: cmd.id, ok: true, result: info }) + "\n");
      } else if (cmd.op === "reattach_only") {
        await pollUntil(
          () => session.disconnectCount >= cmd.minDisconnects,
          "Legacy Electron WS observed Host handover close",
          4000,
        );
        if (cmd.simulateReattachFailure) {
          session.failNextBootstrap = true;
          throw new Error("SIMULATED_LEGACY_ELECTRON_REATTACH_FAILURE");
        }
        const info = await waitForRendererReady({ requireGenerationChange: true });
        process.stdout.write(JSON.stringify({ id: cmd.id, ok: true, result: info }) + "\n");
      } else if (cmd.op === "reattach_and_execute_turn") {
        await pollUntil(
          () => session.disconnectCount >= cmd.minDisconnects,
          "Legacy Electron WS observed Host handover close",
          4000,
        );
        if (cmd.simulateReattachFailure) {
          session.failNextBootstrap = true;
          throw new Error("SIMULATED_LEGACY_ELECTRON_REATTACH_FAILURE");
        }
        const reattached = await waitForRendererReady({ requireGenerationChange: true });
        const client = session.rendererClient;
        assert.ok(
          client && session.nodeClient,
          "Persistent Electron Main & Renderer clients must be active",
        );

        // Ensure project via real Electron Main UDS `HostClient` so Host manages Core service lifecycle.
        const ensured = await session.nodeClient.request("project.ensure", {
          requestId: randomUUID(),
          expectedGeneration: session.nodeClient.generation,
          projectId: cmd.projectId,
          launchInputs: cmd.launchInputs,
        });
        const ensuredServiceGeneration =
          ensured?.service?.generation ?? ensured?.service?.identity?.generation;
        assert.equal(
          typeof ensuredServiceGeneration,
          "string",
          "Host project.ensure must return serviceGeneration",
        );

        // Refresh shell via real Electron Renderer `HostClient.refreshShell()` so `#commandContext` sees ready project.
        const readyProject = await pollUntil(
          async () => {
            const shell = await client.refreshShell();
            const proj = shell?.snapshot?.projects?.find((p) => p.projectId === cmd.projectId);
            return proj?.state === "ready" && typeof proj.serviceGeneration === "string"
              ? proj
              : null;
          },
          "Real Electron RendererHostClient shell observes ready project",
          10000,
          50,
        );
        const serviceGeneration = readyProject.serviceGeneration;

        // 1. Create thread THROUGH real Electron Renderer `HostClient.command("session.create", ...)`!
        session.captured.sessionCreateRequest = null;
        const createCmdId = randomUUID();
        const createResp = await client.command("session.create", cmd.projectId, {}, createCmdId);
        assert.equal(
          createResp?.admissionState,
          "accepted",
          `Host session.create failed: ${JSON.stringify(createResp)}`,
        );
        const threadId = createResp?.threadId;
        assert.equal(typeof threadId, "string", "session.create must return threadId");
        const rawCreateReq = session.captured.sessionCreateRequest;
        assert.ok(rawCreateReq, "Real Electron client must have sent session.create frame");

        // 2. Dispatch turn THROUGH real Electron Renderer `HostClient.command("session.send", ...)`!
        session.captured.sessionSendRequest = null;
        const sendCmdId = randomUUID();
        const sendResp = await client.command(
          "session.send",
          cmd.projectId,
          {
            creationCommandId: createCmdId,
            text: "Verify unchanged-PID legacy Electron reattach turn.",
          },
          sendCmdId,
        );
        assert.equal(
          sendResp?.admissionState,
          "accepted",
          `Host session.send failed: ${JSON.stringify(sendResp)}`,
        );
        const turnId = sendResp?.turnId ?? null;
        const rawSendReq = session.captured.sessionSendRequest;
        assert.ok(rawSendReq, "Real Electron client must have sent session.send frame");

        // 3. Observe turn completion THROUGH real Electron Renderer `HostClient.selectSession(...)`!
        session.captured.sessionOpenRequest = null;
        await client.selectSession({
          projectId: cmd.projectId,
          threadId,
          mode: "live",
        });
        const completedTurn = await pollUntil(
          async () => {
            const sessRead = client.readsSnapshot().session;
            if (sessRead.state === "fresh") {
              const threadSnap = sessRead.value?.snapshot?.thread ?? sessRead.value?.snapshot ?? {};
              const turns = Array.isArray(threadSnap.turns) ? threadSnap.turns : [];
              const match = turnId
                ? turns.find((t) => t.id === turnId)
                : turns.find((t) => t.status === "completed");
              if (match?.status === "completed") {
                return { turn: match, serialized: JSON.stringify(match) };
              }
            }
            return null;
          },
          "completed turn observed via Real Electron RendererHostClient selectSession",
          12000,
          40,
        );
        const capturedOpenReq = session.captured.sessionOpenRequest;
        assert.ok(capturedOpenReq, "Real Electron client must have sent session.open frame");

        process.stdout.write(
          JSON.stringify({
            id: cmd.id,
            ok: true,
            result: {
              ...reattached,
              threadId,
              turnId: completedTurn.turn.id ?? turnId,
              turnStatus: "completed",
              containsExpectedOutput: completedTurn.serialized.includes("ELECTRON_COEXISTENCE_OK"),
              turnExchanges: {
                sessionCreateRequest: {
                  id: rawCreateReq.id,
                  method: "session.create",
                  params: rawCreateReq.params,
                  commandId: createCmdId,
                  context: { projectId: cmd.projectId, serviceGeneration },
                },
                sessionSendRequest: {
                  id: rawSendReq.id,
                  method: "session.send",
                  params: rawSendReq.params,
                  commandId: sendCmdId,
                  context: { projectId: cmd.projectId, serviceGeneration },
                },
                sessionOpenRequest: capturedOpenReq,
              },
            },
          }) + "\n",
        );
      } else if (cmd.op === "shutdown") {
        session.rendererClient?.close();
        session.nodeClient?.close();
        process.stdout.write(
          JSON.stringify({ id: cmd.id, ok: true, result: { closed: true } }) + "\n",
        );
        break;
      } else {
        throw new Error(`Unknown worker op: ${cmd.op}`);
      }
    } catch (err) {
      process.stdout.write(
        JSON.stringify({
          id: cmd.id,
          ok: false,
          error: err?.message ?? String(err),
        }) + "\n",
      );
    }
  }
  session.rendererClient?.close();
  session.nodeClient?.close();
  rl.close();
  process.stdin.destroy();
}

async function spawnPersistentLegacyElectronClient({
  execPath = process.execPath,
  args = [
    "--experimental-transform-types",
    "--no-warnings=ExperimentalWarning",
    SCRIPT_PATH,
    "--internal-legacy-electron-worker",
  ],
} = {}) {
  let child = null;
  try {
    child = spawn(execPath, args, {
      stdio: ["pipe", "pipe", "pipe"],
    });
    await withDeadline(once(child, "spawn"), 10000, "spawn legacy Electron worker");
  } catch (err) {
    try {
      child?.kill("SIGKILL");
    } catch {}
    child?.stdin?.destroy();
    child?.stdout?.destroy();
    child?.stderr?.destroy();
    child?.unref?.();
    throw err;
  }
  const rl = createInterface({ input: child.stdout });
  const pending = new Map();
  let stderrBuf = "";
  child.stderr.on("data", (chunk) => {
    stderrBuf += chunk.toString("utf8");
  });
  rl.on("line", (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.id && pending.has(msg.id)) {
      const { resolve: res, reject: rej } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.ok) res(msg.result);
      else rej(new Error(msg.error));
    }
  });
  child.on("exit", (code, sig) => {
    for (const { reject: rej } of pending.values()) {
      rej(
        new Error(
          `Persistent legacy Electron client process exited unexpectedly (code=${code}, sig=${sig}): ${stderrBuf}`,
        ),
      );
    }
    pending.clear();
  });

  const sendOp = (op, payload = {}, timeoutMs = 15000) => {
    const id = randomUUID();
    const p = new Promise((res, rej) => pending.set(id, { resolve: res, reject: rej }));
    child.stdin.write(JSON.stringify({ id, op, ...payload }) + "\n");
    return withDeadline(p, timeoutMs, `legacy Electron worker ${op}`);
  };

  return {
    pid: child.pid,
    isAlive: () => child.exitCode === null && child.signalCode === null,
    sendOp,
    async close() {
      try {
        if (child.exitCode === null && child.signalCode === null) {
          await sendOp("shutdown", {}, 3000).catch(() => {});
          await pollUntil(
            () => child.exitCode !== null || child.signalCode !== null,
            "legacy Electron worker clean exit",
            2000,
          ).catch(async () => {
            try {
              child.kill("SIGTERM");
            } catch {}
            await pollUntil(
              () => child.exitCode !== null || child.signalCode !== null,
              "legacy Electron worker SIGTERM exit",
              1500,
            ).catch(() => {
              try {
                child.kill("SIGKILL");
              } catch {}
            });
          });
        }
      } finally {
        rl.close();
        child.stdin?.destroy();
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.unref?.();
      }
    },
  };
}

export async function runLegacyElectronCoexistenceSurface(
  env,
  conformance,
  projectA,
  options = {},
) {
  const probes = [];
  const respondToSessionName = await getRespondToSessionName();
  let modelCompletionHits = 0;
  let modelServer = null;
  let electronWorker = null;
  let initialWorkerPid = null;
  let realElectronClientModuleLoaded = false;
  let electronClientModules = [];
  let origin1Executed = false;
  let origin1StagedRuntimeVerified = false;
  let origin2Executed = false;

  try {
    // Mock SSE chat-completions server for live turn smoke after unchanged-PID Host handover.
    modelServer = createHttpServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      const parsed = JSON.parse(body);
      if (respondToSessionName(parsed, res)) return;
      modelCompletionHits += 1;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(
        'data: {"choices":[{"index":0,"delta":{"content":"ELECTRON_COEXISTENCE_OK"},"finish_reason":null}]}\n\n' +
          'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n' +
          "data: [DONE]\n\n",
      );
    });
    modelServer.listen(0, "127.0.0.1");
    await withDeadline(once(modelServer, "listening"), 5000, "modelServer listening");

    electronWorker = await spawnPersistentLegacyElectronClient({
      execPath: options.legacyElectronWorkerExecPath ?? process.execPath,
      ...(options.legacyElectronWorkerArgs ? { args: options.legacyElectronWorkerArgs } : {}),
    });
    initialWorkerPid = electronWorker.pid;
    assert.notEqual(
      initialWorkerPid,
      process.pid,
      "Persistent legacy Electron client must run in its own dedicated child process",
    );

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

    const assertHandshakeExchangesConform = (ex) => {
      conformance.assertConforms(
        conformance.methodRef("local", "web.ticket", "request"),
        ex.webTicketRequest,
      );
      conformance.assertConforms(
        conformance.methodRef("local", "web.ticket", "result"),
        ex.webTicketResult,
      );
      conformance.assertConforms(
        conformance.methodRef("loopback", "hello", "request"),
        ex.helloRequest,
      );
      conformance.assertConforms(
        conformance.methodRef("loopback", "hello", "result"),
        ex.helloResult,
      );
      conformance.assertConforms(
        conformance.methodRef("loopback", "host.status", "result"),
        ex.hostStatusResult,
      );
      conformance.assertConforms(
        conformance.methodRef("loopback", "shell.subscribe", "result"),
        ex.shellSubscribeResult,
      );
    };

    // 1. Live legacy Electron 182-RPC handshake (without `domainsV1`) inside persistent client process.
    let gen1Local = null;
    let gen1ProcInfo;
    let initialHostId;
    let gen1;
    let persistentSessionId;
    try {
      gen1Local = await env.connectLocal(["runtimeMetadataV1"]);
      gen1ProcInfo = await env.getActiveHostProcessInfo();
      initialHostId = gen1Local.hostId;
      gen1 = gen1Local.generation;
      assert.notEqual(
        gen1Local.hello.stagedRuntime,
        true,
        "Origin 1 starting Host must begin in un-staged layout",
      );

      const initialClientState = await electronWorker.sendOp("connect_initial", {
        home: env.home,
      });
      assertHandshakeExchangesConform(initialClientState.exchanges);
      assert.equal(initialClientState.pid, initialWorkerPid);
      assert.equal(initialClientState.hostId, initialHostId);
      assert.equal(initialClientState.generation, gen1);
      assert.equal(
        initialClientState.realElectronClientModuleLoaded,
        true,
        "Legacy Electron worker must load the real repo @areal/client implementation",
      );
      realElectronClientModuleLoaded = true;
      electronClientModules = Array.isArray(initialClientState.electronClientModules)
        ? initialClientState.electronClientModules
        : [];
      persistentSessionId = initialClientState.sessionInstanceId;
      probes.push("electron.legacy_182_rpc_handshake");

      // 2. Origin 1 Handover: un-staged app-bundled Host -> staged successor binary + stop receipt & lock release.
      await env.stopCurrentHostAndVerifyRelease(gen1Local, "ifIdle");
    } finally {
      gen1Local?.close();
    }
    assert.equal(
      electronWorker.isAlive(),
      true,
      "Persistent legacy Electron client process must survive Host stop",
    );

    const stagedGen2 = await env.spawnStagedSuccessorGeneration();
    const gen2Local = await env.connectLocal(["runtimeMetadataV1"]);
    let currentLocal = gen2Local;
    let expectedMinDisconnects = 1;
    try {
      const gen2ProcInfo = await env.getActiveHostProcessInfo();
      assert.equal(gen2Local.hostId, initialHostId, "Host ID persists across generation handover");
      assert.notEqual(gen2Local.generation, gen1, "Successor Host mints a fresh generation");
      assert.notEqual(
        gen2ProcInfo.executablePath,
        gen1ProcInfo.executablePath,
        "Successor Host must be spawned from distinct staged executable path, not initial binary",
      );
      origin1Executed = true;
      if (stagedGen2.stagedRuntimeExpected) {
        assert.ok(
          gen2ProcInfo.executablePath.endsWith("/payload/areal-core/bin/areal"),
          `Staged Host current_exe must end with payload/areal-core/bin/areal (got ${gen2ProcInfo.executablePath})`,
        );
        assert.equal(
          gen2Local.hello.stagedRuntime,
          true,
          "Staged successor Host must activate staged_runtime (ACTIVE)",
        );
        assert.equal(
          gen2Local.hello.bundleDigest,
          stagedGen2.expectedDigest,
          "Staged successor Host ACTIVE bundleDigest must match selected runtime-selector digest",
        );
        origin1StagedRuntimeVerified = true;
      } else if (typeof env.verifyNonMacosStagedRuntimeRejected === "function") {
        await env.verifyNonMacosStagedRuntimeRejected();
      }
      probes.push("electron.origin1_unstaged_to_staged_handover");

      // 3. Origin 2 Handover (already-staged v1 -> staged v2 via `offer -> prepare -> apply`) when supported!
      if (env.supportsSecondOriginUpdate) {
        const reattachMid = await electronWorker.sendOp("reattach_only", {
          minDisconnects: expectedMinDisconnects,
        });
        assertHandshakeExchangesConform(reattachMid.exchanges);
        assert.equal(reattachMid.pid, initialWorkerPid);
        assert.equal(reattachMid.sessionInstanceId, persistentSessionId);
        assert.equal(reattachMid.generation, gen2Local.generation);
        expectedMinDisconnects += 1;

        const gen2Id = gen2Local.generation;
        const v2Outcome = await env.performStagedV1ToV2OfferPrepareApply(gen2Local);
        assert.ok(v2Outcome, "Second-origin staged v1 -> v2 offer/prepare/apply must execute");
        gen2Local.close();

        const gen3Local = await env.connectLocal(["runtimeMetadataV1"]);
        currentLocal = gen3Local;
        const gen3ProcInfo = await env.getActiveHostProcessInfo();
        assert.equal(gen3Local.hostId, initialHostId);
        assert.notEqual(gen3Local.generation, gen2Id);
        assert.ok(gen3ProcInfo.executablePath.endsWith("/payload/areal-core/bin/areal"));
        assert.equal(gen3Local.hello.stagedRuntime, true);
        assert.equal(gen3Local.hello.bundleDigest, v2Outcome.expectedDigest);
        assert.notEqual(v2Outcome.expectedDigest, stagedGen2.expectedDigest);
        origin2Executed = true;
        probes.push("electron.origin2_staged_v1_to_v2_offer_prepare_apply");
      }

      // 4. Persistent legacy Electron client process reattaches and executes completed turn THROUGH HOST!
      const dataDir = join(env.home, "projects", sha256Hex(projectA), "state");
      const scratchDir = join(env.caseRoot, "scratch-a");
      await mkdir(dataDir, { recursive: true, mode: 0o700 });
      await mkdir(scratchDir, { recursive: true, mode: 0o700 });

      const turnOutcome = await electronWorker.sendOp("reattach_and_execute_turn", {
        minDisconnects: expectedMinDisconnects,
        simulateReattachFailure: options.simulateLegacyReattachFailure === true,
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

      assertHandshakeExchangesConform(turnOutcome.exchanges);
      conformance.assertConforms(
        conformance.methodRef("remote", "session.create", "request"),
        turnOutcome.turnExchanges.sessionCreateRequest,
      );
      conformance.assertConforms(
        conformance.methodRef("remote", "session.send", "request"),
        turnOutcome.turnExchanges.sessionSendRequest,
      );
      conformance.assertConforms(
        conformance.methodRef("loopback", "session.open", "request"),
        turnOutcome.turnExchanges.sessionOpenRequest,
      );
      assert.equal(
        turnOutcome.pid,
        initialWorkerPid,
        "Persistent legacy Electron client OS PID must remain unchanged through turn completion",
      );
      assert.equal(
        turnOutcome.sessionInstanceId,
        persistentSessionId,
        "Persistent legacy Electron client session instance must remain unchanged",
      );
      assert.equal(turnOutcome.realElectronClientModuleLoaded, true);
      assert.equal(turnOutcome.generation, currentLocal.generation);
      assert.equal(turnOutcome.turnStatus, "completed");
      assert.equal(
        turnOutcome.containsExpectedOutput,
        true,
        "Completed turn observed via Host session.open must contain model output",
      );
      assert.ok(modelCompletionHits >= 1, "Model fixture must be invoked by Core turn execution");
      probes.push("electron.persistent_client_reattach_and_host_turn_smoke");
    } finally {
      currentLocal.close();
    }
  } finally {
    if (electronWorker) {
      await electronWorker.close().catch(() => {});
    }
    if (modelServer) {
      try {
        modelServer.closeAllConnections?.();
      } catch {}
      if (modelServer.listening) {
        await withDeadline(
          new Promise((r) => modelServer.close(r)),
          5000,
          "modelServer close",
        ).catch(() => {});
      }
      modelServer.unref?.();
    }
  }

  const unverifiedOrigins = [];
  if (!realElectronClientModuleLoaded) {
    unverifiedOrigins.push("real_electron_client_module");
  }
  if (!origin1StagedRuntimeVerified) {
    unverifiedOrigins.push("origin1_staged_runtime_activation");
  }
  if (!origin2Executed) {
    unverifiedOrigins.push("origin2_staged_v1_to_v2_offer_prepare_apply");
  }
  const fullProductEvidence =
    env.backendMode === "product" &&
    realElectronClientModuleLoaded &&
    origin1Executed &&
    origin1StagedRuntimeVerified &&
    origin2Executed;
  const surfaceBackendMode =
    env.backendMode !== "product"
      ? env.backendMode
      : fullProductEvidence
        ? "product"
        : "protocol_smoke";

  return {
    backendMode: surfaceBackendMode,
    clientPid: initialWorkerPid,
    realElectronClientModuleLoaded,
    electronClientModules,
    origin1Executed,
    origin1StagedRuntimeVerified,
    origin2Executed,
    unverifiedOrigins,
    status: "passed",
    executed: probes.length,
    passed: probes.length,
    failed: 0,
    skipped: unverifiedOrigins.length,
    probes,
  };
}

function buildLoopbackSlotTransportAdapter(wsClient) {
  const openSubs = new Set();
  const handlers = new Map();
  const pendingUnsubscribes = new Set();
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
    unsubscribe(subscriptionId) {
      handlers.delete(subscriptionId);
      openSubs.delete(subscriptionId);
      const pending = wsClient
        .call("domain.unsubscribe", { subscriptionId })
        .finally(() => pendingUnsubscribes.delete(pending));
      pendingUnsubscribes.add(pending);
      return pending;
    },
    async flushPending() {
      await Promise.allSettled([...pendingUnsubscribes]);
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

  const conformance = verifyFrozenLegacyProtocolSchema(repoRoot, {
    baseRef: options.baseRef ?? null,
  });
  const backend = options.backend ?? createRealHostBackend({ repoRoot, ...options });
  const backendMode = backend.backendMode === "product" ? "product" : "reference_fixture";
  const env = await backend.prepare();
  env.backendMode = backendMode;
  let warmStarted = performance.now();
  let warmDurationMs = 0;
  const surfacesReport = {};

  try {
    const localSetup = await env.connectLocal();
    const projectA = "domain-proj-a";
    const projectB = "domain-proj-b";
    let preconfiguredRemote = null;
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
      if (selectedSurfaces.includes("relay")) {
        preconfiguredRemote = await configureHostRemoteRelay(localSetup, env.relay);
      }
    } finally {
      localSetup.close();
    }

    warmStarted = performance.now();

    if (selectedSurfaces.includes("host")) {
      surfacesReport.host = await runHostLoopbackSurface(env, projectA);
    }
    if (selectedSurfaces.includes("relay")) {
      surfacesReport.relay = await runRelayGatewaySurface(
        env,
        projectA,
        projectB,
        preconfiguredRemote,
      );
    }
    if (selectedSurfaces.includes("nsh_slot")) {
      const slotLocal = await env.connectLocal();
      let slotWs = null;
      let slotTransport = null;
      try {
        const ticket = await slotLocal.request("web.ticket", {
          ownerNonce: slotLocal.ownerNonce,
          origin: NSH_DESKTOP_ORIGIN,
          expectedGeneration: slotLocal.generation,
        });
        slotWs = await env.openLoopback(ticket, ["gui-read-v1", "gui-write-v1", "domainsV1"]);
        if (!slotWs.negotiated.negotiatedCapabilities.includes("domainsV1")) {
          throw new Error("Host Loopback WS did not negotiate domainsV1 for nsh_slot probe");
        }
        slotTransport = buildLoopbackSlotTransportAdapter(slotWs);
        surfacesReport.nsh_slot = await runHeadlessNshSlotProbes(slotTransport, {
          projectA,
          projectB,
          repoRoot,
          backendMode,
          productSlotModulePath: options.productSlotModulePath ?? null,
          allowReferenceSlotFixture: backendMode !== "product",
          allowUnverifiedMissingProduct: options.allowUnverifiedMissingProduct === true,
        });
      } finally {
        if (slotTransport) {
          await slotTransport.flushPending().catch(() => {});
        }
        slotWs?.close();
        slotLocal.close();
      }
    }
    if (selectedSurfaces.includes("legacy_electron")) {
      surfacesReport.legacy_electron = await runLegacyElectronCoexistenceSurface(
        env,
        conformance,
        projectA,
        {
          repoRoot,
          baseRef: options.baseRef ?? null,
          simulateLegacyReattachFailure: options.simulateLegacyReattachFailure === true,
          legacyElectronWorkerExecPath: options.legacyElectronWorkerExecPath,
          legacyElectronWorkerArgs: options.legacyElectronWorkerArgs,
        },
      );
    }
    warmDurationMs = Math.round(performance.now() - warmStarted);
  } finally {
    await env.close();
  }

  const totalDurationMs = Math.round(performance.now() - totalStarted);

  if (options.requireProductReceipt && backendMode !== "product") {
    throw new Error(`Refusing non-product backendMode=${backendMode} under --require-product`);
  }
  if (options.requireProductReceipt) {
    for (const s of selectedSurfaces) {
      const rep = surfacesReport[s];
      if (!rep || rep.backendMode !== "product") {
        const detail =
          Array.isArray(rep?.unverifiedOrigins) && rep.unverifiedOrigins.length > 0
            ? ` (unverifiedOrigins=${JSON.stringify(rep.unverifiedOrigins)}, skipped=${rep.skipped})`
            : "";
        throw new Error(
          `Surface ${s} emitted non-product backendMode=${rep?.backendMode}${detail}`,
        );
      }
    }
  }

  // Fail closed if any selected surface has 0 executed probes, failures, or unexpected skipped probes.
  // Protocol-smoke surfaces may report honest skipped unverified origins ONLY when --require-product is NOT set.
  for (const s of selectedSurfaces) {
    const rep = surfacesReport[s];
    const allowProtocolSmokeSkipped =
      !options.requireProductReceipt && rep?.backendMode === "protocol_smoke";
    if (
      !rep ||
      rep.status !== "passed" ||
      !Number.isInteger(rep.executed) ||
      rep.executed < 1 ||
      rep.passed !== rep.executed ||
      rep.failed !== 0 ||
      (!allowProtocolSmokeSkipped && rep.skipped !== 0)
    ) {
      throw new Error(`Surface ${s} failed non-empty probe invariant: ${JSON.stringify(rep)}`);
    }
  }

  if (options.enforceBudgetMs && warmDurationMs > options.enforceBudgetMs) {
    throw new Error(
      `Domain contract harness warm duration ${warmDurationMs}ms exceeded ${options.enforceBudgetMs}ms budget`,
    );
  }

  const effectiveTopBackendMode = selectedSurfaces.every(
    (s) => surfacesReport[s]?.backendMode === "product",
  )
    ? backendMode
    : backendMode === "product" &&
        selectedSurfaces.every((s) =>
          ["product", "protocol_smoke"].includes(surfacesReport[s]?.backendMode),
        )
      ? "protocol_smoke"
      : "reference_fixture";

  const receipt = {
    schemaVersion: 1,
    backendMode: effectiveTopBackendMode,
    status: "passed",
    headSha: gitIdentity.headSha,
    baseSha: gitIdentity.baseSha,
    treeSha: gitIdentity.treeSha,
    worktreeDirty: gitIdentity.worktreeDirty,
    binarySha256: env.binarySha256,
    clientPid: surfacesReport.legacy_electron?.clientPid ?? process.pid,
    legacyProtocolRpcCounts: conformance.counts,
    legacyProtocolTableSha256: conformance.tableDigest,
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
    requireProductReceipt: false,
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
    } else if (arg === "--require-product") {
      opts.requireProductReceipt = true;
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }
  return opts;
}

if (process.argv[1] && resolve(process.argv[1]) === SCRIPT_PATH) {
  if (process.argv[2] === "--internal-legacy-electron-worker") {
    await runPersistentLegacyElectronWorkerLoop();
  } else {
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
}
