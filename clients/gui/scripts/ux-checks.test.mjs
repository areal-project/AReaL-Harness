import assert from "node:assert/strict";
import test from "node:test";
import {
  CONTENT_OWNED_SELECTORS,
  UX_RULE_IDS,
  expectFeedback,
  hasTargetDelta,
  inspectState,
  mixedLanguage,
  overlaps,
  rawErrors,
  unsolicitedToasts,
  untruthfulStatus,
} from "./ux-checks.mjs";

test("raw errors catch protocol codes and Host wording", () => {
  assert.deepEqual(rawErrors("设置读取失败：Host command failed"), ["Host command failed"]);
  assert.deepEqual(rawErrors("失败（COMMAND_FAILED）"), ["COMMAND_FAILED"]);
  assert.deepEqual(rawErrors("API Key 未填写"), []);
  assert.deepEqual(rawErrors("读取范围 用户 · revision 0 · 11/7/2026, 9:55:41 AM"), [
    "revision 0",
    "11/7/2026, 9:55:41 AM",
  ]);
});

test("case 1 (English locale): allows English chrome and timestamps while still catching protocol errors", () => {
  const okEn = inspectState(
    { appText: "Working for 2s · Changes · 11/7/2026, 9:55:41 AM" },
    "en-chrome",
    { locale: "en-US" },
  );
  assert.deepEqual(okEn.problems, []);
  const badEn = inspectState(
    { appText: "Working for 2s · COMMAND_FAILED · Host command failed" },
    "en-raw-error",
    { locale: "en-US" },
  );
  assert.equal(badEn.findings.length, 2);
  assert.ok(badEn.findings.every((item) => item.ruleId === UX_RULE_IDS.rawError));
});

test("case 2 (diagnostics/pairing region & exemptions): allows technical IDs in scoped regions and audits exemptions", () => {
  const uuid = "5d33b33e-2bcf-4f70-96dc-8576672272d0";
  const pairingOk = inspectState(
    { appText: `areal host web approve ${uuid} · revision 2` },
    "pairing",
    { region: "pairing" },
  );
  assert.deepEqual(pairingOk.problems, []);
  const pairingProtocolFail = inspectState(
    { appText: `areal host web approve ${uuid} · FORBIDDEN` },
    "pairing-forbidden",
    { region: "pairing" },
  );
  assert.deepEqual(pairingProtocolFail.problems, ["原始错误：FORBIDDEN"]);

  const exempted = inspectState({ appText: `历史读取失败：${uuid}` }, "diagnostic-preview", {
    exemptions: [
      {
        ruleId: UX_RULE_IDS.rawError,
        stage: "diagnostic-preview",
        region: "app",
        match: uuid,
        reason: "explicit diagnostic export preview",
      },
      {
        ruleId: UX_RULE_IDS.mixedLanguage,
        stage: "diagnostic-preview",
        reason: "stale exemption should be surfaced",
      },
    ],
  });
  assert.deepEqual(exempted.problems, []);
  assert.equal(exempted.exempted.length, 1);
  assert.equal(exempted.unusedExemptions.length, 1);
  assert.equal(exempted.unusedExemptions[0].ruleId, UX_RULE_IDS.mixedLanguage);
});

test("mixed language flags English chrome words only as whole words", () => {
  assert.deepEqual(mixedLanguage("改动 +1 −0 · Changes"), ["Changes"]);
  assert.deepEqual(mixedLanguage("已工作 1 分钟 · ChangesetView"), []);
  assert.deepEqual(mixedLanguage("Host · running"), ["running"]);
});

test("case 3 (concurrent approval vs running): scopes approval check to active thread without penalizing sibling tasks", () => {
  const siblingRunning = inspectState(
    {
      appText: "侧边栏：其他项目正在运行\n当前会话：等待你的审批",
      approvalText: "当前会话：等待你的审批",
      awaiting: true,
      approvalEntity: "thread-a",
    },
    "concurrent-approval",
  );
  assert.deepEqual(siblingRunning.problems, []);

  const sameThreadLying = inspectState(
    {
      appText: "当前会话：正在运行 · 等待你的审批",
      approvalText: "当前会话：正在运行 · 等待你的审批",
      awaiting: true,
      approvalEntity: "thread-a",
    },
    "lying-approval",
  );
  assert.deepEqual(sameThreadLying.problems, ["等审批时显示“正在运行”"]);
  assert.equal(sameThreadLying.findings[0].ruleId, UX_RULE_IDS.untruthfulRunning);
  assert.equal(sameThreadLying.findings[0].target, "thread-a");
});

