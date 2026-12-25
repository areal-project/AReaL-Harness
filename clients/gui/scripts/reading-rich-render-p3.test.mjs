import { evaluateFrames } from "./support/frame-wait.mjs";
import { launchTestChromium } from "./support/test-browser-launch.mjs";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createRendererSmokeServer } from "./support/vite-smoke-server.mjs";

async function createP3Server() {
  const vite = await createRendererSmokeServer({
    entry: "test-fixtures/rich-render-p3.tsx",
    include: ["@areal/workbench/history-projection"],
    plugins: [
      {
        name: "rich-render-p3-fixture",
        configureServer(server) {
          server.middlewares.use(async (request, response, next) => {
            const url = new URL(request.url, "http://fixture");
            if (url.pathname !== "/__p3.html") return next();
            response.setHeader("Content-Type", "text/html");
            response.end(
              await server.transformIndexHtml(
                url.pathname,
                '<!doctype html><html><body style="margin:0"><div id="root"></div><script type="module" src="/test-fixtures/rich-render-p3.tsx"></script></body></html>',
              ),
            );
          });
        },
      },
    ],
  });
  await vite.listen();
  const baseUrl = vite.resolvedUrls.local[0];
  return {
    url: (caseName, extra = "") => `${baseUrl}__p3.html?case=${caseName}${extra}`,
    close: () => vite.close(),
  };
}

let server;
let browser;

before(async () => {
  server = await createP3Server();
  browser = await launchTestChromium();
});

after(async () => {
  await browser?.close();
  await server?.close();
});

async function openIsolatedPage(t, viewport) {
  const context = await browser.newContext({ viewport });
  t.after(() => context.close());
  return context.newPage();
}

test("Markdown links wrap in narrow prose and inherit paragraph and heading fonts", async (t) => {
  const page = await openIsolatedPage(t, { width: 320, height: 640 });
  await page.goto(server.url("prose-links"));
  const file = page.locator(".markdown-file-reference");
  await file.waitFor();
  for (const selector of ["p button", "h2 button"]) {
    const metrics = await page.locator(selector).evaluate((button) => {
      const container = button.parentElement;
      const prose = getComputedStyle(container);
      const style = getComputedStyle(button);
      const range = document.createRange();
      range.selectNodeContents(button.querySelector(":scope > span > span:last-child"));
      return {
        fontSize: style.fontSize,
        expectedSize: prose.fontSize,
        fontWeight: style.fontWeight,
        expectedWeight: prose.fontWeight,
        lineHeight: style.lineHeight,
        expectedLineHeight: prose.lineHeight,
        lines: range.getClientRects().length,
        overflow: container.scrollWidth - container.clientWidth,
      };
    });
    assert.equal(metrics.fontSize, metrics.expectedSize, selector);
    assert.equal(metrics.lineHeight, metrics.expectedLineHeight, selector);
    assert.equal(metrics.fontWeight, metrics.expectedWeight, selector);
    assert.ok(metrics.lines > 1, selector);
    assert.ok(metrics.overflow <= 1, selector);
  }
  await file.hover();
  assert.equal(
    await file.evaluate((el) => getComputedStyle(el.closest("button")).textDecorationLine),
    "none",
  );
  assert.equal(
    await file
      .locator(":scope > span:last-child")
      .evaluate((el) => getComputedStyle(el).textDecorationLine),
    "underline",
  );
  const preview = page.locator(".conversation-web-preview > button");
  await preview.hover();
  assert.equal(await preview.evaluate((el) => getComputedStyle(el).textDecorationLine), "none");
});

// =============================================================================
// 1. Markdown recovery DOM test (same-length valid text + bounded identical retry)
// =============================================================================
test("PR3-1: MarkdownBoundary recovers on same-length valid text and bounds identical failing retries", async (t) => {
  const page = await openIsolatedPage(t, { width: 1100, height: 800 });
  await page.goto(server.url("markdown-recovery"));
  await page.waitForFunction(() => Boolean(window.__p3));

  // Initial failing input "fail-1234" renders fallback plain text, bounded to 1 attempt.
  const initialText = await page.locator('main[data-case="markdown-recovery"]').textContent();
  assert.equal(initialText?.trim(), "fail-1234");
  const initialCounts = await page.evaluate(() => window.__p3.getThrowCounts());
  assert.ok(initialCounts["fail-1234"] >= 1 && initialCounts["fail-1234"] <= 2);

  // Re-render identical failing input 5 times -> ZERO additional retry attempts.
  const beforeIdentical = await page.evaluate(() => {
    const before = window.__p3.getThrowCounts()["fail-1234"];
    for (let i = 0; i < 5; i++) window.__p3.rerenderSame();
    return { before, after: window.__p3.getThrowCounts()["fail-1234"] };
  });
  assert.equal(
    beforeIdentical.after,
    beforeIdentical.before,
    "identical failing input must not retry on subsequent re-renders",
  );

  // Correct to SAME-LENGTH valid static text ("pass-5678", length 9) -> recovers!
  assert.equal("fail-1234".length, "pass-5678".length);
  await page.evaluate(() => window.__p3.setState({ text: "pass-5678", streaming: false }));
  await page.locator("[data-recovered-p]").waitFor({ state: "visible" });
  assert.equal((await page.locator("[data-recovered-p]").textContent())?.trim(), "pass-5678");

  // Streaming failure -> finalize to static on cleared throwSet recovers cleanly.
  await page.evaluate(() =>
    window.__p3.setState({ text: "loop-1234", streaming: true, throwSet: ["loop-1234"] }),
  );
  const loopFallback = await page.locator('main[data-case="markdown-recovery"]').textContent();
  assert.equal(loopFallback?.trim(), "loop-1234");
  await page.evaluate(() => window.__p3.setState({ streaming: false, throwSet: [] }));
  await page.locator("[data-recovered-p]").waitFor({ state: "visible" });
  assert.equal((await page.locator("[data-recovered-p]").textContent())?.trim(), "loop-1234");
});

