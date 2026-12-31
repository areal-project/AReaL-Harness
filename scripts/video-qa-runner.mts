import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import {
  answer,
  attachments,
  authorized,
  Budget,
  execute,
  fallback,
  inputAudio,
  MiB,
  probe,
  reconcile,
  schemaPath,
  snapshot,
  templates,
  validateSemantics,
  visual,
  type Call,
  type Exec,
  type Limits,
  type Media,
  type Snapshot,
} from "./support/video-qa-bridge.mts";

type Options = {
  runId: string;
  questionId: string;
  media: Media[];
  task: string;
  out: string;
  backend?: string;
  model?: string;
  effort?: string;
  background?: string;
  apiKeyEnv?: string;
  exportAuthFile?: string;
  maxSteps?: number;
  limits?: Limits;
  dryRun?: boolean;
};
type Transport = (body: object | null, pollId?: string) => Promise<string>;
type Dependencies = {
  transport?: Transport;
  execRunner?: Exec;
  // 仅接受与受信执行器绑定的隔离能力，普通 CLI 和用户参数均不能开启。
  isolatedCodex?: { verifiedImageOnly: true; flags: string[]; run: Exec };
};
type Receipt = {
  budgets: { inline: number; decoded: number }[];
  responseId?: string;
  changes: string[];
  reason: string;
};
type Write = (file: string, data: string) => void;
type Prompt = ReturnType<typeof templates> & { user: string; developer: string };
function prompt(t: ReturnType<typeof templates>, o: Options, media: Snapshot[]): Prompt {
  const [before, rest] = t.rubric.split("问题ID：");
  const [variables, after] = rest.split("只作当前问题需要的观察：");
  const table = media.map(({ mediaId, runId, role, kind, metadata, timestamps }) => ({
    mediaId,
    runId,
    role,
    kind,
    duration: metadata?.duration_seconds,
    timestamps,
  }));
  const user =
    "问题ID：" +
    variables
      .replace("{{QUESTION_ID}}", () => o.questionId)
      .replace("{{TASK_AND_QUESTION}}", () => o.task)
      .replace("{{AUTHORIZED_MEDIA_TABLE}}", () => JSON.stringify(table));
  const developer =
    before +
    "只作当前问题需要的观察：" +
    after +
    "\n音频素材只在 mediaAccess 中以 access=unknown、sampleFps=null 记录听到的内容到 accessEvidence，未听到时填 unavailable。不要生成音频视觉事件。";
  return { ...t, user, developer };
}

function http(key: string): Transport {
  return async (body, id) => {
    const response = await fetch(
      "https://api.openai.com/v1/responses" + (id ? "/" + encodeURIComponent(id) : ""),
      {
        method: id ? "GET" : "POST",
        redirect: "error",
        signal: AbortSignal.timeout(180000),
        headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
        body: body ? JSON.stringify(body) : undefined,
      },
    );
    const payload = await response.text();
    if (payload.includes(key) || /"authorization"\s*:/i.test(payload))
      throw new Error("Unsafe response");
    return payload;
  };
}

