import assert from "node:assert/strict";
import { finalizeRecording } from "./live-gui-hunter.mjs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  buildOraclePrompt,
  collectPackImages,
  loadEvidencePacks,
  computeFingerprint,
  extractJsonPayload,
  renderDiagnosisMarkdown,
  validateOracleOutput,
} from "./oracle-verdict.mjs";

const sampleManifest = {
  schemaVersion: 1,
  runId: "test-run-01",
  surface: "web-workbench (headless GuiSourceSession)",
  notVerified: ["desktop-shell", "real-provider"],
  authoritativeSummary: {
    coreReconciliations: [{ role: "main", turnCount: 4, statuses: ["completed"] }],
    modelLogSummary: { requestCount: 4, modelsUsed: ["fixture"] },
  },
  packs: [
    {
      packId: "EP-01",
      routeKey: "settings-tab-1",
      stepName: "05-settings-tab-1-模型",
      viewport: { width: 1440, height: 900 },
      theme: "dark",
      action: {
        goal: "在设置中查看并配置可用的 AI 模型与服务商",
        performed: "在设置左侧导航点击「模型」页签",
      },
      images: {
        before: "/tmp/ep/before-01.png",
        after: "/tmp/ep/EP-01-after.png",
        rois: [{ slot: "dialog", label: "设置弹窗（模型）", file: "/tmp/ep/EP-01-roi-dialog.png" }],
      },
      groundTruth: {
        digest: {
          rootTheme: "dark",
          dialogs: [{ label: "设置" }],
          headings: ["模型 · 2"],
          scrollableAreas: [{ role: "div", clientHeight: 0, scrollHeight: 180, hiddenPx: 180 }],
        },
        layout: {
          docOverflowX: 0,
          clippedPopups: [],
          offscreenControls: [],
          clippedControls: [],
          overlappingSiblings: [],
          emptyLabelControls: [],
        },
        uxProblems: [],
        runtimeDelta: {
          newPageErrors: [],
          newConsoleErrors: [],
          newReactWarnings: [],
          newHttpErrors: [],
        },
        axeSeriousOrCritical: [],
      },
    },
    {
      packId: "EP-02",
      routeKey: "home-empty-dark",
      stepName: "02-home-empty-dark-1440",
      viewport: { width: 1440, height: 900 },
      theme: "dark",
      action: { goal: "打开主工作台", performed: "完成授权进入首页" },
      images: { before: null, after: "/tmp/ep/EP-02-after.png", rois: [] },
      groundTruth: {
        digest: { rootTheme: "dark", dialogs: [], headings: ["首页"] },
        layout: {
          docOverflowX: 0,
          clippedPopups: [],
          offscreenControls: [],
          clippedControls: [],
          overlappingSiblings: [],
          emptyLabelControls: [],
        },
        uxProblems: [],
        runtimeDelta: {
          newPageErrors: [],
          newConsoleErrors: [],
          newReactWarnings: [],
          newHttpErrors: [],
        },
        axeSeriousOrCritical: [],
      },
    },
  ],
};

test("buildOraclePrompt hides internal stepName while preserving neutral pack evidence", () => {
  const prompt = buildOraclePrompt(sampleManifest);
  assert.match(prompt, /EP-01/);
  assert.match(prompt, /\/tmp\/ep\/EP-01-roi-dialog\.png/);
  assert.doesNotMatch(prompt, /05-settings-tab-1-模型/);
  assert.match(prompt, /CONTENT_LOSS_OR_CLIP/);
});