test("case 4 (instance-based overlaps): ignores true nested child while catching overlapping sibling instance", () => {
  const popover = { name: "popover#0", x: 0, y: 0, width: 120, height: 80, contains: ["menu#0"] };
  const nestedMenu = { name: "menu#0", x: 10, y: 10, width: 40, height: 20 };
  const siblingMenu = { name: "menu#1", x: 20, y: 20, width: 50, height: 30 };
  assert.deepEqual(overlaps([popover, nestedMenu]), []);
  assert.deepEqual(overlaps([popover, nestedMenu, siblingMenu]), [
    ["popover#0", "menu#1"],
    ["menu#0", "menu#1"],
  ]);
  const touching = { name: "approval#0", x: 0, y: 80, width: 120, height: 40 };
  assert.deepEqual(overlaps([popover, touching]), []);
});

test("status words only count while an approval is pending", () => {
  assert.deepEqual(untruthfulStatus("正在运行 npm test", true), ["正在运行"]);
  assert.deepEqual(untruthfulStatus("正在运行 npm test", false), []);
});

test("case 5 (action-bound vs unsolicited toasts & observe mode): preserves slow action receipts and catches unprompted toasts", () => {
  assert.deepEqual(
    unsolicitedToasts([
      { message: "发送失败", sinceInput: 120 },
      { message: "导出完成", sinceInput: 6500, actionBound: true },
      { message: "工作区信息不可用", sinceInput: Infinity },
      { message: "已复制", sinceInput: 2999 },
    ]),
    ["工作区信息不可用"],
  );
  const observeOnly = inspectState({ appText: "失败（COMMAND_FAILED）" }, "observe-step", {
    mode: "observe",
  });
  assert.deepEqual(observeOnly.problems, []);
  assert.equal(observeOnly.findings.length, 1);
  assert.equal(observeOnly.findings[0].severity, "warning");
});

test("content-owned selectors exclude user/model bodies without hiding app alerts in messages", () => {
  assert.ok(CONTENT_OWNED_SELECTORS.includes(".user-message-content"));
  assert.ok(CONTENT_OWNED_SELECTORS.includes(".assistant-message"));
  assert.ok(!CONTENT_OWNED_SELECTORS.includes(".messages"));
  assert.ok(!CONTENT_OWNED_SELECTORS.includes(".messages-embedded-content"));
  const uuid = "5d33b33e-2bcf-4f70-96dc-8576672272d0";
  const chatBodyOnly = inspectState({ appText: "新会话\n发送" }, "正文含 UUID");
  assert.deepEqual(chatBodyOnly.problems, []);
  const appAlertWithUuid = inspectState({ appText: `历史读取失败：${uuid}` }, "应用告警含 UUID");
  assert.deepEqual(appAlertWithUuid.problems, [`原始错误：${uuid}`]);
});

test("hasTargetDelta requires a post-action change when the target already existed", () => {
  assert.equal(hasTargetDelta({ count: 0, lastText: "" }, { count: 1, lastText: "新排队" }), true);
  assert.equal(
    hasTargetDelta({ count: 1, lastText: "旧排队" }, { count: 1, lastText: "旧排队" }),
    false,
  );
  assert.equal(
    hasTargetDelta({ count: 1, lastText: "旧排队" }, { count: 1, lastText: "旧排队\n新排队" }),
    true,
  );
  assert.equal(
    hasTargetDelta({ count: 1, lastText: "旧排队" }, { count: 2, lastText: "新排队" }),
    true,
  );
  assert.equal(hasTargetDelta({ count: 1, lastText: "旧排队" }, { count: 0, lastText: "" }), false);
});

test("expectFeedback observes DOM mutations that already occurred during a slow act()", async () => {
  let mutated = false;
  let waitCalled = false;
  const page = {
    async evaluate(fn) {
      const source = String(fn);
      if (source.includes("MutationObserver")) return { attached: true, scoped: false };
      if (source.includes("disconnect")) return undefined;
      return mutated;
    },
    async waitForFunction() {
      waitCalled = true;
      throw new Error("Timeout 1ms exceeded");
    },
  };
  const result = await expectFeedback(
    page,
    "慢 CDP 动作期间已产生 DOM 变化",
    async () => {
      mutated = true;
      await new Promise((resolve) => setTimeout(resolve, 25));
    },
    { timeout: 10 },
  );
  assert.equal(waitCalled, false);
  assert.deepEqual(result.problems, []);
});

test("CONTENT_OWNED_SELECTORS excludes model-generated composer prediction text from app chrome checks", () => {
  assert.ok(CONTENT_OWNED_SELECTORS.includes(".composer-prediction"));
});
