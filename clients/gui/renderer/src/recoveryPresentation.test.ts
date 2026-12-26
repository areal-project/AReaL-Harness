import { it, expect } from "vite-plus/test";

it("suggests checking credentials for incomplete activation without asserting a cause", async () => {
  const { recoveryMessage } = await import("./recoveryPresentation.js");
  expect(
    recoveryMessage(
      { message: "blocked", code: "ACTIVATION_BLOCKED", activationReason: "activationIncomplete" },
      "view",
    ),
  ).toMatch(/钥匙串|Keychain/);
});

it("uses a single recovery message for unknown activation causes across view and operation", async () => {
  const { recoveryMessage } = await import("./recoveryPresentation.js");
  const failure = { message: "blocked", code: "ACTIVATION_BLOCKED", causeCode: "futureCode" };
  expect(recoveryMessage({ ...failure, activationIntent: "connect" }, "view")).toBe(
    recoveryMessage({ ...failure, activationIntent: "submit" }, "operation"),
  );
});

it("resolves accepted and rejected session.create and creation-bound session.send outcomes via commandOutcome", async () => {
  const { commandOutcome } = await import("@areal/client");
  const { recoveredOutcome } = await import("./recoveryPresentation.js");

  const createAccepted = commandOutcome(
    {
      commandId: "c-1",
      method: "session.create",
      admissionState: "accepted",
      threadId: "t-1",
    },
    "c-1",
  );
  expect("outcome" in createAccepted).toBe(true);
  if (!("outcome" in createAccepted)) return;
  expect(
    recoveredOutcome({ outcomes: { "c-1": createAccepted.outcome } }, "c-1", "", {
      requestId: "c-1",
      method: "areal/thread/start",
      target: { kind: "project" },
    }),
  ).toEqual(createAccepted.outcome);

  const createRejected = commandOutcome(
    {
      commandId: "c-2",
      method: "session.create",
      admissionState: "rejected",
      error: { message: "denied" },
    },
    "c-2",
  );
  expect("outcome" in createRejected).toBe(true);
  if (!("outcome" in createRejected)) return;
  expect(
    recoveredOutcome({ outcomes: { "c-2": createRejected.outcome } }, "c-2", "", {
      requestId: "c-2",
      method: "areal/thread/start",
      target: { kind: "project" },
    }),
  ).toEqual(createRejected.outcome);

  const sendAccepted = commandOutcome(
    {
      commandId: "s-1",
      method: "session.send",
      admissionState: "accepted",
      threadId: "t-1",
      turnId: "turn-1",
    },
    "s-1",
  );
  expect("outcome" in sendAccepted).toBe(true);
  if (!("outcome" in sendAccepted)) return;
  // 建会管线 send 在 UNKNOWN 时以 project 目标落盘，核对拿到匹配当前线程的 accepted 回执必须成功结算。
  expect(
    recoveredOutcome({ outcomes: { "s-1": sendAccepted.outcome } }, "s-1", "t-1", {
      requestId: "s-1",
      method: "turn/start",
      target: { kind: "project" },
    }),
  ).toEqual(sendAccepted.outcome);
  // 另一线程绝不能误匹配该回执。
  expect(
    recoveredOutcome({ outcomes: { "s-1": sendAccepted.outcome } }, "s-1", "t-other", {
      requestId: "s-1",
      method: "turn/start",
      target: { kind: "project" },
    }),
  ).toBeUndefined();

  const sendRejected = commandOutcome(
    {
      commandId: "s-2",
      method: "session.send",
      admissionState: "rejected",
      error: { message: "creation rejected" },
    },
    "s-2",
  );
  expect("outcome" in sendRejected).toBe(true);
  if (!("outcome" in sendRejected)) return;
  expect(
    recoveredOutcome({ outcomes: { "s-2": sendRejected.outcome } }, "s-2", "t-1", {
      requestId: "s-2",
      method: "turn/start",
      target: { kind: "project" },
    }),
  ).toEqual(sendRejected.outcome);
});
