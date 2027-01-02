import { computed, effect, signal } from "nsh";
import { expect, open, test } from "nsh/test";
import {
  assistantFooterActionsClass,
  isAssistantFooterActionsPinned,
} from "../features/chat/assistantFooter";
import {
  commitOptimisticSendTransaction,
  projectOptimisticTranscript,
} from "../features/chat/composer/optimisticSend";
import { ThreadOutbox } from "../features/chat/composer/outgoing";
import {
  RAPID_ENTER_GUARD_MS,
  createSendKeyGuard,
} from "../features/chat/composer/sendKeyGuard";
import { showsWorking } from "../../client-ts/src/composer-session/index.ts";
import {
  SUBTLE_COLOR_TRANSITION,
  SUBTLE_OPACITY_TRANSITION,
  SUBTLE_POPOVER_TRANSITION,
  SUBTLE_TRANSITION_MS,
} from "../ui-kit/design";
import type { ReadingSnapshot } from "../features/chat/types";

test("subtle motion constants stay within 80-120ms band and strictly respect Reduce Motion", () => {
  expect(SUBTLE_TRANSITION_MS).toBeGreaterThanOrEqual(80);
  expect(SUBTLE_TRANSITION_MS).toBeLessThanOrEqual(120);
  for (const cls of [
    SUBTLE_COLOR_TRANSITION,
    SUBTLE_OPACITY_TRANSITION,
    SUBTLE_POPOVER_TRANSITION,
  ]) {
    expect(cls).toContain("duration-100");
    expect(cls).toContain("motion-reduce:transition-none");
  }
  expect(SUBTLE_COLOR_TRANSITION).toContain("transition-colors");
  expect(SUBTLE_OPACITY_TRANSITION).toContain("transition-opacity");
  expect(SUBTLE_POPOVER_TRANSITION).toContain("transition-opacity");
});

test("assistant footer helper keeps calm hover-reveal at rest and pins immediately on active/copied/selected states", () => {
  const resting = assistantFooterActionsClass(false);
  expect(resting).toContain("opacity-0");
  expect(resting).toContain("group-hover:opacity-100");
  expect(resting).toContain("focus-within:opacity-100");
  expect(resting).toContain("duration-100");
  expect(resting).toContain("motion-reduce:transition-none");

  const pinned = assistantFooterActionsClass(true);
  expect(pinned).toContain("opacity-100");
  expect(pinned).not.toContain("opacity-0");

  expect(
    isAssistantFooterActionsPinned({
      rowKey: "r1",
      turnId: "t1",
      itemId: "a1",
      copiedKey: null,
      usageOpen: false,
      advanced: null,
    }),
  ).toBe(false);
  expect(
    isAssistantFooterActionsPinned({
      rowKey: "r1",
      turnId: "t1",
      itemId: "a1",
      copiedKey: null,
      usageOpen: true,
      advanced: null,
    }),
  ).toBe(true);
  expect(
    isAssistantFooterActionsPinned({
      rowKey: "r1",
      turnId: "t1",
      itemId: "a1",
      copiedKey: "r1",
      advanced: null,
    }),
  ).toBe(true);
  expect(
    isAssistantFooterActionsPinned({
      rowKey: "r1",
      turnId: "t1",
      itemId: "a1",
      advanced: {
        operations: [{ lane: "fork", state: "pending", requestId: "req-1" }],
        feedback: [],
        reads: {},
      } as unknown as Parameters<typeof isAssistantFooterActionsPinned>[0]["advanced"],
    }),
  ).toBe(true);
  expect(
    isAssistantFooterActionsPinned({
      rowKey: "r1",
      turnId: "t1",
      itemId: "a1",
      advanced: {
        operations: [],
        feedback: [{ turnId: "t1", itemId: "a1", rating: "up", reason: "" }],
        reads: {},
      } as unknown as Parameters<typeof isAssistantFooterActionsPinned>[0]["advanced"],
    }),
  ).toBe(true);
  expect(
    isAssistantFooterActionsPinned({
      rowKey: "r1",
      turnId: "t1",
      itemId: "a1",
      advanced: {
        operations: [],
        feedback: [],
        reads: { availability: "failed" },
      } as unknown as Parameters<typeof isAssistantFooterActionsPinned>[0]["advanced"],
    }),
  ).toBe(true);
});

