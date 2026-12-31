import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runQA } from "../video-qa-runner.mts";
import {
  answer,
  Budget,
  checkBytes,
  checkItem,
  execute,
  fallback,
  inputAudio,
  MiB,
  probe,
  templates,
  validateSemantics,
} from "./video-qa-bridge.mts";

const limits = { inline: 128 * MiB, pixels: 33177600, timeout: 30000 };
const png = Buffer.from("89504e470d0a1a0a", "hex");
const read = {
  type: "video_read_call",
  execution: "client",
  video_id: "v",
  call_id: "r",
  start_seconds: 0.5,
  end_seconds: 2.5,
  modalities: ["frames", "audio"],
  frames: {
    fps: 10,
    crop: { x: 2, y: 4, width: 1800, height: 720 },
    size: { width: 1600, height: 800 },
  },
  compression: 0.6,
};
const metadata = { type: "video_metadata_call", execution: "client", video_id: "v", call_id: "m" };
const shape = { duration_seconds: 2.5, width: 2880, height: 900, source_fps: 30, has_audio: true };
function item() {
  return {
    mediaId: "v",
    kind: "video",
    role: "implementation",
    runId: "run",
    metadata: shape,
    timestamps: [],
    path: "snapshot",
  };
}
function fake(command, args) {
  if (command === "ffprobe")
    return Buffer.from(
      JSON.stringify({
        format: { duration: "2.5" },
        streams: [
          {
            codec_type: "video",
            codec_name: "h264",
            width: 2880,
            height: 900,
            avg_frame_rate: "30/1",
          },
          { codec_type: "audio" },
        ],
      }),
    );
  if (args.includes("s16le")) return Buffer.alloc(400);
  if (args.includes("null")) return Buffer.from("lavfi.scd.time=0.35");
  return png;
}
function fixture(t, ids = ["v"]) {
  const root = mkdtempSync(join(tmpdir(), "qa-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const media = ids.map((mediaId) => {
    const path = join(root, mediaId);
    writeFileSync(path, "original-" + mediaId);
    return {
      mediaId,
      kind: mediaId === "a" ? "audio" : "video",
      role: "implementation",
      path,
      runId: "run",
    };
  });
  const options = {
    media,
    out: join(root, "out"),
    task: "observe",
    questionId: "question-1",
    runId: "run",
    backend: "responses",
    exportAuthFile: join(root, "grant.json"),
  };
  const grant = {
    schemaVersion: 1,
    runId: "run",
    questionId: "question-1",
    allowBackgroundRetention: false,
    authorizedMedia: media.map(({ mediaId, kind, path }) => ({
      mediaId,
      kind,
      sha256: createHash("sha256").update(readFileSync(path)).digest("hex"),
    })),
  };
  const save = () => writeFileSync(options.exportAuthFile, JSON.stringify(grant));
  save();
  const candidate = fallback(media, "pending");
  for (const a of candidate.mediaAccess)
    Object.assign(a, {
      access: a.mediaId === "a" ? "unknown" : "native_video",
      accessEvidence: "observed",
      limitations: [],
    });
  const requests = [];
  const deps = {
    execRunner: fake,
    transport: async (body) => {
      requests.push(body);
      return requests.length === 1 ? response([read]) : final(candidate);
    },
  };
  return { root, options, grant, save, candidate, requests, deps };
}
const response = (output) => JSON.stringify({ status: "completed", id: "resp_1", output });
const final = (data) =>
  response([{ type: "message", content: [{ type: "output_text", text: JSON.stringify(data) }] }]);
const json = (o, name) => JSON.parse(readFileSync(join(o.out, name), "utf8"));

