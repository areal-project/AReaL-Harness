#!/usr/bin/env node
/**
 * AReaL-Harness 隔离验收控制助手：
 *   launch        在独立临时目录启动真实 Host（可选 Electron）与本地确定性模型
 *   doctor        只读体检：核对构建哈希、Host 身份/代际、监听端口与本地服务状态
 *   approve-web   批准隔离 Host 上的浏览器设备配对请求
 *   cli           在本次隔离环境变量中运行任意 `areal ...` 子命令（不碰 ~/.areal）
 *   core-thread   复用 core-observation.mjs 读取权威 Core Thread 状态
 *   model-log     读取本次本地确定性模型收到的出站请求元数据（不含凭据）
 *   cleanup       按原 hostId/generation 与已记录 PID 清理本次实例，保留证据目录
 */
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, readdir, realpath, rm, stat, writeFile, appendFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const SCRIPT_PATH = fileURLToPath(import.meta.url);
const REPO_ROOT = resolve(dirname(SCRIPT_PATH), "../..");
const GUI_ROOT = join(REPO_ROOT, "clients/gui");

function usage(exitCode = 2) {
  const write = exitCode === 0 ? console.log : console.error;
  write(
    [
      "Usage: node scripts/verify/verify-env.mjs <command> [options]",
      "",
      "Isolated verification environment helper (never touches ~/.areal or live GUI data).",
      "",
      "Commands:",
      "  launch       Start isolated Host (+ optional headless web parent, Electron desktop, or local SSE model)",
      "               [--mode web|desktop|host] [--name <id>] [--evidence <dir>]",
      "               [--no-model] [--extra-models m1,m2]",
      "               [--live-config <toml> | --live-endpoint <url> --live-model <id>",
      "                [--live-provider <name>] [--live-protocol <proto>] [--live-api-key-env <ENV>]]",
      "  doctor       Read-only check of build receipts, Host identity/generation, HTTP readiness, devices, services",
      "               --session <session.json> [--skip-build-check]",
      "  approve-web  Approve a browser device pairing request on the isolated Host",
      "               --session <session.json> <requestId> [--scope observe,submit,approve,manage]",
      "  cli          Run any `areal` CLI subcommand inside the isolated environment",
      "               --session <session.json> -- <areal-args...>",
      "  core-thread  Read authoritative Core thread state via clients/gui/scripts/support/core-observation.mjs",
      "               --session <session.json> --thread <threadId> [--workspace <dir>] [--out <file>]",
      "  model-log    Print outbound request metadata recorded by the local deterministic model server",
      "               --session <session.json>",
      "  cleanup      Stop owned processes by recorded identity/PID, delete scratch, preserve evidenceDir",
      "               --session <session.json>",
      "",
      "Companion scripts under scripts/verify/:",
      "  p0-ux-scorecard.mjs           End-to-end P0 conversation & composer UX scorecard",
      "  live-gui-hunter.mjs           Exploratory live GUI sweep + Action-Delta evidence packs",
      "  real-model-gui-scenarios.mjs  Multi-step tool/approval/streaming/pause-resume scenarios",
      "  long-task-soak.mjs            Multi-cycle desktop/web disconnect, UNKNOWN, and leak soak",
      "  patrol-runner.mjs             Orchestrated patrol (hunter + scenarios + soak + oracle brief)",
      "  oracle-verdict.mjs            Zero-source defect oracle brief preparation and validation",
      "  features/*.md                 Feature recipes and stable semantic handles",
    ].join("\n"),
  );
  process.exit(exitCode);
}

function parseFlags(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--") {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i += 1;
      }
    } else {
      positional.push(arg);
    }
  }
  return { flags, positional };
}

function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    return true;
  }
}

async function waitUntil(fn, timeoutMs = 30_000, intervalMs = 150) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const result = await fn();
      if (result) return result;
    } catch (error) {
      lastError = error;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  if (lastError) throw lastError;
  throw new Error(`Timed out after ${timeoutMs}ms`);
}

