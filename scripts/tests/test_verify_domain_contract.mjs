import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import {
  access,
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { connect as connectNet, createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  ALLOWED_DESKTOP_TICKET_ORIGINS,
  ALL_SURFACES,
  EXPECTED_LEGACY_RPC_COUNTS,
  LEGACY_ELECTRON_ORIGIN,
  NSH_DESKTOP_ORIGIN,
  buildStagedRuntimePayloadBundle,
  createRealHostBackend,
  discoverProductNshSlotModule,
  parseCliArgs,
  runDomainContractHarness,
  runHeadlessNshSlotProbes,
  runLegacyElectronCoexistenceSurface,
  startInProcessRelayServer,
  verifyFrozenLegacyProtocolSchema,
  verifyStaticRustForbiddenHelpers,
} from "../verify-domain-contract.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const CLASSIFIER_PY = join(REPO_ROOT, "scripts/classify-fast-lane.py");

const sha256Hex = (value) => createHash("sha256").update(value).digest("hex");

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

const { byteChannel, createIdentity, identityId, secureChannel } = await import(
  pathToFileURL(join(REPO_ROOT, "clients/gui/packages/remote/src/channel.mjs")).href
);
const { createRemoteWire } = await import(
  pathToFileURL(join(REPO_ROOT, "clients/gui/packages/remote/src/wire.mjs")).href
);
const { decodeRelayData, encodeRelayData } = await import(
  pathToFileURL(join(REPO_ROOT, "clients/gui/packages/remote/src/relay-codec.mjs")).href
);
const { secret: relaySecret, hash: relayHash } = await import(
  pathToFileURL(join(REPO_ROOT, "services/remote-relay/src/store.mjs")).href
);

/**
 * Reference `domainsV1` + Local UDS + Loopback WS + Real `services/remote-relay` Noise E2EE backend.
 * Stamps `backendMode: "reference_fixture"` (never accepted by `classify-fast-lane.py` as product evidence)
 * while enforcing the exact same desktop origin allowlist, Loopback WS conversation RPCs, and two-origin
 * `payload/areal-core/bin/areal` staged runtime handover contract as `areal-host`.
 */
function createReferenceDomainsBackend({
  breakConflict = false,
  badReceiptTargetObject = false,
  relayConnectPollsBeforeReady = 0,
  backendMode = "reference_fixture",
  supportsStagedRuntime = true,
  supportsSecondOriginUpdate = true,
} = {}) {
  return {
    kind: "reference-fixture",
    backendMode,
    async prepare() {
      const caseRoot = await realpath(await mkdtemp(join(tmpdir(), "areal-domain-ref-")));
      let tlsDir = null;
      let relay = null;
      let wsHttpServer = null;
      let wss = null;
      let udsServer = null;
      const udsSockets = new Set();
      const relayHostSockets = new Set();

      const closeAll = async () => {
        try {
          for (const s of relayHostSockets) s.terminate();
          relayHostSockets.clear();
          if (wss) {
            for (const c of wss.clients) c.terminate();
            await withDeadline(new Promise((r) => wss.close(r)), 5000, "ref wss close").catch(
              () => {},
            );
          }
          if (wsHttpServer) {
            wsHttpServer.closeAllConnections();
            await withDeadline(
              new Promise((r) => wsHttpServer.close(r)),
              5000,
              "ref wsHttpServer close",
            ).catch(() => {});
            wsHttpServer.unref?.();
          }
          for (const s of udsSockets) s.destroy();
          udsSockets.clear();
          if (udsServer?.listening) {
            await withDeadline(
              new Promise((r) => udsServer.close(r)),
              5000,
              "ref udsServer close",
            ).catch(() => {});
            udsServer.unref?.();
          }
        } finally {
          if (relay) await relay.close().catch(() => {});
          if (tlsDir) await rm(tlsDir, { recursive: true, force: true }).catch(() => {});
          await rm(caseRoot, { recursive: true, force: true }).catch(() => {});
        }
      };

      try {
        const home = join(caseRoot, "registry");
        const userHome = join(caseRoot, "user");
        const workspaceA = join(caseRoot, "ws-a");
        const workspaceB = join(caseRoot, "ws-b");
        const stagedCacheDir = join(caseRoot, "staged-cache");
        const appBundledBinDir = join(caseRoot, "AReaL.app/Contents/Resources/areal-core/bin");
        for (const dir of [
          join(home, "host/operations"),
          userHome,
          workspaceA,
          workspaceB,
          stagedCacheDir,
          appBundledBinDir,
        ]) {
          await mkdir(dir, { recursive: true, mode: 0o700 });
        }
        await chmod(home, 0o700);
        await chmod(join(home, "host"), 0o700);
        await writeFile(join(home, "host.lock"), "", { mode: 0o600 });
        const lockStat = await lstat(join(home, "host.lock"));
        const syntheticCoreBin = join(appBundledBinDir, "areal");
        await writeFile(syntheticCoreBin, "#!/bin/sh\nprintf 'areal 0.1.45\\n'\n", { mode: 0o700 });
        const nonStagedSuccessorDir = join(caseRoot, "installed-v2/areal/bin");
        await mkdir(nonStagedSuccessorDir, { recursive: true, mode: 0o700 });
        const nonStagedSuccessorBin = join(nonStagedSuccessorDir, "areal");
        await writeFile(nonStagedSuccessorBin, "#!/bin/sh\nprintf 'areal 0.1.45\\n'\n", {
          mode: 0o700,
        });

        tlsDir = await mkdtemp(join(tmpdir(), "areal-ref-tls-"));
        await writeFile(
          join(tlsDir, "ca.cnf"),
          "[req]\ndistinguished_name=dn\nx509_extensions=ca\nprompt=no\n[dn]\nCN=Ref CA\n[ca]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\nsubjectKeyIdentifier=hash\n",
        );
        execFileSync(
          "openssl",
          ["ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", "ca.key"],
          { cwd: tlsDir },
        );
        execFileSync(
          "openssl",
          [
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
          ],
          { cwd: tlsDir },
        );
        execFileSync(
          "openssl",
          ["ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", "server.key"],
          { cwd: tlsDir },
        );
        execFileSync(
          "openssl",
          ["req", "-new", "-key", "server.key", "-out", "server.csr", "-subj", "/CN=localhost"],
          { cwd: tlsDir },
        );
        await writeFile(
          join(tlsDir, "ext"),
          "subjectAltName=DNS:localhost,IP:127.0.0.1\nbasicConstraints=critical,CA:FALSE\nextendedKeyUsage=serverAuth\n",
        );
        execFileSync(
          "openssl",
          [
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
            "ext",
          ],
          { cwd: tlsDir },
        );

        relay = await startInProcessRelayServer(tlsDir);
        const caPem = await readFile(relay.caFile);

        const wsMod = await import("ws");
        const WebSocket = wsMod.WebSocket ?? wsMod.default;
        const { WebSocketServer } = wsMod;

        const hostId = randomUUID();
        let generation = randomUUID();
        let executableVersion = "0.1.45";
        let activeExecutablePath = syntheticCoreBin;
        let activeBundleDigest = null;
        let preparedUpdate = null;

        const registeredProjects = new Map();
        const activeServices = new Map(); // projectId -> { serviceId, generation, modelEndpoint }
        const threadsByCreationCmd = new Map(); // creationCommandId -> threadId
        const threads = new Map(); // threadId -> { id, turns: [] }

        const pingStore = new Map();
        const journal = new Map();
        const watches = new Map();
        let watchSeq = 0;

        // Remote Relay Host state
        let remoteRevision = 0;
        let remoteOwner = null;
        let remoteConfig = null;
        let remainingConnectPolls = relayConnectPollsBeforeReady;
        let activeInvite = null;
        const pendingPeers = new Map();
        const approvedDevices = new Map();

        const schema = JSON.parse(
          await readFile(join(REPO_ROOT, "schemas/areal-host-protocol-v1.json"), "utf8"),
        );
        const baseRemoteMethods = Object.entries(schema["x-current"].remote.methods)
          .filter(([, entry]) => !entry.capability && entry.source)
          .filter(([m]) => m !== "project.models.page")
          .map(([m]) => m)
          .sort();

        function evalDomainRpc({
          principal,
          canWrite,
          allowedProjects,
          domainsNegotiated,
          frame,
          registerWatch,
        }) {
          const { method, params = {}, context, commandId } = frame;
          if (!domainsNegotiated) {
            return {
              error: { code: "CAPABILITY_UNAVAILABLE", message: "domainsV1 not negotiated" },
            };
          }
          if (method === "domain._ping.echo") {
            if (context !== undefined || commandId !== undefined) {
              return {
                error: {
                  code: "INVALID_REQUEST",
                  message: "HostScope query forbids context/commandId",
                },
              };
            }
            return { result: { message: params.message, hostGeneration: generation } };
          }
          if (method === "domain.unsubscribe") {
            watches.delete(params.subscriptionId);
            return { result: { closed: true } };
          }
          const projectId = context?.projectId;
          if (!projectId || !registeredProjects.has(projectId)) {
            return { error: { code: "NOT_FOUND", message: "unknown project" } };
          }
          if (allowedProjects && !allowedProjects.has(projectId)) {
            return {
              error: {
                code: "FORBIDDEN",
                message: "project not granted",
                submissionUnknown: false,
              },
            };
          }
          if (method === "domain._ping.get") {
            const cur = pingStore.get(`${projectId}:${params.key}`) ?? { value: null, revision: 0 };
            return { result: { key: params.key, value: cur.value, revision: cur.revision } };
          }
          if (method === "domain._ping.watch") {
            const cur = pingStore.get(`${projectId}:${params.key}`) ?? { value: null, revision: 0 };
            const subscriptionId = randomUUID();
            const baselineSeq = ++watchSeq;
            registerWatch(subscriptionId, { projectId, key: params.key });
            return {
              result: {
                subscriptionId,
                domain: "_ping",
                method: "watch",
                hostGeneration: generation,
                baselineSeq,
                snapshot: { key: params.key, value: cur.value, revision: cur.revision },
              },
            };
          }
          if (method === "domain.receipt") {
            const jKey = `${principal}:${projectId}:${params.commandId}`;
            const rec = journal.get(jKey);
            if (!rec) {
              return {
                result: {
                  commandId: params.commandId,
                  admissionState: "notFound",
                  submissionUnknown: false,
                },
              };
            }
            return {
              result: {
                commandId: params.commandId,
                admissionState: "accepted",
                submissionUnknown: false,
                domain: rec.domain,
                method: rec.method,
                target: badReceiptTargetObject ? { kind: "pingKey", key: rec.key } : rec.target,
                payloadSha256: rec.payloadDigest,
                result: rec.result,
              },
            };
          }
          if (method === "domain._ping.set") {
            if (!commandId) {
              return { error: { code: "INVALID_REQUEST", message: "Mutation requires commandId" } };
            }
            if (!canWrite) {
              return {
                error: {
                  code: "FORBIDDEN",
                  reason: "readOnly",
                  message: "readOnly session cannot execute Mutation",
                  submissionUnknown: false,
                },
              };
            }
            const payloadDigest = sha256Hex(
              JSON.stringify({ key: params.key, value: params.value }),
            );
            const jKey = `${principal}:${projectId}:${commandId}`;
            const existing = journal.get(jKey);
            if (existing) {
              if (existing.payloadDigest !== payloadDigest && !breakConflict) {
                return {
                  error: {
                    code: "CONFLICT",
                    reason: "payloadConflict",
                    commandId,
                    message: "commandId reused with different payload",
                    submissionUnknown: false,
                  },
                };
              }
              return {
                error: {
                  code: "CONFLICT",
                  reason: "rejectKnown",
                  commandId,
                  message: "duplicate commandId already admitted",
                  submissionUnknown: true,
                },
              };
            }
            const prev = pingStore.get(`${projectId}:${params.key}`) ?? {
              value: null,
              revision: 0,
            };
            const next = { key: params.key, value: params.value, revision: prev.revision + 1 };
            pingStore.set(`${projectId}:${params.key}`, {
              value: next.value,
              revision: next.revision,
            });
            journal.set(jKey, {
              domain: "_ping",
              method: "domain._ping.set",
              key: params.key,
              target: `pingKey:${params.key}`,
              payloadDigest,
              result: next,
            });
            const seq = ++watchSeq;
            for (const [subId, w] of watches.entries()) {
              if (w.projectId === projectId && w.key === params.key) {
                w.emit({
                  event: "domain.event",
                  subscriptionId: subId,
                  domain: "_ping",
                  method: "watch",
                  hostGeneration: generation,
                  seq,
                  replaceable: true,
                  payload: next,
                });
              }
            }
            return { result: next };
          }
          return { error: { code: "METHOD_NOT_FOUND", message: `Unknown method ${method}` } };
        }

        async function attachNoiseResponderToRealRelay() {
          const capability = relaySecret();
          const room = relayHash(capability);
          relay.provisionRoom(room);
          remoteConfig.room = room;
          remoteConfig.relay = relay.origin;
          remoteConfig.enabled = true;

          const wsUrl = relay.origin.replace(/^https:/, "wss:") + "/remote/socket";
          const hostWs = new WebSocket(wsUrl, { ca: caPem });
          relayHostSockets.add(hostWs);
          const channels = new Map();

          await new Promise((resolveReady, rejectReady) => {
            hostWs.once("error", rejectReady);
            hostWs.on("open", () => {
              hostWs.send(
                JSON.stringify({
                  protocol: "areal.relay.v1",
                  role: "host",
                  room,
                  capability,
                }),
              );
            });
            hostWs.on("message", (raw) => {
              const msg = JSON.parse(raw.toString("utf8"));
              if (msg.type === "ready") {
                resolveReady();
                return;
              }
              if (msg.type === "close") {
                channels.get(msg.channel)?.close();
                channels.delete(msg.channel);
                return;
              }
              if (msg.type !== "data") return;
              let ch = channels.get(msg.channel);
              if (!ch) {
                const channelId = msg.channel;
                ch = byteChannel(
                  (bytes) => {
                    if (hostWs.readyState !== 1) return;
                    for (let off = 0; off < bytes.length; off += 49152) {
                      hostWs.send(encodeRelayData(channelId, bytes.subarray(off, off + 49152)));
                    }
                  },
                  () => {},
                );
                channels.set(channelId, ch);
                void (async () => {
                  const sec = await secureChannel(ch, remoteConfig.identity, undefined);
                  const peerId = sec.peer;
                  const reader = sec.messages();
                  const first = await reader.next();
                  if (first.done) return;
                  const hello = first.value;
                  const domainsNegotiated =
                    Array.isArray(hello.capabilities) && hello.capabilities.includes("domainsV1");

                  const buildReady = () => ({
                    event: "ready",
                    apiVersion: "areal.remote.v2",
                    hostGeneration: generation,
                    methods: baseRemoteMethods,
                    ...(domainsNegotiated ? { negotiatedCapabilities: ["domainsV1"] } : {}),
                  });

                  if (!approvedDevices.has(peerId)) {
                    assert.equal(
                      hello.inviteSecret,
                      activeInvite,
                      "Relay pairing invite secret mismatch",
                    );
                    sec.send({ event: "pairing", id: peerId, verificationCode: "123456" });
                    await new Promise((res) => pendingPeers.set(peerId, { sendReady: res }));
                  }
                  sec.send(buildReady());

                  for (;;) {
                    const nxt = await reader.next();
                    if (nxt.done) break;
                    const req = nxt.value;
                    const grant = approvedDevices.get(peerId);
                    const outcome = evalDomainRpc({
                      principal: `remote:${peerId}`,
                      canWrite: grant?.preset === "Operator",
                      allowedProjects: grant?.projects ?? new Set(),
                      domainsNegotiated,
                      frame: req,
                      registerWatch: (subId, meta) => {
                        watches.set(subId, { ...meta, emit: (ev) => sec.send(ev) });
                      },
                    });
                    sec.send({ id: req.id, ...outcome });
                  }
                })().catch(() => {});
              }
              ch.receive(decodeRelayData(msg.data));
            });
          });
        }

        // Loopback WS server enforcing strict Origin check + desktop conversation RPCs through Host!
        const issuedTickets = new Map();
        wsHttpServer = createHttpServer();
        wss = new WebSocketServer({
          server: wsHttpServer,
          path: "/host/socket",
          verifyClient: ({ origin }) => ALLOWED_DESKTOP_TICKET_ORIGINS.includes(origin),
        });
        await withDeadline(
          new Promise((r) => wsHttpServer.listen(0, "127.0.0.1", r)),
          5000,
          "ref wsHttpServer listen",
        );
        const wsPort = wsHttpServer.address().port;

        wss.on("connection", (ws, upgradeReq) => {
          const upgradeOrigin = upgradeReq.headers.origin ?? "";
          let authed = false;
          let writable = false;
          let domainsNegotiated = false;
          const connId = randomUUID();

          ws.on("message", async (raw) => {
            const frame = JSON.parse(raw.toString("utf8"));
            const reply = (obj) => ws.send(JSON.stringify({ version: 1, id: frame.id, ...obj }));
            if (!authed) {
              const ticketInfo = issuedTickets.get(frame.params?.ticket);
              if (
                frame.method !== "hello" ||
                !ticketInfo ||
                ticketInfo.generation !== generation ||
                ticketInfo.origin !== upgradeOrigin
              ) {
                reply({ error: { code: "UNAUTHORIZED", message: "invalid ticket or origin" } });
                ws.close();
                return;
              }
              issuedTickets.delete(frame.params.ticket);
              authed = true;
              const caps = frame.params.capabilities ?? [];
              writable = caps.includes("gui-write-v1");
              domainsNegotiated = caps.includes("gui-read-v1") && caps.includes("domainsV1");
              const negotiatedCapabilities = caps.filter((c) =>
                [
                  "gui-read-v1",
                  "gui-write-v1",
                  "sessionOpenAutoV1",
                  "conversationTextAppendV1",
                  ...(domainsNegotiated ? ["domainsV1"] : []),
                ].includes(c),
              );
              reply({
                result: {
                  version: 1,
                  hostId,
                  generation,
                  executableVersion,
                  capabilities: [],
                  methods: ["host.status", "shell.subscribe", "session.open", "subscription.close"],
                  transport: "loopback",
                  scopes: writable ? ["observe", "submit"] : ["observe"],
                  limits: { maxFrameBytes: 1048576 },
                  negotiatedCapabilities,
                  connectionId: connId,
                  gatewayGeneration: generation,
                  ...(writable
                    ? {
                        writeMethods: ["session.create", "session.send", "command.read"],
                        writeLimits: {
                          commandTextBytes: 65536,
                          commandPendingBytes: 720896,
                          attachments: 16,
                          quotes: 8,
                          quoteUnits: 16000,
                          mcpBlocks: 32,
                          mcpBlockBytes: 65536,
                          mcpContentBytes: 524288,
                          uploadChunkBytes: 262144,
                          uploadBytes: 16777216,
                        },
                      }
                    : {}),
                },
              });
              return;
            }
            if (frame.method === "host.status") {
              reply({
                result: {
                  hostId,
                  generation,
                  state: "ready",
                  projects: [],
                  restartPending: false,
                  stopIntent: false,
                  capabilities: [],
                },
              });
              return;
            }
            if (frame.method === "shell.subscribe") {
              const projects = [...registeredProjects.values()].map((reg) => {
                const svc = activeServices.get(reg.projectId);
                return {
                  projectId: reg.projectId,
                  workspace: reg.workspace,
                  state: svc ? "ready" : "stopped",
                  projectless: false,
                  ...(svc ? { serviceGeneration: svc.generation } : {}),
                  summaries: { state: "fresh", items: [] },
                  attention: { state: "fresh", count: 0 },
                };
              });
              reply({
                result: {
                  connectionId: connId,
                  gatewayGeneration: generation,
                  subscriptionId: randomUUID(),
                  sequence: 0,
                  snapshot: { projects, navigation: [] },
                },
              });
              return;
            }
            if (frame.method === "shell.unsubscribe") {
              reply({ result: { closed: true } });
              return;
            }
            if (frame.method === "session.create") {
              if (!writable || !frame.commandId) {
                reply({ error: { code: "FORBIDDEN", message: "writable session required" } });
                return;
              }
              const svc = activeServices.get(frame.context?.projectId);
              if (!svc || frame.context?.serviceGeneration !== svc.generation) {
                reply({ error: { code: "TARGET_CHANGED", message: "serviceGeneration mismatch" } });
                return;
              }
              const threadId = randomUUID();
              threads.set(threadId, { id: threadId, turns: [] });
              threadsByCreationCmd.set(frame.commandId.toLowerCase(), threadId);
              reply({
                result: {
                  commandId: frame.commandId,
                  admissionState: "accepted",
                  submissionUnknown: false,
                  threadId,
                },
              });
              return;
            }
            if (frame.method === "session.send") {
              if (!writable || !frame.commandId) {
                reply({ error: { code: "FORBIDDEN", message: "writable session required" } });
                return;
              }
              const svc = activeServices.get(frame.context?.projectId);
              if (!svc || frame.context?.serviceGeneration !== svc.generation) {
                reply({ error: { code: "TARGET_CHANGED", message: "serviceGeneration mismatch" } });
                return;
              }
              const resolvedThreadId = frame.params?.creationCommandId
                ? threadsByCreationCmd.get(String(frame.params.creationCommandId).toLowerCase())
                : frame.params?.threadId;
              const thread = threads.get(resolvedThreadId);
              if (!thread) {
                reply({ error: { code: "NOT_FOUND", message: "unknown thread" } });
                return;
              }
              let assistantText = "";
              if (svc.modelEndpoint) {
                const resp = await fetch(svc.modelEndpoint, {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({
                    model: "fixture",
                    messages: [{ role: "user", content: frame.params?.text ?? "ping" }],
                  }),
                });
                assistantText = await resp.text();
              }
              const turnId = randomUUID();
              thread.turns.push({
                id: turnId,
                status: "completed",
                output: assistantText,
              });
              reply({
                result: {
                  commandId: frame.commandId,
                  admissionState: "accepted",
                  submissionUnknown: false,
                  threadId: resolvedThreadId,
                  turnId,
                },
              });
              return;
            }
            if (frame.method === "session.open") {
              const svc = activeServices.get(frame.context?.projectId);
              const thread = threads.get(frame.params?.threadId);
              if (!svc || !thread) {
                reply({ error: { code: "NOT_FOUND", message: "unknown session" } });
                return;
              }
              reply({
                result: {
                  connectionId: connId,
                  gatewayGeneration: generation,
                  subscriptionId: randomUUID(),
                  sequence: 0,
                  projectId: frame.context.projectId,
                  serviceGeneration: svc.generation,
                  threadId: thread.id,
                  view: "conversation",
                  snapshot: { thread },
                },
              });
              return;
            }
            if (frame.method === "subscription.close") {
              reply({ result: { closed: true } });
              return;
            }
            if (frame.method.startsWith("domain.")) {
              const outcome = evalDomainRpc({
                principal: "local-desktop",
                canWrite: writable,
                allowedProjects: null,
                domainsNegotiated,
                frame,
                registerWatch: (subId, meta) => {
                  watches.set(subId, {
                    ...meta,
                    emit: (ev) =>
                      ws.send(JSON.stringify({ version: 1, method: "domain.event", params: ev })),
                  });
                },
              });
              reply(outcome);
              return;
            }
            reply({ error: { code: "METHOD_NOT_FOUND", message: frame.method } });
          });
        });

        // Local UDS server supporting strict desktop web.ticket allowlist + two-origin staged handover.
        const socketPath = join(home, "host/host.sock");
        const authFile = join(home, "host/auth.json");

        const persistStopReceiptAndTeardown = async (requestId, strategy) => {
          const stopReceipt = {
            version: 1,
            requestId,
            method: "host.stop",
            hostId,
            generation,
            strategy,
            state: "completed",
            projects: [],
          };
          await writeFile(
            join(home, "host/operations", `${requestId}.json`),
            JSON.stringify({ digest: sha256Hex(requestId), receipt: stopReceipt, evidence: null }),
            { mode: 0o600 },
          );
          await writeFile(
            join(home, "host/service-run.json"),
            JSON.stringify({
              active: false,
              lastCleanExitHostId: hostId,
              lastCleanExitGeneration: generation,
            }),
            { mode: 0o600 },
          );
          await rm(join(home, "host/auth-binding.json"), { force: true });
          for (const c of wss.clients) c.close();
          for (const s of udsSockets) s.destroy();
          if (udsServer?.listening) await new Promise((r) => udsServer.close(r));
          await rm(socketPath, { force: true });
          return stopReceipt;
        };

        const startUdsGeneration = async () => {
          const authToken = "t".repeat(64);
          await writeFile(authFile, JSON.stringify(authToken), { mode: 0o600 });
          await rm(socketPath, { force: true });
          udsServer = createNetServer((sock) => {
            udsSockets.add(sock);
            sock.once("close", () => udsSockets.delete(sock));
            const ownerNonce = randomUUID();
            let nativeDesktopNegotiated = false;
            const rl = createInterface({ input: sock });
            rl.on("line", async (line) => {
              if (!line.trim()) return;
              const req = JSON.parse(line);
              const sendRes = (result) =>
                sock.write(`${JSON.stringify({ version: 1, id: req.id, result })}\n`);
              const sendErr = (error) =>
                sock.write(`${JSON.stringify({ version: 1, id: req.id, error })}\n`);

              if (req.method === "hello") {
                const caps = Array.isArray(req.params?.capabilities) ? req.params.capabilities : [];
                nativeDesktopNegotiated = caps.includes("nativeDesktopV2");
                const wantMeta = caps.includes("runtimeMetadataV1");
                sendRes({
                  version: 1,
                  hostId,
                  generation,
                  pid: process.pid,
                  executableVersion,
                  capabilities: ["nativeDesktopV2", ...(wantMeta ? ["runtimeMetadataV1"] : [])],
                  ownerNonce,
                  ...(wantMeta
                    ? {
                        runtimeVersion: executableVersion,
                        stagedRuntime: activeBundleDigest !== null,
                        ...(activeBundleDigest ? { bundleDigest: activeBundleDigest } : {}),
                      }
                    : {}),
                });
              } else if (req.method === "web.ticket") {
                if (req.params?.ownerNonce !== ownerNonce) {
                  sendErr({ code: "FORBIDDEN", message: "FORBIDDEN" });
                  return;
                }
                if (
                  nativeDesktopNegotiated &&
                  !ALLOWED_DESKTOP_TICKET_ORIGINS.includes(req.params?.origin)
                ) {
                  sendErr({ code: "FORBIDDEN", message: "FORBIDDEN" });
                  return;
                }
                const ticket = "w".repeat(48) + randomUUID().replace(/-/g, "").slice(0, 16);
                issuedTickets.set(ticket, { generation, origin: req.params.origin });
                sendRes({
                  version: 1,
                  hostId,
                  generation,
                  origin: req.params.origin,
                  websocketUrl: `ws://127.0.0.1:${wsPort}/host/socket`,
                  ticket,
                  expiresAt: Date.now() + 60000,
                });
              } else if (req.method === "projects.register") {
                registeredProjects.set(req.params.registration.projectId, req.params.registration);
                sendRes({ state: "completed", requestId: req.params.requestId });
              } else if (req.method === "project.ensure") {
                let modelEndpoint = null;
                const cfgPath = req.params.launchInputs?.configPath;
                if (cfgPath) {
                  const cfgText = await readFile(cfgPath, "utf8");
                  const m = /endpoint=\s*"([^"]+)"/.exec(cfgText);
                  if (m) modelEndpoint = m[1];
                }
                const svc = {
                  serviceId: randomUUID(),
                  generation: randomUUID(),
                  modelEndpoint,
                };
                activeServices.set(req.params.projectId, svc);
                sendRes({
                  project: { state: "ready" },
                  service: {
                    serviceId: svc.serviceId,
                    generation: svc.generation,
                  },
                });
              } else if (req.method === "host.shellSettings.read") {
                sendRes({
                  sourceId: hostId,
                });
              } else if (req.method === "remote.read") {
                sendRes({
                  revision: remoteRevision,
                  owner: remoteOwner,
                  sourceId: remoteOwner ? hostId : null,
                  config: remoteConfig,
                });
              } else if (req.method === "remote.replace") {
                remoteRevision += 1;
                remoteConfig = req.params.config;
                sendRes({
                  requestId: req.params.requestId,
                  sourceId: req.params.sourceId,
                  previousRevision: remoteRevision - 1,
                  revision: remoteRevision,
                  state: "completed",
                });
              } else if (req.method === "remote.gateway.handoff") {
                remoteOwner = "native";
                sendRes({
                  requestId: req.params.requestId,
                  hostId,
                  generation,
                  sourceId: req.params.sourceId,
                  revision: remoteRevision,
                  state: "completed",
                });
              } else if (req.method === "remote.gateway.state") {
                const enabled = Boolean(remoteConfig?.enabled);
                let connected = enabled;
                if (enabled && remainingConnectPolls > 0) {
                  remainingConnectPolls -= 1;
                  connected = false;
                }
                sendRes({ enabled, connected });
              } else if (req.method === "remote.gateway.control") {
                const op = req.params.request;
                if (op.operation === "enable") {
                  await attachNoiseResponderToRealRelay();
                  sendRes({ state: "completed" });
                } else if (op.operation === "pair") {
                  activeInvite = "i".repeat(43);
                  sendRes({
                    payload: `${relay.origin}/#host=${identityId(remoteConfig.identity)}&room=${remoteConfig.room}&invite=${activeInvite}`,
                  });
                } else if (op.operation === "approve") {
                  approvedDevices.set(op.id, {
                    projects: new Set(op.projects),
                    preset: op.preset,
                  });
                  pendingPeers.get(op.id)?.sendReady();
                  pendingPeers.delete(op.id);
                  sendRes({ state: "completed" });
                }
              } else if (req.method === "host.stop") {
                sendRes({
                  requestId: req.params.requestId,
                  hostId,
                  generation,
                  state: "completed",
                });
              } else if (req.method === "host.update") {
                if (req.params.action === "prepare") {
                  assert.ok(
                    activeBundleDigest,
                    "staged v1 -> v2 prepare requires active staged v1",
                  );
                  const offerPath = join(
                    home,
                    `runtime-offer-stable-${req.params.targetVersion}.json`,
                  );
                  const offered = JSON.parse(await readFile(offerPath, "utf8"));
                  preparedUpdate = {
                    prepareRequestId: req.params.requestId,
                    targetVersion: req.params.targetVersion,
                    digest: offered.digest,
                  };
                  sendRes({
                    version: 1,
                    requestId: req.params.requestId,
                    method: "host.update",
                    hostId,
                    generation,
                    targetVersion: req.params.targetVersion,
                    action: "prepare",
                    state: "prepared",
                  });
                } else if (req.params.action === "apply") {
                  assert.ok(
                    preparedUpdate && preparedUpdate.targetVersion === req.params.targetVersion,
                    "apply requires matching prepared offer",
                  );
                  const stopRequestId = randomUUID();
                  sendRes({
                    version: 1,
                    requestId: req.params.requestId,
                    method: "host.update",
                    hostId,
                    generation,
                    targetVersion: req.params.targetVersion,
                    action: "apply",
                    stopRequestId,
                    state: "completed",
                  });
                }
              }
            });
          });
          await new Promise((r) => udsServer.listen(socketPath, r));
          await chmod(socketPath, 0o600);
          await writeFile(
            join(home, "host/service-run.json"),
            JSON.stringify({ active: true, hostId, generation }),
            { mode: 0o600 },
          );
          await writeFile(
            join(home, "host/auth-binding.json"),
            JSON.stringify({
              uid: lockStat.uid,
              lock: [lockStat.dev, lockStat.ino],
              bootUUID: "ref-boot-uuid",
              tokenDigest: sha256Hex(authToken),
              identity: {
                version: 1,
                hostId,
                generation,
                pid: process.pid,
                socketPath,
                authFile,
                executableVersion,
              },
            }),
            { mode: 0o600 },
          );
        };

        await startUdsGeneration();

        const stagedV1 = await buildStagedRuntimePayloadBundle({
          cacheDir: stagedCacheDir,
          homeDir: home,
          hostExecutable: syntheticCoreBin,
          coreBinary: syntheticCoreBin,
          version: "0.1.45",
          salt: "ref-v1",
          commitSelector: false,
          publishOffer: false,
        });

        const connectLocal = async (offers = []) => {
          const binding = JSON.parse(
            await readFile(join(home, "host/auth-binding.json"), "utf8"),
          ).identity;
          const token = JSON.parse(await readFile(binding.authFile, "utf8"));
          const sock = connectNet(binding.socketPath);
          await withDeadline(once(sock, "connect"), 5000, "ref UDS connect");
          const rl = createInterface({ input: sock });
          const pending = new Map();
          const rejectAll = (err) => {
            for (const { reject } of pending.values()) reject(err);
            pending.clear();
          };
          sock.on("error", rejectAll);
          sock.on("close", () => rejectAll(new Error("ref UDS closed")));
          rl.on("line", (l) => {
            const m = JSON.parse(l);
            if (m.id && pending.has(m.id)) {
              const { resolve: res } = pending.get(m.id);
              pending.delete(m.id);
              res(m);
            }
          });
          const rawRequest = async (method, params = {}) => {
            const id = randomUUID();
            const request = { version: 1, id, method, params };
            const p = new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
            sock.write(`${JSON.stringify(request)}\n`);
            return { request, response: await withDeadline(p, 5000, `ref local RPC ${method}`) };
          };
          const request = async (method, params = {}) => {
            const { response } = await rawRequest(method, params);
            if (response.error) {
              throw Object.assign(new Error(response.error.message), response.error);
            }
            return response.result;
          };
          const hello = await request("hello", {
            protocolVersions: [1],
            capabilities: ["nativeDesktopV2", ...offers],
            authToken: token,
          });
          return {
            descriptor: binding,
            hello,
            hostId: binding.hostId,
            generation: binding.generation,
            ownerNonce: hello.ownerNonce,
            rawRequest,
            request,
            close() {
              rl.close();
              sock.destroy();
            },
          };
        };

        const openLoopback = async (ticket, capabilities) => {
          const ws = new WebSocket(ticket.websocketUrl, { origin: ticket.origin });
          const pending = new Map();
          const pushes = [];
          const waiters = [];
          ws.on("message", (d) => {
            const m = JSON.parse(d.toString());
            if (m.id && pending.has(m.id)) {
              const { resolve: res } = pending.get(m.id);
              pending.delete(m.id);
              res(m);
              return;
            }
            pushes.push(m);
            for (let i = waiters.length - 1; i >= 0; i--) {
              if (waiters[i].pred(m)) waiters.splice(i, 1)[0].res(m);
            }
          });
          const rejectWs = (err) => {
            for (const { reject } of pending.values()) reject(err);
            pending.clear();
          };
          ws.on("error", rejectWs);
          ws.on("close", () => rejectWs(new Error("ref WS closed")));
          await withDeadline(once(ws, "open"), 5000, "ref WS open");
          const sendRaw = async (f) => {
            const id = f.id ?? randomUUID();
            const request = { version: 1, ...f, id };
            const p = new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
            ws.send(JSON.stringify(request));
            return { request, response: await withDeadline(p, 5000, `ref WS RPC ${f.method}`) };
          };
          const call = async (method, params = {}, extra = {}) => {
            const { response } = await sendRaw({ method, params, ...extra });
            if (response.error) {
              throw Object.assign(new Error(response.error.message), response.error);
            }
            return response.result;
          };
          const waitForPush = (pred) => {
            const idx = pushes.findIndex(pred);
            if (idx !== -1) return Promise.resolve(pushes.splice(idx, 1)[0]);
            return withDeadline(
              new Promise((res) => waiters.push({ pred, res })),
              5000,
              "ref WS push",
            );
          };
          const h = await sendRaw({
            method: "hello",
            params: {
              protocolVersions: [1],
              capabilities,
              ticket: ticket.ticket,
              expectedGeneration: ticket.generation,
            },
          });
          if (h.response.error) {
            throw new Error(`Loopback hello failed: ${JSON.stringify(h.response.error)}`);
          }
          return {
            ws,
            helloRequest: h.request,
            negotiated: h.response.result,
            pushes,
            sendRaw,
            call,
            waitForPush,
            close: () => ws.terminate(),
          };
        };

        const openRelayClient = async ({
          room,
          hostPeerId,
          identity,
          inviteSecret,
          capabilities,
          approveCallback,
        }) => {
          const cid = identity ?? (await createIdentity());
          const peerId = identityId(cid);
          const ws = new WebSocket(relay.origin.replace(/^https:/, "wss:") + "/remote/socket", {
            origin: relay.origin,
            ca: caPem,
          });
          try {
            const { wire, ready } = createRemoteWire(ws, { room });
            await withDeadline(ready, 5000, "ref relay room ready");
            const sec = await withDeadline(
              secureChannel(wire, cid, hostPeerId),
              5000,
              "ref Noise handshake",
            );
            const iter = sec.messages();
            const pushes = [];
            sec.send({
              method: "hello",
              apiVersion: "areal.remote.v2",
              clientVersion: "test",
              displayName: "Test",
              clientKind: "ios",
              ...(inviteSecret ? { inviteSecret } : {}),
              capabilities,
            });
            let active = (await withDeadline(iter.next(), 5000, "ref relay hello")).value;
            if (active.event === "pairing") {
              await approveCallback(peerId);
              active = (await withDeadline(iter.next(), 5000, "ref relay ready")).value;
            }
            return {
              identity: cid,
              peerId,
              ready: active,
              async sendRaw(frame) {
                const id = randomUUID();
                const request = { ...frame, id };
                sec.send(request);
                for (;;) {
                  const m = (await withDeadline(iter.next(), 5000, `ref relay ${frame.method}`))
                    .value;
                  if (m.id === id) return { request, response: m };
                  pushes.push(m);
                }
              },
              async waitForPush(pred) {
                const idx = pushes.findIndex(pred);
                if (idx !== -1) return pushes.splice(idx, 1)[0];
                for (;;) {
                  const m = (await withDeadline(iter.next(), 5000, "ref relay push")).value;
                  if (pred(m)) return m;
                  pushes.push(m);
                }
              },
              close: () => ws.terminate(),
            };
          } catch (err) {
            ws.terminate();
            throw err;
          }
        };

        return {
          backendMode,
          binarySha256: "f".repeat(64),
          home,
          caseRoot,
          userHome,
          workspaceA,
          workspaceB,
          stagedCacheDir,
          supportsStagedRuntime,
          supportsSecondOriginUpdate,
          relay,
          caPem,
          getActiveHostProcessInfo: async () => ({
            pid: process.pid,
            executablePath: activeExecutablePath,
            expectedStagedDigest: activeBundleDigest,
          }),
          connectLocal,
          openLoopback,
          openRelayClient,
          async stopCurrentHostAndVerifyRelease(localConn, strategy = "ifIdle") {
            const stopReqId = randomUUID();
            const prevGen = localConn.generation;
            const stopResult = await localConn.request("host.stop", {
              requestId: stopReqId,
              expectedGeneration: prevGen,
              strategy,
            });
            assert.equal(stopResult.state, "completed");
            localConn.close();
            const persisted = await persistStopReceiptAndTeardown(stopReqId, strategy);
            await assert.rejects(access(join(home, "host/auth-binding.json")), { code: "ENOENT" });
            await assert.rejects(access(socketPath), { code: "ENOENT" });
            const ledger = JSON.parse(
              await readFile(join(home, "host/operations", `${stopReqId}.json`), "utf8"),
            );
            assert.equal(ledger.receipt.generation, prevGen);
            assert.equal(ledger.receipt.state, "completed");
            return { stopReqId, stopResult: persisted };
          },
          async spawnStagedSuccessorGeneration() {
            if (!supportsStagedRuntime) {
              generation = randomUUID();
              activeExecutablePath = nonStagedSuccessorBin;
              activeBundleDigest = null;
              await startUdsGeneration();
              return {
                stagedRuntimeExpected: false,
                expectedDigest: null,
                executablePath: nonStagedSuccessorBin,
              };
            }
            await writeFile(
              join(home, "runtime-selector.json"),
              JSON.stringify({
                selection_revision: 1,
                channels: {
                  stable: { version: stagedV1.version, digest: stagedV1.bundleDigest },
                },
              }),
              { mode: 0o600 },
            );
            assert.equal(existsSync(stagedV1.executable), true);
            generation = randomUUID();
            activeExecutablePath = stagedV1.executable;
            activeBundleDigest = stagedV1.bundleDigest;
            executableVersion = stagedV1.version;
            await startUdsGeneration();
            return {
              stagedRuntimeExpected: true,
              expectedDigest: stagedV1.bundleDigest,
              executablePath: stagedV1.executable,
            };
          },
          async performStagedV1ToV2OfferPrepareApply(currentLocalConn) {
            if (!supportsSecondOriginUpdate) return null;
            const v2Version = "0.1.46";
            const stagedV2 = await buildStagedRuntimePayloadBundle({
              cacheDir: stagedCacheDir,
              homeDir: home,
              hostExecutable: syntheticCoreBin,
              coreBinary: syntheticCoreBin,
              version: v2Version,
              salt: "ref-v2",
              commitSelector: false,
              publishOffer: true,
            });
            const prepReqId = randomUUID();
            const prepRes = await currentLocalConn.request("host.update", {
              requestId: prepReqId,
              expectedGeneration: currentLocalConn.generation,
              action: "prepare",
              targetVersion: v2Version,
            });
            assert.equal(prepRes.state, "prepared");

            const applyReqId = randomUUID();
            const applyRes = await currentLocalConn.request("host.update", {
              requestId: applyReqId,
              expectedGeneration: currentLocalConn.generation,
              action: "apply",
              targetVersion: v2Version,
              strategy: "ifIdle",
            });
            currentLocalConn.close();
            await persistStopReceiptAndTeardown(applyRes.stopRequestId, "ifIdle");

            await writeFile(
              join(home, "runtime-selector.json"),
              JSON.stringify({
                selection_revision: 2,
                channels: {
                  stable: { version: v2Version, digest: stagedV2.bundleDigest },
                },
              }),
              { mode: 0o600 },
            );
            assert.equal(existsSync(stagedV2.executable), true);
            generation = randomUUID();
            activeExecutablePath = stagedV2.executable;
            activeBundleDigest = stagedV2.bundleDigest;
            executableVersion = v2Version;
            await startUdsGeneration();
            return {
              prepReqId,
              applyReqId,
              applyRes,
              expectedDigest: stagedV2.bundleDigest,
              executablePath: stagedV2.executable,
            };
          },
          close: closeAll,
        };
      } catch (err) {
        await closeAll();
        throw err;
      }
    },
  };
}

