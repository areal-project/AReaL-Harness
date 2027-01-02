import { expect, open, test } from "nsh/test";
import { createStreamSmoother, streamVelocityCharsPerSec } from "../features/chat/streamSmoother";
import { extractFailedHttpStatusCode, failedToolBadgeLabel } from "../features/chat/ToolEventCard";
import { toolEvent } from "../features/chat/projection";
import { Rows } from "../features/chat/rows";
import type { ReadingSnapshot } from "../features/chat/types";
import { skeletonMotionMode } from "../ui-kit/Skeleton";
import { focusIfWindowActive, stepPopoverOption } from "../ui-kit/popoverOptionList";

test("dtMs-calibrated streamSmoother glides with fractional carry, scales velocity, preserves surrogate pairs, and flushes on reduceMotion", () => {
  expect(streamVelocityCharsPerSec(1)).toBe(26);
  expect(streamVelocityCharsPerSec(20)).toBe(118);
  expect(streamVelocityCharsPerSec(1000)).toBe(2400);

  let now = 1000;
  let reduced = false;
  const frames: Array<() => void> = [];
  const emitted: string[] = [];
  const stream = createStreamSmoother(
    (part) => emitted.push(part),
    (fn) => {
      frames.push(fn);
      return () => {
        const idx = frames.indexOf(fn);
        if (idx >= 0) frames.splice(idx, 1);
      };
    },
    undefined,
    { now: () => now, reduceMotion: () => reduced },
  );

  // Slow small backlog accumulates fractional carry across 16ms frames.
  stream.push("Hi");
  expect(frames.length).toBe(1);
  now += 16; // backlog=2 -> 28 chars/s -> 0.448 chars (carry only, no emit yet)
  frames.shift()!();
  expect(emitted).toEqual([]);
  expect(frames.length).toBe(1);
  now += 16; // +0.448 -> 0.896 (still < 1)
  frames.shift()!();
  expect(emitted).toEqual([]);
  now += 16; // +0.448 -> 1.344 -> emits "H", carry=0.344
  frames.shift()!();
  expect(emitted).toEqual(["H"]);

  // Surrogate pair directly at the cut boundary is emitted intact.
  stream.flush();
  emitted.length = 0;
  stream.push("a🙂more"); // len 7 -> 53 chars/s; at 40ms -> 2.12 chars -> n=2 hits low surrogate -> bumped to 3 ("a🙂")
  now += 40;
  frames.shift()!();
  expect(emitted).toEqual(["a🙂"]);

  // Large backlog ramps up toward 2400 chars/s.
  stream.flush();
  emitted.length = 0;
  stream.push("x".repeat(600));
  now += 16; // 2400 * 0.016 = 38.4 chars
  frames.shift()!();
  expect(emitted[0].length).toBe(38);

  // Enabling reduceMotion flushes immediately without waiting for frames.
  reduced = true;
  stream.push("!");
  expect(frames.length).toBe(0);
  expect(stream.pending()).toBe(false);
  expect(emitted.join("")).toBe("x".repeat(600) + "!");
});

test("cold-thread chat-shaped Skeleton renders 2 turns, respects reduceMotion, and disappears once history loads", async () => {
  expect(skeletonMotionMode(false)).toBe("pulse");
  expect(skeletonMotionMode(true)).toBe("static");

  for (const reducedMotion of [false, true]) {
    const app = await open("./MicroPacingAndPopoverPolishProbe.tsx", {
      platform: "macos",
      width: 920,
      height: 640,
      reducedMotion,
      host: { params: { scene: "skeleton" } },
    });
    await app.waitFor("id:chat.skeleton");
    expect(app.count("id:chat.skeleton.turn.0")).toBe(1);
    expect(app.count("id:chat.skeleton.turn.1")).toBe(1);
    expect(app.accessibility("id:chat.skeleton")?.busy).toBe(true);
    expect(app.accessibility("id:chat.skeleton")?.value).toBe(reducedMotion ? "static" : "pulse");

    await app.press("id:probe.loadHistory");
    await app.waitUntil(() => app.count("id:chat.skeleton") === 0);
    expect(app.texts()).toContain("Loaded reply");
  }
});