async function readJsonOptional(filePath) {
  try {
    return JSON.parse(await readFile(filePath, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

export async function readHostIdentity(serviceHome) {
  const binding = await readJsonOptional(join(serviceHome, "host/auth-binding.json"));
  if (binding?.identity?.hostId && binding?.identity?.generation) {
    return binding.identity;
  }
  return null;
}

async function unlockTree(dir) {
  await chmod(dir, 0o700).catch(() => {});
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    if (entry.isSymbolicLink()) continue;
    const target = join(dir, entry.name);
    if (entry.isDirectory()) await unlockTree(target);
  }
}

export function buildIsolatedEnv(scratch, coreBin, configPath, { liveApiKeyEnvName = null } = {}) {
  const env = { ...process.env };
  // 清除可能从宿主环境泄露的 AReaL 变量，确保完全隔离。
  for (const key of Object.keys(env)) {
    if (key.startsWith("AREAL_")) delete env[key];
  }
  delete env.ELECTRON_RUN_AS_NODE;
  // 若显式启用了真实模型模式，仅透传用户指定的单个凭据环境变量（绝不落盘进 session.json 或日志）。
  if (liveApiKeyEnvName && process.env[liveApiKeyEnvName]?.trim()) {
    env[liveApiKeyEnvName] = process.env[liveApiKeyEnvName];
  }
  const registry = join(scratch, "registry");
  const noProxy = [env.NO_PROXY, env.no_proxy, "127.0.0.1", "localhost"].filter(Boolean).join(",");
  return {
    ...env,
    HOME: join(scratch, "home"),
    TMPDIR: "/tmp",
    NO_PROXY: noProxy,
    no_proxy: noProxy,
    AREAL_GUI: "workbench",
    AREAL_BACKEND: "areal",
    AREAL_CORE_BIN: coreBin,
    AREAL_CORE_HOME: join(scratch, "core"),
    AREAL_CORE_USER_HOME: join(scratch, "home"),
    AREAL_HARNESS_HOME: registry,
    AREAL_HARNESS_CONFIG: configPath,
    AREAL_HARNESS_SERVICE_HOME: registry,
    AREAL_CORE_CONFIG_HOME: registry,
    AREAL_CORE_CONFIG: configPath,
    AREAL_GUI_USER_DATA: join(scratch, "electron"),
  };
}

/** 内部子进程模式：运行本地确定性 OpenAI-compatible SSE 模型服务，不接触外网或真实凭据。 */
async function runInternalModelServer(metaFile, logFile, extraModelsCsv) {
  const modelIds = ["fixture", ...(extraModelsCsv ? extraModelsCsv.split(",").filter(Boolean) : [])];
  const heldResponses = new Set();
  const reply = "## 已添加 clamp\n\n在 `src/math.ts` 加了 `clamp`，并补了边界测试。";
  const server = createServer((req, res) => {
    if (req.method === "GET" && req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, pid: process.pid, models: modelIds }));
      return;
    }
    if (req.method === "GET" && req.url?.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: modelIds.map((id) => ({ id, object: "model" })) }));
      return;
    }
    if (req.method === "GET" && req.url === "/vitest-version") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("5.0.5\n");
      return;
    }
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const request = JSON.parse(body || "{}");
      const messages = request.messages ?? [];
      const tools = (request.tools ?? []).map((tool) => tool.function?.name);
      const extractText = (content) =>
        Array.isArray(content)
          ? content
              .filter((part) => part.type === "text")
              .map((part) => part.text)
              .join("")
          : String(content ?? "");
      const isRuntimeContext = (text) => text.startsWith("AReaL runtime context (not a user request):");
      let lastUser = -1;
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        if (messages[i].role === "user" && !isRuntimeContext(extractText(messages[i].content))) {
          lastUser = i;
          break;
        }
      }
      if (lastUser === -1) lastUser = messages.map((m) => m.role).lastIndexOf("user");
      const userText = lastUser >= 0 ? extractText(messages[lastUser].content) : "";
      const naming = messages.some(
        (m) =>
          m.role === "system" &&
          JSON.stringify(m.content).includes("Generate a concise semantic session title"),
      );
      void appendFile(
        logFile,
        JSON.stringify({
          ts: new Date().toISOString(),
          model: request.model ?? null,
          stream: Boolean(request.stream),
          toolCount: tools.length,
          naming,
          userText: String(userText).slice(0, 200),
        }) + "\n",
      ).catch(() => {});

      const chunk = (delta, finish = null) =>
        `data: ${JSON.stringify({ id: "verify", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
      const call = (id, name, args) =>
        chunk({
          tool_calls: [
            { index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } },
          ],
        }) + chunk({}, "tool_calls");

      if (!request.stream) {
        res.writeHead(200, { "content-type": "application/json" });
        const content = naming
          ? "Demo session"
          : `VERIFIED_DIRECT_OK:${request.model ?? "fixture"}`;
        res.end(
          JSON.stringify({
            id: "verify-sync",
            object: "chat.completion",
            choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
          }),
        );
        return;
      }

      res.writeHead(200, { "content-type": "text/event-stream" });
      const toolResults = messages.slice(lastUser).filter((m) => m.role === "tool").length;

      if (naming) {
        res.write(chunk({ content: "Demo session" }) + chunk({}, "stop"));
      } else if (messages.length === 1 && userText === "Reply with OK.") {
        res.write(chunk({ content: "OK" }) + chunk({}, "stop"));
      } else if (userText === "触发可取消的长任务") {
        res.write(chunk({ content: "正在处理长任务…" }));
        heldResponses.add(res);
        // 请求体读完也会触发 req.close；只有响应关闭才代表观察中的模型流已结束。
        res.once("close", () => {
          heldResponses.delete(res);
        });
        return;
      } else if (String(userText).includes("[slow-rich-stream]")) {
        // 模拟真实大模型 6 秒慢流式输出（含长段落、宽表格、代码块与 Mermaid），用于并发交互回归。
        const chunks = [
          "## 慢流式并发压测报告\n\n第一段：正在模拟真实外部模型的多段流式输出，用于验证用户上滑阅读历史时滚动容器不会被强行拉回底部，同时验证输入排队与侧边对话不会撕裂主会话状态。\n\n",
          "第二段：补充更多上下文行数以确保消息视口产生足够的可滚动高度。\n- 要点 1：流式增量渲染期间禁止抢占用户手动滚动位置。\n- 要点 2：输入框排队消息必须稳定保留并按序触发下一轮。\n- 要点 3：Side Chat 与主线程必须严格隔离各自的 Thread ID。\n\n",
          "### 关键不变量对照表\n\n| 场景维度 | 0-Token 确定性断言 | 模型 Oracle 裁判 | 状态 |\n| --- | --- | --- | --- |\n| 权限审批 | 批准前磁盘零副作用、批准后真实落盘 | 审批卡片后果可读 | 正常 |\n| 慢流式阅读 | 上滑后 scrollTop 不回弹到底部 | 富文本表格与代码不截断 | 正常 |\n| 排队并发 | 排队行可见且顺序执行不丢稿 | 状态指示诚实无残影 | 正常 |\n\n",
          "### 示例代码块\n\n```ts\nexport function clamp(value: number, min: number, max: number): number {\n  if (min > max) throw new RangeError('min must be <= max');\n  return Math.min(max, Math.max(min, value));\n}\n\nexport function formatRate(ok: number, total: number): string {\n  return total <= 0 ? '0.0%' : `${((ok / total) * 100).toFixed(1)}%`;\n}\n```\n\n",
          "### 执行流程图\n\n```mermaid\nflowchart LR\n  A[User Prompt] --> B[Real Host & Core]\n  B --> C{Streaming + Tools}\n  C --> D[Evidence Pack]\n  D --> E[Amnesia Oracle]\n```\n\n",
          "更多补充说明段落 A：确认长回复在滚动容器中自然延展，刷新页面后能与 Core 权威状态完全对齐。\n\n",
          "更多补充说明段落 B：确认排队消息不会覆盖当前流式内容，也不会触发重复发送或未定义错误。\n\n",
          "结论：所有并发流式不变量已输出完成（STREAM_CONCURRENCY_COMPLETE）。\n",
        ];
        heldResponses.add(res);
        let idx = 0;
        res.write(chunk({ content: chunks[idx] }));
        idx += 1;
        const timer = setInterval(() => {
          if (res.writableEnded || res.destroyed) {
            clearInterval(timer);
            heldResponses.delete(res);
            return;
          }
          if (idx < chunks.length) {
            res.write(chunk({ content: chunks[idx] }));
            idx += 1;
          } else {
            clearInterval(timer);
            heldResponses.delete(res);
            res.write(chunk({}, "stop"));
            res.end("data: [DONE]\n\n");
          }
        }, 700);
        res.once("close", () => {
          clearInterval(timer);
          heldResponses.delete(res);
        });
        return;
      } else if (String(userText).includes("[real-cmd-reject]")) {
        if (toolResults === 0) {
          res.write(
            call("c-reject-1", "run_command", {
              argv: [
                "node",
                "-e",
                "require('fs').writeFileSync('approval-rejected.txt', 'rejected-marker-value\\n')",
              ],
              permissionRequest: {
                network: true,
                justification: "申请执行受限命令写入 approval-rejected.txt（用于验证拒绝审批）。",
              },
            }),
          );
        } else {
          res.write(
            chunk({
              content: "收到，该受限命令审批已被拒绝，已中止执行且未写入 `approval-rejected.txt`。",
            }) + chunk({}, "stop"),
          );
        }
      } else if (String(userText).includes("[real-cmd-approve]")) {
        if (toolResults === 0) {
          res.write(
            call("c-approve-1", "run_command", {
              argv: [
                "node",
                "-e",
                "require('fs').writeFileSync('approval-accepted.txt', 'approved-marker-value\\n')",
              ],
              permissionRequest: {
                network: true,
                justification: "申请执行受限命令写入 approval-accepted.txt（用于验证允许审批）。",
              },
            }),
          );
        } else {
          res.write(
            chunk({
              content: "受限命令审批已通过，已写入 `approval-accepted.txt`（approved-marker-value）。",
            }) + chunk({}, "stop"),
          );
        }
      } else if (String(userText).includes("[real-edit-clamp]")) {
        if (toolResults === 0) {
          res.write(
            call("r-clamp-1", tools.find((name) => /fs_read|read_file/.test(name)) ?? "fs_read", {
              path: "src/math.ts",
            }),
          );
        } else if (toolResults === 1) {
          res.write(
            call("c-clamp-1", "run_command", {
              argv: [
                "node",
                "-e",
                "require('fs').appendFileSync('src/math.ts', 'export const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));\\n')",
              ],
              permissionRequest: {
                network: true,
                justification: "向 src/math.ts 写入 clamp 函数并验证磁盘变更。",
              },
            }),
          );
        } else {
          res.write(
            chunk({
              content: "## 已更新 src/math.ts\n\n已添加 `clamp(v, lo, hi)` 函数并完成落盘验证。",
            }) + chunk({}, "stop"),
          );
        }
      } else if (userText === "切换模型后的引导消息") {
        res.write(chunk({ content: "已使用新模型回复" }) + chunk({}, "stop"));
      } else if (userText === "取消后的继续消息") {
        res.write(chunk({ content: "取消后继续完成" }) + chunk({}, "stop"));
      } else if (String(userText).includes("[direct]")) {
        res.write(
          chunk({ content: `VERIFIED_DIRECT_OK:${request.model ?? "fixture"}` }) + chunk({}, "stop"),
        );
      } else if (!tools.length) {
        // 无工具的辅助请求（如 Composer 下一步预测）返回自然语言，避免伪装成原始错误码。
        res.write(chunk({ content: "继续补充边界测试" }) + chunk({}, "stop"));
      } else if (userText === "准备一处侧边审查改动") {
        res.write(
          toolResults === 0
            ? call("side-review-create", "fs_create", {
                path: "src/side-review.ts",
                text: "export const sideReview = true;\n",
              })
            : chunk({ content: "侧边改动已就绪" }) + chunk({}, "stop"),
        );
      } else if (toolResults === 0) {
        res.write(
          call("r1", tools.find((name) => /fs_read|read_file/.test(name)) ?? "fs_read", {
            path: "src/math.ts",
          }),
        );
      } else if (toolResults === 1) {
        res.write(
          call("c1", "run_command", {
            argv: [
              "node",
              "-e",
              `fetch("http://127.0.0.1:${server.address().port}/vitest-version").then((r) => r.text()).then((text) => process.stdout.write(text))`,
            ],
            permissionRequest: { network: true, justification: "查询 vitest 版本用来补测试。" },
          }),
        );
      } else {
        res.write(chunk({ content: reply }) + chunk({}, "stop"));
      }
      res.end("data: [DONE]\n\n");
    });
  });

  await new Promise((resolveReady) => server.listen(0, "127.0.0.1", resolveReady));
  await writeFile(
    metaFile,
    JSON.stringify({ pid: process.pid, port: server.address().port, models: modelIds }, null, 2),
  );
  const shutdown = () => {
    for (const res of heldResponses) if (!res.writableEnded) res.end();
    heldResponses.clear();
    server.closeAllConnections();
    server.close(() => process.exit(0));
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

async function runInternalNativeParentServer(metaFile, errorFile, configJson) {
  try {
    const cfg = JSON.parse(configJson);
    const require = createRequire(join(GUI_ROOT, "app/package.json"));
    const { HostClient } = require("@areal/client/node");
    await mkdir(cfg.hostHome, { recursive: true, mode: 0o700 });
    const client = new HostClient({ nativeDesktop: true });
    await client.connect(cfg.hostHome);
    const expectedGeneration = client.generation;
    const { sourceId } = await client.request("host.shellSettings.read", {
      expectedGeneration,
    });
    if (!sourceId) throw new Error("Failed to read Host V2 native workbench sourceId");
    const { names, configurationError } = await client.request("host.sessionEnv.names", {
      expectedGeneration,
    });
    const credentials = Object.fromEntries(
      names.filter((name) => process.env[name]).map((name) => [name, process.env[name]]),
    );
    if (!configurationError) {
      await client.request("host.sessionEnv.replace", {
        expectedGeneration,
        credentials,
      });
    }
    await writeFile(
      metaFile,
      JSON.stringify(
        {
          pid: process.pid,
          sourceId,
          hostId: client.hostId,
          generation: client.generation,
        },
        null,
        2,
      ),
      { mode: 0o600 },
    );
    const shutdown = () => {
      try {
        client.close();
      } finally {
        process.exit(0);
      }
    };
    process.on("SIGTERM", shutdown);
    process.on("SIGINT", shutdown);
    setInterval(() => {}, 60_000);
  } catch (error) {
    await writeFile(
      errorFile,
      JSON.stringify({ message: error?.message ?? String(error), stack: error?.stack ?? null }),
      { mode: 0o600 },
    ).catch(() => {});
    process.exit(1);
  }
}

async function cmdLaunch(flags) {
  const mode = flags.mode ?? "web";
  if (!["web", "host", "desktop"].includes(mode)) throw new Error(`Unsupported --mode: ${mode}`);
  const runId = flags.name ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const rawScratch = resolve("/tmp", `areal-v-${runId}`);
  await mkdir(rawScratch, { recursive: true, mode: 0o700 });
  const scratch = await realpath(rawScratch);
  const evidenceDir = resolve(flags.evidence ?? join("/tmp", `areal-verify-evidence-${runId}`));
  const coreBin = resolve(process.env.AREAL_CORE_BIN ?? join(REPO_ROOT, "target/debug/areal"));
  const extraModels = typeof flags["extra-models"] === "string"
    ? flags["extra-models"].split(",").filter(Boolean)
    : ["fixture-alt"];

  await mkdir(join(scratch, "home"), { recursive: true });
  await mkdir(join(scratch, "demo/src"), { recursive: true });
  await mkdir(evidenceDir, { recursive: true });

  // 种子 Git 仓库：保证项目打开、文件读取、Worktree 与审查改动均有确定初态。
  const projectDir = join(scratch, "demo");
  await writeFile(join(projectDir, "README.md"), "# demo\n");
  await writeFile(
    join(projectDir, "src/math.ts"),
    "export const add = (a: number, b: number) => a + b;\n",
  );
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: projectDir });
  execFileSync("git", ["add", "."], { cwd: projectDir });
  execFileSync(
    "git",
    ["-c", "user.name=verify", "-c", "user.email=verify@example.invalid", "commit", "-qm", "init"],
    { cwd: projectDir },
  );

  const liveConfigPath = typeof flags["live-config"] === "string" ? resolve(flags["live-config"]) : null;
  const liveEndpoint = typeof flags["live-endpoint"] === "string" ? flags["live-endpoint"].trim() : null;
  const liveModelId = typeof flags["live-model"] === "string" ? flags["live-model"].trim() : null;
  const liveProvider = typeof flags["live-provider"] === "string" ? flags["live-provider"].trim() : "live";
  const liveProtocol = typeof flags["live-protocol"] === "string" ? flags["live-protocol"].trim() : "chat-completions";
  let liveApiKeyEnvName =
    typeof flags["live-api-key-env"] === "string" ? flags["live-api-key-env"].trim() : null;
  const isLiveModel = Boolean(liveConfigPath || liveEndpoint);
  if (liveEndpoint && !liveModelId) {
    throw new Error("--live-endpoint requires --live-model <modelId>");
  }

  let model = null;
  const modelLogFile = join(scratch, "model-requests.jsonl");
  if (!flags["no-model"] && !isLiveModel) {
    const modelMetaFile = join(scratch, "model.json");
    const child = spawn(
      process.execPath,
      [SCRIPT_PATH, "_serve-model", modelMetaFile, modelLogFile, extraModels.join(",")],
      { detached: true, stdio: "ignore" },
    );
    child.unref();
    model = await waitUntil(() => readJsonOptional(modelMetaFile), 15_000, 100);
  }

  const registryDir = join(scratch, "registry");
  await mkdir(registryDir, { recursive: true, mode: 0o700 });
  const configPath = join(registryDir, "config.toml");
  let resolvedModelId = model ? "fixture" : null;
  if (isLiveModel) {
    if (liveConfigPath) {
      const tomlContent = await readFile(liveConfigPath, "utf8");
      if (!liveApiKeyEnvName) {
        const match = tomlContent.match(/^\s*api_key_env\s*=\s*"([^"]+)"/m);
        if (match) liveApiKeyEnvName = match[1];
      }
      if (!resolvedModelId) {
        const nameMatch = tomlContent.match(/^\s*name\s*=\s*"([^"]+)"/m);
        resolvedModelId = liveModelId ?? (nameMatch ? nameMatch[1] : "live");
      }
      await writeFile(configPath, tomlContent, { mode: 0o600 });
    } else {
      resolvedModelId = liveModelId;
      const apiKeyLine = liveApiKeyEnvName ? `api_key_env="${liveApiKeyEnvName}"\n` : "";
      await writeFile(
        configPath,
        `schema_version=1\n[model]\ncatalog_version=1\nprovider="${liveProvider}"\nname="${liveModelId}"\n[model.providers.${liveProvider}]\nname="${liveProvider}"\nprotocol="${liveProtocol}"\nendpoint="${liveEndpoint}"\nenabled=true\n${apiKeyLine}models=[{id="${liveModelId}",enabled=true}]\n`,
        { mode: 0o600 },
      );
    }
    if (liveApiKeyEnvName && !process.env[liveApiKeyEnvName]?.trim()) {
      throw new Error(
        `Live model mode requires environment variable ${liveApiKeyEnvName} to be set (value is never written to logs or session.json)`,
      );
    }
  } else {
    const modelEntries = ["fixture", ...extraModels]
      .map((id) => `{id="${id}",enabled=true}`)
      .join(",");
    await writeFile(
      configPath,
      model
        ? `schema_version=1\n[model]\ncatalog_version=1\nprovider="fixture"\nname="fixture"\n[model.providers.fixture]\nname="fixture"\nprotocol="chat-completions"\nendpoint="http://127.0.0.1:${model.port}/v1/chat/completions"\nmodels=[${modelEntries}]\n`
        : "schema_version=1\n",
    );
  }

  const env = buildIsolatedEnv(scratch, coreBin, configPath, { liveApiKeyEnvName });
  let electronPid = null;
  let sourcePid = null;
  let sourceId = null;

  if (mode === "desktop") {
    const require = createRequire(join(GUI_ROOT, "app/package.json"));
    const electronBin = require("electron");
    const child = spawn(
      electronBin,
      [...(process.getuid?.() === 0 ? ["--no-sandbox"] : []), join(GUI_ROOT, "app")],
      { detached: true, stdio: "ignore", env },
    );
    child.unref();
    electronPid = child.pid;
  } else {
    for (const dir of [
      env.AREAL_HARNESS_SERVICE_HOME,
      env.AREAL_HARNESS_HOME,
      env.AREAL_GUI_USER_DATA,
      env.AREAL_CORE_HOME,
    ]) {
      await mkdir(dir, { recursive: true, mode: 0o700 });
    }
    // 真实 Host 独立启动并发布共享 Renderer 静态产物（不拉起 Electron）。
    await execFileAsync(coreBin, ["web", "--json"], { env, timeout: 30_000 });
    if (mode === "web") {
      const sourceMetaFile = join(scratch, "native-parent.json");
      const sourceErrorFile = join(scratch, "native-parent-error.json");
      const sourceConfig = {
        hostHome: env.AREAL_HARNESS_SERVICE_HOME,
      };
      const child = spawn(
        process.execPath,
        [SCRIPT_PATH, "_serve-native-parent", sourceMetaFile, sourceErrorFile, JSON.stringify(sourceConfig)],
        { detached: true, stdio: "ignore", env },
      );
      child.unref();
      const sourceMeta = await waitUntil(async () => {
        const failed = await readJsonOptional(sourceErrorFile);
        if (failed) return { __error: failed.message };
        return readJsonOptional(sourceMetaFile);
      }, 30_000, 100);
      if (sourceMeta.__error) {
        throw new Error(`Headless native desktop parent failed: ${sourceMeta.__error}`);
      }
      sourcePid = sourceMeta.pid;
      sourceId = sourceMeta.sourceId;
    }
  }

  const endpointFile = join(env.AREAL_HARNESS_SERVICE_HOME, "host/endpoint.json");
  const webBindFile = join(env.AREAL_HARNESS_SERVICE_HOME, "host/web-bind.json");

  const { hostInfo, endpoint, webBind } = await waitUntil(async () => {
    const [h, ep, wb] = await Promise.all([
      readHostIdentity(env.AREAL_HARNESS_SERVICE_HOME),
      readJsonOptional(endpointFile),
      readJsonOptional(webBindFile),
    ]);
    if (!h?.pid || !ep?.origin || !wb?.port) return null;
    if (!isPidAlive(h.pid)) return null;
    const response = await fetch(`${ep.origin}/`, { signal: AbortSignal.timeout(3_000) });
    if (!response.ok) return null;
    const html = await response.text();
    if (!html.includes('id="root"')) return null;
    return { hostInfo: h, endpoint: ep, webBind: wb };
  }, 60_000, 250);

  const statusOut = JSON.parse(
    (await execFileAsync(coreBin, ["host", "status", "--json"], { env, timeout: 15_000 })).stdout,
  );
  assert.equal(statusOut.hostId, hostInfo.hostId, "Host status hostId must match host identity");
  assert.equal(statusOut.generation, hostInfo.generation, "Host status generation must match");

  const sessionFile = join(scratch, "session.json");
  const session = {
    schemaVersion: 1,
    runId,
    mode,
    startedAt: new Date().toISOString(),
    repoRoot: REPO_ROOT,
    coreBin,
    scratch,
    evidenceDir,
    sessionFile,
    projectDir,
    configPath,
    modelMode: isLiveModel ? "live" : model ? "fixture" : "none",
    modelId: resolvedModelId,
    liveProvider: isLiveModel ? liveProvider : null,
    liveApiKeyEnvName: isLiveModel ? liveApiKeyEnvName : null,
    modelPort: model?.port ?? null,
    modelPid: model?.pid ?? null,
    modelLogFile,
    electronPid,
    sourcePid,
    sourceId,
    hostPid: hostInfo.pid,
    hostId: hostInfo.hostId,
    generation: hostInfo.generation,
    origin: endpoint.origin,
    websocketUrl: endpoint.websocketUrl,
    port: webBind.port,
    env: {
      HOME: env.HOME,
      TMPDIR: env.TMPDIR,
      NO_PROXY: env.NO_PROXY,
      no_proxy: env.no_proxy,
      AREAL_GUI: env.AREAL_GUI,
      AREAL_BACKEND: env.AREAL_BACKEND,
      AREAL_CORE_BIN: env.AREAL_CORE_BIN,
      AREAL_CORE_HOME: env.AREAL_CORE_HOME,
      AREAL_CORE_USER_HOME: env.AREAL_CORE_USER_HOME,
      AREAL_HARNESS_HOME: env.AREAL_HARNESS_HOME,
      AREAL_HARNESS_CONFIG: env.AREAL_HARNESS_CONFIG,
      AREAL_HARNESS_SERVICE_HOME: env.AREAL_HARNESS_SERVICE_HOME,
      AREAL_CORE_CONFIG_HOME: env.AREAL_CORE_CONFIG_HOME,
      AREAL_CORE_CONFIG: env.AREAL_CORE_CONFIG,
      AREAL_GUI_USER_DATA: env.AREAL_GUI_USER_DATA,
    },
  };
  await writeFile(sessionFile, JSON.stringify(session, null, 2) + "\n", { mode: 0o600 });
  await writeFile(
    join(evidenceDir, "session-summary.json"),
    JSON.stringify(
      {
        runId: session.runId,
        mode: session.mode,
        startedAt: session.startedAt,
        coreBin: session.coreBin,
        hostId: session.hostId,
        generation: session.generation,
        origin: session.origin,
        projectDir: session.projectDir,
      },
      null,
      2,
    ) + "\n",
    { mode: 0o600 },
  );
  console.log(JSON.stringify(session, null, 2));
}

async function loadSession(sessionPath) {
  if (!sessionPath) throw new Error("--session <session.json> is required");
  return JSON.parse(await readFile(resolve(sessionPath), "utf8"));
}

function sessionEnv(session) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("AREAL_")) delete env[key];
  }
  delete env.ELECTRON_RUN_AS_NODE;
  if (session?.liveApiKeyEnvName && process.env[session.liveApiKeyEnvName]?.trim()) {
    env[session.liveApiKeyEnvName] = process.env[session.liveApiKeyEnvName];
  }
  return { ...env, ...session.env };
}

function coreRemediation(session) {
  const quote = (path) => "'" + path.replaceAll("'", "'\\''") + "'";
  const core = resolve(session.coreBin);
  const app = core.match(/^(.+\.app)\/Contents\//)?.[1];
  if (app) return `pnpm --dir clients/gui run dist:local --replace-installed ${quote(app)}`;
  for (const profile of ["debug", "release-local", "release"]) {
    if (core === join(REPO_ROOT, "target", profile, "areal")) {
      return profile === "debug" ? "make build" : `make ${profile}`;
    }
  }
  // 固定验证槽要求同批回执，不能只拷贝单个二进制。
  const evidence = join(session.evidenceDir, "deployment.json");
  return `make build && python3 scripts/verification.py deploy --source-dir target/debug --bin-dir ${quote(dirname(core))} --evidence ${quote(evidence)}`;
}

export async function checkBuildIdentity(session, run = execFileAsync) {
  const report = join(session.evidenceDir, `doctor-build-${randomUUID()}.json`);
  const result = { name: "buildIdentity", passed: false, report, errors: [], remediationCommands: [] };
  try {
    // doctor 先落盘再以 1 报告检查失败，保留原始证据，不把整段 stdout 包进错误文本。
    const failure = await run(
      "python3",
      [join(REPO_ROOT, "scripts/verification.py"), "doctor", "--core", session.coreBin, "--report", report],
      { cwd: REPO_ROOT, timeout: 30_000 },
    ).then(() => null, (error) => error);
    const parsed = await readJsonOptional(report);
    if (!parsed) throw failure ?? new Error("Missing build doctor report");
    result.passed = !failure && parsed.passed === true;
    if (result.passed) return result;
    result.errors = parsed.errors?.length ? parsed.errors : [failure?.message ?? "build doctor failed"];
    if (result.errors.some((message) => message.startsWith("Renderer ") || message.includes(join(GUI_ROOT, "renderer/dist/")))) {
      result.remediationCommands.push("make gui-build");
    }
    if (result.errors.some((message) =>
      /^(Core[ /]|artifact changed since build|missing real artifact)/.test(message) ||
      message.includes(join(dirname(session.coreBin), "verification-build.json"))
    )) {
      result.remediationCommands.push(coreRemediation(session));
    }
  } catch (error) {
    result.errors = [`buildIdentity: ${error.message}`];
  }
  return result;
}

async function cmdDoctor(flags) {
  const session = await loadSession(flags.session);
  const env = sessionEnv(session);
  const checks = [];
  const errors = [];

  const remediationCommands = [];

  // 1. 构建与源码身份一致性（Core / Runtime / Runtime-FS / Renderer）
  if (!flags["skip-build-check"]) {
    const build = await checkBuildIdentity(session);
    checks.push(build);
    errors.push(...build.errors);
    remediationCommands.push(...build.remediationCommands);
  }

  // 2. 进程存活
  const hostAlive = isPidAlive(session.hostPid);
  checks.push({ name: "hostProcess", passed: hostAlive, pid: session.hostPid });
  if (!hostAlive) errors.push(`Host PID ${session.hostPid} is not alive`);

  if (session.modelPid) {
    const modelAlive = isPidAlive(session.modelPid);
    let modelHealth = false;
    try {
      const res = await fetch(`http://127.0.0.1:${session.modelPort}/health`, {
        signal: AbortSignal.timeout(3_000),
      });
      modelHealth = res.ok;
    } catch {}
    checks.push({ name: "localModel", passed: modelAlive && modelHealth, pid: session.modelPid, port: session.modelPort });
    if (!modelAlive || !modelHealth) errors.push(`Local model server unavailable on port ${session.modelPort}`);
  }

  if (session.electronPid) {
    const electronAlive = isPidAlive(session.electronPid);
    checks.push({ name: "electronProcess", passed: electronAlive, pid: session.electronPid });
    if (!electronAlive) errors.push(`Electron PID ${session.electronPid} is not alive`);
  }

  if (session.sourcePid) {
    const sourceAlive = isPidAlive(session.sourcePid);
    checks.push({ name: "nativeParentProcess", passed: sourceAlive, pid: session.sourcePid, sourceId: session.sourceId });
    if (!sourceAlive) errors.push(`Native desktop parent PID ${session.sourcePid} is not alive`);
  }

  // 3. Host 权威状态与归属校验（防止误驱动外部或真实用户 Host）
  try {
    const [statusRes, hostMeta] = await Promise.all([
      execFileAsync(session.coreBin, ["host", "status", "--json"], {
        env,
        timeout: 15_000,
      }),
      readHostIdentity(session.env.AREAL_HARNESS_SERVICE_HOME),
    ]);
    const status = JSON.parse(statusRes.stdout);
    const owned =
      status.state === "running" &&
      status.hostId === session.hostId &&
      status.generation === session.generation &&
      hostMeta?.pid === session.hostPid &&
      hostMeta?.hostId === session.hostId &&
      hostMeta?.generation === session.generation;
    checks.push({
      name: "hostOwnership",
      passed: owned,
      state: status.state,
      executableVersion: status.executableVersion,
      hostId: status.hostId,
      generation: status.generation,
      pid: hostMeta?.pid ?? null,
    });
    if (!owned) errors.push("Host status/metadata disagrees with session.json");
  } catch (error) {
    checks.push({ name: "hostOwnership", passed: false, error: error.message });
    errors.push(`hostOwnership: ${error.message}`);
  }

  // 4. Loopback Web UI 可用性
  try {
    const res = await fetch(`${session.origin}/`, { signal: AbortSignal.timeout(5_000) });
    const html = await res.text();
    const ok = res.ok && html.includes('id="root"');
    checks.push({ name: "webUiReady", passed: ok, origin: session.origin, status: res.status });
    if (!ok) errors.push(`Web UI at ${session.origin} returned status=${res.status}`);
  } catch (error) {
    checks.push({ name: "webUiReady", passed: false, origin: session.origin, error: error.message });
    errors.push(`webUiReady: ${error.message}`);
  }

  // 5. 只读观测：已批准网页设备与隔离项目服务
  let webDevices = null;
  try {
    const { stdout } = await execFileAsync(session.coreBin, ["host", "web", "devices"], {
      env,
      timeout: 10_000,
    });
    webDevices = JSON.parse(stdout);
    checks.push({ name: "webDevicesReadable", passed: true, count: Array.isArray(webDevices) ? webDevices.length : 0 });
  } catch (error) {
    checks.push({ name: "webDevicesReadable", passed: false, error: error.message });
    errors.push(`webDevicesReadable: ${error.message}`);
  }

  let services = null;
  try {
    const { stdout } = await execFileAsync(session.coreBin, ["service", "list", "--json"], {
      env,
      timeout: 10_000,
    });
    services = JSON.parse(stdout);
    checks.push({ name: "serviceInventoryReadable", passed: true, count: Array.isArray(services) ? services.length : 0 });
  } catch (error) {
    checks.push({ name: "serviceInventoryReadable", passed: false, error: error.message });
    errors.push(`serviceInventoryReadable: ${error.message}`);
  }

  const report = {
    schemaVersion: 1,
    checkedAt: new Date().toISOString(),
    runId: session.runId,
    origin: session.origin,
    passed: errors.length === 0,
    checks,
    errors,
    remediationCommands,
  };
  await writeFile(
    join(session.evidenceDir, "doctor-status.json"),
    JSON.stringify(report, null, 2) + "\n",
    { mode: 0o600 },
  );
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.passed ? 0 : 1);
}