test("validateOracleOutput accepts evidence-backed defects and rejects vague or hallucinated noise", () => {
  const raw = {
    defects: [
      {
        packId: "EP-01",
        defectType: "CONTENT_LOSS_OR_CLIP",
        severity: "P1",
        region: "settings-model-list",
        evidenceImage: "/tmp/ep/EP-01-roi-dialog.png",
        visual_evidence: "模型设置页显示「模型 · 2」，但下方模型列表区域空白不可见",
        truth_conflict: "页面声明有 2 个模型且滚动容器 scrollHeight=180，但 clientHeight=0 导致完全无法看到或操作列表",
      },
      // 重复指纹应被拦截
      {
        packId: "EP-01",
        defectType: "CONTENT_LOSS_OR_CLIP",
        severity: "P1",
        region: "settings_model_list",
        evidenceImage: "/tmp/ep/EP-01-after.png",
        visual_evidence: "重复报告同一个模型列表被挤出弹窗底部的问题",
        truth_conflict: "与上一条相同指纹，校验器应去重拦截避免刷屏",
      },
      // 幻觉图片路径应被拦截
      {
        packId: "EP-01",
        defectType: "BROKEN_RENDER",
        severity: "P2",
        region: "header",
        evidenceImage: "/tmp/ep/non-existent.png",
        visual_evidence: "标题栏文字和右侧按钮之间出现奇怪重叠现象",
        truth_conflict: "违反基本视觉排版预期导致文字难以辨认",
      },
      // 主观空话应被拦截
      {
        packId: "EP-02",
        defectType: "BROKEN_RENDER",
        severity: "P2",
        region: "sidebar",
        evidenceImage: "/tmp/ep/EP-02-after.png",
        visual_evidence: "感觉不太好看。",
        truth_conflict: "建议优化。",
      },
      // 非法枚举应被拦截
      {
        packId: "EP-02",
        defectType: "AESTHETIC_PREFERENCE",
        severity: "P2",
        region: "sidebar",
        evidenceImage: "/tmp/ep/EP-02-after.png",
        visual_evidence: "左侧图标间距略显紧凑，视觉呼吸感可以更强一些",
        truth_conflict: "希望留白更大以提升整体高级感与舒适度",
      },
    ],
    uxAdvisories: [
      {
        packId: "EP-02",
        region: "header-actions",
        note: "右上角两个按钮权重接近，建议降低次要操作强调度",
      },
    ],
    cleanPacks: ["EP-02"],
  };

  const fp = computeFingerprint({
    surface: sampleManifest.surface,
    routeKey: "settings-tab-1",
    defectType: "CONTENT_LOSS_OR_CLIP",
    region: "settings-model-list",
  });
  const triageMap = {
    [fp]: {
      fingerprint: fp,
      rootCauseHypothesis: "Settings 模型列表外层 flex 容器缺少 min-h-0 导致被挤出可视区",
      suspectedFiles: [{ path: "/repo/clients/gui/renderer/src/SettingsModal.tsx", lines: "120-145" }],
      minimalFixDirection: "为滚动容器补齐 min-h-0 flex-1 overflow-y-auto",
    },
  };

  const result = validateOracleOutput(raw, sampleManifest, triageMap);
  assert.equal(result.summary.rawDefectsSubmitted, 5);
  assert.equal(result.summary.acceptedDefects, 1);
  assert.equal(result.summary.rejectedNoise, 4);
  assert.equal(result.summary.noiseRejectionRate, 0.8);
  assert.equal(result.summary.triagedCount, 1);
  assert.equal(result.defects[0].fingerprint, fp);
  assert.equal(result.uxAdvisories.length, 1);

  const md = renderDiagnosisMarkdown(result);
  assert.match(md, /ORC-001/);
  assert.match(md, /SettingsModal\.tsx:120-145/);
  assert.match(md, /过滤率 80\.0%/);
});

test("extractJsonPayload handles fenced markdown blocks", () => {
  const parsed = extractJsonPayload('说明如下：\n```json\n{"defects":[],"uxAdvisories":[],"cleanPacks":["EP-01"]}\n```');
  assert.deepEqual(parsed.cleanPacks, ["EP-01"]);
});

