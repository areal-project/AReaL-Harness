import { emitLayoutEvidence } from "./support/contact-sheet.mjs";
import {
  assertLayoutPhysics,
  inspectLayoutPhysics,
  inspectStripPhysics,
} from "./support/layout-physics.mjs";
import { applyDirtyEnvironment, FONT_SIZES, STRESS_LABELS } from "./support/dirty-env-fixtures.mjs";
import { launchTestChromium } from "./support/test-browser-launch.mjs";
import assert from "node:assert/strict";
import { openMigrationPreview } from "./conversation-native.mjs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

const gui = fileURLToPath(new URL("../", import.meta.url));
const { build } = createRequire(join(gui, "packages/client/package.json"))("esbuild");
const { outputFiles } = await build({
  stdin: {
    resolveDir: join(gui, "renderer"),
    loader: "tsx",
    contents: `
import { createRoot } from "react-dom/client";
import { useState, useMemo } from "react";
import { HostBrowser } from "../packages/client/src/browser";
import { candidatePreview } from "./src/host-browser-preview";
import { ApplicationIntlProvider } from "./src/i18n/IntlProvider";
import { setApplicationPreferences } from "./src/settings/applicationPreferences";
import { BrowserSettings } from "./src/settings/BrowserSettings";
import { RuntimePanel } from "./src/host-browser/RuntimePanel";
import { HostBrowserPanel } from "./src/HostBrowserPanel";
import { useWorkspacePreview } from "./src/state/useWorkspacePreview";
import { useWorkspacePanels } from "./src/state/useWorkspacePanels";
import { SidePane } from "./src/app-shell/SidePane";
import { readConversationSelections, conversationSelectionScope } from "./src/conversationSelectionReference";
import { useBrowserPrefetch } from "./src/host-browser/useBrowserPrefetch";
import {
  clearRendererErrorRecords,
  getRendererErrorRecords,
} from "./src/resilience/rendererErrorBuffer";

window.calls = [];
window.opens = [];
window.navigations = [];
window.errors = [];
window.previewListeners = new Set();
window.getDiagnostics = getRendererErrorRecords;
window.clearDiagnostics = clearRendererErrorRecords;
window.statusData = { phase: "missing", digest:"a".repeat(64), canManage:true, canPrefetch:true,
  bytes: 10485760, received: 5242880, installedVersions: [], operationId: undefined };
const services = {
  browserPrefetchAllowed: true,
  browserRuntime: async (p,t,input) => {
    window.calls.push(input.action);
    if (input.action === "status" && window.deferStatus)
      await new Promise(resolve => { window.resumeStatus = resolve; });
    if(input.action==="prefetch"||input.action==="install")
      Object.assign(window.statusData,{phase:"installing",operationId:"op",reason:undefined});
    if(input.action==="cancel") Object.assign(window.statusData,{phase:"missing",reason:"cancelled",operationId:undefined});
    window.returnedPhase = window.statusData.phase;
    return {...window.statusData};
  },
  browserFrames: listener => { window.frame=listener; return () => {window.frame=undefined} },
  onPreviewEvent: listener => {
    window.previewListeners.add(listener);
    return () => window.previewListeners.delete(listener);
  },
  preview: async input => {
    if (input.operation === "state" && input.reconcile && window.deferState)
      await new Promise(resolve => { window.resumeState = resolve; });
    if (input.operation === "state" && window.priorPages)
      return {workspace:{workspaceId:"ws-fixture",selectedPageId:window.priorPages.at(-1),
        pages:window.priorPages.map(pageId=>({pageId}))}};
    if (input.operation === "show" && window.failShow) throw Error("UNKNOWN");
    if (window.shown && ["state", "show", "back", "forward", "reload"].includes(input.operation))
      return window.shown;
    if(input.operation==="subscribe" && window.blockSubscribe){
      await new Promise(() => {});
    }
    if(input.operation==="newPage" || input.operation==="openLink"){
      if(window.openingInFlight) throw Error("Page already opening");
      window.openingInFlight = true;
      window.opens.push(input);
      try {
        await new Promise(resolve => {window.finish=resolve});
        if(window.unknown) throw Error("UNKNOWN");
        return { workspace:{workspaceId:"ws-fixture", selectedPageId:"page", sequence:1}, browser:{pageId:"page"} };
      } finally {
        window.openingInFlight = false;
      }
    }
    if(input.operation==="show") return {phase:"ready",browser:{pageId:"page"},workspace:{workspaceId:"ws-fixture",selectedPageId:"page"}};
    if(input.operation==="navigate"){
      window.navigations.push(input);
      return {workspace:{workspaceId:"ws-fixture",selectedPageId:"page",sequence:2},browser:{pageId:"page"}};
    }
    if(input.operation==="state" && window.opens.length > 0 && window.stateWorkspaceAfterNewPage){
      return { workspace:{workspaceId:"ws-fixture", selectedPageId:"page", sequence:1}, browser:{pageId:"page"} };
    }
    return {browser:null};
  }
};
function Fixture(){
  const [projectId, change] = useState("p");
  const [threadId, switchThread] = useState("t");
  const [ready, start] = useState(false);
  const [settings, showSettings] = useState(false);
  const [restorationTick, setRestorationTick] = useState(0);
  const [requestVersion, setRequestVersion] = useState(0);
  const panels=useWorkspacePanels();
  const session={projectId, project:{id:projectId},threadId, restorationOwner:{projectId, tick: restorationTick}};
  const preview=useWorkspacePreview(services,session,panels,e=>window.errors.push(e),!settings);
  useBrowserPrefetch(services,ready,projectId,"t");
  const runtimeRequest = requestVersion === 0
    ? services.browserRuntime
    : (p, t, input) => services.browserRuntime(p, t, input);
  window.controls={start,change,switchThread,showSettings,link:preview.onLink,open:preview.openBrowser,
    bumpRestoration:()=>setRestorationTick(v=>v+1),
    swapRequest:()=>setRequestVersion(v=>v+1),
    close:panels.hidePanel,restore:()=>panels.selectPanel("preview"),setApplicationPreferences};
  const owner={projectId,threadId};
  if(settings) return <BrowserSettings prefetchAllowed />;
  if(panels.view.panel==="preview") return <RuntimePanel key={projectId+threadId+preview.launch.sequence} {...owner} request={runtimeRequest} launch={preview.launch} cancel={panels.hidePanel} slowDiagnosticMs={window.slowDiagnosticMs} slowOpenMs={window.slowOpenMs}/>;
  if(panels.view.panel==="browser:page") return <HostBrowserPanel {...owner} services={services} pageId="page" initialAddress={preview.launch.addressFor("page")} />;
  return <input aria-label="Draft" autoFocus/>;
}
function Panel(){
  const [surface,setSurface]=useState("browser");
  const [tool,selectTool]=useState("");
  const [multi,setMulti]=useState(false);
  const [tabCount,setTabCount]=useState(0);
  const [mode,setMode]=useState("page");
  const [layout,setLayout]=useState("split");
  const owner={projectId:"p",threadId:"t",pageId:"page"};
  const url=mode==="empty"?"about:blank":"https://www.example.org/report?private=value";
  const ai=mode==="ai";
  const snapshot={interactive:true,phase:"ready",url,pageGeneration:1,documentGeneration:1,controlEpoch:1,
    browser:{pageId:"page",control:ai?"agent":"human",canGoBack:true},workspace:{selectedPageId:"page",pages:[{pageId:"page",title:"Example",url}]}};
  const api={
    ...services,
    onPreviewEvent: listener => {window.phase=phase=>{snapshot.phase=phase;listener({})};window.projectPage=(url,fields)=>{
      snapshot.url=url;
      Object.assign(snapshot.browser,fields);
      listener({});
    };return ()=>{window.projectPage=undefined}},
    openExternal:async url=>window.externalUrl=url,
    browserProfile:async input=>{window.calls.push(input.operation);return {completed:true,busy:false}},
    preview:async input=>{
      window.calls.push(input.operation);
      if(input.operation==="standalone" && (multi || window.busyHandoff))throw {code:"CONTROL_BUSY"};
      if(input.operation==="external")return {webUrl:url};
      if(input.operation==="navigate")window.navigation=input.url;
      if(input.operation==="captureRegion")return {captureId:"capture"};
      if(input.operation==="selectElement")return {elementId:"element",rect:{x:5,y:8,width:80,height:32}};
      if(input.operation==="checkElement")return {valid:true};
      if(ai&&(input.operation==="takeover"||input.operation==="input"&&input.event.kind!=="resize")) setMode("page");
      if(window.fail&&input.operation==="reload")throw Error("Browser takeover required");
      if(input.operation==="show" && window.deferShow)await new Promise(resolve=>{window.finishShow=resolve});
      const focusAddress=input.operation==="show" && window.newBlank;
      if(input.operation==="show") window.newBlank=false;
      return {...snapshot,focusAddress,workspace:{...snapshot.workspace,pages:multi?[...snapshot.workspace.pages,{pageId:"other"}]:snapshot.workspace.pages}};
    }
  };
  const thread={turns:[{status:"inProgress",items:ai?[{tool:"browser_v1",status:"inProgress"}]:[]}]};
  window.controls={setMode,setMulti,setTabCount,setSurface,setApplicationPreferences,refs:()=>readConversationSelections(conversationSelectionScope("p","t"))};
  if (tabCount) {
    const labels = ${JSON.stringify(STRESS_LABELS)};
    const tabs = Object.keys(labels).slice(0,tabCount);
    return <SidePane active={tabs.at(-1)} names={tabs} workspaceKey="p" ownerTaskId="t" dirtyFiles={{}}
      onChange={()=>{}} onHide={()=>{}} onSelect={()=>{}} canClose={()=>true} titleFor={name=>labels[name]}
      workspaceView={{mode:layout,title:"Chat",onChange:setLayout}} render={()=>null}/>;
  }
  const active=tool || (mode==="prep"?"preview":"browser:page");
  const titles={"browser:a":"google.com","browser:b":"新标签页","browser:c":"新标签页","browser:d":"google.com"};
  const names=multi?[...Object.keys(titles),"browser:page"]:["browser:page"];
  return <><input style={{position:"fixed",left:"-1000px"}} data-testid="chat-input"/>
    {surface==="settings"?<dialog open onKeyDown={event=>{if(event.key==="Escape")setSurface("browser")}}><input autoFocus/></dialog>:
    surface==="other"?<div>Other thread</div>:<SidePane active={active} workspaceKey="p" ownerTaskId="t" names={mode==="prep"?[active]:tool?[...names,tool]:names} onNewSide={()=>{}} dirtyFiles={{}}
    onChange={()=>{}} onHide={()=>{}} canClose={()=>true} onSelect={name=>{if(name==="preview"){window.newBlank=true;setMode("empty");}else selectTool(name.startsWith("browser:")?"":name)}}
    titleFor={name=>titles[name]??(name==="browser:page"?(mode==="empty"?"新标签页":"Example"):undefined)} workspaceView={{mode:layout,title:"Chat",onChange:setLayout}}
    render={()=>tool?<div>{tool}</div>:mode==="prep"?<RuntimePanel {...owner} request={async()=>({...window.statusData,phase:"installing",operationId:"op",received:124*1048576,bytes:193*1048576})} launch={{targetUrl:url}}/>:
      <HostBrowserPanel key={mode} {...owner} services={api} thread={thread}/>}/>}</>;
}
function DesktopFixture() {
  const target = useMemo(() => ({ projectId: "p", threadId: "t", serviceGeneration: "sg-1" }), []);
  const providerGeneration = "11111111-1111-4111-8111-111111111111";
  const sessionId = "22222222-2222-4222-8222-222222222222";
  const pageId1 = "33333333-3333-4333-8333-333333333333";
  const pageId2 = "44444444-4444-4444-8444-444444444444";
  const desktopServices = useMemo(() => {
    window.rpcWrites = [];
    window.lateReadResolvers = [];
    window.resolveLateOpen = () => {
      while (window.lateReadResolvers.length) {
        const next = window.lateReadResolvers.shift();
        next();
      }
    };
    const browser = new HostBrowser({ target });
    let openCount = 0;
    let lastOpenUrl = "about:blank";
    let currentState = undefined;
    const makeFence = (pid, epoch = 1) => ({
      page: { target, pageId: pid, providerGeneration, sessionId },
      controlEpoch: epoch,
      pageGeneration: 1,
      documentGeneration: 1,
    });
    const transport = {
      close() {},
      request: async (method, params) => {
        if (method === "browser.session.subscribe") {
          return {
            subscriptionId: "55555555-5555-4555-8555-555555555555",
            sequence: 0,
            ...(params?.frames
              ? {
                  stream: {
                    streamId: "66666666-6666-4666-8666-666666666666",
                    codec: "hybrid",
                    maxBytes: 8388608,
                  },
                }
              : {}),
            state: currentState,
          };
        }
        return {};
      },
      write: async (method, params, _context, commandId) => {
        window.rpcWrites.push({ method, params, commandId });
        if (method === "browser.session.open") {
          openCount++;
          lastOpenUrl = params.initialUrl || "about:blank";
          const mode = window.desktopMode;
          if (mode === "cleaned" && openCount === 1) {
            return {
              commandId,
              admissionState: "unknown",
              submissionUnknown: true,
              error: { code: "PROVIDER_LOST" },
              state: {
                fence: makeFence(pageId1),
                revision: 2,
                owner: "closed",
                phase: "failed",
                cleanupConfirmed: true,
                url: lastOpenUrl,
              },
            };
          }
          if (mode === "unconfirmed") {
            return {
              commandId,
              admissionState: "unknown",
              submissionUnknown: true,
              error: { code: "PROVIDER_LOST" },
            };
          }
          if (mode === "late-agent" || mode === "late-human") {
            throw Object.assign(new Error("timed out"), { clientCode: "TIMEOUT" });
          }
          currentState = {
            fence: makeFence(pageId1),
            revision: 1,
            owner: "agent",
            phase: "ready",
            cleanupConfirmed: false,
            url: lastOpenUrl,
          };
          return {
            commandId,
            admissionState: "accepted",
            submissionUnknown: false,
            state: currentState,
          };
        }
        if (method === "command.read") {
          const mode = window.desktopMode;
          if (mode === "unconfirmed") {
            return {
              commandId: params.commandId,
              admissionState: "unknown",
              browserResult: {
                commandId: params.commandId,
                admissionState: "unknown",
                submissionUnknown: true,
                error: { code: "PROVIDER_LOST" },
              },
            };
          }
          if (mode === "late-agent" || mode === "late-human") {
            const owner = mode === "late-human" ? "human" : "agent";
            return await new Promise((resolve) => {
              window.lateReadResolvers.push(() => {
                if (!currentState) {
                  currentState = {
                    fence: makeFence(pageId1),
                    revision: 1,
                    owner,
                    phase: "ready",
                    cleanupConfirmed: false,
                    url: lastOpenUrl,
                  };
                }
                resolve({
                  commandId: params.commandId,
                  method: "browser.session.open",
                  browserResult: {
                    commandId: params.commandId,
                    admissionState: "accepted",
                    submissionUnknown: false,
                    state: currentState,
                  },
                });
              });
            });
          }
          return { admissionState: "notFound", commandId: params.commandId };
        }
        if (method === "browser.session.subscribe") {
          return {
            subscriptionId: "55555555-5555-4555-8555-555555555555",
            sequence: 0,
            state: currentState,
          };
        }
        if (method === "browser.control.take") {
          currentState = {
            ...currentState,
            fence: { ...currentState.fence, controlEpoch: currentState.fence.controlEpoch + 1 },
            revision: currentState.revision + 1,
            owner: "human",
          };
          return {
            commandId,
            admissionState: "accepted",
            submissionUnknown: false,
            state: currentState,
          };
        }
        if (method === "browser.page.command") {
          if (params.op === "createTab") {
            const nextFence = makeFence(pageId2, currentState.fence.controlEpoch);
            currentState = {
              fence: nextFence,
              revision: currentState.revision + 1,
              owner: "human",
              phase: "ready",
              cleanupConfirmed: false,
              url: "about:blank",
            };
            return {
              commandId,
              method,
              op: "createTab",
              admissionState: "accepted",
              submissionUnknown: false,
              pages: [makeFence(pageId1).page, nextFence.page],
              state: currentState,
            };
          }
          if (params.op === "navigate") {
            currentState = {
              ...currentState,
              revision: currentState.revision + 1,
              url: params.url,
            };
            return {
              commandId,
              method,
              op: "navigate",
              admissionState: "accepted",
              submissionUnknown: false,
              state: currentState,
            };
          }
          if (params.op === "input") {
            return {
              commandId,
              method,
              op: "input",
              admissionState: "accepted",
              submissionUnknown: false,
              state: currentState,
            };
          }
        }
        throw new Error("unexpected " + method);
      },
    };
    browser.connect(
      transport,
      new Set(["browser.session.open", "browser.session.subscribe", "browser.control.take", "browser.page.command"]),
      true,
    );
    const previewApi = candidatePreview(browser);
    window.desktopBrowser = browser;
    window.desktopSnapshot = () => previewApi.preview({ operation: "state", projectId: "p", threadId: "t" });
    return {
      browserPrefetchAllowed: false,
      browserRuntime: async (_p, _t, input) => {
        window.calls.push(input.action);
        return { ...window.statusData, phase: "ready", canManage: false };
      },
      ...previewApi,
    };
  }, [target]);
  const panels = useWorkspacePanels();
  const session = { projectId: "p", project: { id: "p" }, threadId: "t", restorationOwner: { projectId: "p", tick: 0 } };
  const preview = useWorkspacePreview(desktopServices, session, panels, (e) => window.errors.push(e), true);
  window.controls = {
    link: preview.onLink,
    open: preview.openBrowser,
    close: panels.hidePanel,
    setApplicationPreferences,
  };
  const owner = { projectId: "p", threadId: "t" };
  if (panels.view.panel === "preview") {
    return (
      <RuntimePanel
        key={"p" + preview.launch.sequence}
        {...owner}
        request={desktopServices.browserRuntime}
        launch={preview.launch}
        cancel={panels.hidePanel}
        slowDiagnosticMs={60000}
        slowOpenMs={60000}
      />
    );
  }
  if (panels.view.panel.startsWith("browser:")) {
    return (
      <HostBrowserPanel
        {...owner}
        services={desktopServices}
        pageId={panels.view.panel.slice(8)}
      />
    );
  }
  return <input aria-label="Draft" autoFocus />;
}
createRoot(document.getElementById("root")).render(
  <ApplicationIntlProvider>
    {location.search === "?panel" ? <Panel /> : location.search === "?desktop" ? <DesktopFixture /> : <Fixture />}
  </ApplicationIntlProvider>,
);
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
const browser = await launchTestChromium();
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
  async function reset(mode = false) {
    const query = mode === true ? "?panel" : typeof mode === "string" ? mode : "";
    await page.goto("https://fixture.invalid/" + query);
    await page.addStyleTag({ content: css.join("\n") });
    await page.addScriptTag({ type: "module", content: outputFiles[0].text });
    await page.waitForFunction(() => window.controls);
  }
  const label = (text) => page.getByText(text, { exact: false });
  const shot = async (name) => {
    if (process.env.AREAL_BROWSER_UX_SHOTS)
      await page.screenshot({ path: join(process.env.AREAL_BROWSER_UX_SHOTS, name + ".png") });
  };
  const earlyAddress = page.locator('input[name="url"]');
  for (const end of ["success", "unknown", "switch", "thread", "cancel", "draft"]) {
    await reset();
    await page.evaluate(() => {
      window.slowOpenMs = 50;
      window.statusData.phase = "ready";
      window.controls.open(true);
    });
    await page.waitForFunction(() => window.finish);
    assert.equal(await earlyAddress.isEnabled(), true);
    assert.equal(await page.locator("canvas").count(), 0);
    assert(
      await earlyAddress.evaluate(
        (input) => document.activeElement === input && input.name === "url",
      ),
    );
    await earlyAddress.fill("localhost:8787/first");
    if (end !== "draft") {
      await earlyAddress.press("Enter");
      await earlyAddress.press("Enter");
    }
    await earlyAddress.fill("second.example/in-progress");
    assert.deepEqual(await page.evaluate(() => window.navigations), []);
    if (end === "switch") await page.evaluate(() => window.controls.change("other"));
    if (end === "thread") await page.evaluate(() => window.controls.switchThread("other"));
    if (end === "cancel") await page.getByRole("button", { name: "关闭面板" }).click();
    // React 提交归属变化后再投递旧响应，确保确实命中切换后迟到的场景。
    if (end === "switch" || end === "thread" || end === "cancel")
      await page.waitForFunction(() => window.opens[0].signal.aborted);
    await page.evaluate((end) => {
      window.unknown = end === "unknown";
      window.finish();
    }, end);
    if (end === "switch" || end === "thread" || end === "cancel") {
      if (end === "cancel") {
        await page.getByLabel("Draft").waitFor();
        await page.evaluate(() => window.controls.restore());
      }
      await label("打开浏览器").waitFor();
      assert.equal(
        await earlyAddress.inputValue(),
        end === "cancel" ? "second.example/in-progress" : "",
      );
    } else {
      await label(end === "unknown" ? "页面操作未确认" : "等待首帧").waitFor();
      assert.equal(await earlyAddress.inputValue(), "second.example/in-progress");
      assert(await earlyAddress.evaluate((input) => input === document.activeElement));
    }
    assert.deepEqual(
      await page.evaluate(() => window.navigations.map(({ pageId, url }) => [pageId, url])),
      end === "success" ? [["page", "http://localhost:8787/first"]] : [],
    );
    assert.equal(await page.evaluate(() => window.opens.length), 1);
  }
  for (const action of ["Escape", "后退", "前进", "刷新页面", "document", "url", "failed"]) {
    await reset();
    await page.evaluate(() => {
      window.statusData.phase = "ready";
      window.controls.open(true);
    });
    await page.waitForFunction(() => window.finish);
    await earlyAddress.fill("unsubmitted.example");
    await page.evaluate((action) => {
      window.failShow = action === "failed";
      window.shown = {
        phase: "ready",
        url: "https://real.example/path",
        documentGeneration: 1,
        browser: { pageId: "page", control: "human", canGoBack: true, canGoForward: true },
        workspace: {
          workspaceId: "ws-fixture",
          selectedPageId: "page",
          pages: [{ pageId: "page" }],
        },
      };
      window.finish();
    }, action);
    if (action === "failed") {
      await page.getByRole("alert").waitFor();
      assert(await earlyAddress.isDisabled());
      continue;
    }
    await label("等待首帧").waitFor();
    assert.equal(await earlyAddress.inputValue(), "unsubmitted.example");
    const lock = page.locator(".browser-location .lucide-lock-keyhole");
    assert.equal(await lock.count(), 0);
    if (action === "Escape") await page.keyboard.press("Escape");
    else if (action === "document" || action === "url") {
      if (action === "url") await earlyAddress.blur();
      await page.evaluate((action) => {
        window.shown =
          action === "document"
            ? { ...window.shown, documentGeneration: 2 }
            : { ...window.shown, url: "https://next.example/" };
        for (const notify of window.previewListeners) notify({ projectId: "p", threadId: "t" });
      }, action);
    } else await page.getByRole("button", { name: action, exact: true }).click();
    await lock.waitFor();
    assert.equal(
      await earlyAddress.inputValue(),
      action === "url" ? "next.example" : "real.example",
    );
    await earlyAddress.fill("other.example");
    assert.equal(await lock.count(), 0);
  }
  await reset();
  await page.evaluate(() => {
    window.deferStatus = true;
    window.statusData.phase = "installing";
    window.controls.open(true);
  });
  await page.waitForFunction(() => window.resumeStatus);
  assert(await earlyAddress.evaluate((input) => input === document.activeElement));
  await page.keyboard.insertText("during.example");
  await page.evaluate(() => {
    window.originalInput = document.activeElement;
    window.deferStatus = false;
    window.resumeStatus();
  });
  for (const phase of ["installing", "verified", "starting", "ready"]) {
    await page.evaluate((phase) => {
      window.statusData.phase = phase;
    }, phase);
    await page.waitForFunction((phase) => window.returnedPhase === phase, phase);
    if (phase === "installing") await label("50%").waitFor();
    if (phase === "verified") await label("正在验证").waitFor();
    if (phase === "ready") await page.waitForFunction(() => window.finish);
    assert(
      await earlyAddress.evaluate(
        (input) =>
          input === window.originalInput && input === document.activeElement && !input.disabled,
      ),
    );
    assert.equal(await earlyAddress.inputValue(), "during.example");
    if (phase === "starting") await page.keyboard.press("Enter");
  }
  await page.evaluate(() => window.finish());
  await label("等待首帧").waitFor();
  assert.deepEqual(await page.evaluate(() => window.navigations.map((n) => n.url)), [
    "https://during.example/",
  ]);

  for (const retry of ["status", "state", "warm", "warm-refresh", "late"]) {
    await reset();
    await page.evaluate((retry) => {
      window.statusData.phase = "ready";
      if (retry.startsWith("warm")) window.priorPages = ["old", "selected"];
      window.controls.open(true);
    }, retry);
    await page.waitForFunction(() => window.finish);
    await page.evaluate(() => {
      window.unknown = true;
      window.finish();
      window.finish = undefined;
    });
    await label("页面操作未确认").waitFor();
    await page.evaluate((retry) => {
      window.unknown = false;
      window.deferStatus = retry === "status";
      window.deferState = retry === "state";
      if (retry.startsWith("warm")) window.priorPages.reverse();
      if (retry === "late") window.stateWorkspaceAfterNewPage = true;
    }, retry);
    if (retry === "warm-refresh") {
      await page.getByRole("button", { name: "刷新状态" }).click();
      await label("页面操作未确认").waitFor({ state: "hidden" });
      assert.equal(await page.evaluate(() => window.opens.length), 1);
    }
    if (retry === "status" || retry === "state") {
      await page.getByRole("button", { name: "打开浏览器" }).click();
      await page.waitForFunction(() => window.resumeStatus || window.resumeState);
      await earlyAddress.fill("superseded.example");
      await earlyAddress.press("Enter");
    }
    await earlyAddress.fill("retry.example");
    await earlyAddress.press("Enter");
    await page.evaluate(() => {
      window.deferStatus = window.deferState = false;
      window.resumeStatus?.();
      window.resumeState?.();
    });
    if (retry !== "late") {
      await page.waitForFunction(() => window.finish);
      await page.evaluate(() => window.finish());
    }
    await label("等待首帧").waitFor();
    assert.deepEqual(
      await page.evaluate(() => window.navigations.map((n) => [n.pageId, n.url])),
      [["page", "https://retry.example/"]],
      retry,
    );
    assert.equal(await page.evaluate(() => window.opens.length), retry === "late" ? 1 : 2);
  }
  await reset(true);
  await page.addStyleTag({
    content:
      "#root{height:100vh;display:flex;background:var(--color-shell)!important} #root .workspace-side-panel{flex-basis:100%!important;max-width:none;min-width:0}",
  });
  const bar = page.locator(".side-pane-tabbar");
  for (const fontSize of FONT_SIZES) {
    await applyDirtyEnvironment(page, fontSize);
    for (const theme of ["dark", "light"]) {
      await page.evaluate((theme) => (document.documentElement.className = theme), theme);
      for (const width of [420, 240, 360, 720]) {
        await page.setViewportSize({ width, height: 400 });
        for (let count = 1; count <= 6; count++) {
          await page.evaluate((count) => window.controls.setTabCount(count), count);
          await page.waitForFunction(
            (count) => document.querySelectorAll("[data-side-pane-tab-id]").length === count,
            count,
          );
          await page.evaluate(() => document.fonts.ready);
          await bar.evaluate((el) =>
            Promise.all(
              el
                .getAnimations({ subtree: true })
                .filter((a) => Number.isFinite(a.effect?.getComputedTiming().endTime))
                .map((a) => a.finished.catch(() => {})),
            ),
          );
          const geometry = await bar.evaluate(inspectStripPhysics);
          const sample = [fontSize, theme, width, count].join("-");
          if (process.env.AREAL_BROWSER_UX_SHOTS && [2, 6].includes(count))
            await page.screenshot({
              clip: await bar.boundingBox(),
              path: join(process.env.AREAL_BROWSER_UX_SHOTS, sample + ".png"),
            });
          await emitLayoutEvidence(page, bar, sample, geometry.violations);
          assertLayoutPhysics(geometry, sample);
          assert.equal(geometry.count, count, sample);
          // 第三个标签激活浏览器，其顶栏只显示新建和展开。
          assert.equal(geometry.actions, count === 3 ? 2 : 3, sample);
        }
      }
    }
  }
  await applyDirtyEnvironment(page, 14);
  await page.evaluate(() => {
    document.documentElement.className = "";
    window.controls.setTabCount(0);
  });
  await page.setViewportSize({ width: 420, height: 560 });
  const button = (name) => page.getByRole("button", { name, exact: true });
  const frame = async () => {
    await page.waitForFunction(() => window.frame);
    await page.evaluate(async () => {
      const canvas = document.createElement("canvas");
      const view = document.querySelector(".browser-view") || document.querySelector("canvas");
      canvas.width = view.clientWidth * 2;
      canvas.height = view.clientHeight * 2;
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "white";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = "#24272d";
      ctx.font = "bold 36px system-ui";
      ctx.fillText("Example Domain", 70, 140);
      ctx.font = "24px system-ui";
      ctx.fillText("This domain is for use in documentation examples.", 70, 210);
      const bitmap = await createImageBitmap(canvas);
      window.frame(bitmap, { width: canvas.width / 2, height: canvas.height / 2 });
      bitmap.close();
    });
  };
  await frame();
  await shot("page");
  assert.doesNotMatch(await page.locator("body").innerText(), /接管页面|交还控制权|1 · /);
  const pick = button("选择页面元素给 AI");
  assert.equal(await pick.getAttribute("aria-pressed"), "false");
  await pick.hover();
  await page.getByRole("tooltip").filter({ hasText: "选择页面元素给 AI" }).first().waitFor();
  await pick.click();
  await label("Esc 退出").waitFor();
  await page.keyboard.press("Escape");
  assert.equal(await pick.getAttribute("aria-pressed"), "false");
  await pick.click();
  await pick.click();
  assert.equal(await pick.getAttribute("aria-pressed"), "false");
  await pick.click();
  await page.locator("canvas").click();
  await page.waitForFunction(() => window.controls.refs().length === 1);
  assert.equal(await pick.getAttribute("aria-pressed"), "false");
  await button("引用当前页到对话").click();
  await page.waitForFunction(() => window.controls.refs().length === 2);
  assert.doesNotMatch(
    JSON.stringify(await page.evaluate(() => window.controls.refs())),
    /private=value/,
  );
  await button("在默认浏览器中打开").click();
  await page.waitForFunction(() => window.externalUrl?.includes("example.org"));
  const more = button("更多操作");
  for (const [title, op] of [
    ["在独立窗口中打开（兜底登录）", "standalone"],
    ["开发者工具", "devtools"],
    ["清理此项目缓存", "clearCache"],
  ]) {
    await more.click();
    await page.getByRole("menuitem", { name: title }).click();
    if (op === "clearCache") {
      assert.equal(await page.evaluate(() => window.calls.includes("clearCache")), false);
      await button("关闭页面并清理缓存").click();
    }
    await page.waitForFunction((op) => window.calls.includes(op), op);
    await page.getByRole("menu").waitFor({ state: "hidden" });
  }
  const address = page.locator('input[name="url"]');
  assert.equal(await address.inputValue(), "example.org");
  await address.click();
  assert.equal(
    await address.evaluate((el) => el.value.slice(el.selectionStart, el.selectionEnd)),
    "https://www.example.org/report?private=value",
  );
  for (const path of ["publicB", "publicA", "publicB"]) {
    const committed = "https://www.example.org/" + path;
    await page.evaluate(
      (url) => window.projectPage(url, { canGoForward: url.endsWith("A") }),
      committed,
    );
    await address.click();
    assert.equal(await address.inputValue(), committed);
    assert.equal(await button("前进").isEnabled(), path === "publicA");
  }
  await page.evaluate(() =>
    window.projectPage("https://www.example.org/publicB", { inspecting: true }),
  );
  await label("关闭开发者工具即可恢复预览").waitFor();
  await shot("inspector");
  await page.evaluate(() =>
    window.projectPage("https://www.example.org/publicB", { inspecting: false }),
  );
  await label("关闭开发者工具即可恢复预览").waitFor({ state: "hidden" });
  await page.evaluate(() => {
    window.busyHandoff = true;
  });
  await more.click();
  await page.getByRole("menuitem", { name: "在独立窗口中打开（兜底登录）" }).click();
  await label("浏览器正忙，请稍后再试").waitFor();
  assert.equal(await label("关闭其他浏览器标签页后重试").count(), 0);
  await page.evaluate(() => {
    window.busyHandoff = false;
    window.controls.setMulti(true);
  });
  await page.getByRole("tab", { name: "google.com" }).first().waitFor();
  await frame();
  await more.click();
  await page.getByRole("menuitem", { name: "在独立窗口中打开（兜底登录）" }).click();
  await label("关闭其他浏览器标签页后重试").waitFor();
  assert(await page.locator("canvas").evaluate((el) => el.width > 0));
  await shot("handoff-blocked");
  await page.evaluate(() => window.controls.setMulti(false));
  for (const [input, url] of [
    ["localhost:3000", "http://localhost:3000/"],
    ["example.org/path", "https://example.org/path"],
  ]) {
    await address.fill(input);
    await address.press("Enter");
    await page.waitForFunction((url) => window.navigation === url, url);
  }
  await page.evaluate(() => (window.fail = true));
  await button("刷新页面").click();
  await label("页面操作未确认").waitFor();
  assert.equal(await page.getByRole("alert").count(), 1);
  assert.doesNotMatch(await page.locator("body").innerText(), /Browser takeover required/);
  const mode = async (value) => {
    await page.evaluate((value) => window.controls.setMode(value), value);
    if (value === "prep") await label("64%").waitFor();
    else if (value === "empty") await label("准备就绪，开始浏览").waitFor();
    else {
      if (value === "ai") await label("AI 正在操作页面").waitFor();
      else await page.locator(".browser-nav").waitFor();
      await frame();
    }
  };
  for (const gesture of ["click", "wheel", "key", "pause"]) {
    await mode("ai");
    const canvas = page.locator("canvas");
    if (gesture === "click") await canvas.click();
    if (gesture === "wheel") {
      await canvas.hover();
      await page.mouse.wheel(0, 100);
    }
    if (gesture === "key") {
      await page.locator("[contenteditable]").focus();
      await page.keyboard.press("a");
    }
    if (gesture === "pause") await button("暂停").click();
    await label("AI 正在操作页面").waitFor({ state: "hidden" });
    assert.equal(await page.getByRole("alert").count(), 0);
  }
  const settle = () =>
    page.evaluate(() =>
      Promise.all(
        document
          .getAnimations()
          .filter((a) => Number.isFinite(a.effect?.getComputedTiming().endTime))
          .map((a) => a.finished.catch(() => {})),
      ),
    );
  const launcher = button("打开侧边面板标签页");
  const item = (name) => page.getByRole("menuitem", { name });
  await launcher.click();
  await item("搜索标签页").click();
  await page.getByPlaceholder("搜索标签页…").waitFor();
  await page.keyboard.press("Escape");
  await launcher.click();
  assert.match(
    await page.getByRole("menuitem").first().innerText(),
    /^新建浏览器标签页.*(⌘T|Ctrl\+T)/s,
  );
  for (const name of ["侧边聊天", "审查", "终端", "文件"]) await item(name).waitFor();
  await page.evaluate(() => (window.calls.length = 0));
  await item("终端").click();
  await label("terminal").waitFor();
  await launcher.click();
  await item("文件").click();
  await label("files").waitFor();
  await page.getByRole("tab", { name: "Example" }).click();
  await frame();
  assert.deepEqual(
    await page.evaluate(() =>
      window.calls.filter((op) => ["hide", "close", "newPage"].includes(op)),
    ),
    ["hide"],
  );
  await launcher.click();
  await item("新建浏览器标签页").click();
  await label("准备就绪，开始浏览").waitFor();
  assert(await address.evaluate((el) => el === document.activeElement));
  const chat = page.getByTestId("chat-input");
  const chatFocused = async () => {
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    );
    return chat.evaluate((el) => el === document.activeElement);
  };
  await chat.focus();
  await page.evaluate(() => window.phase("draining"));
  await page.waitForFunction(() => document.querySelector('input[name="url"]').disabled);
  await page.evaluate(() => window.phase("ready"));
  await page.waitForFunction(() => !document.querySelector('input[name="url"]').disabled);
  const keptFocus = [await chatFocused()];
  for (const [surface, create] of [
    ["settings", false],
    ["other", false],
    ["other", true],
  ]) {
    await page.evaluate(
      ([s, focus]) => {
        window.newBlank = focus;
        window.deferShow = true;
        window.finishShow = undefined;
        window.controls.setSurface(s);
      },
      [surface, create],
    );
    await address.waitFor({ state: "detached" });
    if (surface === "settings") await page.locator("dialog input").press("Escape");
    else await page.evaluate(() => window.controls.setSurface("browser"));
    await chat.focus();
    await page.waitForFunction(() => !!window.finishShow);
    await page.evaluate(() => {
      window.deferShow = false;
      window.finishShow();
    });
    await label("准备就绪，开始浏览").waitFor();
    keptFocus.push(await chatFocused());
  }
  assert.deepEqual(
    keptFocus,
    [true, true, true, true],
    "chat focus through draining, settings, thread switch and late creation",
  );
  await button("输入网址").click();
  assert(await address.evaluate((el) => el === document.activeElement));
  await page.evaluate(() => window.controls.setApplicationPreferences({ locale: "en" }));
  await button("Select elements to edit with AI").waitFor();
  await label("Ready to browse").waitFor();
  await button("Open side panel tab").click();
  await item("New browser tab").waitFor();
  await item("New browser tab").click();
  await mode("page");
  await button("Select elements to edit with AI").hover();
  await page
    .getByRole("tooltip")
    .filter({ hasText: "Select elements to edit with AI" })
    .first()
    .waitFor();
  await page.evaluate(() => window.controls.setApplicationPreferences({ locale: "zh-CN" }));
  await mode("prep");
  await label("完成后自动打开 example.org").waitFor();
  for (const fontSize of FONT_SIZES) {
    await applyDirtyEnvironment(page, fontSize);
    for (const theme of ["dark", "light"]) {
      for (const width of [520, 360]) {
        await page.setViewportSize({ width, height: 400 });
        await page.evaluate((theme) => (document.documentElement.className = theme), theme);
        await page.evaluate(() => window.controls.setMulti(true));
        await mode("page");
        await page.mouse.move(5, 350);
        const strip = page.getByRole("tablist");
        await page.waitForFunction(() => document.querySelector('[role="tablist"]').scrollLeft > 0);
        await launcher.focus();
        await page.getByRole("tooltip").waitFor({ state: "hidden" });
        await settle();
        await shot(fontSize + "-" + theme + "-" + width + "-tabs");
        assert(
          await strip.evaluate((el) => {
            const tab = el.querySelector('[data-side-pane-tab-id="browser:d"]');
            const text = tab.querySelector("span.truncate");
            return (
              tab.offsetWidth >= 108 &&
              text.scrollWidth <= text.clientWidth &&
              getComputedStyle(el.closest(".side-pane-tabs-root")).maskImage !== "none"
            );
          }),
        );
        await strip.evaluate((el) => {
          el.scrollLeft = 0;
        });
        await page.waitForFunction(() =>
          document.querySelector(".side-pane-tabs-root[data-right]:not([data-left])"),
        );
        await strip.evaluate((el) => {
          el.scrollLeft = el.scrollWidth;
        });
        await page.waitForFunction(() =>
          document.querySelector(".side-pane-tabs-root[data-left]:not([data-right])"),
        );
        await launcher.click();
        await item("新建浏览器标签页").waitFor();
        await settle();
        await shot(fontSize + "-" + theme + "-" + width + "-launcher");
        await launcher.click();
        await page.evaluate(() => window.controls.setMulti(false));
        for (const state of ["empty", "prep", "ai", "pick", "menu"]) {
          await page.mouse.move(5, 350);
          await mode(state === "pick" || state === "menu" ? "page" : state);
          if (state === "pick") {
            await pick.click();
            await page.mouse.move(5, 350);
            await pick.hover();
            await page
              .getByRole("tooltip")
              .filter({ hasText: "选择页面元素给 AI" })
              .first()
              .waitFor();
          }
          if (state === "menu") {
            await more.click();
            await page.getByRole("menu").waitFor();
          }
          await settle();
          const nav = page.locator(".browser-nav");
          const geometry = await nav.evaluate(inspectLayoutPhysics, {
            stripSelectors: [".browser-nav"],
          });
          const sample = [fontSize, theme, width, state].join("-");
          await emitLayoutEvidence(page, nav, sample, geometry.violations);
          assertLayoutPhysics(geometry, sample);
          const probe = await page.evaluate(() => {
            const panel = document.querySelector(".workspace-side-panel");
            const bar = document.querySelector(".side-pane-tabbar");
            const nav = document.querySelector(".browser-nav");
            const boxes = (nodes) => Array.from(nodes, (el) => el.getBoundingClientRect());
            // 用独立的测量节点解析 max()/calc()，避免用被测控件自身尺寸作预期值。
            const ruler = document.createElement("div");
            ruler.style.cssText = "position:fixed;visibility:hidden";
            panel.append(ruler);
            const length = (expression) => {
              ruler.style.width = expression;
              return ruler.getBoundingClientRect().width;
            };
            const expected = {
              inputMin: length("calc(var(--spacing-control-xs) * 3)"),
              tab: length("calc(var(--spacing-control-lg) + var(--spacing-1))"),
              nav: length("calc(var(--spacing-control-lg) + var(--spacing-inline))"),
              icon: length("calc(var(--spacing-control-sm) + var(--spacing-1) / 2)"),
              strip: length("calc(var(--spacing-control) + var(--spacing-1) / 2)"),
            };
            ruler.remove();
            const status = panel.querySelector(".browser-driving span");
            const text = document.createRange();
            if (status) text.selectNodeContents(status);
            const icons = boxes(panel.querySelectorAll(".browser-icon"));
            const controls = boxes(
              panel.querySelectorAll(".browser-nav button,.browser-location input"),
            );
            const bounds = panel.getBoundingClientRect();
            const overlap = controls.filter(
              (box, i) => box.left < (controls[i - 1]?.right ?? 0),
            ).length;
            const clipped = [...icons, ...controls].filter(
              (r) =>
                !r.width ||
                !r.height ||
                r.left < bounds.left ||
                r.right > bounds.right ||
                r.top < bounds.top ||
                r.bottom > bounds.bottom,
            ).length;
            const ctx = document.createElement("canvas").getContext("2d");
            const luminosity = () => {
              const [r, g, b] = Array.from(ctx.getImageData(0, 0, 1, 1).data)
                .map((v) => v / 255)
                .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
              return 0.2126 * r + 0.7152 * g + 0.0722 * b;
            };
            function contrast(el) {
              const stack = [];
              for (let node = el; node; node = node.parentElement)
                stack.unshift(getComputedStyle(node).backgroundColor);
              for (const color of ["white", ...stack]) {
                ctx.fillStyle = color;
                ctx.fillRect(0, 0, 1, 1);
              }
              const bg = luminosity();
              ctx.fillStyle = getComputedStyle(el).color;
              ctx.fillRect(0, 0, 1, 1);
              const fg = luminosity();
              return (Math.max(bg, fg) + 0.05) / (Math.min(bg, fg) + 0.05);
            }
            const texts = document.querySelectorAll(
              ".browser-location input,.browser-center strong,.browser-center p,.browser-preparing [role=status],.browser-driving span,.browser-driving button,.browser-helper,[role=tab],[role=menuitem],.browser-icon:enabled",
            );
            return {
              width: bounds.width,
              expected,
              rootSize: getComputedStyle(document.documentElement).fontSize,
              lines: status && new Set(Array.from(text.getClientRects(), (r) => r.top)).size,
              lineHeight: status && parseFloat(getComputedStyle(status).lineHeight),
              tab: bar.offsetHeight,
              nav: nav?.offsetHeight,
              strip: document.querySelector(".browser-driving")?.offsetHeight,
              buttons: icons.length,
              badSize: icons.filter((r) => r.width !== expected.icon || r.height !== expected.icon)
                .length,
              input: document.querySelector(".browser-location input")?.clientWidth,
              overflow: Math.max(
                ...[panel, bar, nav, document.documentElement]
                  .filter(Boolean)
                  .map((el) => el.scrollWidth - el.clientWidth),
              ),
              overlap,
              clipped,
              contrast: Math.min(...Array.from(texts, contrast)),
            };
          });
          console.log(JSON.stringify({ fontSize, theme, state, ...probe }));
          await shot(fontSize + "-" + theme + "-" + width + "-" + state);
          assert.equal(probe.width, width);
          assert.equal(probe.rootSize, fontSize + 2 + "px");
          assert.equal(probe.tab, probe.expected.tab);
          {
            assert.equal(probe.nav, probe.expected.nav);
            assert.equal(probe.buttons, 8);
            assert(probe.input > probe.expected.inputMin);
          }
          if (state === "ai") {
            // 大字号窄栏允许完整显示两行接管说明，其他组合保持单行。
            assert(probe.lines >= 1 && probe.lines <= (fontSize === 18 && width === 360 ? 2 : 1));
            assert.equal(
              probe.strip,
              Math.max(probe.expected.strip, probe.lines * probe.lineHeight),
            );
          }
          assert.equal(probe.overlap + probe.clipped + probe.overflow + probe.badSize, 0);
          assert(probe.contrast >= 4.5);
          if (state === "menu" || state === "pick") await page.keyboard.press("Escape");
        }
      }
    }
  }
  await applyDirtyEnvironment(page, 14);
  assert.deepEqual(
    await page.evaluate(() => {
      const style = getComputedStyle(document.documentElement);
      return {
        ui: style.getPropertyValue("--ui-font-size").trim(),
        content: style.getPropertyValue("--content-font-size").trim(),
        fontSize: localStorage.getItem("areal-gui:font-size"),
        contentSize: JSON.parse(localStorage.getItem("areal-gui:application-preferences"))
          .contentSize,
      };
    }),
    { ui: "14px", content: "14px", fontSize: "14", contentSize: 14 },
  );
  for (const theme of ["light", "dark"]) {
    await reset();
    await page.evaluate((theme) => {
      document.documentElement.className = theme;
      Object.assign(window.statusData, { phase: "ready", canManage: false });
      window.controls.open();
    }, theme);
    await page.waitForFunction(() => window.finish);
    await page.locator(".browser-center").getByRole("status").waitFor();
    assert.doesNotMatch(
      await page.locator("body").innerText(),
      /没有安装权限|浏览器运行时|刷新状态/,
    );
    await shot(theme + "-loading");
  }
  await reset();
  await page.evaluate(() => window.controls.open());
  await openMigrationPreview(page, "https://fixture.invalid/", "external");
  assert.deepEqual(await page.evaluate(() => window.calls), ["status"]);
  await reset();
  await page.evaluate(() => {
    window.statusData.canManage = false;
    window.controls.open();
  });
  await label("没有安装权限").waitFor();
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
  await label("正在启动浏览器页面").waitFor();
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
        window.statusData.canManage = false;
        window.controls.restore();
      });
    } else if (interruption === "switch") {
      await page.evaluate(() => {
        window.statusData.phase = "ready";
        window.controls.change("other");
      });
    } else if (interruption === "cancel") {
      await label("取消下载").click();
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
    if (interruption === "close") {
      await page.locator(".browser-center").waitFor();
      assert.doesNotMatch(
        await page.locator("body").innerText(),
        /没有安装权限|浏览器运行时|刷新状态/,
      );
    }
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

  // Bug 1 regression 1: slow-open threshold surfaces recovery actions and records BROWSER_OPEN_SLOW diagnostic.
  await reset();
  await page.evaluate(() => {
    window.controls.setApplicationPreferences({ locale: "zh-CN" });
    window.clearDiagnostics();
    window.slowDiagnosticMs = 40;
    window.slowOpenMs = 120;
    Object.assign(window.statusData, { phase: "ready", canManage: false });
    window.controls.open();
  });
  await page.waitForFunction(() => window.finish);
  await page.getByRole("button", { name: "重试打开" }).waitFor();
  await page.getByRole("button", { name: "关闭面板" }).waitFor();
  const slowCodes = await page.evaluate(() =>
    window.getDiagnostics().map((entry) => entry.errorCode),
  );
  assert(
    slowCodes.includes("BROWSER_OPEN_SLOW"),
    `expected BROWSER_OPEN_SLOW diagnostic, got ${JSON.stringify(slowCodes)}`,
  );
  await page.getByRole("button", { name: "关闭面板" }).click();
  await page.getByLabel("Draft").waitFor();

  // Bug 1 regression 2: mid-flight restorationOwner refresh AND blocked subscribe do not prevent panel switch.
  await reset();
  await page.evaluate(() => {
    window.slowDiagnosticMs = 3000;
    window.slowOpenMs = 6000;
    window.blockSubscribe = true;
    window.stateWorkspaceAfterNewPage = true;
    Object.assign(window.statusData, { phase: "ready", canManage: false });
    window.controls.open();
  });
  await page.waitForFunction(() => window.finish);
  await page.evaluate(() => {
    window.controls.bumpRestoration();
  });
  await page.waitForTimeout(30);
  await page.evaluate(() => window.finish());
  await label("等待首帧").waitFor();

  // Bug 1 regression 3: stale-token re-effect during pending launch still clears opening cleanly.
  await reset();
  await page.evaluate(() => {
    window.blockSubscribe = false;
    window.stateWorkspaceAfterNewPage = false;
    window.unknown = true;
    Object.assign(window.statusData, { phase: "ready", canManage: false });
    window.controls.open();
  });
  await page.waitForFunction(() => window.finish);
  await page.evaluate(() => {
    window.controls.swapRequest();
  });
  await page.waitForTimeout(30);
  await page.evaluate(() => window.finish());
  await label("页面操作未确认").waitFor();

  // Bug 1 regression 4: clicking Retry during slow open joins the active in-flight open
  // without issuing a second write, remounting, or triggering extra status calls, and selects
  // the accepted browser panel when the slow open completes late.
  await reset();
  await page.evaluate(() => {
    window.controls.setApplicationPreferences({ locale: "zh-CN" });
    window.clearDiagnostics();
    window.unknown = false;
    window.slowDiagnosticMs = 40;
    window.slowOpenMs = 100;
    Object.assign(window.statusData, { phase: "ready", canManage: false });
    window.controls.link("https://fixture.invalid/slow-retry");
  });
  await page.waitForFunction(() => window.finish);
  await page.getByRole("button", { name: "重试打开" }).waitFor();
  const beforeRetry = await page.evaluate(() => ({
    calls: window.calls.length,
    opens: window.opens.length,
  }));
  assert.equal(beforeRetry.opens, 1);
  await page.getByRole("button", { name: "重试打开" }).click();
  await page.waitForTimeout(40);
  const duringRetry = await page.evaluate(() => ({
    calls: window.calls.length,
    opens: window.opens.length,
    errors: window.errors.length,
    failedCodes: window
      .getDiagnostics()
      .map((entry) => entry.errorCode)
      .filter((code) => code === "BROWSER_OPEN_FAILED"),
  }));
  assert.equal(duringRetry.opens, 1, "Retry during slow open must not issue a second open write");
  assert.equal(
    duringRetry.calls,
    beforeRetry.calls,
    "Joining active open must not issue extra status calls",
  );
  assert.equal(duringRetry.errors, 0);
  assert.deepEqual(duringRetry.failedCodes, []);
  await page.evaluate(() => window.finish());
  await label("等待首帧").waitFor();
  assert.deepEqual(await page.evaluate(() => window.opens), [
    {
      operation: "openLink",
      url: "https://fixture.invalid/slow-retry",
      projectId: "p",
      threadId: "t",
    },
  ]);

  // Bug 1 regression 5: after a settled failure, Retry preserves original link intent and issues 1 status trigger.
  await reset();
  await page.evaluate(() => {
    window.controls.setApplicationPreferences({ locale: "zh-CN" });
    window.unknown = true;
    window.slowDiagnosticMs = 5000;
    window.slowOpenMs = 5000;
    Object.assign(window.statusData, { phase: "ready", canManage: false });
    window.controls.link("https://fixture.invalid/preserve-url");
  });
  await page.waitForFunction(() => window.finish);
  await page.evaluate(() => window.finish());
  await label("页面操作未确认").waitFor();
  const callsBeforeReopen = await page.evaluate(() => window.calls.length);
  await page.evaluate(() => {
    window.unknown = false;
    window.finish = undefined;
  });
  await page.getByRole("button", { name: "打开浏览器" }).click();
  await page.waitForFunction(() => window.finish);
  assert.equal(
    await page.evaluate(() => window.calls.length),
    callsBeforeReopen + 1,
    "Retry after settled failure must issue exactly 1 status trigger",
  );
  await page.evaluate(() => window.finish());
  await label("等待首帧").waitFor();
  assert.deepEqual(await page.evaluate(() => window.opens), [
    {
      operation: "openLink",
      url: "https://fixture.invalid/preserve-url",
      projectId: "p",
      threadId: "t",
    },
    {
      operation: "openLink",
      url: "https://fixture.invalid/preserve-url",
      projectId: "p",
      threadId: "t",
    },
  ]);

  // Round 3 Blocker 1 E2E (real HostBrowser + candidatePreview + React launch path):
  // 1a. Confirmed cleanup (unknown + state.cleanupConfirmed=true) unblocks explicit retry with 0 background command.read polls.
  await reset("?desktop");
  await page.evaluate(() => {
    window.controls.setApplicationPreferences({ locale: "zh-CN" });
    window.desktopMode = "cleaned";
    window.controls.open();
  });
  await label("页面操作未确认").waitFor();
  await page.waitForTimeout(1150);
  assert.deepEqual(
    await page.evaluate(() => window.rpcWrites.filter((w) => w.method === "command.read")),
    [],
    "confirmed cleanup must trigger 0 background command.read polls",
  );
  await page.getByRole("button", { name: "打开浏览器" }).click();
  await label("准备就绪，开始浏览").waitFor();
  const cleanedSummary = await page.evaluate(() => ({
    opens: window.rpcWrites.filter((w) => w.method === "browser.session.open").length,
    reads: window.rpcWrites.filter((w) => w.method === "command.read").length,
    pages: window.desktopBrowser.pages.length,
  }));
  assert.deepEqual(cleanedSummary, { opens: 2, reads: 0, pages: 1 });

  // 1b. Unconfirmed Case D (unknown WITHOUT cleanupConfirmed): 0 background command.read polls, explicit retry stays locked.
  await reset("?desktop");
  await page.evaluate(() => {
    window.controls.setApplicationPreferences({ locale: "zh-CN" });
    window.desktopMode = "unconfirmed";
    window.controls.open();
  });
  await label("页面操作未确认").waitFor();
  await page.waitForTimeout(1200);
  assert.equal(
    await page.evaluate(() => window.rpcWrites.filter((w) => w.method === "command.read").length),
    0,
    "settled unconfirmed UNKNOWN must not spin background command.read polling",
  );
  await page.getByRole("button", { name: "打开浏览器" }).click();
  await label("页面操作未确认").waitFor();
  const lockedSummary = await page.evaluate(() => ({
    opens: window.rpcWrites.filter((w) => w.method === "browser.session.open").length,
    reads: window.rpcWrites.filter((w) => w.method === "command.read").length,
    pages: window.desktopBrowser.pages.length,
  }));
  assert.equal(lockedSummary.opens, 1, "unconfirmed Case D must stay locked on retry");
  assert.equal(lockedSummary.pages, 0);
  assert.equal(lockedSummary.reads, 1, "explicit retry performs bounded single command.read");

  // Round 3 Blocker 2 E2E (real HostBrowser + candidatePreview + React launch path):
  // Delayed acceptance past 10s deadline (both agent-owned and human-owned), clicking 打开浏览器 or 刷新状态
  // must select the recovered page with 1 URL load and 0 extra control.take / createTab / navigate writes.
  for (const [mode, buttonName] of [
    ["late-agent", "打开浏览器"],
    ["late-human", "打开浏览器"],
    ["late-agent", "刷新状态"],
    ["late-human", "刷新状态"],
  ]) {
    await reset("?desktop");
    const lateUrl = `https://fixture.invalid/late-${mode}-${buttonName === "刷新状态" ? "refresh" : "open"}`;
    await page.evaluate(
      ({ mode, lateUrl }) => {
        window.controls.setApplicationPreferences({ locale: "zh-CN" });
        window.desktopMode = mode;
        window.controls.link(lateUrl);
      },
      { mode, lateUrl },
    );
    await page.waitForFunction(() => window.lateReadResolvers.length >= 1);
    await label("页面操作未确认").waitFor({ timeout: 15000 });
    // Deliver late accepted command.read (simulating 10.5s acceptance after 10s foreground bound).
    await page.evaluate(() => window.resolveLateOpen());
    await page.waitForFunction(() => window.desktopBrowser.pages.length === 1);
    await page.getByRole("button", { name: buttonName }).click();
    await label("等待首帧").waitFor();
    const writes = await page.evaluate(() =>
      window.rpcWrites.map((w) => ({
        method: w.method,
        op: w.params?.op,
        initialUrl: w.params?.initialUrl,
      })),
    );
    assert.deepEqual(
      writes.filter((w) => w.method === "browser.session.open"),
      [{ method: "browser.session.open", op: undefined, initialUrl: lateUrl }],
      `${mode}/${buttonName}: must issue exactly 1 open with the link URL`,
    );
    assert.deepEqual(
      writes.filter(
        (w) =>
          w.method === "browser.control.take" ||
          (w.method === "browser.page.command" && (w.op === "createTab" || w.op === "navigate")),
      ),
      [],
      `${mode}/${buttonName}: must issue 0 duplicate takeover/createTab/navigate writes`,
    );
    // Independent explicit new-tab request on the recovered workspace still creates a tab.
    if (mode === "late-agent" && buttonName === "打开浏览器") {
      await page.evaluate(() => window.controls.open(true));
      await page.waitForFunction(() =>
        window.rpcWrites.some(
          (w) => w.method === "browser.page.command" && w.params?.op === "createTab",
        ),
      );
      const createTabs = await page.evaluate(
        () =>
          window.rpcWrites.filter(
            (w) => w.method === "browser.page.command" && w.params?.op === "createTab",
          ).length,
      );
      assert.equal(createTabs, 1, "explicit new tab must still create a tab");
    }
  }

  // Post-Round-3 Final Finding E2E: independent link B or explicit open(true) triggered BEFORE A's late
  // receipt resolves must NOT consume B as A or overwrite A's URL — A keeps its original ID & URL and
  // B creates exactly 1 new tab (and navigates once for link B, or blank for open(true)).
  for (const kind of ["linkB", "blankTab"]) {
    await reset("?desktop");
    await page.evaluate(() => {
      window.controls.setApplicationPreferences({ locale: "zh-CN" });
      window.desktopMode = "late-agent";
      window.controls.link("https://first.example/one");
    });
    await page.waitForFunction(() => window.lateReadResolvers.length >= 1);
    await label("页面操作未确认").waitFor({ timeout: 15000 });
    // Trigger independent request BEFORE releasing A's late receipt.
    await page.evaluate((kind) => {
      if (kind === "linkB") window.controls.link("https://second.example/two");
      else window.controls.open(true);
    }, kind);
    await page.waitForFunction(() => window.lateReadResolvers.length >= 2);
    // Now release both deferred command.read callbacks in order with A's accepted receipt.
    await page.evaluate(() => window.resolveLateOpen());
    if (kind === "linkB") {
      await label("等待首帧").waitFor();
      await page.waitForFunction(
        () => document.querySelector('input[name="url"]')?.value === "second.example",
      );
    } else {
      await label("准备就绪，开始浏览").waitFor();
    }
    const result = await page.evaluate(async () => {
      const snap = await window.desktopSnapshot();
      const input = document.querySelector('input[name="url"]');
      return {
        selectedPageId: snap.workspace?.selectedPageId,
        pages: snap.workspace?.pages?.map((p) => ({ pageId: p.pageId, url: p.url })),
        addressValue: input?.value ?? null,
        opens: window.rpcWrites.filter((w) => w.method === "browser.session.open").length,
        createTabs: window.rpcWrites.filter(
          (w) => w.method === "browser.page.command" && w.params?.op === "createTab",
        ).length,
        navigates: window.rpcWrites
          .filter((w) => w.method === "browser.page.command" && w.params?.op === "navigate")
          .map((w) => w.params?.url),
      };
    });
    assert.equal(result.opens, 1, `${kind}: must issue only 1 session.open (for A)`);
    assert.equal(result.createTabs, 1, `${kind}: must issue exactly 1 createTab for B`);
    assert.equal(
      result.selectedPageId,
      "44444444-4444-4444-8444-444444444444",
      `${kind}: must select new page B`,
    );
    assert.deepEqual(
      result.pages,
      [
        {
          pageId: "33333333-3333-4333-8333-333333333333",
          url: "https://first.example/one",
        },
        {
          pageId: "44444444-4444-4444-8444-444444444444",
          url: kind === "linkB" ? "https://second.example/two" : "about:blank",
        },
      ],
      `${kind}: page A must keep original ID & URL while B holds its own URL`,
    );
    if (kind === "linkB") {
      assert.deepEqual(result.navigates, ["https://second.example/two"]);
      assert.equal(result.addressValue, "second.example");
    } else {
      assert.deepEqual(result.navigates, []);
    }
  }

  assert.deepEqual(errors, []);
  console.log(
    "Browser runtime UX passed: idle, link, first frame, close, switch, cancel, unknown, retry, preferences, slow-open recovery, restorationOwner resilience, non-blocking subscribe",
  );
} finally {
  await browser.close();
}
