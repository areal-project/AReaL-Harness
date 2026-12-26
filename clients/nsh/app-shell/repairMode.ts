// 零双写（Zero-Dual-Writer）启动完整性探针：在打开任何可写 Host/用户态句柄前拦截损坏二进制或缺失运行时。
import { shellInfo, type ShellInfo } from "nsh/updater";
import { SessionBridge } from "areal-nsh-native";
import type { BundleCodesignResult } from "./updater";

export type RepairFailureCode =
  | "broken_binary"
  | "missing_runtime"
  | "invalid_signature"
  | "corrupted_bundle"
  | "bridge_unavailable";

export type RepairDiagnosticReport = {
  code: RepairFailureCode;
  summary: string;
  bundleName?: string;
  nshVersion?: string;
  codesignDetail?: string;
  timestampIso: string;
  /** 显式标明只读恢复模式未写入任何用户态或 Host 文件。 */
  writesPerformed: 0;
};

export type StartupIntegrityResult =
  | { ok: true; shell: ShellInfo | null }
  | { ok: false; report: RepairDiagnosticReport };

export type StartupIntegrityProbeDeps = {
  hasNativeBridge?: () => boolean;
  readShellInfo?: () => ShellInfo | null;
  verifyBundleCodesign?: (bundlePath: string) => BundleCodesignResult;
  bundlePath?: string | null;
  forcedFailureCode?: RepairFailureCode | null;
  now?: () => string;
};

function sanitizeBundleName(bundlePath?: string | null): string | undefined {
  if (!bundlePath) return undefined;
  const parts = bundlePath.split("/").filter(Boolean);
  return parts.length ? parts[parts.length - 1] : undefined;
}

/**
 * 纯只读启动完整性校验：
 * - 在构造 WebSocket 适配器、访问 Storage 或写入 ~/.areal 前运行；
 * - 发现缺失桥接、运行时损坏或 codesign 失效时立即切入只读 repair-mode。
 */
export function probeStartupIntegrity(deps: StartupIntegrityProbeDeps = {}): StartupIntegrityResult {
  const now = deps.now ?? (() => new Date().toISOString());
  const bundleName = sanitizeBundleName(deps.bundlePath);

  if (deps.forcedFailureCode) {
    return {
      ok: false,
      report: {
        code: deps.forcedFailureCode,
        summary: summaryForCode(deps.forcedFailureCode),
        bundleName,
        timestampIso: now(),
        writesPerformed: 0,
      },
    };
  }

  const hasBridge =
    deps.hasNativeBridge ??
    (() =>
      typeof SessionBridge === "function" &&
      typeof SessionBridge.connectHost === "function" &&
      typeof SessionBridge.verifyBundleCodesign === "function");

  if (!hasBridge()) {
    return {
      ok: false,
      report: {
        code: "bridge_unavailable",
        summary: summaryForCode("bridge_unavailable"),
        bundleName,
        timestampIso: now(),
        writesPerformed: 0,
      },
    };
  }

  let shell: ShellInfo | null = null;
  try {
    shell = (deps.readShellInfo ?? (() => shellInfo()))();
  } catch {
    return {
      ok: false,
      report: {
        code: "missing_runtime",
        summary: summaryForCode("missing_runtime"),
        bundleName,
        timestampIso: now(),
        writesPerformed: 0,
      },
    };
  }

  if (shell !== null && (!shell.nshVersion || typeof shell.nshVersion !== "string")) {
    return {
      ok: false,
      report: {
        code: "missing_runtime",
        summary: summaryForCode("missing_runtime"),
        bundleName,
        timestampIso: now(),
        writesPerformed: 0,
      },
    };
  }

  if (deps.bundlePath) {
    try {
      const verify =
        deps.verifyBundleCodesign ??
        ((path: string) => JSON.parse(SessionBridge.verifyBundleCodesign(path)) as BundleCodesignResult);
      const check = verify(deps.bundlePath);
      if (!check.valid) {
        return {
          ok: false,
          report: {
            code: "invalid_signature",
            summary: summaryForCode("invalid_signature"),
            bundleName,
            nshVersion: shell?.nshVersion,
            codesignDetail: check.detail ? check.detail.slice(0, 160) : undefined,
            timestampIso: now(),
            writesPerformed: 0,
          },
        };
      }
    } catch {
      return {
        ok: false,
        report: {
          code: "corrupted_bundle",
          summary: summaryForCode("corrupted_bundle"),
          bundleName,
          nshVersion: shell?.nshVersion,
          timestampIso: now(),
          writesPerformed: 0,
        },
      };
    }
  }

  return { ok: true, shell };
}

function summaryForCode(code: RepairFailureCode): string {
  switch (code) {
    case "broken_binary":
      return "Application binary failed integrity verification.";
    case "missing_runtime":
      return "Native runtime components are missing or incomplete.";
    case "invalid_signature":
      return "Application bundle signature verification failed.";
    case "corrupted_bundle":
      return "Application bundle contents could not be verified.";
    case "bridge_unavailable":
      return "Native bridge bindings are unavailable in this installation.";
  }
}

/** 生成不含内部堆栈和敏感凭据的可复制诊断摘要。 */
export function formatRepairDiagnosticSummary(report: RepairDiagnosticReport): string {
  return JSON.stringify(
    {
      mode: "repair-mode",
      code: report.code,
      bundle: report.bundleName ?? "unknown",
      nshVersion: report.nshVersion ?? "unknown",
      writesPerformed: report.writesPerformed,
      timestamp: report.timestampIso,
    },
    null,
    2,
  );
}
