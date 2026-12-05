import assert from "node:assert/strict";
import { test } from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { createServer } from "vite-plus";
const require = createRequire(new URL("../renderer/package.json", import.meta.url));
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const { IntlProvider } = require("react-intl");

const createTestServer = () =>
  createServer({
    root: fileURLToPath(new URL("../renderer/", import.meta.url)),
    configFile: false,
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
    optimizeDeps: { noDiscovery: true, include: [] },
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
    for (const busy of [false, true]) {
      assert.equal(
        render({ summary: { state: "running", busy } }),
        "",
        "ready services need no extra status panel",
      );
    }
    for (const [props, message, actions = [], diagnostic] of [
      [{ connection: { state: "unavailable" } }, "backend.unavailable", ["backend.reconnect"]],
      [{ update: { state: "pending" } }, "backend.updatePending", ["backend.update"]],
      [
        { update: { state: "pending", kind: "busy", message: "后台任务运行中" } },
        "backend.updatePending",
        ["backend.update"],
        "后台任务运行中",
      ],
      [
        { update: { state: "pending", kind: "unresolved", message: "原交接结果待确认" } },
        "backend.operationUnconfirmed",
        ["backend.check"],
        "原交接结果待确认",
      ],
      [
        { currentCommands: false, update: { state: "pending", kind: "busy", hostManaged: true } },
        "backend.updateAutomatic",
        ["backend.update"],
      ],
      [
        {
          currentCommands: false,
          update: { state: "pending", kind: "unresolved", hostManaged: true },
        },
        "backend.operationUnconfirmed",
        ["backend.check"],
      ],
      [{ update: { state: "applying" } }, "backend.updating", ["backend.updatingAction"]],
      [{ update: { state: "failed" } }, "backend.updateFailed", ["backend.update"]],
      [{ currentCommands: false }, "backend.updateRequired", ["backend.update"]],
      [
        { lifecycle: { error: "生命周期操作失败" } },
        "backend.operationFailed",
        ["backend.check"],
        "生命周期操作失败",
      ],
      [
        { lifecycle: { recovery: { message: "需要恢复原后台" } } },
        "backend.operationUnconfirmed",
        ["backend.recover", "backend.check"],
        "需要恢复原后台",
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
      assert.match(
        html,
        props.update?.state === "failed" || props.lifecycle?.error
          ? /role="alert"/
          : /role="status"/,
      );

      for (const action of actions) assert.ok(html.includes(catalogs["zh-CN"][action]), action);
      if (diagnostic) assert.ok(html.includes(diagnostic), diagnostic);
    }
  } finally {
    await vite.close();
  }
});
