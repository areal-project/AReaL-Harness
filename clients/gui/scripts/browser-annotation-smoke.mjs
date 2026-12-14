import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";

const { withBrowserCandidate } = await import("../../../scripts/shared-host-schedule-smoke.mjs");
await withBrowserCandidate({
  capabilities: ["browserAnnotationV1"],
  async run({ human, request, write, grant, context, target, calls, hello, subscription }) {
    const { fence } = human;
    // 先取消帧订阅，否则撤销截图授权会直接断开像素连接，无法验证同连接的回执读取。
    const { projectId, serviceGeneration } = target;
    const closed = await request(
      "subscription.close",
      { subscriptionId: subscription.subscriptionId },
      { projectId, serviceGeneration },
    );
    assert.equal(closed.result?.closed, true);
    const method = "browser.annotation.command";
    assert(hello.negotiatedCapabilities.includes("browserAnnotationV1"));
    const command = async (op, params, commandId) => {
      const result = await write(method, { op, fence, ...params }, commandId);
      assert.equal(result.admissionState, "accepted", op);
      assert.equal(result.op, op);
      assert.deepEqual(result.state.fence, fence);
      return result;
    };
    const capture = () => write("browser.capture", { fence, mode: "viewport" });
    const initial = await capture();
    await command("endRegion", { captureId: initial.captureId });
    const { captureId, mediaRef: before, mime } = await capture();
    assert.equal(mime, "image/png");
    const lateEnd = await write(method, { op: "endRegion", fence, captureId: initial.captureId });
    assert.equal(lateEnd.admissionState, "rejected");
    const { selectionId } = await write("browser.select", {
      fence,
      op: "pick",
      captureId,
      point: { x: 20, y: 20 },
    });
    const { trialId, revision } = await command("beginStyleTrial", { captureId, selectionId });
    assert.equal(revision, 1);
    const query = { op: "styleTrialState", trialId, fence };
    const state = async () => (await request("browser.annotation.query", query, context)).result;
    assert((await request("browser.annotation.query", query, context, randomUUID())).error);
    assert.equal((await state()).steps, 0);
    await command("applyStyleTrial", {
      trialId,
      revision,
      property: "background-color",
      value: "#278abc",
    });
    await command("undoStyleTrial", { trialId, revision: 2 });
    assert.equal((await state()).canRedo, true);
    await command("redoStyleTrial", { trialId, revision: 3 });
    assert.equal((await state()).cursor, 1);
    const commandId = randomUUID();
    const params = { trialId, revision: 4 };
    const after = await command("captureStyleTrialAfter", params, commandId);
    assert.match(after.mediaRef, /^areal:\/\/blob\/[a-f0-9]{64}$/);
    assert.notEqual(after.mediaRef, before);
    assert.equal(after.mime, "image/png");
    for (const uri of [before, after.mediaRef]) {
      const read = (threadId) => request("attachment.read", { threadId, uri, offset: 0 }, context);
      const blob = (await read(target.threadId)).result;
      assert.equal(blob.threadId, target.threadId);
      // Core 的通用 blob 下载返回二进制流。图像类型由原回执和实际 PNG 内容共同确认。
      assert.equal(blob.mimeType, "application/octet-stream");
      assert.equal(blob.uri, uri);
      assert.equal(blob.nextOffset, null);
      const bytes = Buffer.from(blob.base64, "base64");
      assert.equal(bytes.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
      assert.equal(bytes.readUInt32BE(16), 800);
      assert.equal(bytes.readUInt32BE(20), 600);
      assert.equal(uri, "areal://blob/" + createHash("sha256").update(bytes).digest("hex"));
      assert((await read(randomUUID())).error);
    }
    const recover = () => request("command.read", { commandId }, context);
    assert.deepEqual((await recover()).result.browserResult, after);
    const count = () => calls.filter((m) => m === method).length;
    const dispatched = count();
    const intent = {
      method,
      params: { op: "captureStyleTrialAfter", fence, ...params },
      commandId,
    };
    await grant(intent, false, { browse: true });
    for (const denied of [
      await recover(),
      await request(method, intent.params, context, commandId),
      await request(method, intent.params, context, randomUUID()),
    ]) {
      assert.equal(denied.error?.code, "FORBIDDEN");
      assert(!denied.result);
    }
    assert.equal(count(), dispatched);
    assert.equal((await state()).stale, true);
    await command("clearStyleTrial", params);
    assert((await request("browser.annotation.query", query, context)).error);
    await write("browser.close", { fence, userIntent: true, scope: "page" });
    console.log(
      "Host annotation contracts passed: 8 operations, original thread PNGs, capture revoked with browse retained",
    );
  },
});
