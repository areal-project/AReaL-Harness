import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite-plus";

const gui = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const root = resolve(gui, "../..");
const evidence = join(root, ".scratch/execution-trace", `ui-${Date.now()}`);
await mkdir(evidence, { recursive: true });
const require = createRequire(join(gui, "app/package.json"));
const { chromium } = require("playwright-core");
const fixture = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { ModelTrajectoryPane } from '/src/ModelTrajectoryPane.tsx';
import { ApplicationIntlProvider } from '/src/i18n/IntlProvider.tsx';
import { TooltipProvider } from '/src/components/ui/tooltip.tsx';
import '/src/styles.css'; import '/src/workbench.css';
const now=Date.now();
const item=(id,text)=>({id,type:'agentMessage',text});
const tool=(id,callId,tool,args={})=>({id,type:'dynamicToolCall',callId,tool,arguments:args,status:'completed',success:true,contentItems:[{type:'text',text:'summary'}]});
const turn=(id,status,items,extra={})=>({id,status,items,...extra});
const rootTurn=turn('recent','completed',[item('empty-shell',''),tool('spawn','call-spawn','agent_spawn'),{...tool('raw','call-raw','exec_command'),execution:{resultSnapshot:{uri:'fixture://raw'}}}],{durationMs:42000,trace:{startedAtMs:now-50000,queueDurationMs:1200,activities:[{id:'failure',kind:'model',label:'failed attempt',status:'failed',durationMs:12000,startedAtMs:now-50000,error:'retry error'},{id:'retry',kind:'retryWait',label:'retry',status:'completed',durationMs:1000,startedAtMs:now-38000}]}});
const partialFallbackTurn=turn('partial-tail','completed',[{id:'u-tail',type:'userMessage',content:[{type:'text',text:'partial-tail-must-not-flash'}]},item('empty-tail-1',''),{id:'hd-1',type:'historyDeferred',originalType:'dynamicToolCall'},item('empty-tail-2',''),{id:'hd-2',type:'historyDeferred',originalType:'dynamicToolCall'}],{durationMs:60000});
const old=turn('old','interrupted',[item('old-message','ancient-needle')],{interruption:'userPause',error:{message:'raw message',outcome:{class:'interrupted',source:'core',code:'HARNESS_INTERRUPTED',details:{reason:'stop_requested'}}},trace:{startedAtMs:now-86400000,activities:[{id:'stale',kind:'model',label:'stale model',status:'running',startedAtMs:now-86400000},{id:'cancelled-activity',kind:'model',label:'stopped model',status:'cancelled',startedAtMs:now-86400000}]}});
const child=turn('child-turn','completed',[tool('nested-spawn','nested-call','agent_spawn')],{durationMs:22000});
const nested=turn('nested-turn','completed',[item('nested-message','nested evidence')],{durationMs:3000});
const worker=turn('worker-turn','completed',[item('worker-message','isolated worker evidence')],{durationMs:5000});
const rec=(turn)=>turn.items.map(item=>({sourceTurnId:turn.id,sourceItemId:item.id,turn:{...turn,items:undefined},item}));
const execution=(executionId,title,turnId,requestId)=>({executionId,title,status:'completed',settled:true,owner:{turnId},requestId});
const calls=[];
function response(threadId,turns,executions=[],sources=[]){return {threadId,title:threadId,page:{data:turns.flatMap(rec),nextCursor:null,complete:true},activeTurn:null,sources,executions:{data:executions,nextOffset:null},queue:null,readAtMs:Date.now()};}
let releaseInitial;
let releaseRecovery;
let failRoot=true;
let rootAttempts=0;
const initialGate=new Promise((resolve)=>{releaseInitial=resolve;});
const recoveryGate=new Promise((resolve)=>{releaseRecovery=resolve;});
const action=async(name,p)=>{calls.push({name,...p}); if(name==='manage'&&!p.cursor&&!p.executionId){rootAttempts+=1; if(rootAttempts===1) await initialGate; if(failRoot){const err=new Error('RESOURCE_UNAVAILABLE'); err.code='RESOURCE_UNAVAILABLE'; throw err;} if(rootAttempts===2) await recoveryGate;} if(name==='media') return {bytes:Array.from(new TextEncoder().encode('first line\\nraw unique needle\\nlast line'))}; if(name!=='manage') return {}; if(p.executionId==='child') return response('child-thread',[child],[execution('nested','Nested agent','child-turn','nested-call')]); if(p.executionId==='nested') return response('nested-thread',[nested]); if(p.executionId==='worker') return response('worker-thread',[worker],[],[{threadId:'worker-thread',title:'Worker'}]); if(p.cursor==='older') return response('root',[old]); const value=response('root',[rootTurn],[execution('child','Child agent','recent','call-spawn'),execution('worker','Isolated worker','recent','missing-call')]); value.page.nextCursor='older'; value.page.complete=false; return value;};
window.traceFixture={calls,releaseInitial,releaseRecovery,enableRecovery:()=>{failRoot=false;}};
createRoot(document.getElementById('root')).render(React.createElement(ApplicationIntlProvider,null,React.createElement(TooltipProvider,null,React.createElement(ModelTrajectoryPane,{thread:{id:'root',turns:[partialFallbackTurn]},title:'Trace fixture',projectId:'project',action,refresh:async()=>{},onClose:()=>{}}))));
`;
const vite = await createServer({
  root: join(gui, "renderer"),
  configFile: join(gui, "renderer/vite.config.ts"),
  mode: "design-system",
  server: { host: "127.0.0.1", port: 0 },
  plugins: [
    {
      name: "trace-fixture",
      resolveId(id) {
        if (id === "/__trace-fixture.js") return "\0trace-fixture";
      },
      load(id) {
        if (id === "\0trace-fixture") return fixture;
      },
      configureServer(server) {
        server.middlewares.use(async (req, res, next) => {
          if (req.url === "/__trace.html") {
            res.setHeader("Content-Type", "text/html");
            res.end(
              await server.transformIndexHtml(
                "/__trace.html",
                '<html><body style="margin:0"><div id="root"></div><script type="module" src="/__trace-fixture.js"></script></body></html>',
              ),
            );
            return;
          }
          next();
        });
      },
    },
  ],
});
let browser;
const report = {
  passed: false,
  boundary:
    "React pane in isolated headless Chrome with synthetic action responses; no Core, Electron, persistence, package, or physical input",
  revision: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
  checks: [],
  errors: [],
};
try {
  await vite.listen();
  browser = await chromium.launch({
    executablePath:
      process.env.AREAL_CHROMIUM_BIN ||
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    headless: true,
  });
  const context = await browser.newContext({
    viewport: { width: 420, height: 800 },
    permissions: ["clipboard-read", "clipboard-write"],
  });
  const page = await context.newPage();
  page.on("pageerror", (e) => report.errors.push(e.message));
  await page.goto(`http://127.0.0.1:${vite.httpServer.address().port}/__trace.html`);
  await page.getByText("正在读取完整历史与子代理…", { exact: true }).waitFor();
  assert.equal(await page.locator('[data-trajectory-turn="partial-tail"]').count(), 0);
  assert.equal(await page.locator('[data-kind="assistant"]').count(), 0);
  await page.evaluate(() => window.traceFixture.releaseInitial());
  await page.getByText("要打开的内容已不存在，或暂时打不开。", { exact: true }).waitFor();
  await page.locator('[data-trajectory-turn="partial-tail"]').waitFor();
  const callsAfterFailure = await page.evaluate(() => window.traceFixture.calls.length);
  await page.waitForTimeout(2600);
  assert.equal(
    await page.evaluate(() => window.traceFixture.calls.length),
    callsAfterFailure,
    "failed executionTrace read must not keep polling every 2s",
  );
  assert.equal(await page.getByText("正在读取完整历史与子代理…", { exact: true }).count(), 0);
  await page.evaluate(() => window.traceFixture.enableRecovery());
  await page.getByRole("button", { name: "刷新轨迹" }).click();
  await page.waitForTimeout(150);
  assert.equal(await page.locator('[data-trajectory-turn="partial-tail"]').count(), 1);
  assert.equal(await page.getByText("正在读取完整历史与子代理…", { exact: true }).count(), 0);
  await page.evaluate(() => window.traceFixture.releaseRecovery());
  await page.locator('[data-trajectory-turn="recent"]').waitFor();
  await page.locator('[data-trajectory-turn="old"]').waitFor();
  report.checks.push("failed trace read stops polling and manual retry recovers without flashing");
  assert.equal(
    await page
      .locator('[data-trajectory-turn="recent"] [data-kind="assistant"] .trajectory-content-text')
      .filter({ hasText: /^—$/ })
      .count(),
    0,
  );
  report.checks.push("initial loading avoids flashing partial turns or blank assistant rows");
  const interrupted = page.locator('[data-trajectory-turn="old"]');
  await interrupted.getByText("本轮已停止。", { exact: true }).waitFor();
  await interrupted.getByText("异常 0", { exact: true }).waitFor();
  assert.equal(await interrupted.getByRole("alert").count(), 0);
  report.checks.push("typed stop receipt stays inspectable without a failure alert");
  assert.ok(
    (await page.evaluate(() => window.traceFixture.calls)).some((c) => c.cursor === "older"),
  );
  report.checks.push("pagination");
  await page.locator('[data-execution-id="child"] button').first().click();
  await page.locator('[data-execution-id="nested"] button').first().click();
  await page.getByText("nested evidence").first().waitFor({ state: "attached" });
  await page.locator('[data-execution-id="worker"] button').first().click();
  await page.getByText("isolated worker evidence").first().waitFor({ state: "attached" });
  report.checks.push("nested and isolated worker");
  const search = page.getByRole("searchbox", { name: "搜索轨迹内容" });
  await search.fill("ancient-needle");
  await page.locator('[data-entry-id*="old-message"]').first().waitFor();
  await page.locator('[data-entry-id*="old-message"] [data-trajectory-row-trigger="true"]').click();
  await page.getByRole("complementary", { name: "记录详情检查器" }).waitFor();
  await page.getByRole("button", { name: "关闭详情" }).click();
  report.checks.push("search and locate older history");
  await search.fill("");
  await page.getByRole("button", { name: "筛选" }).click();
  await page.getByRole("combobox", { name: "轨迹状态筛选" }).click();
  await page.getByRole("option", { name: "发生过异常", exact: true }).click();
  await page
    .getByRole("button", { name: /failed attempt/ })
    .first()
    .waitFor();
  await page.getByRole("combobox", { name: "轨迹状态筛选" }).click();
  await page.getByRole("option", { name: "耗时较长", exact: true }).click();
  await page.getByRole("combobox", { name: "耗时阈值" }).click();
  await page.getByRole("option", { name: "10 秒", exact: true }).click();
  await page
    .getByRole("button", { name: /failed attempt/ })
    .first()
    .waitFor();
  report.checks.push("exception and threshold filters");
  await page.getByRole("combobox", { name: "轨迹状态筛选" }).click();
  await page.getByRole("option", { name: "全部", exact: true }).click();
  const rawRow = page.locator('[data-entry-id$="raw:call"]').first();
  await rawRow.locator('[data-trajectory-row-trigger="true"]').click();
  const inspector = page.getByRole("complementary", { name: "记录详情检查器" });
  await inspector.waitFor();
  await inspector.getByRole("tab", { name: "结果" }).click();
  await inspector.getByRole("button", { name: "查看原始结果" }).click();
  await inspector.getByLabel("搜索原始结果").fill("unique needle");
  await inspector.getByText("raw unique needle").waitFor();
  await inspector.getByRole("button", { name: "关闭详情" }).click();
  report.checks.push("raw result read and search in inspector");
  // DeepSeek-style timeline, folding, and split-inspector interactions
  const durationBtn = page.getByRole("button", { name: "耗时", exact: true });
  await durationBtn.click();
  assert.equal(await durationBtn.getAttribute("aria-pressed"), "true");
  await durationBtn.click();
  assert.equal(await durationBtn.getAttribute("aria-pressed"), "false");
  const turnsToggle = page.getByRole("button", { name: "轮次", exact: true });
  await turnsToggle.click();
  assert.equal(await turnsToggle.getAttribute("aria-pressed"), "true");
  await page.locator('[data-collapsed-kind="turn"]').first().waitFor();
  await turnsToggle.click();
  assert.equal(await turnsToggle.getAttribute("aria-pressed"), "false");
  const callsToggle = page.getByRole("button", { name: "调用", exact: true });
  await callsToggle.click();
  assert.equal(await callsToggle.getAttribute("aria-pressed"), "true");
  await page.locator('[data-collapsed-kind="assistant"]').first().waitFor();
  await callsToggle.click();
  assert.equal(await callsToggle.getAttribute("aria-pressed"), "false");
  await page.locator("[data-timeline-record-id]").first().click();
  await inspector.waitFor();
  await inspector.getByRole("button", { name: "关闭详情" }).click();
  report.checks.push(
    "timeline mode toggle, turn/call folding, and timeline-to-inspector selection",
  );
  for (const [name, scope] of [
    ["复制本轮轨迹（含子代理）", "turnIncludingSubagents"],
    ["复制当前会话全部轨迹", "conversationIncludingSubagents"],
    ["复制筛选结果", "filtered"],
  ]) {
    const button =
      scope === "turnIncludingSubagents"
        ? page
            .locator('[data-trajectory-turn="recent"]')
            .getByRole("button", { name, exact: true })
            .first()
        : page.getByRole("button", { name, exact: true }).first();
    await button.click();
    const copied = JSON.parse(await page.evaluate(() => navigator.clipboard.readText()));
    assert.equal(copied.scope, scope);
    if (scope === "turnIncludingSubagents")
      assert.ok(copied.children.some((child) => child.execution.executionId === "child"));
    if (scope === "conversationIncludingSubagents")
      assert.equal(
        copied.turns.find((turn) => turn.id === "old")?.error?.outcome?.details?.reason,
        "stop_requested",
      );
    if (scope === "filtered") assert.ok(Array.isArray(copied.records) && copied.coverage);
  }
  report.checks.push("three clipboard scopes");
  const childButton = page.locator('[data-execution-id="child"] button').first();
  assert.equal(await childButton.getAttribute("aria-expanded"), "true");
  const scroll = page.locator(".trajectory-scroll");
  await scroll.evaluate((e) => (e.scrollTop = 100));
  const before = await scroll.evaluate((e) => e.scrollTop);
  await page.getByRole("button", { name: "刷新轨迹" }).click();
  await page.waitForTimeout(500);
  assert.equal(await childButton.getAttribute("aria-expanded"), "true");
  assert.ok(Math.abs((await scroll.evaluate((e) => e.scrollTop)) - before) < 5);
  const stale = page.locator('[data-trajectory-turn="old"]');
  const beforeText = await stale.innerText();
  await page.waitForTimeout(1200);
  assert.equal(await stale.innerText(), beforeText);
  report.checks.push("refresh preserves expansion and scroll; interrupted timing remains stable");
  await search.focus();
  await page.keyboard.press("Control+f");
  assert.equal(await search.evaluate((e) => document.activeElement === e), true);
  report.checks.push("narrow viewport keyboard focus");
  await page.screenshot({ path: join(evidence, "narrow.png"), fullPage: true });
  // Capture wide split-inspector screenshots in both light and dark themes for visual review
  await page.setViewportSize({ width: 1120, height: 760 });
  await page.getByRole("button", { name: "筛选", exact: true }).click();
  await rawRow.locator('[data-trajectory-row-trigger="true"]').click();
  await inspector.waitFor();
  await page.screenshot({ path: join(evidence, "wide-light.png") });
  await page.evaluate(() => document.documentElement.classList.add("dark", "theme-areal-dark"));
  await page.waitForTimeout(100);
  await page.screenshot({ path: join(evidence, "wide-dark.png") });
  assert.deepEqual(report.errors, []);
  report.passed = true;
} catch (error) {
  report.errors.push(String(error));
  throw error;
} finally {
  await browser?.close();
  await vite.close();
  await writeFile(join(evidence, "report.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ evidence, ...report }));
}
