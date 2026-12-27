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

    // 未访问的历史隐式默认会话（固定在旧默认版本 rev-A）在 inspect 到达前，不得被错误标注为当前目录默认 Model B。
    const archivedImplicit = resolveComposerConfig("p1", "t-archived-implicit", {
      revision: 1,
      model: null,
      defaultModelRevision: "rev-A",
      parameters: {},
      options: {},
    });
    expect(archivedImplicit?.modelName).toBeUndefined();

    // 已缓存的隐式默认会话在 defaultModelRevision 变化后，不得复用旧版本的 modelName 或 resolvedParameters。
    recordComposerConfigHandoff("p1", "t-rev-fence", {
      model: null,
      modelName: "Model A",
      defaultModelRevision: "rev-A",
      resolvedParameters: { reasoningEffort: "low" },
    });
    const revB = resolveComposerConfig("p1", "t-rev-fence", {
      revision: 2,
      model: null,
      defaultModelRevision: "rev-B",
      parameters: {},
      options: {},
    });
    expect(revB?.modelName).toBeUndefined();
    expect(revB?.resolvedParameters).toBeUndefined();

    // 同 defaultModelRevision 下允许复用已确认的隐式名称。
    recordComposerConfigHandoff("p1", "t-rev-same", {
      model: null,
      modelName: "Model A",
      defaultModelRevision: "rev-A",
      resolvedParameters: { reasoningEffort: "low" },
    });
    const revASame = resolveComposerConfig("p1", "t-rev-same", {
      revision: 2,
      model: null,
      defaultModelRevision: "rev-A",
      parameters: {},
      options: {},
    });
    expect(revASame?.modelName).toBe("Model A");
    expect(revASame?.resolvedParameters).toEqual({ reasoningEffort: "low" });

    // 新建草稿交接的隐式默认模型保留已提交的 modelName，直至 inspect 返回权威结果。
    recordComposerConfigHandoff("p1", "t-fresh-implicit", {
      fromDraft: true,
      model: null,
      modelName: "Model B",
      resolvedParameters: { reasoningEffort: "high" },
    });
    const openedFresh = resolveComposerConfig("p1", "t-fresh-implicit", {
      revision: 1,
      model: null,
      defaultModelRevision: "rev-B",
      parameters: {},
      options: {},
    });
    expect(openedFresh?.modelName).toBe("Model B");
    expect(openedFresh?.resolvedParameters).toEqual({ reasoningEffort: "high" });
  });

  it("preserves readOnly profile constraint through active-no-config handoff", () => {
    recordComposerConfigHandoff("p1", "t-ro", {
      fromDraft: true,
      readOnly: true,
      profile: { id: "ro-audit", revision: "1", readOnly: true },
      options: { permissionPreset: "autoReview" },
      permissions: { reviewer: "model", fullAccessAvailable: false, resources: "deployment" },
    });
    const resolved = resolveComposerConfig("p1", "t-ro", undefined);
    expect(resolved?.readOnly).toBe(true);
    expect(resolved?.profile?.readOnly).toBe(true);
  });
});
