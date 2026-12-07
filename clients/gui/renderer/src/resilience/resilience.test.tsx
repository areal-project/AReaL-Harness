import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, beforeEach } from "vite-plus/test";
import { ErrorBoundary } from "./ErrorBoundary.js";
import {
  clearRendererErrorRecords,
  extractProductStackFrames,
  getRendererErrorRecords,
  installGlobalRendererErrorCapture,
  recordRendererError,
} from "./rendererErrorBuffer.js";
import {
  buildMinimalRedactedSummary,
  buildPrefilledGithubIssueUrl,
  openFeedbackUrl,
  registerExternalOpener,
} from "./feedbackLinks.js";
import {
  clearCrashBreaker,
  consumeSkipRestoredSession,
  recordRootRenderCrash,
} from "./crashBreaker.js";
import {
  readSubmissionIdentityJson,
  safeReadPreferenceJson,
  safeWritePreference,
  writeSubmissionIdentity,
} from "./safeStorage.js";
import {
  resolveInitialLocation,
  resolveSynchronizedThread,
} from "../state/useSessionNavigation.js";
import { composerDraftStorage, flushComposerDrafts } from "../composerDraftStorage.js";

function installMemoryStorage(options?: { failKey?: string; failAllWrites?: boolean }) {
  const map = new Map<string, string>();
  const storage: Storage = {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.has(key) ? (map.get(key) ?? null) : null;
    },
    key(index: number) {
      return [...map.keys()][index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      if (options?.failAllWrites || (options?.failKey && key === options.failKey)) {
        throw Object.assign(new Error("Quota exceeded"), { name: "QuotaExceededError" });
      }
      map.set(key, String(value));
    },
  };
  Object.defineProperty(globalThis, "localStorage", {
    value: storage,
    configurable: true,
    writable: true,
  });
  return map;
}