test("SendKey guard enforces Enter, Shift+Enter newline, IME guard, re-entry lock, and rapid double-Enter dedup", () => {
  let now = 1000;
  const guard = createSendKeyGuard({ now: () => now });
  let newlines = 0;
  let submits = 0;
  const handlers = {
    onNewline: () => {
      newlines += 1;
    },
    onSubmit: () => {
      submits += 1;
    },
  };

  // Shift+Enter inserts newline and never submits.
  const nl = guard.dispatch(
    {
      key: "Shift-Enter",
      shiftKey: true,
      nativeComposing: false,
      editable: true,
      shortcut: "enter",
    },
    handlers,
  );
  expect(nl).toEqual({ kind: "newline" });
  expect([newlines, submits]).toEqual([1, 0]);

  // IME composing and 30ms post-composition-end swallow Enter completely.
  guard.noteComposition(true);
  expect(
    guard.dispatch(
      { key: "Enter", nativeComposing: false, editable: true, shortcut: "enter" },
      handlers,
    ),
  ).toEqual({ kind: "ignore", reason: "ime" });
  guard.noteComposition(false);
  now += 20;
  expect(
    guard.dispatch(
      { key: "Enter", nativeComposing: false, editable: true, shortcut: "enter" },
      handlers,
    ),
  ).toEqual({ kind: "ignore", reason: "ime" });
  expect(submits).toBe(0);

  // After IME window expires, Enter dispatches exactly once; rapid double-Enter on same revision is deduplicated.
  now += 20;
  expect(
    guard.dispatch(
      { key: "Enter", nativeComposing: false, editable: true, shortcut: "enter" },
      handlers,
    ),
  ).toEqual({ kind: "submit", busy: undefined });
  now += 40;
  expect(
    guard.dispatch(
      { key: "Enter", nativeComposing: false, editable: true, shortcut: "enter" },
      handlers,
    ),
  ).toEqual({ kind: "ignore", reason: "duplicate" });
  expect(submits).toBe(1);

  // Re-entrant Enter inside onSubmit is rejected cleanly.
  guard.noteEdit();
  let reentrantResult: ReturnType<typeof guard.dispatch> | undefined;
  guard.dispatch(
    { key: "Enter", nativeComposing: false, editable: true, shortcut: "enter" },
    {
      onNewline: () => {},
      onSubmit: () => {
        submits += 1;
        reentrantResult = guard.dispatch(
          { key: "Enter", nativeComposing: false, editable: true, shortcut: "enter" },
          handlers,
        );
      },
    },
  );
  expect(reentrantResult).toEqual({ kind: "ignore", reason: "reentrant" });
  expect(submits).toBe(2);

  // Once the draft revision changes (e.g. cleared + new text typed), a new Enter sends immediately even within RAPID_ENTER_GUARD_MS.
  guard.noteEdit();
  now += 10;
  expect(
    guard.dispatch(
      { key: "Enter", nativeComposing: false, editable: true, shortcut: "enter" },
      handlers,
    ),
  ).toEqual({ kind: "submit", busy: undefined });
  expect(submits).toBe(3);

  // After RAPID_ENTER_GUARD_MS elapses on an unchanged revision (e.g. retry after error), Enter is allowed again.
  now += RAPID_ENTER_GUARD_MS + 1;
  expect(
    guard.dispatch(
      { key: "Enter", nativeComposing: false, editable: true, shortcut: "enter" },
      handlers,
    ),
  ).toEqual({ kind: "submit", busy: undefined });
  expect(submits).toBe(4);
});

