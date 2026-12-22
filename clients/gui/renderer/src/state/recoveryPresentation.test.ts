import { expect, test } from "vite-plus/test";
import {
  isTechnicalErrorMessage,
  recoveredOutcome,
  recoveryMessage,
  recoverySettings,
  sameRecoveryOwner,
  type RecoveryOperation,
} from "../recoveryPresentation.js";
import { diagnosticDetail } from "../errors/errorCopy.js";
import { catalogs } from "../i18n/messages.js";
import type { Translate } from "../i18n/uiMessage.js";

const operation: RecoveryOperation = {
  requestId: "request-1",
  method: "areal/turn/start",
  target: { kind: "thread", threadId: "thread-1" },
};

test("recovery keeps unknown submissions pending until the same operation settles", () => {
  const project = { outcomes: { "request-1": { status: "running", operation } } };
  expect(recoveredOutcome(project, "request-1", "thread-1", operation)).toBeUndefined();
  const completed = { status: "completed", operation };
  expect(
    recoveredOutcome({ outcomes: { "request-1": completed } }, "request-1", "thread-1", operation),
  ).toBe(completed);
  expect(
    recoveredOutcome({ outcomes: { "request-1": completed } }, "request-1", "thread-2", operation),
  ).toBeUndefined();
  expect(
    recoveredOutcome(
      {
        outcomes: {
          "request-1": { ...completed, operation: { ...operation, requestId: "different" } },
        },
      },
      "request-1",
      "thread-1",
      operation,
    ),
  ).toBeUndefined();
});

test("creation receipts may bind the resulting thread while preserving the original request", () => {
  const create: RecoveryOperation = {
    requestId: "create-1",
    method: "areal/thread/start",
    target: { kind: "project" },
  };
  const receipt = {
    status: "completed",
    operation: { ...create, target: { kind: "thread", threadId: "created" } },
  };
  expect(recoveredOutcome({ outcomes: { "create-1": receipt } }, "create-1", "", create)).toBe(
    receipt,
  );
});

test("connection generations belong to recovery identity and unknown results never imply retry", () => {
  const owner = { projectId: "project-1", threadId: "thread-1", connectionGeneration: 2 };
  expect(sameRecoveryOwner({ ...owner }, owner)).toBe(true);
  expect(sameRecoveryOwner({ ...owner, connectionGeneration: 1 }, owner)).toBe(false);
  expect(recoveryMessage({ message: "transport timeout", submissionUnknown: true })).toBe(
    "操作结果待确认。",
  );
  expect(isTechnicalErrorMessage("Error invoking remote method: IPC failed")).toBe(true);
  expect(isTechnicalErrorMessage("请先保存当前文件")).toBe(false);
});

test("with copy available, operation failures use the error table instead of backend text", () => {
  const zh: Translate = (id) => catalogs["zh-CN"][id];
  const busy = { code: "TURN_BUSY", message: "命令未受理，请刷新状态后检查草稿" };
  expect(recoveryMessage(busy, "operation", zh)).toBe(catalogs["zh-CN"]["errors.TURN_BUSY"]);
  expect(recoveryMessage({ message: "Project Core unavailable" }, "operation", zh)).toBe(
    catalogs["zh-CN"]["errors.generic"],
  );
  expect(recoveryMessage({ message: "x", submissionUnknown: true }, "operation", zh)).toBe(
    "操作结果待确认。",
  );
  // Host 命令通道只带回错误码和 Core 原文，原因码在原文开头。
  const credential = {
    code: "COMMAND_FAILED",
    message: "CREDENTIAL_UNAVAILABLE: configure credentials for provider 'theta' in Core",
  };
  expect(recoveryMessage(credential)).toMatch(/凭据/);
  expect(recoveryMessage(credential, "operation", zh)).toMatch(/凭据/);
});

test("an outcome without the original operation cannot release an unknown submission", () => {
  expect(
    recoveredOutcome(
      { outcomes: { "request-1": { status: "completed", operation } } },
      "request-1",
      "thread-1",
    ),
  ).toBeUndefined();
  expect(
    recoveredOutcome(
      {
        outcomes: {
          "request-1": {
            status: "completed",
            operation: { ...operation, method: "areal/thread/configure" },
          },
        },
      },
      "request-1",
      "thread-1",
      operation,
    ),
  ).toBeUndefined();
});

test("migration blocks explain the original stop boundary without releasing unknown operations", () => {
  const message = "项目暂打不开。历史和草稿已保留，请先确认原任务是否停止。";
  for (const code of ["migrationBlocked", "MIGRATION_PENDING"]) {
    const failure = Object.freeze({
      message: "internal lifecycle detail",
      code,
      requestId: "original",
    });
    expect(recoveryMessage(failure, "view")).toBe(message);
    expect(recoveryMessage({ ...failure, submissionUnknown: true })).toBe("操作结果待确认。");
    expect(failure.requestId).toBe("original");
    expect(failure.message).toBe("internal lifecycle detail");
  }
});

