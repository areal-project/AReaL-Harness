import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

export function commandAudit(group, origin) {
  const events = [];
  const ids = new Map();
  const refs = new Map();
  const status = [];
  const unsafe = new Set(["evaluate", "recordingStart", "recordingStatus", "recordingCancel"]);
  const expected = new Set();
  function site(req, res) {
    if (req.url.startsWith("/event/")) {
      events.push(req.url.slice(7));
      res.writeHead(204).end();
      return true;
    }
    if (!["/commands", "/fields", "/other"].includes(req.url)) return false;
    res.setHeader("content-type", "text/html");
    // 让整页尺寸由夹具决定，避免系统滚动条占用 15 CSS 像素时缩窄文档。
    res.end(`<style>body{margin:0;width:800px;height:1010px}button,input,select{display:block;width:160px;height:44px;margin:0}</style>
    <button id="press" onclick="fetch('/event/click')">Click here</button>
    <button id="dialog" onclick="setTimeout(()=>fetch('/event/'+confirm('Held')),60)">Confirm</button>
    ${req.url === "/fields" ? '<input id="draft" aria-label="Draft"><input type=checkbox id="check" aria-label="Check"><select id="select" aria-label="Choice"><option value="a">First</option><option value="b">Second</option></select>' : ""}
    <script>
    onkeydown=e=>fetch('/event/key-'+e.key);
    onwheel=()=>fetch('/event/wheel');
    onpointerup=()=>fetch('/event/up');
    oninput=e=>fetch('/event/'+e.target.id+'-'+(e.target.type==='checkbox'?e.target.checked:e.target.value));
    </script>`);
    return true;
  }
  const tasks = [];
  const add = (method, params = {}) => {
    tasks.push((pageId) => {
      if (!ids.has("original")) ids.set("original", pageId);
      const command = { method, ...(typeof params === "function" ? params(pageId) : params) };
      return { operation: "command", parameters: { pageId, command } };
    });
    expected.add(method);
  };
  const locator = (selector, operation, options = {}) =>
    add("playwright", { action: { name: "locator", selector, operation, ...options } });
  const wait = (timeoutMs) => add("playwrightWaitForTimeout", { timeoutMs });
  const go = (path) => add("navigate", { url: origin + path });
  const ref = (name) => {
    const id = refs.get(name);
    assert(id, "Missing " + name);
    return id;
  };
  const active = (tabId) => ({ tabId });
  go("/commands");
  if (group === "tabs") {
    add("getState");
    add("capabilities");
    add("nameSession", { name: "Scoped tabs" });
    add("list");
    add("listUserTabs");
    add("browserVisibilitySet", { visible: false });
    add("browserVisibilityGet");
    add("browserVisibilitySet", { visible: true });
    add("browserViewportSet", { width: 640, height: 480 });
    add("browserViewportReset");
    add("newTab");
    add("markDeliverable", active);
    add("finalize", active);
    add("markHandoff", active);
    add("activateTab", () => active(ids.get("original")));
    add("claimTab", active);
    add("finalizeTabs", (pageId) => ({ keep: [{ tabId: pageId, status: "deliverable" }] }));
    add("newTab");
    add("close", active);
    add("cancelRequest", { requestId: "absent" });
    add("turnEnded");
  } else if (group === "input") {
    add("snapshot");
    add("hover", () => ({ ref: ref("Click here") }));
    add("click", () => ({ ref: ref("Click here") }));
    locator("#press", "click");
    add("elementInfo", { x: 20, y: 20 });
    add("press", { key: "ArrowLeft" });
    add("cuaKeypress", { keys: ["ArrowRight"] });
    const from = { x: 205, y: 25 },
      to = { x: 305, y: 95 };
    add("drag", { from, to });
    add("cuaDrag", { path: [to, from] });
    add("scroll", { y: 20 });
    add("cuaScroll", { ...to, scrollX: 0, scrollY: 25 });
    add("domCuaScroll", { scrollX: 0, scrollY: 30 });
    go("/fields");
    add("snapshot");
    add("type", () => ({ ref: ref("Draft"), text: "Draft" }));
    add("check", () => ({ ref: ref("Check"), checked: true }));
    add("select", () => ({ ref: ref("Choice"), values: ["b"] }));
    locator("#draft", "fill", { value: "Filled" });
    locator("#check", "setChecked", { checked: false });
    wait(100);
  } else if (group === "privacy") {
    go("/other");
    add("back");
    add("forward");
    add("reload");
    add("screenshot");
    add("screenshot", { fullPage: true });
    add("screenshot", { clip: { x: 0, y: 0, width: 50, height: 50 } });
    add("playwright", { action: { name: "elementScreenshot", x: 20, y: 20 } });
    add("playwright", { action: { name: "domSnapshot" } });
    for (const accept of [true, false]) {
      locator("#dialog", "click");
      wait(150);
      add("getDialog");
      if (accept) {
        add("handleDialog", { accept });
        add("getDialog");
      }
      add("handleDialog", { accept });
    }
    add("evaluate", { expression: "fetch('/event/raw')" });
    add("playwright", {
      action: { name: "evaluate", expression: "fetch('/event/raw')", expressionKind: "string" },
    });
    add("recordingStart", {
      options: { actions: [{ type: "wait", durationMs: 1000 }], maxDurationMs: 5000 },
    });
    add("recordingStatus", { recordingId: "refused", outputPath: "automation/refused.webm" });
    add("recordingCancel", { recordingId: "refused" });
  } else throw Error("Unknown command group");
  go("/");
  return {
    tasks,
    site,
    status,
    inspect(command, result) {
      const denied = unsafe.has(command.method) || command.action?.name === "evaluate";
      const text = result.contentItems?.[0]?.text;
      if (denied) {
        assert.equal(result.success, false);
        assert.equal(result.structuredContent.code, "privacy_blocked");
      } else if (command.method === "screenshot" || command.action?.name === "elementScreenshot") {
        assert(result.bytes && result.captureId);
        const png = Buffer.from(result.bytes, "base64");
        assert.equal(png.readUint32BE(16), command.clip ? 50 : command.action ? 160 : 800);
        assert.equal(
          png.readUint32BE(20),
          command.fullPage ? 1010 : command.clip ? 50 : command.action ? 44 : 600,
        );
      } else {
        assert.equal(result.success, true, command.method + " " + text);
        const data = JSON.parse(text);
        if (command.method === "snapshot") {
          refs.clear();
          for (const node of data.nodes) if (node.ref) refs.set(node.name, node.ref);
        }
        if (command.method === "getDialog") assert.equal(data.value.type, "confirm");
        if (command.method === "browserVisibilityGet") assert.equal(data.value.visible, false);
        if (command.method === "list") assert.equal(data.value.sessionName, "Scoped tabs");
        if (command.method === "browserViewportSet") assert.equal(data.viewport.width, 640);
        if (command.method === "browserViewportReset") assert.equal(data.viewport.width, 800);
        if (command.method === "activateTab") assert.equal(data.pageId, ids.get("original"));
        if (command.method === "close" || command.method === "finalizeTabs")
          assert.equal(data.tabs.length, 1);
      }
      status.push({ method: command.method, action: command.action?.name, refused: denied });
      return denied;
    },
    verify() {
      for (const method of expected) assert(status.some((item) => item.method === method));
      assert(!events.includes("raw"));
      if (group === "privacy")
        assert.deepEqual(
          events.filter((e) => e === "true" || e === "false"),
          ["true", "false"],
        );
      if (group === "input") {
        for (const event of [
          "click",
          "key-ArrowLeft",
          "key-ArrowRight",
          "wheel",
          "draft-Draft",
          "draft-Filled",
          "check-true",
          "check-false",
          "select-b",
        ])
          assert(events.includes(event), JSON.stringify(events));
        assert.equal(events.filter((e) => e === "click").length, 1);
      }
      return { group, status, events };
    },
  };
}

export function runAudits() {
  const require = createRequire(import.meta.url);
  const { supportedMethods } = require("../../../packages/browser-automation/dist/index.cjs");
  const script = fileURLToPath(
    new URL("../../../scripts/shared-host-schedule-smoke.mjs", import.meta.url),
  );
  const covered = new Set();
  for (const group of ["input", "privacy", "tabs"]) {
    const stdout = execFileSync(
      process.execPath,
      [script, "--ask-preset", "--tool-audit", "--commands", group],
      { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
    );
    console.log(stdout);
    const record = JSON.parse(stdout.trim().split("\n").at(-1));
    const { commands } = require(record.root + "/result.json");
    for (const item of commands.status) covered.add(item.method);
  }
  assert.deepEqual([...covered].sort(), [...supportedMethods].sort());
}
