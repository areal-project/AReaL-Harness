import { execFile, spawn } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { respondToSessionName } from "../../../scripts/model-fixture.mjs";

const execFileAsync = promisify(execFile);
const nshDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = resolve(nshDir, "../..");

export const ISOLATED_HOME_ENV_KEYS = Object.freeze([
  "AREAL_HARNESS_HOME",
  "AREAL_HARNESS_SERVICE_HOME",
  "AREAL_CORE_HOME",
  "AREAL_GUI_USER_DATA",
  "AREAL_CORE_USER_HOME",
]);

export function parseIsolatedDevArgs(argv = process.argv.slice(2), env = process.env) {
  const smokeArg = argv.find((arg) => arg.startsWith("--smoke-seconds="));
  const smokeSeconds = smokeArg
    ? Number(smokeArg.slice("--smoke-seconds=".length))
    : Number(env.AREAL_NSH_DEV_SMOKE_SECONDS ?? 0);
  const swarmSmoke = argv.includes("--swarm");
  const webTicketFixture = argv.includes("--web-ticket-fixture");
  const explicitBinary = argv.find((arg) => !arg.startsWith("--"));
  const binary = resolve(explicitBinary || join(repoRoot, "target/debug/areal"));
  return {
    smokeSeconds,
    swarmSmoke,
    webTicketFixture,
    binary,
  };
}

/**
 * Builds isolated Host & NSH child environments (`B5`):
 * - In default native-parent mode (`!webTicketFixture`), explicitly clears/unsets any inherited
 *   `AREAL_NSH_TICKET_FILE` from both `hostEnv` and `nshEnv` and passes all 4 isolated `AREAL_*_HOME`
 *   directories plus `AREAL_EXPECTED_HOST_ID` so `SessionBridge.connectHost()` attaches natively
 *   with a real `nativeParent` handle (while preserving toolchain caches on `nshEnv`).
 * - Web-ticket pairing fixture remains strictly gated behind `--web-ticket-fixture` (or `--swarm` Node harness).
 */
export function createIsolatedDevEnv({
  root,
  baseEnv = process.env,
  webTicketFixture = false,
  swarmSmoke = false,
  expectedHostId,
}) {
  const isolatedDirs = {
    AREAL_HARNESS_HOME: join(root, "home"),
    AREAL_HARNESS_SERVICE_HOME: join(root, "registry"),
    AREAL_CORE_HOME: join(root, "core"),
    AREAL_CORE_USER_HOME: root,
    AREAL_GUI_USER_DATA: join(root, "gui"),
  };
  const ticketFilePath = join(root, "ticket");

  const hostEnv = {
    ...(swarmSmoke ? { AREAL_SWARM_V1: "1" } : {}),
    PATH: baseEnv.PATH,
    HOME: root,
    LANG: "C.UTF-8",
    TMPDIR: join(root, "tmp"),
    ...isolatedDirs,
    XDG_CONFIG_HOME: join(root, "config"),
    XDG_CACHE_HOME: join(root, "cache"),
    OTEL_SDK_DISABLED: "true",
    NO_PROXY: "127.0.0.1,localhost",
  };
  if (webTicketFixture || swarmSmoke) {
    hostEnv.AREAL_NSH_TICKET_FILE = ticketFilePath;
  } else {
    delete hostEnv.AREAL_NSH_TICKET_FILE;
  }

  const nshEnv = {
    ...baseEnv,
    ...isolatedDirs,
    OTEL_SDK_DISABLED: "true",
    NO_PROXY: "127.0.0.1,localhost",
  };
  if (expectedHostId) {
    nshEnv.AREAL_EXPECTED_HOST_ID = expectedHostId;
  } else {
    delete nshEnv.AREAL_EXPECTED_HOST_ID;
  }
  if (webTicketFixture) {
    nshEnv.AREAL_NSH_TICKET_FILE = ticketFilePath;
  } else {
    delete nshEnv.AREAL_NSH_TICKET_FILE;
  }

  return {
    isolatedDirs,
    ticketFilePath,
    hostEnv,
    nshEnv,
  };
}

