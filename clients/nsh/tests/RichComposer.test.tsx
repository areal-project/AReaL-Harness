import { expect, open, test } from "nsh/test";

const image = new URL("./paste-test.png", import.meta.url).href;
const code = new URL("./Editor.test.tsx", import.meta.url).href;

test("chat attaches all pasted images and file URLs, then accepts a desktop file drop", async () => {
  const app = await open("./ComposerUIProbe.tsx", { platform: "macos", width: 1120, height: 860 });
  await app.press("id:composer.planApprove.exit");
  const input = "id:composer.input";
  await app.paste(input, { files: [image, image], uris: [code] });
  await app.waitFor("id:composer.attachment.2");
  await app.dropFiles(input, [image, code]);
  await app.waitFor("id:composer.attachment.4");
  expect(app.value(input)).toBe("");
});