// =============================================================================
// 2. 8→9 entry progress group chunk stability (zero remount, expanded & focus survive)
// =============================================================================
test("PR3-2: 8→9 entry growth preserves DOM identity, expanded tool details, and keyboard focus", async (t) => {
  const page = await openIsolatedPage(t, { width: 1100, height: 800 });
  await page.goto(server.url("chunk-8-to-9"));
  await page.getByText("Commentary step 4.").waitFor();

  // Expand tool detail inside entry t-1 and focus a button inside entries 1-8.
  const firstTool = page.locator('[data-side-item-id="t-1"]');
  const toggleBtn = firstTool.locator("button[aria-expanded]").first();
  await toggleBtn.click();
  await page.waitForFunction(() => {
    const btn = document.querySelector('[data-side-item-id="t-1"] button[aria-expanded]');
    return btn?.getAttribute("aria-expanded") === "true";
  });

  // Record exact DOM references for entries 1-8 and focus toggleBtn.
  const before = await page.evaluate(() => {
    const ids = ["c-1", "t-1", "c-2", "t-2", "c-3", "t-3", "c-4", "t-4"];
    const nodes = ids.map((id) => document.querySelector(`[data-side-item-id="${id}"]`));
    const btn = document.querySelector('[data-side-item-id="t-1"] button[aria-expanded]');
    btn.focus();
    window.__beforeNodes = nodes;
    window.__beforeFocused = btn;
    return {
      foundAll: nodes.every(Boolean),
      focusedIsBtn: document.activeElement === btn,
      expandedBefore: btn.getAttribute("aria-expanded"),
    };
  });
  assert.equal(before.foundAll, true);
  assert.equal(before.focusedIsBtn, true);
  assert.equal(before.expandedBefore, "true");

  // Append 9th entry crossing the 8→9 chunk boundary.
  await page.evaluate(() => window.__p3.appendNinthEntry());
  await page.getByText("Ninth entry crossing chunk boundary.").waitFor();

  const after = await page.evaluate(() => {
    const ids = ["c-1", "t-1", "c-2", "t-2", "c-3", "t-3", "c-4", "t-4"];
    const currentNodes = ids.map((id) => document.querySelector(`[data-side-item-id="${id}"]`));
    const sameIdentity = currentNodes.every((node, i) => node === window.__beforeNodes[i]);
    const btn = document.querySelector('[data-side-item-id="t-1"] button[aria-expanded]');
    return {
      sameIdentity,
      sameButtonRef: btn === window.__beforeFocused,
      focusPreserved: document.activeElement === window.__beforeFocused,
      expandedAfter: btn?.getAttribute("aria-expanded"),
      detailStillVisible: Boolean(
        document
          .querySelector('[data-side-item-id="t-1"]')
          ?.textContent?.includes("Output payload for step 1"),
      ),
    };
  });
  assert.equal(after.sameIdentity, true, "entries 1-8 must not unmount/remount on 9th entry");
  assert.equal(after.sameButtonRef, true, "focused control DOM node must stay identical");
  assert.equal(after.focusPreserved, true, "keyboard focus must survive 8→9 chunk boundary");
  assert.equal(after.expandedAfter, "true", "expanded tool detail must stay expanded");
  assert.equal(after.detailStillVisible, true, "expanded tool detail content must stay rendered");
});