export function verifyIsolatedHostIdentity({ bindingIdentity, statusTarget, expectedPid }) {
  const hostId = typeof bindingIdentity?.hostId === "string" ? bindingIdentity.hostId.trim() : "";
  const generation =
    typeof bindingIdentity?.generation === "string" ? bindingIdentity.generation.trim() : "";
  if (!hostId || !generation) {
    throw new Error("Isolated Host auth-binding.json is missing hostId or generation");
  }
  if (expectedPid !== undefined && bindingIdentity?.pid !== expectedPid) {
    throw new Error(
      `Isolated Host PID mismatch in auth-binding.json: expected ${expectedPid}, got ${String(bindingIdentity?.pid)}`,
    );
  }
  if (statusTarget) {
    if (statusTarget.hostId !== hostId) {
      throw new Error(
        `Isolated Host ID mismatch: auth-binding=${hostId}, status=${String(statusTarget.hostId)}`,
      );
    }
    if (statusTarget.generation !== generation) {
      throw new Error(
        `Isolated Host generation mismatch: auth-binding=${generation}, status=${String(statusTarget.generation)}`,
      );
    }
    if (expectedPid !== undefined && statusTarget.pid !== expectedPid) {
      throw new Error(
        `Isolated Host status PID mismatch: expected ${expectedPid}, got ${String(statusTarget.pid)}`,
      );
    }
  }
  return { hostId, generation };
}

async function until(check, label, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(50);
  }
  throw new Error(`Timeout: ${label}`);
}

function exitedPid(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    if (error.code === "ESRCH") return true;
    throw error;
  }
}

function extractLastUserText(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const entry = messages[i];
    if (entry?.role !== "user") continue;
    if (typeof entry.content === "string") return entry.content;
    if (Array.isArray(entry.content)) {
      const joined = entry.content
        .map((part) => (typeof part?.text === "string" ? part.text : ""))
        .join("");
      if (joined) return joined;
    }
  }
  return "";
}

