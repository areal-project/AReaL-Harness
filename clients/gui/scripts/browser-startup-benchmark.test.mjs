import assert from "node:assert/strict";
import { channel } from "node:diagnostics_channel";
import { withBrowserCandidate } from "../../../scripts/shared-host-schedule-smoke.mjs";
import { electronCandidate } from "./browser-candidate-electron.test.mjs";

const runs = Number(process.argv[2] ?? 30);
assert(Number.isSafeInteger(runs) && runs > 0);
const rows = [];
const attempts = { cold: 0, warm: 0, standby: 0 };
const hits = new Map();

// 只在隔离 Electron 中记录单调时钟。使用真实工作台菜单、打开意图、桌面连接、帧解码和输入队列。
const contents = `
import React from "react";
import { createRoot } from "react-dom/client";
import { HostBrowser, BrowserRuntime } from "@areal/client";
import { connectWebSocket } from "../packages/client/src/websocket";
import { ApplicationIntlProvider } from "./src/i18n/IntlProvider";
import { candidatePreview } from "./src/host-browser-preview";
import { RuntimePanel } from "./src/host-browser/RuntimePanel";
import { HostBrowserPanel } from "./src/HostBrowserPanel";
import { useWorkspacePreview } from "./src/state/useWorkspacePreview";
import { useWorkspacePanels } from "./src/state/useWorkspacePanels";
import { SidePane } from "./src/app-shell/SidePane";
const target = window.target;
const { projectId, threadId, serviceGeneration } = target;
const owner = { projectId, threadId };
const runtime = new BrowserRuntime();
const browser = new HostBrowser({ target, intent: window.approve });
await connectWebSocket(
  {
    bootstrap: window.bootstrap,
    origin: "areal-ui://app",
    writes: true,
    browserChannel: browser,
    browserRuntime: runtime,
  },
  () => true,
  new AbortController().signal,
  () => {},
  () => {},
);
if (!browser.interactive) throw Error("Interactive desktop required");
const view = candidatePreview(browser);
let start;
window.mark = (stage) => {
  if (window.sample) window.sample[stage] ??= performance.now() - start;
};
const services = {
  ...view,
  browserFrames(listener) {
    return view.browserFrames((image, viewport) => {
      listener(image, viewport);
      if (!image || !viewport || !window.sample) return;
      const box = document.querySelector(".browser-view canvas")?.getBoundingClientRect();
      if (
        box &&
        Math.round(box.width) === viewport.width &&
        Math.round(box.height) === viewport.height
      )
        window.mark("viewportReady");
    });
  },
  async browserRuntime(p, t, input) {
    const result = await runtime.request({ projectId, serviceGeneration }, input);
    window.mark("status");
    window.sample.phase = result.phase;
    return result;
  },
  async preview(input) {
    const sample = window.sample;
    const result = await view.preview(input);
    if (sample && sample === window.sample) {
      if (input.operation === "newPage") {
        window.mark("opened");
        sample.opens++;
        sample.session = result.workspace.workspaceId;
        sample.page = result.browser.pageId;
        sample.generation = result.pageGeneration;
      }
      if (input.operation === "navigate") sample.navigations++;
      if (input.operation === "show") window.mark("subscribed");
      if (input.operation === "input" && input.event.action === "mousePressed")
        window.mark("inputAck");
    }
    return result;
  },
};
const draw = CanvasRenderingContext2D.prototype.drawImage;
CanvasRenderingContext2D.prototype.drawImage = function (...args) {
  draw.apply(this, args);
  if (!this.canvas.closest(".browser-view") || !window.sample?.opened) return;
  window.mark("draw");
  const sample = window.sample;
  requestAnimationFrame(() => {
    if (sample === window.sample) window.mark("paint");
  });
};
document.addEventListener(
  "click",
  (event) => {
    if (!event.target.closest('button[aria-haspopup="menu"]') || !window.armed) return;
    window.armed = false;
    start = performance.now();
    window.sample = { opens: 0, navigations: 0 };
    // 菜单出现时立即选择，排除自动化进程在两次点击之间的往返等待。
    const select = () => {
      const item = [...document.querySelectorAll('[role="menuitem"]')].find((item) =>
        /^(浏览器|新建浏览器标签页|Browser|New browser tab)/.test(item.textContent),
      );
      if (!item) return;
      observer.disconnect();
      item.click();
    };
    const observer = new MutationObserver(select);
    observer.observe(document.body, { childList: true, subtree: true });
    queueMicrotask(select);
  },
  true,
);
document.addEventListener(
  "focusin",
  (event) => {
    if (event.target.name === "url" && !event.target.disabled && !event.target.readOnly)
      window.mark("focus");
  },
  true,
);
document.addEventListener(
  "input",
  (event) => {
    if (event.target.name === "url" && event.target === document.activeElement && event.isTrusted)
      window.mark("address");
  },
  true,
);
function App() {
  const panels = useWorkspacePanels();
  const preview = useWorkspacePreview(
    services,
    { ...owner, project: { id: projectId } },
    panels,
    () => {
      throw Error("Browser failed");
    },
    true,
  );
  const { launch } = preview;
  const active = panels.view.panel || "files";
  const id = active.slice(8);
  window.closePages = async () => {
    window.sample = null;
    panels.hidePanel();
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    let state = await view.preview({ ...owner, operation: "state" });
    for (const page of [...state.workspace.pages].reverse()) {
      state = await view.preview({
        ...owner,
        operation: "release",
        pageId: page.pageId,
        userIntent: true,
      });
    }
    if (state.browser) throw Error("Session did not close");
  };
  return (
    <SidePane
      active={active}
      workspaceKey={projectId}
      ownerTaskId={threadId}
      names={[active]}
      onChange={() => {}}
      onHide={panels.hidePanel}
      canClose={() => true}
      dirtyFiles={{}}
      onSelect={(name) => {
        if (name === "preview") {
          window.mark("selected");
          void preview.openBrowser(true);
        }
      }}
      workspaceView={{ mode: "split", title: "Chat", onChange: () => {} }}
      render={() =>
        active === "preview" ? (
          <RuntimePanel
            key={launch.sequence}
            {...owner}
            launch={launch}
            request={services.browserRuntime}
            cancel={panels.hidePanel}
          />
        ) : active.startsWith("browser:") ? (
          <HostBrowserPanel
            key={id}
            {...owner}
            services={services}
            pageId={id}
            initialAddress={launch.addressFor(id)}
          />
        ) : (
          <div />
        )
      }
    />
  );
}
createRoot(document.getElementById("root")).render(
  <ApplicationIntlProvider>
    <App />
  </ApplicationIntlProvider>,
);
window.ready = () => browser.ready;
`;