const VALID_PRODUCT_SLOT_CONTEXT_TS = `
export interface KeyEventInit {
  isComposing?: boolean;
  keyCode?: number;
  which?: number;
}

export function createSlotRuntime() {
  let navigationEpoch = 0;
  let currentProjectId: string | null = null;
  let mounted = true;
  const disposers: Array<() => unknown | Promise<unknown>> = [];
  const shortcuts = new Map<string, { epoch: number; handler: () => void }>();

  async function flushDisposers() {
    const queue = disposers.splice(0, disposers.length);
    for (const fn of queue) {
      await fn();
    }
    shortcuts.clear();
  }

  return {
    async activateProject(projectId: string, serviceGeneration: string) {
      await flushDisposers();
      navigationEpoch += 1;
      currentProjectId = projectId;
      const boundEpoch = navigationEpoch;
      const ctx = {
        projectId,
        navigationEpoch: boundEpoch,
        serviceGeneration,
        focusScope: \`slot:\${projectId}:\${boundEpoch}\`,
        isCurrent: () =>
          mounted && navigationEpoch === boundEpoch && currentProjectId === projectId,
        onDispose(fn: () => unknown | Promise<unknown>) {
          if (!ctx.isCurrent()) {
            void fn();
            return;
          }
          disposers.push(fn);
        },
        registerShortcut(combo: string, handler: () => void) {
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
    dispatchKey(combo: string, eventInit: KeyEventInit = {}) {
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
`;