function temporalCase() {
  const manifest = structuredClone(sampleManifest);
  const pack = manifest.packs[0];
  const media = { runId: manifest.runId, mediaId: "hunter", kind: "video", durationSeconds: 5 };
  manifest.media = [media];
  pack.stepStartedOffsetSec = 1;
  pack.stepEndedOffsetSec = 2;
  pack.images.keyframes = [
    { file: "/tmp/ep/frame-1.png", index: 26, timestamp: 1.04 },
    { file: "/tmp/ep/frame-2.png", index: 27, timestamp: 1.08 },
  ];
  pack.temporalEvidence = { ...media, packId: pack.packId, actualFrameTimestamps: [1.04, 1.08] };
  const defect = {
    packId: pack.packId,
    defectType: "CONTENT_LOSS_OR_CLIP",
    severity: "P1",
    region: "settings-model-list",
    visual_evidence: "模型列表标题下的第一行被弹窗底部完全遮住",
    truth_conflict: "用户打开模型设置后应该可以看到列表中的两个模型",
    evidenceImage: pack.images.keyframes[0].file,
    temporalEvidence: { ...pack.temporalEvidence, startSeconds: 1, endSeconds: 1.1 },
  };
  return { manifest, pack, defect };
}

test("neutral brief and diagnosis retain only the pack's registered adjacent frames", () => {
  const { manifest, pack, defect } = temporalCase();
  pack.temporalEvidence.suggestedDiagnosis = "LEAKED";
  manifest.videoCandidates = [{ hypothesis: "LEAKED" }];
  const prompt = buildOraclePrompt(manifest);
  assert.doesNotMatch(prompt, /LEAKED/);
  assert.ok(collectPackImages(pack).has(defect.evidenceImage));
  assert.ok(!collectPackImages(manifest.packs[1]).has(defect.evidenceImage));
  const result = validateOracleOutput({ defects: [defect, defect] }, manifest);
  assert.equal(result.defects.length, 1);
  assert.match(result.rejected[0].reasons[0], /duplicate fingerprint/);
  assert.deepEqual(result.defects[0].temporalEvidence.frames, pack.images.keyframes);
  for (const { file } of pack.images.keyframes) {
    assert.ok(prompt.includes(file));
    assert.ok(renderDiagnosisMarkdown(result).includes(file));
  }
});

for (const [key, value] of Object.entries({
  mediaId: "another", runId: "another", packId: "EP-02", durationSeconds: 8,
  actualFrameTimestamps: [1.04, 1.05], endSeconds: 1.06, startSeconds: 0,
})) {
  test(`rejects mismatched or out-of-span ${key}`, () => {
    const { manifest, defect } = temporalCase();
    defect.temporalEvidence[key] = value;
    const result = validateOracleOutput({ defects: [defect] }, manifest);
    assert.equal(result.defects.length, 0);
    assert.equal(result.rejected.length, 1);
  });
}

test("real pack ingestion rejects missing PNGs while synthetic paths remain usable", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "oracle-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { manifest, pack } = temporalCase();
  pack.images.keyframes[0].file = join(dir, "missing.png");
  const path = join(dir, "manifest.json");
  await writeFile(path, JSON.stringify(manifest));
  await assert.rejects(loadEvidencePacks(path), { code: "ENOENT" });
  await writeFile(path, JSON.stringify(sampleManifest));
  assert.deepEqual(await loadEvidencePacks(path), sampleManifest);
});

test("audio and unsupported timing remain pending even alongside an ordinary screenshot", () => {
  const { manifest, pack, defect } = temporalCase();
  const defects = [{ kind: "audio" }, { actualFrameTimestamps: [] }].map((patch) => ({
    ...defect, evidenceImage: pack.images.after, temporalEvidence: { ...defect.temporalEvidence, ...patch },
  }));
  const result = validateOracleOutput({ defects }, manifest);
  assert.equal(result.defects.length, 0);
  assert.equal(result.pending.length, 2);
});

test("hunter closes the context before reading the recording and never registers empty video", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hunter-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "empty.webm");
  const report = { runId: "run", evidencePacks: [] };
  const context = { close: () => writeFile(file, "") };
  await assert.rejects(finalizeRecording(context, { path: () => file }, report, dir), /Empty recording/);
  assert.equal(report.media, undefined);
});
