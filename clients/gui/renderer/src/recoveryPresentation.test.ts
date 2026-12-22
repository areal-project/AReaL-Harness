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
