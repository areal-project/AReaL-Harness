#!/usr/bin/env node
/**
 * 失忆 Defect Oracle 证据简报生成、强举证校验与诊断报告合并器
 *
 * 职责：
 * 1. prepare-prompt：把 live-gui-hunter 采集的 evidence-packs/manifest.json 渲染成零源码、
 *    中性命名的失忆裁判输入简报（屏蔽内部 stepName 与源码路径）。
 * 2. validate：对 Oracle 输出执行 5 类缺陷枚举 + 强举证字段 + 证据图归属校验，自动剥离噪音，
 *    生成稳定去重指纹（fingerprint），并可选合并只读 Triage Agent 的根因代码定位，输出 Markdown 诊断报告。
 */
import { createHash } from "node:crypto";
import { readFile, stat, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const ALLOWED_DEFECT_TYPES = Object.freeze([
  "STATE_LIE",
  "CONTENT_LOSS_OR_CLIP",
  "BROKEN_RENDER",
  "DEAD_END_OR_NO_OP",
  "REAL_MODEL_TRACE_MISMATCH",
]);

export const ALLOWED_SEVERITIES = Object.freeze(["P0", "P1", "P2"]);

const VAGUE_SUBJECTIVE_RE =
  /^(感觉|觉得|看起来|似乎|整体)?\s*(不太好看|不够美观|有点丑|可以更好|不够协调|略显拥挤|略显空旷|不够精致|建议优化|体验一般|样式不太统一)[。！!.\s]*$/;

function parseFlags(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) continue;
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith("--")) {
      flags[key] = true;
    } else {
      flags[key] = next;
      i += 1;
    }
  }
  return flags;
}

export function normalizeRegion(region) {
  return String(region ?? "")
    .trim()
    .toLowerCase()
    .replace(/[\s_/]+/g, "-")
    .replace(/[^a-z0-9\u4e00-\u9fa5-]+/g, "")
    .slice(0, 48);
}

export function computeFingerprint({ surface = "web-workbench", routeKey, defectType, region }) {
  const basis = [
    String(surface).split("(")[0].trim().toLowerCase(),
    String(routeKey ?? "unknown").trim().toLowerCase(),
    String(defectType ?? "UNKNOWN").trim().toUpperCase(),
    normalizeRegion(region) || "global",
  ].join("|");
  return `DF-${createHash("sha256").update(basis).digest("hex").slice(0, 12)}`;
}

export function extractJsonPayload(rawText) {
  const trimmed = String(rawText ?? "").trim();
  if (!trimmed) throw new Error("Empty Oracle output");
  try {
    return JSON.parse(trimmed);
  } catch {
    const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenced) {
      return JSON.parse(fenced[1].trim());
    }
    const firstBrace = trimmed.indexOf("{");
    const lastBrace = trimmed.lastIndexOf("}");
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
    }
    throw new Error("Could not extract JSON object from Oracle output");
  }
}

export function collectPackImages(pack) {
  const set = new Set();
  if (pack?.images?.before) set.add(pack.images.before);
  if (pack?.images?.after) set.add(pack.images.after);
  for (const roi of pack?.images?.rois ?? []) {
    if (roi?.file) set.add(roi.file);
  }
  for (const frame of pack?.images?.keyframes ?? []) {
    if (frame?.file) set.add(frame.file);
  }
  return set;
}