test("DecisionCards folds into a compact single-row chip and auto-expands when a new pending decision arrives", async () => {
  const app = await open("./MicroPacingAndPopoverPolishProbe.tsx", {
    platform: "macos",
    width: 920,
    height: 640,
    host: { params: { scene: "decision" } },
  });
  await app.waitFor("id:decision.approval.allowOnce");
  await app.waitFor("id:decision.dock.collapse");

  // Fold tall approval card into a compact single-row chip.
  await app.press("id:decision.dock.collapse");
  await app.waitFor("id:decision.dock.chip");
  expect(app.texts("id:decision.dock.count")).toEqual(["1 / 1"]);
  expect(app.texts("id:decision.dock.label").join("")).toContain("Terminal approval");
  expect(app.count("id:decision.dock.expand")).toBe(1);
  expect(app.count("id:decision.approval.allowOnce")).toBe(0);

  // Manual expand restores the full approval card.
  await app.press("id:decision.dock.expand");
  await app.waitFor("id:decision.approval.allowOnce");
  expect(app.count("id:decision.dock.chip")).toBe(0);

  // Collapse again, then deliver a second pending decision -> auto-expands automatically!
  await app.press("id:decision.dock.collapse");
  await app.waitFor("id:decision.dock.chip");
  await app.press("id:probe.addDecision");
  await app.waitUntil(() => app.count("id:decision.dock.chip") === 0);
  await app.waitFor("id:decision.queue");
  expect(app.texts("id:decision.queue.indicator")).toEqual(["1 / 2"]);
});

test("stepPopoverOption and focusIfWindowActive handle circular traversal, disabled skip, and window focus guard", () => {
  const items = [
    { id: "a", onSelect: () => {} },
    { id: "b", disabled: true, onSelect: () => {} },
    { id: "c", onSelect: () => {} },
    { id: "d", onSelect: () => {} },
  ];
  expect(stepPopoverOption(items, "a", "next")).toBe("c");
  expect(stepPopoverOption(items, "d", "next")).toBe("a");
  expect(stepPopoverOption(items, "a", "prev")).toBe("d");
  expect(stepPopoverOption(items, "c", "first")).toBe("a");
  expect(stepPopoverOption(items, "a", "last")).toBe("d");

  let focused = 0;
  const node = { focus: () => { focused++; } };
  expect(focusIfWindowActive(node, { isAppActive: () => false, keyWindowId: () => "main" })).toBe(false);
  expect(focusIfWindowActive(node, { isAppActive: () => true, keyWindowId: () => null })).toBe(false);
  expect(focusIfWindowActive(node, { isAppActive: () => true, keyWindowId: () => "main" })).toBe(true);
  expect(focused).toBe(1);
});

test("Composer popovers support single-highlight hover, Arrow/Home/End/Enter navigation, search auto-focus and selected reveal", async () => {
  const app = await open("./MicroPacingAndPopoverPolishProbe.tsx", {
    platform: "macos",
    width: 920,
    height: 640,
    host: { params: { scene: "popovers" } },
  });

  // 1. Model popover: auto-focuses search (typing immediately filters without clicking), reveals active bottom model, navigates with Home/ArrowDown/Enter.
  await app.press("id:open.model");
  await app.waitFor("id:composer.modelPopover");
  await app.waitFor("id:composer.modelSearch");

  // Selected model at bottom of scrollable list is revealed into viewport bounds.
  const selectedBox = app.layout("id:composer.modelOption.anthropic.claude-opus-4-6");
  const popoverBox = app.layout("id:composer.modelPopover");
  expect(selectedBox && popoverBox && selectedBox.y + selectedBox.height <= popoverBox.y + popoverBox.height + 2).toBe(true);

  // Typing immediately goes into auto-focused composer.modelSearch without clicking it first.
  await app.keyboard.press("g");
  await app.waitUntil(() => app.value("id:composer.modelSearch") === "g");
  await app.keyboard.press("backspace");
  await app.waitUntil(() => app.value("id:composer.modelSearch") === "");

  // Hover transfers highlight cleanly, Home jumps to first enabled option (GPT-5.4), ArrowDown moves to GPT-5.4 Mini, Enter selects.
  await app.hover("id:composer.modelOption.openai.gpt-5.4");
  await app.keyboard.press("home");
  await app.keyboard.press("down");
  await app.keyboard.press("enter");
  await app.waitUntil(() => app.texts("id:popover.log").join("").includes("model:openai.gpt-5.4-mini"));

  // 2. Effort popover: single-highlight unity on hover (transfers highlight off selected row) + End/Enter selects.
  await app.press("id:open.effort");
  await app.waitFor("id:composer.effortPopover");
  expect(Boolean(app.viewStyle("id:composer.effortOption.medium")?.backgroundColor)).toBe(true);
  expect(Boolean(app.viewStyle("id:composer.effortOption.high")?.backgroundColor)).toBe(false);
  await app.hover("id:composer.effortOption.high");
  expect(Boolean(app.viewStyle("id:composer.effortOption.high")?.backgroundColor)).toBe(true);
  expect(Boolean(app.viewStyle("id:composer.effortOption.medium")?.backgroundColor)).toBe(false);
  await app.keyboard.press("end");
  await app.keyboard.press("enter");
  await app.waitUntil(() => app.texts("id:popover.log").join("").includes("effort:default"));

  // 3. Permission popover: ArrowDown from ask -> autoReview, Enter selects.
  await app.press("id:open.permission");
  await app.waitFor("id:composer.permissionPopover");
  await app.keyboard.press("down");
  await app.keyboard.press("enter");
  await app.waitUntil(() => app.texts("id:popover.log").join("").includes("perm:autoReview"));

  // 4. Mode menu popover: Home -> first command (/side) or ArrowDown + Enter selects without conflicting with Escape.
  await app.press("id:open.mode");
  await app.waitFor("id:composer.modePopover");
  await app.keyboard.press("home");
  await app.keyboard.press("enter");
  await app.waitUntil(() => app.texts("id:popover.log").join("").includes("mode:command:side"));
});

