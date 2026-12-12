import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  createReadStream,
  createWriteStream,
  readFileSync,
  mkdirSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";

export const MiB = 1024 ** 2;
export const schemaPath = fileURLToPath(
  new URL("../../design-system/templates/video-analysis.schema.json", import.meta.url),
);
export type Media = {
  mediaId: string;
  role: "reference" | "implementation";
  kind: "video" | "audio";
  path: string;
  runId: string;
};
type Metadata = {
  duration_seconds: number;
  width: number;
  height: number;
  source_fps: number;
  has_audio: boolean;
};
export type Snapshot = Media & {
  sha256: string;
  metadata?: Metadata;
  streams?: unknown[];
  timestamps: number[];
  error?: string;
};
export type Limits = { inline: number; pixels: number; timeout: number };
export type Exec = (
  command: string,
  args: string[],
  maxBuffer: number,
  timeout: number,
  input?: string,
) => Buffer;
export const execute: Exec = (command, args, maxBuffer, timeout, input) => {
  const result = spawnSync(command, args, {
    input,
    maxBuffer,
    timeout,
    killSignal: "SIGKILL",
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
  });
  if (result.error || result.status !== 0 || result.stdout.length > maxBuffer)
    throw new Error("Extraction failed");
  return result.stdout;
};

export async function snapshot(media: Media, path: string): Promise<Snapshot> {
  const hash = createHash("sha256");
  const source = createReadStream(media.path);
  source.on("data", (chunk) => {
    hash.update(chunk);
  });
  await pipeline(source, createWriteStream(path, { flags: "wx", mode: 0o400 }));
  return { ...media, path, sha256: hash.digest("hex"), timestamps: [] };
}

type Grant = {
  schemaVersion: number;
  questionId: string;
  runId: string;
  allowBackgroundRetention: boolean;
  authorizedMedia: Pick<Snapshot, "kind" | "mediaId" | "sha256">[];
};
export function authorized(
  grant: Grant,
  media: Snapshot[],
  runId: string,
  questionId: string,
  background?: string,
) {
  return (
    !!runId &&
    !!questionId &&
    grant?.schemaVersion === 1 &&
    grant.runId === runId &&
    grant.questionId === questionId &&
    (!background || grant.allowBackgroundRetention === true) &&
    Array.isArray(grant.authorizedMedia) &&
    grant.authorizedMedia.length === media.length &&
    media.every((m) =>
      grant.authorizedMedia.some(
        (a) => a?.mediaId === m.mediaId && a.kind === m.kind && a.sha256 === m.sha256,
      ),
    )
  );
}

function requireValue(ok: unknown): asserts ok {
  if (!ok) throw new Error("Invalid media or budget exceeded");
}
const positive = (n: number) => Number.isFinite(n) && n > 0;
const integer = (n: number) => Number.isSafeInteger(n) && n > 0;

// 禁止播放列表、网络和嵌套协议间接引入未授权的文件。
const formats = [
  "-protocol_whitelist",
  "file",
  "-format_whitelist",
  "mov,matroska,webm,avi,mp3,wav,flac,ogg,aac",
];
type Stream = {
  codec_type: string;
  codec_name: string;
  width: number;
  height: number;
  avg_frame_rate: string;
  r_frame_rate: string;
  duration?: string;
};
export function probe(m: Snapshot, exec: Exec, limits: Limits) {
  const data = JSON.parse(
    exec(
      "ffprobe",
      ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", ...formats, m.path],
      MiB,
      limits.timeout,
    ).toString(),
  );
  const streams: Stream[] = data.streams;
  const video = streams.find((s) => s.codec_type === "video");
  const has_audio = streams.some((s) => s.codec_type === "audio");
  const duration_seconds = Number((m.kind === "video" && video?.duration) || data.format.duration);
  requireValue(positive(duration_seconds));
  m.streams = streams.map(({ codec_type, codec_name, width, height, avg_frame_rate }) => ({
    codec_type,
    codec_name,
    width,
    height,
    avg_frame_rate,
  }));
  if (m.kind === "video") {
    requireValue(video && integer(video.width) && integer(video.height));
    const [num, den] = (video.avg_frame_rate === "0/0" ? video.r_frame_rate : video.avg_frame_rate)
      .split("/")
      .map(Number);
    const source_fps = num / den;
    requireValue(positive(source_fps));
    m.metadata = {
      duration_seconds,
      width: video.width,
      height: video.height,
      source_fps,
      has_audio,
    };
  } else {
    requireValue(has_audio);
    m.metadata = { duration_seconds, width: 0, height: 0, source_fps: 0, has_audio };
  }
}