// =============================================================================
// 3. Rich-turn streaming→static + >8-line commentary + TurnProgress auto-collapse (4 reader modes)
// =============================================================================
test("PR3-3: Rich-turn streaming→static continuity (code, Mermaid, WorkspaceImage, wide table, commentary, TurnProgress)", async (t) => {
  async function setupRichTurnPage() {
    const page = await openIsolatedPage(t, { width: 1100, height: 800 });
    await page.goto(server.url("rich-turn"));
    await page.getByText("Long commentary analysis line 12:", { exact: false }).waitFor();
    await page.waitForFunction(
      () => document.querySelectorAll("[data-reading-pending]").length === 0,
    );
    return page;
  }

  // Sub-test 3A: Reader holding inside >8-line commentary when tool arrives -> no remount, no abrupt clamp!
  // Then complete turn with reader BELOW group, verifying image/Mermaid/table scrollLeft/focus + <=2px error!
  {
    const page = await setupRichTurnPage();
    t.after(() => page.close());

    // Scroll so reader is holding inside the long commentary (not at bottom).
    await page.evaluate(() => {
      const scroller = document.querySelector(".messages");
      const commentary = document.querySelector('[data-side-item-id="r-c1"]');
      const delta =
        commentary.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 40;
      scroller.scrollTop = Math.max(0, scroller.scrollTop + delta);
      window.__commentaryContentNode = commentary.querySelector(".conversation-markdown");
    });
    await page.waitForTimeout(80);
    const heightBeforeTool = await page.evaluate(() => {
      const commentary = document.querySelector('[data-side-item-id="r-c1"]');
      return commentary.getBoundingClientRect().height;
    });

    // Append tool + rich final draft (flips r-c1 from streaming -> settled commentary).
    await page.evaluate(() => window.__p3.appendToolAndRichDraft());
    // Wait for WorkspaceImage, Mermaid SVG, and wide table to finish rendering in streaming mode.
    await page.waitForFunction(() => {
      const img = document.querySelector('[data-side-item-id="r-final"] img');
      const svg = document.querySelector(
        '[data-side-item-id="r-final"] [data-streamdown="mermaid"] svg',
      );
      const table = document.querySelector(
        '[data-side-item-id="r-final"] table[data-streamdown="table"]',
      );
      return Boolean(img && img.complete && img.naturalWidth === 240 && svg && table);
    });

    const commentaryAfterTool = await page.evaluate(() => {
      const commentary = document.querySelector('[data-side-item-id="r-c1"]');
      const collapsible = commentary.querySelector(".collapsible-text");
      return {
        sameMarkdownNode:
          commentary.querySelector(".conversation-markdown") === window.__commentaryContentNode,
        heightAfterTool: commentary.getBoundingClientRect().height,
        expandedAttr: collapsible?.getAttribute("data-expanded"),
      };
    });
    assert.equal(
      commentaryAfterTool.sameMarkdownNode,
      true,
      "commentary subtree must NOT unmount/remount when tool arrives",
    );
    assert.equal(
      commentaryAfterTool.expandedAttr,
      "true",
      "long commentary must defer clamping while reader holds inside it",
    );
    assert.ok(
      Math.abs(commentaryAfterTool.heightAfterTool - heightBeforeTool) <= 60,
      `commentary should remain unclamped (before=${heightBeforeTool}, after=${commentaryAfterTool.heightAfterTool})`,
    );

    // Now move reader BELOW the progress group (holding on tail paragraph inside r-final),
    // scroll the wide table horizontally to 180px and focus its scroll region!
    await page.evaluate(() => {
      const scroller = document.querySelector(".messages");
      const finalItem = document.querySelector('[data-side-item-id="r-final"]');
      const region = finalItem.querySelector('[role="region"]');
      const targetPara = [...finalItem.querySelectorAll("p")].find((p) =>
        p.textContent.includes("Tail anchor paragraph one"),
      );
      scroller.scrollTop = Math.max(
        0,
        targetPara.getBoundingClientRect().top -
          scroller.getBoundingClientRect().top +
          scroller.scrollTop -
          160,
      );
      region.scrollLeft = 180;
      region.dispatchEvent(new Event("scroll"));
      region.focus({ preventScroll: true });
    });
    await page.waitForTimeout(120);

    // Start continuous per-frame sampling across streaming -> static + TurnProgress auto-collapse!
    await page.evaluate(() => {
      const scroller = document.querySelector(".messages");
      const findAnchor = () =>
        [...document.querySelectorAll('[data-side-item-id="r-final"] p')].find((p) =>
          p.textContent.includes("Tail anchor paragraph one"),
        );
      const baselineTop =
        findAnchor().getBoundingClientRect().top - scroller.getBoundingClientRect().top;
      window.__belowProbe = {
        baselineTop,
        samples: [],
        imageLoadingFlash: false,
        imageZeroHeightFlash: false,
        mermaidMissingFlash: false,
        active: true,
      };
      const tick = () => {
        if (!window.__belowProbe.active) return;
        const anchor = findAnchor();
        const finalEl = document.querySelector('[data-side-item-id="r-final"]');
        const img = finalEl?.querySelector("img");
        const svg = finalEl?.querySelector('[data-streamdown="mermaid"] svg');
        if (finalEl?.textContent?.includes("Loading image") || !img) {
          window.__belowProbe.imageLoadingFlash = true;
        }
        if (img && img.getBoundingClientRect().height < 50) {
          window.__belowProbe.imageZeroHeightFlash = true;
        }
        if (!svg) {
          window.__belowProbe.mermaidMissingFlash = true;
        }
        const top = anchor
          ? anchor.getBoundingClientRect().top - scroller.getBoundingClientRect().top
          : null;
        window.__belowProbe.samples.push({
          top,
          error: top === null ? 9999 : top - baselineTop,
          absError: top === null ? 9999 : Math.abs(top - baselineTop),
        });
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });

    const readsBeforeComplete = await page.evaluate(() => window.__p3.getImageReadCount());
    await page.evaluate(() => window.__p3.completeRichTurn());
    await page.waitForTimeout(350);

    const belowResult = await page.evaluate(() => {
      window.__belowProbe.active = false;
      const finalEl = document.querySelector('[data-side-item-id="r-final"]');
      const region = finalEl?.querySelector('[role="region"]');
      const progressPanel = document.querySelector(
        '[data-turn-id="turn-rich"] .turn-progress-body',
      );
      const refLink = [...(finalEl?.querySelectorAll("button, a") ?? [])].find((el) =>
        el.textContent?.includes("Design Spec"),
      );
      const hasFootnote = finalEl?.textContent?.includes(
        "Footnote resolved in final static parse.",
      );
      const maxAbsError = Math.max(...window.__belowProbe.samples.map((s) => s.absError));
      return {
        sampleCount: window.__belowProbe.samples.length,
        maxAbsError,
        imageLoadingFlash: window.__belowProbe.imageLoadingFlash,
        imageZeroHeightFlash: window.__belowProbe.imageZeroHeightFlash,
        mermaidMissingFlash: window.__belowProbe.mermaidMissingFlash,
        readsAfterComplete: window.__p3.getImageReadCount(),
        tableScrollLeft: region?.scrollLeft ?? -1,
        tableFocusPreserved: document.activeElement === region,
        autoCollapsedAttr: progressPanel?.getAttribute("data-auto-collapse"),
        hasRefLink: Boolean(refLink),
        hasFootnote: Boolean(hasFootnote),
      };
    });

    assert.equal(
      belowResult.imageLoadingFlash,
      false,
      "WorkspaceImage must never flash loading on finalization",
    );
    assert.equal(
      belowResult.imageZeroHeightFlash,
      false,
      "WorkspaceImage must never collapse to 0px",
    );
    assert.equal(
      belowResult.mermaidMissingFlash,
      false,
      "Mermaid SVG must stay painted synchronously on finalization",
    );
    assert.equal(
      belowResult.readsAfterComplete,
      readsBeforeComplete,
      "cached WorkspaceImage must not re-fetch on streaming→static remount",
    );
    assert.ok(
      Math.abs(belowResult.tableScrollLeft - 180) <= 2,
      `wide table horizontal scrollLeft must be preserved (got ${belowResult.tableScrollLeft})`,
    );
    assert.equal(
      belowResult.tableFocusPreserved,
      true,
      "wide table keyboard focus must survive streaming→static transition",
    );
    assert.equal(
      belowResult.hasRefLink,
      true,
      "cross-block reference link must resolve in static mode",
    );
    assert.equal(belowResult.hasFootnote, true, "footnote must resolve in static mode");
    assert.equal(
      belowResult.autoCollapsedAttr,
      "true",
      "TurnProgress auto-collapse must be instant",
    );
    assert.ok(
      belowResult.maxAbsError <= 2,
      `below-group reader peak unintended error must be <=2px (got ${belowResult.maxAbsError}px)`,
    );
  }

  // Sub-test 3B: Reader INSIDE the collapsing progress group -> declared header placement, 0 multi-frame drift!
  {
    const page = await setupRichTurnPage();
    t.after(() => page.close());
    await page.evaluate(() => window.__p3.appendToolAndRichDraft());
    await page.waitForFunction(() => {
      const c2 = document.querySelector('[data-side-item-id="r-c2"]');
      const img = document.querySelector('[data-side-item-id="r-final"] img');
      const svg = document.querySelector(
        '[data-side-item-id="r-final"] [data-streamdown="mermaid"] svg',
      );
      return Boolean(c2 && img && img.complete && img.naturalWidth === 240 && svg);
    });

    // Hold inside r-c2 (inside the TurnProgress group).
    await page.evaluate(() => {
      const scroller = document.querySelector(".messages");
      const c2 = document.querySelector('[data-side-item-id="r-c2"]');
      scroller.scrollTop = Math.max(
        0,
        c2.getBoundingClientRect().top -
          scroller.getBoundingClientRect().top +
          scroller.scrollTop -
          80,
      );
    });
    await page.waitForTimeout(100);

    // Sample TurnProgress header & body height on every rendered animation frame after completeRichTurn.
    await page.evaluate(() => {
      window.__insideProbe = { bodyHeights: [], headerTops: [], active: true };
      const scroller = document.querySelector(".messages");
      const tick = () => {
        if (!window.__insideProbe.active) return;
        const panel = document.querySelector('[data-turn-id="turn-rich"] .turn-progress-body');
        const heading = document.querySelector(
          '[data-turn-id="turn-rich"] [data-testid="turn-elapsed"] button',
        );
        if (panel)
          window.__insideProbe.bodyHeights.push(Math.round(panel.getBoundingClientRect().height));
        if (heading) {
          window.__insideProbe.headerTops.push(
            Math.round(heading.getBoundingClientRect().top - scroller.getBoundingClientRect().top),
          );
        }
        requestAnimationFrame(tick);
      };
      window.__p3.completeRichTurn();
      requestAnimationFrame(tick);
    });
    await page.waitForTimeout(300);

    const insideResult = await page.evaluate(() => {
      window.__insideProbe.active = false;
      const heights = window.__insideProbe.bodyHeights;
      const headerTops = window.__insideProbe.headerTops;
      const nonZeroIntermediate = heights.filter((h) => h > 0);
      const minHeader = Math.min(...headerTops);
      const maxHeader = Math.max(...headerTops);
      return {
        heights,
        headerTops,
        nonZeroIntermediateCount: nonZeroIntermediate.length,
        headerSpread: maxHeader - minHeader,
        panelClosed: document
          .querySelector('[data-turn-id="turn-rich"] .turn-progress-body')
          ?.hasAttribute("data-closed"),
      };
    });
    assert.equal(
      insideResult.panelClosed,
      true,
      "TurnProgress must auto-collapse when turn settles",
    );
    assert.equal(
      insideResult.nonZeroIntermediateCount,
      0,
      `TurnProgress auto-collapse must be instant with 0 animated intermediate frames (got ${JSON.stringify(insideResult.heights)})`,
    );
    assert.ok(
      insideResult.headerSpread <= 2,
      `TurnProgress header placement must not drift across frames (spread=${insideResult.headerSpread}px, tops=${JSON.stringify(insideResult.headerTops.slice(0, 8))})`,
    );
  }

  // Sub-test 3C: Manual-expanded TurnProgress stays expanded on completion (<=2px error)!
  {
    const page = await setupRichTurnPage();
    t.after(() => page.close());
    await page.evaluate(() => window.__p3.appendToolAndRichDraft());
    await page.waitForFunction(() => {
      const c2 = document.querySelector('[data-side-item-id="r-c2"]');
      const img = document.querySelector('[data-side-item-id="r-final"] img');
      const svg = document.querySelector(
        '[data-side-item-id="r-final"] [data-streamdown="mermaid"] svg',
      );
      return Boolean(c2 && img && img.complete && img.naturalWidth === 240 && svg);
    });

    // Toggle TurnProgress closed then open manually so manual.current = true.
    const headingBtn = page.locator(
      '[data-turn-id="turn-rich"] [data-testid="turn-elapsed"] button',
    );
    await headingBtn.click();
    await headingBtn.click();
    await page.waitForFunction(() => {
      const btn = document.querySelector(
        '[data-turn-id="turn-rich"] [data-testid="turn-elapsed"] button',
      );
      return btn?.getAttribute("aria-expanded") === "true";
    });

    await page.evaluate(() => {
      const scroller = document.querySelector(".messages");
      const c2 = document.querySelector('[data-side-item-id="r-c2"]');
      scroller.scrollTop = Math.max(
        0,
        c2.getBoundingClientRect().top -
          scroller.getBoundingClientRect().top +
          scroller.scrollTop -
          60,
      );
    });
    await page.waitForTimeout(80);
    const baseline = await page.evaluate(() => {
      const scroller = document.querySelector(".messages");
      const c2 = document.querySelector('[data-side-item-id="r-c2"]');
      return c2.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    });

    await page.evaluate(() => window.__p3.completeRichTurn());
    await page.waitForTimeout(250);

    const manualResult = await page.evaluate((base) => {
      const scroller = document.querySelector(".messages");
      const c2 = document.querySelector('[data-side-item-id="r-c2"]');
      const btn = document.querySelector(
        '[data-turn-id="turn-rich"] [data-testid="turn-elapsed"] button',
      );
      return {
        expanded: btn?.getAttribute("aria-expanded"),
        drift: Math.abs(
          c2.getBoundingClientRect().top - scroller.getBoundingClientRect().top - base,
        ),
      };
    }, baseline);
    assert.equal(manualResult.expanded, "true", "manual-expanded TurnProgress must stay expanded");
    assert.ok(
      manualResult.drift <= 2,
      `manual-expanded TurnProgress drift must be <=2px (got ${manualResult.drift}px)`,
    );
  }

  // Sub-test 3D: Following reader stays pinned at tail (<=2px remaining on every frame)!
  {
    const page = await setupRichTurnPage();
    t.after(() => page.close());
    await page.evaluate(() => window.__p3.appendToolAndRichDraft());
    await page.waitForFunction(() => {
      const img = document.querySelector('[data-side-item-id="r-final"] img');
      const svg = document.querySelector(
        '[data-side-item-id="r-final"] [data-streamdown="mermaid"] svg',
      );
      return Boolean(img && img.complete && svg);
    });
    await page.waitForFunction(() => {
      const scroller = document.querySelector(".messages");
      return scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop <= 2;
    });

    await page.evaluate(() => {
      const scroller = document.querySelector(".messages");
      window.__followProbe = { remainings: [], active: true };
      const tick = () => {
        if (!window.__followProbe.active) return;
        window.__followProbe.remainings.push(
          scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop,
        );
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });

    await page.evaluate(() => window.__p3.completeRichTurn());
    await page.waitForTimeout(300);

    const followResult = await page.evaluate(() => {
      window.__followProbe.active = false;
      const maxRemaining = Math.max(...window.__followProbe.remainings);
      return { maxRemaining, samples: window.__followProbe.remainings.length };
    });
    assert.ok(
      followResult.maxRemaining <= 2,
      `following reader must stay within <=2px of bottom across streaming→static + auto-collapse (got ${followResult.maxRemaining}px)`,
    );
  }
});

// =============================================================================
// 4. Cold lazy MessageResponse hold/release fixture (cold reported separately from warm)
// =============================================================================
test("PR3-4: Cold lazy MessageResponse hold/release settles cleanly in following and holding (blockIndex)", async () => {
  async function runColdLazyMode({ holdBlockIndex }) {
    const context = await browser.newContext({ viewport: { width: 1100, height: 800 } });
    const page = await context.newPage();
    try {
      if (holdBlockIndex !== null) {
        await page.addInitScript((blockIndex) => {
          sessionStorage.setItem(
            "areal-gui:reading-views:v1",
            JSON.stringify({
              version: 1,
              views: [
                {
                  owner: JSON.stringify(["p3-project", "thread-cold", false]),
                  position: {
                    kind: "reading",
                    anchor: {
                      turnId: "cold-turn-1",
                      itemId: "cold-a1",
                      blockIndex,
                      offset: 96,
                    },
                  },
                },
              ],
            }),
          );
        }, holdBlockIndex);
      }

      let releaseChunk;
      let chunkHeld = false;
      const chunkGate = new Promise((resolve) => {
        releaseChunk = resolve;
      });

      await page.route("**/message-response-renderer.*", async (route) => {
        chunkHeld = true;
        await chunkGate;
        await route.continue();
      });

      await page.goto(server.url("cold-lazy"));
      await page.waitForFunction(() => Boolean(document.querySelector("[data-reading-pending]")));
      assert.equal(chunkHeld, true, "lazy MessageResponse chunk must be genuinely cold-held");

      // Record first-frame state while pending, then sample frames across release.
      await page.evaluate((targetBlockIndex) => {
        window.__coldProbe = {
          pendingCount: document.querySelectorAll("[data-reading-pending]").length,
          postSettleErrors: [],
          settledAt: null,
          active: true,
        };
        const scroller = document.querySelector(".messages");
        const tick = () => {
          if (!window.__coldProbe.active) return;
          const pending = document.querySelectorAll("[data-reading-pending]").length;
          if (pending === 0) {
            if (window.__coldProbe.settledAt === null) {
              window.__coldProbe.settledAt = performance.now();
            }
            if (targetBlockIndex === null) {
              const rem = Math.abs(
                scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop,
              );
              window.__coldProbe.postSettleErrors.push(rem);
            } else {
              const item = document.querySelector('[data-side-item-id="cold-a1"]');
              const blocks = item?.querySelectorAll(".conversation-markdown p") ?? [];
              const target = blocks[targetBlockIndex];
              if (target) {
                const top =
                  target.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
                window.__coldProbe.postSettleErrors.push(Math.abs(top - 96));
              }
            }
          }
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      }, holdBlockIndex);

      releaseChunk();
      await page.waitForFunction(
        () => document.querySelectorAll("[data-reading-pending]").length === 0,
      );
      await page.waitForTimeout(220);

      const coldMetrics = await page.evaluate(() => {
        window.__coldProbe.active = false;
        const errors = window.__coldProbe.postSettleErrors;
        return {
          pendingCount: window.__coldProbe.pendingCount,
          firstSettledFrameError: errors[0] ?? 9999,
          peakPostSettleError: errors.length ? Math.max(...errors) : 9999,
          framesSampled: errors.length,
        };
      });

      // Second navigation in same context = warm run (reported separately from cold).
      await page.unroute("**/message-response-renderer.*");
      await page.reload();
      await page.waitForFunction(
        () =>
          document.querySelectorAll("[data-reading-pending]").length === 0 &&
          document.querySelectorAll(".conversation-markdown p").length > 10,
      );
      await page.waitForTimeout(120);
      const warmError = await page.evaluate((targetBlockIndex) => {
        const scroller = document.querySelector(".messages");
        if (targetBlockIndex === null) {
          return Math.abs(scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop);
        }
        const item = document.querySelector('[data-side-item-id="cold-a1"]');
        const target = item?.querySelectorAll(".conversation-markdown p")?.[targetBlockIndex];
        return target
          ? Math.abs(target.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 96)
          : 9999;
      }, holdBlockIndex);

      return { cold: coldMetrics, warm: { settledError: warmError } };
    } finally {
      await context.close();
    }
  }

  const followingReport = await runColdLazyMode({ holdBlockIndex: null });
  const holdingReport = await runColdLazyMode({ holdBlockIndex: 5 });

  console.log(
    "[PR3-4 cold-vs-warm]",
    JSON.stringify({ following: followingReport, holdingBlockIndex5: holdingReport }),
  );

  assert.ok(
    followingReport.cold.pendingCount > 0,
    "cold following run must observe pending fallback",
  );
  assert.ok(
    followingReport.cold.firstSettledFrameError <= 2 &&
      followingReport.cold.peakPostSettleError <= 2,
    `cold following must settle within <=2px (got ${JSON.stringify(followingReport.cold)})`,
  );
  assert.ok(
    followingReport.warm.settledError <= 2,
    `warm following must settle within <=2px (got ${followingReport.warm.settledError})`,
  );

  assert.ok(holdingReport.cold.pendingCount > 0, "cold holding run must observe pending fallback");
  assert.ok(
    holdingReport.cold.firstSettledFrameError <= 2 && holdingReport.cold.peakPostSettleError <= 2,
    `cold holding blockIndex=5 must settle within <=2px (got ${JSON.stringify(holdingReport.cold)})`,
  );
  assert.ok(
    holdingReport.warm.settledError <= 2,
    `warm holding blockIndex=5 must settle within <=2px (got ${holdingReport.warm.settledError})`,
  );
});

// =============================================================================
// 5. Table dock test (absent -> mounted -> replaced, same-size toggle, 0 wakeups during streaming)
// =============================================================================
test("PR3-5: Scoped table dock handles absent→mounted→replaced, same-size button toggle, and 0 streaming wakeups", async (t) => {
  const page = await openIsolatedPage(t, { width: 1000, height: 640 });
  await page.goto(server.url("table-dock", "&tables=3"));
  await page.waitForFunction(() => {
    const wrappers = document.querySelectorAll(
      '[data-markdown-table-virtual-scroll-sticky="true"]',
    );
    return wrappers.length >= 3;
  });

  const readStickyY = () =>
    page.evaluate(() => {
      const wrapper = document.querySelector(
        '[data-table-id="tbl-0"] [data-markdown-table-virtual-scroll-sticky="true"][data-markdown-table-virtual-scroll-visible="true"]',
      );
      const transform = wrapper?.style.transform ?? "";
      const match = /translateY\((-?\d+)px\)/.exec(transform);
      return match ? Number(match[1]) : 0;
    });

  // Ensure table 0 extends past viewport bottom so sticky offset is active.
  await page.evaluate(() => {
    document.querySelector(".messages").scrollTop = 20;
  });
  await page.waitForTimeout(80);
  const yAbsent = await readStickyY();
  assert.ok(
    yAbsent < 0,
    `expected negative sticky translateY when table overflows viewport, got ${yAbsent}`,
  );

  // 1) Absent -> mounted 120px dock: sticky scrollbar lifts up by ~120px.
  await page.evaluate(() => window.__p3.setDockMode("first"));
  await page.waitForTimeout(100);
  const yMounted = await readStickyY();
  assert.ok(
    yAbsent - yMounted >= 110,
    `mounting 120px dock must lift sticky scrollbar (absent=${yAbsent}, mounted=${yMounted})`,
  );

  // 2) Same-size back-to-bottom button toggle (40px + 8px gap = 48px) without changing dock height!
  await page.evaluate(() => window.__p3.setShowBackButton(true));
  await page.waitForTimeout(100);
  const yWithButton = await readStickyY();
  assert.ok(
    yMounted - yWithButton >= 44 && yMounted - yWithButton <= 54,
    `same-size back-to-bottom button toggle must add ~48px clearance (before=${yMounted}, withBtn=${yWithButton})`,
  );

  await page.evaluate(() => window.__p3.setShowBackButton(false));
  await page.waitForTimeout(100);
  const yButtonHidden = await readStickyY();
  assert.ok(
    Math.abs(yButtonHidden - yMounted) <= 2,
    `hiding back-to-bottom button must restore clearance (expected ~${yMounted}, got ${yButtonHidden})`,
  );

  // 3) Mounted -> replaced dock, then resize replaced dock from 120px -> 180px.
  await page.evaluate(() => window.__p3.setDockMode("replaced"));
  await page.waitForTimeout(100);
  await page.evaluate(() => window.__p3.setDockHeight(180));
  await page.waitForTimeout(100);
  const yReplacedResized = await readStickyY();
  assert.ok(
    yMounted - yReplacedResized >= 54,
    `replaced dock resize (+60px) must lift sticky scrollbar further (before=${yMounted}, after=${yReplacedResized})`,
  );

  // 4) Unrelated streaming token updates inside .message-column -> ZERO sticky transform writes!
  const transformWritesDuringStream = await evaluateFrames(page, () => {
    const wrappers = [
      ...document.querySelectorAll(
        '[data-markdown-table-virtual-scroll-sticky="true"][data-markdown-table-virtual-scroll-visible="true"]',
      ),
    ];
    let styleWrites = 0;
    const originals = wrappers.map((w) => {
      const style = w.style;
      const desc = Object.getOwnPropertyDescriptor(CSSStyleDeclaration.prototype, "transform");
      Object.defineProperty(style, "transform", {
        configurable: true,
        get: () => desc.get.call(style),
        set: (val) => {
          styleWrites += 1;
          desc.set.call(style, val);
        },
      });
      return style;
    });
    for (let i = 0; i < 60; i++) {
      window.__p3.appendToken(`Streaming token chunk ${i} unrelated to composer dock.`);
    }
    return new Promise((resolve) => {
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          for (const style of originals) delete style.transform;
          resolve(styleWrites);
        }),
      );
    });
  });
  assert.equal(
    transformWritesDuringStream,
    0,
    `unrelated streaming tokens must cause 0 table-dock sticky wakeups (got ${transformWritesDuringStream})`,
  );
});