test("whole-run authorization fails closed before any extraction or dispatch", async (t) => {
  for (const change of [
    (f) => writeFileSync(f.options.media[0].path, "changed"),
    (f) => writeFileSync(f.options.media[1].path, "changed"),
    (f) => (f.grant.runId = "wrong"),
    (f) => (f.grant.questionId = "wrong"),
    (f) => f.grant.authorizedMedia.pop(),
    (f) => delete f.grant.authorizedMedia[1].sha256,
    (f) => (f.grant.authorizedMedia[0].kind = "audio"),
    (f) => (f.options.background = "8h"),
    (f) => (f.options.dryRun = true),
  ]) {
    const f = fixture(t, ["v", "a"]);
    change(f);
    f.save();
    let calls = 0;
    f.deps.execRunner = () => {
      calls++;
      throw new Error("unexpected");
    };
    const { meta, candidate } = await runQA(f.options, f.deps);
    assert.equal(calls + f.requests.length, 0);
    assert.equal(meta.verified, false);
    assert.equal(meta.authorized, false);
    assert.ok(
      candidate.mediaAccess.every((a) => a.access === "unavailable" && a.sampleFps === null),
    );
    assert.deepEqual(candidate.events, []);
    assert.deepEqual(candidate.findings, []);
    assert.ok(templates().validate(json(f.options, "video-candidates.json")));
  }
});

