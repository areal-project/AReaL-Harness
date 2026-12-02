import assert from "node:assert/strict";
import { test } from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { createServer } from "vite-plus";
const require = createRequire(new URL("../renderer/package.json", import.meta.url));
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const { IntlProvider } = require("react-intl");

test("Phone connection settings keep the main path short and the network consent in advanced settings", async () => {
  const vite = await createServer({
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
  try {
    const { MobileSettings } = await vite.ssrLoadModule("/src/settings/MobileSettings.tsx");
    const { MobileDevices } = await vite.ssrLoadModule("/src/settings/MobileDevices.tsx");
    const { GrantReview, fingerprintGroups } = await vite.ssrLoadModule(
      "/src/settings/RemoteGrantReview.tsx",
    );
    const { catalogs } = await vite.ssrLoadModule("/src/i18n/messages.ts");
    const render = (element) =>
      renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          { locale: "zh-CN", messages: catalogs["zh-CN"] },
          element,
        ),
      );
    const html = render(
      React.createElement(MobileSettings, { action: async () => ({}), projects: [] }),
    );
    // 默认路径自动发现内网入口；已有外部服务的登记收进渐进展开区域。
    assert.match(html, /还没有开启手机连接/);
    assert.match(html, /开启内网连接/);
    assert.match(html, /部署到 Linux 服务器/);
    assert.match(html, /使用已有外部服务/);
    assert.match(html, /aria-label="Relay HTTPS 来源"/);
    assert.match(html, /管理员一次性登记码/);
    assert.match(html, /type="password"/);
    assert.match(html, /我信任此 HTTPS 来源/);
    assert.match(html, /disabled=""[^>]*>开启手机连接/);
    assert.doesNotMatch(html, /aria-label="配对入口"/);
    assert.doesNotMatch(html, /选择连接方式/);
    assert.doesNotMatch(html, />添加设备</, "add device needs a ready entry");
    assert.match(html, /还没有设备/);
    assert.match(html, /中继方式与高级选项/);
    assert.ok(
      html.indexOf("还没有设备") < html.indexOf("中继方式与高级选项"),
      "device list should appear above folded relay options",
    );
    // 高级网络设置仍保留原有确认流程。
    assert.match(html, /高级网络设置/);
    assert.match(html, /Tailscale Serve/);
    assert.match(html, /Tailscale Funnel · 公网/);
    assert.match(html, /aria-label="手机访问方式"/);
    assert.match(html, /连接详情与诊断/);
    assert.match(html, /手机连接待验证/);
    assert.match(html, /会让入口可从互联网访问/);
    assert.match(html, /配对仍需指纹和桌面确认/);
    assert.match(html, /disabled=""[^>]*>生成公网 Funnel 方案/);
    assert.match(html, /disabled=""[^>]*>生成恢复私人入口方案/);
    assert.match(html, /disabled=""[^>]*>保存组织 HTTPS 来源/);
    assert.match(html, /disabled=""[^>]*>生成 Serve 方案/);
    assert.match(html, /组织 HTTPS/);
    assert.match(html, /手机.*tailnet/);
    assert.match(html, /本机检测成功不代表手机能连接/);
    assert.match(html, /生成方案后，确认再应用/);
    assert.match(html, /后台离线/);
    assert.match(html, />启用本机入口</);

    const devices = render(
      React.createElement(MobileDevices, {
        devices: [
          {
            devicePeerId: "phone",
            displayName: "我的 iPhone",
            clientKind: "ios",
            projectIds: ["a", "b"],
            capabilities: ["observe", "review", "submit"],
            revision: 1,
            status: "active",
            pushRegistered: true,
            online: true,
          },
          {
            devicePeerId: "laptop",
            displayName: "Chrome · macOS (2)",
            projectIds: ["a"],
            capabilities: ["observe", "review"],
            revision: 1,
            status: "reviewRequired",
            online: false,
            lastSeenAt: null,
          },
          {
            devicePeerId: "old",
            displayName: "Chrome · macOS",
            projectIds: [],
            capabilities: [],
            revision: 2,
            status: "revoked",
            revokedAt: Date.UTC(2026, 9, 20),
          },
        ],
        projects: [],
        busy: false,
        run: async () => ({}),
        reconnectUrl: "",
      }),
    );
    // 设备行四列；已撤销的设备不混在可用列表里。
    assert.equal(devices.match(/class="remote-device-row"/g)?.length, 3);
    assert.match(devices, /2 台可用/);
    assert.match(devices, /我的 iPhone<\/strong><small>iPhone · 2 个项目 · 在线 · 推送已开/);
    assert.match(devices, /Chrome · macOS \(2\)<\/strong><small>浏览器 · 1 个项目<\/small>/);
    assert.match(devices, /需重新确认/);
    assert.match(devices, /aria-label="我的 iPhone 的更多操作"/);
    assert.match(devices, /已撤销的设备（1）/);
    assert.match(devices, /清除记录/);
    assert.doesNotMatch(devices, /Web browser|管理权限/);
    const activeList = devices.slice(0, devices.indexOf("已撤销的设备"));
    assert.doesNotMatch(activeList, /data-status="revoked"/);

    const review = render(
      React.createElement(GrantReview, {
        device: { id: "12D3KooWAbCdEfGh", name: "Safari · iOS" },
        projects: [{ id: "only", name: "workspace" }],
        pending: true,
        busy: false,
        run: async () => ({}),
      }),
    );
    assert.deepEqual(fingerprintGroups("12D3KooWAbCdEfGh"), ["12D3", "KooW", "AbCd", "EfGh"]);
    assert.match(review, /<span>12D3<\/span><span>KooW<\/span>/);
    assert.match(review, /aria-label="确认设备 12D3KooWAbCdEfGh"/);
    assert.match(
      review,
      /type="checkbox"[^>]*checked=""[^>]*\/>workspace/,
      "the only project is preselected",
    );
    assert.match(review, />允许连接</);
    assert.match(review, />拒绝</);
  } finally {
    await vite.close();
  }
});

