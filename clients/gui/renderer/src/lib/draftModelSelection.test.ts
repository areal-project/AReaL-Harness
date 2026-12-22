import { describe, expect, it } from "vite-plus/test";
import { composerModelOption, draftModelSelection } from "./draftModelSelection.js";

const model = {
  providerId: "direct",
  modelId: "family/shared-model",
  isDefault: true,
  parameters: { reasoningEffort: "low" },
  capabilities: { reasoning: true, reasoningEffortOptions: ["low", "high"] },
};
const project = { models: [model], state: { connected: true } };
const value = "direct/family/shared-model";

describe("desktop draft explicit effort", () => {
  it.each(["none", "minimal", "max", "custom-effort", "default"])(
    "preserves explicit %s even when absent from catalog capabilities",
    (effort) => {
      expect(draftModelSelection(project, undefined, value, { [value]: effort }).effort).toBe(
        effort,
      );
    },
  );

  it("preserves explicit effort when reasoning is disabled", () => {
    const disabled = { ...project, models: [{ ...model, capabilities: { reasoning: false } }] };
    expect(draftModelSelection(disabled, undefined, value, { [value]: "max" }).effort).toBe("max");
  });

  it("keeps independent choices for providers sharing a model ID", () => {
    const providers = { ...project, models: [model, { ...model, providerId: "relay" }] };
    const efforts = { [value]: "minimal", "relay/family/shared-model": "max" };
    expect(draftModelSelection(providers, undefined, value, efforts).effort).toBe("minimal");
    expect(
      draftModelSelection(providers, undefined, "relay/family/shared-model", efforts).effort,
    ).toBe("max");
  });

  it("retains the existing fallback for an unsupported inherited preference", () => {
    const remembered = {
      ...project,
      lastAcceptedModel: {
        model: { providerId: "direct" },
        modelId: model.modelId,
        reasoningEffort: "max",
      },
    };
    expect(draftModelSelection(remembered, undefined, null, {})).toMatchObject({
      effectiveModel: value,
      effort: "low",
      notice: "effort-unsupported",
    });
    expect(draftModelSelection(remembered, undefined, null, { [value]: "max" }).effort).toBe("max");
  });
});

describe("desktop draft Fast intent", () => {
  const fastProject = {
    ...project,
    models: [
      { ...model, parameters: { reasoningEffort: "low", serviceTier: "fast" } },
      { ...model, providerId: "relay", parameters: { reasoningEffort: "high" } },
    ],
  };

  it("inherits configured Fast independently from effort", () => {
    expect(draftModelSelection(fastProject, undefined, value, { [value]: "max" })).toMatchObject({
      effort: "max",
      serviceTier: "fast",
    });
  });

  it("keeps explicit Off over configured Fast", () => {
    expect(draftModelSelection(fastProject, undefined, value, {}, "default")).toMatchObject({
      effort: "low",
      serviceTier: "default",
    });
  });

  it("carries explicit Fast across model changes without changing effort", () => {
    expect(
      draftModelSelection(fastProject, undefined, "relay/family/shared-model", {}, "fast"),
    ).toMatchObject({ effort: "high", serviceTier: "fast" });
    expect(
      draftModelSelection(fastProject, undefined, "relay/family/shared-model", {}).serviceTier,
    ).toBeUndefined();
  });
});

describe("new conversation model ownership", () => {
  it("preselects the first available model on first use when no lastAcceptedModel exists", () => {
    const multi = {
      ...project,
      models: [
        { ...model, providerId: "disabled", modelId: "offline", available: false },
        model,
        { ...model, providerId: "relay", modelId: "second" },
      ],
    };
    expect(
      draftModelSelection(multi, { model: { providerId: "old", modelId: "old" } }, null, {}),
    ).toMatchObject({ effectiveModel: value, notice: "" });
  });
  it("uses the last accepted model over a preset and preserves a draft choice", () => {
    const remembered = {
      ...project,
      lastAcceptedModel: {
        model: { providerId: "direct" },
        modelId: model.modelId,
        reasoningEffort: "high",
      },
    };
    expect(
      draftModelSelection(remembered, { model: { providerId: "old", modelId: "old" } }, null, {}),
    ).toMatchObject({ effectiveModel: value, effort: "high" });
    expect(draftModelSelection(remembered, undefined, value, {}).effectiveModel).toBe(value);
  });
  it("restores per-model saved effort when switching models without a draft override", () => {
    const multi = {
      ...project,
      models: [model, { ...model, providerId: "relay" }],
    };
    const saved = { "relay/family/shared-model": "high" };
    expect(
      draftModelSelection(multi, undefined, "relay/family/shared-model", {}, undefined, saved),
    ).toMatchObject({
      effectiveModel: "relay/family/shared-model",
      effort: "high",
    });
  });
});

it("an unavailable remembered choice returns to the picker with a notice without silently switching", () => {
  const unavailable = {
    ...project,
    models: [
      { ...model, available: false },
      { ...model, providerId: "backup", modelId: "healthy", available: true },
    ],
    lastAcceptedModel: { model: { providerId: "direct" }, modelId: model.modelId },
  };
  expect(draftModelSelection(unavailable, undefined, null, {})).toMatchObject({
    effectiveModel: "",
    notice: "remembered-unavailable",
  });
});

it("never renders an opaque catalog reason as model guidance", () => {
  const option = composerModelOption({
    ...model,
    available: false,
    unavailableReason: "RESOURCE_UNAVAILABLE",
  });
  expect(option.unavailableReason).toBeTruthy();
  expect(option.unavailableReason).not.toContain("RESOURCE_UNAVAILABLE");
});

it.each(["storageAuthorizationRequired", "storageMissing", "storageLocked"])(
  "explains %s before waking a disconnected project",
  (unavailableReason) => {
    const offline = {
      ...project,
      state: { connected: false },
      models: [{ ...model, available: false, unavailableReason }],
    };
    const selection = draftModelSelection(offline, undefined, value, {});
    expect(selection.credentialBlock).toMatch(/密钥|钥匙串|凭据|credential|Keychain/i);
    expect(
      draftModelSelection({ ...offline, models: [model] }, undefined, value, {}).credentialBlock,
    ).toBeUndefined();
  },
);
