// 网页业务旅程（W0–W6）：真实 Host 和 Core，外部模型是本地假模型，界面在 Chromium 里打开 Host 的本机网页。
// 网页与桌面是同一份界面、同一套 Host 协议，所以这里通过的业务旅程不必再在 Mac 上逐项点一遍。
// 通过无 Electron 的 GuiSourceSession 登记资料库来源并保持原生附件订阅直到旅程结束。
// 先构建 Core（make build）和界面（pnpm --dir clients/gui build），再运行：
//   node clients/gui/scripts/web-journeys.mjs [--out <截图目录>]
// Linux 没有显示服务时用 xvfb-run 包一层；浏览器下载不到时设 AREAL_CHROMIUM 指向已装好的 Chromium。
import { launchTestChromium } from "./support/test-browser-launch.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  coreBin,
  createScene,
  gui,
  reply,
  sendReady,
  startModel,
  submitProjectPath,
} from "./support/journey-fixture.mjs";
import { until } from "./support/desktop-fixture.mjs";
import { readHostSnapshot } from "./support/host-observation.mts";
import { callHost } from "./support/host-command-test-helper.mts";
import { readCoreThread } from "./support/core-observation.mjs";
import { expectFeedback, inspectPage, recordToasts } from "./ux-checks.mjs";
import {
  cleanupSyntheticHostKeychain,
  makeFixtureDirectoriesWritable,
  readFixtureHost,
  settleFixtureHostAfterQuit,
} from "./application-cleanup.mjs";

const outIndex = process.argv.indexOf("--out");
const reportPath = process.env.AREAL_JOURNEY_REPORT
  ? resolve(process.env.AREAL_JOURNEY_REPORT)
  : null;
const shots = resolve(
  reportPath
    ? dirname(reportPath)
    : outIndex > 0
      ? process.argv[outIndex + 1]
      : join(tmpdir(), "areal-web-shots"),
);
const journeyReportPath = reportPath ?? join(shots, "report.json");
const factIds = [
  "coldStartFirstSend",
  "requestAccepted",
  "turnSettled",
  "visibleResult",
  "attachmentSubmitted",
  "queuedFollowUp",
  "modelSwitchNextTurn",
  "visibleStreaming",
  "cancelAndContinue",
  "settingsAndTasks",
];
const journeyReport = {
  schemaVersion: 1,
  journeyId: "conversation-submit",
  identity: process.env.AREAL_VERIFICATION_IDENTITY
    ? JSON.parse(process.env.AREAL_VERIFICATION_IDENTITY)
    : {},
  status: "pending",
  facts: factIds.map((id) => ({ id, status: "pending", evidence: [] })),
  firstFailure: null,
  reached: [],
  unreached: [...factIds],
  cleanup: { status: "pending", evidence: [] },
  scope:
    "Headless GuiSourceSession owner (no Electron), real Host/Core and Chromium Renderer; local model; desktop shell, mobile and packaged app not run",
};
let stage = "prerequisites";
await mkdir(shots, { recursive: true });
const persistEvidence = (name, value) =>
  writeFile(join(shots, name), JSON.stringify(value, null, 2), { mode: 0o600 });
const saveJourneyReport = () =>
  writeFile(journeyReportPath, JSON.stringify(journeyReport, null, 2), { mode: 0o600 });
async function passFact(id, observations, extraFiles = []) {
  const name = `${id}.json`;
  await persistEvidence(name, observations);
  Object.assign(
    journeyReport.facts.find((fact) => fact.id === id),
    {
      status: "passed",
      evidence: [name, ...extraFiles],
      observations,
    },
  );
  journeyReport.reached.push(id);
  journeyReport.unreached = factIds.filter((item) => !journeyReport.reached.includes(item));
  await saveJourneyReport();
}
const results = [];
const record = (result) => {
  results.push(result);
  if (result.problems.length) console.log(`✗ ${result.step}: ${result.problems.join("；")}`);
  else console.log(`✓ ${result.step}`);
};
const model = await startModel();
const scene = await createScene("areal-web-");
let browser;
let page;
let workbenchHost;
let originalHost;
let cleanupFailure;
const shot = (step) => page.screenshot({ path: join(shots, `web-${step}.png`) });
const unknownSend = { armed: false, dropped: false, requestId: null };
const sends = [];
// 仅观察原请求身份和准入结果；不记录正文、凭据、票据或恢复请求的参数。
const commandTrace = [];
const protocolErrors = [];