test("frozen 182 legacy RPC schema inventory matches baseline method table and stays parallel to domainsV1", () => {
  const { counts, tableDigest } = verifyFrozenLegacyProtocolSchema(REPO_ROOT);
  assert.deepEqual(counts, EXPECTED_LEGACY_RPC_COUNTS);
  assert.match(tableDigest, /^[0-9a-f]{64}$/);
});

test("CLI parser validates flags, surface lists, and --require-product", () => {
  const parsed = parseCliArgs([
    "--surfaces",
    "host,relay",
    "--receipt-out",
    "/tmp/out.json",
    "--base",
    "origin/main",
    "--max-warm-ms",
    "4500",
    "--require-product",
  ]);
  assert.deepEqual(parsed.surfaces, ["host", "relay"]);
  assert.equal(parsed.receiptOut, "/tmp/out.json");
  assert.equal(parsed.baseRef, "origin/main");
  assert.equal(parsed.enforceBudgetMs, 4500);
  assert.equal(parsed.requireProductReceipt, true);
  assert.throws(() => parseCliArgs(["--unknown-flag"]), /Unknown CLI argument/);
});

test(
  "reference fixture harness exercises <5s wire protocol, strict desktop origins, two-origin staged handover, and persistent Electron turn smoke, while classify-fast-lane.py REJECTS reference_fixture receipts fail-closed",
  { timeout: 30000 },
  async (t) => {
    const tmp = await mkdtemp(join(tmpdir(), "areal-receipt-test-"));
    t.after(() => rm(tmp, { recursive: true, force: true }));
    const receiptPath = join(tmp, "domain-contract-reference-receipt.json");

    const fakeRepo = join(tmp, "repo");
    await mkdir(join(fakeRepo, "clients/nsh/features/notes"), { recursive: true });
    await mkdir(join(fakeRepo, "clients/nsh/verification"), { recursive: true });
    await mkdir(join(fakeRepo, "clients/nsh/generated/domains"), { recursive: true });
    await mkdir(join(fakeRepo, "schemas"), { recursive: true });
    await mkdir(join(fakeRepo, "scripts"), { recursive: true });
    await writeFile(
      join(fakeRepo, "schemas/areal-host-protocol-v1.json"),
      await readFile(join(REPO_ROOT, "schemas/areal-host-protocol-v1.json")),
    );
    await writeFile(
      join(fakeRepo, "schemas/areal-core-v1.json"),
      await readFile(join(REPO_ROOT, "schemas/areal-core-v1.json")),
    );
    await writeFile(
      join(fakeRepo, "scripts/host-protocol-schema-registry.cjs"),
      await readFile(join(REPO_ROOT, "scripts/host-protocol-schema-registry.cjs")),
    );
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: fakeRepo });
    execFileSync("git", ["config", "user.name", "Fixture"], { cwd: fakeRepo });
    execFileSync("git", ["config", "user.email", "fixture@example.invalid"], { cwd: fakeRepo });
    execFileSync("git", ["config", "commit.gpgsign", "false"], { cwd: fakeRepo });
    await writeFile(
      join(fakeRepo, "clients/nsh/features/registry.json"),
      JSON.stringify({ schemaVersion: 1, features: {} }, null, 2) + "\n",
    );
    await writeFile(
      join(fakeRepo, "clients/nsh/verification/style-budget.json"),
      JSON.stringify({ styles: 10, layoutNumbers: 5, overlaps: 0, features: {} }, null, 2) + "\n",
    );
    await writeFile(
      join(fakeRepo, "clients/nsh/generated/domains/_ping.ts"),
      'export const PING_GET = "domain._ping.get" as const;\n',
    );
    execFileSync("git", ["add", "."], { cwd: fakeRepo });
    execFileSync("git", ["commit", "-qm", "base"], { cwd: fakeRepo });

    execFileSync("git", ["checkout", "-q", "-b", "feat-notes"], { cwd: fakeRepo });
    await writeFile(
      join(fakeRepo, "clients/nsh/features/notes/model.ts"),
      'import { PING_GET } from "../../generated/domains/_ping";\nexport const op = PING_GET;\n',
    );
    await writeFile(
      join(fakeRepo, "clients/nsh/features/registry.json"),
      JSON.stringify(
        {
          schemaVersion: 1,
          features: {
            notes: {
              enabled: true,
              domains: ["_ping"],
              slots: {
                rightPaneTabs: [{ id: "notes", titleKey: "notes.title" }],
                settingsSections: [],
                commandActions: [],
              },
            },
          },
        },
        null,
        2,
      ) + "\n",
    );
    execFileSync("git", ["add", "."], { cwd: fakeRepo });
    execFileSync("git", ["commit", "-qm", "feat(nsh): notes domain plugin"], { cwd: fakeRepo });
    const headSha = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: fakeRepo,
      encoding: "utf8",
    }).trim();
    const treeSha = execFileSync("git", ["rev-parse", "HEAD^{tree}"], {
      cwd: fakeRepo,
      encoding: "utf8",
    }).trim();
    const baseSha = execFileSync("git", ["rev-parse", "main"], {
      cwd: fakeRepo,
      encoding: "utf8",
    }).trim();

    const receipt = await runDomainContractHarness({
      repoRoot: fakeRepo,
      baseRef: "main",
      backend: createReferenceDomainsBackend({ relayConnectPollsBeforeReady: 2 }),
      gitIdentity: { headSha, treeSha, baseSha, worktreeDirty: false },
      receiptOut: receiptPath,
      enforceBudgetMs: 5000,
    });

    assert.equal(receipt.status, "passed");
    assert.equal(receipt.backendMode, "reference_fixture");
    assert.notEqual(
      receipt.clientPid,
      process.pid,
      "receipt clientPid must record the dedicated persistent legacy Electron child process",
    );
    assert.ok(
      receipt.warmDurationMs < 5000,
      `warm harness took ${receipt.warmDurationMs}ms (>= 5000ms)`,
    );
    for (const s of ALL_SURFACES) {
      assert.equal(receipt.surfaces[s].status, "passed");
      assert.equal(receipt.surfaces[s].backendMode, "reference_fixture");
      assert.ok(receipt.surfaces[s].executed >= 2);
      assert.equal(receipt.surfaces[s].failed, 0);
      assert.equal(receipt.surfaces[s].skipped, 0);
    }
    assert.equal(receipt.surfaces.legacy_electron.realElectronClientModuleLoaded, true);
    assert.deepEqual(receipt.surfaces.legacy_electron.electronClientModules, [
      "clients/gui/packages/client/src/node/host-client.ts",
      "clients/gui/packages/client/src/index.ts",
    ]);
    assert.equal(receipt.surfaces.legacy_electron.origin1Executed, true);
    assert.equal(receipt.surfaces.legacy_electron.origin1StagedRuntimeVerified, true);
    assert.equal(receipt.surfaces.legacy_electron.origin2Executed, true);
    assert.deepEqual(receipt.surfaces.legacy_electron.unverifiedOrigins, []);
    assert.ok(
      receipt.surfaces.legacy_electron.probes.includes(
        "electron.origin1_unstaged_to_staged_handover",
      ),
    );
    assert.ok(
      receipt.surfaces.legacy_electron.probes.includes(
        "electron.origin2_staged_v1_to_v2_offer_prepare_apply",
      ),
    );
    assert.ok(
      receipt.surfaces.legacy_electron.probes.includes(
        "electron.persistent_client_reattach_and_host_turn_smoke",
      ),
    );

    // P1-3 invariant: `--require-product` rejects `reference_fixture` backends fail-closed!
    await assert.rejects(
      runDomainContractHarness({
        repoRoot: fakeRepo,
        baseRef: "main",
        surfaces: ["host"],
        backend: createReferenceDomainsBackend(),
        gitIdentity: { headSha, treeSha, baseSha, worktreeDirty: false },
        requireProductReceipt: true,
      }),
      /Refusing non-product backendMode=reference_fixture/,
    );

    // P1-3 invariant: `classify-fast-lane.py` MUST reject `reference_fixture` receipts fail-closed!
    const classifyProc = spawnSync(
      "python3",
      [
        CLASSIFIER_PY,
        "--repo",
        fakeRepo,
        "--base",
        "main",
        "--head",
        headSha,
        "--receipt",
        receiptPath,
        "--require-fast-lane",
      ],
      { encoding: "utf8" },
    );
    assert.notEqual(
      classifyProc.status,
      0,
      "classify-fast-lane.py --require-fast-lane must reject reference_fixture receipts",
    );
    const verdict = JSON.parse(classifyProc.stdout);
    assert.equal(verdict.fastLaneEligible, false);
    assert.equal(verdict.lane, "1-round-guarded-cr");
    assert.ok(
      verdict.reasons.some((r) => r.startsWith("non-product-receipt:")),
      `Expected non-product-receipt reason, got ${JSON.stringify(verdict.reasons)}`,
    );
  },
);

