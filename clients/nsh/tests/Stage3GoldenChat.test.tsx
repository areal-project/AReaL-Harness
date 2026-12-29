import { expect, open, test } from "nsh/test";
import { createMainWindowLifecycle } from "../app-shell/windowLifecycle";
import {
  COMPOSER_CLUSTER_GAPS,
  createActionHysteresis,
} from "../features/chat/composerLook";
import { fetchHostWorkspaceMedia, inferHostMediaOperation } from "../features/chat/hostMedia";
import { shouldFoldRichPaste } from "../features/chat/RichComposer";
import {
  ANCHOR_DRIFT_BUDGET_PX,
  captureReadingAnchor,
  resolveAnchorOffsetPt,
} from "../features/chat/readingAnchor";
import { Rows } from "../features/chat/rows";
import {
  forgetShown,
  resetShownSelectionForTest,
  selectShown,
  shownSelection,
} from "../features/chat/shownSelection";
import { computeProjectLabels } from "../features/sidebar/projectLabels";
import type { ReadingSnapshot } from "../features/chat/types";

test("Stage 3A: RichComposer renders with etaCopyAround cross-NSView Cmd+C guard, deferred Markdown fix & 5-line paste fold", async () => {
  resetShownSelectionForTest();
  try {
    const app = await open("./Stage3GoldenChatProbe.tsx", {
      platform: "linux",
      width: 900,
      height: 640,
    });
    await app.waitFor("id:composer.input");
    await app.waitFor("id:stage3a.timeline");

    // 焦点进入 RichEditor 后按 Ctrl/Cmd+C，由 etaCopyAround 复制上方 Timeline 外部选区。
    await app.type("id:composer.input", "hi");
    await app.keyboard.press("ctrl+c");
    await app.waitUntil(() => app.texts().includes("golden timeline snippet"));

    // 五行粘贴阈值校验。
    const shortText = Array.from({ length: 4 }, (_, i) => `line ${i + 1}`).join("\n");
    const longText = Array.from({ length: 5 }, (_, i) => `line ${i + 1}`).join("\n");
    expect(shouldFoldRichPaste(shortText)).toBe(false);
    expect(shouldFoldRichPaste(longText)).toBe(true);
    expect(shouldFoldRichPaste("x".repeat(200))).toBe(false);
    expect(shouldFoldRichPaste("x".repeat(201))).toBe(true);

    // 验证延期助手消息通过原生 <TextView> 富 Markdown 渲染，绝不以原始 ### / ** 字符串落屏。
    await app.waitFor("id:deferred.load.chat.turn/turn-def/a-def-md");
    await app.press("id:deferred.load.chat.turn/turn-def/a-def-md");
    await app.waitFor("id:deferred.loaded.chat.turn/turn-def/a-def-md");
    await app.waitFor("id:deferred.markdown.chat.turn/turn-def/a-def-md");
    const rawVisible = app.texts().join("\n");
    expect(rawVisible).not.toContain("### Deferred Rich Heading");
    expect(rawVisible).not.toContain("**formatted**");
    await app.waitFor("id:chat.code.copy");
    expect(app.texts()).toContain("ts");
    await app.press("id:chat.code.copy");
    await app.waitUntil(() => app.clipboard() === "const result = 42;");
    await app.waitFor("Copy failed");

    // 外部选区生命周期校验。
    const other = {};
    selectShown(other, "second selection", () => "second selection");
    expect(shownSelection()?.read()).toBe("second selection");
    forgetShown(other);
    expect(shownSelection()).toBeUndefined();
  } finally {
    resetShownSelectionForTest();
  }
});

test("code block shows Copied only for its own confirmed clipboard write", async () => {
  const app = await open("./Stage3GoldenChatProbe.tsx", {
    platform: "macos", width: 900, height: 640, storage: { confirmCopy: "yes" },
  });
  await app.waitFor("id:deferred.load.chat.turn/turn-def/a-def-md");
  await app.press("id:deferred.load.chat.turn/turn-def/a-def-md");
  await app.waitFor("id:chat.code.copy");
  await app.press("id:chat.code.copy");
  await app.waitUntil(() => app.clipboard() === "const result = 42;");
  await app.waitFor("Copied");
  expect(app.count("Copied")).toBe(1);
});

test("Stage 3A: #433 Option 1 gaps and 250ms Send/Stop action hysteresis", async () => {
  expect(COMPOSER_CLUSTER_GAPS.modelEffortGap).toBe(2);
  expect(COMPOSER_CLUSTER_GAPS.pairToRingGap).toBe(8);
  expect(COMPOSER_CLUSTER_GAPS.ringToActionGap).toBe(6);

  const h = createActionHysteresis(false, 40);
  try {
    h.sync(true);
    expect(h.visualRunning()).toBe(false);
    await new Promise((r) => setTimeout(r, 60));
    expect(h.visualRunning()).toBe(true);

    // 短抖动回落取消待定切换。
    h.sync(false);
    h.sync(true);
    await new Promise((r) => setTimeout(r, 60));
    expect(h.visualRunning()).toBe(true);

    // 显式立即提交。
    h.commitImmediate(false);
    expect(h.visualRunning()).toBe(false);
  } finally {
    h.dispose();
  }
});

