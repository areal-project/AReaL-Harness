import { expect, type App } from "nsh/test";

export async function imageJourney(app: App, capture?: string) {
  const paste = async () => {
    await app.paste("id:composer.input", { files: [new URL("../assets/icon-1024.png", import.meta.url).href] });
    await app.waitFor("id:composer.attachment.preview.0");
    expect(app.layout("id:composer.attachment.preview.0")!.width).toBe(56);
    expect(app.texts("id:composer.chipStrip").join("")).toBe("");
  };
  const optimistic = "id:chat.user.bubble.optimistic";
  const published = "id:chat.user.bubble.photo";
  const clean = (id: string) => {
    expect(app.count("id:composer.queueBar")).toBe(0);
    expect(app.texts(id)).toEqual(["Review the icon"]);
  };
  await app.waitFor("id:composer.input");
  await paste();
  await app.type("id:composer.input", "Review the icon");
  await app.press("id:composer.send");
  await app.waitFor("id:ack");
  clean(optimistic);
  const before = app.layout(optimistic)!.height;
  expect(before).toBeGreaterThan(220);
  await app.press("id:ack");
  await app.waitFor("id:publish");
  clean(optimistic);
  await app.press("id:publish");
  await app.waitFor("id:decode");
  expect(app.count(optimistic)).toBe(0);
  clean(published);
  expect(Math.abs(app.layout(published)!.height - before)).toBeLessThanOrEqual(2);
  await app.press("id:decode");
  const image = "id:attachment.image.open.chat.turn/published/photo.0";
  await app.waitFor(image);
  const rendered = app.layout(image)!;
  expect(Math.abs(rendered.width - rendered.height)).toBeLessThanOrEqual(1);
  expect(rendered.height).toBe(224);
  await paste();
  clean(published);
  const after = app.layout(published)!.height;
  expect(Math.abs(after - before)).toBeLessThanOrEqual(2);
  if (capture) await app.screenshot(capture);
  await app.press("id:composer.attachment.remove.0");
  expect(app.count("id:composer.attachment.0")).toBe(0);
  await app.press(image);
  await app.waitFor("id:stream.image.modal");
}
