import { expect, test } from "vite-plus/test";
import { catalogs, type MessageId } from "../i18n/messages.js";
import { UiMessageError, type Translate } from "../i18n/uiMessage.js";
import {
  ERROR_CODES,
  presentBrowserError,
  presentError,
  safeDiagnostic,
  diagnosticDetail,
  noticeText,
  technicalCode,
} from "./errorCopy.js";

const zh: Translate = (id) => catalogs["zh-CN"][id];

test("every registered code has user copy in both languages", () => {
  for (const [code, entry] of Object.entries(ERROR_CODES)) {
    const id = ("message" in entry ? entry.message : `errors.${code}`) as MessageId;
    expect(catalogs["zh-CN"][id], code).toBeTruthy();
    expect(catalogs.en[id], code).toBeTruthy();
  }
});

test("registered codes show their copy and keep the backend text out of the sentence", () => {
  const error = Object.assign(new Error("命令未受理，请刷新状态后检查草稿"), {
    code: "TARGET_CHANGED",
  });
  const shown = presentError(zh, error);
  expect(shown.message).toBe(catalogs["zh-CN"]["errors.TARGET_CHANGED"]);
  expect(shown.message).not.toContain("受理");
  expect(shown.detail).toBe("TARGET_CHANGED: 命令未受理，请刷新状态后检查草稿");
  expect(shown.action).toBe("refresh");
  const lost = presentError(
    zh,
    Object.assign(new Error("Host disconnected"), { clientCode: "DISCONNECTED" }),
  );
  expect(lost.message).toBe(catalogs["zh-CN"]["errors.DISCONNECTED"]);
  expect(lost.action).toBe("reconnect");
});

test("unknown errors fall back to a generic sentence with the raw text only in details", () => {
  const shown = presentError(zh, new Error("Project Core unavailable: control.sock"));
  expect(shown.message).toBe(catalogs["zh-CN"]["errors.generic"]);
  expect(shown.detail).toBe("Project Core unavailable: control.sock");
  expect(presentError(zh, { code: -32003, message: "denied" }).message).toBe(
    catalogs["zh-CN"]["errors.generic"],
  );
});

test("an unsupported fork profile explains the rejection without exposing backend text", () => {
  const shown = presentError(zh, {
    code: "PROFILE_NOT_SUPPORTED",
    message: "private backend data",
  });
  expect(shown.message).toBe(
    "所选执行配置不支持此操作，请选择兼容的配置。（PROFILE_NOT_SUPPORTED）",
  );
  expect(shown.message).not.toContain("private backend data");
  expect(shown.retryable).toBe(false);
});

test("provider probe errors keep provider-specific copy and preserve route/status details", () => {
  const error = Object.assign(
    new Error("请求路径：代理。模型服务返回 HTTP 502 错误，请检查服务状态。"),
    { code: "PROVIDER_HTTP_ERROR" },
  );
  const shown = presentError(zh, error);
  expect(shown.message).toBe(catalogs["zh-CN"]["errors.PROVIDER_HTTP_ERROR"]);
  expect(shown.message).not.toBe(catalogs["zh-CN"]["errors.RESOURCE_UNAVAILABLE"]);
  expect(shown.detail).toBe(
    "PROVIDER_HTTP_ERROR: 请求路径：代理。模型服务返回 HTTP 502 错误，请检查服务状态。",
  );
  expect(shown.retryable).toBe(true);

  const en: Translate = (id) => catalogs.en[id];
  const shownEn = presentError(en, error);
  expect(shownEn.message).toBe(catalogs.en["errors.PROVIDER_HTTP_ERROR"]);
  expect(shownEn.message).not.toContain("请求路径");
  expect(shownEn.detail).toContain("HTTP 502");
});

test("submission-unknown flags and UI-authored messages keep their meaning", () => {
  expect(presentError(zh, { submissionUnknown: true, message: "x" }).message).toBe(
    catalogs["zh-CN"]["errors.SUBMISSION_UNKNOWN"],
  );
  const own = presentError(zh, new UiMessageError({ id: "errors.workerRunMissing" }));
  expect(own).toEqual({
    message: catalogs["zh-CN"]["errors.workerRunMissing"],
    action: "none",
    retryable: false,
  });
});

