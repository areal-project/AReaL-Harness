import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

const gui = fileURLToPath(new URL("../", import.meta.url));
const { build } = createRequire(join(gui, "packages/client/package.json"))("esbuild");
const { chromium } = createRequire(join(gui, "app/package.json"))("playwright-core");
const { outputFiles } = await build({
  stdin: {
    resolveDir: join(gui, "renderer"),
    loader: "tsx",
    contents: `
import { createRoot } from "react-dom/client";
import { useState } from "react";
import { ApplicationIntlProvider } from "./src/i18n/IntlProvider";
import { setApplicationPreferences } from "./src/settings/applicationPreferences";
import { BrowserSettings } from "./src/settings/BrowserSettings";
import { RuntimePanel } from "./src/host-browser/RuntimePanel";
import { HostBrowserPanel } from "./src/HostBrowserPanel";
import { useWorkspacePreview } from "./src/state/useWorkspacePreview";
import { useWorkspacePanels } from "./src/state/useWorkspacePanels";
import { useBrowserPrefetch } from "./src/host-browser/useBrowserPrefetch";

window.calls = [];
window.opens = [];
window.errors = [];
window.statusData = { phase: "missing", digest:"a".repeat(64), canManage:true, canPrefetch:true,
  bytes: 10485760, received: 5242880, installedVersions: [], operationId: undefined };
const services = {
  browserPrefetchAllowed: true,
  browserRuntime: async (p,t,input) => {
    window.calls.push(input.action);
    if(input.action==="prefetch"||input.action==="install")
      Object.assign(window.statusData,{phase:"installing",operationId:"op",reason:undefined});
    if(input.action==="cancel") Object.assign(window.statusData,{phase:"missing",reason:"cancelled",operationId:undefined});
    return {...window.statusData};
  },
  browserFrames: listener => { window.frame=listener; return () => {window.frame=undefined} },
  preview: async input => {
    if(input.operation==="newPage" || input.operation==="openLink"){
      window.opens.push(input);
      await new Promise(resolve => {window.finish=resolve});
      if(window.unknown) throw Error("UNKNOWN");
      return { workspace:{selectedPageId:"page"} };
    }
    return {browser:null};
  }
};
function Fixture(){
  const [projectId, change] = useState("p");
  const [ready, start] = useState(false);
  const [settings, showSettings] = useState(false);
  const panels=useWorkspacePanels();
  const session={projectId, project:{id:projectId},threadId:"t", restorationOwner:{projectId}};
  const preview=useWorkspacePreview(services,session,panels,e=>window.errors.push(e),!settings);
  useBrowserPrefetch(services,ready,projectId,"t");
  window.controls={start,change,showSettings,link:preview.onLink,open:preview.openBrowser,
    close:panels.hidePanel,restore:()=>panels.selectPanel("preview"),setApplicationPreferences};
  const owner={projectId,threadId:"t"};
  if(settings) return <BrowserSettings prefetchAllowed />;
  if(panels.view.panel==="preview") return <RuntimePanel key={projectId+preview.launch.sequence} {...owner} request={services.browserRuntime} launch={preview.launch} cancel={panels.hidePanel}/>;
  if(panels.view.panel==="browser:page") return <HostBrowserPanel {...owner} services={services} pageId="page" />;
  return <input aria-label="Draft" autoFocus/>;
}
createRoot(document.getElementById("root")).render(<ApplicationIntlProvider><Fixture/></ApplicationIntlProvider>);
`,
  },
  bundle: true,
  jsx: "automatic",
  format: "esm",
  write: false,
  platform: "browser",
  loader: { ".png": "dataurl", ".svg": "dataurl", ".css": "empty", ".woff2": "empty" },
  define: {
    "process.env.NODE_ENV": '"production"',
    "import.meta.env.DEV": "false",
    "import.meta.env.BASE_URL": "'/'",
  },
});
const browser = await chromium.launch({
  executablePath: process.env.AREAL_GUI_TEST_BROWSER || undefined,
});
try {
  const page = await browser.newPage({ viewport: { width: 420, height: 560 } });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const html = await readFile(join(gui, "renderer/dist/index.html"), "utf8");
  const css = await Promise.all(
    [...html.matchAll(/href="\.\/(assets\/[^"]+\.css)"/g)].map((m) =>
      readFile(join(gui, "renderer/dist", m[1]), "utf8"),
    ),
  );
  await page.route("**/*", (route) =>
    route.request().isNavigationRequest()
      ? route.fulfill({ contentType: "text/html", body: '<!doctype html><div id="root"></div>' })
      : route.abort(),
  );
  async function reset() {
    await page.goto("https://fixture.invalid/");
    await page.addStyleTag({ content: css.join("\n") });
    await page.addScriptTag({ type: "module", content: outputFiles[0].text });
    await page.waitForFunction(() => window.controls);
  }
  const label = (text) => page.getByText(text, { exact: false });
  const shot = async (name) => {
    if (process.env.AREAL_BROWSER_UX_SHOTS)
      await page.screenshot({ path: join(process.env.AREAL_BROWSER_UX_SHOTS, name + ".png") });
  };
  await reset();
  assert.deepEqual(await page.evaluate(() => window.calls), []);
  await page.evaluate(() => window.controls.start(true));
  await page.waitForFunction(() => window.calls.includes("prefetch"));
  assert.deepEqual(await page.evaluate(() => window.calls), ["status", "prefetch"]);
  assert.equal(
    await page.getByLabel("Draft").evaluate((el) => document.activeElement === el),
    true,
  );
  await page.evaluate(() => {
    window.statusData.phase = "ready";
    window.controls.change("other");
  });
  await page.evaluate(() => new Promise((resolve) => requestIdleCallback(resolve)));
  assert.equal(
    await page.getByLabel("Draft").evaluate((el) => document.activeElement === el),
    true,
  );
  assert.deepEqual(await page.evaluate(() => [window.opens, window.errors]), [[], []]);
  await reset();
  await page.evaluate(() => window.controls.start(true));
  await page.waitForFunction(() => window.calls.includes("prefetch"));
  const url = "https://fixture.invalid/report?day=2";
  await page.evaluate((url) => window.controls.link(url), url);
  await label("50%").waitFor();
  await shot("progress");
  await page.evaluate(() => (window.statusData.phase = "verified"));
  await label("正在验证").waitFor();
  await page.evaluate(() => (window.statusData.phase = "ready"));
  await label("正在请求授权").waitFor();
  await shot("opening");
  await page.waitForFunction(() => window.finish);
  assert.deepEqual(await page.evaluate(() => window.opens), [
    { operation: "openLink", url, projectId: "p", threadId: "t" },
  ]);
  await page.evaluate(() => window.finish());
  await label("等待首帧").waitFor();
  await page.evaluate(async () => window.frame(await createImageBitmap(new ImageData(2, 2))));
  await label("画面就绪").waitFor();
  assert.equal(await page.evaluate(() => window.opens.length), 1);
  assert.deepEqual(await page.evaluate(() => window.errors), []);
  await shot("frame");
  for (const interruption of ["close", "switch", "cancel", "unknown"]) {
    await reset();
    await page.evaluate((url) => {
      Object.assign(window.statusData, { phase: "installing", operationId: "op" });
      window.controls.link(url);
    }, url);
    await label("50%").waitFor();
    if (interruption === "close") {
      await page.evaluate(() => window.controls.close());
      await page.getByLabel("Draft").waitFor();
      await page.evaluate(() => {
        window.statusData.phase = "ready";
        window.controls.restore();
      });
    } else if (interruption === "switch") {
      await page.evaluate(() => {
        window.statusData.phase = "ready";
        window.controls.change("other");
      });
    } else if (interruption === "cancel") {
      await label("取消安装").click();
      await label("下载并安装").waitFor();
      await page.evaluate(() => (window.statusData.phase = "ready"));
      await label("刷新状态").click();
    } else {
      await page.evaluate(() => {
        window.unknown = true;
        window.statusData.phase = "ready";
      });
      await page.waitForFunction(() => window.finish);
      await page.evaluate(() => window.finish());
      await label("页面操作未确认").waitFor();
      await label("刷新状态").click();
    }
    await label("打开浏览器").waitFor();
    assert.equal(
      await page.evaluate(() => window.opens.length),
      interruption === "unknown" ? 1 : 0,
      interruption,
    );
  }
  await reset();
  await page.evaluate(() => {
    window.statusData.reason = "failed";
    window.controls.open();
  });
  await label("重试下载").waitFor();
  await shot("retry");
  await label("重试下载").click();
  await label("50%").waitFor();
  await page.evaluate(() => window.controls.showSettings(true));
  const toggle = page.getByRole("switch", { name: "自动准备浏览器" });
  await toggle.click();
  await reset();
  await page.evaluate(() => window.controls.showSettings(true));
  assert.equal(await toggle.isChecked(), false);
  await shot("settings");
  await page.evaluate(() => {
    window.controls.start(true);
    window.controls.setApplicationPreferences({ locale: "en" });
  });
  await label("Prepare browser automatically").waitFor();
  await page.evaluate(() => new Promise((resolve) => requestIdleCallback(resolve)));
  assert.deepEqual(await page.evaluate(() => window.calls), []);
  assert.deepEqual(errors, []);
  console.log(
    "Browser runtime UX passed: idle, link, first frame, close, switch, cancel, unknown, retry, preferences",
  );
} finally {
  await browser.close();
}
