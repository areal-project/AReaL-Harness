import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { writeFile, readFile } from "node:fs/promises";
import assert from "node:assert/strict";
const gui = fileURLToPath(new URL("../", import.meta.url));
const app = createRequire(join(gui, "app/package.json"));
const { build } = createRequire(join(gui, "packages/client/package.json"))("esbuild");
const { _electron } = app("playwright-core");

export async function electronCandidate({ root, bootstrap, grant, target, origin, calls }) {
  const script = join(root, "candidate.cjs");
  const bundle = join(root, "candidate.js");
  await build({
    stdin: {
      resolveDir: join(gui, "renderer"),
      loader: "tsx",
      contents: `
 import React from "react";
 import {createRoot} from "react-dom/client";
 import {HostBrowser} from "@areal/client";
 import {ApplicationIntlProvider} from "./src/i18n/IntlProvider";
 import {createHostReadServices} from "./src/host-services";
 import {HostBrowserPanel} from "./src/HostBrowserPanel";
 const browser=new HostBrowser({target:window.target,intent:window.approve});
 const services=createHostReadServices(undefined,{browser,origin:"areal-ui://app",bootstrap:window.bootstrap});
 const owner={projectId:window.target.projectId,threadId:window.target.threadId};
 const root=createRoot(document.getElementById("root"));
 window.ready=()=>browser.ready;
 window.preview=params=>services.preview({...owner,...params});
 window.mount=pageId=>root.render(pageId?<ApplicationIntlProvider><HostBrowserPanel {...owner} pageId={pageId} services={services}/></ApplicationIntlProvider>:null);
 `,
    },
    bundle: true,
    jsx: "automatic",
    platform: "browser",
    target: "chrome143",
    outfile: bundle,
    loader: { ".css": "empty", ".woff2": "empty" },
    define: { "process.env.NODE_ENV": '"production"', "import.meta.env.DEV": "false" },
  });
  const css = (await readFile(join(gui, "renderer/dist/index.html"), "utf8")).match(
    /href="[^"]*assets\/([^"]+\.css)"/,
  )?.[1];
  assert(css);
  await writeFile(
    script,
    `
 const {app,protocol,BrowserWindow}=require("electron");
 const fs=require("node:fs");
 app.setPath("userData",process.env.AREAL_GUI_USER_DATA);
 protocol.registerSchemesAsPrivileged([{scheme:"areal-ui",privileges:{secure:true,standard:true,supportFetchAPI:true}}]);
 app.whenReady().then(async()=>{
  protocol.handle("areal-ui",request=>{
    if(request.url==="areal-ui://app/style.css")return new Response(fs.readFileSync(${JSON.stringify(join(gui, "renderer/dist/assets", css))}),{headers:{"Content-Type":"text/css"}});
    return new Response('<!doctype html><link rel="stylesheet" href="/style.css"><div id="root" style="height:100vh"></div>',{headers:{"Content-Type":"text/html"}});
  });
  const win=new BrowserWindow({width:720,height:590,show:false,webPreferences:{sandbox:true,contextIsolation:true,backgroundThrottling:false}});
  await win.loadURL("areal-ui://app/");
 });`,
  );
  const electron = await _electron.launch({
    executablePath: app("electron"),
    args: [script],
    env: {
      ...process.env,
      AREAL_GUI_USER_DATA: root,
      AREAL_CORE_HOME: root,
      AREAL_HARNESS_HOME: root,
      AREAL_HARNESS_SERVICE_HOME: root,
    },
  });
  try {
    const page = await electron.firstWindow();
    page.setDefaultTimeout(12000);
    page.on("pageerror", (e) => console.error(e.name, e.message.slice(0, 120)));
    await page.waitForURL("areal-ui://app/");
    await page.exposeFunction("bootstrap", bootstrap);
    await page.exposeFunction("approve", async (method, params, commandId) => {
      assert(
        [
          "browser.session.open",
          "browser.control.take",
          "browser.control.release",
          "browser.close",
        ].includes(method),
      );
      assert.deepEqual(params.target ?? params.fence.page.target, target);
      await grant({ method, params, commandId });
    });
    await page.evaluate((t) => (window.target = t), target);
    await page.addScriptTag({ path: bundle });
    await page.waitForFunction(() => window.ready?.());
    const preview = (params) => page.evaluate((p) => window.preview(p), params);
    const opened = await preview({ operation: "openLink", url: origin + "/" });
    const pageId = opened.browser.pageId;
    assert.equal((await preview({ operation: "state" })).browser.pageId, pageId);
    assert.equal((await preview({ operation: "subscribe" })).workspace.selectedPageId, pageId);
    await assert.rejects(preview({ operation: "reload", pageId }));
    await assert.rejects(preview({ operation: "claim", pageId }));
    await page.evaluate((id) => window.mount(id), pageId);
    await page.waitForFunction(() => document.querySelector("canvas")?.width === 800);
    const button = page.getByRole("button").first();
    await button.click();
    await page.waitForFunction(() => /交还|Return control/.test(document.body.innerText));
    const { captureId, mediaRef } = await preview({ operation: "captureRegion", pageId });
    assert.match(mediaRef, /^areal:\/\/blob\//);
    const pick = await preview({ operation: "selectElement", pageId, captureId, x: 20, y: 20 });
    const selection = { pageId, captureId, elementId: pick.elementId };
    assert((await preview({ ...selection, operation: "checkElement" })).valid);
    await preview({ ...selection, operation: "cancelElementSelection" });
    assert.equal((await preview({ ...selection, operation: "checkElement" })).valid, false);
    const second = await preview({ operation: "selectElement", pageId, captureId, x: 20, y: 20 });
    const element = await preview({
      ...selection,
      elementId: second.elementId,
      operation: "captureElement",
    });
    assert.deepEqual([element.width, element.height], [100, 80]);
    await button.click();
    await page.waitForFunction(() => /接管|Take control/.test(document.body.innerText));
    await page.waitForFunction(() => document.querySelector("canvas").width === 800);
    await page.screenshot({ path: join(root, "candidate.png") });
    await page.evaluate(() => window.mount(null));
    await page.locator("canvas").waitFor({ state: "detached" });
    await page.waitForTimeout(350);
    const count = () => calls.filter((m) => m === "frame").length;
    const hidden = count();
    await page.waitForTimeout(650);
    assert.equal(count(), hidden);
    await preview({ operation: "unsubscribe" });
    await preview({ operation: "release", pageId, userIntent: true });
    assert.equal(calls.at(-1), "browser.close");
    const blank = await preview({ operation: "newPage" });
    await preview({ operation: "release", pageId: blank.browser.pageId, userIntent: true });
  } finally {
    await electron.close();
  }
}