test("extractFailedHttpStatusCode and failedToolBadgeLabel surface HTTP 404/429/502 without false positives", () => {
  const fetch404 = toolEvent({
    id: "1",
    type: "dynamicToolCall",
    tool: "web_fetch",
    status: "completed",
    success: false,
    text: "",
    contentItems: [{ type: "text", text: JSON.stringify({ status: 404 }) }],
  });
  expect(extractFailedHttpStatusCode(fetch404)).toBe(404);
  expect(failedToolBadgeLabel(fetch404, "Failed", true)).toBe("HTTP 404");
  expect(failedToolBadgeLabel(fetch404, "Denied", false)).toBe("Denied");

  const http429 = toolEvent({
    id: "2",
    type: "dynamicToolCall",
    tool: "http_request",
    status: "failed",
    success: false,
    text: "",
    execution: { outcome: "failed", error: { statusCode: 429 } },
  });
  expect(failedToolBadgeLabel(http429, "Failed", true)).toBe("HTTP 429");

  const http502 = toolEvent({
    id: "3",
    type: "dynamicToolCall",
    tool: "fetch_url",
    status: "failed",
    success: false,
    text: "",
    execution: { outcome: "failed", error: "Upstream returned HTTP 502 Bad Gateway" },
  });
  expect(failedToolBadgeLabel(http502, "Failed", true)).toBe("HTTP 502");

  const ok200 = toolEvent({
    id: "4",
    type: "dynamicToolCall",
    tool: "web_fetch",
    status: "completed",
    success: false,
    text: "",
    contentItems: [{ type: "text", text: JSON.stringify({ status: 200 }) }],
  });
  expect(extractFailedHttpStatusCode(ok200)).toBeUndefined();
  expect(failedToolBadgeLabel(ok200, "Failed", true)).toBe("Failed");

  const fsRead404 = toolEvent({
    id: "5",
    type: "dynamicToolCall",
    tool: "fs_read",
    status: "failed",
    success: false,
    text: "",
    contentItems: [{ type: "text", text: "File error at line 404" }],
  });
  expect(extractFailedHttpStatusCode(fsRead404)).toBeUndefined();
  expect(failedToolBadgeLabel(fsRead404, "Failed", true)).toBe("Failed");
});

