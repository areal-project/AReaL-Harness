import { describe, expect, it, vi } from "vite-plus/test";
import { call, type PlatformServices } from "./services.js";

describe("platform command validation", () => {
  it("shares concurrent worktree reads and validates the non-Git response", async () => {
    const value = {
      branches: [],
      worktrees: [],
      environments: [],
      environmentRevision: 0,
      defaultRoot: "/trees",
      settings: {
        worktreeRoot: "",
        branchPrefix: "areal",
        fetchBeforeCreate: false,
        autoCleanup: false,
        keepCount: 10,
      },
    };
    const command = vi.fn(async () => ({ ok: true, value }));
    const services = { command } as unknown as PlatformServices;
    const read = () =>
      call(services, "workspace", { operation: "worktreeOptions", projectId: "project" });
    expect(await Promise.all([read(), read()])).toEqual([value, value]);
    expect(command).toHaveBeenCalledOnce();
  });

  it("rejects invalid input before dispatch after loading the command schema", async () => {
    const command = vi.fn();
    const services = { command } as unknown as PlatformServices;
    await expect(
      call(services, "library", {
        operation: "renameThread",
        projectId: "project",
        threadId: "thread",
        title: 42,
      } as never),
    ).rejects.toMatchObject({ code: "INVALID_DESKTOP_REQUEST" });
    expect(command).not.toHaveBeenCalled();
  });

  it("rejects an invalid response before returning the command result", async () => {
    const command = vi.fn(async () => ({ ok: true, value: 42 }));
    const services = { command } as unknown as PlatformServices;
    await expect(call(services, "list", { projectId: "project" })).rejects.toThrow();
    expect(command).toHaveBeenCalledOnce();
  });
});
