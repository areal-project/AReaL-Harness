import assert from "node:assert/strict";
import { test } from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { createRendererSmokeServer } from "./support/vite-smoke-server.mjs";
const require = createRequire(new URL("../renderer/package.json", import.meta.url));
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const { IntlProvider } = require("react-intl");

const createTestServer = () =>
  createRendererSmokeServer({
    root: fileURLToPath(new URL("../renderer/", import.meta.url)),
    configFile: false,
    mode: undefined,
    plugins: [
      {
        name: "static-locale-preferences",
        enforce: "pre",
        resolveId(id, importer) {
          if (
            id.endsWith("/settings/applicationPreferences.js") &&
            importer?.endsWith("/i18n/IntlProvider.tsx")
          )
            return "\0static-locale-preferences";
        },
        load(id) {
          if (id === "\0static-locale-preferences")
            return 'export function useApplicationPreferences() { return { locale: "zh-CN" }; }';
        },
      },
    ],
    resolve: { alias: { "@": fileURLToPath(new URL("../renderer/src/", import.meta.url)) } },
    noDiscovery: true,
    include: [],
    server: { middlewareMode: true, watch: null },
    appType: "custom",
    oxc: { jsx: { runtime: "automatic" } },
  });

test("backend service settings keep lifecycle details and controls outside chat", async () => {
  const vite = await createTestServer();
  try {
    const { BackendServiceStatus } = await vite.ssrLoadModule("/src/BackendStatusNotice.tsx");
    const { catalogs } = await vite.ssrLoadModule("/src/i18n/messages.ts");
    const markup = (element) =>
      renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          { locale: "zh-CN", messages: catalogs["zh-CN"] },
          element,
        ),
      );
    const render = (props) =>
      markup(
        React.createElement(BackendServiceStatus, {
          connection: { state: "ready" },
          currentCommands: true,
          pending: false,
          error: "",
          onAction() {},
          ...props,
        }),
      );
    for (const [stage, reason, label] of [
      ["dispatchStarted", "admissionUnknown", "查看操作状态"],
      ["preparing", "preparing", "重新检查原操作"],
      ["unknown", "workspaceMissing", "找不到工作区目录"],
    ]) {
      const html = render({
        lifecycle: {
          phase: "blocked",
          requestId: "stop-1",
          blocker: {
            projectName: "book-demo",
            projectId: "canonical",
            workspace: "/tmp/book-demo",
            blockerRequestId: "original-1",
            method: "project.ensure",
            generation: "old",
            stage,
            reason,
          },
        },
      });
      assert.match(html, /book-demo/);
      assert.match(html, /后台仍在运行/);
      assert.ok(html.includes(label), html);
      // 操作回执只在收起的诊断面板里，工作区路径仍由原生设置折叠项承载。
      assert.match(html, /data-layout="stacked"/);
      const toggle = html.match(/<button[^>]*aria-label="详情"[^>]*>/)?.[0];
      assert.ok(toggle);
      assert.match(toggle, /aria-expanded="false"/);
      const panelId = toggle.match(/aria-controls="([^"]+)"/)?.[1];
      assert.ok(panelId);
      const panel = html.match(/<div[^>]*class="areal-disclosure-panel"[^>]*>/)?.[0];
      assert.ok(panel?.includes(`id="${panelId}"`));
      assert.match(panel, /\shidden\b/);
      const [visible, collapsed] = html.split(panel);
      assert.doesNotMatch(visible, /original-1|stop-1/);
      assert.match(collapsed, /class="feedback-detail">stop-1[^<]*original-1[^<]*<\/div>/);
      assert.match(collapsed, /复制诊断/);
      assert.match(
        html,
        /<details[^>]*><summary aria-expanded="false"[^>]*>[\s\S]*查看工作区[\s\S]*\/tmp\/book-demo[\s\S]*<\/details>/,
      );
      assert.doesNotMatch(html, /<details[^>]* open/);
      if (stage === "dispatchStarted") assert.doesNotMatch(html, /重新检查原操作|重试|重新发送/);
    }
    for (const busy of [false, true]) {
      assert.equal(
        render({ summary: { state: "running", busy } }),
        "",
        "ready services need no extra status panel",
      );
    }
    for (const [props, message, actions = [], diagnostic] of [
      [{ connection: { state: "unavailable" } }, "backend.unavailable", ["backend.reconnect"]],
      [{ currentCommands: false }, "backend.updateRequired"],
      [{ lifecycle: { phase: "acceptedPending" } }, "backend.operationPending", ["backend.check"]],
      [
        { lifecycle: { error: "生命周期操作失败" } },
        "backend.operationFailed",
        ["backend.check"],
        "生命周期操作失败",
      ],
      [
        { lifecycle: { phase: "admissionUnconfirmed", message: "正在核查停止回执" } },
        "backend.operationUnconfirmed",
        ["backend.check"],
        "正在核查停止回执",
      ],
      [{ connection: undefined, summary: { state: "stopped", busy: false } }, "backend.stopped"],
      [
        { connection: { state: "ready", recovery: "check" } },
        "backend.operationUnconfirmed",
        ["backend.check"],
      ],
    ]) {
      const html = render(props);
      assert.ok(html.includes(catalogs["zh-CN"][message]), message);
      assert.match(html, props.lifecycle?.error ? /role="alert"/ : /role="status"/);

      for (const action of actions) assert.ok(html.includes(catalogs["zh-CN"][action]), action);
      if (diagnostic) assert.ok(html.includes(diagnostic), diagnostic);
    }
  } finally {
    await vite.close();
  }
});
