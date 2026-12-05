import { describe, expect, it, vi } from "vite-plus/test";
import { HostClient } from "@areal/client";
import type { Action } from "./services.js";
import { uploadComposerFiles } from "./ComposerUploads.js";
import {
  composerUploadOwner,
  composerUploads,
  forgetComposerUploads,
} from "./ComposerUploadState.js";

const receipt = (id: string) => ({ uri: `core-media:${id}`, mimeType: "text/plain" });
describe("composer attachment preparation", () => {
  it.each(["timeout", "unknown", "rejected"] as const)(
    "another Send respects the Host upload outcome after %s",
    async (outcome) => {
      const owner = crypto.randomUUID();
      const files = [new File(["abc"], "note.txt", { type: "text/plain" })];
      const uploadIds: string[] = [];
      const identity = {
        hostId: "host",
        hostGeneration: "host-gen",
        gatewayGeneration: "gateway",
        connectionId: "connection",
        writeMethods: ["attachment.upload"],
      };
      let accept = false;
      const client = new HostClient({
        origin: "areal-ui://app",
        writes: true,
        bootstrap: async () => undefined,
        transport: async () => ({
          identity,
          transport: {
            close() {},
            async request() {
              return {
                ...identity,
                subscriptionId: "shell",
                sequence: 0,
                snapshot: {
                  projects: [
                    {
                      projectId: "project",
                      workspace: "/project",
                      projectless: false,
                      state: "ready",
                      serviceGeneration: "core",
                      summaries: { state: "fresh", items: [] },
                      attention: { state: "unknown" },
                    },
                  ],
                  navigation: [],
                },
              };
            },
            async write(_method, params) {
              uploadIds.push(String(params.uploadId));
              if (!accept) {
                if (outcome === "timeout")
                  throw Object.assign(new Error("lost reply"), { clientCode: "TIMEOUT" });
                throw Object.assign(new Error("Host response"), {
                  code: outcome === "unknown" ? "SUBMISSION_UNKNOWN" : "INVALID_PARAMS",
                });
              }
              return {
                uploadId: params.uploadId,
                receivedBytes: 3,
                attachment: {
                  uri: `areal://blob/${"a".repeat(64)}`,
                  mimeType: "text/plain",
                  sizeBytes: 3,
                },
              };
            },
          },
        }),
      });
      const action = (async (
        _method: "media",
        params: { projectId: string; threadId: string; bytes: Uint8Array; mime: string },
      ) => client.upload(params.projectId, params.threadId, params.bytes, params.mime)) as Action;
      const send = () => uploadComposerFiles(action, "project", "thread", files, undefined, owner);
      try {
        await client.retry();
        await expect(send()).rejects.toThrow();
        const sent = [...uploadIds];
        expect(sent).toHaveLength(outcome === "timeout" ? 2 : 1);
        expect(new Set(sent).size).toBe(1);
        accept = true;
        if (outcome !== "rejected") {
          expect(composerUploads(owner).states.get(files[0])?.state).toBe("unknown");
          await expect(send()).rejects.toMatchObject({ submissionUnknown: true });
          expect(uploadIds).toEqual(sent);
        } else {
          expect(composerUploads(owner).states.get(files[0])?.state).toBe("failed");
          expect(await send()).toHaveLength(1);
          expect(new Set(uploadIds).size).toBe(2);
        }
      } finally {
        client.close();
        forgetComposerUploads(owner, files);
      }
    },
  );
  it("keeps successful receipts when another file fails and retries only the failed file", async () => {
    const owner = crypto.randomUUID();
    const files = [new File(["first"], "first.txt"), new File(["second"], "second.txt")];
    const action = vi.fn<Action>();
    const invoke = action as Action;
    action
      .mockResolvedValueOnce(receipt("first"))
      .mockRejectedValueOnce(new Error("upload denied"));
    await expect(
      uploadComposerFiles(invoke, "project", "thread", files, undefined, owner),
    ).rejects.toThrow("second.txt: 操作没有完成，请重试。");
    expect(composerUploads(owner).states.get(files[0])?.state).toBe("ready");
    expect(composerUploads(owner).states.get(files[1])?.state).toBe("failed");
    action.mockResolvedValueOnce(receipt("second"));
    const attachments = await uploadComposerFiles(
      invoke,
      "project",
      "thread",
      files,
      undefined,
      owner,
    );
    expect(attachments.map((attachment) => attachment.url)).toEqual([
      "core-media:first",
      "core-media:second",
    ]);
    expect(action).toHaveBeenCalledTimes(3);
    expect(composerUploads(owner).states.get(files[1])?.state).toBe("ready");
    forgetComposerUploads(owner, files);
  });

  it("preserves UNKNOWN upload facts and never uploads that file again on another Send", async () => {
    const owner = crypto.randomUUID();
    const files = [new File(["first"], "first.txt"), new File(["second"], "second.txt")];
    const unknown = Object.assign(new Error("upload response lost"), { submissionUnknown: true });
    const action = vi.fn<Action>();
    action.mockResolvedValueOnce(receipt("first")).mockRejectedValueOnce(unknown);
    const prepare = () =>
      uploadComposerFiles(action as Action, "project", "thread", files, undefined, owner);
    await expect(prepare()).rejects.toMatchObject({ submissionUnknown: true });
    expect(composerUploads(owner).states.get(files[0])?.state).toBe("ready");
    expect(composerUploads(owner).states.get(files[1])?.state).toBe("unknown");
    await expect(prepare()).rejects.toMatchObject({ submissionUnknown: true });
    expect(action).toHaveBeenCalledTimes(2);
    expect(composerUploads(owner).accepted.get(files[0])?.url).toBe("core-media:first");
    forgetComposerUploads(owner, files);
  });

  it("shares in-flight preparation and waits for the upload receipt", async () => {
    const owner = crypto.randomUUID();
    const file = new File(["content"], "document.txt");
    let finish!: (value: ReturnType<typeof receipt>) => void;
    const action = vi.fn<Action>();
    const invoke = action as Action;
    action.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const first = uploadComposerFiles(invoke, "project", "thread", [file], undefined, owner);
    const second = uploadComposerFiles(invoke, "project", "thread", [file], undefined, owner);
    await vi.waitFor(() => expect(action).toHaveBeenCalledTimes(1));
    expect(composerUploads(owner).states.get(file)?.state).toBe("uploading");
    finish(receipt("document"));
    expect(await first).toEqual(await second);
    forgetComposerUploads(owner, [file]);
  });

  it("reuses a worktree receipt after the draft becomes the opened thread", async () => {
    const file = new File(["content"], "document.txt");
    const createdProject = {
      id: "logical-project",
      root: "/source",
      core: { instanceId: "source-core", serviceGeneration: "source-core" },
      state: {
        threads: {
          thread: {
            executionCore: { instanceId: "worktree-core", serviceGeneration: "worktree-core" },
          },
        },
      },
    };
    const openedProject = {
      ...createdProject,
      root: "/new-worktree",
      core: { instanceId: "worktree-core", serviceGeneration: "worktree-core" },
    };
    const action = vi.fn<Action>();
    action.mockResolvedValueOnce(receipt("worktree"));
    const initialOwner = composerUploadOwner(createdProject, "thread");
    const openedOwner = composerUploadOwner(openedProject, "thread");
    await uploadComposerFiles(
      action as Action,
      "logical-project",
      "thread",
      [file],
      undefined,
      initialOwner,
    );
    const result = await uploadComposerFiles(
      action as Action,
      "logical-project",
      "thread",
      [file],
      undefined,
      openedOwner,
    );
    expect(result[0].url).toBe("core-media:worktree");
    expect(action).toHaveBeenCalledTimes(1);
    forgetComposerUploads(initialOwner, [file]);
    forgetComposerUploads(openedOwner, [file]);
  });

  it("keeps worktree upload receipts across public and shared Core projections", async () => {
    const file = new File(["content"], "document.txt");
    const createdProject = {
      id: "project",
      core: { instanceId: "source", serviceGeneration: "source" },
      state: {
        threads: {
          thread: { executionCore: { instanceId: "service", serviceGeneration: "generation" } },
        },
      },
    };
    const openedProject = {
      id: "project",
      core: { instanceId: "generation", serviceGeneration: "generation" },
      state: {
        threads: {
          thread: { executionCore: { instanceId: "generation", serviceGeneration: "generation" } },
        },
      },
    };
    const action = vi.fn<Action>().mockResolvedValue(receipt("worktree"));
    const initialOwner = composerUploadOwner(createdProject, "thread");
    const openedOwner = composerUploadOwner(openedProject, "thread");
    await uploadComposerFiles(
      action as Action,
      "project",
      "thread",
      [file],
      undefined,
      initialOwner,
    );
    await uploadComposerFiles(
      action as Action,
      "project",
      "thread",
      [file],
      undefined,
      openedOwner,
    );
    expect(action).toHaveBeenCalledTimes(1);
    expect(
      composerUploadOwner(
        {
          ...openedProject,
          state: {
            threads: {
              thread: {
                executionCore: { instanceId: "replacement", serviceGeneration: "replacement" },
              },
            },
          },
        },
        "thread",
      ),
    ).not.toBe(openedOwner);
    forgetComposerUploads(initialOwner, [file]);
    forgetComposerUploads(openedOwner, [file]);
  });

  it("does not retain a file removed while its individual retry is uploading", async () => {
    const owner = crypto.randomUUID();
    const file = new File(["content"], "document.txt");
    const preparation = composerUploads(owner);
    let finish!: (value: ReturnType<typeof receipt>) => void;
    const action = vi.fn<Action>();
    action.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const upload = uploadComposerFiles(
      action as Action,
      "project",
      "thread",
      [file],
      undefined,
      owner,
    );
    await vi.waitFor(() => expect(action).toHaveBeenCalledTimes(1));
    forgetComposerUploads(owner, [file]);
    finish(receipt("removed"));
    await upload;
    expect(preparation.accepted.size).toBe(0);
    expect(preparation.states.size).toBe(0);
    expect(preparation.inFlight.size).toBe(0);
    expect(composerUploads(owner)).not.toBe(preparation);
    forgetComposerUploads(owner, []);
  });

  it("does not reuse an old Core instance's media receipt", async () => {
    const file = new File(["content"], "document.txt");
    const firstOwner = composerUploadOwner(
      {
        id: "project",
        root: "/worktree",
        core: { instanceId: "first", serviceGeneration: "first" },
      },
      "thread",
    );
    const secondOwner = composerUploadOwner(
      {
        id: "project",
        root: "/worktree",
        core: { instanceId: "second", serviceGeneration: "second" },
      },
      "thread",
    );
    const action = vi.fn<Action>();
    const invoke = action as Action;
    action.mockResolvedValueOnce(receipt("first")).mockResolvedValueOnce(receipt("second"));
    await uploadComposerFiles(invoke, "project", "thread", [file], undefined, firstOwner);
    const result = await uploadComposerFiles(
      invoke,
      "project",
      "thread",
      [file],
      undefined,
      secondOwner,
    );
    expect(result[0].url).toBe("core-media:second");
    expect(action).toHaveBeenCalledTimes(2);
    forgetComposerUploads(firstOwner, [file]);
    forgetComposerUploads(secondOwner, [file]);
  });

  it("recovers final-chunk upload receipt across transient unavailable shell state but rejects replacement generation", async () => {
    const identity = {
      hostId: "host",
      hostGeneration: "host-gen",
      gatewayGeneration: "gateway",
      connectionId: "connection",
      writeMethods: ["attachment.upload"],
    };
    for (const nextShell of ["transient-unavailable", "replacement-generation"] as const) {
      let subscriptionCount = 0;
      let shellState: "ready" | "unavailable" = "ready";
      let shellGeneration: string | undefined = "core";
      let pushEvent!: (event: unknown) => void;
      const uploadIds: string[] = [];
      const client = new HostClient({
        origin: "areal-ui://app",
        writes: true,
        bootstrap: async () => undefined,
        transport: async ({ onEvent }) => {
          pushEvent = onEvent;
          return {
            identity,
            transport: {
              close() {},
              async request(method) {
                if (method === "shell.unsubscribe") return { closed: true };
                return {
                  ...identity,
                  subscriptionId: `shell-${++subscriptionCount}`,
                  sequence: 0,
                  snapshot: {
                    projects: [
                      {
                        projectId: "project",
                        workspace: "/project",
                        projectless: false,
                        state: shellState,
                        ...(shellGeneration ? { serviceGeneration: shellGeneration } : {}),
                        summaries: { state: "fresh", items: [] },
                        attention: { state: "unknown" },
                      },
                    ],
                    navigation: [],
                  },
                };
              },
              async write(_method, params, context) {
                expect(context?.serviceGeneration).toBe("core");
                uploadIds.push(String(params.uploadId));
                if (uploadIds.length === 1) {
                  if (nextShell === "transient-unavailable") {
                    shellState = "unavailable";
                    shellGeneration = undefined;
                  } else {
                    shellState = "ready";
                    shellGeneration = "replacement";
                  }
                  pushEvent({
                    ...identity,
                    event: "shell.invalidated",
                    subscriptionId: `shell-${subscriptionCount}`,
                    sequence: 1,
                  });
                  await Promise.resolve();
                  await Promise.resolve();
                  throw Object.assign(new Error("Core probe incomplete"), {
                    code: "CORE_UNAVAILABLE",
                    submissionUnknown: true,
                  });
                }
                return {
                  uploadId: params.uploadId,
                  receivedBytes: 3,
                  attachment: {
                    uri: `areal://blob/${"b".repeat(64)}`,
                    mimeType: "text/plain",
                    sizeBytes: 3,
                  },
                };
              },
            },
          };
        },
      });
      try {
        await client.retry();
        if (nextShell === "transient-unavailable") {
          const uploaded = await client.upload(
            "project",
            "thread",
            new Uint8Array([1, 2, 3]),
            "text/plain",
          );
          expect(uploaded.uri).toBe(`areal://blob/${"b".repeat(64)}`);
          expect(uploadIds).toHaveLength(2);
          expect(new Set(uploadIds).size).toBe(1);
        } else {
          await expect(
            client.upload("project", "thread", new Uint8Array([1, 2, 3]), "text/plain"),
          ).rejects.toMatchObject({ submissionUnknown: true });
          expect(uploadIds).toHaveLength(1);
        }
      } finally {
        client.close();
      }
    }
  });
});