async function main() {
  const { smokeSeconds, swarmSmoke, webTicketFixture, binary } = parseIsolatedDevArgs();
  if (!existsSync(binary)) {
    console.error(
      `Missing areal binary at ${binary}.\nRun \`.agents/scripts/with-ci-env.sh make build\` first.`,
    );
    process.exit(1);
  }

  const root = await realpath(await mkdtemp("/tmp/areal-nsh-live-"));
  const workspace = join(root, "workspace");
  const initialEnv = createIsolatedDevEnv({
    root,
    baseEnv: process.env,
    webTicketFixture,
    swarmSmoke,
  });
  const env = initialEnv.hostEnv;

  const runCli = async (...args) => {
    const promise = execFileAsync(binary, args, { cwd: workspace, env, timeout: 60000 });
    promise.child.stdin?.end();
    return JSON.parse((await promise).stdout);
  };

  const ownedPids = new Set();
  async function recordHostChildren(pid) {
    const { stdout } = await execFileAsync("ps", ["-axo", "pid=,ppid="], { env });
    const rows = stdout
      .trim()
      .split("\n")
      .map((line) => line.trim().split(/\s+/).map(Number));
    ownedPids.add(pid);
    for (let size = 0; size !== ownedPids.size; ) {
      size = ownedPids.size;
      for (const [child, parent] of rows) if (ownedPids.has(parent)) ownedPids.add(child);
    }
  }

  // 本地确定性流式模型：按段吐出 Markdown + 代码块 + 中文，供真机实窗对比流式渲染与 IME。
  const model = createServer(async (req, res) => {
    try {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      if (respondToSessionName(body, res)) return;
      const prompt = extractLastUserText(body).trim();
      const isSeed = prompt.includes("Seed isolated NSH comparison thread");
      const chunks = isSeed
        ? [
            "### 已连入真实隔离 Host（`native-parent` + `domainsV1` + `conversationTextAppendV1`）\n\n",
            "你可以直接在下方输入框用**系统中文拼音输入法**发送任意问题，本机隔离模型会逐段流式返回 Markdown 与代码块。",
          ]
        : [
            `### 收到真实 Host 请求\n\n> ${prompt.slice(0, 120) || "（空内容）"}\n\n`,
            "以下回复经 **真实隔离 `areal host run` → `conversationTextAppendV1` → Rust `SessionBridge` → 原生 `TextView`** 逐段流式抵达：\n\n",
            "```rust\n",
            "pub fn stream_delta(target: &mut String, append: &str) {\n",
            "    target.push_str(append);\n",
            "}\n",
            "```\n\n",
            "| 维度 | 说明 |\n| --- | --- |\n",
            "| 传输通道 | 原生父连接 `connectHost` + Loopback WebSocket |\n",
            "| 增量协议 | `conversationTextAppendV1` + `domainsV1` |\n",
            "| 中文 IME | 组合态按 Enter 不误发，按 Esc 仅取消候选 |\n",
          ];

      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const content of chunks) {
        res.write(
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason: null }] })}\n\n`,
        );
        if (!isSeed) await delay(90);
      }
      res.end(
        'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      );
    } catch {
      res.destroy();
    }
  });

  let hostProc;
  let hostExited;
  let bindingIdentity;
  let expectedHostId;
  let generation;
  let nshProc;
  let refreshTimer;

  async function launchDesktop({ nshEnv, refreshTicket, origin }) {
    if (webTicketFixture && refreshTicket) {
      await refreshTicket();
      refreshTimer = setInterval(() => {
        void refreshTicket().catch(() => {});
      }, 20000);
      refreshTimer.unref?.();
    }

    const modeLabel = webTicketFixture ? "web-ticket-fixture" : "native-parent";
    console.log(
      `Isolated Host ready (${origin}, hostId=${expectedHostId}, mode=${modeLabel}); launching \`scripts/nsh.sh dev .\` in ${nshDir}`,
    );
    nshProc = spawn("./scripts/nsh.sh", ["dev", "."], {
      cwd: nshDir,
      env: nshEnv,
      stdio: "inherit",
      detached: true,
    });

    const stopNsh = () => {
      if (!nshProc?.pid || nshProc.exitCode !== null || nshProc.signalCode !== null) return;
      try {
        process.kill(-nshProc.pid, "SIGTERM");
      } catch {
        try {
          nshProc.kill("SIGTERM");
        } catch {
          // 已退出。
        }
      }
    };
    const onSignal = () => stopNsh();
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);

    let smokeTimer;
    if (smokeSeconds > 0) {
      smokeTimer = setTimeout(() => {
        console.log(
          `Smoke timeout (${smokeSeconds}s) reached; stopping nsh dev and isolated Host…`,
        );
        stopNsh();
      }, smokeSeconds * 1000);
    }
    await once(nshProc, "exit");
    if (smokeTimer) clearTimeout(smokeTimer);
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
  }

  async function cleanup() {
    if (refreshTimer) clearInterval(refreshTimer);
    try {
      if (hostProc?.pid && hostProc.exitCode === null && hostProc.signalCode === null) {
        await recordHostChildren(hostProc.pid);
        try {
          if (generation) {
            await runCli(
              "host",
              "stop",
              "--expected-generation",
              generation,
              "--cancel",
              "--json",
            );
          } else {
            hostProc.kill("SIGTERM");
          }
        } finally {
          await until(
            () => hostProc.exitCode !== null || hostProc.signalCode !== null,
            "owned Host exit",
          ).catch(() => hostProc.kill("SIGTERM"));
          await hostExited;
        }
      }
      await until(() => [...ownedPids].every(exitedPid), "owned Host process tree exit");
    } finally {
      model.closeAllConnections();
      if (model.listening) await new Promise((done) => model.close(done));
      await promisify(execFile)("chmod", ["-R", "u+rwX", root]);
      await rm(root, { recursive: true, force: true });
    }
    console.log("Cleanup complete: isolated Host, Core and temporary directory removed.");
  }

  try {
    for (const dir of [
      workspace,
      env.TMPDIR,
      env.AREAL_HARNESS_HOME,
      env.AREAL_HARNESS_SERVICE_HOME,
      env.AREAL_CORE_HOME,
      env.AREAL_GUI_USER_DATA,
    ]) {
      await mkdir(dir, { mode: 0o700, recursive: true });
    }
    model.listen(0, "127.0.0.1");
    await once(model, "listening");
    const config = join(root, "fixture.toml");
    await writeFile(
      config,
      `schema_version=1\n[model]\ncatalog_version=1\nprovider="fixture"\nname="fixture"\n[model.providers.fixture]\nprotocol="chat-completions"\nendpoint="http://127.0.0.1:${model.address().port}/v1/chat/completions"\nmodels=[{id="fixture",enabled=true}]\n`,
    );

    hostProc = spawn(binary, ["host", "run"], { cwd: root, env, stdio: "ignore" });
    hostExited = once(hostProc, "exit");
    await until(async () => {
      const bytes = await readFile(
        join(env.AREAL_HARNESS_SERVICE_HOME, "host/auth-binding.json"),
        "utf8",
      ).catch((error) => {
        if (error.code !== "ENOENT") throw error;
      });
      if (!bytes) return false;
      const identity = JSON.parse(bytes).identity;
      if (identity.pid !== hostProc.pid) return false;
      bindingIdentity = identity;
      generation = identity.generation;
      return true;
    }, "isolated Host descriptor");

    await runCli(
      "exec",
      "Seed isolated NSH comparison thread",
      "--output-format",
      "json",
      "--no-session-name",
      "--workspace",
      workspace,
      "--config",
      config,
      "--allow-write",
      "--permissions",
      "YOLO",
    );
    const status = await runCli("host", "status", "--json");
    const verifiedHost = verifyIsolatedHostIdentity({
      bindingIdentity,
      statusTarget: status.target,
      expectedPid: hostProc.pid,
    });
    expectedHostId = verifiedHost.hostId;
    generation = verifiedHost.generation;

    const project = status.projects.find((p) => p.registration.workspace === workspace);
    const service = project?.service;
    if (service?.hostPid) ownedPids.add(service.hostPid);
    if (service?.corePid) ownedPids.add(service.corePid);

    const { origin } = await runCli("web", "--json");
    const { nshEnv } = createIsolatedDevEnv({
      root,
      baseEnv: process.env,
      webTicketFixture,
      swarmSmoke,
      expectedHostId,
    });

    if (webTicketFixture || swarmSmoke) {
      const keys = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
      const { x, y } = keys.publicKey.export({ format: "jwk" });
      const publicKey = Buffer.concat([
        Buffer.from([4]),
        Buffer.from(x, "base64url"),
        Buffer.from(y, "base64url"),
      ]).toString("base64url");

      const auth = async (method, body) => {
        const res = await fetch(`${origin}/host/auth/${method}`, {
          method: "POST",
          headers: { origin, "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        if (!res.ok) throw new Error(`Host auth ${method} failed (${res.status})`);
        return res.json();
      };

      const pairing = await auth("challenge", { publicKey });
      await runCli("host", "web", "approve", pairing.requestId, "--scope", "observe,submit");

      const refreshTicket = async () => {
        const { hostId, nonce } = await auth("challenge", { publicKey });
        if (hostId !== expectedHostId) {
          throw new Error(`Expected isolated Host ${expectedHostId}, challenge returned ${hostId}`);
        }
        const signature = sign("sha256", Buffer.from(`${hostId}\n${nonce}\n${origin}`), {
          key: keys.privateKey,
          dsaEncoding: "ieee-p1363",
        }).toString("base64url");
        const ticket = {
          principal: "isolated-web",
          ...(await auth("ticket", { publicKey, nonce, signature })),
        };
        const nextFile = join(root, "next-ticket");
        await writeFile(nextFile, JSON.stringify(ticket), { mode: 0o600 });
        await rename(nextFile, env.AREAL_NSH_TICKET_FILE);
      };

      if (swarmSmoke) {
        const { runSwarm } = await import("../tests/swarm-live.mjs");
        await runSwarm({
          workspace,
          env,
          service,
          logicalProjectId: project.registration.projectId,
          until,
          ticket: async () => {
            await refreshTicket();
            return JSON.parse(await readFile(env.AREAL_NSH_TICKET_FILE, "utf8"));
          },
        });
      } else {
        await launchDesktop({ nshEnv, refreshTicket, origin });
      }
    } else {
      await launchDesktop({ nshEnv, refreshTicket: null, origin });
    }
  } finally {
    await cleanup();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