test(
  "harness fails closed on conflict, non-string domain.receipt target, static forbidden Rust store, or persistent legacy Electron reattach failure",
  { timeout: 30000 },
  async (t) => {
    const tmp = await mkdtemp(join(tmpdir(), "areal-failclosed-test-"));
    t.after(() => rm(tmp, { recursive: true, force: true }));
    const brokenReceiptPath = join(tmp, "must-not-exist.json");

    await assert.rejects(
      runDomainContractHarness({
        surfaces: ["host"],
        backend: createReferenceDomainsBackend({ breakConflict: true }),
        gitIdentity: {
          headSha: "a".repeat(40),
          treeSha: "b".repeat(40),
          baseSha: "c".repeat(40),
          worktreeDirty: false,
        },
        receiptOut: brokenReceiptPath,
      }),
      /CONFLICT|submissionUnknown|mutated payload/,
    );
    await assert.rejects(readFile(brokenReceiptPath, "utf8"), { code: "ENOENT" });

    // Non-string object `target` (`{kind,key}`) on `domain.receipt` violates the locked PR #677/#680 wire contract!
    await assert.rejects(
      runDomainContractHarness({
        surfaces: ["host"],
        backend: createReferenceDomainsBackend({ badReceiptTargetObject: true }),
        gitIdentity: {
          headSha: "a".repeat(40),
          treeSha: "b".repeat(40),
          baseSha: "c".repeat(40),
          worktreeDirty: false,
        },
        receiptOut: brokenReceiptPath,
      }),
      /domain\.receipt target must be a canonical string/,
    );
    await assert.rejects(readFile(brokenReceiptPath, "utf8"), { code: "ENOENT" });

    // Injecting a failure into the persistent legacy Electron client reattachment MUST fail the surface!
    await assert.rejects(
      runDomainContractHarness({
        surfaces: ["legacy_electron"],
        backend: createReferenceDomainsBackend(),
        gitIdentity: {
          headSha: "a".repeat(40),
          treeSha: "b".repeat(40),
          baseSha: "c".repeat(40),
          worktreeDirty: false,
        },
        simulateLegacyReattachFailure: true,
        receiptOut: brokenReceiptPath,
      }),
      /SIMULATED_LEGACY_ELECTRON_REATTACH_FAILURE/,
    );
    await assert.rejects(readFile(brokenReceiptPath, "utf8"), { code: "ENOENT" });

    // Static Rust forbidden store check blocks execution before any backend runs (including out-of-order aliases).
    const fakeRepo = join(tmp, "bad-rust-repo");
    await mkdir(join(fakeRepo, "core/host/src/domains"), { recursive: true });
    await mkdir(join(fakeRepo, "scripts"), { recursive: true });
    await writeFile(
      join(fakeRepo, "scripts/classify-fast-lane.py"),
      await readFile(CLASSIFIER_PY, "utf8"),
    );
    await writeFile(
      join(fakeRepo, "core/host/src/domains/bad_query.rs"),
      'use t as v;\nuse std as t;\npub fn q() { if false { let _ = v::fs::read("x"); } }\n',
    );
    const scanRes = verifyStaticRustForbiddenHelpers(fakeRepo);
    assert.equal(scanRes.passed, false);
    assert.equal(scanRes.violations[0].rule, "forbidden-std-io");
  },
);

