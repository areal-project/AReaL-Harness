import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { withBrowserCandidate } from "../../../scripts/shared-host-schedule-smoke.mjs";

export async function browserHostJourney() {
  return withBrowserCandidate({
    headed: true,
    persistent: true,
    capabilities: ["browserPageV1", "browserProfileV1", "browserTransferV1"],
    async run({
      human,
      write,
      request,
      grant,
      context,
      origin,
      secondOrigin,
      target,
      events,
      frame,
      until,
      subscription,
      hello,
    }) {
      for (const capability of ["browserPageV1", "browserProfileV1", "browserTransferV1"])
        assert(hello.negotiatedCapabilities.includes(capability));
      let { fence } = human;
      const initial = fence;
      const current = async (method, params, overrides = {}) => {
        const id = randomUUID();
        const result = await write(method, { fence, ...params }, id, overrides);
        assert.equal(
          result.admissionState,
          "accepted",
          JSON.stringify([method, params.op, result.error]),
        );
        assert.equal(result.commandId, id);
        if (result.state) fence = result.state.fence;
        return result;
      };
      const page = async (op, params = {}) => {
        const previous = fence;
        const result = await current("browser.page.command", { op, ...params });
        assert.equal(fence.controlEpoch, previous.controlEpoch + 1);
        assert.equal(result.state.owner, "human");
        return result;
      };
      const transfer = (op, params) => current("browser.transfer.command", { op, ...params });
      const { intentId } = await transfer("allowNextDownload", { url: origin + "/" });
      assert(intentId);
      await transfer("cancelFileHandoff", { intentId });
      const next = await transfer("allowNextDownload", { url: origin + "/" });
      const handoff = await transfer("fileHandoff", { intentId: next.intentId });
      assert(handoff.downloadId);
      await transfer("cancelDownload", { downloadId: handoff.downloadId });
      const duplicate = await write("browser.transfer.command", {
        op: "fileHandoff",
        fence,
        intentId: next.intentId,
      });
      assert.equal(duplicate.error?.code, "FORBIDDEN");
      const external = await current("browser.profile.command", { op: "external" });
      assert.equal(external.webUrl, origin + "/");
      assert.equal(
        (await request("browser.profile.command", { op: "devtools", fence }, context, randomUUID()))
          .error.code,
        "FORBIDDEN",
      );
      await page("setViewport", { width: 400, height: 600, scale: 1.5 });
      await page("navigate", { url: origin + "/b" });
      await page("back");
      await page("forward");
      await page("reload");
      await page("stop");
      const created = await page("createTab");
      const newId = fence.page.pageId;
      assert.equal(created.pages.length, 2);
      assert.notEqual(newId, initial.page.pageId);
      await page("selectPage", { pageId: initial.page.pageId });
      assert.equal(fence.page.pageId, initial.page.pageId);
      assert.equal((await page("closeTab", { pageId: newId })).pages.length, 1);
      await page("navigate", { url: origin + "/" });
      await page("navigate", { url: origin + "/frame-parent" });
      const discovered = await until(
        async () => {
          const receipt = await transfer("discoverFrames", { userIntent: true });
          assert(!JSON.stringify(receipt).includes("DO_NOT_EXPOSE"));
          return receipt.frames[0];
        },
        "human frame discovery",
        5000,
      );
      const { frameId, origin: embedded, revision, documentGeneration } = discovered;
      assert.equal(embedded, secondOrigin);
      assert.equal(documentGeneration, fence.documentGeneration);
      for (const op of ["authorizeFrameOrigin", "reloadFrameOrigin", "revokeFrameOrigin"])
        await transfer(op, { frameId, origin: embedded, revision });
      await page("navigate", { url: origin + "/" });
      const stale = await request(
        "browser.capture",
        { mode: "viewport", fence: initial },
        context,
        randomUUID(),
      );
      assert.match(stale.error.code, /^STALE_(EPOCH|GENERATION)$/);
      const devtools = await current(
        "browser.profile.command",
        { op: "devtools" },
        { manage: true },
      );
      assert.equal(devtools.op, "devtools");
      const denied = await write("browser.capture", { mode: "viewport", fence });
      assert.equal(denied.error?.code, "CAPTURE_BLOCKED");
      assert(!denied.mediaRef);
      const released = await current("browser.control.release", { userIntent: true });
      assert.equal(released.state.owner, "agent");
      await until(
        () =>
          events.some(
            (e) =>
              e.params.state?.owner === "agent" &&
              e.params.state.fence.controlEpoch === fence.controlEpoch,
          ),
        "Host release event",
        4000,
      );
      await until(
        () => {
          const bytes = frame();
          return (
            bytes &&
            JSON.parse(bytes.subarray(4, 4 + bytes.readUInt32BE())).fence.controlEpoch ===
              fence.controlEpoch
          );
        },
        "verified frames after closing inspector",
        5000,
      );
      const closeSub = await request(
        "subscription.close",
        { subscriptionId: subscription.subscriptionId },
        { projectId: target.projectId, serviceGeneration: target.serviceGeneration },
      );
      assert.equal(closeSub.result?.closed, true);
      const closed = await current("browser.close", { scope: "session", userIntent: true });
      assert.equal(closed.state.cleanupConfirmed, true);
      const scope = { projectId: target.projectId, serviceGeneration: target.serviceGeneration };
      async function status() {
        await grant(null, true, { target: scope, manage: true });
        const response = await request(
          "browser.profile.query",
          { op: "status", ...scope },
          context,
        );
        assert(!response.error, response.error?.code);
        return response.result;
      }
      let profile = await status();
      assert.equal(profile.busy, false);
      for (const op of ["clearCache", "clearAll"]) {
        const id = randomUUID();
        const command = {
          op,
          ...scope,
          profileId: profile.target.profileId,
          expectedProfileGeneration: profile.profileGeneration,
        };
        const result = await write("browser.profile.command", command, id, {
          target: profile.target,
          manage: true,
        });
        assert.equal(result.completed, true, JSON.stringify(result.error));
        const next = await status();
        assert.equal(next.profileGeneration, profile.profileGeneration + 1);
        profile = next;
      }
      console.log(
        "Host headed page, history, tab, transfer, inspector and profile receipts confirmed",
      );
    },
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await browserHostJourney();
}