test("Stage 3A: Hide-on-close + Application.on('reopen') 0ms wake preserves state", () => {
  let reopenListener: (() => void) | undefined;
  let hides = 0;
  let focuses = 0;
  const fakeWindow = {
    hide: () => {
      hides += 1;
    },
    focus: () => {
      focuses += 1;
    },
  };

  const lifecycle = createMainWindowLifecycle({
    isMacOS: true,
    getWindow: () => fakeWindow,
    onReopen: (fn) => {
      reopenListener = fn;
      return () => {
        reopenListener = undefined;
      };
    },
  });

  expect(lifecycle.closeOnPress).toBe(false);
  lifecycle.setWindowRef(fakeWindow);

  // 点击红灯关闭只隐藏不销毁窗口。
  lifecycle.handleClosePress();
  expect(hides).toBe(1);
  expect(lifecycle.open()).toBe(true);
  expect(lifecycle.hidden()).toBe(true);

  // Dock 点击触发 reopen 在 0ms 内同步唤醒已有窗口。
  const t0 = performance.now();
  reopenListener?.();
  const elapsed = performance.now() - t0;
  expect(focuses).toBe(1);
  expect(lifecycle.hidden()).toBe(false);
  expect(lifecycle.open()).toBe(true);
  expect(elapsed).toBeLessThan(15);

  lifecycle.dispose();
});

test("Stage 3A: #420 projectLabels disambiguates UUID temp projects and duplicate leaves", () => {
  const uuid = "123e4567-e89b-12d3-a456-426614174000";
  const map = computeProjectLabels([
    { id: "p-b", root: "/work/alpha/app" },
    { id: "p-a", root: "/work/beta/app" },
    { id: "p-c", root: "/work/beta/app" },
    { id: "p-tmp", root: `/tmp/sandbox/${uuid}` },
  ]);
  expect(map.get("p-b")).toBe("app · alpha");
  expect(map.get("p-a")).toBe("app · beta");
  expect(map.get("p-c")).toBe("app · beta · p-c");
  expect(map.get("p-tmp")).toBe("Temporary project · sandbox");
});

test("Stage 3A: inbound POST /host/media client reads image & PDF with NativeNsh headers", async () => {
  expect(inferHostMediaOperation("assets/diagram.png")).toBe("readImage");
  expect(inferHostMediaOperation("docs/spec.pdf")).toBe("readPdf");
  expect(inferHostMediaOperation("notes.txt", "text/plain")).toBeNull();

  const calls: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
  const sampleBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const preview = await fetchHostWorkspaceMedia(
    { projectId: "proj-1", threadId: "t-1", path: "assets/shot.png", operation: "readImage" },
    {
      issueTicket: async () => ({ origin: "http://127.0.0.1:41234", ticket: "a".repeat(64) }),
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        calls.push({
          url: String(url),
          headers: (init?.headers ?? {}) as Record<string, string>,
          body: JSON.parse(String(init?.body ?? "{}")),
        });
        return new Response(sampleBytes, {
          status: 200,
          headers: { "content-type": "image/png" },
        });
      }) as typeof fetch,
    },
  );
  expect(calls.length).toBe(1);
  expect(calls[0].url).toBe("http://127.0.0.1:41234/host/media");
  expect(calls[0].headers.origin).toBe("areal-nsh://app");
  expect(calls[0].headers.authorization).toBe(`Bearer ${"a".repeat(64)}`);
  expect(calls[0].body).toEqual({
    projectId: "proj-1",
    threadId: "t-1",
    operation: "readImage",
    path: "assets/shot.png",
  });
  expect(preview.mimeType).toBe("image/png");
  expect(preview.totalBytes).toBe(8);
  expect(preview.chunks.length).toBe(1);
});

test("Stage 3A: high-frequency streaming keeps readingAnchor drift <= 4px at @2x DPR", () => {
  const baseBody = Array.from(
    { length: 18 },
    (_, i) => `Paragraph ${i + 1}: steady context line for streaming anchor calibration.`,
  ).join("\n\n");
  const makeSnapshot = (extra: string): ReadingSnapshot => ({
    threadId: "t1",
    generation: 1,
    freshness: "fresh",
    canSend: true,
    pendingUnknownCount: 0,
    turns: [
      {
        id: "turn-1",
        status: "inProgress",
        items: [{ id: "m1", type: "agentMessage", text: baseBody + extra }],
      },
    ],
  });

  let rows = new Rows(makeSnapshot(""));
  const anchor = captureReadingAnchor({
    firstVisibleKey: rows.rows[0].key,
    offsetPt: 180,
    atEnd: false,
    doc: rows.rows[0].document(),
    plainText: rows.rows[0].searchableText(),
    rowWidthPt: 720,
    rowHeightPt: 640,
    dpr: 2,
  });

  let maxDriftPx = 0;
  let appended = "";
  for (let tick = 1; tick <= 60; tick++) {
    appended += `\n\nStream chunk #${tick}: token update appended at tail without shifting read prefix.`;
    rows = new Rows(makeSnapshot(appended), rows);
    const restoredOffsetPt = resolveAnchorOffsetPt(
      anchor,
      rows.rows[0].document(),
      rows.rows[0].searchableText(),
      640 + tick * 28,
      720,
    );
    const driftPx = Math.abs(restoredOffsetPt - anchor.offsetPt) * 2;
    if (driftPx > maxDriftPx) maxDriftPx = driftPx;
  }

  expect(maxDriftPx).toBeLessThanOrEqual(ANCHOR_DRIFT_BUDGET_PX);
});
