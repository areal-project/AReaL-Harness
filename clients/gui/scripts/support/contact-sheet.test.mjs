import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { emitLayoutEvidence, createJourney } from "./contact-sheet.mjs";

test("layout evidence is opt-in on success and gives the verifier labeled violations", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "layout-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let html;
  let closed = 0;
  const sheet = {
    setViewportSize() {},
    setContent(content) {
      html = content;
    },
    evaluate() {
      return 220;
    },
    screenshot: ({ path }) => writeFile(path, "sheet"),
    close() {
      closed++;
    },
  };
  const context = {
    newPage: () => sheet,
    close() {
      closed++;
    },
  };
  const page = {
    context: () => ({ browser: () => ({ newContext: () => context }) }),
    screenshot: ({ path }) => writeFile(path, "tile"),
  };
  const region = { boundingBox: () => ({ x: 0, y: 0, width: 20, height: 30 }) };
  if (process.env.AREAL_LAYOUT_CONTACT_SHEET !== "1")
    assert.equal(await emitLayoutEvidence(page, region, "control", [], dir), undefined);
  const report = await emitLayoutEvidence(
    page,
    region,
    "<tab>",
    [{ rule: "parent-clip", selector: "button" }],
    dir,
  );
  assert.match(html, /#01/);
  assert.match(html, /#02/);
  assert.match(html, /&lt;tab&gt; · parent-clip/);
  assert.equal(closed, 2);
  const { scenarios } = await createJourney({ report });
  const { oracles, contactSheet } = scenarios[0].run();
  assert.equal(oracles[0].passed, false);
  assert.deepEqual(oracles[0].violations, ["parent-clip button"]);
  assert.equal(contactSheet.contactSheetPath, join(dirname(report), "contact-sheet.png"));

  const persistent = { ...context, browser: () => null };
  const collapsed = { boundingBox: () => ({ x: 0, y: 0, width: 0, height: 30 }) };
  const fallback = await emitLayoutEvidence(
    {
      context: () => persistent,
      screenshot({ path, clip }) {
        assert.equal(clip, undefined);
        return writeFile(path, "viewport");
      },
    },
    collapsed,
    "collapsed",
    [{ rule: "shell-overflow", selector: "div" }],
    dir,
  );
  assert.equal(closed, 3);
  assert.deepEqual(
    (await createJourney({ report: fallback })).scenarios[0].run().oracles[0].violations,
    ["shell-overflow div"],
  );
});
