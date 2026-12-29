import { expect, test } from "nsh/test";
import { modalHtml, rendererHtml } from "../features/chat/mermaidHtml";
import { MermaidPool, type Diagram, type Raster, type Renderer, type RenderRequest } from "../features/chat/mermaidPool";

const diagram = (source: string): Diagram => ({ source, theme: "light", scale: 2 });
const image = { png: "data:image/png;base64,iVBORw0KGgo=", vector: "data:image/svg+xml;base64,PHN2Zy8+" };
function harness(timeout?: number) {
  const sent: RenderRequest[] = [];
  const mounted: Renderer[] = [];
  const results: (Raster | null)[] = [];
  const pool = new MermaidPool(renderer => {
    if (!renderer) return;
    mounted.push(renderer);
    renderer.ready(request => sent.push(request));
  }, timeout);
  const request = (source: string) => pool.request(diagram(source), result => results.push(result));
  const reply = (result: Partial<Raster> = image) => mounted.at(-1)!.message(JSON.stringify({ id: sent.at(-1)!.id, ...result }));
  return { sent, mounted, pool, results, request, reply };
}

test("Mermaid LRU touches hits and evicts entry 65 by recency, isolating theme and scale", () => {
  const { request, reply, sent, pool } = harness();
  for (let i = 0; i < 64; i++) { request(String(i)); reply(); }
  request("0");
  request("64"); reply();
  request("0");
  expect(sent.length).toBe(65);
  request("1"); reply();
  expect(sent.length).toBe(66);
  pool.request({ ...diagram("0"), theme: "dark" }, () => {}); reply();
  pool.request({ ...diagram("0"), scale: 1 }, () => {}); reply();
  expect(sent.length).toBe(68);
  pool.dispose();
});

test("Mermaid serializes, coalesces, drops cancelled work and rejects stale replies", () => {
  const { sent, request, reply, results, mounted, pool } = harness();
  const cancel = request("a");
  request("a"); cancel?.();
  request("b")?.();
  request("c");
  expect(sent.length).toBe(1);
  reply();
  expect(sent[1].source).toBe("c");
  mounted[0].message(JSON.stringify({ id: sent[0].id, ...image }));
  expect(results.length).toBe(1);
  reply();
  expect(results.length).toBe(2);
  expect(mounted.length).toBe(1);
  pool.dispose();
});

test("Mermaid syntax errors and invalid image URLs fall back without poisoning the next request", () => {
  const { request, reply, results, pool } = harness();
  request("invalid"); request("bad"); request("valid");
  reply({}); reply({ ...image, png: "https://example.invalid/image" }); reply();
  expect(results).toEqual([null, null, image]);
  pool.dispose();
});

test("Mermaid replaces a terminated renderer once, ignores old generation and drains the queue", () => {
  const { request, mounted, results, sent, reply, pool } = harness();
  request("a"); request("b");
  mounted[0].failed("ERR_NSH_WEBVIEW_TERMINATED");
  expect(sent[1].id).toBe(sent[0].id);
  mounted[0].message(JSON.stringify({ id: sent[0].id, ...image }));
  expect(results.length).toBe(0);
  mounted[1].failed("ERR_NSH_WEBVIEW_TERMINATED");
  expect(sent[2].source).toBe("b");
  reply();
  expect(results).toEqual([null, image]);
  pool.dispose();
});

test("Mermaid timeout covers loading and releases the next diagram", async () => {
  let mounts = 0;
  const results: (Raster | null)[] = [];
  const pool = new MermaidPool(renderer => {
    if (renderer && ++mounts === 2) renderer.ready(({ id }) => renderer.message(JSON.stringify({ id, ...image })));
  }, 10);
  pool.request(diagram("a"), result => results.push(result));
  await new Promise<void>(resolve => pool.request(diagram("b"), result => { results.push(result); resolve(); }));
  expect(results).toEqual([null, image]);
  pool.dispose();
});

test("Mermaid rejects excess work and oversized sources, and disposal invalidates replies", () => {
  const { request, results, reply, pool } = harness();
  for (let i = 0; i < 33; i++) request(String(i));
  request("x".repeat(50001));
  expect(results).toEqual([null, null]);
  pool.dispose(); reply();
  expect(results.length).toBe(2);
});

test("Mermaid rejects non-base64 renderer input before embedding it in a script", () => {
  expect(() => rendererHtml('AA");</script>')).toThrow();
  expect(rendererHtml("AA+/=")).toContain('atob("AA+/=")');
});

test("Mermaid escapes script boundaries and Unicode separators in the modal background", () => {
  const html = modalHtml(image.vector, "</script>\u2028\u2029");
  expect(html).toContain('"\\u003c/script>\\u2028\\u2029"');
});

test("Mermaid rejects malformed PNG and SVG payloads without caching them", () => {
  const { request, reply, results, pool } = harness();
  for (const invalid of [
    { png: image.png + "!" },
    { vector: image.vector + "<" },
    { vector: "data:image/svg+xml;base64," },
  ]) {
    request("retry");
    reply({ ...image, ...invalid });
  }
  request("retry");
  reply();
  pool.dispose();
  expect(results).toEqual([null, null, null, image]);
});
