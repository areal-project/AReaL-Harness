import { describe, expect, test } from "vite-plus/test";
import { ModeBBrowserControlPlane } from "../../../../packages/browser-automation/src/modeBControl.ts";

describe("ModeBBrowserControlPlane four hard acceptance scenarios", () => {
  test("scenario 1: post-approval user preemption blocks stale agent plan even after returning control", () => {
    const ctrl = new ModeBBrowserControlPlane("page-1");
    const prepared = ctrl.prepareAction("click");
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;

    // 批准后用户在执行前点击“接管”切出真实 Chrome 窗口。
    const take = ctrl.beginTransfer("human");
    expect(ctrl.snapshot().owner).toBe("transferring");
    expect(ctrl.prepareAction("click").ok).toBe(false);
    ctrl.commitTransfer(take);
    expect(ctrl.snapshot().owner).toBe("human");
    expect(ctrl.snapshot().presentation).toBe("human_takeover");

    const blockedWhileHuman = ctrl.executePreparedPlan(prepared.plan.planId);
    expect(blockedWhileHuman.ok).toBe(false);
    if (!blockedWhileHuman.ok) {
      expect(blockedWhileHuman.code).toBe("plan_not_found");
    }

    // 即使人工随后归还控制权，旧 controlEpoch 的回调也不得复活执行。
    const release = ctrl.beginTransfer("agent");
    expect(ctrl.snapshot().owner).toBe("transferring");
    ctrl.commitTransfer(release);
    const staleAfterReturn = ctrl.validateCallback(prepared.plan.identity);
    expect(staleAfterReturn.ok).toBe(false);
    if (!staleAfterReturn.ok) {
      expect(staleAfterReturn.code).toBe("control_epoch_stale");
    }
  });

  test("scenario 2: focus loss during drag releases active drag lock cleanly", () => {
    const ctrl = new ModeBBrowserControlPlane("page-2");
    const started = ctrl.beginDrag("ptr-1", { x: 100, y: 200 });
    expect(started.ok).toBe(true);
    expect(ctrl.snapshot().drag.active).toBe(true);

    // 拖动中窗口失焦 -> 自动释放拖拽，禁止遗留卡死态。
    expect(ctrl.onWindowFocusLost()).toBe(true);
    expect(ctrl.snapshot().drag.active).toBe(false);
    expect(ctrl.snapshot().drag.lastReleaseReason).toBe("focus_lost");

    // 再次触发失焦幂等返回 false。
    expect(ctrl.onWindowFocusLost()).toBe(false);

    // 迟到的旧拖拽手势（epoch 1）不得干扰用户接管并交还后的新拖拽手势（epoch 3）。
    const dragA = ctrl.beginDrag("ptr-a", { x: 10, y: 10 });
    expect(dragA.ok).toBe(true);
    if (!dragA.ok) return;
    const take = ctrl.beginTransfer("human");
    expect(ctrl.snapshot().owner).toBe("transferring");
    expect(ctrl.prepareAction("click").ok).toBe(false);
    ctrl.commitTransfer(take);
    const release = ctrl.beginTransfer("agent");
    expect(ctrl.snapshot().owner).toBe("transferring");
    ctrl.commitTransfer(release);
    const dragB = ctrl.beginDrag("ptr-b", { x: 20, y: 20 });
    expect(dragB.ok).toBe(true);
    if (!dragB.ok) return;

    const staleEnd = ctrl.endDrag({ pointerId: "ptr-a", identity: dragA.identity });
    expect(staleEnd.ok).toBe(false);
    if (!staleEnd.ok) expect(staleEnd.code).toBe("control_epoch_stale");
    expect(ctrl.snapshot().drag.active).toBe(true);
    expect(ctrl.snapshot().drag.pointerId).toBe("ptr-b");

    const validEnd = ctrl.endDrag({ pointerId: "ptr-b", identity: dragB.identity });
    expect(validEnd.ok).toBe(true);
    expect(ctrl.snapshot().drag.active).toBe(false);
  });

  test("scenario 3: stale callback after page generation change is rejected", () => {
    const ctrl = new ModeBBrowserControlPlane("page-3");
    const oldIdentity = ctrl.identity();
    const prepared = ctrl.prepareAction("type");
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;

    // 页面换代（如跨站导航或重建 WebContents/Chrome tab）。
    const nextIdentity = ctrl.advancePageGeneration();
    expect(nextIdentity.pageGeneration).toBe(oldIdentity.pageGeneration + 1);

    const lateResult = ctrl.executePreparedPlan(prepared.plan.planId);
    expect(lateResult.ok).toBe(false);
    if (!lateResult.ok) {
      expect(lateResult.code).toBe("plan_not_found");
    }
  });

  test("scenario 4: closing page revokes all active document grants immediately", () => {
    const ctrl = new ModeBBrowserControlPlane("page-4");
    expect(ctrl.grantDocument("doc-grant-a")).toBe(true);
    expect(ctrl.grantDocument("doc-grant-b")).toBe(true);
    expect(ctrl.hasActiveGrant("doc-grant-a")).toBe(true);

    const prepared = ctrl.prepareAction("upload", { requiresGrantId: "doc-grant-a" });
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;

    const { revokedGrants } = ctrl.closePage();
    expect(revokedGrants).toEqual(["doc-grant-a", "doc-grant-b"]);
    expect(ctrl.hasActiveGrant("doc-grant-a")).toBe(false);
    expect(ctrl.snapshot().activeGrantIds).toEqual([]);
    expect(ctrl.grantDocument("doc-grant-c")).toBe(false);

    const afterClose = ctrl.validateCallback(prepared.plan.identity, "doc-grant-a");
    expect(afterClose.ok).toBe(false);
    if (!afterClose.ok) {
      expect(afterClose.code).toBe("page_closed");
    }
  });
});