export function checkBytes(inline: number, pcm: number, soft: number) {
  requireValue(inline <= soft && inline < 512 * MiB && pcm <= 64 * MiB);
}
export function checkItem(kind: "image" | "audio" | "upload", bytes: number, seconds = 0) {
  requireValue(
    bytes <= (kind === "upload" ? 100 : 50) * MiB && (kind === "image" || seconds <= 1200),
  );
}

// 每个 URL 在本次请求出现几次就计几次，重放前重新汇总，避免跨请求重复累加。
export class Budget {
  inline = 0;
  decoded = 0;
  audio = new Map<string, number>();
  soft: number;
  constructor(soft: number) {
    this.soft = soft;
  }
  count(value: unknown) {
    if (typeof value === "string" && /^data:(image|audio)\//i.test(value)) {
      this.inline += Buffer.byteLength(value);
      if (/^data:audio/i.test(value)) {
        const bytes = this.audio.get(value);
        requireValue(bytes !== undefined);
        this.decoded += bytes;
      }
      checkBytes(this.inline, this.decoded, this.soft);
    } else if (value && typeof value === "object") {
      for (const item of Object.values(value)) this.count(item);
    }
  }
  measure(input: unknown) {
    this.inline = this.decoded = 0;
    this.count(input);
    return { inline: this.inline, decoded: this.decoded };
  }
}

function extract(
  exec: Exec,
  m: Snapshot,
  start: number,
  args: string[],
  max: number,
  deadline: number,
) {
  const timeout = Math.floor(deadline - performance.now());
  requireValue(timeout > 0 && max > 0);
  const bytes = exec(
    "ffmpeg",
    [
      "-nostdin",
      "-v",
      "error",
      ...formats,
      "-ss",
      String(start),
      "-noautorotate",
      "-i",
      m.path,
      ...args,
      "pipe:1",
    ],
    max,
    timeout,
  );
  requireValue(bytes.length > 0 && bytes.length <= max && performance.now() <= deadline);
  return bytes;
}

function audioUrl(
  exec: Exec,
  m: Snapshot,
  start: number,
  duration: number,
  budget: Budget,
  deadline: number,
) {
  const standalone = m.kind === "audio";
  if (standalone) checkItem("audio", 0, duration);
  else requireValue(duration >= 0.0125);
  const prefix = "data:audio/wav;base64,";
  const available = Math.min(
    budget.soft - budget.inline,
    512 * MiB - 1 - budget.inline,
    standalone ? 50 * MiB : Infinity,
  );
  const max = Math.min(
    64 * MiB - budget.decoded,
    Math.floor((available - prefix.length) / 4) * 3 - 44,
    standalone ? 1200 * 32000 : Infinity,
  );
  const pcm = extract(
    exec,
    m,
    start,
    [
      "-map",
      "0:a:0",
      ...(standalone ? [] : ["-t", String(duration)]),
      "-ac",
      "1",
      "-ar",
      "16000",
      "-f",
      "s16le",
    ],
    max,
    deadline,
  );
  requireValue(pcm.length % 2 === 0 && (standalone || pcm.length >= 400));
  const header = Buffer.from(
    "524946460000000057415645666d74201000000001000100803e0000007d0000020010006461746100000000",
    "hex",
  );
  header.writeUInt32LE(pcm.length + 36, 4);
  header.writeUInt32LE(pcm.length, 40);
  const url = prefix + Buffer.concat([header, pcm]).toString("base64");
  if (standalone) checkItem("audio", Buffer.byteLength(url), duration);
  budget.audio.set(url, pcm.length);
  budget.count(url);
  return url;
}

export function inputAudio(exec: Exec, m: Snapshot, budget: Budget, limits: Limits) {
  requireValue(m.kind === "audio" && m.metadata);
  return {
    type: "input_audio",
    audio_url: audioUrl(
      exec,
      m,
      0,
      m.metadata.duration_seconds,
      budget,
      performance.now() + limits.timeout,
    ),
  };
}

type Size = { width: number; height: number };
type Frames = { fps?: number; size?: Size; crop?: Size & { x: number; y: number } };
export type Call = {
  type: string;
  call_id: string;
  video_id: string;
  start_seconds: number;
  end_seconds: number;
  modalities: string[];
  frames?: Frames;
};
function geometry(meta: Metadata, frames: Frames) {
  const crop = frames.crop ?? { width: meta.width, height: meta.height, x: 0, y: 0 };
  const { width: w, height: h, x, y } = crop;
  const { width, height } = frames.size ?? crop;
  requireValue(
    [w, h, width, height].every(integer) &&
      [x, y].every((n) => Number.isSafeInteger(n) && n >= 0) &&
      x + w <= meta.width &&
      y + h <= meta.height,
  );
  return {
    pixels: width * height,
    filter: `crop=${w}:${h}:${x}:${y}:exact=1,scale=${width}:${height}:flags=lanczos`,
  };
}

