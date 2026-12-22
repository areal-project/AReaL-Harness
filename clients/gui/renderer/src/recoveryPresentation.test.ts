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
