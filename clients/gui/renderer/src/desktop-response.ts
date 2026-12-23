import { z } from "zod";
import {
  commandSemantics,
  desktopError,
  outcomeUnknown,
} from "@areal/workbench/desktop-contract/transport";
import type { DesktopResult } from "@areal/workbench/desktop-contract";
import type { FileOpenTargets, Snapshot, UpdateState, WorkspaceImage } from "./services.js";

export { isResponse as isCatalogResponse } from "@areal/workbench/desktop-contract/catalog";
export { commandResponseError } from "@areal/workbench/desktop-contract/transport";

const fields = z.record(z.string(), z.unknown());
const target = z.object({
  projectId: z.string(),
  phase: z.string(),
  message: z.string().optional(),
});
const blocker = z
  .object({
    projectId: z.string().min(1),
    method: z.string().min(1),
    blockerRequestId: z.string().min(1),
    generation: z.string().min(1),
    stage: z.string().min(1),
    reason: z.string().min(1),
    projectName: z.string().optional(),
    workspace: z.string().optional(),
    hidden: z.boolean().optional(),
    state: z.string().optional(),
  })
  .optional();
const operation = z.object({
  blocker,
  requestId: z.string(),
  kind: z.string(),
  phase: z.string(),
  message: z.string().optional(),
  threadId: z.string().optional(),
  turnId: z.string().optional(),
  desktopExit: z.string().optional(),
  targets: z.array(target),
});
// 这里只校验外壳状态；会话和历史由 Host 读协议校验。
const snapshotSchema: z.ZodType<Snapshot> = z.object({
  projects: z.array(fields),
  windowVisible: z.boolean().optional(),
  desktopCapabilities: z.object({ currentCommands: z.boolean() }).optional(),
  verifiedDesktopHost: z.object({ hostId: z.string(), generation: z.string() }).optional(),
  power: z
    .object({ enabled: z.boolean(), active: z.boolean(), error: z.string().nullable() })
    .nullable()
    .optional(),
  menuBar: z
    .object({ supported: z.boolean(), active: z.boolean(), error: z.string().nullable() })
    .nullable()
    .optional(),
  projectless: z.object({ directory: z.string() }).optional(),
  revision: z.number().optional(),
  connection: z
    .object({
      state: z.enum(["connecting", "ready", "unavailable"]),
      code: z.string().optional(),
      message: z.string().optional(),
      recovery: z.enum(["check", "reconnect", "archiveGuiData"]).optional(),
      prerequisite: z
        .object({
          kind: z.literal("macos-command-line-tools"),
          reason: z.enum(["developer-tools-unavailable", "python-unavailable"]),
          title: z.string(),
          detail: z.string(),
          installLabel: z.string(),
          retryLabel: z.string(),
          requestedMessage: z.string(),
        })
        .optional(),
    })
    .optional(),
  serviceSummary: z
    .object({ state: z.enum(["running", "stopped", "unknown"]), busy: z.boolean() })
    .optional(),
  networkPolicy: z
    .object({
      blocked: z.boolean(),
      code: z.enum(["ca_cert_invalid", "network_policy_failed", "config_unreadable"]).nullable(),
      message: z.string().nullable(),
    })
    .nullable()
    .optional(),
  lifecycle: z
    .object({
      supported: z.boolean(),
      operations: z.array(operation),
      blocker,
      phase: z.string().optional(),
      message: z.string().optional(),
      error: z.string().optional(),
      requestId: z.string().optional(),
      kind: z.string().optional(),
      desktopExit: z.string().optional(),
      targets: z.array(target).optional(),
    })
    .optional(),
  library: fields.optional(),
});
function isSnapshot(value: unknown): value is Snapshot {
  return snapshotSchema.safeParse(value).success;
}
export function readSnapshot(value: unknown): Snapshot {
  if (value && typeof value === "object" && "windowVisible" in value && !("projects" in value))
    value = { ...value, projects: [] };
  if (!isSnapshot(value)) throw new Error("Invalid Desktop snapshot envelope");
  return value;
}
export function readFields(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid Desktop object response");
  return fields.parse(value);
}
export function readPreviewResult(value: unknown): Record<string, unknown> {
  const result = readFields(value);
  if (!Object.hasOwn(result, "previewFailure")) return result;
  const error = readFields(result.previewFailure);
  if (typeof error.message !== "string") throw new Error("Invalid Desktop preview failure"); // raw-error-ok: 传输层解码，不上屏
  throw Object.assign(new Error(error.message), desktopError(error)); // raw-error-ok: 传输层解码，不上屏
}
export function readCommandResult(value: unknown): DesktopResult<unknown> {
  const result = readFields(value);
  if (result.ok === true && Object.hasOwn(result, "value"))
    return { ok: true, value: result.value };
  if (result.ok === false) {
    const error = readFields(result.error);
    if (typeof error.message === "string") return { ok: false, error: desktopError(error) }; // raw-error-ok: 传输层解码，不上屏
  }
  throw new Error("Invalid Desktop command envelope");
}
const updateSchema: z.ZodType<UpdateState> = z
  .object({
    enabled: z.boolean(),
    status: z.enum([
      "idle",
      "available",
      "downloading",
      "ready",
      "validating",
      "deferred",
      "installing",
      "error",
    ]),
    version: z.string().optional(),
    downloaded: z.string().optional(),
    checking: z.boolean().optional(),
    lastCheckedAt: z.number().optional(),
    checkFailed: z.boolean().optional(),
    diagnosticCode: z.string().optional(),
    currentVersion: z.string().optional(),
    installing: z.boolean().optional(),
    percent: z.number().nullable().optional(),
    detail: z.string().optional(),
  })
  .passthrough();
