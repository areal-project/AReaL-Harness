import { expect, open, test } from "nsh/test";
import { candidateErrorMessage } from "../features/chat/composer/uiHelpers";
import { createHostNoticeGate } from "../app-shell/notifications";
import { desktopEvents, type HostNotice } from "../transports/nativeDesktop";
import { uiLocale } from "../shared/i18n";

test("Bug 1: draft `/` passes agentProfile to manage.read(skills), loads skills with zero error banner", async () => {
  expect(candidateErrorMessage("skills-unavailable")).not.toBe(
    "Some suggestions are unavailable. Try again.",
  );

  const app = await open("./LiveDogfood4BugsProbe.tsx", {
    platform: "macos",
    width: 960,
    height: 720,
    host: { params: { scene: "draft-slash" } },
  });

  await app.waitFor("id:draft.composer.input");
  await app.type("id:draft.composer.input", "/");
  await app.waitUntil(() => app.texts().some((t) => t.includes("deploy-check")));

  const allTexts = app.texts().join("\n");
  expect(allTexts.includes("Some suggestions are unavailable. Try again.")).toBe(false);
  expect(allTexts.includes("deploy-check")).toBe(true);

  const requests = app.texts("id:probe.skillRequests").join(" ");
  expect(requests.includes('"agentProfile":{"id":"default","revision":"rev-1"}')).toBe(true);
});

test("Bug 2: terminal receives focus after composer focus and surfaces processWrite errors without killing PTY", async () => {
  const app = await open("./LiveDogfood4BugsProbe.tsx", {
    platform: "macos",
    width: 960,
    height: 520,
    host: { params: { scene: "terminal-focus-write" } },
  });

  await app.waitFor("id:probe.openTerminal");
  expect(app.texts("id:probe.responder").join("")).toBe("composer");

  await app.press("id:probe.openTerminal");
  await app.waitFor("id:terminal.pane");
  await app.waitFor("id:terminal.statusDot");

  // Re-focusing composer and clicking the terminal tab must restore terminal focus
  await app.press("id:probe.focusComposer");
  await app.press("id:terminal.tab.1");

  // Sending normal keystrokes reaches processWrite; sending '!' triggers a write error
  await app.type("id:terminal.pane", "a!");
  await app.waitFor("id:terminal.inputError");

  const errorText = app.texts("id:terminal.inputError").join(" ");
  expect(errorText.includes("PTY write EPIPE")).toBe(true);
  // PTY must NOT be silently torn down on a write error
  expect(app.texts("id:probe.terminateCount").join("")).toBe("0");
  expect(app.count("id:terminal.statusDot")).toBe(1);

  // Input fence must block further writes and survive an unrelated successful processResize
  const writesAtError = Number(app.texts("id:probe.writeCount").join(""));
  const resizesAtError = Number(app.texts("id:probe.resizeCount").join(""));
  await app.press("id:probe.resizeTerminal");
  await app.waitUntil(() => Number(app.texts("id:probe.resizeCount").join("")) > resizesAtError);
  expect(app.count("id:terminal.inputError")).toBe(1);
  let blockedByReadOnly = false;
  try {
    await app.type("id:terminal.pane", "x");
  } catch {
    blockedByReadOnly = true;
  }
  expect(blockedByReadOnly).toBe(true);
  expect(Number(app.texts("id:probe.writeCount").join(""))).toBe(writesAtError);
  expect(app.count("id:terminal.inputError")).toBe(1);

  // Explicit user recovery clears the error banner and allows fresh input
  await app.press("id:terminal.inputError.dismiss");
  await app.waitUntil(() => app.count("id:terminal.inputError") === 0);
  await app.type("id:terminal.pane", "b");
  await app.waitUntil(() => Number(app.texts("id:probe.writeCount").join("")) > writesAtError);
});

test("Bug 3: normal production send hides raw Accepted banner while rejected/unknown receipts still surface", async () => {
  const app = await open("./LiveDogfood4BugsProbe.tsx", {
    platform: "macos",
    width: 1440,
    height: 900,
    host: { params: { scene: "receipt-and-toast" } },
  });

  await app.waitUntil(() => app.count("id:chat.turn/turn-1/a1") === 1);

  // Normal accepted send: draft clears, ZERO "Accepted" banner and ZERO raw UUID
  await app.type("id:composer.input", "Hello clean send");
  await app.press("id:composer.send");
  await app.waitUntil(() => !app.texts().some((t) => t.includes("Hello clean send")));
  await app.waitFor("Clean send complete");
  const afterAccepted = app.texts();
  expect(afterAccepted.some((t) => t.trim() === "Accepted" || t.trim() === "Queued")).toBe(false);
  expect(afterAccepted.some((t) => t.includes("15650dc3-f533-4df6-8460-0123de9cca1e"))).toBe(false);

  // Rejected send: actionable error message MUST surface
  await app.press("id:probe.receipt.rejected");
  await app.type("id:composer.input", "Rejected send");
  await app.press("id:composer.send");
  await app.waitUntil(() =>
    app.texts().some((t) => t.includes("Conversation configuration changed")),
  );

  // Unknown receipt: recovery notice MUST surface
  await app.press("id:probe.receipt.unknown");
  await app.type("id:composer.input", "Unknown send");
  await app.press("id:composer.send");
  await app.waitUntil(() => app.texts().some((t) => t.includes("unconfirmed")));
});