async function run(page, { origin, standby }) {
  await page.addStyleTag({
    // 固定为 Host 初始 CSS 视口，首帧打点与第一次点击使用同一组坐标。
    content: `
      #root { display: flex }
      .workspace-side-panel { flex: 1 !important; max-width: none !important }
      .browser-view { width: 800px; flex: 0 0 600px }
    `,
  });
  const children = channel("child_process");
  let worker;
  // 在同一测试进程内观察真实 broker 启动的子进程。READY 投递到 Renderer 后打点，包含一次 IPC。
  const observe = ({ process: child }) => {
    child.once("spawn", () => {
      if (!child.spawnfile.endsWith("/areal-browser-worker")) return;
      let pending = "";
      const observeReady = (chunk) => {
        pending += chunk.toString("utf8");
        const lines = pending.split("\n");
        pending = lines.pop();
        if (!lines.some((line) => line === "READY" || line === "READY TEST")) return;
        child.stdout.off("data", observeReady);
        worker = child.pid;
        void page.evaluate(() => window.mark("workerReady")).catch(() => {});
      };
      child.stdout.on("data", observeReady);
    });
  };
  children.subscribe(observe);
  try {
    for (let index = 0; index < runs; index++) {
      let cold;
      for (const group of Object.keys(attempts)) {
        const path = "/startup/" + index + "/" + group;
        attempts[group]++;
        worker = undefined;
        let prepared;
        if (group === "standby") {
          await page.evaluate(() => window.closePages());
          await standby();
          prepared = worker;
          assert(prepared && prepared !== cold.worker);
          worker = undefined;
        }
        await page.evaluate(() => {
          window.armed = true;
        });
        await page.getByRole("button", { name: /打开侧边面板标签页|Open side panel tab/ }).click();
        const address = page.locator('.browser-surface:not(:has(canvas)) input[name="url"]');
        assert(
          await address.evaluate(
            (input) => document.activeElement === input && input.name === "url",
          ),
        );
        await page.keyboard.insertText(origin + path);
        await page.keyboard.press("Enter");
        await page.waitForFunction(() => {
          // 必须收到匹配当前侧栏视口的真实页面帧后才能点击。
          if (!window.sample?.paint || !window.sample.viewportReady) return false;
          const canvas = document.querySelector(".browser-view canvas");
          const pixel = canvas
            .getContext("2d")
            .getImageData(canvas.width / 4, canvas.height / 4, 1, 1).data;
          if (pixel[2] <= 110 || pixel[0] >= 80) return false;
          window.mark("navigated");
          return true;
        });
        const canvas = page.locator(".browser-view canvas");
        const box = await canvas.boundingBox();
        assert(box);
        await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
        await page.waitForFunction(() => window.sample?.inputAck);
        await page.waitForFunction(() => {
          const canvas = document.querySelector(".browser-view canvas");
          const pixel = canvas
            .getContext("2d")
            .getImageData(canvas.width / 4, canvas.height / 4, 1, 1).data;
          return pixel[1] > 180 && pixel[0] < 50;
        });
        const sample = await page.evaluate(() => window.sample);
        assert.equal(sample.phase, "ready");
        assert(sample.address < sample.opened, "input must precede open acknowledgement");
        assert.equal(sample.opens, 1);
        assert.equal(sample.navigations, 1);
        assert.equal(hits.get(path), 1);
        assert.equal(hits.get(path + "/clicked"), 1);
        assert.equal(Boolean(worker), group === "cold");
        assert(sample.focus && sample.address && sample.opened && sample.draw && sample.inputAck);
        if (group === "cold") {
          assert(sample.workerReady);
          cold = { ...sample, worker };
        } else if (group === "warm") {
          assert.equal(sample.session, cold.session);
          assert.notEqual(sample.page, cold.page);
        } else {
          assert.notEqual(sample.session, cold.session);
          assert.notEqual(sample.page, cold.page);
        }
        const row = {
          group,
          index,
          ...sample,
          worker: prepared ?? cold.worker,
          addressReady: sample.address,
          sessionOpen: sample.opened,
          firstFrame: sample.paint,
          focusAfterSelection: sample.focus - sample.selected,
          afterSelection: sample.address - sample.selected,
        };
        console.log(JSON.stringify(row));
        rows.push(row);
      }
      await page.evaluate(() => window.closePages());
    }
  } catch (error) {
    console.error(
      "Interrupted sample",
      [...hits.entries()].slice(-2),
      await page
        .evaluate(() => ({
          sample: window.sample,
          view: document.body.innerText.slice(0, 160),
        }))
        .catch(() => null),
    );
    throw error;
  } finally {
    children.unsubscribe(observe);
  }
}