export const readUpdateState = (value: unknown) => updateSchema.parse(value);
export const readTheme = (value: unknown) =>
  z
    .object({ platform: z.string().optional(), id: z.string(), dark: z.boolean() })
    .passthrough()
    .parse(value);
export const readInstallation = (value: unknown) =>
  z.object({ started: z.boolean(), message: z.string().optional() }).parse(value);
export const readProjectDirectory = (value: unknown) => z.string().min(1).nullable().parse(value);
export const readTaskDirectory = (value: unknown) =>
  z.object({ cwd: z.string() }).nullable().parse(value);
export const readProjectlessDirectory = (value: unknown) =>
  z.object({ directory: z.string() }).nullable().parse(value);
const fileOpenTargets = z.object({
  targets: z.array(z.object({ id: z.string(), label: z.string() })),
  preferred: z.string(),
  preferredLabel: z.string(),
});

export function isFileOpenTargets(value: unknown): value is FileOpenTargets {
  return fileOpenTargets.safeParse(value).success;
}

export function readFileOpenResult(
  value: unknown,
): FileOpenTargets | { saved: boolean } | WorkspaceImage | Record<string, never> {
  return z
    .union([
      z.object({
        mimeType: z.enum(["image/png", "image/jpeg", "image/gif", "image/webp", "application/pdf"]),
        bytes: z.instanceof(Uint8Array),
      }),
      fileOpenTargets,
      z.object({ saved: z.boolean() }),
      z.record(z.string(), z.never()),
    ])
    .parse(value);
}

export { isLibraryState } from "@areal/workbench/desktop-contract/library-media";

/**
 * Host 命令通道的失败与桌面原通道同一份错误形状：保留错误码、受理结果与恢复方式。
 * 没有错误码说明回复丢了，写操作按“不确定是否受理”处理。
 */
export function hostCommandError(name: string, params: Record<string, unknown>, error: unknown) {
  const shaped = desktopError(error);
  if (typeof shaped.code === "number" || (shaped.code !== undefined && !outcomeUnknown(shaped)))
    return shaped;
  let write = true;
  let requestId: string | undefined;
  try {
    const semantics = commandSemantics(name, params);
    write = semantics.effect !== "read";
    const original = semantics.requestId ? params[semantics.requestId] : undefined;
    if (typeof original === "string") requestId = original;
  } catch {}
  if (shaped.code !== undefined) {
    // 已有明确错误码但结果仍未决时，只补齐原请求身份，不改写原始错误形状以保持重复解码幂等。
    const originalId = shaped.requestId ?? (write ? requestId : undefined);
    return originalId === undefined ? shaped : { ...shaped, requestId: originalId };
  }
  return write
    ? {
        ...shaped,
        submissionUnknown: true,
        ...(requestId === undefined ? {} : { requestId }),
        outcome: shaped.outcome ?? { kind: "unconfirmed" },
        recovery: shaped.recovery ?? { kind: "queryOriginal" },
      }
    : { ...shaped, code: "COMMAND_FAILED" };
}