test(
  "product NSH SlotContext probe requires clients/nsh/ product module, stamps product backendMode when present, and fails on injected IME or epoch defects",
  { timeout: 30000 },
  async (t) => {
    const tmp = await mkdtemp(join(tmpdir(), "areal-slot-product-test-"));
    t.after(() => rm(tmp, { recursive: true, force: true }));

    const subs = new Set();
    const mockTransport = {
      async watch(_projectId, key) {
        const subscriptionId = randomUUID();
        subs.add(subscriptionId);
        return { subscriptionId, snapshot: { key, value: "init", revision: 0 } };
      },
      async unsubscribe(id) {
        subs.delete(id);
        return { closed: true };
      },
      isSubscriptionOpen(id) {
        return subs.has(id);
      },
    };

    // 1. Without a product `clients/nsh/.../slotContext.ts` module, product mode fails closed or records unverified!
    const emptyRepo = join(tmp, "empty-nsh-repo");
    await mkdir(join(emptyRepo, "clients/nsh/app-shell"), { recursive: true });
    assert.equal(await discoverProductNshSlotModule(emptyRepo), null);

    await assert.rejects(
      runHeadlessNshSlotProbes(mockTransport, {
        repoRoot: emptyRepo,
        backendMode: "product",
      }),
      /UNVERIFIED_MISSING_PRODUCT_MODULE/,
    );

    const diagReport = await runHeadlessNshSlotProbes(mockTransport, {
      repoRoot: emptyRepo,
      backendMode: "product",
      allowUnverifiedMissingProduct: true,
    });
    assert.equal(diagReport.status, "unverified_missing_product_module");
    assert.equal(diagReport.backendMode, "unverified_missing_product_module");
    assert.equal(diagReport.executed, 0);

    // 2. With a real TypeScript product module `clients/nsh/app-shell/slotContext.ts`, product mode drives it!
    const productRepo = join(tmp, "product-nsh-repo");
    await mkdir(join(productRepo, "clients/nsh/app-shell"), { recursive: true });
    await writeFile(
      join(productRepo, "clients/nsh/app-shell/slotContext.ts"),
      VALID_PRODUCT_SLOT_CONTEXT_TS,
    );
    const passReport = await runHeadlessNshSlotProbes(mockTransport, {
      repoRoot: productRepo,
      backendMode: "product",
    });
    assert.equal(passReport.status, "passed");
    assert.equal(passReport.backendMode, "product");
    assert.equal(passReport.slotModule, "clients/nsh/app-shell/slotContext.ts");
    assert.equal(passReport.executed, 4);
    assert.equal(subs.size, 0);

    // 3. Fault injection: removing CJK IME guard from product `clients/nsh/app-shell/slotContext.ts` MUST fail probe!
    const brokenImeRepo = join(tmp, "broken-ime-nsh-repo");
    await mkdir(join(brokenImeRepo, "clients/nsh/app-shell"), { recursive: true });
    const brokenImeSource = VALID_PRODUCT_SLOT_CONTEXT_TS.replace(
      "if (eventInit.isComposing || eventInit.keyCode === 229 || eventInit.which === 229) {\n        return false;\n      }",
      "// Injected defect: missing CJK IME composition guard!",
    );
    await writeFile(join(brokenImeRepo, "clients/nsh/app-shell/slotContext.ts"), brokenImeSource);
    await assert.rejects(
      runHeadlessNshSlotProbes(mockTransport, {
        repoRoot: brokenImeRepo,
        backendMode: "product",
      }),
      /CJK IME composition|false|AssertionError/,
    );

    // 4. Cross-PR PR 3 integration: `clients/nsh/shared/slotContext.ts` + `clients/nsh/shared/focusGuard.ts`
    //    importing `"nsh"`, `"nsh/desktop"`, and extensionless `./focusGuard` and exporting `createScopedSlotContext`!
    const pr3FocusGuardTs = `
import { signal, untracked } from "nsh";
import { Window, focusedWindow, windows } from "nsh/desktop";

export class WindowFocusGuard {
  readonly #composingByScope = new Map<string, ReturnType<typeof signal<boolean>>>();

  createScope(scopeId: string) {
    const composing = signal(false);
    this.#composingByScope.set(scopeId, composing);
    return {
      scopeId,
      isComposing: () => untracked(() => composing()),
      setComposing: (active: boolean) => {
        composing.set(Boolean(active));
      },
      dispose: () => {
        this.#composingByScope.delete(scopeId);
      },
    };
  }

  isComposing(): boolean {
    void Window;
    void focusedWindow;
    void windows;
    for (const sig of this.#composingByScope.values()) {
      if (untracked(() => sig())) return true;
    }
    return false;
  }

  canDispatchShortcut(): boolean {
    return !this.isComposing();
  }
}
`;

    const pr3SlotContextTs = `
import { Storage, keymap, signal } from "nsh";
import { WindowFocusGuard } from "./focusGuard";

export interface ScopedSlotOptions {
  featureId: string;
  slotKind: string;
  slotId: string;
  projectId: string;
  navigationEpoch: number;
  serviceGeneration: string;
  focusGuard: WindowFocusGuard;
  getCurrentProjectId: () => string | null;
  getCurrentNavigationEpoch: () => number;
  getCurrentServiceGeneration: (projectId: string) => string | null;
  isShellDisposed: () => boolean;
}

export function createScopedSlotContext(options: ScopedSlotOptions) {
  void Storage;
  const disposed = signal(false);
  const focusScope = options.focusGuard.createScope(
    \`\${options.featureId}:\${options.slotId}:\${options.navigationEpoch}\`,
  );
  const disposers: Array<() => void> = [];
  const shortcuts = new Map<string, () => void>();

  const isCurrent = () =>
    !disposed() &&
    !options.isShellDisposed() &&
    options.getCurrentNavigationEpoch() === options.navigationEpoch &&
    options.getCurrentProjectId() === options.projectId;

  const context = {
    projectId: options.projectId,
    navigationEpoch: options.navigationEpoch,
    serviceGeneration: options.serviceGeneration,
    focusScope,
    isCurrent,
    onDispose(fn: () => void) {
      if (!isCurrent()) {
        fn();
        return;
      }
      disposers.push(fn);
    },
    registerShortcut(combo: string, handler: () => void) {
      if (!isCurrent()) return () => {};
      const unbind = keymap.bind(combo, handler);
      shortcuts.set(combo, handler);
      const cleanupFn = () => {
        unbind();
        if (shortcuts.get(combo) === handler) shortcuts.delete(combo);
      };
      disposers.push(cleanupFn);
      return cleanupFn;
    },
  };

  return {
    context,
    dispatchShortcut(combo: string): boolean {
      if (!isCurrent() || !options.focusGuard.canDispatchShortcut()) return false;
      const fn = shortcuts.get(combo);
      if (!fn) return false;
      fn();
      return true;
    },
    dispose() {
      if (disposed()) return;
      disposed.set(true);
      focusScope.dispose();
      const pending = disposers.splice(0, disposers.length);
      shortcuts.clear();
      for (const fn of pending) fn();
    },
  };
}
`;

    const pr3Repo = join(tmp, "pr3-shared-slot-repo");
    await mkdir(join(pr3Repo, "clients/nsh/shared"), { recursive: true });
    await writeFile(join(pr3Repo, "clients/nsh/shared/focusGuard.ts"), pr3FocusGuardTs);
    await writeFile(join(pr3Repo, "clients/nsh/shared/slotContext.ts"), pr3SlotContextTs);

    subs.clear();
    const pr3Report = await runHeadlessNshSlotProbes(mockTransport, {
      repoRoot: pr3Repo,
      backendMode: "product",
    });
    assert.equal(pr3Report.status, "passed");
    assert.equal(pr3Report.backendMode, "product");
    assert.equal(pr3Report.slotModule, "clients/nsh/shared/slotContext.ts");
    assert.equal(pr3Report.executed, 4);
    assert.equal(subs.size, 0);

    // Fault injection into PR 3 `focusGuard.ts` (`canDispatchShortcut` ignoring `isComposing`) MUST fail probe!
    const pr3BrokenRepo = join(tmp, "pr3-broken-focusguard-repo");
    await mkdir(join(pr3BrokenRepo, "clients/nsh/shared"), { recursive: true });
    await writeFile(
      join(pr3BrokenRepo, "clients/nsh/shared/focusGuard.ts"),
      pr3FocusGuardTs.replace("return !this.isComposing();", "return true;"),
    );
    await writeFile(join(pr3BrokenRepo, "clients/nsh/shared/slotContext.ts"), pr3SlotContextTs);
    await assert.rejects(
      runHeadlessNshSlotProbes(mockTransport, {
        repoRoot: pr3BrokenRepo,
        backendMode: "product",
      }),
      /CJK IME composition|false|AssertionError/,
    );

    // 5. Real merged PR #677 product module (`clients/nsh/shared/slotContext.ts`) in REPO_ROOT passes product probes!
    subs.clear();
    const realProductReport = await runHeadlessNshSlotProbes(mockTransport, {
      repoRoot: REPO_ROOT,
      backendMode: "product",
    });
    assert.equal(realProductReport.status, "passed");
    assert.equal(realProductReport.backendMode, "product");
    assert.equal(realProductReport.slotModule, "clients/nsh/shared/slotContext.ts");
    assert.equal(realProductReport.executed, 4);
    assert.equal(subs.size, 0);
  },
);

