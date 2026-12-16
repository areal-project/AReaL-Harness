import { testBrowserArgs } from "./support/test-browser-args.mts";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { withBrowserCandidate } from "../../../scripts/shared-host-schedule-smoke.mjs";
import { writeFile, readFile } from "node:fs/promises";
import assert from "node:assert/strict";
const gui = fileURLToPath(new URL("../", import.meta.url));
const app = createRequire(join(gui, "app/package.json"));
const { build } = createRequire(join(gui, "packages/client/package.json"))("esbuild");
const { _electron } = app("playwright-core");

const clicked = Promise.withResolvers();
function pickerSite(req, res) {
  if (req.url === "/picker-click") {
    clicked.resolve();
    res.end();
    return true;
  }
  if (!["/picker", "/password"].includes(req.url)) return false;
  res.setHeader("Content-Type", "text/html");
  res.end(`<!doctype html><body style="margin:0">
    <button style="width:160px;height:100px" onclick="fetch('/picker-click')">Search</button>
    <div role="img" aria-label="Logo">Logo</div><textarea role="searchbox"></textarea>
    <input type="search"><input type="hidden"><p>Developer token and password settings</p>
    ${req.url === "/password" ? '<input type="password">' : ""}`);
  return true;
}

export async function electronCandidate({
  root,
  bootstrap,
  grant,
  target,
  origin,
  calls,
  checkNetwork,
  probe,
}) {
  const script = join(root, "candidate.cjs");
  const bundle = join(root, "candidate.js");
  await build({
    stdin: {
      resolveDir: join(gui, "renderer"),
      loader: "tsx",
      contents:
        probe?.contents ??
        `
 import React from "react";
 import {createRoot} from "react-dom/client";
 import {HostBrowser,HostClient} from "@areal/client";
 import {candidatePreview} from "./src/host-browser-preview";
 import {readConversationSelections,conversationSelectionScope} from "./src/conversationSelectionReference";
 import {ApplicationIntlProvider} from "./src/i18n/IntlProvider";
 import {createHostReadServices} from "./src/host-services";
 import {Preview} from "./src/Preview";
 const browser=new HostBrowser({target:window.target,intent:window.approve});
 let services=createHostReadServices(undefined,{browser,origin:"areal-ui://app",bootstrap:window.bootstrap});
 const owner={projectId:window.target.projectId,threadId:window.target.threadId};
 const root=createRoot(document.getElementById("root"));
 window.browser=browser;window.ready=()=>browser.ready;
 window.preview=params=>services.preview({...owner,...params});
 window.mount=pageId=>root.render(pageId?<ApplicationIntlProvider><Preview state={{}} requestPage={window.preview} {...owner} pageId={pageId} services={services}/></ApplicationIntlProvider>:null);
 window.references=()=>readConversationSelections(conversationSelectionScope(owner.projectId,owner.threadId));
 window.interactive=()=>{
   const channel=new HostBrowser({target:window.target,intent:window.approve});
   const client=new HostClient({browserChannel:channel,origin:"areal-ui://app",bootstrap:window.bootstrap,writes:true});
   services=candidatePreview(channel);
   window.ready=()=>channel.ready && channel.interactive;
   window.disconnect=()=>client.close();
   client.retry();
 };
 `,
    },
    bundle: true,
    jsx: "automatic",
    format: "esm",
    platform: "browser",
    target: "chrome143",
    outfile: bundle,
    loader: { ".png": "dataurl", ".svg": "dataurl", ".css": "empty", ".woff2": "empty" },
    define: {
      "process.env.NODE_ENV": '"production"',
      "import.meta.env.DEV": "false",
      "import.meta.env.BASE_URL": "'/'",
    },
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
  const win=new BrowserWindow({width:${probe ? 900 : 720},height:${probe ? 760 : 590},show:false,webPreferences:{sandbox:true,contextIsolation:true,backgroundThrottling:false}});
  await win.loadURL("areal-ui://app/");
 });`,
  );
  const electron = await _electron.launch({
    executablePath: app("electron"),
    args: testBrowserArgs([script]),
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
          "browser.capture",
          "browser.page.command",
          "browser.annotation.command",
          "browser.control.take",
          "browser.control.release",
          "browser.close",
        ].includes(method),
      );
      assert.deepEqual(params.target ?? params.fence.page.target, target);
      await grant({ method, params, commandId });
    });
    await page.evaluate((t) => (window.target = t), target);
    await page.addScriptTag({ path: bundle, type: "module" });
    await page.waitForFunction(() => window.ready?.());
    if (probe) return await probe.run(page);
    const preview = (params) => page.evaluate((p) => window.preview(p), params);
    const opened = await preview({ operation: "openLink", url: origin + "/" });
    const pageId = opened.browser.pageId;
    assert.equal((await preview({ operation: "state" })).browser.pageId, pageId);
    assert.equal((await preview({ operation: "subscribe" })).workspace.selectedPageId, pageId);
    await assert.rejects(preview({ operation: "reload", pageId }));
    await assert.rejects(preview({ operation: "claim", pageId }));
    await page.evaluate((id) => window.mount(id), pageId);
    await page.waitForFunction(() => document.querySelector("canvas")?.width === 800);
    const press = (name) => page.getByRole("button", { name }).click();
    const returnControl = page.getByRole("button", { name: /^(交还控制权|Return control)$/ });
    const openTools = async () => {
      await press(/^(更多操作|More actions)$/);
      await page.getByRole("menuitem", { name: /^(页面工具|Page tools)$/ }).click();
      await returnControl.waitFor();
    };
    await openTools();
    assert.equal((await preview({ operation: "state" })).browser.control, "human");
    await press(/^(关闭详情|Close details)$/);
    const reloaded = await preview({ operation: "reload", pageId });
    assert.equal(reloaded.documentGeneration, 2);
    await assert.rejects(preview({ operation: "devtools", pageId }));
    await page.waitForFunction(() => document.querySelector("canvas")?.width === 800);
    const picker = { name: /^(选择页面元素给 AI|Select elements to edit with AI)$/ };
    await page.getByRole("button", { ...picker, pressed: false }).click();
    await page.getByRole("button", { ...picker, pressed: true }).waitFor();
    const box = await page.locator("canvas").boundingBox();
    assert.ok(box);
    const scale = Math.min(box.width / 800, box.height / 600);
    await page.mouse.click(
      box.x + (box.width - 800 * scale) / 2 + 20 * scale,
      box.y + (box.height - 600 * scale) / 2 + 20 * scale,
    );
    await page.getByRole("button", { ...picker, pressed: false }).waitFor();
    await openTools();
    await press(/选择元素并试改|Select an element and try changes/);
    await page.getByRole("textbox", { name: /试改值|New value/ }).fill("#278abc");
    await press(/^应用$|^Apply$/);
    await press(/^撤销$|^Undo$/);
    await press(/^重做$|^Redo$/);
    await press(/截取试改结果|Capture result/);
    await page.getByText(/已截取|Captured/).waitFor();
    await press(/结束选择|End selection/);
    await page.locator('.browser-resources input[name="value"]').waitFor({ state: "detached" });
    await press(/^(关闭详情|Close details)$/);
    for (const method of ["browser.annotation.command", "browser.annotation.query"])
      assert(calls.includes(method));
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
    const resized = await preview({
      operation: "setViewport",
      pageId,
      viewport: { mode: "device", width: 720, height: 480 },
      scale: 1.5,
    });
    assert.deepEqual(resized.viewport, { width: 720, height: 480, scale: 1.5 });
    await page.waitForFunction(() => document.querySelector("canvas")?.width === 720);
    await assert.rejects(preview({ operation: "back", pageId }));
    await preview({ operation: "navigate", pageId, url: origin + "/b" });
    await preview({ operation: "back", pageId });
    await preview({ operation: "forward", pageId });
    await preview({ operation: "back", pageId });
    await preview({ operation: "navigate", pageId, url: origin + "/branch" });
    await assert.rejects(preview({ operation: "forward", pageId }));
    await preview({ operation: "stop", pageId });
    await preview({ operation: "navigate", pageId, url: origin + "/cross" });
    await checkNetwork();
    await preview({ operation: "back", pageId });
    const tab = await preview({ operation: "newPage" });
    const secondId = tab.browser.pageId;
    assert.notEqual(secondId, pageId);
    assert.deepEqual(
      tab.workspace.pages.map((p) => p.pageId),
      [pageId, secondId],
    );
    await assert.rejects(preview({ operation: "selectPage", pageId: crypto.randomUUID() }));
    assert.equal((await preview({ operation: "selectPage", pageId })).browser.pageId, pageId);
    assert.equal(
      (await preview({ operation: "release", pageId: secondId, userIntent: true })).workspace.pages
        .length,
      1,
    );
    await preview({
      operation: "setViewport",
      pageId,
      viewport: { mode: "device", width: 800, height: 600 },
    });
    await page.waitForFunction(() => document.querySelector("canvas")?.width === 800);
    await openTools();
    await returnControl.click();
    await returnControl.waitFor({ state: "hidden" });
    await page.getByRole("button", { ...picker, disabled: false }).waitFor();
    assert.equal((await preview({ operation: "state" })).browser.control, "agent");
    assert(calls.includes("browser.control.release"));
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

    // 另开协商了桌面交互的连接，覆盖真实混合帧、鼠标回传和选取失败后的输入恢复。
    await page.evaluate(() => window.interactive());
    await page.waitForFunction(() => window.ready());
    const password = await preview({ operation: "openLink", url: origin + "/password" });
    const id = password.browser.pageId;
    await page.evaluate((id) => window.mount(id), id);
    const canvas = page.locator("canvas");
    const clickButton = () => canvas.click({ position: { x: 45, y: 40 } });
    const pickButton = async () => {
      await page.getByRole("button", { ...picker, pressed: false }).click();
      await page.locator(".browser-helper").waitFor();
      await clickButton();
    };
    await page.waitForFunction(() => {
      const canvas = document.querySelector("canvas");
      return (
        canvas?.width > 0 && canvas.width === Math.round(canvas.getBoundingClientRect().width) * 2
      );
    });
    const captures = () => calls.filter((m) => m === "browser.capture").length;
    const before = captures();
    const references = () => page.evaluate(() => window.references());
    const prior = (await references()).length;
    await pickButton();
    await page
      .getByRole("alert")
      .filter({ hasText: /无法截取页面|Couldn't capture the page/ })
      .waitFor();
    assert.equal(await page.getByRole("button", picker).getAttribute("aria-pressed"), "false");
    assert.equal(await page.locator(".browser-helper").count(), 0);
    assert.equal((await references()).length, prior);
    await clickButton();
    await Promise.race([
      clicked.promise,
      page.waitForTimeout(5000).then(() => {
        throw Error("Page did not receive next click");
      }),
    ]);
    assert.equal(captures(), before + 1);
    await preview({ operation: "navigate", pageId: id, url: origin + "/picker" });
    // 导航回执先于新文档的混合帧和地址到达，等到用户能看到新页面再发起截图。
    await page.getByRole("button", { ...picker, disabled: false }).waitFor();
    await page.waitForFunction(() => document.querySelector("canvas")?.width > 0);
    assert.equal((await preview({ operation: "state" })).url, origin + "/picker");
    await assert.rejects(preview({ operation: "captureRegion", pageId: id }));
    await pickButton();
    await page.waitForFunction((n) => window.references().length === n + 1, prior);
    assert.match((await references()).at(-1).text, /\/picker/);
    await openTools();
    await press(/选择元素并试改|Select an element and try changes/);
    await page.getByRole("textbox", { name: /试改值|New value/ }).fill("#278abc");
    await press(/^应用$|^Apply$/);
    await press(/截取试改结果|Capture result/);
    await page.getByText(/已截取|Captured/).waitFor();
    await press(/结束选择|End selection/);
    await page.locator('.browser-resources input[name="value"]').waitFor({ state: "detached" });
    await page.evaluate(() => window.mount(null));
    await canvas.waitFor({ state: "detached" });
    await preview({ operation: "release", pageId: id, userIntent: true });
    await page.evaluate(() => window.disconnect());
  } finally {
    await electron.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await withBrowserCandidate({ electronCandidate, fixture: pickerSite });
}
