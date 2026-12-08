import { describe, expect, it } from "vite-plus/test";
import { pendingPluginOperations } from "./pluginPendingOperations.js";
import type { PluginOperation } from "../pluginTypes.js";

const original: PluginOperation = {
  mutation: "pluginConnection",
  projectId: "project-a",
  pluginId: "plugin-a",
  requestId: "request-a",
};
const pending = {
  method: "areal/plugin/connection",
  params: { id: original.pluginId, requestId: original.requestId },
};

describe("pendingPluginOperations", () => {
  it("keeps a matching request in flight until the response stops being awaited", () => {
    const entries = [{ ...pending, awaitingResponse: true }];
    expect(pendingPluginOperations(entries, original, original.projectId)).toEqual({
      submissionAwaiting: true,
      recoverable: null,
      projectPendingEntries: [],
    });
    expect(pendingPluginOperations([pending], null, original.projectId).recoverable).toEqual(
      original,
    );
  });

  it("retains the original receipt when another request is awaiting its response", () => {
    const other = { ...pending, awaitingResponse: true, params: { requestId: "request-b" } };
    expect(pendingPluginOperations([other], original, original.projectId).recoverable).toBe(
      original,
    );
  });

  it("leaves project configuration and missing request identities for project reconciliation", () => {
    const entries = [
      { method: "areal/mcp/configure", params: { requestId: "request-b" } },
      { method: pending.method, params: { id: original.pluginId } },
    ];
    expect(pendingPluginOperations(entries, null, original.projectId)).toEqual({
      submissionAwaiting: false,
      recoverable: null,
      projectPendingEntries: entries,
    });
  });
});
