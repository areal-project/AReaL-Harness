import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const escapeHtml = (text) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** 将多张截图按 contact-sheet-review 规范合成带编号标签的总览 PNG。 */
export async function buildContactSheet(context, { outDir, filename, title, cols = 2, items }) {
  const page = await context.newPage();
  try {
    await page.setViewportSize({ width: cols * 660 + 48, height: 1000 });
    const cardsHtml = await Promise.all(
      items.map(async (item, idx) => {
        const b64 = (await readFile(item.path)).toString("base64");
        return `
        <div class="card">
          <div class="meta"><span class="idx">#${String(idx + 1).padStart(2, "0")}</span> ${escapeHtml(item.caption)}</div>
          <div class="img-wrap"><img src="data:image/png;base64,${b64}" /></div>
        </div>
      `;
      }),
    );
    await page.setContent(`<!doctype html><html><head><style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { background: #14161a; color: #e8eaed; font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif; padding: 20px; }
    h1 { font-size: 18px; font-weight: 600; margin-bottom: 14px; color: #fff; }
    .grid { display: grid; grid-template-columns: repeat(${cols}, 640px); gap: 16px; }
    .card { background: #1e2128; border: 1px solid #303642; border-radius: 8px; overflow: hidden; display: flex; flex-direction: column; }
    .meta { padding: 8px 12px; font-size: 13px; font-weight: 500; background: #262a34; border-bottom: 1px solid #303642; color: #d6dce6; }
    .idx { display: inline-block; background: #3a83f7; color: #fff; padding: 1px 6px; border-radius: 4px; margin-right: 6px; font-family: ui-monospace, monospace; font-size: 12px; }
    .img-wrap { padding: 8px; background: #0f1115; display: flex; align-items: center; justify-content: center; }
    img { max-width: 100%; max-height: 440px; width: auto; height: auto; display: block; border: 1px solid #2b303a; }
  </style></head><body><h1>${escapeHtml(title)}</h1><div class="grid">${cardsHtml.join("")}</div></body></html>`);
    await page.evaluate(() => Promise.all([...document.images].map((image) => image.decode())));
    const fullHeight = await page.evaluate(() => document.body.scrollHeight);
    await page.setViewportSize({ width: cols * 660 + 48, height: Math.min(fullHeight + 20, 4800) });
    const outPath = join(outDir, filename);
    await page.screenshot({ path: outPath, fullPage: true });
    return outPath;
  } finally {
    await page.close();
  }
}

// 不在被测页加载外部资源，也不复用被测页面的路由或时钟。
const previous = new WeakMap();
export async function emitLayoutEvidence(page, region, label, violations, directory) {
  const requested = process.env.AREAL_LAYOUT_CONTACT_SHEET === "1";
  if (!violations.length && !requested) return;
  const parent =
    directory ??
    (process.env.AREAL_JOURNEY_REPORT ? dirname(process.env.AREAL_JOURNEY_REPORT) : tmpdir());
  await mkdir(parent, { recursive: true });
  const outDir = await mkdtemp(join(parent, "layout-"));
  const rules = [...new Set(violations.map((v) => v.rule))];
  const current = {
    path: join(outDir, "region.png"),
    caption: label + " · " + (rules.join(", ") || "PASS"),
  };
  const box = await region.boundingBox();
  const clip = box && box.width > 0 && box.height > 0 ? box : undefined;
  await page.screenshot({ path: current.path, clip });
  const overview = { path: join(outDir, "viewport.png"), caption: label + " · viewport" };
  const before = previous.get(page);
  if (!before) await page.screenshot({ path: overview.path });
  if (requested) previous.set(page, current);
  const items = [before ?? overview, current];
  const source = page.context();
  const browser = source.browser();
  const context = browser ? await browser.newContext() : source;
  try {
    await buildContactSheet(context, {
      outDir,
      filename: "contact-sheet.png",
      title: "Layout · " + label,
      items,
    });
  } finally {
    if (context !== source) await context.close();
  }
  const path = join(outDir, "report.json");
  await writeFile(
    path,
    JSON.stringify({ label, violations, rules, contactSheetFile: "contact-sheet.png" }, null, 2) +
      "\n",
  );
  console.error("Layout evidence:", path);
  return path;
}

// ux-verifier --journey 入口。相对路径方便下载 CI 证据后离线复核。
export async function createJourney({ report = process.env.AREAL_LAYOUT_REPORT } = {}) {
  const manifestPath = resolve(report);
  const { label, violations, rules } = JSON.parse(await readFile(manifestPath, "utf8"));
  return {
    name: "layout-physics",
    scenarios: [
      {
        id: label,
        run: () => ({
          contactSheet: {
            contactSheetPath: join(dirname(manifestPath), "contact-sheet.png"),
            manifestPath,
          },
          oracles: [
            {
              oracle: "layout-physics",
              passed: !violations.length,
              violations: violations.map((v) => v.rule + " " + v.selector),
              metrics: { rules, count: violations.length },
            },
          ],
        }),
      },
    ],
  };
}