async function cmdApproveWeb(flags, positional) {
  const session = await loadSession(flags.session);
  const requestId = positional[0];
  if (!requestId) throw new Error("requestId is required: approve-web --session <file> <requestId>");
  const scope = flags.scope ?? "observe,submit,approve,manage";
  const env = sessionEnv(session);
  const { stdout } = await execFileAsync(
    session.coreBin,
    ["host", "web", "approve", requestId, "--scope", scope],
    { env, timeout: 15_000 },
  );
  process.stdout.write(stdout);
}

async function cmdCli(flags, positional) {
  const session = await loadSession(flags.session);
  if (!positional.length) throw new Error("Provide areal CLI args after --");
  const env = sessionEnv(session);
  const child = spawn(session.coreBin, positional, { stdio: "inherit", env });
  const code = await new Promise((resolveCode, reject) => {
    child.on("error", reject);
    child.on("exit", (exitCode, signal) => resolveCode(exitCode ?? (signal ? 1 : 0)));
  });
  process.exit(code);
}

async function cmdCoreThread(flags) {
  const session = await loadSession(flags.session);
  const threadId = flags.thread;
  if (!threadId) throw new Error("--thread <threadId> is required");
  const rawWorkspace = resolve(flags.workspace ?? session.projectDir);
  const workspace = await realpath(rawWorkspace).catch(() => rawWorkspace);
  const env = sessionEnv(session);
  const { readCoreThread } = await import(
    pathToFileURL(join(GUI_ROOT, "scripts/support/core-observation.mjs")).href
  );
  const thread = await readCoreThread({
    binary: session.coreBin,
    env,
    gui: GUI_ROOT,
    threadId,
    workspace,
  });
  const output = JSON.stringify(thread, null, 2) + "\n";
  if (flags.out) {
    const outPath = resolve(flags.out);
    await mkdir(dirname(outPath), { recursive: true });
    await writeFile(outPath, output, { mode: 0o600 });
  }
  process.stdout.write(output);
}