type Item = Call & { content?: { type: string; text: string }[] };
async function responses(
  o: Options,
  media: Snapshot[],
  p: Prompt,
  exec: Exec,
  limits: Limits,
  send: Transport,
  write: Write,
  receipt: Receipt,
) {
  receipt.reason = "Media extraction failed";
  const budget = new Budget(limits.inline);
  const input: unknown[] = [
    {
      role: "developer",
      content: [
        { type: "input_text", text: p.developer, prompt_cache_breakpoint: { mode: "explicit" } },
      ],
    },
    {
      role: "user",
      content: [
        { type: "input_text", text: p.user },
        ...media.map((m) =>
          m.kind === "video"
            ? { type: "input_video_reference", execution: "client", video_id: m.mediaId }
            : inputAudio(exec, m, budget, limits),
        ),
      ],
    },
  ];
  receipt.reason = "Inspection failed";
  const base = {
    model: o.model,
    reasoning: { effort: o.effort },
    store: false,
    stream: false,
    include: ["reasoning.encrypted_content"],
    tools: [{ type: "video_read", execution: "client" }],
    prompt_cache_options: { mode: "explicit" },
    text: {
      format: {
        type: "json_schema",
        name: "design_video_observation_candidates",
        strict: true,
        schema: p.schema,
      },
    },
    ...(o.background && {
      background: true,
      background_options: { completion_window: o.background },
      service_tier: "default",
    }),
  };
  let lastRaw = "";
  const receive = async (body: object | null, id?: string) => {
    const raw = await send(body, id);
    lastRaw = raw;
    write("raw-response.json", raw);
    const data = JSON.parse(raw);
    if (data.error?.code === "audio_too_large") receipt.reason = "audio_too_large";
    if (data.error) throw new Error("Request rejected");
    return data;
  };
  for (let step = 0; step < (o.maxSteps ?? 12); step++) {
    receipt.budgets.push(budget.measure(input));
    let data = await receive({ ...base, input: [...input] });
    if (o.background) {
      const id = data.id;
      if (typeof id !== "string" || !/^resp_[a-zA-Z0-9_-]+$/.test(id))
        throw new Error("Missing response ID");
      receipt.responseId = id;
      write("response-id.json", JSON.stringify({ id }));
      const deadline = Date.now() + (Number(o.background[0]) * 3600 + 300) * 1000;
      while (["queued", "in_progress"].includes(data.status)) {
        if (Date.now() > deadline) throw new Error("Polling timed out");
        await delay(1000);
        data = await receive(null, id);
        if (data.id !== id) throw new Error("Wrong response");
      }
    }
    if (data.status !== "completed") throw new Error("Incomplete response");
    const items: Item[] = data.output;
    if (items.some((i) => i.content?.some((c) => c.type === "refusal"))) throw new Error("Refused");
    const calls = items.filter((i) => ["video_metadata_call", "video_read_call"].includes(i.type));
    if (!calls.length) {
      const text = items
        .filter((i) => i.type === "message")
        .flatMap((i) => i.content ?? [])
        .filter((c) => c.type === "output_text");
      if (text.length !== 1) throw new Error("Missing candidate");
      return JSON.parse(text[0].text);
    }
    write(`raw-response-${step + 1}.json`, lastRaw);
    input.push(...items);
    budget.measure(input);
    const ids = new Set<string>();
    for (const call of calls) {
      if (!call.call_id || ids.has(call.call_id)) throw new Error("Invalid call ID");
      ids.add(call.call_id);
      input.push(answer(call, media, exec, limits, budget));
    }
  }
  throw new Error("Step limit reached");
}

function codex(
  o: Options,
  media: Snapshot[],
  t: ReturnType<typeof templates>,
  exec: Exec,
  limits: Limits,
  adapter: NonNullable<Dependencies["isolatedCodex"]>,
  dir: string,
  write: Write,
  receipt: Receipt,
) {
  const workspace = join(dir, "observer");
  mkdirSync(workspace);
  const files: string[] = [];
  for (const m of media) {
    if (m.kind === "audio" || m.error) continue;
    try {
      files.push(...attachments(m, workspace, exec, limits));
    } catch {
      m.error = "Frame extraction failed";
    }
  }
  if (!files.length) {
    receipt.reason = "No frames extracted";
    throw new Error(receipt.reason);
  }
  const p = prompt(t, o, media);
  const result = join(dir, "candidate.json");
  const args = [
    "exec",
    "-m",
    o.model!,
    "-c",
    `model_reasoning_effort="${o.effort}"`,
    "-C",
    workspace,
    "--skip-git-repo-check",
    "--ephemeral",
    "--ignore-user-config",
    "--ignore-rules",
    "-s",
    "read-only",
    ...adapter.flags,
    "--output-schema",
    schemaPath,
    "-o",
    result,
    "--json",
    ...files.flatMap((file) => ["-i", file]),
    "-",
  ];
  const raw = adapter.run("codex", args, 8 * MiB, 180000, p.developer + "\n" + p.user).toString();
  write("raw-codex-events.jsonl", raw);
  const events = raw
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  if (
    events.at(-1)?.type !== "turn.completed" ||
    events.some((e) => e.type === "error" || e.type === "turn.failed")
  )
    throw new Error("Inspection failed");
  return JSON.parse(readFileSync(result, "utf8"));
}

function valid(o: Options) {
  const ids = new Set<string>();
  if (
    !o.questionId?.trim() ||
    !o.task?.trim() ||
    !o.out ||
    !o.media.length ||
    !["auto", "responses", "codex", "fallback"].includes(o.backend!) ||
    !["low", "medium", "high", "xhigh", "max"].includes(o.effort!) ||
    (o.background !== undefined &&
      (!["2h", "8h"].includes(o.background) || o.backend === "codex")) ||
    ![o.maxSteps, ...Object.values(o.limits!)].every(
      (n) => Number.isSafeInteger(n) && Number(n) > 0,
    )
  )
    throw new Error("Invalid arguments");
  for (const m of o.media) {
    if (
      !/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,63}$/.test(m.mediaId) ||
      ids.has(m.mediaId) ||
      !m.path ||
      !["video", "audio"].includes(m.kind) ||
      !["reference", "implementation"].includes(m.role) ||
      m.runId !== o.runId
    )
      throw new Error("Invalid media");
    ids.add(m.mediaId);
  }
}