// 授权集来自本次采集的清单，裁判只能引用本包已登记的帧，不能自报路径或时间戳。
function checkTemporalEvidence(manifest, pack, span, image) {
  const binding = pack.temporalEvidence;
  const media = manifest.media?.find((m) => m.mediaId === span?.mediaId);
  if (!binding || !span || span.kind === "audio" || media?.kind === "audio") return { pending: true };
  if (span.kind !== undefined && span.kind !== "video") return { pending: true };
  if (!media || media.kind !== "video" || !manifest.runId || media.runId !== manifest.runId ||
      binding.runId !== manifest.runId || binding.packId !== pack.packId ||
      binding.mediaId !== media.mediaId || binding.durationSeconds !== media.durationSeconds ||
      !Number.isFinite(media.durationSeconds) ||
      ["runId", "packId", "mediaId", "durationSeconds"].some((key) => span[key] !== binding[key])) {
    return { error: "temporal media or pack mismatch" };
  }
  const { startSeconds, endSeconds, actualFrameTimestamps } = span;
  if (!Number.isFinite(startSeconds) || !Number.isFinite(endSeconds) ||
      !(0 <= startSeconds && startSeconds >= pack.stepStartedOffsetSec &&
        startSeconds < endSeconds && endSeconds <= pack.stepEndedOffsetSec &&
        endSeconds <= media.durationSeconds)) return { error: "invalid temporal span" };
  if (!Array.isArray(actualFrameTimestamps) || actualFrameTimestamps.length < 2 ||
      !pack.images.keyframes?.length) return { pending: true };
  const frames = actualFrameTimestamps.map((t) => pack.images.keyframes.find((f) => f.timestamp === t));
  for (const [i, frame] of frames.entries()) {
    if (!frame || !Number.isInteger(frame.index) || frame.index < 0 ||
        !Number.isFinite(frame.timestamp) || !binding.actualFrameTimestamps?.includes(frame.timestamp) ||
        frame.timestamp < startSeconds || frame.timestamp > endSeconds ||
        !frame.file?.endsWith(".png") || (i && (frame.index !== frames[i-1].index + 1 ||
          frame.timestamp <= frames[i-1].timestamp || frame.file === frames[i-1].file))) {
      return { error: "invalid or out-of-span keyframe" };
    }
  }
  if (!frames.some((frame) => frame.file === image)) return { error: "unbound keyframe" };
  const { runId, packId, mediaId, durationSeconds } = binding;
  return { evidence: { runId, packId, mediaId, durationSeconds, startSeconds, endSeconds, actualFrameTimestamps, frames } };
}

export async function loadEvidencePacks(path) {
  const manifest = JSON.parse(await readFile(resolve(path), "utf8"));
  for (const pack of manifest.packs ?? []) {
    for (const frame of pack.images?.keyframes ?? []) {
      const png = await readFile(frame.file);
      if (!frame.file.endsWith(".png") || png.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a") {
        throw new Error("Invalid keyframe PNG");
      }
    }
  }
  for (const media of manifest.media ?? []) {
    const file = await stat(media.path);
    if (!file.isFile() || !file.size || file.size !== media.sizeBytes) throw new Error("Missing or changed recording");
  }
  return manifest;
}