describe("Slice 2 Renderer resilience", () => {
  beforeEach(() => {
    installMemoryStorage();
    clearRendererErrorRecords();
    clearCrashBreaker();
  });

  it("isolates ErrorBoundary crashes, strips raw message text, and trips root crash breaker", () => {
    const boundary = new ErrorBoundary({
      level: "panel",
      scope: "test.panel",
      children: React.createElement("div", null, "healthy"),
    });
    const boom = new Error("sensitive-chat-payload-secret-123");
    boom.stack =
      "Error: sensitive-chat-payload-secret-123\n    at ToolCard (areal-ui://app/src/Messages.tsx:1389:5)";
    const derived = ErrorBoundary.getDerivedStateFromError(boom);
    expect(derived.record?.errorName).toBe("Error");
    boundary.setState = ((partial: unknown) => {
      Object.assign(
        boundary.state,
        typeof partial === "function" ? partial(boundary.state, boundary.props) : partial,
      );
    }) as typeof boundary.setState;
    boundary.componentDidCatch(boom, {
      componentStack: "\n    at ToolCard (http://127.0.0.1:5173/src/Messages.tsx:1389:5)",
    });
    const html = renderToStaticMarkup(boundary.render() as React.ReactElement);
    expect(html).toContain("当前面板渲染异常");
    expect(html).not.toContain("sensitive-chat-payload-secret-123");
    const records = getRendererErrorRecords();
    expect(records.length).toBe(1);
    expect(records[0]?.scope).toBe("test.panel");
    expect(JSON.stringify(records)).not.toContain("sensitive-chat-payload-secret-123");
    expect(records[0]?.frames[0]?.file).toBe("src/Messages.tsx");
  });

  it("renders editor ErrorBoundary fallback retaining draft guidance", () => {
    const boundary = new ErrorBoundary({
      level: "editor",
      scope: "composer.lexical",
      children: React.createElement("div", null, "editor"),
    });
    boundary.setState = ((partial: unknown) => {
      Object.assign(
        boundary.state,
        typeof partial === "function" ? partial(boundary.state, boundary.props) : partial,
      );
    }) as typeof boundary.setState;
    boundary.componentDidCatch(new TypeError("editor crash"), { componentStack: "" });
    const html = renderToStaticMarkup(boundary.render() as React.ReactElement);
    expect(html).toContain("输入框渲染异常，已保留原草稿内容");
  });

  it("trips crash breaker after 2 root crashes within 10s without touching drafts", () => {
    const store = installMemoryStorage();
    store.set("areal-gui:draft:p1:t1", "keep-my-draft");
    expect(recordRootRenderCrash(1_000).tripped).toBe(false);
    expect(recordRootRenderCrash(5_000).tripped).toBe(true);
    expect(consumeSkipRestoredSession("")).toBe(true);
    expect(consumeSkipRestoredSession("")).toBe(false);
    expect(store.get("areal-gui:draft:p1:t1")).toBe("keep-my-draft");
  });

  it("separates preference fallback from strict submission-identity persistence on quota exceeded", () => {
    installMemoryStorage({ failAllWrites: true });
    expect(safeWritePreference("areal-gui:theme", "dark")).toEqual({
      ok: false,
      code: "STORAGE_QUOTA_EXCEEDED",
    });
    expect(writeSubmissionIdentity("areal-gui:draft:p1:new:pending-create-request", "{}")).toEqual({
      ok: false,
      code: "STORAGE_QUOTA_EXCEEDED",
    });
  });

  it("handles corrupt preference and submission JSON without throwing", () => {
    const store = installMemoryStorage();
    store.set("areal-gui:collapsed-sidebar", "{bad json");
    expect(safeReadPreferenceJson("areal-gui:collapsed-sidebar", {})).toEqual({});
    store.set("areal-gui:draft:p1:t1:queue-operation", "{bad json");
    expect(readSubmissionIdentityJson("areal-gui:draft:p1:t1:queue-operation")).toEqual({
      status: "corrupt",
    });
  });

  it("flushes healthy drafts even when one key hits quota error", () => {
    const store = installMemoryStorage({ failKey: "areal-gui:draft:p1:oversized" });
    composerDraftStorage.scheduleItem("areal-gui:draft:p1:oversized", "big");
    composerDraftStorage.scheduleItem("areal-gui:draft:p1:healthy", "ok");
    flushComposerDrafts();
    expect(store.get("areal-gui:draft:p1:healthy")).toBe("ok");
    expect(composerDraftStorage.getItem("areal-gui:draft:p1:oversized")).toBe("big");
  });

  it("extracts only recognized relative product stack frames and never leaks message text or untrusted origins", () => {
    const frames = extractProductStackFrames(
      [
        "Error: unexpected file /src/PrivateDraft.ts:12:9",
        "    at MyComponent (areal-ui://app/assets/index-abc.js:42:17)",
        "    at Evil (https://evil.example.com/src/PrivateDraft.ts:12:9)",
        "    at Secret (/var/private-project/secret.js:9:1)",
        "    at ToolCard (http://127.0.0.1:5173/src/Messages.tsx:1389:5)",
      ].join("\n"),
    );
    expect(frames).toEqual([
      { file: "assets/index-abc.js", line: 42, column: 17, fn: "MyComponent" },
      { file: "src/Messages.tsx", line: 1389, column: 5, fn: "ToolCard" },
    ]);
    // 仅含错误消息且无产品栈帧时绝不泄漏消息中的私有路径，且非白名单 error.code 会被剥离。
    const msgOnly = Object.assign(new Error("unexpected file /src/PrivateDraft.ts:12:9"), {
      code: "LEAKED_CUSTOM_CODE",
      stack: "Error: unexpected file /src/PrivateDraft.ts:12:9",
    });
    const recorded = recordRendererError({
      source: "error-boundary",
      scope: "test.redaction",
      cause: msgOnly,
    });
    expect(recorded.frames).toEqual([]);
    expect(recorded.errorCode).toBeUndefined();
    expect(JSON.stringify(recorded)).not.toContain("PrivateDraft.ts");
    expect(JSON.stringify(recorded)).not.toContain("LEAKED_CUSTOM_CODE");

    // 多行 Error.message 中伪装成合法栈帧的私有文件名同样必须被剥离。
    const multiline = new Error(
      "boom\n    at Fake (areal-ui://app/src/PrivateDraft.ts:12:9)\n    at Fake2 (http://127.0.0.1:5173/src/AnotherSecret.ts:3:4)",
    );
    multiline.stack = `Error: ${multiline.message}\n    at RealComponent (areal-ui://app/assets/index-ok.js:10:2)`;
    const recordedMultiline = recordRendererError({
      source: "error-boundary",
      scope: "test.multiline",
      cause: multiline,
    });
    expect(recordedMultiline.frames).toEqual([
      { file: "assets/index-ok.js", line: 10, column: 2, fn: "RealComponent" },
    ]);
    expect(JSON.stringify(recordedMultiline)).not.toContain("PrivateDraft.ts");
    expect(JSON.stringify(recordedMultiline)).not.toContain("AnotherSecret.ts");
  });

  it("classifies stored JSON literal null and throwing localStorage as corrupt submission identity", () => {
    const store = installMemoryStorage();
    expect(readSubmissionIdentityJson("areal-gui:draft:p1:t1:queue-operation")).toEqual({
      status: "missing",
    });
    store.set("areal-gui:draft:p1:t1:queue-operation", "null");
    expect(readSubmissionIdentityJson("areal-gui:draft:p1:t1:queue-operation")).toEqual({
      status: "corrupt",
    });
    Object.defineProperty(globalThis, "localStorage", {
      get() {
        throw Object.assign(new Error("blocked"), { name: "SecurityError" });
      },
      configurable: true,
    });
    expect(readSubmissionIdentityJson("areal-gui:draft:p1:t1:queue-operation")).toEqual({
      status: "corrupt",
    });
  });

  it("keeps safe mode from reopening a remembered crashing thread in a single-project workspace", () => {
    const store = installMemoryStorage();
    store.set("areal-gui:project", "single-proj");
    store.set("areal-gui:thread:single-proj", "crashing-thread-id");
    expect(recordRootRenderCrash(1_000).tripped).toBe(false);
    expect(recordRootRenderCrash(4_000).tripped).toBe(true);
    const initial = resolveInitialLocation(consumeSkipRestoredSession(""));
    expect(initial).toEqual({ kind: "safeEmpty" });
    // 即使在单项目工作区同步选中了唯一项目，也绝不重新打开记忆中的坏会话。
    expect(resolveSynchronizedThread("single-proj", initial.kind === "safeEmpty")).toBe("");
    // 解除安全空态后（用户手动选择后）才允许正常读取。
    expect(resolveSynchronizedThread("single-proj", false)).toBe("crashing-thread-id");
  });

  it("minimal redacted summary and GitHub Issue URL never leak keyword-free private chat text or paths", () => {
    clearRendererErrorRecords();
    const secretErr = new TypeError(
      "Q3 board confidential merger valuation 42M at /var/tmp/private-repo/acme.txt",
    );
    secretErr.stack = [
      `TypeError: ${secretErr.message}`,
      "    at renderThread (areal-ui://app/src/Conversation.tsx:88:12)",
      "    at privateFn (file:///var/tmp/private-repo/acme.txt:1:1)",
    ].join("\n");
    recordRendererError({
      source: "error-boundary",
      level: "panel",
      scope: "workbench.main",
      cause: secretErr,
    });

    const summary = buildMinimalRedactedSummary({
      surface: "desktop",
      reportId: "11111111-2222-4333-8444-555555555555",
      reasons: ["hostPanic", "invalid reason with spaces"],
    });
    expect(summary).toContain("src/Conversation.tsx:88");
    expect(summary).toContain("hostPanic");
    expect(summary).not.toContain("merger valuation");
    expect(summary).not.toContain("acme.txt");
    expect(summary).not.toContain("invalid reason");

    const url = buildPrefilledGithubIssueUrl({
      surface: "desktop",
      boundaryScope: "workbench.main",
    });
    expect(url.startsWith("https://github.com/areal-project/AReaL-Harness/issues/new?")).toBe(true);
    expect(url.length).toBeLessThan(2400);
    expect(url).not.toContain("merger");
    expect(url).not.toContain("acme");
  });

  it("extracts high-signal redacted Host/Main/Model diagnostics and user description into GitHub Issue URL without leaking free text", () => {
    clearRendererErrorRecords();
    const preparedDiagnostics = JSON.stringify({
      format: "areal-harness-diagnostics-v1",
      runs: [
        {
          header: {
            role: "main",
            startedAt: "2026-12-04T02:00:00.000Z",
            appVersion: "0.1.26",
            platform: "darwin",
            arch: "arm64",
            osRelease: "25.6.0",
            electron: "44.9.3",
            packaged: true,
          },
          status: "recording",
          events: [
            {
              type: "operation",
              name: "startup",
              outcome: "failed",
              code: "HOST_CONNECT_TIMEOUT",
              secretNote: "confidential customer prompt should never leak",
            },
            { type: "renderer-gone", reason: "crashed" },
          ],
        },
      ],
      host: {
        mode: "online",
        hostVersion: "0.1.26",
        os: "macos",
        arch: "aarch64",
        serviceRun: { active: true, crashCount: 2, crashLoopStopped: false, lastExitKind: "crash" },
        updateState: "pending",
        stopState: "unknown",
        quarantines: { journals: 1, projectRegistrations: 0, total: 1 },
        checks: [
          { id: "homePermissions", status: "ok" },
          { id: "commitJournals", status: "error", code: "commitJournalsCorrupt" },
          { id: "proxyCaCert", status: "error", code: "caCertMissing" },
        ],
        faultEvents: [{ code: "journalRecordCorrupt", scope: "host.journal" }],
        panics: [
          {
            role: "host",
            location: "core/host/src/server.rs:412:9",
            frames: [{ file: "core/host/src/server.rs", line: 412 }],
            rawPayload: "secret panic body must be ignored",
          },
        ],
      },
      modelRequests: [
        {
          outcome: "failed",
          httpStatus: 429,
          error: { code: "rate_limit_exceeded" },
          endpoint: { origin: "https://private-corp.internal" },
          model: "secret-internal-model-v9",
        },
        { outcome: "failed", httpStatus: 429, error: { code: "rate_limit_exceeded" } },
      ],
    });

    const summary = buildMinimalRedactedSummary({
      surface: "desktop",
      runtime: {
        connectionState: "ready",
        hostVersion: "0.1.26",
        serviceState: "running",
        networkPolicyStatus: "blocked",
        networkPolicyReason: "ca_cert_invalid",
        recallReasons: ["quarantinedRecords"],
      },
      diagnosticsJson: preparedDiagnostics,
    });

    expect(summary).toContain("Platform: darwin/arm64 os/25.6.0 electron/44.9.3 packaged");
    expect(summary).toContain("Host: v0.1.26, mode=online, conn=ready, service=running");
    expect(summary).toContain("NetworkPolicy: blocked (ca_cert_invalid)");
    expect(summary).toContain("UpdateState: pending");
    expect(summary).toContain("StopState: unknown");
    expect(summary).toContain("HostService: active,crashes=2,lastExit=crash");
    expect(summary).toContain(
      "HostChecks: commitJournals:error:commitJournalsCorrupt, proxyCaCert:error:caCertMissing",
    );
    expect(summary).toContain("Quarantines: journals=1");
    expect(summary).toContain("FaultEvents: journalRecordCorrupt@host.journal");
    expect(summary).toContain("HostPanics: host@core/host/src/server.rs:412:9");
    expect(summary).toContain("MainEvents: renderer-gone:crashed, startup:HOST_CONNECT_TIMEOUT");
    expect(summary).toContain("ModelFailures: http_429/rate_limit_exceeded x2");
    expect(summary).not.toContain("confidential customer prompt");
    expect(summary).not.toContain("secret panic body");
    expect(summary).not.toContain("private-corp.internal");
    expect(summary).not.toContain("secret-internal-model-v9");

    const url = buildPrefilledGithubIssueUrl({
      surface: "desktop",
      userDescription: "启动后连接超时\n复现步骤：打开应用即可触发。",
      diagnosticsJson: preparedDiagnostics,
    });
    const parsed = new URL(url);
    expect(parsed.searchParams.get("title")).toBe("[Bug] 启动后连接超时 (0.1.26, darwin/arm64)");
    const body = parsed.searchParams.get("body") ?? "";
    expect(body).toContain("启动后连接超时\n复现步骤：打开应用即可触发。");
    expect(body).toContain("HostChecks: commitJournals:error:commitJournalsCorrupt");
    expect(url.length).toBeLessThan(6500);
  });

  it("openFeedbackUrl routes desktop external links through registered opener instead of blocked window.open", () => {
    const openedViaBridge: string[] = [];
    const openedViaWindow: string[] = [];
    const originalWindow = (globalThis as { window?: unknown }).window;
    Object.defineProperty(globalThis, "window", {
      value: {
        open: (url: string) => {
          openedViaWindow.push(url);
          return null;
        },
      },
      configurable: true,
      writable: true,
    });
    try {
      const unregister = registerExternalOpener((url) => {
        openedViaBridge.push(url);
      });
      const url = "https://github.com/areal-project/AReaL-Harness/issues/new";
      openFeedbackUrl(url);
      expect(openedViaBridge).toEqual([url]);
      expect(openedViaWindow).toEqual([]);

      unregister();
      openFeedbackUrl(url);
      expect(openedViaWindow).toEqual([url]);
    } finally {
      Object.defineProperty(globalThis, "window", {
        value: originalWindow,
        configurable: true,
        writable: true,
      });
    }
  });

  it("classifies and throttles ResizeObserver loop window errors and parses synthetic filename frames", () => {
    clearRendererErrorRecords();
    const listeners = new Map<string, (event: unknown) => void>();
    const originalWindow = (globalThis as { window?: unknown }).window;
    Object.defineProperty(globalThis, "window", {
      value: {
        addEventListener: (type: string, fn: (event: unknown) => void) => listeners.set(type, fn),
        removeEventListener: (type: string) => listeners.delete(type),
      },
      configurable: true,
      writable: true,
    });
    let uninstall = () => {};
    try {
      uninstall = installGlobalRendererErrorCapture();
      const onError = listeners.get("error");
      expect(onError).toBeDefined();

      // 连续触发的 ResizeObserver loop 告警应归类为 RESIZE_OBSERVER_LOOP 并去重，不泄漏原始文本。
      onError?.({
        error: null,
        message: "ResizeObserver loop completed with undelivered notifications.",
        filename: "",
        lineno: 0,
        colno: 0,
      });
      onError?.({
        error: null,
        message: "ResizeObserver loop completed with undelivered notifications.",
        filename: "",
        lineno: 0,
        colno: 0,
      });
      const afterLoop = getRendererErrorRecords();
      expect(afterLoop).toHaveLength(1);
      expect(afterLoop[0].errorCode).toBe("RESIZE_OBSERVER_LOOP");
      expect(JSON.stringify(afterLoop[0])).not.toContain("undelivered notifications");

      // 无 event.error 但带可信产品 filename 时应正确解析出产品栈帧。
      onError?.({
        error: null,
        message: "Script error.",
        filename: "areal-ui://app/assets/index-abc.js",
        lineno: 42,
        colno: 9,
      });
      const afterSynthetic = getRendererErrorRecords();
      expect(afterSynthetic).toHaveLength(2);
      expect(afterSynthetic[1].frames).toEqual([
        { file: "assets/index-abc.js", line: 42, column: 9, fn: undefined },
      ]);
    } finally {
      uninstall();
      Object.defineProperty(globalThis, "window", {
        value: originalWindow,
        configurable: true,
        writable: true,
      });
    }
  });
});