test("relay enrollment retains failed input and invitations render QR images in a browser", async () => {
  const appRequire = createRequire(new URL("../app/package.json", import.meta.url));
  const { chromium } = appRequire("playwright-core");
  const relayQr = await appRequire("qrcode").toDataURL("https://relay.example.org/#invite=test");
  const localQr = await appRequire("qrcode").toDataURL("http://127.0.0.1:43123/#invite=test");
  const nativePayload =
    "http://192.168.50.20:47820/#host=test&room=" + "a".repeat(64) + "&invite=test&local=1";
  const nativeQr = await appRequire("qrcode").toDataURL(nativePayload);
  const vite = await createServer({
    root: fileURLToPath(new URL("../renderer/", import.meta.url)),
    configFile: fileURLToPath(new URL("../renderer/vite.config.ts", import.meta.url)),
    plugins: [
      {
        name: "remote-settings-browser-fixture",
        configureServer(server) {
          server.middlewares.use(async (request, response, next) => {
            if (request.url !== "/remote-settings-test") return next();
            response.setHeader("Content-Type", "text/html");
            response.end(
              await server.transformIndexHtml(
                request.url,
                '<html class="dark"><body><div id="root"></div><script type="module" src="/remote-settings-fixture.jsx"></script></body></html>',
              ),
            );
          });
        },
        resolveId(id) {
          if (id === "/remote-settings-fixture.jsx") return "\0remote-settings-fixture.jsx";
        },
        load(id) {
          if (id !== "\0remote-settings-fixture.jsx") return;
          return `
          import React from 'react';
          import { createRoot } from 'react-dom/client';
          import { IntlProvider } from 'react-intl';
          import { catalogs } from '/src/i18n/messages.ts';
          import { MobileSettings } from '/src/settings/MobileSettings.tsx';
          import '/src/styles.css';
          import '/src/workbench.css';
          let state = { deviceGrants: [], pending: [], directEnabled: true,
            directUrl: 'http://127.0.0.1:43123', directHostId: 'test-host' };
          window.requests = [];
          const action = async (_, request) => {
            window.requests.push(request);
            if (request.operation === 'status' && window.failPhoneStatus) {
              window.failedPhoneStatus = true;
              throw new Error('Status unavailable');
            }
            if (request.operation === 'relayServiceStartLocal' && window.relayFailureCode)
              throw Object.assign(new Error('Private Keychain diagnostic'), { code: window.relayFailureCode });
            if (request.operation === 'enable') {
              await new Promise(resolve => { window.finishEnrollment = resolve; });
              if (!window.enrollmentSucceeds) throw new Error('Enrollment rejected');
              state = { ...state, enabled: true, connected: true, relay: request.relay };
            }
            if (request.operation === 'relayServiceStartLocal') state = { ...state, enabled: true, connected: true, relay: 'http://192.168.50.20:47820', relayService: { local: { phase: 'running', address: 'http://192.168.50.20:47820' }, profiles: [] } };
            if (request.operation === 'pair') return {
              payload: state.relay?.startsWith('http:') ? ${JSON.stringify(nativePayload)} : state.enabled ? 'https://relay.example.org/#invite=test' : 'http://127.0.0.1:43123/#invite=test',
              qr: state.relay?.startsWith('http:') ? ${JSON.stringify(nativeQr)} : state.enabled ? ${JSON.stringify(relayQr)} : ${JSON.stringify(localQr)}, expiresAt: Date.now() + 120000
            };
            return structuredClone(state);
          };
          createRoot(document.getElementById('root')).render(
            React.createElement(IntlProvider, { locale: 'zh-CN', messages: catalogs['zh-CN'] },
              React.createElement(MobileSettings, { action, projects: [] }))
          );`;
        },
      },
    ],
    resolve: { alias: { "@": fileURLToPath(new URL("../renderer/src/", import.meta.url)) } },
    server: { host: "127.0.0.1", port: 0 },
    oxc: { jsx: { runtime: "automatic" } },
  });
  let browser;
  try {
    await vite.listen();
    browser = await chromium.launch({
      headless: true,
      ...(process.env.AREAL_GUI_TEST_BROWSER
        ? { executablePath: process.env.AREAL_GUI_TEST_BROWSER }
        : { channel: "chrome" }),
    });
    const page = await browser.newPage({ viewport: { width: 1280, height: 960 } });
    page.setDefaultTimeout(15000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`${vite.resolvedUrls.local[0]}remote-settings-test`);
    await page.locator("summary").filter({ hasText: "中继方式与高级选项" }).click();
    await page.locator("summary").filter({ hasText: "使用已有外部服务" }).click();
    const origin = page.getByRole("textbox", { name: "Relay HTTPS 来源" });
    const code = page.getByLabel("管理员一次性登记码", { exact: true });
    const consent = page.locator(".remote-relay-consent input").first();
    await origin.fill("https://relay.example.org");
    await code.fill("test-enrollment-code");
    await consent.check();
    await page.getByRole("button", { name: "开启手机连接", exact: true }).click();
    await page.getByRole("button", { name: "正在登记中继…" }).waitFor();
    assert.equal(await code.inputValue(), "test-enrollment-code");
    await page.evaluate(() => window.finishEnrollment());
    // 界面只显示错误文案表里的用户文案，不透出后台原文。
    const failure = page.getByRole("alert").first();
    await failure.waitFor();
    assert.doesNotMatch(await failure.innerText(), /Enrollment rejected/);
    assert.equal(await code.inputValue(), "test-enrollment-code");
    assert.equal(await origin.inputValue(), "https://relay.example.org");
    assert.equal(await consent.isChecked(), true);
    // 轮询后失败输入仍保留，旧本机邀请也有二维码和明确的使用限制。
    await page.waitForFunction(
      () => window.requests.filter((r) => r.operation === "status").length >= 2,
    );
    assert.equal(await code.inputValue(), "test-enrollment-code");
    await page.getByRole("button", { name: "添加设备", exact: true }).click();
    const image = page.getByRole("img", { name: "手机配对二维码" });
    await image.waitFor();
    await page.waitForFunction(
      () => document.querySelector(".remote-invitation img")?.naturalWidth > 0,
    );
    assert.match(await page.getByRole("dialog").innerText(), /仅供这台电脑的浏览器使用/);
    assert.match(await page.getByRole("dialog").innerText(), /正在等待本机浏览器/);
    await page.getByRole("button", { name: "关闭弹窗" }).click();
    await page.evaluate(() => {
      window.enrollmentSucceeds = true;
    });
    await page.getByRole("button", { name: "开启手机连接", exact: true }).click();
    await page.getByRole("button", { name: "正在登记中继…" }).waitFor();
    await page.evaluate(() => window.finishEnrollment());
    const enrolledStatus = page
      .getByRole("status")
      .filter({ hasText: "已登记中继 relay.example.org" });
    await enrolledStatus.waitFor();
    assert.match(await enrolledStatus.innerText(), /注册码已使用，无需再次填写/);
    await page.getByRole("button", { name: "添加设备", exact: true }).click();
    await image.waitFor();
    assert.match(await page.getByRole("dialog").innerText(), /用手机扫描二维码/);
    assert.equal(
      await page.getByLabel("配对链接", { exact: true }).inputValue(),
      "https://relay.example.org/#invite=test",
    );
    await page.getByRole("button", { name: "关闭弹窗" }).click();
    await page.evaluate(() => {
      window.relayFailureCode = "storageAuthorizationRequired";
    });
    await page.getByRole("button", { name: "开启内网连接", exact: true }).click();
    const keychainError = page.getByRole("alert").filter({ hasText: "请在钥匙串访问中授权后重试" });
    await keychainError.waitFor();
    await page.evaluate(() => {
      window.failPhoneStatus = true;
    });
    await page.waitForFunction(() => window.failedPhoneStatus);
    await page.evaluate(
      () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
    );
    assert.match(await keychainError.textContent({ timeout: 1000 }), /macOS 钥匙串未授权/);
    await page.evaluate(() => {
      window.failPhoneStatus = false;
      window.relayFailureCode = "remoteCredentialUnreadable";
    });
    const startLocal = page.getByRole("button", { name: "开启内网连接", exact: true });
    await startLocal.click();
    const recovery = page.getByRole("alert").filter({ hasText: "无法解密手机连接凭据" });
    await recovery.waitFor();
    assert.match(await recovery.innerText(), /从同份备份恢复|重新配置并配对/);
    await page.evaluate(() => {
      window.relayFailureCode = "COMMAND_FAILED";
    });
    await startLocal.click();
    await page.evaluate(
      () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
    );
    assert.match(await recovery.textContent({ timeout: 1000 }), /无法解密手机连接凭据/);
    await page.evaluate(() => {
      window.relayFailureCode = "";
    });
    await startLocal.click();
    await page.getByRole("status").filter({ hasText: "本机服务运行中" }).waitFor();
    assert.equal(await recovery.count(), 0);
    await page.getByRole("button", { name: "添加设备", exact: true }).click();
    await image.waitFor();
    assert.match(await page.getByRole("dialog").innerText(), /AReaL Remote App/);
    assert.match(await page.getByRole("dialog").innerText(), /内网或 VPN/);
    assert.equal(await page.getByLabel("配对链接", { exact: true }).inputValue(), nativePayload);
    if (process.env.AREAL_REMOTE_SETTINGS_SCREENSHOT)
      await page.screenshot({ path: process.env.AREAL_REMOTE_SETTINGS_SCREENSHOT, fullPage: true });
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    await vite.close();
  }
});