test("production commitOptimisticSendTransaction commits draft clear + optimistic bubble + Frame-0 Working atomically with zero empty-input flicker frame", () => {
  const outbox = new ThreadOutbox();
  const draft = signal("Frame zero test");
  const error = signal("stale error");
  const rows = signal(outbox.rows);
  const unsub = outbox.subscribe(() => rows.set([...outbox.rows]));
  const baseSnapshot: ReadingSnapshot = {
    threadId: "t-batch",
    freshness: "fresh",
    generation: 1,
    writable: true,
    pendingUnknownCount: 0,
    canSend: true,
    turns: [],
  };
  const transcript = computed(() => {
    rows();
    return projectOptimisticTranscript(baseSnapshot, outbox.frame(baseSnapshot).optimistic);
  });

  const frames: Array<{
    draft: string;
    hasOptimistic: boolean;
    turnStatus?: string;
    working: boolean;
    error: string;
  }> = [];
  effect(() => {
    const snap = transcript();
    const optimisticTurn = snap.turns.find((turn) => turn.id.startsWith("local-"));
    frames.push({
      draft: draft(),
      hasOptimistic: Boolean(optimisticTurn),
      turnStatus: optimisticTurn?.status,
      working: showsWorking(optimisticTurn?.status),
      error: error(),
    });
  });

  let consumedQuotes = false;
  commitOptimisticSendTransaction({
    outgoing: outbox,
    message: { text: draft(), attachments: [], draftRevision: 1 },
    configRevision: 1,
    steer: false,
    consumeReferences: () => {
      consumedQuotes = true;
    },
    clearDraft: () => draft.set(""),
    clearError: () => error.set(""),
  });

  unsub();

  // Zero intermediate frames where draft is "" without optimistic bubble + Working…!
  const flickerFrames = frames.filter((f) => f.draft === "" && (!f.hasOptimistic || !f.working));
  expect(flickerFrames.length).toBe(0);
  expect(consumedQuotes).toBe(true);
  expect(frames[frames.length - 1]).toEqual({
    draft: "",
    hasOptimistic: true,
    turnStatus: "starting",
    working: true,
    error: "",
  });
});

