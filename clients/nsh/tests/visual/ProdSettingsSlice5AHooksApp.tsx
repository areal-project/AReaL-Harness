import { mountSettingsSlice5ADemo } from "./settingsSlice5AFixtures";

mountSettingsSlice5ADemo("hooks", {
  hooksInitialList: [
    {
      name: "Format files",
      event: "PostToolUse",
      matcher: "Write",
      argv: ["formatter", "--check"],
      timeoutMs: 10000,
    },
    {
      name: "Guard shell",
      event: "PreToolUse",
      matcher: "Bash",
      argv: ["policy-check", "--strict"],
      timeoutMs: 5000,
    },
  ],
});
