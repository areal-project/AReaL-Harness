import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";

const { withBrowserCandidate } = await import("../../../scripts/shared-host-schedule-smoke.mjs");
const fixtures = {
  search: '<textarea></textarea><input type="search"><input type="hidden"><p>password token</p>',
  password: '<input type="password">',
  opaque: '<div id="host"></div><script>host.attachShadow({mode:"closed"})</script>',
  frame: '<iframe src="data:text/html,private"></iframe>',
};
await withBrowserCandidate({
  capabilities: ["browserPageV1", "browserInteractiveV1", "browserAnnotationV1"],
  fixture(req, res) {
    const name = req.url.slice(1);
    if (!Object.hasOwn(fixtures, name)) return false;
    res.setHeader("content-type", "text/html");
    res.end(
      `<!doctype html><body style="margin:0"><button style="display:block;width:120px;height:60px">Logo</button>${fixtures[name]}`,
    );
    return true;
  },
  async run({
    human,
    open,
    request,
    write,
    grant,
    context,
    target,
    calls,
    hello,
    subscription,
    origin,
    withLocal,
  }) {
    let { fence } = human;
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
    const denied = (result) => {
      assert.equal(result.admissionState, "rejected");
      assert.equal(result.error.code, "CAPTURE_BLOCKED");
      for (const key of ["bytes", "captureId", "mediaRef"]) assert.equal(result[key], undefined);
    };
    const captureCount = () => calls.filter((method) => method === "browser.capture").length;
    const attempts = captureCount();
    for (const key of ["interactiveCapture", "humanPick", "userConsent"]) {
      const forged = await request(
        "browser.capture",
        { mode: "viewport", fence, [key]: true },
        context,
        randomUUID(),
      );
      assert.equal(forged.error?.code, "INVALID_PARAMS");
    }
    assert.equal(captureCount(), attempts);
    // 首个页面由 Unix 连接打开。即使桌面接管并取得有效授权，也不能补发页面创建时缺失的桌面票据。
    const localPick = { mode: "viewport", fence, userIntent: true };
    const localKey = randomUUID();
    await grant({ method: "browser.capture", params: localPick, commandId: localKey });
    const refused = await request("browser.capture", localPick, context, localKey);
    assert.equal(refused.error?.code, "FORBIDDEN");
    assert.equal(captureCount(), attempts);
    const ended = await write("browser.close", { fence, userIntent: true, scope: "page" });
    assert.equal(ended.state.cleanupConfirmed, true);
    const desktop = await write("browser.session.open", open);
    const taken = await write("browser.control.take", {
      fence: desktop.state.fence,
      userIntent: true,
    });
    assert.equal(taken.state.owner, "human");
    fence = taken.state.fence;
    for (const name of Object.keys(fixtures)) {
      const navigation = await write("browser.page.command", {
        op: "navigate",
        fence,
        url: origin + "/" + name,
      });
      assert.equal(navigation.admissionState, "accepted");
      fence = navigation.state.fence;
      denied(await capture());
      const intent = { mode: "viewport", fence, userIntent: true };
      const key = randomUUID();
      const interactive = await write("browser.capture", intent, key);
      if (name !== "search") {
        denied(interactive);
        continue;
      }
      assert.match(interactive.mediaRef, /^areal:\/\/blob\/[a-f0-9]{64}$/);
      await withLocal(async (send, receive) => {
        send("browser.capture", { ...intent, context, commandId: key });
        assert.equal((await receive()).error?.code, "FORBIDDEN");
      });
      const picked = await write("browser.select", {
        fence,
        op: "pick",
        captureId: interactive.captureId,
        point: { x: 20, y: 20 },
      });
      const selectionId = picked.selectionId;
      const checked = await request("browser.check", { fence, selectionId }, context);
      assert.equal(checked.result.valid, true);
      assert.deepEqual(checked.result.rect, { x: 0, y: 0, width: 120, height: 60 });
      const trial = await command("beginStyleTrial", {
        captureId: interactive.captureId,
        selectionId,
      });
      const edit = { trialId: trial.trialId, revision: trial.revision };
      const change = await command("applyStyleTrial", {
        ...edit,
        property: "background-color",
        value: "#278abc",
      });
      edit.revision = change.revision;
      const strict = await write(method, { ...edit, fence, op: "captureStyleTrialAfter" });
      denied(strict);
      const receipt = await request("command.read", { commandId: strict.commandId }, context);
      assert.deepEqual(receipt.result.browserResult, strict);
      const image = await command("captureStyleTrialAfter", { ...edit, userIntent: true });
      assert.match(image.mediaRef, /^areal:\/\/blob\/[a-f0-9]{64}$/);
      assert.notEqual(image.mediaRef, interactive.mediaRef);
      await command("clearStyleTrial", edit);
      const next = await write("browser.capture", intent);
      const selected = await write("browser.select", {
        fence,
        op: "pick",
        captureId: next.captureId,
        point: { x: 20, y: 20 },
      });
      const element = { fence, mode: "element", selectionId: selected.selectionId };
      denied(await write("browser.capture", element));
      const cropped = await write("browser.capture", { ...element, userIntent: true });
      assert.deepEqual([cropped.width, cropped.height], [120, 60]);
      assert.match(cropped.mediaRef, /^areal:\/\/blob\/[a-f0-9]{64}$/);
    }
    await write("browser.close", { fence, userIntent: true, scope: "page" });
    console.log(
      "Host annotation contracts passed: 8 operations, original thread PNGs, capture revoked with browse retained",
    );
  },
});
