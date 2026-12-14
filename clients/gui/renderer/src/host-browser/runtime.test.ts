import { expect, test } from "vite-plus/test";
import { BrowserRuntime, type ReadTransport } from "@areal/client";

const context = { projectId: "project", serviceGeneration: "current" };
const status = {
  phase: "missing",
  received: 0,
  bytes: 0,
  expandedBytes: 0,
  installedVersions: [],
  canManage: true,
  schedulePreflight: true,
  restartRequired: false,
};
const read: ReadTransport = {
  async request() {
    return status;
  },
  close() {},
};

test("Web can project status but cannot submit runtime changes", async () => {
  const client = new BrowserRuntime();
  client.connect(read);
  expect(await client.request(context, { action: "status" })).toEqual({
    ...status,
    canManage: false,
  });
  for (const action of ["install", "prune"] as const)
    await expect(client.request(context, { action })).rejects.toThrow("FORBIDDEN");
});

test("runtime actions carry intent and a fresh command, and late replies are discarded", async () => {
  const client = new BrowserRuntime();
  const commands = new Set<string>();
  client.connect({
    ...read,
    async write(method, params, owner, id) {
      expect(method).toBe("browser.runtime.import");
      expect(params).toEqual({ archive: "/media", descriptor: "/signed", userIntent: true });
      expect(owner).toEqual(context);
      expect(id).toBeTruthy();
      commands.add(id!);
      return { ...status, phase: "installing", operationId: id };
    },
  });
  const input = { action: "import", archive: "/media", descriptor: "/signed" } as const;
  const result = await client.request(context, input);
  expect(result.phase).toBe("installing");
  expect(commands.has(result.operationId!)).toBe(true);
  const late = client.request(context, input);
  client.connect(read);
  await expect(late).rejects.toThrow("DISCONNECTED");
  expect(commands.size).toBe(2);
  client.connect({
    ...read,
    async request() {
      return { ...status, phase: "other" };
    },
  });
  await expect(client.request(context, { action: "status" })).rejects.toThrow("INVALID_PARAMS");
});