/** 生成零源码、无内部实现暗示的失忆 Defect Oracle 输入简报 */
export function buildOraclePrompt(manifest) {
  const lines = [
    "# 失忆 Defect Oracle 裁决简报（零源码隔离）",
    "",
    "你是一名独立的多模态产品缺陷裁判（Defect Oracle）。",
    "**硬隔离纪律**：严禁阅读任何源代码、样式文件或实现说明；你只能根据下面列出的截图文件与客观运行事实（Ground Truth Digest）判案。",
    "",
    "## 1. 只允许报告以下 5 类硬缺陷（`defectType` 必须精确匹配）",
    "- `STATE_LIE`：界面展示状态与客观事实/Core 真相矛盾（例：后台已完成或失败但界面仍转圈、计数显示 2 却展示 0、切换模型后实际出站仍为旧模型、未确认态伪装成成功）。",
    "- `CONTENT_LOSS_OR_CLIP`：可见内容被裁切、挤出弹窗/视口边界、控件互相遮挡踩踏、意外黑屏或大块异常空白。",
    "- `BROKEN_RENDER`：Markdown/长文本/代码块/表格/Mermaid/Diff/工具卡片渲染崩坏，或出现残影/错位装饰点/原始协议码/JSON 泄漏。",
    "- `DEAD_END_OR_NO_OP`：执行符合直觉的操作后无可见反馈、状态卡死、或陷入无法关闭/返回的死胡同。",
    "- `REAL_MODEL_TRACE_MISMATCH`：对话思考过程、工具调用、审批、排队或打断结果与界面时间线对不上。",
    "",
    "## 2. 强举证门槛（缺任一项会被校验器自动丢弃）",
    "- 必须实际用 `read_file` 查看对应 Evidence Pack 的 `after` 图与所有 `roi` 局部放大图（有 `before` 图时做前后对比）。",
    "- 每条 `defects[]` 必须填写：",
    "  - `packId`：对应下方 `EP-XX`",
    "  - `defectType`：上面 5 个枚举之一",
    "  - `severity`：`P0`（阻断/完全不可见/状态撒谎）|`P1`（明显功能或内容缺损）|`P2`（局部错位/轻度裁切）",
    "  - `region`：简短区域标识（如 `settings-model-list`、`composer-queue-row`）",
    "  - `evidenceImage`：必须精确复制该 Pack 中实际存在的一张 PNG 绝对路径",
    "  - `visual_evidence`：画面具体位置看到的客观像素现象（不少于 12 字，禁止“感觉不太美观”等主观空话）",
    "  - `truth_conflict`：与哪条用户目标、操作前后预期或客观 Ground Truth 事实矛盾（不少于 12 字）",
    "- 纯体验/文案/视觉层级优化建议（功能没坏）放进 `uxAdvisories[]`，**绝不混进 `defects[]`**。",
    "- 画面正常、证据无异常的 Pack 请把 `packId` 列入 `cleanPacks[]`。",
    "",
    "## 3. 输出格式（只输出一个合法 JSON 对象）",
    "```json",
    JSON.stringify(
      {
        defects: [
          {
            packId: "EP-01",
            defectType: "CONTENT_LOSS_OR_CLIP",
            severity: "P1",
            region: "example-area",
            evidenceImage: "/abs/path/to/EP-01-after.png",
            visual_evidence: "区域左上角标题写着共 2 项，但下方列表高度为 0 且完全不可见",
            truth_conflict: "用户刚切换至此页查看配置项，但主列表被挤出弹窗视口导致无法操作",
          },
        ],
        uxAdvisories: [
          {
            packId: "EP-01",
            region: "header-actions",
            note: "同屏存在两个视觉权重接近的主色按钮，建议降低次要按钮权重",
          },
        ],
        cleanPacks: ["EP-02"],
      },
      null,
      2,
    ),
    "```",
    "",
    "## 4. 全局权威状态摘要（Core / Model Log）",
    "```json",
    JSON.stringify(manifest.authoritativeSummary ?? {}, null, 2),
    "```",
    "",
    `## 5. 待裁决 Evidence Packs（共 ${(manifest.packs ?? []).length} 个）`,
    "",
  ];

  for (const pack of manifest.packs ?? []) {
    lines.push(
      `### ${pack.packId}（${pack.viewport?.width ?? pack.viewport?.vw ?? "?"}x${pack.viewport?.height ?? pack.viewport?.vh ?? "?"} · ${pack.theme ?? "unknown"}）`,
    );
    lines.push(`- **用户目标**：${pack.action?.goal ?? ""}`);
    lines.push(`- **刚刚执行的动作**：${pack.action?.performed ?? ""}`);
    if (pack.images?.before) {
      lines.push(`- **Before 截图**：\`${pack.images.before}\``);
    }
    lines.push(`- **After 截图**：\`${pack.images?.after ?? ""}\``);
    for (const roi of pack.images?.rois ?? []) {
      lines.push(`- **ROI 局部放大（${roi.label ?? roi.slot}）**：\`${roi.file}\``);
    }
    if (pack.temporalEvidence) {
      const { runId, packId, mediaId, durationSeconds, actualFrameTimestamps } = pack.temporalEvidence;
      lines.push("- 时序观察须在 defects[] 的 temporalEvidence 中复制以下字段，并填入相邻帧起止秒数 startSeconds、endSeconds，evidenceImage 选其中一帧。");
      lines.push(JSON.stringify({ runId, packId, mediaId, durationSeconds, actualFrameTimestamps }));
      for (const frame of pack.images.keyframes ?? []) lines.push(`- ${frame.timestamp}s: \`${frame.file}\``);
    }
    // 剔除空数组噪音，保持 Ground Truth 紧凑可读
    const compactTruth = {
      rootTheme: pack.groundTruth?.digest?.rootTheme,
      dialogs: pack.groundTruth?.digest?.dialogs,
      headings: pack.groundTruth?.digest?.headings,
      conversationDom: pack.groundTruth?.digest?.conversationDom,
      scrollableAreas: pack.groundTruth?.digest?.scrollableAreas,
      layoutSignals: {
        docOverflowX: pack.groundTruth?.layout?.docOverflowX ?? 0,
        clippedPopups: pack.groundTruth?.layout?.clippedPopups?.length ?? 0,
        offscreenControls: pack.groundTruth?.layout?.offscreenControls?.length ?? 0,
        clippedControls: pack.groundTruth?.layout?.clippedControls?.length ?? 0,
        overlappingSiblings: pack.groundTruth?.layout?.overlappingSiblings?.length ?? 0,
        emptyLabelControls: pack.groundTruth?.layout?.emptyLabelControls?.length ?? 0,
      },
      uxProblems: pack.groundTruth?.uxProblems ?? [],
      runtimeDelta: {
        newPageErrors: pack.groundTruth?.runtimeDelta?.newPageErrors?.length ?? 0,
        newConsoleErrors: pack.groundTruth?.runtimeDelta?.newConsoleErrors?.length ?? 0,
        newReactWarnings: pack.groundTruth?.runtimeDelta?.newReactWarnings?.length ?? 0,
        newHttpErrors: pack.groundTruth?.runtimeDelta?.newHttpErrors?.length ?? 0,
      },
      axeSeriousOrCriticalCount: pack.groundTruth?.axeSeriousOrCritical?.length ?? 0,
      ...(pack.groundTruth?.extraTruth ? { extraTruth: pack.groundTruth.extraTruth } : {}),
    };
    lines.push("- **客观 Ground Truth Digest**：");
    lines.push("```json");
    lines.push(JSON.stringify(compactTruth, null, 2));
    lines.push("```");
    lines.push("");
  }

  return `${lines.join("\n")}\n`;
}