test("matching grants pin both snapshots and cache only static rubric; background replays ordered calls and polls", async (t) => {
  const f = fixture(t, ["v", "a"]);
  f.options.background = "2h";
  f.grant.allowBackgroundRetention = true;
  f.save();
  const seen = [];
  const items = [{ type: "reasoning", encrypted_content: "abc" }, metadata, read];
  f.deps.execRunner = (command, args, ...rest) => {
    for (const m of f.options.media) writeFileSync(m.path, "changed");
    const path = command === "ffprobe" ? args.at(-1) : args[args.indexOf("-i") + 1];
    seen.push([path, readFileSync(path, "utf8")]);
    return fake(command, args, ...rest);
  };
  const raw = " " + final(f.candidate) + "\n";
  f.deps.transport = async (body, id) => {
    f.requests.push([body, id]);
    if (id) return response(items);
    return f.requests.length === 1 ? JSON.stringify({ status: "queued", id: "resp_1" }) : raw;
  };
  const { meta } = await runQA(f.options, f.deps);
  assert.equal(meta.backend, "responses");
  assert.ok(
    seen.length > 20 &&
      seen.every(([path, content]) => !existsSync(path) && content.startsWith("original-")),
  );
  assert.equal(meta.snapshots[0].streams[0].codec_name, "h264");
  assert.equal(meta.snapshots[0].timestamps.length, 20);
  assert.deepEqual(
    meta.budgets.map((b) => b.decoded),
    [400, 800],
  );
  assert.equal(readFileSync(join(f.options.out, "raw-response.json"), "utf8"), raw);
  assert.equal(json(f.options, "audio-observations.json")[0].mediaId, "a");
  const [[first], poll, [second]] = f.requests;
  assert.deepEqual(poll, [null, "resp_1"]);
  for (const req of [first, second]) {
    assert.deepEqual(req.tools, [{ type: "video_read", execution: "client" }]);
    assert.equal(req.model, "gpt-6.3-astra");
    assert.equal(req.store, false);
    assert.equal(req.stream, false);
    assert.equal(req.background, true);
    assert.deepEqual(req.background_options, { completion_window: "2h" });
    assert.equal(req.service_tier, "default");
    assert.deepEqual(req.include, ["reasoning.encrypted_content"]);
    assert.ok(!("previous_response_id" in req) && !("instructions" in req));
    assert.deepEqual(req.prompt_cache_options, { mode: "explicit" });
    assert.equal(req.input[0].role, "developer");
    const block = req.input[0].content[0];
    assert.deepEqual(block.prompt_cache_breakpoint, { mode: "explicit" });
    assert.doesNotMatch(JSON.stringify(req), /cache_control/);
    assert.doesNotMatch(block.text, /question-1|\{\{/);
    assert.match(req.input[1].content[0].text, /question-1/);
    assert.deepEqual(req.input[1].content[1], {
      type: "input_video_reference",
      execution: "client",
      video_id: "v",
    });
    assert.equal(req.input[1].content[2].type, "input_audio");
    assert.match(req.input[1].content[2].audio_url, /^data:audio\/wav;base64,/);
  }
  assert.deepEqual(second.input.slice(2, 5), items);
  assert.deepEqual(second.input[5], {
    type: "video_metadata_call_output",
    execution: "client",
    call_id: "m",
    output: shape,
  });
  assert.equal(second.input[6].output.frames.length, 20);
});

test("source geometry, exclusive end, modalities and atomic sanitized failure", () => {
  const m = item(),
    args = [];
  const run = (change = {}, exec = fake, l = limits) =>
    answer({ ...read, ...change }, [m], exec, l, new Budget(l.inline));
  const result = run({ end_seconds: 4 }, (cmd, a) => {
    args.push(a);
    return fake(cmd, a);
  });
  const frames = Array.from({ length: 20 }, (_, i) => ({
    timestamp_seconds: 0.5 + i / 10,
    image_url: "data:image/png;base64," + png.toString("base64"),
  }));
  assert.deepEqual(result, {
    type: "video_read_call_output",
    execution: "client",
    call_id: "r",
    status: "completed",
    output: { frames, audio: { start_seconds: 0.5, audio_url: result.output.audio.audio_url } },
  });
  assert.match(result.output.audio.audio_url, /^data:audio\/wav;base64,UklGR/);
  assert.ok(args[0].some((v) => v.startsWith("crop=1800:720:2:4:exact=1,scale=1600:800")));
  assert.deepEqual(
    args.slice(0, 20).map((a) => Number(a[a.indexOf("-ss") + 1])),
    frames.map((f) => f.timestamp_seconds),
  );
  assert.deepEqual(run({ modalities: ["frames"] }).output, { frames });
  assert.deepEqual(Object.keys(run({ modalities: ["audio"] }).output), ["audio"]);
  assert.throws(() =>
    answer({ ...metadata, video_id: "other" }, [m], fake, limits, new Budget(limits.inline)),
  );
  const before = [...m.timestamps];
  for (const r of [
    run({ video_id: "other" }),
    run({ end_seconds: 0.51 }),
    run({}, () => Buffer.from("RIFFxxxxWEBP")),
    run({}, () => Buffer.alloc(398)),
    run({ modalities: ["audio"] }, () => Buffer.alloc(398)),
    run({ frames: { crop: { width: 9999, height: 1, x: 0, y: 0 } } }),
    run({}, fake, { ...limits, pixels: 2000000 }),
    run({}, fake, { ...limits, inline: 64 }),
    run({}, () => {
      throw new Error("PRIVATE");
    }),
  ]) {
    assert.equal(r.status, "completed");
    assert.equal(r.call_id, "r");
    assert.match(r.output, /shorter/);
    assert.doesNotMatch(r.output, /PRIVATE/);
  }
  assert.deepEqual(m.timestamps, before);
  m.metadata = { ...shape, has_audio: false };
  assert.deepEqual(run().output, { frames });
  assert.equal(typeof run({ modalities: ["audio"] }).output, "string");
});

test("limits include prefixes, repeated occurrences, decoded bytes and actual decoder cap", () => {
  checkBytes(512 * MiB - 1, 64 * MiB, 600 * MiB);
  assert.throws(() => checkBytes(512 * MiB, 0, 600 * MiB));
  assert.throws(() => checkBytes(1, 64 * MiB + 1, 100));
  for (const [kind, n] of [
    ["upload", 100],
    ["audio", 50],
    ["image", 50],
  ]) {
    checkItem(kind, n * MiB, 1200);
    assert.throws(() => checkItem(kind, n * MiB + 1));
  }
  const b = new Budget(limits.inline);
  const audio = { ...item(), kind: "audio" };
  assert.throws(() =>
    inputAudio(fake, { ...audio, metadata: { duration_seconds: 1200.1 } }, b, limits),
  );
  const clip = inputAudio(fake, audio, b, limits);
  const image = { image_url: "data:image/png;base64,AA==" };
  const input = [clip, clip, { frames: [image] }];
  assert.deepEqual(b.measure(input), {
    inline: 2 * clip.audio_url.length + image.image_url.length,
    decoded: 800,
  });
  assert.equal(b.measure(input).decoded, 800);
  assert.throws(() => new Budget(25).measure(image));
  b.decoded = 64 * MiB - 398;
  let cap;
  const r = answer(
    { ...read, modalities: ["audio"] },
    [item()],
    (_cmd, _args, max) => {
      cap = max;
      return Buffer.alloc(400);
    },
    limits,
    b,
  );
  assert.equal(cap, 398);
  assert.equal(typeof r.output, "string");
  assert.equal(b.decoded, 64 * MiB - 398);
});

test("no blind retries on audio_too_large, no evidence from errors, metadata or audio", async (t) => {
  for (const call of [
    metadata,
    { ...read, modalities: ["audio"] },
    { ...read, video_id: "unknown" },
    null,
  ]) {
    const f = fixture(t);
    let count = 0;
    f.deps.transport = async () =>
      ++count > 1
        ? final(f.candidate)
        : call
          ? response([call])
          : JSON.stringify({ error: { code: "audio_too_large" } });
    const r = await runQA(f.options, f.deps);
    assert.equal(r.meta.verified, false);
    assert.equal(r.candidate.mediaAccess[0].access, "unavailable");
    if (!call) {
      assert.equal(count, 1);
      assert.equal(r.meta.reason, "audio_too_large");
    }
  }
});

test("schema and per-medium linkage have independent falsifiers", (t) => {
  const { candidate } = fixture(t);
  const { validate } = templates();
  candidate.events.push({
    id: "e",
    mediaId: "v",
    startSeconds: 1,
    endSeconds: 2,
    timeUncertaintySeconds: null,
    visualObjectRef: "page",
    axis: "image",
    observation: "visible",
    visibleText: [],
    uncertainty: "",
  });
  candidate.findings.push({
    id: "f",
    referenceEventIds: [],
    implementationEventIds: ["e"],
    observation: "visible",
    hypothesis: "",
    suggestedChange: "",
    keyframesToCheck: [{ mediaId: "v", seconds: [2] }],
    uncertainty: "",
  });
  const check = (c) => validateSemantics(c, [item()], "run");
  assert.ok(validate(candidate));
  check(candidate);
  for (const mutate of [
    (c) => delete c.mediaAccess[0].sampleFps,
    (c) => (c.findings = Array(6).fill(c.findings[0])),
    (c) => (c.extra = true),
  ]) {
    const c = structuredClone(candidate);
    mutate(c);
    assert.equal(validate(c), false);
  }
  for (const mutate of [
    (c) => c.events.push(c.events[0]),
    (c) => (c.findings[0].id = "e"),
    (c) => c.mediaAccess.push(c.mediaAccess[0]),
    (c) => (c.mediaAccess = []),
    (c) => (c.events[0].endSeconds = 0),
    (c) => (c.events[0].endSeconds = 3),
    (c) => (c.mediaAccess[0].access = "unavailable"),
    (c) => (c.mediaAccess[0].access = "text_only"),
    (c) => (c.findings[0].referenceEventIds = ["e"]),
    (c) => (c.findings[0].implementationEventIds = ["other"]),
    (c) => (c.findings[0].keyframesToCheck[0].seconds = [3]),
  ]) {
    const c = structuredClone(candidate);
    mutate(c);
    assert.ok(validate(c));
    assert.throws(() => check(c));
  }
  assert.throws(() => validateSemantics(candidate, [item()], "other"));
});

test("Codex isolation, extraction and successful inspection gate each attachment", async (t) => {
  for (const mode of ["isolated", "unverified", "empty", "failed"]) {
    const f = fixture(t, ["v", "missing", "a"]);
    f.options.backend = "codex";
    const calls = [];
    f.deps.execRunner = (cmd, args) => {
      if (cmd === "ffmpeg" && (mode === "empty" || args[args.indexOf("-i") + 1].endsWith("1")))
        throw new Error("no frame");
      return fake(cmd, args);
    };
    f.deps.isolatedCodex = {
      verifiedImageOnly: mode !== "unverified",
      flags: ["--test-no-tools"],
      run: (cmd, args, _max, _timeout, input) => {
        calls.push({
          cmd,
          args,
          input,
          attached: args.filter((_, i) => args[i - 1] === "-i").map((path) => existsSync(path)),
        });
        writeFileSync(args[args.indexOf("-o") + 1], JSON.stringify(f.candidate));
        return Buffer.from(
          JSON.stringify({ type: mode === "failed" ? "turn.failed" : "turn.completed" }),
        );
      },
    };
    const { candidate, meta } = await runQA(f.options, f.deps);
    assert.equal(f.requests.length, 0);
    assert.equal(calls.length, ["isolated", "failed"].includes(mode) ? 1 : 0);
    if (mode !== "isolated") {
      assert.ok(candidate.mediaAccess.every((a) => a.access === "unavailable"));
      if (mode === "unverified") assert.match(meta.reason, /isolation/);
      continue;
    }
    assert.deepEqual(
      candidate.mediaAccess.map((a) => a.access),
      ["sampled_frames", "unavailable", "unavailable"],
    );
    assert.equal(candidate.mediaAccess[0].sampleFps, null);
    assert.equal(meta.verified, false);
    const [{ cmd, args, input, attached }] = calls;
    assert.equal(cmd, "codex");
    assert.match(input, /question-1/);
    assert.equal(args.at(-1), "-");
    for (const flag of [
      "--test-no-tools",
      "-C",
      "--skip-git-repo-check",
      "--ephemeral",
      "--output-schema",
    ])
      assert.ok(args.includes(flag));
    assert.deepEqual(attached, [true, true, true, true]);
    assert.equal(meta.snapshots[0].timestamps[1], 0.35);
  }
});

test("GUI video analysis references match the shared QA templates", () => {
  for (const file of ["video-analysis.prompt.md", "video-analysis.schema.json"]) {
    assert.deepEqual(
      readFileSync(new URL("../../design-system/templates/" + file, import.meta.url)),
      readFileSync(new URL("../../../../scripts/support/" + file, import.meta.url)),
    );
  }
});

test("CLI offline exits zero, strict fails and unsupported reasoning exits 2", (t) => {
  const { root } = fixture(t);
  for (const [i, args] of [[], ["--strict-backend"], ["--effort", "ultra"]].entries()) {
    const out = join(root, "out" + i);
    const r = spawnSync(process.execPath, [
      fileURLToPath(new URL("../video-qa-runner.mts", import.meta.url)),
      "--",
      "--media",
      "v=reference:missing",
      "--task",
      "observe",
      "--out",
      out,
      "--question-id",
      "q",
      ...args,
    ]);
    assert.equal(r.status, i, r.stderr.toString());
    if (i !== 2) assert.equal(json({ out }, "request-meta.json").verified, false);
  }
});

test("local synthetic multiplexed footage decodes to real PNG and WAV", (t) => {
  if (["ffmpeg", "ffprobe"].some((cmd) => spawnSync(cmd, ["-version"]).status !== 0))
    return t.skip("local codecs absent");
  const { root } = fixture(t);
  const path = join(root, "sample.mkv");
  execute(
    "ffmpeg",
    [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=size=64x64:rate=10",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440",
      "-t",
      "0.5",
      "-c:v",
      "ffv1",
      "-c:a",
      "pcm_s16le",
      path,
    ],
    MiB,
    10000,
  );
  const m = { ...item(), path };
  probe(m, execute, limits);
  const { output } = answer(
    { ...read, start_seconds: 0, end_seconds: 0.4, frames: { fps: 10 } },
    [m],
    execute,
    limits,
    new Budget(limits.inline),
  );
  assert.equal(output.frames?.length, 4, JSON.stringify(output).slice(0, 80));
  assert.ok(output.audio.audio_url.length > 12000);
});

test("valid inspection requires delivered frames and a schema-valid answer; preserve raw invalid output", async (t) => {
  for (const mode of ["valid", "invalid", "missing decoder"]) {
    const f = fixture(t);
    if (mode === "missing decoder")
      f.deps.execRunner = () => {
        throw new Error("private detail");
      };
    if (mode === "invalid") delete f.candidate.mediaAccess[0].sampleFps;
    const { meta, candidate } = await runQA(f.options, f.deps);
    assert.equal(meta.authorized, true);
    assert.equal(meta.verified, mode === "valid");
    assert.equal(
      candidate.mediaAccess[0].access,
      mode === "valid" ? "native_video" : "unavailable",
    );
    if (mode === "invalid")
      assert.equal(
        readFileSync(join(f.options.out, "raw-response.json"), "utf8"),
        final(f.candidate),
      );
    if (mode === "missing decoder") {
      assert.equal(f.requests.length, 0);
      assert.equal(meta.reason, "Media extraction failed");
    }
  }
});