// The browser talks to the real Host loopback socket.  For one explicit
// acceptance case, discard only the response to a send that Host has already
// accepted, then close the owned proxy pair.  This produces the same UNKNOWN
// boundary as a lost browser response without replaying the command.
function dropOneAcceptedSend(socket) {
  const server = socket.connectToServer();
  const pending = new Set();
  const sendRequests = new Map();
  const commands = new Map();
  const inflight = new Map();
  socket.onMessage((message) => {
    const envelope = JSON.parse(message.toString());
    if (envelope.id != null) inflight.set(envelope.id, { method: envelope.method, stage });
    if (
      [
        "project.activate",
        "session.create",
        "session.send",
        "desktop.command",
        "shell.subscribe",
      ].includes(envelope.method)
    ) {
      const trace = {
        method: envelope.method,
        command: envelope.method === "desktop.command" ? envelope.params?.command : undefined,
        commandId: envelope.commandId ?? null,
        projectId: envelope.context?.projectId ?? null,
        serviceGeneration: envelope.context?.serviceGeneration ?? null,
      };
      commands.set(envelope.id, trace);
      commandTrace.push(trace);
    }
    if (envelope.method === "session.send") {
      const observation = { requestId: envelope.commandId ?? envelope.params?.requestId ?? null };
      sendRequests.set(envelope.id, observation);
      sends.push(observation);
    }
    if (
      unknownSend.armed &&
      envelope.method === "session.send" &&
      envelope.params?.text === "触发 UNKNOWN 核对"
    ) {
      unknownSend.armed = false;
      unknownSend.requestId = envelope.commandId ?? envelope.params?.requestId ?? null;
      pending.add(envelope.id);
    }
    server.send(message);
  });
  server.onMessage((message) => {
    const envelope = JSON.parse(message.toString());
    const origin = inflight.get(envelope.id);
    inflight.delete(envelope.id);
    for (const error of [envelope.error, envelope.result?.error, envelope.result?.receipt?.error]) {
      for (const code of [error?.code, error?.coreCode]) {
        if (code === "INVALID_PARAMS" || code === "COMMAND_FAILED")
          protocolErrors.push({ ...origin, code });
      }
    }
    const trace = commands.get(envelope.id);
    if (trace) {
      trace.admissionState = envelope.result?.admissionState ?? null;
      trace.errorCode = envelope.error?.code ?? envelope.result?.error?.code ?? null;
      trace.submissionUnknown =
        envelope.result?.submissionUnknown ?? envelope.error?.submissionUnknown ?? null;
      trace.returnedGeneration = envelope.result?.serviceGeneration ?? null;
      if (trace.method === "shell.subscribe")
        trace.projects = envelope.result?.snapshot?.projects?.map(
          ({ projectId, state, serviceGeneration }) => ({ projectId, state, serviceGeneration }),
        );
      commands.delete(envelope.id);
    }
    const observation = sendRequests.get(envelope.id);
    if (observation) {
      observation.admissionState = envelope.result?.admissionState ?? null;
      observation.errorCode = envelope.error?.code ?? envelope.result?.error?.code ?? null;
      observation.coreCode = envelope.result?.error?.coreCode ?? null;
      sendRequests.delete(envelope.id);
    }
    if (
      pending.has(envelope.id) &&
      envelope.result?.admissionState === "accepted" &&
      !envelope.error
    ) {
      pending.delete(envelope.id);
      unknownSend.dropped = true;
      void Promise.allSettled([socket.close(), server.close()]);
      return;
    }
    socket.send(message);
  });
}