for (const theme of ["dark", "light"] as const) {
  test(`assistant footer keeps muted metadata visible at rest, reveals actions on hover with zero layout jump, pins on copy/feedback, and preserves failed/interrupted footers (${theme})`, async () => {
    const app = await open("./Item402SlimP1Probe.tsx", {
      platform: "macos",
      colorScheme: theme,
      width: 960,
      height: 820,
      host: { params: { scene: "footer-calm" } },
    });

    const completedRow = "id:chat.turn/turn-completed/a-completed";
    const completedFooter = "id:chat.assistantFooter.chat.turn/turn-completed/a-completed";
    const completedDuration = "id:chat.assistantFooter.duration.chat.turn/turn-completed/a-completed";
    const completedUsage = "id:chat.usage.trigger.turn-completed";
    const completedActions = "id:chat.assistantFooter.actions.chat.turn/turn-completed/a-completed";

    await app.waitFor(completedFooter);
    await app.waitFor(completedActions);

    // 1. Resting state: muted metadata visible (opacity 1), secondary actions calmly hidden (opacity 0) yet mounted & reachable.
    expect(app.viewStyle(completedDuration)?.effectiveOpacity).toBe(1);
    expect(app.viewStyle(completedUsage)?.effectiveOpacity).toBe(1);
    expect(app.viewStyle(completedActions)?.effectiveOpacity).toBe(0);
    expect(app.count("id:copy.chat.turn/turn-completed/a-completed")).toBe(1);
    expect(app.count("id:chat.fork.trigger.turn-completed")).toBe(1);
    expect(app.count("id:chat.trajectory.trigger.turn-completed")).toBe(1);
    expect(app.count("id:chat.feedback.root.a-completed")).toBe(1);

    // Settled failed & interrupted footers keep Copy, Duration, Usage, Trajectory while gating Feedback on completed (#726).
    for (const [turnId, itemId] of [
      ["turn-failed", "a-failed"],
      ["turn-interrupted", "a-interrupted"],
    ] as const) {
      const key = `chat.turn/${turnId}/${itemId}`;
      expect(app.count(`id:chat.assistantFooter.${key}`)).toBe(1);
      expect(app.count(`id:chat.assistantFooter.duration.${key}`)).toBe(1);
      expect(app.count(`id:chat.usage.trigger.${turnId}`)).toBe(1);
      expect(app.count(`id:copy.${key}`)).toBe(1);
      expect(app.count(`id:chat.trajectory.trigger.${turnId}`)).toBe(1);
      expect(app.count(`id:chat.feedback.root.${itemId}`)).toBe(0);
      expect(app.viewStyle(`id:chat.assistantFooter.actions.${key}`)?.effectiveOpacity).toBe(0);
    }

    const footerBefore = app.layout(completedFooter)!;
    const durationBefore = app.layout(completedDuration)!;
    const usageBefore = app.layout(completedUsage)!;

    // 2. Hovering the assistant row reveals secondary actions smoothly with ZERO layout jump!
    await app.hover(completedRow);
    await app.waitUntil(() => app.viewStyle(completedActions)?.effectiveOpacity === 1);
    expect(app.viewStyle(completedActions)?.effectiveOpacity).toBe(1);

    const footerAfter = app.layout(completedFooter)!;
    const durationAfter = app.layout(completedDuration)!;
    const usageAfter = app.layout(completedUsage)!;
    expect(Math.abs(footerAfter.height - footerBefore.height)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(footerAfter.y - footerBefore.y)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(durationAfter.x - durationBefore.x)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(usageAfter.x - usageBefore.x)).toBeLessThanOrEqual(0.5);

    // 3. Moving pointer away restores calm rest state.
    await app.hover("id:probe.away");
    await app.waitUntil(() => app.viewStyle(completedActions)?.effectiveOpacity === 0);

    // 4. Hovering failed turn reveals its actions cleanly too.
    await app.hover("id:chat.turn/turn-failed/a-failed");
    await app.waitUntil(
      () => app.viewStyle("id:chat.assistantFooter.actions.chat.turn/turn-failed/a-failed")?.effectiveOpacity === 1,
    );
    await app.hover("id:probe.away");
    await app.waitUntil(
      () => app.viewStyle("id:chat.assistantFooter.actions.chat.turn/turn-failed/a-failed")?.effectiveOpacity === 0,
    );

    // 5. Opening Usage pins this row's actions visible even after pointer leaves the row, and returns to rest opacity after dismissal.
    await app.press(completedUsage);
    await app.waitFor("id:chat.usage.popover.turn-completed");
    await app.hover("id:probe.away");
    await app.waitUntil(() => app.viewStyle(completedActions)?.effectiveOpacity === 1);
    expect(app.count("id:chat.usage.popover.turn-completed")).toBe(1);
    expect(app.viewStyle(completedActions)?.effectiveOpacity).toBe(1);
    expect(
      app.viewStyle("id:chat.assistantFooter.actions.chat.turn/turn-failed/a-failed")?.effectiveOpacity,
    ).toBe(0);

    await app.press("id:chat.usage.close.turn-completed");
    await app.waitUntil(() => app.count("id:chat.usage.popover.turn-completed") === 0);
    await app.hover("id:probe.away");
    await app.waitUntil(() => app.viewStyle(completedActions)?.effectiveOpacity === 0);
    expect(app.viewStyle(completedActions)?.effectiveOpacity).toBe(0);

    // 6. Direct press on Copy (without hovering first) immediately pins actions visible with copy feedback.
    await app.press("id:copy.chat.turn/turn-completed/a-completed");
    await app.waitUntil(() => app.viewStyle(completedActions)?.effectiveOpacity === 1);
    expect(app.viewStyle(completedActions)?.effectiveOpacity).toBe(1);

    // 7. Selecting thumbs up pins actions visible even when pointer stays away.
    await app.press("id:chat.feedback.up.a-completed");
    await app.waitFor("id:chat.feedback.panel.a-completed");
    await app.hover("id:probe.away");
    expect(app.viewStyle(completedActions)?.effectiveOpacity).toBe(1);
  });
}

