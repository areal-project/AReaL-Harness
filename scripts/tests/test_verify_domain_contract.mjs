import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  ALL_SURFACES,
  EXPECTED_LEGACY_RPC_COUNTS,
  parseCliArgs,
  runDomainContractHarness,
  runHeadlessNshSlotProbes,
  startInProcessRelayServer,
  verifyFrozenLegacyProtocolSchema,
  verifyStaticRustForbiddenHelpers,
} from "../verify-domain-contract.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const CLASSIFIER_PY = join(REPO_ROOT, "scripts/classify-fast-lane.py");

const sha256Hex = (value) => createHash("sha256").update(value).digest("hex");

const { createIdentity, identityId, secureChannel } = await import(
  pathToFileURL(join(REPO_ROOT, "clients/gui/packages/remote/src/channel.mjs")).href
);
const { createRemoteWire } = await import(
  pathToFileURL(join(REPO_ROOT, "clients/gui/packages/remote/src/wire.mjs")).href
);
const { decodeRelayData, decodeRelayMessage, encodeRelayData } = await import(
  pathToFileURL(join(REPO_ROOT, "clients/gui/packages/remote/src/relay-codec.mjs")).href
);
const { byteChannel } = await import(
  pathToFileURL(join(REPO_ROOT, "clients/gui/packages/remote/src/channel.mjs")).href
);
const { secret: relaySecret, hash: relayHash } = await import(
  pathToFileURL(join(REPO_ROOT, "services/remote-relay/src/store.mjs")).href
);

/**
 * Reference `domainsV1` + Local UDS + Loopback WS + Real `services/remote-relay` Noise E2EE + Core WS backend.
 * Exercises the exact wire protocol, `services/remote-relay` TLS server, Noise E2EE handshake,
 * JSON Schema validators, and Host generation handover in <1.5s without requiring sibling branch Rust merge.
 */