// 清理隔离现场前只保存已审查的边界诊断；不复制原始日志、配置、凭据或模型正文。
async function preserveHostDiagnostics() {
  const registry =
    workbenchHost?.env.AREAL_HARNESS_SERVICE_HOME ?? join(scene.scratch, "web", "registry");
  const diagnostics = { host: [], services: [] };
  const log = await readFile(join(registry, "host.log"), "utf8").catch(() => "");
  diagnostics.host = log
    .split("\n")
    .filter((line) =>
      /^(?:\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z )?Host (execution preparation failed:|Core attach unavailable:|workspace admission failed:|workspace admission connection:|activity unavailable:|service observation incomplete:|GUI (network|hook|resource) preparation unavailable; using history-only Core$)/.test(
        line,
      ),
    )
    .slice(-200)
    .map((line) =>
      // reason 可能来自领域错误文本；保留前面的结构化类别即可。
      line
        .split(" reason=")[0]
        .replace(/[^a-zA-Z0-9_ .:=(),{}"/+-]/g, "?")
        .slice(0, 1000),
    );
  const services = join(registry, "services");
  for (const entry of await readdir(services, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory()) continue;
    const service = await readFile(join(services, entry.name, "service.json"), "utf8")
      .then(JSON.parse)
      .catch(() => null);
    if (!service) continue;
    const { serviceId, generation, state, hostPid, corePid } = service;
    diagnostics.services.push({ serviceId, generation, state, hostPid, corePid });
  }
  await writeFile(join(shots, "host-diagnostics.json"), JSON.stringify(diagnostics, null, 2));
}

try {
  // 无 Electron 窗口直接启动真实 Host 并通过 GuiSourceSession 发布工作台来源。
  const launchStartedAt = performance.now();
  workbenchHost = await scene.launchWebWorkbench("web", model.port, {
    extraModels: ["fixture-alt"],
  });
  const env = workbenchHost.env;
  originalHost = await readFixtureHost(env);
  const port = workbenchHost.port;
  console.log(
    `… Host 网页在 127.0.0.1:${port}（无 Electron 模式，启动耗时 ${Math.round(performance.now() - launchStartedAt)}ms）`,
  );

  const chromiumPath = process.env.AREAL_CHROMIUM || process.env.AREAL_GUI_TEST_BROWSER;
  browser = await launchTestChromium({
    ...(chromiumPath ? { executablePath: chromiumPath } : { channel: "chrome" }),
    args: process.getuid?.() === 0 ? ["--no-sandbox"] : [],
  });
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    locale: "zh-CN",
  });
  await context.routeWebSocket(/\/host\/socket$/, dropOneAcceptedSend);
  await context.addInitScript(recordToasts);
  page = await context.newPage();
  page.setDefaultTimeout(20_000);
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));

  // 旅程 W0：浏览器第一次打开要本机批准；批准后进入工作台。
  await page.goto(`http://127.0.0.1:${port}/`);
  const pending = page.getByText(/areal host web approve [0-9a-f-]{36}/);
  await pending.waitFor({ timeout: 60_000 });
  // 批准页按设计要显示带设备标识的命令，不做“无原始标识”检查。
  const background = page.locator("#root [inert][aria-hidden=true]");
  assert.equal(await background.count(), 1);
  assert.doesNotMatch(
    await page.locator("body").ariaSnapshot(),
    /正在加载|启动时间比平时稍长|打开设置/,
  );
  await page.getByText(/--scope observe,submit,approve,manage/).waitFor();
  await shot("pairing");
  const device = (await pending.innerText()).match(/approve ([0-9a-f-]{36})/)[1];
  execFileSync(
    coreBin,
    ["host", "web", "approve", device, "--scope", "observe,submit,approve,manage"],
    { env, stdio: "ignore" },
  );
  await page.getByText("检查批准状态").click();
  await page.getByTestId("chat-input").first().waitFor({ timeout: 60_000 });
  record(await inspectPage(page, "W0 批准后进入工作台"));

  // 旅程 W1：网页里按路径打开项目，新建对话。
  const categories = page.locator('button[aria-label="项目分类"]');
  if ((await categories.getAttribute("aria-expanded")) === "false") await categories.click();
  await page.locator('button[aria-label="打开项目"]').click();
  const choice = page.getByRole("menuitem").first();
  if (await choice.isVisible().catch(() => false)) await choice.click();
  const picker = page.getByRole("dialog", { name: "打开项目" });
  await submitProjectPath(page, "relative-folder");
  await picker.getByRole("alert").waitFor();
  await submitProjectPath(page, scene.project);
  const create = page.locator('button[aria-label="在项目 demo 中新建对话"]');
  await create.waitFor({ timeout: 60_000 });
  await page.waitForFunction(
    () => {
      const button = document.querySelector('button[aria-label="在项目 demo 中新建对话"]');
      return button instanceof HTMLButtonElement && !button.disabled;
    },
    { timeout: 60_000 },
  );
  await shot("project");
  record(await inspectPage(page, "W1 网页打开项目"));
  await create.click({ force: true });

  const workbench = page.getByTestId("areal-workbench");
  // 新对话先是项目草稿，首条消息被 Host 受理后才有 Thread ID。
  await workbench.waitFor();
  const projectId = await workbench.getAttribute("data-project-id");
  assert.ok(projectId, "草稿属于刚刚打开的项目");
  assert.ok(!(await workbench.getAttribute("data-thread-id")), "创建草稿不提前分配会话");
  const mainComment = {
    id: "web-main-review-comment",
    path: "src/math.ts",
    root: scene.project,
    scope: "working-tree",
    ref: "",
    token: "web-journey-review",
    head: "head",
    base: "base",
    side: "additions",
    start: 1,
    end: 1,
    snippet: "export const add = (a: number, b: number) => a + b;",
    body: "网页主会话结构化评论",
  };
  const newReviewKey = `areal-gui:review-comments:${projectId}:new`;
  await page.evaluate(
    ({ key, comment }) => {
      localStorage.setItem(key, JSON.stringify({ comments: [comment], attachedIds: [comment.id] }));
      window.dispatchEvent(new CustomEvent("areal-review-comments-change", { detail: key }));
    },
    { key: newReviewKey, comment: mainComment },
  );
  await page.getByRole("button", { name: "1 个评论", exact: true }).waitFor();

  // 旅程 W2：发送 → 审批卡出现、输入框仍在 → 审批中继续排队 → 允许 → 本轮完成。
  stage = "coldStartFirstSend";
  const input = page.getByTestId("chat-input").first();
  await page.getByRole("button", { name: /^选择模型/ }).click();
  await page.getByRole("radio", { name: "fixture", exact: true }).click();
  await input.fill("给 src/math.ts 加一个 clamp 函数");
  await sendReady(page);
  const w2SendCheck = await expectFeedback(page, "W2 回车发送", () => input.press("Enter"), {
    until: page.locator(".messages").getByText("给 src/math.ts 加一个 clamp 函数"),
  });
  record(w2SendCheck);
  const approval = page.locator('.decision-card[data-interaction="approval"]');
  await approval.waitFor({ timeout: 60_000 });
  const threadId = await workbench.getAttribute("data-thread-id");
  assert.equal(await workbench.getAttribute("data-project-id"), projectId);
  assert.ok(threadId, "Host 受理首条消息后发布原会话身份");
  const createTraces = commandTrace.filter((entry) => entry.method === "session.create");
  assert.equal(createTraces.length, 1, "FM-CHAT-01: 冷项目首条发送应一次受理，不得重试多次创建");
  const firstCreate = createTraces[0];
  assert.equal(
    firstCreate.admissionState,
    "accepted",
    "FM-CHAT-01: 首次 session.create 必须直接受理",
  );
  assert.equal(firstCreate.errorCode, null, "FM-CHAT-01: 首次发送不得返回任何错误码");
  assert.notEqual(firstCreate.submissionUnknown, true, "FM-CHAT-01: 首次发送不得落入 UNKNOWN");
  await shot("approval");
  await passFact(
    "coldStartFirstSend",
    {
      ruleId: "FM-CHAT-01",
      projectId,
      commandId: firstCreate.commandId,
      admissionState: firstCreate.admissionState,
      errorCode: firstCreate.errorCode,
      createAttempts: createTraces.length,
      bypassedReadinessProbe: false,
    },
    ["web-approval.png"],
  );
  stage = "requestAccepted";
  await passFact("requestAccepted", {
    projectId,
    threadId,
    commandId: firstCreate.commandId,
    serviceGeneration: firstCreate.returnedGeneration ?? firstCreate.serviceGeneration ?? null,
    admissionState: firstCreate.admissionState,
  });
  stage = "turnSettled";
  const mainReviewKey = `areal-gui:review-comments:${projectId}:${threadId}`;
  assert.equal(await input.isVisible(), true, "审批时输入框仍在");
  const w2ApprovalCheck = await inspectPage(page, "W2 等审批");
  record(w2ApprovalCheck);
  await input.fill("顺便把 README 也更新");
  const w2QueueCheck = await expectFeedback(page, "W2 审批中排队", () => input.press("Enter"), {
    until: page.locator(".composer-queue"),
  });
  record(w2QueueCheck);
  await approval.getByRole("button", { name: /允许/ }).first().click();
  await page
    .getByText(reply.split("\n")[0].replace("## ", ""))
    .first()
    .waitFor({ timeout: 60_000 });
  const sentMainComment = page.getByRole("button", { name: "已发送的 1 个评论", exact: true });
  await sentMainComment.waitFor();
  await sentMainComment.click();
  await page.getByText(mainComment.body, { exact: true }).waitFor();
  const authoritative = await readCoreThread({
    binary: coreBin,
    env,
    gui,
    threadId,
    workspace: scene.project,
  });
  const firstTurn = authoritative.turns?.[0];
  assert.equal(authoritative.id, threadId, "权威 Core Thread ID 必须与页面一致");
  assert.ok(firstTurn?.id, "权威 Core 必须记录首条 Turn 身份");
  assert.equal(firstTurn.status, "completed", "权威 Core 首条 Turn 必须结算为 completed");
  await passFact("turnSettled", {
    threadId: authoritative.id,
    turnId: firstTurn.id,
    status: firstTurn.status,
    commandId: firstCreate.commandId,
  });
  stage = "visibleResult";
  const w2VisibleCheck = await inspectPage(page, "W2 首轮可见结果");
  record(w2VisibleCheck);
  assert.deepEqual(w2SendCheck.problems, [], "W2 首条发送交互体检无告警");
  assert.deepEqual(w2VisibleCheck.problems, [], "W2 首轮可见结果体检无告警");
  assert.deepEqual(pageErrors, [], "W2 首轮完成前无未捕获页面异常");
  await shot("first-turn-visible");
  await passFact(
    "visibleResult",
    {
      threadId,
      turnId: firstTurn.id,
      replyVisible: true,
      reviewCommentVisible: true,
      uxProblems: w2VisibleCheck.problems.length,
      pageErrors: pageErrors.length,
    },
    ["web-first-turn-visible.png"],
  );
  stage = "attachmentSubmitted";
  const draftCommentsRemaining = await page.evaluate(
    (key) => JSON.parse(localStorage.getItem(key) || '{"comments":[]}').comments.length,
    newReviewKey,
  );
  assert.equal(draftCommentsRemaining, 0, "FM-CHAT-02: 发送后草稿评论应清空");
  await passFact(
    "attachmentSubmitted",
    {
      ruleId: "FM-CHAT-02",
      threadId,
      turnId: firstTurn.id,
      commentVisible: true,
      draftCleared: draftCommentsRemaining === 0,
    },
    ["web-first-turn-visible.png"],
  );
  stage = "queuedFollowUp";

  // 先结算队列条目触发的审批，UNKNOWN 注入必须命中空闲会话的下一次发送。
  const pendingApproval = page
    .getByTestId("chat-view")
    .locator('.decision-card[data-interaction="approval"]');
  await pendingApproval.getByRole("button", { name: /拒绝/ }).first().click();
  await pendingApproval.waitFor({ state: "detached", timeout: 60_000 });
  await page
    .locator('[data-turn-status="completed"][data-latest-turn="true"]')
    .filter({ hasText: "顺便把 README 也更新" })
    .waitFor({ timeout: 60_000 });
  const afterQueue = await readCoreThread({
    binary: coreBin,
    env,
    gui,
    threadId,
    workspace: scene.project,
  });
  const secondTurn = afterQueue.turns?.[1];
  assert.ok(
    secondTurn?.id && secondTurn.id !== firstTurn.id,
    "FM-CHAT-03: 排队消息必须生成独立 Turn",
  );
  assert.equal(secondTurn.status, "completed", "FM-CHAT-03: 排队 Turn 必须结算为 completed");
  assert.deepEqual(w2ApprovalCheck.problems, [], "FM-CHAT-03: 等审批时状态诚实且无体检告警");
  assert.deepEqual(w2QueueCheck.problems, [], "FM-CHAT-03: 审批中排队交互有及时反馈");
  await passFact("queuedFollowUp", {
    ruleId: "FM-CHAT-03",
    threadId,
    firstTurnId: firstTurn.id,
    secondTurnId: secondTurn.id,
    secondTurnStatus: secondTurn.status,
    approvalUxProblems: w2ApprovalCheck.problems.length,
    queueFeedbackProblems: w2QueueCheck.problems.length,
  });

  // FM-CHAT-04：中途切换模型后发下一条引导消息，核对出站请求命中新模型且前序轮次完整。
  stage = "modelSwitchNextTurn";
  await page.getByRole("button", { name: /^选择模型/ }).click();
  await page.getByRole("radio", { name: "fixture-alt", exact: true }).click();
  // 等待模型配置写入结算后再按回车发送，避免 configuring 期间吞掉按键。
  await page
    .locator(
      '[data-testid="composer-model-trigger"][aria-label="选择模型 · fixture-alt"]:not([aria-busy="true"])',
    )
    .waitFor({ timeout: 30_000 });
  await input.fill("切换模型后的引导消息");
  await sendReady(page);
  await input.press("Enter");
  await page
    .locator('[data-turn-status="completed"][data-latest-turn="true"]')
    .filter({ hasText: "已使用新模型回复" })
    .waitFor({ timeout: 60_000 });
  const switchedRequest = model.requests.findLast(
    (entry) => entry.userText === "切换模型后的引导消息",
  );
  assert.equal(
    switchedRequest?.model,
    "fixture-alt",
    "FM-CHAT-04: 切换模型后出站请求必须命中新模型 fixture-alt",
  );
  const afterSwitch = await readCoreThread({
    binary: coreBin,
    env,
    gui,
    threadId,
    workspace: scene.project,
  });
  const thirdTurn = afterSwitch.turns?.[2];
  assert.equal(afterSwitch.turns?.[0]?.id, firstTurn.id, "FM-CHAT-04: 切模型不破坏第 1 轮历史");
  assert.equal(afterSwitch.turns?.[1]?.id, secondTurn.id, "FM-CHAT-04: 切模型不破坏第 2 轮历史");
  assert.equal(thirdTurn?.status, "completed", "FM-CHAT-04: 新模型轮次必须结算为 completed");
  await passFact("modelSwitchNextTurn", {
    ruleId: "FM-CHAT-04",
    threadId,
    turnId: thirdTurn.id,
    outboundModel: switchedRequest.model,
    priorTurnsIntact: true,
  });
  // 切回默认 fixture，保持后续 W2b/W3/W6 基线一致。
  await page.getByRole("button", { name: /^选择模型/ }).click();
  await page.getByRole("radio", { name: "fixture", exact: true }).click();
  await page
    .locator(
      '[data-testid="composer-model-trigger"][aria-label="选择模型 · fixture"]:not([aria-busy="true"])',
    )
    .waitFor({ timeout: 30_000 });

  // FM-CHAT-05：生成中触发停止/取消，核对权威中断态，并验证随后可继续发新消息完成。
  stage = "visibleStreaming";
  await input.fill("触发可取消的长任务");
  await sendReady(page);
  await input.press("Enter");
  await page
    .locator('[data-turn-status="inProgress"][data-latest-turn="true"]')
    .filter({ hasText: "正在处理长任务…" })
    .waitFor({ timeout: 60_000 });
  const live = page.locator('[data-turn-status="inProgress"][data-latest-turn="true"]');
  const originalTurnId = await live.getAttribute("data-turn-id");
  assert.ok(originalTurnId);
  model.advanceLongTask();
  await live.filter({ hasText: "正在处理长任务…仍在执行" }).waitFor();
  assert.equal(await live.getAttribute("data-turn-id"), originalTurnId);
  await passFact("visibleStreaming", { threadId, originalTurnId, visibleDeltas: 2 });
  stage = "cancelAndContinue";
  const stopButton = page.getByRole("button", { name: "暂停执行", exact: true });
  await stopButton.waitFor({ timeout: 60_000 });
  await stopButton.click();
  await page.locator('section[data-turn-status="interrupted"]').waitFor({ timeout: 60_000 });
  const afterCancel = await readCoreThread({
    binary: coreBin,
    env,
    gui,
    threadId,
    workspace: scene.project,
  });
  const cancelledTurn = afterCancel.turns?.[3];
  assert.equal(cancelledTurn?.id, originalTurnId);
  assert.equal(
    cancelledTurn?.status,
    "interrupted",
    "FM-CHAT-05: 停止后权威 Core Turn 必须结算为 interrupted",
  );
  await input.fill("取消后的继续消息");
  await sendReady(page);
  await input.press("Enter");
  await page
    .locator('[data-turn-status="completed"][data-latest-turn="true"]')
    .filter({ hasText: "取消后继续完成" })
    .waitFor({ timeout: 60_000 });
  const afterContinue = await readCoreThread({
    binary: coreBin,
    env,
    gui,
    threadId,
    workspace: scene.project,
  });
  const continuedTurn = afterContinue.turns?.[4];
  assert.equal(afterContinue.turns[3].id, originalTurnId);
  assert.equal(afterContinue.turns[3].status, "interrupted");
  assert.notEqual(continuedTurn?.id, originalTurnId);
  assert.equal(
    continuedTurn?.status,
    "completed",
    "FM-CHAT-05: 取消后续发新消息必须结算为 completed",
  );
  await passFact("cancelAndContinue", {
    ruleId: "FM-CHAT-05",
    threadId,
    cancelledTurnId: cancelledTurn.id,
    cancelledStatus: cancelledTurn.status,
    continuedTurnId: continuedTurn.id,
    continuedStatus: continuedTurn.status,
  });
  stage = "followUpAndOtherJourneys";

  // 旅程 W2b：真实 Host 已受理但浏览器丢失回执。自动核对原 requestId
  // 后只消费该评论，历史里的结构化 part 仍来自 Core 的权威快照。
  const unknownComment = {
    ...mainComment,
    id: "web-unknown-review-comment",
    body: "网页 UNKNOWN 后核对的评论",
  };
  await page.evaluate(
    ({ key, comment }) => {
      localStorage.setItem(key, JSON.stringify({ comments: [comment], attachedIds: [comment.id] }));
      window.dispatchEvent(new CustomEvent("areal-review-comments-change", { detail: key }));
    },
    { key: mainReviewKey, comment: unknownComment },
  );
  unknownSend.armed = true;
  await input.fill("触发 UNKNOWN 核对");
  await sendReady(page);
  await input.press("Enter");
  const originalSubmission = await page.waitForFunction(
    (key) => JSON.parse(localStorage.getItem(key) || "{}").submission?.requestId,
    mainReviewKey,
    { timeout: 60_000 },
  );
  assert.ok(unknownSend.dropped && unknownSend.requestId, "原发送的受理回执已按夹具预期丢失");
  assert.equal(
    await originalSubmission.jsonValue(),
    unknownSend.requestId,
    "草稿引用与丢失的原请求一致",
  );
  await page.reload();
  await page.getByTestId("chat-input").first().waitFor({ timeout: 60_000 });
  const unknownMessage = page.locator(".messages").getByText("触发 UNKNOWN 核对", { exact: true });
  await unknownMessage.waitFor({ timeout: 60_000 });
  await page.waitForFunction(
    (key) => {
      const value = JSON.parse(localStorage.getItem(key) || '{"comments":[]}');
      return value.comments.length === 0 && value.submission === undefined;
    },
    mainReviewKey,
    { timeout: 60_000 },
  );
  const unknownCommentButton = page
    .getByRole("button", { name: "已发送的 1 个评论", exact: true })
    .last();
  await unknownCommentButton.click();
  await page.getByText(unknownComment.body, { exact: true }).waitFor();
  record(await inspectPage(page, "W2b UNKNOWN 原请求核对"));
  await shot("done");
  record(await inspectPage(page, "W2 本轮完成"));
  // 先关闭审查评论浮层，再拒绝审批并等待本轮真正结算，避免浮层拦截或断连重连期间提前 reload 导致审批悬空。
  await page.keyboard.press("Escape");
  await pendingApproval.getByRole("button", { name: /拒绝/ }).first().click();
  await pendingApproval.waitFor({ state: "detached", timeout: 60_000 });
  await page
    .locator('[data-turn-status="completed"][data-latest-turn="true"]')
    .filter({ hasText: "触发 UNKNOWN 核对" })
    .waitFor({ timeout: 60_000 });

  // 旅程 W3：刷新后对话还在（Host 是唯一真相，不靠页面内存）。
  await page.reload();
  await page.getByText("已添加 clamp").first().waitFor({ timeout: 60_000 });
  await page.getByRole("button", { name: "已发送的 1 个评论", exact: true }).first().click();
  await page.getByText(mainComment.body, { exact: true }).waitFor();
  record(await inspectPage(page, "W3 刷新后对话仍在"));

  // 旅程 W6：侧边聊天经 Host 附加观察显示：打开、发送后右侧能看到自己的问题和回复进度，不依赖桌面后台快照。
  const sideComment = "网页 Side 结构化评论";
  await input.fill("/side");
  await page
    .getByRole("option", { name: /\/side/ })
    .first()
    .click();
  const sidePane = page.getByTestId("side-chat-pane").filter({ visible: true });
  const sideInput = sidePane.getByTestId("side-chat-input");
  await sideInput.waitFor({ timeout: 60_000 });
  const sideThreadId = await sidePane.getAttribute("data-thread-id");
  assert.match(sideThreadId ?? "", /^[0-9a-f-]{36}$/i);
  // Side 草稿在内存中，通过子会话自己的轮次审查保存评论。
  await sideInput.fill("准备一处侧边审查改动");
  await sidePane.getByTestId("side-chat-send").click();
  const sideReview = sidePane.getByRole("button", { name: "查看变更", exact: true });
  const sideApproval = sidePane.locator('.decision-card[data-interaction="approval"]');
  const reviewTurn = sidePane
    .locator('[data-turn-status="completed"][data-latest-turn="true"]')
    .filter({ hasText: "准备一处侧边审查改动" });
  await reviewTurn.or(sideApproval).first().waitFor({ timeout: 60_000 });
  if (await sideApproval.isVisible()) {
    await sideApproval.getByRole("button", { name: /允许/ }).first().click();
  }
  // 历史窗口延迟读取成功工具的正文；审查入口需要原文件回执。
  await reviewTurn.getByRole("button", { name: /工作了/ }).click();
  await reviewTurn.locator("button.tool-summary-row").filter({ hasText: "side-review.ts" }).click();
  // 展开后的正文和变更统计分别异步加载，都会移动下方的审查入口。等本轮两处回执可见再点击。
  await reviewTurn
    .locator("[data-tool-id]")
    .filter({ hasText: /export const sideReview/ })
    .waitFor();
  await reviewTurn.getByLabel("合计新增 1 行，删除 0 行", { exact: true }).waitFor();
  // 展开工具时阅读位置会跟随标题。等高度动画结束，再把鼠标移到入口并确认滚动后的命中位置。
  await reviewTurn.evaluate(async (turn) => {
    const transitions = turn
      .getAnimations({ subtree: true })
      .filter((animation) => Number.isFinite(animation.effect?.getComputedTiming().endTime));
    await Promise.allSettled(transitions.map((animation) => animation.finished));
  });
  await sideReview.hover();
  await sideReview.evaluate(async (button) => {
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
    if (!button.matches(":hover")) throw Error("侧边聊天审查入口滚动后丢失指针命中");
  });
  await sideReview.click();
  await sidePane.getByTestId("workspace-review").waitFor();
  const reviewLine = sidePane
    .locator('[data-line][data-line-type="change-addition"]')
    .filter({ hasText: /export const sideReview/ });
  await reviewLine.click();
  await sidePane.getByRole("button", { name: "变更选项" }).click();
  await page.getByRole("menuitem", { name: "评论所选行" }).click();
  await sidePane.getByRole("textbox", { name: "审查评论" }).fill(sideComment);
  await sidePane.getByRole("button", { name: "保存评论" }).click();
  await sidePane.getByRole("button", { name: "返回聊天" }).click();
  await sidePane.getByRole("button", { name: "1 个评论", exact: true }).waitFor();
  await sideInput.fill("侧边：这个函数叫什么");
  await sidePane.getByTestId("side-chat-send").click();
  await sidePane.getByText("侧边：这个函数叫什么").first().waitFor({ timeout: 60_000 });
  await sidePane
    .locator('.decision-card, :text("添加 clamp")')
    .first()
    .waitFor({ timeout: 60_000 });
  const sentSideComment = sidePane.getByRole("button", { name: "已发送的 1 个评论", exact: true });
  const sentSideCommentBody = page
    .locator('[data-slot="popover-content"]')
    .filter({ hasText: "已发送的审查评论" })
    .getByText(sideComment, { exact: true });
  await sentSideComment.waitFor();
  await sentSideComment.click();
  await sentSideCommentBody.waitFor();
  await page.keyboard.press("Escape");
  const completedSideTurn = sidePane
    .locator('[data-turn-status="completed"][data-latest-turn="true"]')
    .filter({ hasText: "侧边：这个函数叫什么" });
  await completedSideTurn.or(sideApproval).first().waitFor({ timeout: 60_000 });
  if (await sideApproval.isVisible()) {
    await sideApproval.getByRole("button", { name: /拒绝/ }).first().click();
    await sideApproval.waitFor({ state: "detached", timeout: 60_000 });
  }
  await completedSideTurn.waitFor({ timeout: 60_000 });
  // Side 标签归当前连接。通过审查面板重挂聊天，检查原子会话的结构化评论。
  await sideReview.first().click();
  await sideInput.waitFor({ state: "detached" });
  await sidePane.getByRole("button", { name: "返回聊天" }).click();
  assert.equal(await sidePane.getAttribute("data-thread-id"), sideThreadId);
  await page
    .getByTestId("side-chat-pane")
    .getByRole("button", { name: "已发送的 1 个评论", exact: true })
    .click();
  await sentSideCommentBody.waitFor();
  await shot("side-chat");
  record(await inspectPage(page, "W6 侧边聊天"));

  // 旅程 W5：待主会话与辅助会话的活动结算，再检查取消和确认归档。
  await page
    .locator('.navigation-task-row:is([data-state="working"], [data-state="needsYou"])')
    .first()
    .waitFor({ state: "detached", timeout: 60_000 });
  const archiveId = await page
    .locator(".navigation-task-row[data-thread-id]")
    .first()
    .getAttribute("data-testid");
  assert.ok(archiveId);
  const archiveRow = page.getByTestId(archiveId);
  const requestArchive = async () => {
    await archiveRow.hover();
    await archiveRow.getByRole("button", { name: /^任务操作 / }).click();
    await page.getByRole("menuitem", { name: "归档", exact: true }).click();
  };
  const confirmDialog = page.getByRole("dialog").filter({ hasText: "归档此会话？" });
  await requestArchive();
  await confirmDialog.waitFor();
  await shot("archive-confirm");
  await confirmDialog.getByRole("button", { name: "取消" }).click();
  await confirmDialog.waitFor({ state: "hidden" });
  assert.equal(await archiveRow.count(), 1, "取消后会话仍在");
  await requestArchive();
  await confirmDialog.getByRole("button", { name: "归档", exact: true }).click();
  await archiveRow.waitFor({ state: "detached", timeout: 60_000 });
  record(await inspectPage(page, "W5 归档先确认"));

  stage = "settingsAndTasks";
  const catalog = await callHost(page, "projectless", { operation: "catalog" });
  for (const id of ["fixture", "fixture-alt"])
    assert.ok(catalog.models.some((model) => model.modelId === id && model.available));
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await page.getByRole("button", { name: "常规", exact: true }).click();
  const notifications = page.getByRole("switch", { name: "任务通知", exact: true });
  assert.equal(await notifications.getAttribute("aria-checked"), "true");
  await notifications.click();
  await page.locator('[role="switch"][aria-label="任务通知"][aria-checked="false"]').waitFor();
  await until(
    async () => (await readHostSnapshot(page)).library.settings.taskNotifications === false,
    "Host publishes the notification preference",
  );
  const library = JSON.parse(await readFile(join(env.AREAL_CORE_HOME, "library.json"), "utf8"));
  assert.equal(library.settings.taskNotifications, false);
  await shot("settings");
  record(await inspectPage(page, "W4 设置页"));
  await page.getByRole("button", { name: "返回应用", exact: true }).click();
  await page.getByRole("button", { name: "定时任务", exact: true }).click();
  await page.getByRole("button", { name: "新建定时任务", exact: true }).click();
  const dialog = page.getByRole("dialog");
  const objective = "网页定时任务写入验证";
  await dialog.getByRole("textbox", { name: "指令", exact: true }).fill(objective);
  await dialog.getByRole("button", { name: "创建", exact: true }).click();
  await page.getByLabel("定时任务会话").waitFor();
  const created = (await callHost(page, "tasks", { operation: "list" })).data.find(
    (task) => task.objectivePreview === objective,
  );
  assert.ok(created?.id);
  const task = await callHost(page, "manage", {
    operation: "task",
    projectId: created.executionProjectId ?? created.projectId,
    taskId: created.id,
  });
  assert.equal(task.id, created.id);
  assert.equal(task.objective, objective);
  assert.ok(task.scheduleV2);
  assert.deepEqual(protocolErrors, [], "Host 请求没有非预期参数或命令错误");
  assert.deepEqual(pageErrors, [], "页面没有未捕获异常");
  await passFact("settingsAndTasks", {
    catalogSize: catalog.models.length,
    taskNotifications: false,
    taskId: task.id,
    revision: task.revision,
    protocolErrors,
    pageErrors,
  });
} catch (error) {
  console.error("旅程失败：", error);
  if (!journeyReport.firstFailure) {
    journeyReport.firstFailure = {
      stage,
      message: error instanceof Error ? error.message : String(error),
    };
    const activeFact = journeyReport.facts.find((fact) => fact.id === stage);
    if (activeFact && activeFact.status === "pending") activeFact.status = "failed";
  }
  if (page) {
    await page.screenshot({ path: join(shots, "web-failure.png") }).catch(() => {});
    const text = await page
      .locator("body")
      .innerText()
      .catch(() => "");
    console.log(`失败时页面正文：\n${text.slice(0, 2000)}`);
  }
  throw error;
} finally {
  await preserveHostDiagnostics().catch((error) => {
    console.error("Host 诊断保存失败：", error.code ?? error.name);
  });
  await browser?.close();
  await writeFile(
    join(shots, "journey-result.json"),
    JSON.stringify({ results, unknownSend, sends, commandTrace }, null, 2),
  );
  try {
    if (workbenchHost) {
      const hostInfo = originalHost ?? (await readFixtureHost(workbenchHost.env));
      await workbenchHost.close();
      await settleFixtureHostAfterQuit(coreBin, workbenchHost.env, shots, { host: hostInfo });
      await cleanupSyntheticHostKeychain(
        workbenchHost.env.AREAL_HARNESS_SERVICE_HOME,
        scene.scratch,
      );
      await writeFile(
        join(shots, "cleanup.json"),
        JSON.stringify({ mode: "headless-host", hostPid: hostInfo.pid, stopped: true }),
      );
      await makeFixtureDirectoriesWritable(scene.scratch);
      await rm(scene.scratch, { recursive: true, force: true, maxRetries: 5 });
    } else {
      await scene.dispose();
      await writeFile(join(shots, "cleanup.json"), JSON.stringify({ disposed: true }));
    }
    journeyReport.cleanup = { status: "passed", evidence: ["cleanup.json"] };
  } catch (error) {
    await writeFile(join(shots, "cleanup-error.txt"), String(error)).catch(() => {});
    cleanupFailure = error;
    journeyReport.cleanup = {
      status: "failed",
      evidence: ["cleanup-error.txt"],
      message: error instanceof Error ? error.message : String(error),
    };
    if (!journeyReport.firstFailure) {
      journeyReport.firstFailure = {
        stage: "cleanup",
        message: error instanceof Error ? error.message : String(error),
      };
    }
    console.error("旅程清理失败：", error);
  } finally {
    model.close();
  }
  const failedSteps = results.filter((result) => result.problems.length);
  if (failedSteps.length && !journeyReport.firstFailure) {
    journeyReport.firstFailure = {
      stage: failedSteps[0].step,
      message: failedSteps[0].problems.join("；"),
    };
  }
  journeyReport.unreached = factIds.filter((item) => !journeyReport.reached.includes(item));
  journeyReport.status =
    !journeyReport.firstFailure &&
    journeyReport.facts.every((fact) => fact.status === "passed") &&
    journeyReport.cleanup.status === "passed"
      ? "passed"
      : "failed";
  await saveJourneyReport();
}
if (cleanupFailure) throw cleanupFailure;
const failed = results.filter((result) => result.problems.length);
console.log(
  `${results.length - failed.length}/${results.length} 步通过；截图与业务报告在 ${shots}`,
);
process.exit(failed.length ? 1 : 0);