test(
  "real AREAL_CORE_BIN live binary verifies desktop web.ticket allowlist, capability negotiation, full product legacy_electron handover + Host turn smoke, and fail-closed domainsV1 gating",
  { timeout: 60000 },
  async (t) => {
    const coreBin = process.env.AREAL_CORE_BIN;
    if (!coreBin) return;
    const canRunDirect =
      process.platform !== "darwin" ||
      process.env.AREAL_TEST_HOST_KEYCHAIN === "1" ||
      Boolean(process.env.AREAL_ISOLATED_HOST_BIN);
    if (!canRunDirect) return;

    const backend = createRealHostBackend({
      repoRoot: REPO_ROOT,
      coreBinary: coreBin,
    });
    const env = await backend.prepare();
    let envClosed = false;
    t.after(async () => {
      if (!envClosed) await env.close().catch(() => {});
    });

    // 1. Real `areal-host` under `nativeDesktopV2` rejects `http://127.0.0.1:43110` with FORBIDDEN,
    //    and accepts `areal-nsh://app` + `areal-ui://app` reaching Loopback WS capability negotiation!
    let supportsDomainsV1 = false;
    const local1 = await env.connectLocal(["runtimeMetadataV1"]);
    let probeWs = null;
    let electronProbeWs = null;
    try {
      const initialHostId = local1.hostId;
      const gen1 = local1.generation;

      const { response: badTicketResp } = await local1.rawRequest("web.ticket", {
        ownerNonce: local1.ownerNonce,
        origin: "http://127.0.0.1:43110",
        expectedGeneration: gen1,
      });
      assert.ok(badTicketResp.error, "real areal-host must reject http://127.0.0.1:43110 origin");
      assert.equal(badTicketResp.error.code, "FORBIDDEN");

      const nshTicket = await local1.request("web.ticket", {
        ownerNonce: local1.ownerNonce,
        origin: NSH_DESKTOP_ORIGIN,
        expectedGeneration: gen1,
      });
      probeWs = await env.openLoopback(nshTicket, ["gui-read-v1", "gui-write-v1", "domainsV1"]);
      assert.equal(probeWs.negotiated.hostId, initialHostId);
      assert.equal(probeWs.negotiated.generation, gen1);
      assert.equal(Array.isArray(probeWs.negotiated.negotiatedCapabilities), true);
      supportsDomainsV1 = probeWs.negotiated.negotiatedCapabilities.includes("domainsV1");
      probeWs.close();
      probeWs = null;

      const electronTicket = await local1.request("web.ticket", {
        ownerNonce: local1.ownerNonce,
        origin: LEGACY_ELECTRON_ORIGIN,
        expectedGeneration: gen1,
      });
      electronProbeWs = await env.openLoopback(electronTicket, ["gui-read-v1", "gui-write-v1"]);
      assert.equal(electronProbeWs.negotiated.generation, gen1);
      electronProbeWs.close();
      electronProbeWs = null;
    } finally {
      probeWs?.close();
      electronProbeWs?.close();
      local1.close();
      await env.close();
      envClosed = true;
    }

    // 2. Execute `legacy_electron` against real `AREAL_CORE_BIN` and enforce strictly honest receipts:
    //    only claim `backendMode: "product"` with `skipped: 0` when BOTH upgrade origins + real Electron client ran!
    const supportsFullLegacyProduct =
      process.platform === "darwin" &&
      (Boolean(process.env.AREAL_ISOLATED_HOST_BIN) ||
        process.env.AREAL_SIGNED_HOST_BUNDLE === "1") &&
      Boolean(
        process.env.AREAL_STAGED_UPDATE_TARGET_BIN &&
        existsSync(process.env.AREAL_STAGED_UPDATE_TARGET_BIN),
      );

    if (supportsFullLegacyProduct) {
      const legacyReceipt = await runDomainContractHarness({
        coreBinary: coreBin,
        surfaces: ["legacy_electron"],
        requireProductReceipt: true,
      });
      assert.equal(legacyReceipt.status, "passed");
      assert.equal(legacyReceipt.backendMode, "product");
      assert.equal(legacyReceipt.surfaces.legacy_electron.backendMode, "product");
      assert.equal(legacyReceipt.surfaces.legacy_electron.realElectronClientModuleLoaded, true);
      assert.equal(legacyReceipt.surfaces.legacy_electron.origin1Executed, true);
      assert.equal(legacyReceipt.surfaces.legacy_electron.origin1StagedRuntimeVerified, true);
      assert.equal(legacyReceipt.surfaces.legacy_electron.origin2Executed, true);
      assert.equal(legacyReceipt.surfaces.legacy_electron.skipped, 0);
      assert.deepEqual(legacyReceipt.surfaces.legacy_electron.unverifiedOrigins, []);
      assert.notEqual(legacyReceipt.clientPid, process.pid);
    } else {
      const smokeReceipt = await runDomainContractHarness({
        coreBinary: coreBin,
        surfaces: ["legacy_electron"],
        requireProductReceipt: false,
      });
      assert.equal(smokeReceipt.status, "passed");
      assert.equal(smokeReceipt.backendMode, "protocol_smoke");
      assert.equal(smokeReceipt.surfaces.legacy_electron.backendMode, "protocol_smoke");
      assert.equal(smokeReceipt.surfaces.legacy_electron.realElectronClientModuleLoaded, true);
      assert.equal(smokeReceipt.surfaces.legacy_electron.origin1Executed, true);
      assert.equal(smokeReceipt.surfaces.legacy_electron.origin2Executed, false);
      assert.ok(smokeReceipt.surfaces.legacy_electron.skipped >= 1);
      assert.ok(
        smokeReceipt.surfaces.legacy_electron.unverifiedOrigins.includes(
          "origin2_staged_v1_to_v2_offer_prepare_apply",
        ),
      );
      assert.notEqual(smokeReceipt.clientPid, process.pid);

      await assert.rejects(
        runDomainContractHarness({
          coreBinary: coreBin,
          surfaces: ["legacy_electron"],
          requireProductReceipt: true,
        }),
        /non-product backendMode=protocol_smoke/,
      );
    }

    // 3. Enforce fail-closed `domainsV1` & product `SlotContext` gating against real `AREAL_CORE_BIN`.
    const hasDomainsModule = existsSync(join(REPO_ROOT, "core/host/src/domains/mod.rs"));
    const hasProductSlotModule = (await discoverProductNshSlotModule(REPO_ROOT)) !== null;

    if (hasDomainsModule) {
      assert.equal(
        supportsDomainsV1,
        true,
        "core/host/src/domains/mod.rs exists; AREAL_CORE_BIN must negotiate domainsV1",
      );
      const hostRelaySurfaces = [
        "host",
        "relay",
        ...(hasProductSlotModule ? ["nsh_slot"] : []),
        ...(supportsFullLegacyProduct ? ["legacy_electron"] : []),
      ];
      const productReceipt = await runDomainContractHarness({
        coreBinary: coreBin,
        surfaces: hostRelaySurfaces,
        requireProductReceipt: true,
        enforceBudgetMs: 5000,
      });
      assert.equal(productReceipt.status, "passed");
      assert.equal(productReceipt.backendMode, "product");
    } else {
      assert.equal(supportsDomainsV1, false);
      await assert.rejects(
        runDomainContractHarness({
          coreBinary: coreBin,
          surfaces: ["host"],
          requireProductReceipt: true,
        }),
        /domainsV1/,
      );
    }
  },
);