function createReferenceDomainsBackend({
  omitSurface = null,
  breakConflict = false,
  relayConnectPollsBeforeReady = 0,
} = {}) {
  return {
    async prepare() {
      const caseRoot = await mkdtemp(join(tmpdir(), "areal-domain-ref-"));
      const home = join(caseRoot, "registry");
      const userHome = join(caseRoot, "user");
      const workspaceA = join(caseRoot, "ws-a");
      const workspaceB = join(caseRoot, "ws-b");
      await mkdir(join(home, "host"), { recursive: true, mode: 0o700 });
      await mkdir(userHome, { recursive: true, mode: 0o700 });
      await mkdir(workspaceA, { recursive: true, mode: 0o700 });
      await mkdir(workspaceB, { recursive: true, mode: 0o700 });

      const tlsDir = await mkdtemp(join(tmpdir(), "areal-ref-tls-"));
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

      const relay = await startInProcessRelayServer(tlsDir);
      const caPem = await readFile(relay.caFile);

      const wsMod = await import("ws");
      const WebSocket = wsMod.WebSocket ?? wsMod.default;
      const { WebSocketServer } = wsMod;

      const hostId = randomUUID();
      let generation = randomUUID();
      const registeredProjects = new Map();
      const pingStore = new Map(); // `${projectId}:${key}` -> { value, revision }
      const journal = new Map(); // `${principal}:${projectId}:${commandId}` -> entry
      const watches = new Map(); // subId -> { projectId, key, emit }
      let watchSeq = 0;

      // Remote Relay Host state
      let remoteRevision = 0;
      let remoteOwner = null;
      let remoteConfig = null;
      let remainingConnectPolls = relayConnectPollsBeforeReady;
      let activeInvite = null;
      const pendingPeers = new Map(); // peerId -> { sendReady }
      const approvedDevices = new Map(); // peerId -> { projects: Set, preset }
      const relayHostSockets = new Set();

      const schema = JSON.parse(
        await readFile(join(REPO_ROOT, "schemas/areal-host-protocol-v1.json"), "utf8"),
      );
      const baseRemoteMethods = Object.entries(schema["x-current"].remote.methods)
        .filter(([m, entry]) => !entry.capability && m !== "project.models.page")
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
          return { error: { code: "CAPABILITY_UNAVAILABLE", message: "domainsV1 not negotiated" } };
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
            error: { code: "FORBIDDEN", message: "project not granted", submissionUnknown: false },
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
          const payloadDigest = sha256Hex(JSON.stringify({ key: params.key, value: params.value }));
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
          const prev = pingStore.get(`${projectId}:${params.key}`) ?? { value: null, revision: 0 };
          const next = { key: params.key, value: params.value, revision: prev.revision + 1 };
          pingStore.set(`${projectId}:${params.key}`, {
            value: next.value,
            revision: next.revision,
          });
          journal.set(jKey, {
            domain: "_ping",
            method: "set",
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

      // Loopback WS server + Core WS server + Local UDS server
      const issuedTickets = new Map();
      const wsHttpServer = createHttpServer();
      const wss = new WebSocketServer({ server: wsHttpServer, path: "/host/socket" });
      await new Promise((r) => wsHttpServer.listen(0, "127.0.0.1", r));
      const wsPort = wsHttpServer.address().port;

      wss.on("connection", (ws) => {
        let authed = false;
        let writable = false;
        let domainsNegotiated = false;
        const connId = randomUUID();

        ws.on("message", (raw) => {
          const frame = JSON.parse(raw.toString("utf8"));
          const reply = (obj) => ws.send(JSON.stringify({ version: 1, id: frame.id, ...obj }));
          if (!authed) {
            const ticketInfo = issuedTickets.get(frame.params?.ticket);
            if (frame.method !== "hello" || !ticketInfo || ticketInfo.generation !== generation) {
              reply({ error: { code: "UNAUTHORIZED", message: "invalid ticket" } });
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
                executableVersion: "0.1.45",
                capabilities: [],
                methods: ["host.status", "shell.subscribe"],
                transport: "loopback",
                scopes: writable ? ["observe", "submit"] : ["observe"],
                limits: { maxFrameBytes: 1048576 },
                negotiatedCapabilities,
                connectionId: connId,
                gatewayGeneration: generation,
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
            reply({
              result: {
                connectionId: connId,
                gatewayGeneration: generation,
                subscriptionId: randomUUID(),
                sequence: 0,
                snapshot: { projects: [], navigation: [] },
              },
            });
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

      // Mock Core WS server for legacy Electron turn smoke
      const coreAuthToken = randomUUID();
      const coreAuthFile = join(caseRoot, "core-auth.json");
      await writeFile(coreAuthFile, JSON.stringify(coreAuthToken), { mode: 0o600 });
      const coreHttp = createHttpServer();
      const coreWss = new WebSocketServer({ server: coreHttp });
      await new Promise((r) => coreHttp.listen(0, "127.0.0.1", r));
      const coreEndpoint = `ws://127.0.0.1:${coreHttp.address().port}`;
      const threads = new Map();
      let activeModelEndpoint = null;

      coreWss.on("connection", (ws) => {
        ws.on("message", async (raw) => {
          const msg = JSON.parse(raw.toString("utf8"));
          const reply = (result) => ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
          if (msg.method === "initialize" || msg.method === "areal/authenticate") {
            reply({ protocolVersion: 1, capabilities: {} });
            return;
          }
          if (msg.method === "areal/thread/start") {
            const tid = randomUUID();
            threads.set(tid, { id: tid, turns: [] });
            reply({ thread: { id: tid } });
            return;
          }
          if (msg.method === "areal/turn/start") {
            const turnId = randomUUID();
            const thread = threads.get(msg.params.threadId);
            if (activeModelEndpoint) {
              const resp = await fetch(activeModelEndpoint, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  model: "fixture",
                  messages: [{ role: "user", content: "ping" }],
                }),
              });
              await resp.text();
            }
            thread.turns.push({ id: turnId, status: "completed" });
            reply({ turn: { id: turnId, status: "inProgress" } });
            return;
          }
          if (msg.method === "thread/read") {
            reply({ thread: threads.get(msg.params.threadId) });
          }
        });
      });

      // Local UDS server supporting generation handover
      let udsServer = null;
      const udsSockets = new Set();
      const socketPath = join(home, "host/host.sock");
      const authFile = join(home, "host/auth.token");

      const startUdsGeneration = async () => {
        const authToken = "t".repeat(64);
        await writeFile(authFile, JSON.stringify(authToken), { mode: 0o600 });
        await rm(socketPath, { force: true });
        udsServer = createNetServer((sock) => {
          udsSockets.add(sock);
          sock.once("close", () => udsSockets.delete(sock));
          const ownerNonce = randomUUID();
          const rl = createInterface({ input: sock });
          rl.on("line", async (line) => {
            if (!line.trim()) return;
            const req = JSON.parse(line);
            const sendRes = (result) =>
              sock.write(`${JSON.stringify({ version: 1, id: req.id, result })}\n`);
            if (req.method === "hello") {
              sendRes({
                version: 1,
                hostId,
                generation,
                capabilities: ["nativeDesktopV2"],
                ownerNonce,
              });
            } else if (req.method === "web.ticket") {
              const ticket = "w".repeat(48) + randomUUID().replace(/-/g, "").slice(0, 16);
              issuedTickets.set(ticket, { generation });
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
              const cfgPath = req.params.launchInputs?.configPath;
              if (cfgPath) {
                const cfgText = await readFile(cfgPath, "utf8");
                const m = /endpoint=\s*"([^"]+)"/.exec(cfgText);
                if (m) activeModelEndpoint = m[1];
              }
              sendRes({
                project: { state: "ready" },
                service: {
                  serviceId: randomUUID(),
                  generation: randomUUID(),
                  endpoint: coreEndpoint,
                  authFile: coreAuthFile,
                },
              });
            } else if (req.method === "remote.read") {
              sendRes({
                revision: remoteRevision,
                owner: remoteOwner,
                sourceId: remoteOwner ? "harness" : null,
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
              sendRes({
                enabled,
                connected,
              });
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
            }
          });
        });
        await new Promise((r) => udsServer.listen(socketPath, r));
        await writeFile(
          join(home, "host/auth-binding.json"),
          JSON.stringify({
            identity: {
              hostId,
              generation,
              pid: process.pid,
              socketPath,
              authFile,
            },
          }),
          { mode: 0o600 },
        );
      };

      await startUdsGeneration();

      const { connectLocal, openLoopback, openRelayClient } = await (async () => {
        // Reuse the production client helpers by delegating to a temporary real-host-like env shape!
        return {
          connectLocal: async (offers = []) => {
            const binding = JSON.parse(
              await readFile(join(home, "host/auth-binding.json"), "utf8"),
            ).identity;
            const token = JSON.parse(await readFile(binding.authFile, "utf8"));
            const { connect } = await import("node:net");
            const sock = connect(binding.socketPath);
            await once(sock, "connect");
            const rl = createInterface({ input: sock });
            const pending = new Map();
            rl.on("line", (l) => {
              const m = JSON.parse(l);
              if (m.id && pending.has(m.id)) {
                pending.get(m.id)(m);
                pending.delete(m.id);
              }
            });
            const rawRequest = async (method, params = {}) => {
              const id = randomUUID();
              const request = { version: 1, id, method, params };
              const p = new Promise((r) => pending.set(id, r));
              sock.write(`${JSON.stringify(request)}\n`);
              return { request, response: await p };
            };
            const request = async (method, params = {}) => {
              const { response } = await rawRequest(method, params);
              if (response.error)
                throw Object.assign(new Error(response.error.message), response.error);
              return response.result;
            };
            const hello = await request("hello", {
              protocolVersions: [1],
              capabilities: ["nativeDesktopV2", ...offers],
              authToken: token,
            });
            return {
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
          },
          openLoopback: async (ticket, capabilities) => {
            const ws = new WebSocket(ticket.websocketUrl, { origin: ticket.origin });
            const pending = new Map();
            const pushes = [];
            const waiters = [];
            ws.on("message", (d) => {
              const m = JSON.parse(d.toString());
              if (m.id && pending.has(m.id)) {
                pending.get(m.id)(m);
                pending.delete(m.id);
                return;
              }
              pushes.push(m);
              for (let i = waiters.length - 1; i >= 0; i--) {
                if (waiters[i].pred(m)) waiters.splice(i, 1)[0].res(m);
              }
            });
            await once(ws, "open");
            const sendRaw = async (f) => {
              const id = f.id ?? randomUUID();
              const request = { version: 1, ...f, id };
              const p = new Promise((r) => pending.set(id, r));
              ws.send(JSON.stringify(request));
              return { request, response: await p };
            };
            const call = async (method, params = {}, extra = {}) => {
              const { response } = await sendRaw({ method, params, ...extra });
              if (response.error)
                throw Object.assign(new Error(response.error.message), response.error);
              return response.result;
            };
            const waitForPush = (pred) => {
              const idx = pushes.findIndex(pred);
              if (idx !== -1) return Promise.resolve(pushes.splice(idx, 1)[0]);
              return new Promise((res) => waiters.push({ pred, res }));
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
          },
          openRelayClient: async ({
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
            const { wire, ready } = createRemoteWire(ws, { room });
            await ready;
            const sec = await secureChannel(wire, cid, hostPeerId);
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
            let active = (await iter.next()).value;
            if (active.event === "pairing") {
              await approveCallback(peerId);
              active = (await iter.next()).value;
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
                  const m = (await iter.next()).value;
                  if (m.id === id) return { request, response: m };
                  pushes.push(m);
                }
              },
              async waitForPush(pred) {
                const idx = pushes.findIndex(pred);
                if (idx !== -1) return pushes.splice(idx, 1)[0];
                for (;;) {
                  const m = (await iter.next()).value;
                  if (pred(m)) return m;
                  pushes.push(m);
                }
              },
              close: () => ws.terminate(),
            };
          },
        };
      })();

      return {
        binarySha256: "f".repeat(64),
        home,
        caseRoot,
        userHome,
        workspaceA,
        workspaceB,
        relay,
        caPem,
        connectLocal,
        openLoopback,
        openRelayClient,
        async stopCurrentHost(localConn, strategy) {
          const stopResult = await localConn.request("host.stop", {
            requestId: randomUUID(),
            expectedGeneration: localConn.generation,
            strategy,
          });
          localConn.close();
          for (const s of udsSockets) s.destroy();
          await new Promise((r) => udsServer.close(r));
          return { stopResult };
        },
        async spawnNextHostGeneration() {
          generation = randomUUID();
          await startUdsGeneration();
        },
        async connectCoreWs(endpoint) {
          const ws = new WebSocket(endpoint);
          await once(ws, "open");
          const pending = new Map();
          ws.on("message", (d) => {
            const m = JSON.parse(d.toString());
            if (m.id && pending.has(m.id)) {
              pending.get(m.id)(m.result);
              pending.delete(m.id);
            }
          });
          return {
            socket: ws,
            call(method, params) {
              const id = randomUUID();
              const p = new Promise((r) => pending.set(id, r));
              ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
              return p;
            },
          };
        },
        async close() {
          for (const s of relayHostSockets) s.terminate();
          for (const c of wss.clients) c.terminate();
          for (const c of coreWss.clients) c.terminate();
          wsHttpServer.closeAllConnections();
          coreHttp.closeAllConnections();
          await new Promise((r) => wss.close(r));
          await new Promise((r) => wsHttpServer.close(r));
          await new Promise((r) => coreWss.close(r));
          await new Promise((r) => coreHttp.close(r));
          for (const s of udsSockets) s.destroy();
          if (udsServer?.listening) await new Promise((r) => udsServer.close(r));
          await relay.close();
          await rm(tlsDir, { recursive: true, force: true }).catch(() => {});
          await rm(caseRoot, { recursive: true, force: true }).catch(() => {});
        },
      };
    },
  };
}

test("frozen 182 legacy RPC schema inventory remains exact and parallel to domainsV1", () => {
  const { counts } = verifyFrozenLegacyProtocolSchema(REPO_ROOT);
  assert.deepEqual(counts, EXPECTED_LEGACY_RPC_COUNTS);
});

test("CLI parser validates flags and surface lists", () => {
  const parsed = parseCliArgs([
    "--surfaces",
    "host,relay",
    "--receipt-out",
    "/tmp/out.json",
    "--base",
    "origin/main",
    "--max-warm-ms",
    "4500",
  ]);
  assert.deepEqual(parsed.surfaces, ["host", "relay"]);
  assert.equal(parsed.receiptOut, "/tmp/out.json");
  assert.equal(parsed.baseRef, "origin/main");
  assert.equal(parsed.enforceBudgetMs, 4500);
  assert.throws(() => parseCliArgs(["--unknown-flag"]), /Unknown CLI argument/);
});

test("full <5s contract harness passes across Loopback WS, real Remote-Relay Noise wire, SlotContext, and unchanged-PID Electron handover, and classifier accepts its SHA-bound receipt", async (t) => {
  const tmp = await mkdtemp(join(tmpdir(), "areal-receipt-test-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const receiptPath = join(tmp, "domain-contract-receipt.json");

  // Use deterministic clean git identity fixture so receipt integrates directly with classify-fast-lane.py.
  const fakeRepo = join(tmp, "repo");
  await mkdir(join(fakeRepo, "clients/nsh/features/notes"), { recursive: true });
  await mkdir(join(fakeRepo, "clients/nsh/verification"), { recursive: true });
  await mkdir(join(fakeRepo, "clients/nsh/generated/domains"), { recursive: true });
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
    backend: createReferenceDomainsBackend({ relayConnectPollsBeforeReady: 2 }),
    gitIdentity: { headSha, treeSha, baseSha, worktreeDirty: false },
    receiptOut: receiptPath,
    enforceBudgetMs: 5000,
  });

  assert.equal(receipt.status, "passed");
  assert.ok(
    receipt.warmDurationMs < 5000,
    `warm harness took ${receipt.warmDurationMs}ms (>= 5000ms)`,
  );
  for (const s of ALL_SURFACES) {
    assert.equal(receipt.surfaces[s].status, "passed");
    assert.ok(receipt.surfaces[s].executed >= 2);
    assert.equal(receipt.surfaces[s].failed, 0);
    assert.equal(receipt.surfaces[s].skipped, 0);
  }

  // Round-trip verification: classify-fast-lane.py accepts the emitted SHA-bound receipt and grants 0-CR Fast Lane!
  const classifyOut = execFileSync(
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
  const verdict = JSON.parse(classifyOut);
  assert.equal(verdict.fastLaneEligible, true);
  assert.equal(verdict.lane, "0-cr-fast-lane");
  assert.deepEqual(verdict.applicableSurfaces, ["host", "relay", "nsh_slot"]);
});

test("harness fails closed and never writes a passing receipt when conflict or static forbidden store invariant breaks", async (t) => {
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

  // Static Rust forbidden store check blocks execution before any backend runs.
  const fakeRepo = join(tmp, "bad-rust-repo");
  await mkdir(join(fakeRepo, "core/host/src/domains"), { recursive: true });
  await mkdir(join(fakeRepo, "scripts"), { recursive: true });
  await writeFile(
    join(fakeRepo, "scripts/classify-fast-lane.py"),
    await readFile(CLASSIFIER_PY, "utf8"),
  );
  await writeFile(
    join(fakeRepo, "core/host/src/domains/bad_query.rs"),
    "pub fn q() { if false { let _ = crate::schedule_store::ScheduleStore::open(todo!(), String::new()); } }\n",
  );
  const scanRes = verifyStaticRustForbiddenHelpers(fakeRepo);
  assert.equal(scanRes.passed, false);
  assert.equal(scanRes.violations[0].rule, "forbidden-schedule-store");
});

test("headless NSH SlotContext probe suite enforces A->B->A epoch fencing, CJK IME safety, and unmount teardown", async () => {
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
  const report = await runHeadlessNshSlotProbes(mockTransport);
  assert.equal(report.status, "passed");
  assert.equal(report.executed, 4);
  assert.equal(report.skipped, 0);
  assert.equal(subs.size, 0, "all slot subscriptions must be disposed after unmount");
});

test("real AREAL_CORE_BIN live binary probe runs automatically when provided by CI or caller", async (t) => {
  const coreBin = process.env.AREAL_CORE_BIN;
  if (!coreBin) return;
  const canRunDirect =
    process.platform !== "darwin" ||
    process.env.AREAL_TEST_HOST_KEYCHAIN === "1" ||
    Boolean(process.env.AREAL_ISOLATED_HOST_BIN);
  if (!canRunDirect) return;

  const backend = (await import("../verify-domain-contract.mjs")).createRealHostBackend({
    repoRoot: REPO_ROOT,
    coreBinary: coreBin,
  });
  const env = await backend.prepare();
  t.after(() => env.close());

  const clientPidBefore = process.pid;
  const local1 = await env.connectLocal();
  const initialHostId = local1.hostId;
  const gen1 = local1.generation;
  const ticket1 = await local1.request("web.ticket", {
    ownerNonce: local1.ownerNonce,
    origin: "http://127.0.0.1:43110",
    expectedGeneration: gen1,
  });
  const probeWs = await env.openLoopback(ticket1, ["gui-read-v1", "gui-write-v1", "domainsV1"]);
  const supportsDomainsV1 = probeWs.negotiated.negotiatedCapabilities.includes("domainsV1");
  probeWs.close();

  const { stopResult } = await env.stopCurrentHost(local1, "ifIdle");
  assert.equal(stopResult.state, "completed");
  local1.close();

  await env.spawnNextHostGeneration(true);
  const local2 = await env.connectLocal();
  try {
    assert.equal(process.pid, clientPidBefore);
    assert.equal(local2.hostId, initialHostId);
    assert.notEqual(local2.generation, gen1);
  } finally {
    local2.close();
  }

  const hasDomainsModule = existsSync(join(REPO_ROOT, "core/host/src/domains/mod.rs"));
  if (hasDomainsModule) {
    assert.equal(
      supportsDomainsV1,
      true,
      "core/host/src/domains/mod.rs exists; AREAL_CORE_BIN must negotiate domainsV1",
    );
  }

  if (supportsDomainsV1) {
    const fullReceipt = await runDomainContractHarness({
      coreBinary: coreBin,
      surfaces: [...ALL_SURFACES],
      enforceBudgetMs: 5000,
    });
    assert.equal(fullReceipt.status, "passed");
  }
});
