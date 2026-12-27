import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join, dirname } from "node:path";
import { writeFile } from "node:fs/promises";
const require = createRequire(import.meta.url);
await require("../../../packages/browser-automation/acceptance/transfer.test.cjs").documents();
const { withBrowserCandidate } = await import("../../../scripts/shared-host-schedule-smoke.mjs");
await withBrowserCandidate({
  capabilities: ["browserPageV1", "browserTransferV1"],
  async run({ human, project, request, write, context, calls, events, until }) {
    const method = "browser.transfer.command";
    const { fence } = human;
    const registration = await write(method, {
      op: "registerDocument",
      fence,
      userIntent: true,
      relativePath: "../report.html",
      scope: "exactHtml",
    });
    assert.equal(registration.error?.code, "FORBIDDEN");
    const commandId = crypto.randomUUID();
    const scope = "workspaceDirectory";
    const path = join(project.registration.workspace, "report.html");
    await writeFile(path, '<body><script src="app.js"></script></body>');
    await writeFile(
      join(dirname(path), "app.js"),
      'const button=document.createElement("button"); button.style.cssText="position:absolute;left:0;top:0;width:120px;height:60px"; button.textContent="Ready"; document.body.append(button)',
    );
    const registered = await write(method, {
      op: "registerDocument",
      fence,
      userIntent: true,
      relativePath: "report.html",
      scope,
    });
    assert.equal(registered.admissionState, "accepted", JSON.stringify(registered.error));
    const { documentRef } = registered;
    assert(documentRef && !JSON.stringify(registered).includes("report.html"));
    const params = { op: "openDocument", fence, documentRef, scope };
    const overrides = {};
    const invalid = await request(
      method,
      { ...params, documentRef: "file:///private" },
      context,
      crypto.randomUUID(),
    );
    assert.equal(invalid.error?.code, "INVALID_PARAMS");
    assert.equal(calls.filter((name) => name === method).length, 0);
    const ack = await write(method, params, commandId, overrides);
    assert.equal(ack.admissionState, "accepted");
    assert.equal(ack.op, params.op);
    assert(!JSON.stringify(ack).includes(path));
    const fresh = await until(
      () =>
        events
          .map((e) => e.params?.state)
          .find(
            (state) =>
              state?.phase === "ready" &&
              state.fence.documentGeneration === fence.documentGeneration + 1,
          ),
      "candidate document commit",
      10000,
    );
    assert.equal(fresh.owner, "human");
    const receipt = await request("command.read", { commandId }, context);
    assert.deepEqual(receipt.result.browserResult, ack);
    assert.equal(calls.filter((name) => name === method).length, 1);
    const capture = await write(
      "browser.capture",
      { fence: fresh.fence, mode: "viewport" },
      crypto.randomUUID(),
      overrides,
    );
    const pick = await write(
      "browser.select",
      { fence: fresh.fence, op: "pick", captureId: capture.captureId, point: { x: 20, y: 20 } },
      crypto.randomUUID(),
      overrides,
    );
    const checked = await request(
      "browser.check",
      { fence: fresh.fence, selectionId: pick.selectionId },
      context,
    );
    assert.deepEqual(checked.result.rect, { x: 0, y: 0, width: 120, height: 60 });
    const closed = await write("browser.close", {
      scope: "session",
      fence: fresh.fence,
      userIntent: true,
    });
    assert(closed.state.cleanupConfirmed);
  },
});
console.log("Host openDocument passed");
