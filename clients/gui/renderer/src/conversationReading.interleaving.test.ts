import { describe, expect, it } from "vite-plus/test";
import {
  attachHoldingAnchor,
  beginReadingRestore,
  canAcceptOlderReadResult,
  changeReadingIntent,
  classifyScrollEvent,
  createReadingState,
  detachToHolding,
  finishReadingRestore,
  navigateToTail,
  navigateToTurn,
  recordProgrammaticScrollWrite,
  resetReadingGeneration,
  settleReadingRestore,
  type ReadingState,
} from "./conversationReading.js";
import type { ReadingAnchor } from "./readingViews.js";

const anchorA: ReadingAnchor = { turnId: "t1", itemId: "i1", blockIndex: 0, offset: 12 };
const anchorB: ReadingAnchor = { turnId: "t2", itemId: "i2", blockIndex: 1, offset: -8 };

type InFlight =
  | { kind: "none" }
  | {
      kind: "olderRead";
      owner: string;
      generation: string;
      viewIntentEpoch: number;
      preserveFollowing: boolean;
    }
  | {
      kind: "restore";
      owner: string;
      generation: string;
      revision: number;
      viewIntentEpoch: number;
    };

type ModelState = {
  reading: ReadingState;
  inFlight: InFlight;
  genCounter: number;
  visibleContentExists: boolean;
  /** 历史是否曾经允许无锚点时接受分页提交（断言必须永为 false） */
  committedPaginationWithoutAnchor: boolean;
  /** 过期请求是否曾经夺回视口归属（断言必须永为 false） */
  staleResultRegainedOwnership: boolean;
};

type ActionName =
  | "detach"
  | "browseItemBoundary"
  | "startOlderRead"
  | "startRestore"
  | "endKey"
  | "turnJump"
  | "newGeneration"
  | "resolveOlderRead"
  | "resolveRestore"
  | "attachAnchor";

function stepModel(model: ModelState, action: ActionName): ModelState {
  const { reading, inFlight } = model;
  switch (action) {
    case "detach": {
      const next = detachToHolding(reading, model.visibleContentExists ? anchorA : undefined);
      return { ...model, reading: next };
    }
    case "browseItemBoundary": {
      if (reading.kind !== "holding") return model;
      // 普通跨项滚动递增 revision，但绝不递增 viewIntentEpoch。
      const next = changeReadingIntent(reading, { kind: "holding", anchor: anchorB });
      return { ...model, reading: next };
    }
    case "startOlderRead": {
      if (inFlight.kind !== "none") return model;
      // 生产契约：有可见内容时，启动分页前必然先捕获锚点进入 holding。
      const prepared =
        reading.kind === "holding" && (reading.anchor || reading.disclosure)
          ? reading
          : detachToHolding(reading, model.visibleContentExists ? anchorA : undefined);
      return {
        ...model,
        reading: prepared,
        inFlight: {
          kind: "olderRead",
          owner: prepared.owner,
          generation: prepared.generation,
          viewIntentEpoch: prepared.viewIntentEpoch,
          preserveFollowing: false,
        },
      };
    }
    case "startRestore": {
      if (inFlight.kind !== "none") return model;
      const restoring = beginReadingRestore(reading, anchorA);
      return {
        ...model,
        reading: restoring,
        inFlight: {
          kind: "restore",
          owner: restoring.owner,
          generation: restoring.generation,
          revision: restoring.revision,
          viewIntentEpoch: restoring.viewIntentEpoch,
        },
      };
    }
    case "endKey": {
      return { ...model, reading: navigateToTail(reading) };
    }
    case "turnJump": {
      return { ...model, reading: navigateToTurn(reading, undefined) };
    }
    case "newGeneration": {
      const nextGen = model.genCounter + 1;
      return {
        ...model,
        genCounter: nextGen,
        reading: resetReadingGeneration(reading, reading.owner, `g${nextGen}`),
      };
    }
    case "resolveOlderRead": {
      if (inFlight.kind !== "olderRead") return model;
      const stale =
        reading.owner !== inFlight.owner ||
        reading.generation !== inFlight.generation ||
        reading.viewIntentEpoch !== inFlight.viewIntentEpoch;
      const accepted = canAcceptOlderReadResult(reading, inFlight);
      const staleRegained = stale && accepted;
      const missingAnchorCommit =
        accepted &&
        model.visibleContentExists &&
        reading.kind === "holding" &&
        reading.anchorState !== "anchor" &&
        reading.anchorState !== "disclosureControl";
      return {
        ...model,
        inFlight: { kind: "none" },
        staleResultRegainedOwnership: model.staleResultRegainedOwnership || staleRegained,
        committedPaginationWithoutAnchor:
          model.committedPaginationWithoutAnchor || missingAnchorCommit,
      };
    }
    case "resolveRestore": {
      if (inFlight.kind !== "restore") return model;
      const stale =
        reading.owner !== inFlight.owner ||
        reading.generation !== inFlight.generation ||
        reading.revision !== inFlight.revision ||
        reading.viewIntentEpoch !== inFlight.viewIntentEpoch;
      const settled = settleReadingRestore(reading, inFlight, "ready");
      const changed = settled !== reading;
      const staleRegained = stale && changed;
      const finalState =
        settled.kind === "restoring" && settled.phase === "ready"
          ? finishReadingRestore(settled)
          : settled;
      return {
        ...model,
        reading: finalState,
        inFlight: { kind: "none" },
        staleResultRegainedOwnership: model.staleResultRegainedOwnership || staleRegained,
      };
    }
    case "attachAnchor": {
      return { ...model, reading: attachHoldingAnchor(reading, anchorB) };
    }
  }
}

