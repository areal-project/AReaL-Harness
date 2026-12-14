const assert = require("node:assert/strict");
const { profile } = require("../dist/features/profile.cjs");
module.exports = async function () {
  assert.equal(profile.enabled, true);
  const method = "browser.profile.command";
  let effects = 0;
  await assert.rejects(
    profile.handle({
      method,
      params: { op: "importChrome" },
      get pages() {
        effects++;
        return undefined;
      },
    }),
    /retired/,
  );
  assert.equal(effects, 0);
  const { ModeBSidecar } = require("../dist/index.cjs");
  const side = await ModeBSidecar.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_EXECUTABLE_PATH,
  });
  try {
    const tab = { side, generation: 1 };
    const context = {
      method,
      window: side.input,
      pages: { tabs: new Map([["page", tab]]) },
      pageId: "page",
      network: { ports: async () => [4567] },
    };
    const run = (op) =>
      profile.handle({ ...context, params: { op, url: "https://forged.invalid" } });
    await assert.rejects(run("devtools"), /FORBIDDEN/);
    await assert.rejects(run("external"), /FORBIDDEN/);
    await side.userTakeover();
    await assert.rejects(run("devtools"), /FORBIDDEN/);
    await assert.rejects(run("external"), /FORBIDDEN/);
    await side.page.route("**/*", (route) => route.fulfill({ body: "fixture" }));
    await side.page.goto("https://fixture.invalid/current");
    assert.deepEqual(await run("external"), {
      confirmed: true,
      webUrl: "https://fixture.invalid/current",
    });
    context.network.ports = async () => [443];
    await assert.rejects(run("external"), /FORBIDDEN/);
    context.network.ports = async () => {
      tab.generation++;
      return [4567];
    };
    await assert.rejects(run("external"), /STALE_GENERATION/);
  } finally {
    await side.closePage();
  }
};
