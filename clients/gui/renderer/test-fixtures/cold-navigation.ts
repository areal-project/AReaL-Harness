import { createHostReadServices } from "../src/host-services";
import type { PlatformServices } from "../src/services";

export function coldNavigation(base: PlatformServices): PlatformServices {
  const identity = { connectionId: "socket", gatewayGeneration: "gateway" };
  const switching = location.hash === "#switch";
  const ready = new Set(switching ? ["home", "cold"] : ["home"]);
  const events: string[] = [];
  const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const projects = ["home", "cold", "tree", "early", "fail", "rapid"].map((projectId) => ({
    projectId,
    workspace: "/" + projectId,
    projectless: false,
    alias: { sourceId: "source", projectId },
    ...(projectId === "tree"
      ? {
          logicalProjectId: "home",
          worktree: {
            state: "ready",
            directory: "/tree",
            checkoutRoot: "/tree",
            branch: "feature",
            base: "main",
            sourceRoot: "/home",
            requestId: "request",
            automatic: true,
          },
        }
      : {}),
    attention: { state: "unknown" },
    summaries: {
      state: "fresh",
      items: [{ id: projectId, name: "Session " + projectId, desktop: { archived: false } }],
    },
  }));
  const navigation = {
    sourceId: "source",
    preferences: { sidebarSort: "manual" },
    settings: {},
    state: "available",
    bindings: projects.map(({ projectId }) => ({
      projectId,
      alias: projectId,
      projectless: false,
    })),
    projects: {},
    threads: {},
    projectOrder: projects.filter((p) => !p.logicalProjectId).map((p) => p.projectId),
    sections: [],
    sidebarThreadOrder: [],
    sidebarRevision: 1,
  };
  localStorage.setItem("areal-gui:project", "home");
  localStorage.setItem("areal-gui:thread:home", "home");
  Object.assign(window, { coldEvents: events });
  const host = createHostReadServices(undefined, {
    origin: "areal-ui://app",
    bootstrap: async () => {
      throw Error("Unexpected bootstrap");
    },
    transport: async () => ({
      identity: {
        ...identity,
        hostId: "host",
        hostGeneration: "generation",
        persistedHistory: true,
        persistedWatch: true,
        writeMethods: ["project.activate", "session.send"],
      },
      transport: {
        close() {},
        async request(method, _params, context) {
          if (method === "shell.subscribe")
            return {
              ...identity,
              subscriptionId: "shell",
              sequence: 0,
              snapshot: {
                projects: projects.map((p) => ({
                  ...p,
                  ...(ready.has(p.projectId)
                    ? { state: "ready", serviceGeneration: "live" }
                    : { state: "stopped" }),
                })),
                navigation: [navigation],
              },
            };
          if (
            method === "session.open" ||
            method === "session.openPersisted" ||
            method === "session.watch"
          ) {
            const id = String(_params.threadId);
            const persisted = method === "session.openPersisted" || _params.mode === "persisted";
            if (method === "session.watch") {
              const project = String(context?.projectId);
              events.push(
                ["watch", project, id, persisted ? "disk" : context?.serviceGeneration].join(":"),
              );
              if (ready.has(project) === persisted) throw Error("Wrong watch mode");
            }
            events.push(method + ":" + id);
            if (
              persisted &&
              location.hash === "#hold-history" &&
              (id === "tree" || id === "early")
            ) {
              await new Promise<void>((resolve) => {
                window.addEventListener("release-history:" + id, () => resolve(), { once: true });
              });
            } else if (persisted) await delay(300);
            return {
              ...identity,
              ...context,
              subscriptionId: "sub-" + id,
              sequence: 0,
              view: "conversation",
              threadId: id,
              ...(persisted
                ? {
                    serviceGeneration: "saved",
                    access: { kind: "persisted", readOnly: true, snapshotId: "saved" },
                  }
                : {}),
              snapshot: {
                thread: {
                  id,
                  name: "Session " + id,
                  ...(id === "agent" ? { parentThreadId: "v2" } : {}),
                  ...(id === "v2" || id === "v1" || id === "cancel"
                    ? {
                        conversation: {
                          kind: "side",
                          policy: { kind: id === "v1" ? "sideReadOnlyV1" : "sideExecutableV2" },
                          origin: { sourceThreadId: context?.projectId },
                        },
                      }
                    : {}),
                  desktop: {
                    configuration: {
                      revision: 1,
                      model: { providerId: "local", modelId: "saved-model" },
                      options: { permissionPreset: "ask" },
                      ...(!persisted ? { permissions: { reviewer: "human" } } : {}),
                    },
                  },
                  turns: [
                    ...(switching && id === "cold"
                      ? Array.from({ length: 80 }, (_, i) => ({
                          id: "prior-turn-" + i,
                          status: "completed",
                          items: [
                            {
                              id: "prior-message-" + i,
                              type: "agentMessage",
                              phase: "final_answer",
                              text: "Paragraph ".repeat(20 + (i % 7)),
                            },
                          ],
                        }))
                      : []),
                    {
                      id: "turn-" + id,
                      status: switching && id === "cold" ? "inProgress" : "completed",
                      items: [
                        {
                          id: "prior-" + id,
                          type: "userMessage",
                          content: [{ type: "text", text: "Previous request " + id }],
                        },
                        {
                          id: "answer-" + id,
                          type: "agentMessage",
                          phase: "final_answer",
                          text:
                            switching && id === "cold"
                              ? "History cold\n\n" + "Long paragraph. ".repeat(130)
                              : "History " + id,
                        },
                        ...(switching && id === "cold"
                          ? [
                              {
                                id: "running",
                                type: "dynamicToolCall",
                                tool: "fs_read",
                                arguments: { path: "sample.txt" },
                                status: "inProgress",
                              },
                            ]
                          : []),
                      ],
                    },
                  ],
                },
              },
            };
          }
          return { closed: true };
        },
        async write(method, _params, context, commandId) {
          const id = String(context?.projectId);
          events.push(method + ":" + id);
          if (method === "project.activate") {
            await delay(5000);
            if (id === "fail")
              return {
                projectId: id,
                state: "pending",
                reason: "activationIncomplete",
                activationId: "failed",
              };
            ready.add(id);
            events.push("ready:" + id);
            return { projectId: id, state: "ready", serviceGeneration: "live" };
          }
          if (method !== "session.send") throw Error(method);
          if (location.search === "?panels")
            events.push(["sent", id, _params.threadId, context?.serviceGeneration].join(":"));
          return {
            admissionState: "accepted",
            commandId,
            method,
            target: { threadId: _params.threadId },
            nativeRequestId: commandId,
          };
        },
      },
    }),
  });
  return {
    ...base,
    reads: { ...host.reads!, canPrewarm: () => true },
    writes: host.writes,
    snapshot: host.snapshot,
    onState: host.onState,
    capabilities: {
      native: true,
      mutations: true,
      conversationSubmit: true,
      conversationCreate: true,
    },
  };
}