describe("reading ownership pure transitions & epoch isolation", () => {
  it("table-driven: separates viewIntentEpoch from item-boundary revision", () => {
    const cases: Array<{
      name: string;
      run: () => {
        before: ReadingState;
        after: ReadingState;
        expectEpochAdvanced: boolean;
        expectRevisionAdvanced: boolean;
        expectKind: ReadingState["kind"];
      };
    }> = [
      {
        name: "ordinary detach to holding keeps epoch",
        run: () => {
          const before = createReadingState("o", "g0");
          const after = detachToHolding(before, anchorA);
          return {
            before,
            after,
            expectEpochAdvanced: false,
            expectRevisionAdvanced: true,
            expectKind: "holding",
          };
        },
      },
      {
        name: "ordinary item-boundary browse keeps epoch",
        run: () => {
          const before = detachToHolding(createReadingState("o", "g0"), anchorA);
          const after = changeReadingIntent(before, { kind: "holding", anchor: anchorB });
          return {
            before,
            after,
            expectEpochAdvanced: false,
            expectRevisionAdvanced: true,
            expectKind: "holding",
          };
        },
      },
      {
        name: "explicit End / returnToBottom advances epoch",
        run: () => {
          const before = detachToHolding(createReadingState("o", "g0"), anchorA);
          const after = navigateToTail(before);
          return {
            before,
            after,
            expectEpochAdvanced: true,
            expectRevisionAdvanced: true,
            expectKind: "following",
          };
        },
      },
      {
        name: "explicit turn jump advances epoch and enters pendingCapture when anchor omitted",
        run: () => {
          const before = createReadingState("o", "g0");
          const after = navigateToTurn(before, undefined);
          return {
            before,
            after,
            expectEpochAdvanced: true,
            expectRevisionAdvanced: true,
            expectKind: "holding",
          };
        },
      },
      {
        name: "reobserve generation reset advances epoch",
        run: () => {
          const before = detachToHolding(createReadingState("o", "g0"), anchorA);
          const after = resetReadingGeneration(before, "o", "g1");
          return {
            before,
            after,
            expectEpochAdvanced: true,
            expectRevisionAdvanced: true,
            expectKind: "following",
          };
        },
      },
    ];

    for (const tc of cases) {
      const result = tc.run();
      expect(result.after.kind, tc.name).toBe(result.expectKind);
      expect(result.after.viewIntentEpoch > result.before.viewIntentEpoch, tc.name).toBe(
        result.expectEpochAdvanced,
      );
      expect(result.after.revision > result.before.revision, tc.name).toBe(
        result.expectRevisionAdvanced,
      );
    }
  });

  it("blocks stale olderRead and restore results in both End-before-reobserve and reobserve-before-End orders", () => {
    // 顺序 1：startOlderRead -> End -> reobserve -> resolveOlderRead
    const s1 = detachToHolding(createReadingState("o", "g0"), anchorA);
    const req1 = {
      owner: s1.owner,
      generation: s1.generation,
      viewIntentEpoch: s1.viewIntentEpoch,
    };
    const afterEnd1 = navigateToTail(s1);
    expect(canAcceptOlderReadResult(afterEnd1, req1)).toBe(false);
    const afterReobs1 = resetReadingGeneration(afterEnd1, "o", "g1");
    expect(canAcceptOlderReadResult(afterReobs1, req1)).toBe(false);

    // 顺序 2：startOlderRead -> reobserve -> End -> resolveOlderRead
    const afterReobs2 = resetReadingGeneration(s1, "o", "g1");
    expect(canAcceptOlderReadResult(afterReobs2, req1)).toBe(false);
    const afterEnd2 = navigateToTail(afterReobs2);
    expect(canAcceptOlderReadResult(afterEnd2, req1)).toBe(false);

    // 普通跨项滚动（revision 递增但 epoch 不变）仍允许当期 olderRead 落定。
    const browsed = changeReadingIntent(s1, { kind: "holding", anchor: anchorB });
    expect(browsed.revision).toBe(s1.revision + 1);
    expect(browsed.viewIntentEpoch).toBe(s1.viewIntentEpoch);
    expect(canAcceptOlderReadResult(browsed, req1)).toBe(true);

    // 恢复终态保留 blocked 与 reason。
    const restoring = beginReadingRestore(createReadingState("o", "g0"), anchorA);
    const blocked = settleReadingRestore(restoring, restoring, "missing");
    expect(blocked).toMatchObject({
      kind: "blocked",
      reason: "missing",
      anchor: anchorA,
      viewIntentEpoch: restoring.viewIntentEpoch,
    });
  });

  it("exhaustive bounded interleaving check across state-space and all transitions", () => {
    const actions: ActionName[] = [
      "detach",
      "browseItemBoundary",
      "startOlderRead",
      "startRestore",
      "endKey",
      "turnJump",
      "newGeneration",
      "resolveOlderRead",
      "resolveRestore",
      "attachAnchor",
    ];
    const initial: ModelState = {
      reading: createReadingState("o", "g0"),
      inFlight: { kind: "none" },
      genCounter: 0,
      visibleContentExists: true,
      committedPaginationWithoutAnchor: false,
      staleResultRegainedOwnership: false,
    };

    const maxDepth = 4;
    let visitedPaths = 0;
    const dfs = (state: ModelState, depth: number, trace: ActionName[]) => {
      visitedPaths++;
      // 不变量 1：过期结果永不夺回视口归属
      expect(state.staleResultRegainedOwnership, `trace=${trace.join("->")}`).toBe(false);
      // 不变量 2：可见内容存在时，分页提交前已捕获锚点
      expect(state.committedPaginationWithoutAnchor, `trace=${trace.join("->")}`).toBe(false);
      // 不变量 3：holding 状态必须显式标注 anchorState
      if (state.reading.kind === "holding") {
        expect(state.reading.anchorState, `trace=${trace.join("->")}`).toBeDefined();
      }
      if (depth >= maxDepth) return;
      for (const action of actions) {
        const next = stepModel(state, action);
        // 避免无意义自环膨胀，但保留所有真实状态迁移路径
        if (
          next.reading === state.reading &&
          next.inFlight === state.inFlight &&
          next.genCounter === state.genCounter
        )
          continue;
        dfs(next, depth + 1, [...trace, action]);
      }
    };

    dfs(initial, 0, []);
    expect(visitedPaths).toBeGreaterThan(200);
  });

  it("verifies post-clamp programmatic scroll provenance, coalescing, no-op writes and native shrink clamp", () => {
    // 1. 相等写入（无位移）不创建挂起标记
    const noOp = recordProgrammaticScrollWrite(undefined, {
      beforeTop: 900,
      afterTop: 900,
      maxScrollTop: 900,
      owner: "o",
      generation: "g0",
    });
    expect(noOp).toBeUndefined();

    // 2. 同帧连续写入 [800, 900] 合并为最新夹紧目标 900
    const first = recordProgrammaticScrollWrite(undefined, {
      beforeTop: 700,
      afterTop: 800,
      maxScrollTop: 1000,
      owner: "o",
      generation: "g0",
    });
    const coalesced = recordProgrammaticScrollWrite(first, {
      beforeTop: 800,
      afterTop: 900,
      maxScrollTop: 1000,
      owner: "o",
      generation: "g0",
    });
    expect(coalesced?.targetTop).toBe(900);
    const classifiedCoalesced = classifyScrollEvent({
      pending: coalesced,
      owner: "o",
      generation: "g0",
      curTop: 900,
      curMaxScrollTop: 1000,
      prevTop: 700,
      prevMaxScrollTop: 1000,
      hasUserUpwardIntent: false,
    });
    expect(classifiedCoalesced.provenance).toBe("programmatic");
    expect(classifiedCoalesced.nextPending).toBeUndefined();

    // 3. 分数 DPR 下写入后夹紧到 899.2，命中程序化来源
    const dprWrite = recordProgrammaticScrollWrite(undefined, {
      beforeTop: 850,
      afterTop: 899.2,
      maxScrollTop: 900,
      owner: "o",
      generation: "g0",
    });
    expect(
      classifyScrollEvent({
        pending: dprWrite,
        owner: "o",
        generation: "g0",
        curTop: 899.2,
        curMaxScrollTop: 900,
        prevTop: 850,
        prevMaxScrollTop: 900,
        hasUserUpwardIntent: false,
      }).provenance,
    ).toBe("programmatic");

    // 4. 内容收缩触发原生夹紧（900 -> 870），且无用户上滚意图 -> shrinkClamp
    expect(
      classifyScrollEvent({
        pending: undefined,
        owner: "o",
        generation: "g0",
        curTop: 870,
        curMaxScrollTop: 870,
        prevTop: 900,
        prevMaxScrollTop: 900,
        hasUserUpwardIntent: false,
      }).provenance,
    ).toBe("shrinkClamp");

    // 5. 同帧收缩 + 用户主动上滚到 800（或存在用户上滚意图）-> user
    expect(
      classifyScrollEvent({
        pending: undefined,
        owner: "o",
        generation: "g0",
        curTop: 800,
        curMaxScrollTop: 870,
        prevTop: 900,
        prevMaxScrollTop: 900,
        hasUserUpwardIntent: false,
      }).provenance,
    ).toBe("user");
    expect(
      classifyScrollEvent({
        pending: undefined,
        owner: "o",
        generation: "g0",
        curTop: 870,
        curMaxScrollTop: 870,
        prevTop: 900,
        prevMaxScrollTop: 900,
        hasUserUpwardIntent: true,
      }).provenance,
    ).toBe("user");
  });
});