function image(exec: Exec, m: Snapshot, t: number, filter: string, max: number, deadline: number) {
  const bytes = extract(
    exec,
    m,
    t,
    ["-map", "0:v:0", "-frames:v", "1", "-vf", filter, "-c:v", "png", "-f", "image2pipe"],
    Math.min(max, 50 * MiB),
    deadline,
  );
  checkItem("image", bytes.length);
  requireValue(bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")));
  return bytes;
}

function readFrames(
  exec: Exec,
  m: Snapshot,
  call: Call,
  end: number,
  limits: Limits,
  budget: Budget,
  deadline: number,
) {
  const frames = call.frames ?? {};
  const fps = frames.fps ?? 1;
  const { pixels, filter } = geometry(m.metadata!, frames);
  const prefix = "data:image/png;base64,";
  const result: { timestamp_seconds: number; image_url: string }[] = [];
  requireValue(positive(fps));
  // 逐帧解码限制峰值内存。任一帧失败时丢弃整批，不改变采样率。
  for (let i = 0; ; i++) {
    const timestamp_seconds = call.start_seconds + i / fps;
    if (timestamp_seconds >= end) break;
    requireValue(
      (i + 1) * pixels <= limits.pixels &&
        (!i || timestamp_seconds > result[i - 1].timestamp_seconds),
    );
    const max =
      Math.floor((Math.min(budget.soft, 512 * MiB - 1) - budget.inline - prefix.length) / 4) * 3;
    const image_url =
      prefix + image(exec, m, timestamp_seconds, filter, max, deadline).toString("base64");
    budget.count(image_url);
    result.push({ timestamp_seconds, image_url });
  }
  requireValue(result.length);
  return result;
}

export function answer(call: Call, media: Snapshot[], exec: Exec, limits: Limits, budget: Budget) {
  const m = media.find((item) => item.kind === "video" && item.mediaId === call.video_id);
  const base = { execution: "client", call_id: call.call_id };
  if (call.type === "video_metadata_call") {
    requireValue(m?.metadata);
    return { ...base, type: "video_metadata_call_output", output: m.metadata };
  }
  const reply = { ...base, type: "video_read_call_output", status: "completed" };
  const { inline, decoded } = budget;
  try {
    requireValue(m?.metadata);
    const { start_seconds: start, end_seconds, modalities } = call;
    const end = Math.min(end_seconds, m.metadata.duration_seconds);
    requireValue(
      Number.isFinite(start) &&
        start >= 0 &&
        Number.isFinite(end_seconds) &&
        start < end &&
        Array.isArray(modalities) &&
        modalities.every((v) => v === "frames" || v === "audio"),
    );
    const deadline = performance.now() + limits.timeout;
    const frames = modalities.includes("frames")
      ? readFrames(exec, m, call, end, limits, budget, deadline)
      : undefined;
    const audio =
      modalities.includes("audio") && m.metadata.has_audio
        ? {
            start_seconds: start,
            audio_url: audioUrl(exec, m, start, end - start, budget, deadline),
          }
        : undefined;
    requireValue(frames || audio);
    if (frames) for (const frame of frames) m.timestamps.push(frame.timestamp_seconds);
    return { ...reply, output: { ...(frames && { frames }), ...(audio && { audio }) } };
  } catch {
    budget.inline = inline;
    budget.decoded = decoded;
    return {
      ...reply,
      output:
        "Read unavailable. Check video ID and modalities or request a shorter interval or smaller size.",
    };
  }
}

export function attachments(m: Snapshot, dir: string, exec: Exec, limits: Limits) {
  requireValue(m.metadata && m.kind === "video");
  const deadline = performance.now() + limits.timeout;
  const { duration_seconds: duration, width, height } = m.metadata;
  const folder = join(dir, "frames", m.mediaId);
  mkdirSync(folder, { recursive: true });
  const times = new Set(
    Array.from(
      { length: Math.min(6, Math.ceil(duration)) },
      (_, i) => (i * duration) / Math.min(6, Math.ceil(duration)),
    ),
  );
  const changes = exec(
    "ffmpeg",
    [
      "-nostdin",
      "-v",
      "error",
      ...formats,
      "-i",
      m.path,
      "-vf",
      "scdet,metadata=mode=print:key=lavfi.scd.time:file=-",
      "-an",
      "-f",
      "null",
      "-",
    ],
    MiB,
    limits.timeout,
  );
  for (const match of changes.toString().matchAll(/lavfi\.scd\.time=([\d.]+)/g)) {
    const time = Number(match[1]);
    if (time >= 0 && time < duration && times.size < 10) times.add(time);
  }
  requireValue(times.size * Math.max(width, 640) * (height + 32) <= limits.pixels);
  let remaining = limits.inline;
  const files = [...times]
    .sort((a, b) => a - b)
    .map((t) => {
      const label = `${m.mediaId} t=${t.toFixed(3)}s`;
      const filter = `pad=max(iw\\,640):ih+32:0:32,drawtext=text='${label}':x=6:y=6:fontsize=16:fontcolor=white`;
      const frame = image(exec, m, t, filter, remaining, deadline);
      remaining -= frame.length;
      const path = join(folder, t + ".png");
      writeFileSync(path, frame);
      return { path, t };
    });
  m.timestamps = files.map((f) => f.t);
  return files.map((f) => f.path);
}

type Access = {
  mediaId: string;
  access: string;
  sampleFps: number | null;
  accessEvidence: string;
  limitations: string[];
};
type Event = { id: string; mediaId: string; startSeconds: number; endSeconds: number };
type Finding = {
  id: string;
  referenceEventIds: string[];
  implementationEventIds: string[];
  keyframesToCheck: { mediaId: string; seconds: number[] }[];
};
export type Candidate = {
  schemaVersion: number;
  mediaAccess: Access[];
  events: Event[];
  findings: Finding[];
  limitations: string[];
};
export function fallback(media: Media[], reason: string): Candidate {
  return {
    schemaVersion: 1,
    mediaAccess: media.map(({ mediaId }) => ({
      mediaId,
      access: "unavailable",
      accessEvidence: reason,
      sampleFps: null,
      limitations: ["Not inspected"],
    })),
    events: [],
    findings: [],
    limitations: [reason],
  };
}

export function templates() {
  const schema = JSON.parse(readFileSync(schemaPath, "utf8"));
  const rubric = readFileSync(
    new URL("../../design-system/templates/video-analysis.prompt.md", import.meta.url),
    "utf8",
  )
    .split("\x60\x60\x60text")[1]
    .split("\x60\x60\x60")[0]
    .trim();
  const validate = new Ajv2020().compile<Candidate>(schema);
  return { schema, rubric, validate };
}

export function visual(a: Access) {
  return a.access === "native_video" || a.access === "sampled_frames";
}

export function validateSemantics(candidate: Candidate, media: Media[], runId: string) {
  const table = new Map(media.map((m) => [m.mediaId, m]));
  const ids = new Set<string>();
  const seen = new Set<string>();
  const events = new Map<string, Media>();
  const visible = new Set<string>();
  const unique = (id: string) => {
    requireValue(id.trim() && !ids.has(id));
    ids.add(id);
  };
  for (const a of candidate.mediaAccess) {
    const m = table.get(a.mediaId);
    requireValue(m && m.runId === runId && !seen.has(a.mediaId));
    seen.add(a.mediaId);
    if (visual(a)) {
      requireValue(m.kind === "video" && a.accessEvidence.trim());
      visible.add(a.mediaId);
    }
  }
  requireValue(seen.size === media.length && candidate.findings.length <= 5);
  function bound(id: string, time: number) {
    const m = table.get(id) as Snapshot | undefined;
    requireValue(
      visible.has(id) && m?.metadata && time >= 0 && time <= m.metadata.duration_seconds,
    );
    return m;
  }
  for (const e of candidate.events) {
    unique(e.id);
    requireValue(e.startSeconds >= 0 && e.endSeconds >= e.startSeconds);
    events.set(e.id, bound(e.mediaId, e.endSeconds));
  }
  for (const f of candidate.findings) {
    unique(f.id);
    requireValue(f.referenceEventIds.length + f.implementationEventIds.length > 0);
    for (const id of f.referenceEventIds) requireValue(events.get(id)?.role === "reference");
    for (const id of f.implementationEventIds)
      requireValue(events.get(id)?.role === "implementation");
    for (const key of f.keyframesToCheck) {
      requireValue(visible.has(key.mediaId));
      for (const time of key.seconds) bound(key.mediaId, time);
    }
  }
}

export function reconcile(candidate: Candidate, media: Snapshot[], codex: boolean) {
  const changes: string[] = [];
  for (const a of candidate.mediaAccess) {
    const m = media.find((item) => item.mediaId === a.mediaId);
    requireValue(m);
    if (m.kind === "audio" && !codex) {
      requireValue((a.access === "unavailable" || a.access === "unknown") && a.sampleFps === null);
      continue;
    }
    if (!m.timestamps.length) {
      const reason =
        m.kind === "audio"
          ? "codex-cli 0.177.3 lacks native input_audio attachment; use --backend responses"
          : (m.error ?? "No frames delivered");
      Object.assign(a, fallback([m], reason).mediaAccess[0]);
      changes.push(m.mediaId + ": " + reason);
    } else if (codex && visual(a)) {
      if (a.access === "native_video") changes.push(m.mediaId + ": sampled frames only");
      a.access = "sampled_frames";
      a.sampleFps = null;
      a.accessEvidence += "; attached at seconds " + m.timestamps.join(", ");
    }
  }
  return changes;
}