test("browser errors distinguish busy, failed and unknown outcomes in both locales", () => {
  for (const locale of ["zh-CN", "en"] as const) {
    const t: Translate = (id) => catalogs[locale][id];
    const input = new UiMessageError({ id: "browser.candidate.failed" });
    expect(presentBrowserError(t, input)).toEqual(presentError(t, input));
    const busy = presentBrowserError(t, {
      code: "CONTROL_BUSY",
      message: "Host 操作失败",
      diagnosticId: "c450706f",
    });
    expect(busy.message).toMatch(/浏览器|browser/i);
    expect(busy.detail).toContain("#c450706f");
    const lost = presentBrowserError(t, { code: "PROVIDER_LOST" });
    expect(lost.message).toMatch(/重新打开|reopen/i);
    expect(presentBrowserError(t, { code: "STALE_GENERATION" }).message).toBe(lost.message);
    const unknown = presentBrowserError(t, { kind: "unknown", error: { code: "PROVIDER_LOST" } });
    expect(unknown.message).toBe(t("errors.SUBMISSION_UNKNOWN"));
    expect(unknown.retryable).toBe(false);
    expect(unknown.detail).toContain("PROVIDER_LOST");
    const receipt = presentBrowserError(t, { submissionUnknown: true, code: "PROVIDER_LOST" });
    expect(receipt.message).toBe(unknown.message);
  }
});

test.each(["en", "zh-CN"] as const)("explains blocked capture locally in %s", (locale) => {
  const { message } = presentBrowserError((id) => catalogs[locale][id], {
    code: "CAPTURE_BLOCKED",
  });
  expect(message).toMatch(/form|表单/i);
  expect(message).not.toMatch(/手机连接|Mobile Connection/i);
});

test("unknown submission takes precedence over a transport error and keeps only safe diagnostics", () => {
  const cause = {
    code: "DISCONNECTED",
    submissionUnknown: true,
    message: "Authorization: Bearer private-value",
    detail: "https://u:private-value@host/?token=private-value",
    diagnosticId: "8c891faa",
  };
  for (const locale of ["zh-CN", "en"] as const) {
    const shown = presentError((id) => catalogs[locale][id], cause);
    expect(shown.message).toBe(catalogs[locale]["errors.SUBMISSION_UNKNOWN"]);
    expect(shown.retryable).toBe(false);
    expect(shown.detail).not.toContain("private-value");
    expect(shown.detail).toContain("#8c891faa");
    expect(presentBrowserError(zh, cause).detail).toContain("#8c891faa");
    expect(presentBrowserError(zh, cause).detail).not.toContain("private-value");
  }
});

test.each([
  "X-Api-Key: private-value",
  "https://host/?sig=private-value",
  "Authorization Bearer private-value",
  "session_id=private-value",
  "Cookie: sid=private-value",
  "client_secret=private-value",
])("omits credential material from diagnostics: %s", (message) => {
  expect(presentError(zh, { code: "INVALID_PARAMS", message }).detail).not.toContain(
    "private-value",
  );
});

test.each(["zh-CN", "en"] as const)(
  "offers a status check instead of replay for failed or uncertain writes in %s",
  (locale) => {
    const t: Translate = (id) => catalogs[locale][id];
    expect(presentError(t, { code: "COMMAND_FAILED" })).toMatchObject({
      message: t("errors.originalResult"),
      action: "refresh",
      retryable: false,
    });
    for (const cause of [
      { code: "outcomeUnknown" },
      { code: "DISCONNECTED", outcome: { kind: "unconfirmed" } },
      { error: { code: "COMMAND_FAILED", submissionUnknown: true } },
    ]) {
      expect(presentError(t, cause)).toMatchObject({
        message: t("errors.SUBMISSION_UNKNOWN"),
        action: "refresh",
        retryable: false,
      });
    }
  },
);

test.each([
  "host/auth.json",
  "C:\\host\\auth.json",
  "vault-sealed/entry.bin",
  "vault-master.lock",
  "id_rsa",
  "id_ed25519.pub",
  "tls.pem",
  "identity.key",
  ".netrc",
  "https://host/path?key=private",
  "https://host/?p=1&auth=private",
  "AIza" + "x".repeat(35),
  "AKIA" + "A".repeat(16),
])("withholds the entire sensitive diagnostic for sample %#", (value) => {
  const message = "read failed: " + value + " (unavailable)";
  expect(safeDiagnostic(message)).toBeUndefined();
  expect(presentError(zh, new Error(message)).detail).toBeUndefined();
  expect(diagnosticDetail({ detail: message })).toBeUndefined();
});
test.each([
  "Check HTTP_PROXY and SSL_CERT_FILE.",
  "请检查 SSL_CERT_FILE 配置",
  "Configure MY_CUSTOM_OPTION first",
  "Missing keyboard.keymap",
])("preserves ordinary guidance: %s", (text) => {
  expect(safeDiagnostic(text)).toBe(text);
  expect(technicalCode(text)).toBeUndefined();
  expect(noticeText(zh, text)).toBe(text);
});
test("recognizes registered codes in context and standalone unknown enums", () => {
  expect(technicalCode("HTTP_PROXY failed: INVALID_PARAMS")).toBe("INVALID_PARAMS");
  expect(technicalCode("FUTURE_BACKEND_STATE")).toBe("FUTURE_BACKEND_STATE");
  expect(technicalCode("Host: FUTURE_BACKEND_STATE")).toBe("FUTURE_BACKEND_STATE");
});
