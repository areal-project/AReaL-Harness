// @ts-check
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const {
  applyDesktopSessionNetworkPolicySafe,
  isLocalSafeUrl,
} = require("@areal/workbench/node/desktop-network");
const { WorkspaceNetworkPolicy } = require("./browser-network.cjs");
const { isProvablyUnrelatedPsLine } = require("../update/package-users.cjs");
const { BugReports } = require("./bug-reports.cjs");

test("applyDesktopSessionNetworkPolicySafe blocks external requests when CA file is missing and recovers without restart", async () => {
  /** @type {((details: {url:string}, respond: (r:{cancel:boolean})=>void)=>void)|null} */
  let handler = null;
  let closedCount = 0;
  const fakeSession = {
    async setProxy() {},
    async closeAllConnections() {
      closedCount++;
    },
    setCertificateVerifyProc() {},
    webRequest: {
      /** @param {unknown} _filter @param {((details: {url:string}, respond: (r:{cancel:boolean})=>void)=>void)|null} [listener] */
      onBeforeRequest(_filter, listener) {
        handler =
          typeof _filter === "function"
            ? /** @type {(details: {url:string}, respond: (r:{cancel:boolean})=>void)=>void} */ (
                _filter
              )
            : (listener ?? null);
      },
    },
  };
  const missingCa = path.join(os.tmpdir(), `nonexistent-ca-${Date.now()}.pem`);
  const failed = await applyDesktopSessionNetworkPolicySafe(/** @type {any} */ (fakeSession), {
    httpProxy: "http://127.0.0.1:7890",
    httpProxyCaCertPath: missingCa,
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.code, "ca_cert_invalid");
  assert.ok(closedCount >= 1);
  assert.ok(handler, "external request blocker must remain installed on CA failure");

  /** @param {string} url */
  const check = (url) => {
    let result = { cancel: false };
    assert.ok(handler);
    handler({ url }, (resp) => {
      result = resp;
    });
    return result.cancel;
  };
  assert.equal(check("https://example.com/api"), true, "external HTTPS must be blocked");
  assert.equal(check("http://external.test/"), true, "external HTTP must be blocked");
  assert.equal(check("areal-ui://app/index.html"), false, "local UI must stay allowed");
  assert.equal(
    check("http://127.0.0.1:43123/rpc"),
    false,
    "local loopback control must stay allowed",
  );

  // 用户在设置页清除无效 CA 后再次应用策略，应立即解除外连阻断。
  const recovered = await applyDesktopSessionNetworkPolicySafe(/** @type {any} */ (fakeSession), {
    httpProxy: "",
    httpProxyCaCertPath: "",
  });
  assert.equal(recovered.ok, true);
  assert.equal(handler, null, "external block must be cleared once policy succeeds");
});

test("WorkspaceNetworkPolicy composes externalNetworkBlocked with permits()", () => {
  const policy = new WorkspaceNetworkPolicy(
    () => [],
    () => false,
    () => true,
    () => null,
  );
  assert.equal(policy.permits({ url: "https://example.com/", resourceType: "mainFrame" }), true);
  policy.setExternalNetworkBlocked(true);
  assert.equal(policy.permits({ url: "https://example.com/", resourceType: "mainFrame" }), false);
  assert.equal(
    policy.permits({ url: "http://127.0.0.1:3000/doc", resourceType: "mainFrame" }),
    true,
  );
  policy.setExternalNetworkBlocked(false);
  assert.equal(policy.permits({ url: "https://example.com/", resourceType: "mainFrame" }), true);
  assert.equal(isLocalSafeUrl("http://localhost:8080/health"), true);
  assert.equal(isLocalSafeUrl("https://evil.example.com/"), false);
});

test("package-users distinguishes provably unrelated ps lines from potentially bundle-owned unparseable lines", () => {
  const bundle = "/Applications/AReaL Harness.app";
  const otherUid = (process.getuid?.() ?? 501) + 1000;
  // 其他 UID 的无关异常行可以安全跳过
  assert.equal(
    isProvablyUnrelatedPsLine(
      `  123   1  ${otherUid}  malformed-date  /usr/sbin/unrelated-daemon`,
      bundle,
    ),
    true,
  );
  // 同 UID 的无关僵尸进程行可安全跳过
  assert.equal(
    isProvablyUnrelatedPsLine(
      `  456   1  ${process.getuid?.() ?? 501}  weird  (some-tool) <defunct>`,
      bundle,
    ),
    true,
  );
  // 恰好包含本安装包路径的坏行必须保守阻断
  assert.equal(
    isProvablyUnrelatedPsLine(
      `  789   1  ${process.getuid?.() ?? 501}  malformed-date  /Applications/AReaL Harness.app/Contents/MacOS/AReaL Harness`,
      bundle,
    ),
    false,
  );
  // 无法解析 UID 的完全乱码行必须保守阻断
  assert.equal(isProvablyUnrelatedPsLine("??? unparseable line ???", bundle), false);
});

test("BugReports.list skips a single corrupt JSON file while listing healthy reports", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "areal-bugreports-slice2-"));
  try {
    const validId = "11111111-1111-4111-8111-111111111111";
    const corruptId = "22222222-2222-4222-8222-222222222222";
    await fs.writeFile(
      path.join(dir, `${validId}.json`),
      JSON.stringify({
        schemaVersion: 1,
        id: validId,
        createdAt: "2026-12-03T10:00:00.000Z",
        state: "local-only",
        description: "healthy report",
        screenshots: [],
        diagnostics: null,
      }),
    );
    await fs.writeFile(path.join(dir, `${corruptId}.json`), "{corrupt json");
    const store = new BugReports({
      root: dir,
      collect: async () => /** @type {any} */ ({}),
      normalizeImage: (x) => x,
    });
    const listed = await store.command({ operation: "list" });
    assert.ok("reports" in listed && Array.isArray(listed.reports));
    assert.equal(listed.reports.length, 1);
    assert.equal(listed.reports[0].id, validId);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
