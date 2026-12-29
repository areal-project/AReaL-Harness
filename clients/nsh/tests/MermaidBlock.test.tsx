import { expect, open, test } from "nsh/test";
import { modalHtml, rendererHtml } from "../features/chat/mermaidHtml";
import { offlineWebView } from "../features/chat/MermaidProvider";

const probe = () => open("./MermaidProbe.tsx", { platform: "macos", colorScheme: "light", width: 940, height: 700 });

test("Mermaid uses offline incognito documents and a packaged script with no external script URL", async () => {
  expect(offlineWebView.incognito).toBe(true);
  expect(offlineWebView.allowNavigation).toEqual([]);
  for (const html of [rendererHtml(""), modalHtml("data:image/svg+xml;base64,PHN2Zy8+", "transparent")]) {
    expect(html.includes("default-src 'none'")).toBe(true);
    expect(/<script[^>]+src\s*=|https?:\/\//i.test(html)).toBe(false);
  }
  const app = await probe();
  await app.waitFor("offline");
});

test("Mermaid transcript suppresses streaming, renders on status-only settlement and uses the theme cache", async () => {
  const app = await probe();
  await app.waitFor("id:mermaid.preview");
  await app.press("id:chunk");
  expect(app.texts()).toContain("requests=0");
  await app.press("id:settle");
  await app.waitFor("id:mermaid.image");
  expect(app.texts()).toContain("requests=1");
  await app.press("id:mermaid.code");
  await app.waitFor("id:mermaid.source");
  await app.press("id:mermaid.diagram");
  await app.waitFor("id:mermaid.image");
  expect(app.count("id:mermaid.viewer")).toBe(0);
  await app.setColorScheme("dark");
  await app.waitFor("requests=2");
  await app.setColorScheme("light");
  expect(app.texts()).toContain("requests=2");
});

test("Mermaid requires written feedback and dismisses the expanded viewer on Escape and Close", async () => {
  const app = await probe();
  await app.press("id:settle");
  await app.waitFor("id:mermaid.image");
  await app.press("id:mermaid.copy");
  await app.waitFor("Copy failed");
  expect(app.texts()).toContain("graph LR; A-->B");
  await app.press("id:mermaid.copy");
  await app.waitFor("Copied");
  await app.press("id:mermaid.preview");
  await app.waitFor("id:mermaid.viewer");
  await app.press("id:mermaid.reset");
  expect(app.count("id:mermaid.viewer")).toBe(1);
  await app.keyboard.press("escape");
  expect(app.count("id:mermaid.viewer")).toBe(0);
  await app.press("id:mermaid.expand");
  await app.press("id:mermaid.modal.copy");
  await app.press("id:mermaid.close");
  expect(app.count("id:mermaid.modal")).toBe(0);
});

test("Mermaid render failure leaves readable selectable source in the real transcript", async () => {
  const app = await probe();
  await app.press("id:invalid");
  await app.waitFor("id:mermaid.error");
  expect(app.count("id:mermaid.source")).toBe(1);
  expect(app.count("id:mermaid.image")).toBe(0);
});
