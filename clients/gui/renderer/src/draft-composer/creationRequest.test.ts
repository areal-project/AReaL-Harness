import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { makeCreationRequest, readPendingCreateId } from "./creationRequest.js";

afterEach(() => vi.unstubAllGlobals());

describe("readPendingCreateId", () => {
  it.each([
    [JSON.stringify({ requestId: "frozen" }), "earlier", "frozen", false],
    [null, "earlier", "earlier", false],
    ["{", "earlier", "earlier", false],
    ["{", null, null, true],
    [JSON.stringify({ requestId: " " }), null, null, true],
    [null, null, null, false],
  ] as const)("reads frozen %s and saved %s", (frozen, saved, requestId, corrupt) => {
    const records = new Map([
      ["draft:pending-create-request", frozen],
      ["draft:pending-create", saved],
    ]);
    vi.stubGlobal("localStorage", { getItem: (key: string) => records.get(key) ?? null });
    expect(readPendingCreateId("draft")).toEqual({ requestId, corrupt });
  });
});

it("freezes the prepared owner's model, selected profile revision and worktree for this request", () => {
  const profile = { id: "review", revision: "r1" };
  const parameters = { reasoningSummary: "auto", reasoningEffort: "low", temperature: 0.5 };
  const worktree = {
    mode: "worktree",
    sourceRoot: "/source",
    ref: "main",
    worktreeRoot: "/trees",
    branch: "topic",
    branchPrefix: "task",
  } as const;
  const request = makeCreationRequest(
    {
      id: "prepared",
      core: { features: { permissionPresets: true } },
      profiles: [profile],
      models: [{ providerId: "p", modelId: "m", parameters, capabilities: { reasoning: false } }],
    },
    worktree,
    "original",
    {
      profileSelection: JSON.stringify(profile),
      permission: "ask",
      plan: true,
      effectiveModel: "p/m",
      currentModel: { parameters: { temperature: 1 } },
      requestedServiceTier: "fast",
    },
  );
  expect(request).toMatchObject({
    projectId: "prepared",
    requestId: "original",
    model: { providerId: "p", modelId: "m" },
    options: { readOnly: true, permissionPreset: "ask" },
    profile,
    worktree,
  });
  expect(request.parameters).toEqual({ temperature: 0.5, serviceTier: "fast" });
  expect(request.worktree).not.toBe(worktree);
  expect(parameters).toEqual({
    reasoningSummary: "auto",
    reasoningEffort: "low",
    temperature: 0.5,
  });
  expect(request).not.toHaveProperty("firstMessage");

  const oneRtt = makeCreationRequest(
    {
      id: "prepared",
      core: { features: { permissionPresets: true } },
      profiles: [profile],
      models: [{ providerId: "p", modelId: "m", parameters, capabilities: { reasoning: false } }],
    },
    undefined,
    "one-rtt",
    {
      profileSelection: JSON.stringify(profile),
      permission: "ask",
      plan: true,
      effectiveModel: "p/m",
      currentModel: { parameters: { temperature: 1 } },
      requestedServiceTier: "fast",
    },
    { text: "hello 1-rtt" },
  );
  expect(oneRtt).toMatchObject({
    projectId: "prepared",
    requestId: "one-rtt",
    model: { providerId: "p", modelId: "m" },
    options: { readOnly: true, permissionPreset: "ask" },
    profile,
    firstMessage: { text: "hello 1-rtt" },
  });
});
