import { describe, expect, it, vi } from "vite-plus/test";
import { createTerminalServices } from "./coreTerminalService.js";
import type { Action } from "../services.js";

describe("createTerminalServices", () => {
  it("skips duplicate resize calls and allows more than 240 TTY controls", async () => {
    const ops: Array<{ operation: string; cols?: number; rows?: number }> = [];
    const action = vi.fn(async (_cmd: string, params: Record<string, unknown>) => {
      const op = String(params.operation);
      ops.push({
        operation: op,
        cols: typeof params.cols === "number" ? params.cols : undefined,
        rows: typeof params.rows === "number" ? params.rows : undefined,
      });
      if (op === "processStart") {
        return { id: "proc-1", shell: "/bin/zsh" };
      }
      if (op === "processOutput") {
        // 保持长轮询挂起直到 dispose
        return await new Promise(() => {});
      }
      return { accepted: true };
    }) as unknown as Action;

    const onError = vi.fn();
    const { terminalService } = createTerminalServices(action, "proj-1", "thread-1", onError);
    const created = await terminalService.create({ cols: 80, rows: 24, clientId: "tab-1" });
    expect(created.id).toBe("proc-1");

    // 与初始尺寸一致的 resize 应直接去重跳过。
    await terminalService.resize({ id: created.id, cols: 80, rows: 24 });
    expect(ops.filter((o) => o.operation === "processResize")).toHaveLength(0);

    // 超过 240 次交互式 TTY 控制（250 次不同尺寸 resize）不应触发旧的 240 上限强杀。
    for (let i = 0; i < 250; i++) {
      await terminalService.resize({ id: created.id, cols: 80 + (i % 20) + 1, rows: 24 + (i % 5) });
    }
    expect(ops.filter((o) => o.operation === "processResize")).toHaveLength(250);
    expect(ops.filter((o) => o.operation === "processTerminate")).toHaveLength(0);
    expect(onError).not.toHaveBeenCalled();

    await terminalService.dispose({ id: created.id });
    expect(ops.filter((o) => o.operation === "processTerminate")).toHaveLength(1);
  });
});
