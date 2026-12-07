import { describe, expect, it } from "vite-plus/test";
import { agentTask, childThreadStatus } from "./AgentIdentity.js";

describe("agentTask", () => {
  it("ignores structured input objects from older agent records", () => {
    expect(
      agentTask({
        arguments: {
          input: { path: "workspace/file.txt", text: "内容" },
        },
      }),
    ).toBeUndefined();
  });

  it("reads text parts from delegation input arrays", () => {
    expect(
      agentTask({
        arguments: {
          input: [
            { type: "text", text: "检查启动问题" },
            { type: "image", uri: "areal://blob/1" },
          ],
        },
      }),
    ).toBe("检查启动问题");
  });
});

describe("childThreadStatus", () => {
  it("reads authoritative last-turn and active/systemError thread statuses without guessing from idle", () => {
    expect(childThreadStatus({ turns: [{ status: "completed" }] })).toBe("completed");
    expect(childThreadStatus({ turns: [{ status: "failed" }] })).toBe("failed");
    expect(childThreadStatus({ turns: [{ status: "inProgress" }] })).toBe("inProgress");
    expect(childThreadStatus({ turns: [{ status: "interrupted" }] })).toBe("interrupted");
    expect(childThreadStatus({ status: { type: "active" }, turns: [] })).toBe("inProgress");
    expect(childThreadStatus({ status: { type: "systemError" }, turns: [] })).toBe("failed");
    expect(childThreadStatus({ status: { type: "idle" }, turns: [] })).toBeUndefined();
    expect(childThreadStatus({ status: { type: "notLoaded" }, turns: [] })).toBeUndefined();
  });
});