test("hosted Bot relay drives the default onboarding path, inline sign-in, migration notice, and offline fallback", async () => {
  const appRequire = createRequire(new URL("../app/package.json", import.meta.url));
  const { chromium } = appRequire("playwright-core");
  const hostedQr = await appRequire("qrcode").toDataURL(
    "https://gateway.example.org/bot/relay/#host=h1&room=r1&invite=i1",
  );
  const vite = await createServer({
    root: fileURLToPath(new URL("../renderer/", import.meta.url)),
    configFile: fileURLToPath(new URL("../renderer/vite.config.ts", import.meta.url)),
    plugins: [
      {
        name: "hosted-relay-browser-fixture",
        configureServer(server) {
          server.middlewares.use(async (request, response, next) => {
            if (request.url !== "/hosted-relay-test") return next();
            response.setHeader("Content-Type", "text/html");
            response.end(
              await server.transformIndexHtml(
                request.url,
                '<html class="dark"><body><div id="root"></div><script type="module" src="/hosted-relay-fixture.jsx"></script></body></html>',
              ),
            );
          });
        },
        resolveId(id) {
          if (id === "/hosted-relay-fixture.jsx") return "\0hosted-relay-fixture.jsx";
        },
        load(id) {
          if (id !== "\0hosted-relay-fixture.jsx") return;
          return `
          import React from 'react';
          import { createRoot } from 'react-dom/client';
          import { IntlProvider } from 'react-intl';
          import { catalogs } from '/src/i18n/messages.ts';
          import { MobileSettings } from '/src/settings/MobileSettings.tsx';
          import '/src/styles.css';
          import '/src/workbench.css';
          let signedIn = false;
          let state = {
            enabled: false,
            connected: false,
            relay: '',
            relayError: '',
            directEnabled: false,
            deviceGrants: [],
            pending: [],
            relayService: {
              local: { phase: 'stopped', address: '', error: '', version: '' },
              deployment: null,
              job: null,
              botGateway: {
                available: false,
                configured: true,
                signedIn: false,
                source: 'default',
                migratedFromLocal: true,
                relayBase: 'https://gateway.example.org/bot/relay',
              },
              profiles: [],
            },
          };
          window.setHostedOffline = () => {
            state = {
              ...state,
              enabled: true,
              connected: false,
              relay: 'https://gateway.example.org/bot/relay',
              relayError: '无法连接默认托管中继，请确认已接入公司网络或开启 VPN；同局域网下也可临时切回本机中继',
              relayService: {
                ...state.relayService,
                botGateway: {
                  ...state.relayService.botGateway,
                  available: true,
                  signedIn: true,
                  migratedFromLocal: true,
                },
                profiles: [{ origin: 'https://gateway.example.org/bot/relay', kind: 'bot', active: true }],
              },
            };
          };
          const bots = {
            available: () => true,
            login: async ({ username }) => {
              signedIn = true;
              state = {
                ...state,
                relayService: {
                  ...state.relayService,
                  botGateway: {
                    ...state.relayService.botGateway,
                    available: true,
                    signedIn: true,
                    migratedFromLocal: false,
                  },
                },
              };
              return { ok: true, status: 200, user: { id: 'u1', username, displayName: username, avatarColor: '#fff', status: 'active' } };
            },
            register: async () => ({ ok: true, status: 201 }),
          };
          window.hostedEnableMode = 'connected';
          window.requests = [];
          const action = async (_, request) => {
            window.requests.push(request);
            if (request.operation === 'enable' && request.authMode === 'bot') {
              if (window.hostedEnableMode === 'fail') {
                throw new Error('Unable to reach hosted relay');
              }
              const isConnected = window.hostedEnableMode === 'connected';
              state = {
                ...state,
                enabled: true,
                connected: isConnected,
                relay: 'https://gateway.example.org/bot/relay',
                relayError: isConnected ? '' : '无法连接默认托管中继，请确认已接入公司网络或开启 VPN；同局域网下也可临时切回本机中继',
                relayService: {
                  ...state.relayService,
                  botGateway: { ...state.relayService.botGateway, available: signedIn, signedIn },
                  profiles: [{ origin: 'https://gateway.example.org/bot/relay', kind: 'bot', active: true }],
                },
              };
            }
            if (request.operation === 'relayServiceStartLocal') {
              state = {
                ...state,
                enabled: true,
                connected: true,
                relay: 'http://192.168.50.20:47820',
                relayError: '',
                relayService: {
                  ...state.relayService,
                  local: { phase: 'running', address: 'http://192.168.50.20:47820', error: '', version: '' },
                  profiles: [{ origin: 'http://192.168.50.20:47820', kind: 'local', active: true }],
                },
              };
            }
            if (request.operation === 'pair') {
              return {
                payload: 'https://gateway.example.org/bot/relay/#host=h1&room=r1&invite=i1',
                qr: ${JSON.stringify(hostedQr)},
                expiresAt: Date.now() + 120000,
              };
            }
            return structuredClone(state);
          };
          createRoot(document.getElementById('root')).render(
            React.createElement(IntlProvider, { locale: 'zh-CN', messages: catalogs['zh-CN'] },
              React.createElement(MobileSettings, { action, projects: [], bots }))
          );`;
        },
      },
    ],
    resolve: { alias: { "@": fileURLToPath(new URL("../renderer/src/", import.meta.url)) } },
    server: { host: "127.0.0.1", port: 0 },
    oxc: { jsx: { runtime: "automatic" } },
  });
  let browser;
  try {
    await vite.listen();
    browser = await chromium.launch({
      headless: true,
      ...(process.env.AREAL_GUI_TEST_BROWSER
        ? { executablePath: process.env.AREAL_GUI_TEST_BROWSER }
        : { channel: "chrome" }),
    });
    const page = await browser.newPage({ viewport: { width: 1280, height: 960 } });
    page.setDefaultTimeout(15000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`${vite.resolvedUrls.local[0]}hosted-relay-test`);
    // 未登录态：主按钮引导登录 Bot，且展示本机中继已暂停的迁移提示。
    await page.getByRole("button", { name: "登录 Bot 账号开启手机连接", exact: true }).waitFor();
    await page.getByRole("status").filter({ hasText: "原默认本机中继已暂停" }).waitFor();
    // 1. 首次登记网络失败（!state.enabled）时，主卡也必须出现快捷切回本机局域网中继按钮。
    await page.evaluate(() => {
      window.hostedEnableMode = "fail";
    });
    await page.getByRole("button", { name: "登录 Bot 账号开启手机连接", exact: true }).click();
    await page.getByLabel("用户名", { exact: true }).fill("alice");
    await page.getByLabel("密码", { exact: true }).fill("secret123");
    await page.getByRole("button", { name: "登录并开启手机连接", exact: true }).click();
    const fallbackBtn = page.getByRole("button", { name: "临时切回本机局域网中继", exact: true });
    await fallbackBtn.waitFor();

    // 2. 等待托管中继建连期间手动切回本机，旧轮询必须取消且不得误弹二维码。
    await page.evaluate(() => {
      window.hostedEnableMode = "connecting";
    });
    await page.getByRole("button", { name: "开启并添加手机", exact: true }).click();
    await fallbackBtn.waitFor();
    await fallbackBtn.click();
    await page.getByRole("status").filter({ hasText: "已选择本机 Relay" }).waitFor();
    await page.waitForTimeout(900);
    assert.equal(
      await page.getByRole("dialog").count(),
      0,
      "stale hosted wait must not open QR after switching to local",
    );

    // 3. 托管中继成功连接时，一键开启直接弹出二维码。
    await page.evaluate(() => {
      window.hostedEnableMode = "connected";
    });
    await page.evaluate(() => window.setHostedOffline());
    await fallbackBtn.waitFor();
    assert.match(await page.locator(".remote-status-text").innerText(), /公司网络或开启 VPN/);
    await fallbackBtn.click();
    await page.getByRole("status").filter({ hasText: "已选择本机 Relay" }).waitFor();
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    await vite.close();
  }
});
