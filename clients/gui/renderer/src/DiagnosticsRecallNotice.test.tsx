import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { IntlProvider } from "react-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { DiagnosticsRecallNotice, selectRecallMessageId } from "./DiagnosticsRecallNotice.js";
import { catalogs } from "./i18n/messages.js";

describe("DiagnosticsRecallNotice", () => {
  const storageMap = new Map<string, string>();

  beforeEach(() => {
    storageMap.clear();
    Object.defineProperty(globalThis, "localStorage", {
      value: {
        get length() {
          return storageMap.size;
        },
        clear: () => storageMap.clear(),
        getItem: (key: string) => storageMap.get(key) ?? null,
        key: (index: number) => [...storageMap.keys()][index] ?? null,
        removeItem: (key: string) => storageMap.delete(key),
        setItem: (key: string, value: string) => storageMap.set(key, String(value)),
      },
      configurable: true,
      writable: true,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("renders zero inline DOM inside WorkbenchShell so horizontal shell layout stays intact", () => {
    const html = renderToStaticMarkup(
      <IntlProvider locale="zh-CN" messages={catalogs["zh-CN"]}>
        <DiagnosticsRecallNotice
          ready={true}
          recall={{ degraded: true, signalDigest: "abc123", reasons: ["hostPanic"] }}
          onReport={() => {}}
        />
      </IntlProvider>,
    );
    expect(html).toBe("");
  });

  it("maps redacted anomaly reasons to specific user-facing message keys", () => {
    expect(selectRecallMessageId(["hostPanic"])).toBe("bugReport.recallInterrupted");
    expect(selectRecallMessageId(["previousRendererGone"])).toBe("bugReport.recallInterrupted");
    expect(selectRecallMessageId(["quarantinedRecords"])).toBe("bugReport.recallQuarantined");
    expect(selectRecallMessageId(["updateStateUnknown"])).toBe("bugReport.recallPendingState");
    expect(selectRecallMessageId(["stopStateUnknown"])).toBe("bugReport.recallPendingState");
    expect(selectRecallMessageId([])).toBe("bugReport.recallBanner");
    expect(selectRecallMessageId(undefined)).toBe("bugReport.recallBanner");
  });
});