// =============================================================================
// 6. CollapsibleText (tall sent-user, commentary, keyboard focus, embedded natural-flow, standalone)
// =============================================================================
test("PR3-6: CollapsibleText handles manual tall collapse reveal, commentary hold, focus expansion, embedded & standalone", async (t) => {
  const page = await openIsolatedPage(t, { width: 1200, height: 800 });
  await page.goto(server.url("collapsible-text"));
  await page.waitForFunction(
    () =>
      document.querySelectorAll('[data-testid="chat-user-tall"] .collapsible-text-toggle')
        .length === 1 &&
      document.querySelectorAll('[data-testid="embedded-collapsible"] .collapsible-text-toggle')
        .length === 1 &&
      document.querySelectorAll('[data-testid="standalone-collapsible"] .collapsible-text-toggle')
        .length === 1,
  );

  // 6A. Tall sent-user text inside chat: expand, scroll past top, collapse -> revealed via onRequestReveal without rAF scrollIntoView!
  await page.locator('[data-testid="chat-user-tall"] .collapsible-text-toggle').click();
  await page.evaluate(() => {
    const scroller = document.querySelector('[data-testid="chat-collapsible-scroller"]');
    scroller.scrollTop = 360;
    window.__scrollIntoViewCalls = 0;
    const orig = Element.prototype.scrollIntoView;
    window.__restoreScrollIntoView = () => {
      Element.prototype.scrollIntoView = orig;
    };
    Element.prototype.scrollIntoView = function (...args) {
      window.__scrollIntoViewCalls += 1;
      return orig.apply(this, args);
    };
  });
  await page.locator('[data-testid="chat-user-tall"] .collapsible-text-toggle').click();
  await page.waitForTimeout(80);

  const chatCollapseResult = await page.evaluate(() => {
    window.__restoreScrollIntoView();
    const scroller = document.querySelector('[data-testid="chat-collapsible-scroller"]');
    const el = document.querySelector('[data-testid="chat-user-tall"] .collapsible-text');
    const elRect = el.getBoundingClientRect();
    const scrollerRect = scroller.getBoundingClientRect();
    return {
      revealLog: window.__p3.getRevealLog(),
      scrollIntoViewCalls: window.__scrollIntoViewCalls,
      topVisible: elRect.top >= scrollerRect.top - 1,
      expanded: el.getAttribute("data-expanded"),
    };
  });
  assert.equal(chatCollapseResult.expanded, "false");
  assert.ok(chatCollapseResult.revealLog.includes("chat-user-reveal"));
  assert.equal(
    chatCollapseResult.scrollIntoViewCalls,
    0,
    "chat CollapsibleText collapse must NOT call uncoordinated scrollIntoView inside scrollable .messages",
  );
  assert.equal(
    chatCollapseResult.topVisible,
    true,
    "collapsed tall user message preview must be revealed",
  );

  // 6B. Streaming commentary settled while reader holds inside -> deferred clamp stays expanded!
  await page.evaluate(() => {
    const scroller = document.querySelector('[data-testid="chat-collapsible-scroller"]');
    const commentary = document.querySelector('[data-testid="chat-commentary-live"]');
    scroller.scrollTop = commentary.offsetTop - 20;
  });
  await page.evaluate(() => window.__p3.settleCommentary());
  const commentaryExpanded = await page.evaluate(() => {
    const el = document.querySelector('[data-testid="chat-commentary-live"] .collapsible-text');
    return {
      expanded: el?.getAttribute("data-expanded"),
      expandable: el?.getAttribute("data-expandable"),
    };
  });
  assert.equal(commentaryExpanded.expandable, "true");
  assert.equal(commentaryExpanded.expanded, "true", "held commentary must not abruptly clamp");

  // 6C. Keyboard focus inside collapsed standalone CollapsibleText expands it automatically!
  await page.evaluate(() => {
    document.querySelector('[data-testid="standalone-deep-button"]').focus();
  });
  const focusExpanded = await page.evaluate(() =>
    document
      .querySelector('[data-testid="standalone-collapsible"] .collapsible-text')
      ?.getAttribute("data-expanded"),
  );
  assert.equal(focusExpanded, "true", "keyboard focus inside collapsed text must expand it");

  // 6D. Standalone collapse keeps rAF scrollIntoView fallback; embedded natural-flow collapses & reveals!
  await page.evaluate(() => {
    document.querySelector('[data-testid="standalone-pane"]').scrollTop = 360;
    window.__standaloneSiv = 0;
    const orig = Element.prototype.scrollIntoView;
    window.__restoreStandaloneSiv = () => {
      Element.prototype.scrollIntoView = orig;
    };
    Element.prototype.scrollIntoView = function (...args) {
      window.__standaloneSiv += 1;
      return orig.apply(this, args);
    };
  });
  await page.locator('[data-testid="standalone-collapsible"] .collapsible-text-toggle').click();
  await page.waitForTimeout(80);
  const standaloneResult = await page.evaluate(() => {
    window.__restoreStandaloneSiv();
    const pane = document.querySelector('[data-testid="standalone-pane"]');
    const el = document.querySelector('[data-testid="standalone-collapsible"] .collapsible-text');
    return {
      sivCalls: window.__standaloneSiv,
      topVisible: el.getBoundingClientRect().top >= pane.getBoundingClientRect().top - 1,
    };
  });
  assert.ok(standaloneResult.sivCalls >= 1, "standalone caller keeps scrollIntoView fallback");
  assert.equal(standaloneResult.topVisible, true);

  // Embedded natural-flow manual expand -> scroll -> collapse -> revealed!
  await page.locator('[data-testid="embedded-collapsible"] .collapsible-text-toggle').click();
  await page.evaluate(() => {
    document.querySelector('[data-testid="embedded-natural-flow"]').scrollTop = 360;
  });
  await page.locator('[data-testid="embedded-collapsible"] .collapsible-text-toggle').click();
  await page.waitForTimeout(80);
  const embeddedVisible = await page.evaluate(() => {
    const pane = document.querySelector('[data-testid="embedded-natural-flow"]');
    const el = document.querySelector('[data-testid="embedded-collapsible"] .collapsible-text');
    return el.getBoundingClientRect().top >= pane.getBoundingClientRect().top - 1;
  });
  assert.equal(embeddedVisible, true, "embedded natural-flow manual collapse must reveal preview");
});