/** 校验 Oracle 原始输出，严格过滤缺举证/幻觉/主观噪音，产出带稳定指纹的裁决对象 */
export function validateOracleOutput(rawOutput, manifest, triageMap = null) {
  const packsById = new Map((manifest.packs ?? []).map((p) => [p.packId, p]));
  const rawDefects = Array.isArray(rawOutput?.defects) ? rawOutput.defects : [];
  const rawAdvisories = Array.isArray(rawOutput?.uxAdvisories) ? rawOutput.uxAdvisories : [];
  const rawClean = Array.isArray(rawOutput?.cleanPacks) ? rawOutput.cleanPacks : [];

  const defects = [];
  const rejected = [];
  const pending = [];
  const seenFingerprints = new Set();

  for (let i = 0; i < rawDefects.length; i += 1) {
    const item = rawDefects[i] ?? {};
    const reasons = [];
    const pack = packsById.get(item.packId);
    if (!pack) {
      reasons.push(`unknown packId '${item.packId ?? ""}'`);
    }
    if (!ALLOWED_DEFECT_TYPES.includes(item.defectType)) {
      reasons.push(`invalid defectType '${item.defectType ?? ""}'`);
    }
    if (!ALLOWED_SEVERITIES.includes(item.severity)) {
      reasons.push(`invalid severity '${item.severity ?? ""}'`);
    }
    const region = String(item.region ?? "").trim();
    if (!region) {
      reasons.push("missing region");
    }
    const visual = String(item.visual_evidence ?? "").trim();
    if (visual.length < 12) {
      reasons.push("visual_evidence too short (<12 chars)");
    } else if (VAGUE_SUBJECTIVE_RE.test(visual)) {
      reasons.push("visual_evidence is vague subjective fluff without concrete visual observation");
    }
    const conflict = String(item.truth_conflict ?? "").trim();
    if (conflict.length < 12) {
      reasons.push("truth_conflict too short (<12 chars)");
    } else if (VAGUE_SUBJECTIVE_RE.test(conflict)) {
      reasons.push("truth_conflict is vague subjective fluff");
    }
    const evidenceImage = String(item.evidenceImage ?? "").trim();
    if (pack) {
      const validImages = collectPackImages(pack);
      if (!evidenceImage || !validImages.has(evidenceImage)) {
        reasons.push(`evidenceImage '${evidenceImage}' is not listed in pack ${pack.packId}`);
      }
    }

    let temporalEvidence;
    if (pack && ("temporalEvidence" in Object(item) || pack.images?.keyframes?.some((f) => f.file === evidenceImage))) {
      const checked = checkTemporalEvidence(manifest, pack, item.temporalEvidence, evidenceImage);
      if (checked.pending) {
        pending.push({ index: i, raw: item, reason: "Missing adjacent visual evidence" });
        continue;
      }
      if (checked.error) reasons.push(checked.error);
      temporalEvidence = checked.evidence;
    }
    if (reasons.length > 0) {
      rejected.push({ index: i, raw: item, reasons });
      continue;
    }

    const fingerprint = computeFingerprint({
      surface: manifest.surface ?? "web-workbench",
      routeKey: pack.routeKey ?? pack.stepName ?? pack.packId,
      defectType: item.defectType,
      region,
    });

    if (seenFingerprints.has(fingerprint)) {
      rejected.push({
        index: i,
        raw: item,
        reasons: [`duplicate fingerprint ${fingerprint} within same run`],
      });
      continue;
    }
    seenFingerprints.add(fingerprint);

    const defectId = `ORC-${String(defects.length + 1).padStart(3, "0")}`;
    const triage =
      triageMap && typeof triageMap === "object"
        ? (triageMap[fingerprint] ?? triageMap[defectId] ?? null)
        : null;

    defects.push({
      id: defectId,
      fingerprint,
      packId: pack.packId,
      routeKey: pack.routeKey ?? pack.stepName,
      stepName: pack.stepName,
      viewport: pack.viewport,
      theme: pack.theme,
      defectType: item.defectType,
      severity: item.severity,
      region,
      evidenceImage,
      ...(temporalEvidence && { temporalEvidence }),
      visual_evidence: visual,
      truth_conflict: conflict,
      triage,
    });
  }

  const uxAdvisories = [];
  for (const adv of rawAdvisories) {
    const pack = packsById.get(adv?.packId);
    const note = String(adv?.note ?? "").trim();
    if (!pack || note.length < 6) continue;
    uxAdvisories.push({
      packId: pack.packId,
      routeKey: pack.routeKey ?? pack.stepName,
      region: String(adv?.region ?? "general").trim(),
      note,
    });
  }

  const cleanPacks = rawClean.filter((id) => packsById.has(id));
  const noiseRejectionRate =
    rawDefects.length > 0 ? Number((rejected.length / rawDefects.length).toFixed(3)) : 0;

  return {
    schemaVersion: 1,
    runId: manifest.runId ?? "unknown",
    surface: manifest.surface ?? "unknown",
    notVerified: manifest.notVerified ?? [],
    summary: {
      packsTotal: (manifest.packs ?? []).length,
      cleanPacksCount: cleanPacks.length,
      rawDefectsSubmitted: rawDefects.length,
      acceptedDefects: defects.length,
      rejectedNoise: rejected.length,
      noiseRejectionRate,
      p0: defects.filter((d) => d.severity === "P0").length,
      p1: defects.filter((d) => d.severity === "P1").length,
      p2: defects.filter((d) => d.severity === "P2").length,
      uxAdvisoriesCount: uxAdvisories.length,
      triagedCount: defects.filter((d) => Boolean(d.triage)).length,
    },
    defects,
    rejected,
    ...(pending.length && { pending }),
    uxAdvisories,
    cleanPacks,
  };
}

