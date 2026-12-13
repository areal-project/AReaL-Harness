const assert = require("node:assert/strict");
const { annotation } = require("../dist/features/annotation.cjs");
module.exports = async function () {
  let effects = 0;
  const resources = new Proxy(
    {},
    {
      get() {
        effects++;
        throw Error("unexpected access");
      },
    },
  );
  assert.equal(annotation.enabled, false);
  await assert.rejects(
    annotation.handle({
      method: "browser.annotation.command",
      params: { op: "beginStyleTrial" },
      pages: resources,
      network: resources,
      grants: resources,
      window: resources,
    }),
    /CAPABILITY_UNAVAILABLE/,
  );
  assert.equal(effects, 0);
};