test("service upgrade failures explain recovery instead of suggesting model settings", () => {
  expect(
    recoveryMessage(
      {
        code: "internalError",
        message: "service configuration conflict (binaries) for instance fixture",
      },
      "view",
    ),
  ).toContain("更新");
  expect(recoveryMessage({ code: "LIFECYCLE_INCOMPLETE", message: "pending" }, "view")).toContain(
    "连接详情",
  );
});

test("a Host stop blocking an explicit request explains what to wait for", () => {
  const t: Translate = (id) => catalogs["zh-CN"][id];
  const failure = { message: "Host stop intent prevents activation", code: "stopInProgress" };
  for (const context of ["view", "operation"] as const) {
    expect(recoveryMessage(failure, context, t)).toBe(catalogs["zh-CN"]["errors.stopInProgress"]);
  }
  expect(recoveryMessage({ ...failure, submissionUnknown: true }, "operation", t)).toBe(
    "操作结果待确认。",
  );
});

test("a pending activation with an outstanding receipt does not claim the message was never sent", () => {
  expect(
    recoveryMessage(
      { code: "ACTIVATION_PENDING", message: "pending", recovery: { kind: "queryOriginal" } },
      "operation",
    ),
  ).toBe(catalogs["zh-CN"]["recovery.operationUnconfirmed"]);
});

test.each([
  "credentialHostRestartRequired",
  "storageLocked",
  "storageMissing",
  "storageAuthorizationRequired",
  "migrationBlocked",
] as const)("blocked activation presents %s without overriding unknown submission", (causeCode) => {
  const failure = { code: "ACTIVATION_BLOCKED", causeCode, message: "private detail" };
  if (causeCode === "storageMissing") expect(recoverySettings(failure)).toBe("providers");
  const key =
    causeCode === "storageMissing"
      ? "settings.modelSettings.storedCredentialMissing"
      : causeCode === "migrationBlocked"
        ? ("errors.MIGRATION_PENDING" as const)
        : (`errors.${causeCode}` as const);
  expect(recoveryMessage(failure, "view")).toBe(catalogs["zh-CN"][key]);
  expect(recoveryMessage(failure, "operation", (id) => catalogs.en[id])).toBe(catalogs.en[key]);
  expect(recoveryMessage({ ...failure, recovery: { kind: "queryOriginal" } }, "view")).toBe(
    "操作结果待确认。",
  );
  for (const kind of ["admitted", "unconfirmed"] as const) {
    expect(recoveryMessage({ ...failure, outcome: { kind, operation } }, "view")).toBe(
      "操作结果待确认。",
    );
  }

  expect(recoveryMessage({ ...failure, submissionUnknown: true })).toBe("操作结果待确认。");
  expect(
    recoveryMessage({ ...failure, submissionUnknown: true }, "operation", (id) => catalogs.en[id]),
  ).toBe(catalogs.en["recovery.operationUnconfirmed"]);
});

test("diagnosticDetail preserves structured activation fields without duplicates", () => {
  expect(
    diagnosticDetail({
      code: "ACTIVATION_BLOCKED",
      causeCode: "storageLocked",
      activationReason: "blocked",
      activationId: "act-42",
      message: "blocked",
      stage: "activate",
      diagnosticId: "diag-7",
    }),
  ).toBe("blocked · ACTIVATION_BLOCKED · storageLocked · act-42 · activate · #diag-7");
  expect(
    diagnosticDetail({
      detail: "storageLocked failed",
      causeCode: "storageLocked",
      activationReason: "explicitlyStopped",
      activationId: "act-99",
      diagnosticId: "diag-9",
    }),
  ).toBe("storageLocked failed · explicitlyStopped · act-99 · #diag-9");
});

test.each(["INVALID_PARAMS", "COMMAND_FAILED", "LIMIT_EXCEEDED", "RESOURCE_UNAVAILABLE"])(
  "keeps %s out of unstructured recovery messages",
  (code) => {
    expect(isTechnicalErrorMessage("Host: " + code)).toBe(true);
    expect(recoveryMessage({ code, message: code })).not.toContain(code);
  },
);

test("uses English for recovery guidance and preserves draft status", () => {
  const t: Translate = (id) => catalogs.en[id];
  expect(
    recoveryMessage({ code: "ACTIVATION_PENDING", message: "pending" }, "operation", t),
  ).toMatch(/draft/i);
  expect(
    recoveryMessage(
      { code: "COMMAND_FAILED", message: "CREDENTIAL_UNAVAILABLE: private" },
      "operation",
      t,
    ),
  ).toMatch(/credentials/i);
});