test(
  "legacy_electron worker spawn failure closes modelServer in outer finally with zero leaked TCPServerWrap listeners",
  { timeout: 15000 },
  async (t) => {
    const tmp = await mkdtemp(join(tmpdir(), "areal-worker-spawn-fail-"));
    t.after(() => rm(tmp, { recursive: true, force: true }));
    const missingBin = join(tmp, "definitely-missing-electron-worker");
    const countTcpServers = () =>
      process.getActiveResourcesInfo().filter((name) => name === "TCPSERVERWRAP").length;

    const before = countTcpServers();
    const stubEnv = {
      backendMode: "reference_fixture",
      home: tmp,
      caseRoot: tmp,
      userHome: tmp,
      workspaceA: tmp,
      supportsSecondOriginUpdate: false,
    };
    const stubConformance = {
      methodRef: () => "",
      assertConforms: () => {},
    };

    await assert.rejects(
      runLegacyElectronCoexistenceSurface(stubEnv, stubConformance, "proj-spawn-fail", {
        legacyElectronWorkerExecPath: missingBin,
      }),
      /ENOENT|spawn/,
    );
    await new Promise((r) => setTimeout(r, 50));
    const after = countTcpServers();
    assert.equal(
      after,
      before,
      `Expected zero leaked TCPServerWrap handles after worker spawn failure (before=${before}, after=${after})`,
    );

    // Also prove a standalone Node process exits naturally without hanging after worker spawn rejection.
    const harnessUrl = pathToFileURL(join(REPO_ROOT, "scripts/verify-domain-contract.mjs")).href;
    const probeScript = `
      import { runLegacyElectronCoexistenceSurface } from ${JSON.stringify(harnessUrl)};
      let errCode = null;
      try {
        await runLegacyElectronCoexistenceSurface(
          { backendMode: "reference_fixture", home: ${JSON.stringify(tmp)}, caseRoot: ${JSON.stringify(tmp)}, userHome: ${JSON.stringify(tmp)}, workspaceA: ${JSON.stringify(tmp)} },
          { methodRef: () => "", assertConforms: () => {} },
          "proj-spawn-fail-child",
          { legacyElectronWorkerExecPath: ${JSON.stringify(missingBin)} }
        );
      } catch (err) {
        errCode = err?.code ?? err?.message ?? "ERR";
      }
      const leaked = process.getActiveResourcesInfo().filter((r) => r === "TCPSERVERWRAP");
      console.log(JSON.stringify({ errCode, leakedCount: leaked.length }));
    `;
    const childRes = spawnSync(process.execPath, ["--input-type=module", "-e", probeScript], {
      encoding: "utf8",
      timeout: 5000,
    });
    assert.equal(
      childRes.status,
      0,
      `Standalone Node probe must exit cleanly without hanging (status=${childRes.status}, signal=${childRes.signal}, stderr=${childRes.stderr})`,
    );
    const parsed = JSON.parse(childRes.stdout.trim());
    assert.equal(parsed.errCode, "ENOENT");
    assert.equal(parsed.leakedCount, 0);
  },
);