test("Bug 4: host.notice preserves metadata, suppresses active/focused completion, deduplicates by id, and localizes fallback", async () => {
  uiLocale.set("en");
  const received: HostNotice[] = [];
  const accept = desktopEvents(
    {
      generation: "gen-1",
      revision: 1,
      hardwareAcceleration: true,
      networkSettings: {},
      sourceId: "src-1",
    },
    async () => ({
      generation: "gen-1",
      revision: 1,
      hardwareAcceleration: true,
      networkSettings: {},
      sourceId: "src-1",
    }),
    () => {},
    (notice) => received.push(notice),
  );
  await accept([
    {
      method: "host.notice",
      params: {
        generation: "gen-1",
        revision: 1,
        hardwareAcceleration: true,
        networkSettings: {},
        sourceId: "src-1",
        notice: {
          id: "n-1",
          kind: "completion",
          projectId: "proj-1",
          threadId: "thread-1",
          body: "打开任务查看详情",
        },
      },
    },
  ]);
  expect(received).toEqual([
    {
      id: "n-1",
      kind: "completion",
      projectId: "proj-1",
      threadId: "thread-1",
      body: "打开任务查看详情",
    },
  ]);

  // Unit-level gate contract matching nativeNotificationDelivery()
  const gate = createHostNoticeGate();
  // Default turnNotifications ("unfocused") suppresses completion when focused
  expect(
    gate.evaluate(
      { id: "c-1", kind: "completion", projectId: "p1", threadId: "t2", body: "Done" },
      { focused: true, activeTarget: { projectId: "p1", threadId: "t1" }, settings: {} },
    ),
  ).toBeNull();
  // Even with turnNotifications === "always", active focused thread completion is suppressed
  expect(
    gate.evaluate(
      { id: "c-2", kind: "completion", projectId: "p1", threadId: "t1", body: "Active thread" },
      {
        focused: true,
        activeTarget: { projectId: "p1", threadId: "t1" },
        settings: { turnNotifications: "always" },
      },
    ),
  ).toBeNull();
  // Unfocused completion with turnNotifications === "never" is suppressed
  expect(
    gate.evaluate(
      { id: "c-3", kind: "completion", projectId: "p1", threadId: "t2", body: "Done" },
      { focused: false, activeTarget: null, settings: { turnNotifications: "never" } },
    ),
  ).toBeNull();
  // taskNotifications === false suppresses non-recovery notices
  expect(
    gate.evaluate(
      { id: "a-1", kind: "approval", projectId: "p1", threadId: "t2", body: "Need approval" },
      { focused: false, activeTarget: null, settings: { taskNotifications: false } },
    ),
  ).toBeNull();
  // Allowed unfocused completion formats with localized context and localizes Chinese fallback
  const allowed = gate.evaluate(
    { id: "c-4", kind: "completion", projectId: "p1", threadId: "t2", body: "打开任务查看详情" },
    { focused: false, activeTarget: null, settings: {} },
  );
  expect(allowed).not.toBeNull();
  expect(allowed!()).toContain("Open task for details");
  expect(allowed!().includes("打开任务查看详情")).toBe(false);
  // Duplicate notice.id is suppressed
  expect(
    gate.evaluate(
      { id: "c-4", kind: "completion", projectId: "p1", threadId: "t2", body: "打开任务查看详情" },
      { focused: false, activeTarget: null, settings: {} },
    ),
  ).toBeNull();

  // Headless AppShell + Notices integration
  const app = await open("./LiveDogfood4BugsProbe.tsx", {
    platform: "macos",
    width: 1440,
    height: 900,
    host: { params: { scene: "receipt-and-toast" } },
  });
  await app.waitUntil(() => app.count("id:chat.turn/turn-1/a1") === 1);

  // Active thread completion & focused background completion MUST NOT show shell.notice
  await app.press("id:probe.notice.activeCompletion");
  await app.press("id:probe.notice.otherFocusedCompletion");
  expect(app.count("id:shell.notice")).toBe(0);

  // Approval notice with Chinese fallback localizes to English at the real toast boundary
  await app.press("id:probe.notice.zhFallbackApproval");
  await app.waitFor("id:shell.notice");
  const noticeText = app.texts("id:shell.notice").join(" ");
  expect(noticeText.includes("Open task for details")).toBe(true);
  expect(noticeText.includes("打开任务查看详情")).toBe(false);

  // Closing and re-emitting the exact same notice.id is deduplicated
  await app.press("id:shell.notice.close");
  await app.waitUntil(() => app.count("id:shell.notice") === 0);
  await app.press("id:probe.notice.zhFallbackApproval");
  expect(app.count("id:shell.notice")).toBe(0);
});