/** 渲染面向人工阅读的 Markdown 诊断单（缺陷、过滤噪音与体验建议物理分表） */
export function renderDiagnosisMarkdown(validated) {
  const s = validated.summary;
  const lines = [
    `# Defect Oracle 诊断报告（${validated.runId}）`,
    "",
    `- **覆盖入口**：${validated.surface}`,
    `- **未覆盖范围**：${(validated.notVerified ?? []).join("、") || "无"}`,
    `- **统计摘要**：巡检 ${s.packsTotal} 个 Evidence Pack｜原始提交 ${s.rawDefectsSubmitted} 条｜通过强举证校验 **${s.acceptedDefects} 条**（P0=${s.p0}, P1=${s.p1}, P2=${s.p2}）｜拦截噪音 **${s.rejectedNoise} 条**（过滤率 ${(s.noiseRejectionRate * 100).toFixed(1)}%）｜独立 UX 建议 ${s.uxAdvisoriesCount} 条｜已做源码 Triage ${s.triagedCount} 条`,
    "",
    "## 一、已通过强举证校验的缺陷（Confirmed Oracle Defects）",
    "",
  ];

  if (validated.defects.length === 0) {
    lines.push("本次巡检未发现通过强举证门槛的功能或视觉硬缺陷。", "");
  } else {
    lines.push("| ID | 级别 | 类型 | Pack / 视图 | 区域 | 去重指纹 |");
    lines.push("| --- | --- | --- | --- | --- | --- |");
    for (const d of validated.defects) {
      lines.push(
        `| ${d.id} | ${d.severity} | \`${d.defectType}\` | ${d.packId} (\`${d.routeKey}\`) | \`${d.region}\` | \`${d.fingerprint}\` |`,
      );
    }
    lines.push("");
    for (const d of validated.defects) {
      lines.push(`### ${d.id} · [${d.severity}] ${d.defectType} · ${d.packId} (${d.region})`);
      lines.push(
        `- **窗口与主题**：${d.viewport?.width ?? d.viewport?.vw ?? "?"}x${d.viewport?.height ?? d.viewport?.vh ?? "?"} · ${d.theme}`,
      );
      lines.push(`- **视觉证据（观察）**：${d.visual_evidence}`);
      lines.push(`- **真相冲突**：${d.truth_conflict}`);
      lines.push(`- **证据截图**：[${d.evidenceImage.split("/").pop()}](file://${d.evidenceImage})`);
      lines.push(`- **去重指纹**：\`${d.fingerprint}\``);
      if (d.temporalEvidence) {
        const { runId, packId, mediaId, durationSeconds, startSeconds, endSeconds, frames } = d.temporalEvidence;
        lines.push(`- **时序证据**：${runId} / ${packId} / ${mediaId} · ${startSeconds}–${endSeconds}s / ${durationSeconds}s`);
        for (const frame of frames) lines.push(`  - [${frame.timestamp}s](file://${frame.file})`);
      }
      if (d.triage) {
        lines.push(`- **只读 Triage 根因定位（推断）**：${d.triage.rootCauseHypothesis ?? ""}`);
        if (Array.isArray(d.triage.suspectedFiles) && d.triage.suspectedFiles.length > 0) {
          lines.push(
            `- **疑似源码位置**：${d.triage.suspectedFiles
              .map((f) => {
                if (typeof f === "string") return `\`${f}\``;
                const firstRange = f.lines ? String(f.lines).split(",")[0].trim() : "";
                const anchor = firstRange ? `#L${firstRange.replace("-", "-L")}` : "";
                return `[${f.path.split("/").pop()}${f.lines ? `:${f.lines}` : ""}](file://${f.path}${anchor})`;
              })
              .join("、")}`,
          );
        }
        if (d.triage.minimalFixDirection) {
          lines.push(`- **最小修复方向**：${d.triage.minimalFixDirection}`);
        }
      }
      lines.push("");
    }
  }

  if (validated.pending?.length) lines.push(`待核验时序观察（缺少相邻画面）：${validated.pending.length} 条`, "");
  lines.push("## 二、被校验器自动拦截的噪音条目（Rejected Noise）", "");
  if (validated.rejected.length === 0) {
    lines.push("无被拦截条目（Oracle 输出全部符合强举证门槛）。", "");
  } else {
    for (const r of validated.rejected) {
      lines.push(
        `- 第 #${r.index + 1} 条（pack=\`${r.raw?.packId ?? "?"}\`, type=\`${r.raw?.defectType ?? "?"}\`）：拦截原因 → ${r.reasons.join("；")}`,
      );
    }
    lines.push("");
  }

  lines.push("## 三、独立体验建议（UX Advisory，非阻断）", "");
  if (validated.uxAdvisories.length === 0) {
    lines.push("无额外体验建议。", "");
  } else {
    for (const u of validated.uxAdvisories) {
      lines.push(`- **${u.packId}** (\`${u.routeKey}\` / \`${u.region}\`)：${u.note}`);
    }
    lines.push("");
  }

  return `${lines.join("\n")}\n`;
}

