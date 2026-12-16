import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { after, before, test } from "node:test";
import { createReadingFixture } from "./conversation-reading-fixture.mjs";
import { captureReadingCapability } from "./support/reading-frame-probe.mjs";

const { chromium } = createRequire(new URL("../app/package.json", import.meta.url))(
  "playwright-core",
);
let browser;
let fixture;
before(async () => {
  fixture = await createReadingFixture({ createdAt: 1797330000 });
  browser = await chromium.launch(
    process.env.AREAL_GUI_TEST_BROWSER
      ? { executablePath: process.env.AREAL_GUI_TEST_BROWSER }
      : { channel: "chrome" },
  );
});
after(async () => {
  await browser?.close();
  await fixture?.close();
});

for (const split of [false, true]) {
  for (const mode of ["delayed", "always-false", "no-fault"]) {
    test(`forkPreview ${mode} at ${split ? 420 : 1000}px`, async (t) => {
      const page = await browser.newPage({
        viewport: { width: 1000, height: 840 },
        locale: "zh-CN",
        timezoneId: "UTC",
      });
      t.after(() => page.close());
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      const { summary } = await captureReadingCapability(page, fixture.url, { mode, split });
      t.diagnostic(JSON.stringify(summary));
      assert.deepEqual(errors, []);
      assert.equal(summary.container, split ? 420 : 1000);
      // 操作行宽度扣除两侧各 16px 内边距，再计入 4px 负外边距。滚动条占宽由平台决定。
      if (split) assert.equal(summary.before.width, summary.before.readerClientWidth - 28);
      assert.equal(summary.overflow, 0);
      assert.equal(summary.focusHeld, true);
      assert.equal(summary.anchorDrift, 0);
      assert.equal(summary.rowHeightChange, 0);
      assert.equal(summary.dy, 0);
      // 分支入口预留空间后，删除条件即可对延迟组执行相同的零位移断言。
      if (mode !== "delayed") assert.equal(summary.dx, 0);
    });
  }
}
