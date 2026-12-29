import { expect, open, test } from "nsh/test";
import { imeGuard } from "../features/chat/RichComposer";

const image = new URL("./paste-test.png", import.meta.url).href;
const code = new URL("./Editor.test.tsx", import.meta.url).href;
const pdf = new URL("./composer-example.pdf", import.meta.url).href;
const input = "id:composer.input";
const draft = "id:draft.composer.input";
const probe = () => open("./ComposerUIProbe.tsx", { platform: "macos", width: 1120, height: 860 });

test("chat attaches all pasted images, code and PDF then accepts a desktop file drop", async () => {
  const app = await probe();
  await app.press("id:composer.planApprove.exit");
  await app.paste(input, { files: [image, image], uris: [code, pdf] });
  await app.waitFor("id:composer.attachment.3");
  await app.dropFiles(input, [image, code]);
  await app.waitFor("id:composer.attachment.5");
  expect(app.value(input)).toBe("");
  expect(app.count("id:composer.dropHighlight")).toBe(0);
  await app.press("id:composer.attachment.preview.1");
  await app.waitFor("id:image.lightbox");
  await app.press("id:image.in");
  await app.waitFor("150%");
  await app.keyboard.press("escape");
  await app.waitFor("id:image.lightbox", { state: "gone" });
  await app.press("id:probe.dumpCalls");
  expect(app.texts("id:probe.log").join("")).not.toContain("attachment.read");
});

test("removing a local thumbnail during upload ignores the late receipt", async () => {
  const app = await probe();
  await app.press("id:composer.planApprove.exit");
  await app.press("id:probe.pauseUpload");
  await app.paste(input, { files: [image] });
  await app.press("id:composer.upload.preview.0");
  await app.waitFor("id:image.lightbox");
  await app.press("id:image.close");
  await app.press("id:composer.upload.remove.0");
  await app.press("id:probe.pauseUpload");
  await app.waitFor("upload-finished");
  expect(app.count("id:composer.attachment.0")).toBe(0);
  expect(app.count("id:composer.upload.0")).toBe(0);
});

test("draft accepts non-image files and shows a zoomable thumbnail before creation", async () => {
  const app = await probe();
  await app.press("id:probe.mode.draftWorktree");
  await app.waitFor(draft);
  await app.dropFiles(draft, [pdf, code]);
  await app.waitFor("id:composer.upload.1");
  await app.paste(draft, { files: [image, image] });
  await app.press("id:composer.upload.preview.3");
  await app.waitFor("id:image.lightbox");
  await app.press("id:image.close");
  await app.waitFor("id:image.lightbox", { state: "gone" });
  expect(app.count("id:composer.upload.3")).toBe(1);
});

for (const id of [input, draft]) {
  test(id + " folds one long paste exactly once, then expands without folding again", async () => {
    const app = await probe();
    await app.press(id === draft ? "id:probe.mode.draftWorktree" : "id:composer.planApprove.exit");
    await app.type(id, "start");
    const block = "一\n二\n三\n四\n五";
    await app.paste(id, { text: block });
    await app.waitFor("id:composer.pastedChip.0");
    expect(app.count("id:composer.pastedChip.1")).toBe(0);
    expect(app.value(id)).toBe("start");
    await app.press("id:composer.pastedExpand.0");
    await app.waitUntil(() => app.value(id) === "start" + block);
    expect(app.count("id:composer.pastedChip.0")).toBe(0);
  });
}

test("IME guards both native and marked state, then consumes Enter for exactly 30 ms", () => {
  let time = 100;
  const ime = imeGuard(() => time);
  expect(ime.blocked(true, true)).toBe(true);
  ime.update(true);
  expect(ime.blocked(false, true)).toBe(true);
  ime.update(false);
  time += 29;
  expect(ime.blocked(false, true)).toBe(true);
  expect(ime.blocked(false)).toBe(false);
  time++;
  expect(ime.blocked(false, true)).toBe(false);
});

test("closed suggestions navigate prompt history without submitting or losing the scratch draft", async () => {
  const app = await probe();
  await app.press("id:composer.planApprove.exit");
  await app.type(input, "scratch");
  await app.keyboard.press("up");
  await app.waitUntil(() => app.value(input) === "Draft a migration plan for the native NSH Composer.");
  await app.keyboard.press("down");
  await app.waitUntil(() => app.value(input) === "scratch");
  await app.keyboard.press("shift+enter");
  await app.waitUntil(() => app.value(input) === "scratch\n");
  await app.keyboard.press("up");
  expect(app.value(input)).toBe("scratch\n");
});

test("Escape dismisses the frontmost overlay before interrupting a running turn", async () => {
  const app = await probe();
  await app.press("id:probe.mode.busy");
  await app.waitFor("id:composer.interrupt");
  await app.press("id:composer.modelMenu");
  await app.waitFor("id:composer.modelPopover");
  await app.keyboard.press("escape");
  await app.waitFor("id:composer.modelPopover", { state: "gone" });
  await app.press("id:probe.dumpCalls");
  expect(app.texts("id:probe.log").join("")).not.toContain("turn.stop");
  await app.type(input, "still here");
  await app.keyboard.press("escape");
  await app.press("id:probe.dumpCalls");
  expect(app.texts("id:probe.log").join("")).toContain("turn.stop");
  expect(app.value(input)).toBe("still here");
});

test("Enter queues exactly once on the running turn", async () => {
  const app = await probe();
  await app.press("id:probe.mode.busy");
  await app.waitFor("id:composer.interrupt");
  await app.type(input, "queue while running");
  await app.keyboard.press("enter");
  await app.waitFor("id:composer.submissionLock");
  await app.press("id:probe.dumpCalls");
  expect(app.texts("id:probe.log").join("")).toContain("queued-1");
});

for (const [selector, source] of [
  ["id:chat.user.text", "Draft a migration plan for the native NSH Composer."],
  ["text:Implementation Plan", "Implementation Plan"],
]) {
  test("Cmd+C copies the selected transcript text and keeps editor focus " + selector, async () => {
    const app = await probe();
    await app.waitFor(selector);
    await app.type(input, "kept");
    // 标题所在的文本行占满整列，拖动要从行中点进入实际字形范围。
    const width = app.layout(selector)!.width;
    await app.drag(selector, { x: 24 - width / 2 });
    await app.keyboard.press("mod+c");
    const copied = app.clipboard() ?? "";
    expect(copied.trim().length > 0 && source.includes(copied)).toBe(true);
    expect(copied.length).toBeLessThan(source.length);
    await app.keyboard.press("z");
    expect(app.value(input)).toBe("keptz");
  });
}