async function runCli() {
  const [command, ...rest] = process.argv.slice(2);
  const flags = parseFlags(rest);

  if (command === "prepare-prompt") {
    if (!flags.packs) throw new Error("Missing --packs <manifest.json>");
    const manifest = await loadEvidencePacks(flags.packs);
    const prompt = buildOraclePrompt(manifest);
    if (flags.out) {
      await writeFile(resolve(flags.out), prompt);
      console.log(JSON.stringify({ ok: true, out: resolve(flags.out), packs: manifest.packs?.length ?? 0 }));
    } else {
      process.stdout.write(prompt);
    }
    return;
  }

  if (command === "validate") {
    if (!flags.input || !flags.packs) {
      throw new Error("Missing --input <raw-verdict.json> and --packs <manifest.json>");
    }
    const manifest = await loadEvidencePacks(flags.packs);
    const rawText = await readFile(resolve(flags.input), "utf8");
    const rawJson = extractJsonPayload(rawText);

    let triageMap = null;
    if (flags.triage) {
      const triageRaw = JSON.parse(await readFile(resolve(flags.triage), "utf8"));
      triageMap = {};
      const entries = Array.isArray(triageRaw)
        ? triageRaw
        : Array.isArray(triageRaw.triages)
          ? triageRaw.triages
          : [];
      for (const entry of entries) {
        if (entry?.fingerprint) triageMap[entry.fingerprint] = entry;
        if (entry?.defectId) triageMap[entry.defectId] = entry;
      }
    }

    const validated = validateOracleOutput(rawJson, manifest, triageMap);
    if (flags.out) {
      await writeFile(resolve(flags.out), JSON.stringify(validated, null, 2));
    }
    if (flags.markdown) {
      await writeFile(resolve(flags.markdown), renderDiagnosisMarkdown(validated));
    }
    console.log(JSON.stringify(validated.summary));
    return;
  }

  throw new Error(
    "Usage: oracle-verdict.mjs <prepare-prompt|validate> --packs <manifest.json> [--input <raw.json>] [--triage <triage.json>] [--out <file>] [--markdown <report.md>]",
  );
}

const isDirectRun =
  process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isDirectRun) {
  await runCli();
}
