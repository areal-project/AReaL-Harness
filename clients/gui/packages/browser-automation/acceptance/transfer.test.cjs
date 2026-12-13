const assert = require("node:assert/strict");
const { transfer } = require("../dist/features/transfer.cjs");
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
  assert.equal(transfer.enabled, false);
  await assert.rejects(
    transfer.handle({
      method: "browser.transfer.command",
      params: { op: "allowNextDownload" },
      pages: resources,
      network: resources,
      grants: resources,
      window: resources,
    }),
    /CAPABILITY_UNAVAILABLE/,
  );
  assert.equal(effects, 0);
};
