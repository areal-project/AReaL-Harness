const assert = require("node:assert/strict");
const { profile } = require("../dist/features/profile.cjs");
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
  assert.equal(profile.enabled, false);
  await assert.rejects(
    profile.handle({
      method: "browser.profile.command",
      params: { op: "clearCache" },
      pages: resources,
      network: resources,
      grants: resources,
      window: resources,
    }),
    /CAPABILITY_UNAVAILABLE/,
  );
  assert.equal(effects, 0);
};