test("SendKey headless UI regression: Shift+Enter newline, Enter clears input + inserts Frame-0 optimistic turn + Working atomically, and rapid double-Enter dispatches once", async () => {
  const liveApp = await open("./Item402SlimP1Probe.tsx", {
    platform: "macos",
    width: 1120,
    height: 820,
    host: { params: { scene: "sendkey-live" } },
  });

  await liveApp.waitFor("id:composer.input");
  await liveApp.waitFor("id:composer.modelMenu");

  const readCounts = () =>
    JSON.parse(liveApp.texts("id:probe.counts").join("")) as {
      sends: number;
      frames: Array<{ draft: string; hasOptimistic: boolean; working: boolean }>;
    };

  // Shift+Enter inserts newline without dispatching send.
  await liveApp.type("id:composer.input", "Line one");
  await liveApp.keyboard.press("shift+enter");
  await liveApp.waitUntil(() => liveApp.value("id:composer.input") === "Line one\n");
  expect(readCounts().sends).toBe(0);

  // Clear and type a single message, then press Enter: input clears + optimistic user bubble + Frame-0 Thinking… shimmer appear together before host resolves.
  await liveApp.clear("id:composer.input");
  await liveApp.type("id:composer.input", "Ship Slim P1 atomically");
  await liveApp.keyboard.press("enter");

  await liveApp.waitUntil(() => liveApp.value("id:composer.input") === "");
  expect(liveApp.texts().some((t) => t.includes("Ship Slim P1 atomically"))).toBe(true);
  expect(liveApp.texts().some((t) => t.includes("Thinking…"))).toBe(true);
  expect(liveApp.texts().some((t) => t.includes("Working…"))).toBe(false);
  expect(liveApp.count("role:progressbar")).toBe(0);
  const afterSend = readCounts();
  expect(afterSend.sends).toBe(1);

  // Inspect every reactive signal publication across ChatFeature's live send path:
  // from the moment the message is ready to send, zero intermediate frames may show an empty draft without optimistic bubble + Thinking….
  const sendStartIdx = afterSend.frames.findIndex((f) => f.draft === "Ship Slim P1 atomically");
  expect(sendStartIdx).toBeGreaterThanOrEqual(0);
  const sendTransitionFrames = afterSend.frames.slice(sendStartIdx + 1);
  expect(sendTransitionFrames.length).toBeGreaterThan(0);
  expect(
    sendTransitionFrames.filter((f) => f.draft === "" && (!f.hasOptimistic || !f.working)),
  ).toEqual([]);
  expect(sendTransitionFrames[sendTransitionFrames.length - 1]).toEqual({
    draft: "",
    hasOptimistic: true,
    working: true,
  });

  await liveApp.press("id:probe.releaseSend");

  // Guard-only scene: rapid double-Enter on an unchanged draft revision dispatches exactly once.
  const guardApp = await open("./Item402SlimP1Probe.tsx", {
    platform: "macos",
    width: 720,
    height: 420,
    host: { params: { scene: "sendkey-guard" } },
  });
  await guardApp.waitFor("id:guard.input");
  await guardApp.type("id:guard.input", "Rapid double enter");
  await guardApp.keyboard.press("enter");
  await guardApp.keyboard.press("enter");
  const stats = JSON.parse(guardApp.texts("id:guard.stats").join("")) as {
    submits: string[];
    draft: string;
  };
  expect(stats.submits).toEqual(["Rapid double enter"]);
});
