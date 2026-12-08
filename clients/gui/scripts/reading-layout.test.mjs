import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { createReadingFixture } from "./conversation-reading-fixture.mjs";

const require = createRequire(new URL("../app/package.json", import.meta.url));
const { chromium } = require("playwright-core");

test("stable conversation commits leave scrollTop alone and a shifted reading anchor is restored", async (t) => {
  const fixture = await createReadingFixture();
  t.after(() => fixture.close());
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.AREAL_GUI_TEST_BROWSER
      ? { executablePath: process.env.AREAL_GUI_TEST_BROWSER }
      : { channel: "chrome" }),
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
  await page.goto(fixture.url);
  await page.getByText("Live output.", { exact: true }).waitFor();
  const messages = page.locator(".messages");
  await page.waitForFunction(() => {
    const reader = document.querySelector(".messages");
    return (
      reader.scrollTop > 0 && reader.scrollHeight - reader.clientHeight - reader.scrollTop <= 1
    );
  });
  const stableWrites = () =>
    messages.evaluate((reader) => {
      window.rerenderReadingFixture();
      const scrollTop = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop");
      let writes = 0;
      Object.defineProperty(reader, "scrollTop", {
        configurable: true,
        get: () => scrollTop.get.call(reader),
        set: (value) => {
          writes++;
          scrollTop.set.call(reader, value);
        },
      });
      try {
        for (let i = 0; i < 20; i++) window.rerenderReadingFixture();
        return writes;
      } finally {
        delete reader.scrollTop;
      }
    });
  assert.equal(await stableWrites(), 0, "already following the tail");
  await messages.evaluate((reader) => (reader.scrollTop /= 2));
  await page.waitForFunction(
    () =>
      JSON.parse(sessionStorage.getItem("areal-gui:reading-views:v1"))?.views[0].position.kind ===
      "reading",
  );
  assert.equal(await stableWrites(), 0, "holding the same paragraph");

  const displacement = await messages.evaluate((reader) => {
    const column = reader.querySelector(".message-column");
    const row = document.createElement("div");
    row.style.height = "32px";
    column.append(row);
    window.rerenderReadingFixture();
    const top = reader.scrollTop;
    const height = reader.scrollHeight;
    column.prepend(row);
    window.rerenderReadingFixture();
    return { scroll: reader.scrollTop - top, height: reader.scrollHeight - height };
  });
  assert.deepEqual(displacement, { scroll: 32, height: 0 });
});