function summary(group) {
  const samples = rows.filter((row) => row.group === group);
  const stages = {};
  for (const name of [
    "selected",
    "focus",
    "addressReady",
    "sessionOpen",
    "firstFrame",
    "address",
    "focusAfterSelection",
    "afterSelection",
    "status",
    "workerReady",
    "opened",
    "subscribed",
    "draw",
    "paint",
    "navigated",
    "viewportReady",
    "inputAck",
  ]) {
    const values = samples
      .map((row) => row[name])
      .filter(Number.isFinite)
      .sort((a, b) => a - b);
    if (!values.length) continue;
    const percentile = (p) => Number(values[Math.ceil(p * values.length) - 1].toFixed(2));
    stages[name] = {
      p50: percentile(0.5),
      p95: percentile(0.95),
      max: percentile(1),
      count: values.length,
    };
  }
  return {
    group,
    stages,
    completed: samples.length,
    failures: attempts[group] - samples.length,
    skipped: runs - attempts[group],
  };
}

try {
  await withBrowserCandidate({
    fixture(req, res) {
      if (!req.url.startsWith("/startup/")) return false;
      hits.set(req.url, (hits.get(req.url) ?? 0) + 1);
      res.setHeader("content-type", "text/html");
      res.end(
        `<button style="position:fixed;inset:0;width:100%;height:100%;background:#314785;color:white" onclick="this.textContent='1';this.style.background='#10db30';fetch(location.pathname+'/clicked')">0</button>`,
      );
      return true;
    },
    electronCandidate: (context) =>
      electronCandidate({
        ...context,
        probe: { contents, run: (page) => run(page, context) },
      }),
  });
} finally {
  console.log(JSON.stringify({ runs, results: Object.keys(attempts).map(summary) }));
}
for (const group of Object.keys(attempts)) assert(summary(group).stages.address.p95 <= 200, group);
assert(summary("standby").stages.firstFrame.p50 < summary("cold").stages.firstFrame.p50 * 0.6);