test(
  "legacy_electron receipts are strictly honest: full two-origin real Electron client stamps product, partial origins degrade to protocol_smoke and fail closed under --require-product",
  { timeout: 30000 },
  async () => {
    const fixedGit = {
      headSha: "a".repeat(40),
      treeSha: "b".repeat(40),
      baseSha: "c".repeat(40),
      worktreeDirty: false,
    };

    // 1. Both origins + real @areal/client modules on a product-mode backend -> full `product` receipt.
    const fullReceipt = await runDomainContractHarness({
      surfaces: ["legacy_electron"],
      backend: createReferenceDomainsBackend({
        backendMode: "product",
        supportsStagedRuntime: true,
        supportsSecondOriginUpdate: true,
      }),
      gitIdentity: fixedGit,
      requireProductReceipt: true,
    });
    assert.equal(fullReceipt.status, "passed");
    assert.equal(fullReceipt.backendMode, "product");
    assert.equal(fullReceipt.surfaces.legacy_electron.backendMode, "product");
    assert.equal(fullReceipt.surfaces.legacy_electron.realElectronClientModuleLoaded, true);
    assert.equal(fullReceipt.surfaces.legacy_electron.origin1Executed, true);
    assert.equal(fullReceipt.surfaces.legacy_electron.origin1StagedRuntimeVerified, true);
    assert.equal(fullReceipt.surfaces.legacy_electron.origin2Executed, true);
    assert.equal(fullReceipt.surfaces.legacy_electron.skipped, 0);
    assert.deepEqual(fullReceipt.surfaces.legacy_electron.unverifiedOrigins, []);

    // 2. Linux-like environment (no macOS staged_runtime, no origin2 target) -> honest `protocol_smoke`,
    //    and `--require-product` rejects fail-closed!
    const linuxSmokeReceipt = await runDomainContractHarness({
      surfaces: ["legacy_electron"],
      backend: createReferenceDomainsBackend({
        backendMode: "product",
        supportsStagedRuntime: false,
        supportsSecondOriginUpdate: false,
      }),
      gitIdentity: fixedGit,
      requireProductReceipt: false,
    });
    assert.equal(linuxSmokeReceipt.status, "passed");
    assert.equal(linuxSmokeReceipt.backendMode, "protocol_smoke");
    assert.equal(linuxSmokeReceipt.surfaces.legacy_electron.backendMode, "protocol_smoke");
    assert.equal(linuxSmokeReceipt.surfaces.legacy_electron.realElectronClientModuleLoaded, true);
    assert.equal(linuxSmokeReceipt.surfaces.legacy_electron.origin1Executed, true);
    assert.equal(linuxSmokeReceipt.surfaces.legacy_electron.origin1StagedRuntimeVerified, false);
    assert.equal(linuxSmokeReceipt.surfaces.legacy_electron.origin2Executed, false);
    assert.equal(linuxSmokeReceipt.surfaces.legacy_electron.skipped, 2);
    assert.deepEqual(linuxSmokeReceipt.surfaces.legacy_electron.unverifiedOrigins, [
      "origin1_staged_runtime_activation",
      "origin2_staged_v1_to_v2_offer_prepare_apply",
    ]);

    await assert.rejects(
      runDomainContractHarness({
        surfaces: ["legacy_electron"],
        backend: createReferenceDomainsBackend({
          backendMode: "product",
          supportsStagedRuntime: false,
          supportsSecondOriginUpdate: false,
        }),
        gitIdentity: fixedGit,
        requireProductReceipt: true,
      }),
      /Surface legacy_electron emitted non-product backendMode=protocol_smoke/,
    );

    // 3. Single-binary macOS environment (origin1 staged works, origin2 skipped) -> honest `protocol_smoke`,
    //    and `--require-product` rejects fail-closed!
    const singleMacSmokeReceipt = await runDomainContractHarness({
      surfaces: ["legacy_electron"],
      backend: createReferenceDomainsBackend({
        backendMode: "product",
        supportsStagedRuntime: true,
        supportsSecondOriginUpdate: false,
      }),
      gitIdentity: fixedGit,
      requireProductReceipt: false,
    });
    assert.equal(singleMacSmokeReceipt.status, "passed");
    assert.equal(singleMacSmokeReceipt.backendMode, "protocol_smoke");
    assert.equal(singleMacSmokeReceipt.surfaces.legacy_electron.backendMode, "protocol_smoke");
    assert.equal(singleMacSmokeReceipt.surfaces.legacy_electron.origin1StagedRuntimeVerified, true);
    assert.equal(singleMacSmokeReceipt.surfaces.legacy_electron.origin2Executed, false);
    assert.equal(singleMacSmokeReceipt.surfaces.legacy_electron.skipped, 1);
    assert.deepEqual(singleMacSmokeReceipt.surfaces.legacy_electron.unverifiedOrigins, [
      "origin2_staged_v1_to_v2_offer_prepare_apply",
    ]);

    await assert.rejects(
      runDomainContractHarness({
        surfaces: ["legacy_electron"],
        backend: createReferenceDomainsBackend({
          backendMode: "product",
          supportsStagedRuntime: true,
          supportsSecondOriginUpdate: false,
        }),
        gitIdentity: fixedGit,
        requireProductReceipt: true,
      }),
      /Surface legacy_electron emitted non-product backendMode=protocol_smoke/,
    );
  },
);
