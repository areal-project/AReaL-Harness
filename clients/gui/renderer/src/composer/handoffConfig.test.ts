import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  clearComposerConfigHandoff,
  recordComposerConfigHandoff,
  resolveComposerConfig,
} from "./handoffConfig.js";

describe("composer config handoff cache", () => {
  afterEach(() => {
    clearComposerConfigHandoff();
  });

  it("supplies Draft handoff snapshot before authoritative config arrives without leaking to unvisited threads", () => {
    const handoff = {
      model: { providerId: "test", modelId: "claude-sonnet-4-6" },
      modelName: "claude-sonnet-4-6",
      parameters: { reasoningEffort: "high" },
      resolvedParameters: { reasoningEffort: "high" },
      options: { permissionPreset: "autoReview" },
      permissions: { reviewer: "model", fullAccessAvailable: true, resources: "deployment" },
    };
    recordComposerConfigHandoff("p1", "t-new", handoff);

    expect(resolveComposerConfig("p1", "t-new", undefined)).toEqual(handoff);
    expect(resolveComposerConfig("p1", "t-unvisited", undefined)).toBeUndefined();
  });

  it("hydrates missing resolvedParameters and implicit modelName monotonically until refreshInspections settles", () => {
    recordComposerConfigHandoff("p1", "t1", {
      model: { providerId: "test", modelId: "m1" },
      resolvedParameters: { reasoningEffort: "high", serviceTier: "fast" },
      options: { permissionPreset: "ask" },
    });

    const partial = {
      revision: 1,
      model: { providerId: "test", modelId: "m1" },
      parameters: {},
      options: { permissionPreset: "ask" },
    };
    expect(resolveComposerConfig("p1", "t1", partial)?.resolvedParameters).toEqual({
      reasoningEffort: "high",
      serviceTier: "fast",
    });

    // 模型切换后不再复用旧模型的 resolvedParameters。
    const switched = {
      revision: 2,
      model: { providerId: "test", modelId: "m2" },
      parameters: {},
      options: { permissionPreset: "ask" },
    };
    expect(resolveComposerConfig("p1", "t1", switched)?.resolvedParameters).toBeUndefined();

    // 隐式默认模型在 inspect 到达前直接回退到目录中的默认模型名，不闪现“历史默认模型未知”。
    const implicit = resolveComposerConfig(
      "p1",
      "t-implicit",
      { revision: 1, model: null, parameters: {}, options: {} },
      [{ providerId: null, modelId: "default-model", displayName: "Default Model" }],
    );
    expect(implicit?.modelName).toBe("Default Model");
  });
});