export async function runQA(options: Options, deps: Dependencies = {}) {
  const o = { model: "gpt-6.3-astra", effort: "high", backend: "auto", maxSteps: 12, ...options };
  const limits = o.limits ?? { inline: 128 * MiB, pixels: 33177600, timeout: 30000 };
  valid({ ...o, limits });
  const t = templates();
  const exec = deps.execRunner ?? execute;
  const receipt: Receipt = { budgets: [], changes: [], reason: "Offline mode" };
  const media: Snapshot[] = [];
  const write: Write = (name, data) => writeFileSync(join(o.out, name), data, { mode: 0o600 });
  const json = (name: string, data: unknown) => write(name, JSON.stringify(data, null, 2) + "\n");
  mkdirSync(o.out, { recursive: true, mode: 0o700 });
  if (
    [
      "request-meta.json",
      "raw-response.json",
      "raw-codex-events.jsonl",
      "video-candidates.json",
    ].some((f) => existsSync(join(o.out, f)))
  )
    throw new Error("Use a fresh output directory");
  let backend = "fallback";
  let verified = false;
  let granted = false;
  let candidate: ReturnType<typeof fallback> | undefined;
  const dir = mkdtempSync(join(tmpdir(), "video-qa-"));
  try {
    if (!o.dryRun && o.backend !== "fallback") {
      receipt.reason = "No export authorization";
      if (!o.exportAuthFile || !o.runId?.trim()) throw new Error(receipt.reason);
      const grant = JSON.parse(readFileSync(o.exportAuthFile, "utf8"));
      receipt.reason = "Snapshot unavailable";
      for (const m of o.media) media.push(await snapshot(m, join(dir, String(media.length))));
      receipt.reason = "Export authorization mismatch";
      granted = authorized(grant, media, o.runId, o.questionId, o.background);
      if (!granted) throw new Error(receipt.reason);
      const key = process.env[o.apiKeyEnv ?? "OPENAI_API_KEY"];
      const useCodex =
        o.backend === "codex" || (o.backend === "auto" && !o.background && !key && !deps.transport);
      const adapter = deps.isolatedCodex;
      if (useCodex && !(adapter?.verifiedImageOnly === true && adapter.flags.length)) {
        receipt.reason =
          "codex-cli tool isolation cannot be guaranteed; observer boundary requires isolated image-only execution";
        throw new Error(receipt.reason);
      }
      if (!useCodex && !deps.transport && !key) {
        receipt.reason = "No API credentials";
        throw new Error(receipt.reason);
      }
      receipt.reason = "Media extraction failed";
      for (const m of media) {
        if (useCodex && m.kind === "audio") continue;
        try {
          probe(m, exec, limits);
        } catch {
          m.error = receipt.reason;
          if (!useCodex) throw new Error(receipt.reason);
        }
      }
      receipt.reason = "Inspection failed";
      const data: unknown = useCodex
        ? codex(o, media, t, exec, limits, adapter!, dir, write, receipt)
        : await responses(
            o,
            media,
            prompt(t, o, media),
            exec,
            limits,
            deps.transport ?? http(key!),
            write,
            receipt,
          );
      receipt.reason = "Invalid observation schema";
      if (!t.validate(data)) throw new Error(receipt.reason);
      receipt.reason = "Invalid observation evidence";
      receipt.changes = reconcile(data, media, useCodex);
      validateSemantics(data, media, o.runId);
      candidate = data;
      backend = useCodex ? "codex" : "responses";
      verified = data.mediaAccess.every(
        (a) => visual(a) && media.some((m) => m.mediaId === a.mediaId && m.timestamps.length),
      );
      receipt.reason = verified ? "" : "Incomplete visual coverage";
    }
  } catch {
    // 不将命令、路径、请求头或供应商错误内容带入派生报告。
    backend = "fallback";
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  candidate ??= fallback(o.media, receipt.reason);
  if (!t.validate(candidate)) throw new Error("Invalid fallback");
  validateSemantics(candidate, media.length === o.media.length ? media : o.media, o.runId);
  const snapshots = granted
    ? media.map(({ mediaId, kind, role, sha256, streams, metadata, timestamps, error }) => ({
        mediaId,
        kind,
        role,
        sha256,
        streams,
        metadata,
        timestamps,
        error,
      }))
    : [];
  const audio = candidate.mediaAccess.filter((a) =>
    o.media.some((m) => m.kind === "audio" && m.mediaId === a.mediaId),
  );
  const meta = {
    runId: o.runId,
    questionId: o.questionId,
    backend,
    verified,
    model: o.model,
    effort: o.effort,
    authorized: granted,
    snapshots,
    ...receipt,
  };
  // 音频观察只写入独立报告，视觉候选中保留覆盖记录。
  candidate.mediaAccess = candidate.mediaAccess.map((a) =>
    audio.includes(a) && a.access === "unknown"
      ? { ...a, accessEvidence: "Audio only. See audio-observations.json." }
      : a,
  );
  json("video-candidates.json", candidate);
  json("audio-observations.json", audio);
  json("validation-report.json", {
    verified,
    validCandidate: backend !== "fallback",
    changes: receipt.changes,
    reason: receipt.reason,
  });
  write(
    "video-qa-summary.md",
    `# Video QA\n\nverified: ${verified}\n\n${receipt.reason}\n\n${JSON.stringify(candidate, null, 2)}\n`,
  );
  json("request-meta.json", meta);
  return { meta, candidate };
}

async function main() {
  const args = process.argv.slice(2);
  if (args[0] === "--") args.shift();
  const str = { type: "string" } as const;
  const multiple = { ...str, multiple: true } as const;
  const { values: v } = parseArgs({
    args,
    options: {
      media: multiple,
      audio: multiple,
      "media-manifest": str,
      "run-id": str,
      "question-id": str,
      task: str,
      "task-file": str,
      out: str,
      backend: str,
      model: str,
      effort: str,
      background: str,
      "api-key-env": str,
      "export-auth-file": str,
      "max-steps": str,
      "max-inline-mib": str,
      "max-pixels-per-call": str,
      "max-extract-ms": str,
      "strict-backend": { type: "boolean" },
      "dry-run": { type: "boolean" },
    },
  });
  const manifest = v["media-manifest"] ? JSON.parse(readFileSync(v["media-manifest"], "utf8")) : {};
  const runId = v["run-id"] ?? manifest.runId ?? "";
  if ((manifest.runId && runId !== manifest.runId) || Boolean(v.task) === Boolean(v["task-file"]))
    throw new Error("Invalid task");
  const media: Media[] = (manifest.media ?? []).map((m: Media) => ({
    mediaId: m.mediaId,
    role: m.role,
    kind: m.kind,
    path: m.path,
    runId: m.runId ?? runId,
  }));
  for (const kind of ["video", "audio"] as const) {
    for (const spec of (kind === "video" ? v.media : v.audio) ?? []) {
      const match = /^([^=]+)=(reference|implementation):(.+)$/.exec(spec);
      if (!match) throw new Error("Invalid media spec");
      media.push({
        mediaId: match[1],
        role: match[2] as Media["role"],
        path: resolve(match[3]),
        runId,
        kind,
      });
    }
  }
  const result = await runQA({
    runId,
    media,
    questionId: v["question-id"]!,
    task: v.task ?? readFileSync(v["task-file"]!, "utf8"),
    out: v.out!,
    backend: v.backend ?? "auto",
    model: v.model ?? "gpt-6.3-astra",
    effort: v.effort ?? "high",
    background: v.background,
    apiKeyEnv: v["api-key-env"],
    exportAuthFile: v["export-auth-file"],
    dryRun: v["dry-run"],
    maxSteps: Number(v["max-steps"] ?? 12),
    limits: {
      inline: Number(v["max-inline-mib"] ?? 128) * MiB,
      pixels: Number(v["max-pixels-per-call"] ?? 33177600),
      timeout: Number(v["max-extract-ms"] ?? 30000),
    },
  });
  console.log(JSON.stringify({ backend: result.meta.backend, verified: result.meta.verified }));
  if (v["strict-backend"] && !result.meta.verified) process.exitCode = 1;
}

export function runVideoQACommand() {
  return main().catch(() => {
    console.error(
      "Video QA failed. Check arguments and use a fresh output directory. Supply --run-id independently of --export-auth-file for export.",
    );
    process.exitCode = 2;
  });
}

if (import.meta.main) await runVideoQACommand();