async function cmdModelLog(flags) {
  const session = await loadSession(flags.session);
  const raw = await readFile(session.modelLogFile, "utf8").catch(() => "");
  const entries = raw
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  console.log(JSON.stringify(entries, null, 2));
}

async function cmdCleanup(flags) {
  const session = await loadSession(flags.session);
  const env = sessionEnv(session);
  const evidence = session.evidenceDir;
  await mkdir(evidence, { recursive: true });
  const errors = [];

  // 1. 若启动了 Electron 或无头原生父连接，仅停止记录的对应 PID。
  for (const pid of [session.electronPid, session.sourcePid]) {
    if (pid && isPidAlive(pid)) {
      try {
        process.kill(pid, "SIGTERM");
      } catch {}
      await waitUntil(() => !isPidAlive(pid), 10_000, 150).catch(() => {
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
      });
    }
  }

  // 2. 用原 hostId + generation 与固定 requestId 停止隔离 Host；丢失响应时只查原回执，不重发新停止请求。
  const stopRequestId = randomUUID();
  const stopRef = {
    hostId: session.hostId,
    generation: session.generation,
    requestId: stopRequestId,
    strategy: "cancel",
  };
  await writeFile(join(evidence, "host-stop-reference.json"), JSON.stringify(stopRef, null, 2) + "\n", {
    mode: 0o600,
  });

  let stopReceipt = null;
  try {
    const { stdout } = await execFileAsync(
      session.coreBin,
      [
        "host",
        "stop",
        "--request-id",
        stopRequestId,
        "--expected-generation",
        session.generation,
        "--cancel",
        "--json",
      ],
      { env, timeout: 20_000 },
    );
    stopReceipt = JSON.parse(stdout);
  } catch (stopError) {
    // 若通信中断，只查询原 requestId 的权威回执，保留 UNKNOWN 语义。
    try {
      const { stdout } = await execFileAsync(
        session.coreBin,
        ["host", "operation", stopRequestId, "--json"],
        { env, timeout: 10_000 },
      );
      stopReceipt = JSON.parse(stdout);
    } catch {
      stopReceipt = { state: "unknown", error: stopError.message };
    }
  }
  await writeFile(join(evidence, "host-stop.json"), JSON.stringify(stopReceipt, null, 2) + "\n", {
    mode: 0o600,
  });

  // 3. 核实 Host 与该隔离环境登记的所有服务进程均已退出。
  let remainingServices = [];
  try {
    await waitUntil(async () => {
      if (isPidAlive(session.hostPid)) return false;
      const { stdout } = await execFileAsync(session.coreBin, ["service", "list", "--json"], {
        env,
        timeout: 15_000,
      });
      const records = JSON.parse(stdout);
      remainingServices = records.filter(
        (r) => r.state !== "stopped" || isPidAlive(r.hostPid) || isPidAlive(r.corePid),
      );
      return remainingServices.length === 0;
    }, 30_000, 200);
  } catch (error) {
    errors.push(`Owned Host/Core did not fully exit: ${error.message}`);
  }

  // 4. 停止本次启动的本地确定性模型进程。
  if (session.modelPid && isPidAlive(session.modelPid)) {
    try {
      process.kill(session.modelPid, "SIGTERM");
    } catch {}
    await waitUntil(() => !isPidAlive(session.modelPid), 5_000, 100).catch(() => {
      try {
        process.kill(session.modelPid, "SIGKILL");
      } catch {}
    });
  }

  // 5. 仅删除 scratch 临时现场，绝不删除 evidenceDir。
  assert.ok(
    isAbsolute(session.scratch) &&
      (session.scratch.startsWith("/tmp/areal-v-") || session.scratch.startsWith("/private/tmp/areal-v-")),
    "Refusing to delete unexpected scratch path",
  );
  assert.notEqual(
    resolve(session.scratch),
    resolve(evidence),
    "Scratch directory must be distinct from evidence directory",
  );
  await unlockTree(session.scratch);
  await rm(session.scratch, { recursive: true, force: true, maxRetries: 5 });

  const evidenceExists = await stat(evidence)
    .then((s) => s.isDirectory())
    .catch(() => false);
  if (!evidenceExists) errors.push(`Evidence directory missing after cleanup: ${evidence}`);

  const summary = {
    schemaVersion: 1,
    cleanedAt: new Date().toISOString(),
    runId: session.runId,
    hostPid: session.hostPid,
    hostAlive: isPidAlive(session.hostPid),
    modelPid: session.modelPid,
    modelAlive: session.modelPid ? isPidAlive(session.modelPid) : false,
    electronPid: session.electronPid,
    electronAlive: session.electronPid ? isPidAlive(session.electronPid) : false,
    sourcePid: session.sourcePid ?? null,
    sourceAlive: session.sourcePid ? isPidAlive(session.sourcePid) : false,
    stopState: stopReceipt?.state ?? stopReceipt?.status ?? "unknown",
    remainingServices,
    scratchRemoved: true,
    evidenceDir: evidence,
    evidencePreserved: evidenceExists,
    passed: errors.length === 0,
    errors,
  };
  await writeFile(join(evidence, "cleanup.json"), JSON.stringify(summary, null, 2) + "\n", {
    mode: 0o600,
  });
  console.log(JSON.stringify(summary, null, 2));
  process.exit(summary.passed ? 0 : 1);
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (command === "-h" || command === "--help") usage(0);
  if (!command) usage(2);
  if (command === "_serve-model") {
    await runInternalModelServer(rest[0], rest[1], rest[2] ?? "");
    return;
  }
  if (command === "_serve-native-parent") {
    await runInternalNativeParentServer(rest[0], rest[1], rest[2]);
    return;
  }
  const { flags, positional } = parseFlags(rest);
  switch (command) {
    case "launch":
      await cmdLaunch(flags);
      break;
    case "doctor":
      await cmdDoctor(flags);
      break;
    case "approve-web":
      await cmdApproveWeb(flags, positional);
      break;
    case "cli":
      await cmdCli(flags, positional);
      break;
    case "core-thread":
      await cmdCoreThread(flags);
      break;
    case "model-log":
      await cmdModelLog(flags);
      break;
    case "cleanup":
      await cmdCleanup(flags);
      break;
    default:
      usage();
  }
}

if (import.meta.main) main().catch((error) => {
  console.error(error?.stack || String(error));
  process.exit(1);
});