// =============================================================================
// 7. Profiled before/after check: callback duration, layout reads, React commits on wide tables
// =============================================================================
test("PR3-7: Profiled streaming with 10 wide tables shows major reduction vs per-table global observer", async (t) => {
  const page = await openIsolatedPage(t, { width: 1000, height: 640 });
  await page.goto(server.url("profile-tables", "&tables=10"));
  await page.waitForFunction(
    () =>
      document.querySelectorAll('[data-markdown-table-virtual-scroll-sticky="true"]').length >= 10,
  );
  await page.waitForTimeout(100);

  const metrics = await evaluateFrames(page, async () => {
    const measureWorkload = async (simulateLegacyGlobalObservers) => {
      const root = document.querySelector('[data-testid="chat-view"]');
      const tables = [...document.querySelectorAll("[data-markdown-table-frame]")];
      let legacyObservers = [];
      let callbackDurationMs = 0;
      let layoutReads = 0;

      const origGetBCR = Element.prototype.getBoundingClientRect;
      Element.prototype.getBoundingClientRect = function () {
        layoutReads += 1;
        return origGetBCR.call(this);
      };

      if (simulateLegacyGlobalObservers) {
        // Reproduces exact pre-PR3 per-table global chat-view subtree MutationObserver behavior
        // (markdown-table.tsx:723-755): 10 tables each observing root subtree and querying dock + rects.
        legacyObservers = tables.map((frame) => {
          const obs = new MutationObserver(() => {
            const t0 = performance.now();
            const dock = root.querySelector('[data-v4-composer-dock="true"]');
            frame.getBoundingClientRect();
            dock?.getBoundingClientRect();
            callbackDurationMs += performance.now() - t0;
          });
          obs.observe(root, { childList: true, subtree: true });
          return obs;
        });
      }

      window.__p3.resetCommits();
      const tStart = performance.now();
      for (let frame = 0; frame < 15; frame++) {
        for (let j = 0; j < 4; j++) {
          window.__p3.appendToken(
            `${simulateLegacyGlobalObservers ? "legacy" : "pr3"}-token-${frame * 4 + j}`,
          );
        }
        await new Promise((r) => requestAnimationFrame(r));
      }
      await new Promise((r) => requestAnimationFrame(r));
      const totalWallMs = performance.now() - tStart;
      const commits = window.__p3.getCommits();

      for (const obs of legacyObservers) obs.disconnect();
      Element.prototype.getBoundingClientRect = origGetBCR;

      return {
        totalWallMs: Number(totalWallMs.toFixed(2)),
        callbackDurationMs: Number(callbackDurationMs.toFixed(2)),
        layoutReads,
        commits,
      };
    };

    const afterPr3 = await measureWorkload(false);
    const beforeLegacy = await measureWorkload(true);
    return { beforeLegacy, afterPr3 };
  });

  console.log("[PR3-7 profiled-before-vs-after]", JSON.stringify(metrics));

  assert.ok(
    metrics.afterPr3.layoutReads < metrics.beforeLegacy.layoutReads,
    `PR3 must dramatically cut layout reads during streaming (before=${metrics.beforeLegacy.layoutReads}, after=${metrics.afterPr3.layoutReads})`,
  );
  assert.equal(
    metrics.afterPr3.layoutReads,
    0,
    `PR3 should perform 0 table getBoundingClientRect reads during unrelated streaming tokens (got ${metrics.afterPr3.layoutReads})`,
  );
});