test("UserPromptEditPanel unlocks Save for attachment-only edits and collapsed ToolEventCard displays HTTP 404/429 badges", async () => {
  const app = await open("./MicroPacingAndPopoverPolishProbe.tsx", {
    platform: "macos",
    width: 920,
    height: 640,
    host: { params: { scene: "edit-and-tool" } },
  });
  await app.waitFor("id:chat.edit.panel");

  // Attachment-only empty text unlocks Save!
  expect(app.accessibility("id:chat.edit.submit")?.disabled).toBe(false);
  await app.press("id:chat.edit.submit");
  await app.waitUntil(() => app.texts("id:probe.editSubmitted").join("") === "submitted=1");

  // Without retained attachments, empty text disables Save.
  await app.press("id:probe.toggleAttachment");
  await app.waitUntil(() => app.accessibility("id:chat.edit.submit")?.disabled === true);

  // Collapsed web/HTTP tool rows display HTTP 404 & HTTP 429 badges directly.
  const allTexts = app.texts();
  expect(allTexts).toContain("HTTP 404");
  expect(allTexts).toContain("HTTP 429");
});

test("Promoted assistant reply counts as 1 unread (stable renderKey) and exiting jump pill ignores clicks during 120ms exit", async () => {
  // Unit check on Rows.newReplyKeys stability across promotion.
  const snapA: ReadingSnapshot = {
    threadId: "t",
    freshness: "fresh",
    canSend: true,
    pendingUnknownCount: 0,
    turns: [{ id: "turn-1", status: "inProgress", items: [{ id: "local", type: "agentMessage", text: "Hi" }] }],
  };
  const base = new Rows({ ...snapA, turns: [{ id: "turn-0", status: "completed", items: [{ id: "m0", type: "agentMessage", text: "Prev" }] }] });
  const r1 = new Rows(snapA, base);
  const r2 = new Rows(
    { ...snapA, turns: [{ id: "turn-1", status: "completed", items: [{ id: "server", type: "agentMessage", text: "Hi there" }] }] },
    r1,
  );
  expect(r1.newReplyKeys).toEqual(r2.newReplyKeys);

  // Headless UI check on Transcript: local -> promote = 1, distinct second reply = 2, and exiting pill ignores presses.
  const app = await open("./MicroPacingAndPopoverPolishProbe.tsx", {
    platform: "macos",
    width: 840,
    height: 500,
    reducedMotion: false,
    host: { params: { scene: "transcript-guards" } },
  });
  await app.waitFor("id:chat.turn/17/m-17");
  await app.scroll("id:chat.list", -800);
  await app.waitFor("id:chat.jumpToBottom");

  await app.press("id:probe.local");
  await app.waitFor("id:chat.newMessages");
  expect(app.texts("id:chat.newMessages.count")).toEqual(["1"]);

  await app.press("id:probe.promote");
  // Still 1 unread after server promotion!
  expect(app.texts("id:chat.newMessages.count")).toEqual(["1"]);

  await app.press("id:probe.second");
  await app.waitUntil(() => app.texts("id:chat.newMessages.count").join("") === "2");

  // Trigger composerPopup to start 120ms exit animation -> pill pointerEvents="none" & onPress guard prevent clearing unread.
  await app.press("id:probe.togglePopup");
  if (app.count("id:chat.newMessages") > 0) {
    try {
      await app.press("id:chat.newMessages");
    } catch {
      // Blocked by pointerEvents="none" during exit animation, which is expected!
    }
  }
  await app.waitUntil(() => app.count("id:chat.newMessages") === 0);

  // Close popup -> pill reappears STILL showing unread count "2" (proving exit click did NOT clear unread or jump).
  await app.press("id:probe.togglePopup");
  await app.waitFor("id:chat.newMessages");
  expect(app.texts("id:chat.newMessages.count")).toEqual(["2"]);
});

test("Stale native Rename callback revalidates live row title before prefilling inline editor", async () => {
  const app = await open("./MicroPacingAndPopoverPolishProbe.tsx", {
    platform: "macos",
    width: 480,
    height: 520,
    host: { params: { scene: "rename" } },
  });
  await app.waitFor("id:sidebar.thread/p/t");

  // Open native Menu.popup while title is "Before", refresh title to "Updated" via shortcut while popup is open, then choose Rename.
  await app.rightClick("id:sidebar.thread/p/t");
  expect(app.menu()).not.toBeNull();
  await app.keyboard.press("mod+u");
  await app.waitUntil(() => app.texts().includes("Updated"));
  await app.chooseMenuItem("Rename");
  await app.waitFor("id:sidebar.rename.input");
  expect(app.value("id:sidebar.rename.input")).toBe("Updated");
});
