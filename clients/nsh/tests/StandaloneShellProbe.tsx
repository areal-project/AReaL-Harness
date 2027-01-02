import { mount, signal, Storage, Text, View } from "nsh";
import { Button } from "nsh-longbridge";
import { Window } from "nsh/desktop";
import { AppShell } from "../app-shell/AppShell";
import { createMockWorkbenchHost } from "./NativeSettingsTasksProbe";
import { createDraftWorktreeFixture, makeComposerCatalog } from "./visual/composerFixtures";

const host = Object.assign(createMockWorkbenchHost({ workbench: Storage.getItem("scene") }), { settingsRequest: async () => ({}) });
const authority = host.authority!()!;
host.authority = () => ({
  ...authority,
  capabilities: { ...authority.capabilities, writeMethods: [...authority.capabilities.writeMethods!, "worktree.project.add"], readMethods: ["session.open", "shell.subscribe"] },
});
let generation = "svc-2";
let lagging = false;
let published = false;
let delayColdRead = false;
const catalogs = signal<string[]>([]);
host.liveServiceGeneration = id => id === "B" ? generation : "svc-1";
host.composerModels = async (projectId, serviceGeneration) => {
  const catalog = { ...makeComposerCatalog(), projectId, serviceGeneration };
  if (projectId === "B" && generation !== "svc-2") {
    catalogs.update(values => [...values, serviceGeneration]);
    if (!published) {
      catalog.lastAcceptedModel = { model: { providerId: "openai", modelId: "gpt-5.4" }, modelId: "gpt-5.4", acceptedAt: 1, reasoningEffort: null };
      catalog.models = [];
      if (delayColdRead) await new Promise<void>(resolve => { release = resolve; });
    }
  }
  return catalog;
};
const subscribe = host.subscribeShell;
let publish: (listed?: boolean) => void;
host.subscribeShell = async listener => {
  const scene = await Storage.getItem("scene");
  lagging = scene === "lagging";
  delayColdRead = scene === "delayed-cold";
  if (scene === "cold" || delayColdRead) generation = "0";
  return subscribe(frame => {
    let sequence = 0;
    const projects = frame.snapshot!.projects as { projectId: string }[];
    publish = (listed = false) => listener({
      ...frame, sequence: ++sequence,
      snapshot: {
        ...frame.snapshot,
        projects: projects.map(p => {
          if (p.projectId !== "B") return p;
          if (delayColdRead) return { ...p, serviceGeneration: generation };
          if (scene === "cold") return { ...p, serviceGeneration: generation, modelCatalogRevision: published ? "ready" : "booting" };
          if (!lagging || !listed) return p;
          return { ...p, summaries: { items: [{ id: "thread-new", name: "Created", updatedAt: 6000 }] } };
        }),
      },
    });
    publish();
  });
};
const openThread = host.openThread;
host.openThread = async (...args) => {
  const opened = await openThread(...args);
  if (lagging && args[1] === "thread-new") {
    Object.assign(opened.snapshot.thread as object, { turns: [{ id: "new-turn", status: "inProgress",
      items: [{ id: "answer", type: "agentMessage", text: "Still running" }] }] });
  }
  return opened;
};
host.refreshShell = async () => {
  if (lagging) publish();
};
const sent = signal<string[]>([]);
const read = host.workbenchRead!.bind(host);
const tree = createDraftWorktreeFixture().host;
host.workbenchRead = (method, params, context) => {
  if (method === "worktree.read" && params?.operation === "worktreeOptions") {
    sent.set(["worktree-options"]);
    return tree.workbenchRead!(method, params, context);
  }
  return read(method, params, context);
};
let firstListing = true;
host.composerControl = async (_, id, params) => {
  if (params.operation === "steer") sent.set(["steer/" + params.values.expectedTurnId]);
  throw Error(id);
};
const record = (kind: string, target: Record<string, unknown>) =>
  sent.set([...sent(), kind + "/" + target.projectId + "/" + target.threadId]);
host.request = async <T,>(method: string, params?: Record<string, unknown>) => {
  if (params?.command === "workspace" && params.threadId === "thread-main") {
    const request = params.request as Record<string, unknown>;
    if (request.operation === "status") return { available: false, entries: [] } as T;
    if (request.operation === "list" || request.operation === "read") {
      if (method !== "desktop.command" || request.threadId !== "thread-main" ||
          request.projectId !== "proj-areal" || request.showAll || typeof request.path !== "string")
        throw Error("Bad file request");
      const path = request.path;
      if (request.operation === "list") {
        if (path === "src" && firstListing && await Storage.getItem("failFirstListing") === "yes") {
          firstListing = false;
          throw Error("COMMAND_FAILED");
        }
        const names = path === "" ? ["src"] : path === "src" ? ["hello.ts", "huge", "binary", "gone"] : [];
        return { path, truncated: false, total: names.length, entries: names.map(name => ({
          name, dir: name === "src", size: name === "huge" ? 2097153 : 12, hidden: false,
        })) } as T;
      }
      record("read/" + path, params);
      if (path === "src/gone") throw Error("COMMAND_FAILED");
      return { path, text: path === "src/binary" ? "a\0b" : "const n = 1;", revision: "a".repeat(64) } as T;
    }
    return {
      root: "/repo", token: "patch-1", scope: "unstaged", head: "head", base: "base", git: false,
      files: [{ path: "src/file.ts", additions: 1, deletions: 1, hunks: [{
        oldStart: 7, newStart: 7, oldLines: 1, newLines: 1,
        lines: [{ kind: "del", text: "before" }, { kind: "add", text: "after" }],
      }] }],
    } as T;
  }
  if (params?.command === "workspace") {
    const req = params.request as { operation?: string; summaryOnly?: boolean } | undefined;
    if (req?.operation === "list") return { path: "", truncated: false, total: 0, entries: [] } as T;
    if (req?.operation === "review" && !req.summaryOnly) record("review", params);
  }
  return { files: [] } as T;
};
let release: () => void;
const terminal = () => ({
  close() {},
  async call(op: string, raw: string) {
    if (op === "processSubmission" && await Storage.getItem("scene") === "terminal") {
      const request = JSON.parse(raw);
      release = () => void Storage.setItem("confirmed", "yes");
      record("check/" + request.requestId, request);
      return JSON.stringify({ confirmed: await Storage.getItem("confirmed") === "yes", result: { closed: true } });
    }
    if (op === "processSubmission") {
      await new Promise<void>(done => { release = done; sent.set(["checking"]); });
      return JSON.stringify({ confirmed: true, result: { closed: true } });
    }
    if (op === "processStart") record("start", JSON.parse(raw));
    return JSON.stringify({ startRejected: "NOT_SENT" });
  },
});
host.composerLive = () => true;
host.command = async <T,>(method: string, params?: Record<string, unknown>) => {
  if (method !== "session.create") throw Error(method);
  // Host 可能先推送侧栏快照，再交付新建回执。
  if (!lagging) publish();
  if (await Storage.getItem("holdCreation")) await new Promise<void>(resolve => { release = resolve; });
  else await new Promise(resolve => setTimeout(resolve, 50));
  const first = params?.firstMessage as { text: string } | undefined;
  if (first) sent.set([...sent(), "thread-new/" + first.text]);
  return { method, commandId: params?.commandId, admissionState: "accepted", turnId: "new-turn", configRevision: 2,
    submissionUnknown: false, threadId: "thread-new", target: { requestId: params?.commandId, projectId: params?.projectId } } as T;
};
let reviewId = "";
let checks = 0;
host.readFrozenReceipt = async (projectId, commandId) => {
  if (projectId !== "proj-areal" || !reviewId || commandId !== reviewId) throw Error("Wrong receipt");
  checks++;
  sent.set([...sent(), "check-" + checks]);
  return { method: "session.send", turnId: "review-turn", commandId: checks === 1 ? "foreign" : reviewId,
    admissionState: "accepted", submissionUnknown: false,
    target: { projectId, threadId: "thread-main", expectedConfigRevision: 2 } };
};
host.composerSend = async (id, commandId, params) => {
  if (params.contextParts?.length) {
    reviewId = commandId;
    const [part] = params.contextParts;
    const c = part.comment;
    sent.set([...sent(), [id.projectId, id.threadId, params.expectedConfigRevision, params.text,
      params.contextParts.length, part.type, c.token, c.path, c.side, c.start, c.snippet, c.body].join("/")]);
    throw Error("Disconnected");
  }
  if (lagging) {
    sent.update(rows => [...rows, [id.projectId, id.threadId, params.expectedTurnId, params.enqueue, params.text].join("/")]);
    return { method: "session.send", commandId, admissionState: "accepted", submissionUnknown: false,
      target: { projectId: id.projectId, threadId: id.threadId, expectedConfigRevision: params.expectedConfigRevision },
      receipt: { queueItemId: "queue-follow" } };
  }
  sent.set([...sent(), params.enqueue ? "queue/" + params.expectedTurnId : id.threadId + "/" + params.text]);
  return { method: "session.send", commandId, admissionState: "accepted", submissionUnknown: false, turnId: "sent-turn",
    target: { projectId: id.projectId, threadId: id.threadId, expectedConfigRevision: params.expectedConfigRevision } };
};
mount(() => (
  <Window id="main" title="Standalone" defaultSize={{ width: 1120, height: 860 }}>
    <Text>{() => sent().join(",")}</Text>
    <Button testID="release" onPress={() => release()}>Release</Button>
    <View class="flex-row">
      <Text>{() => "catalogs:" + catalogs().join(",")}</Text>
      <Button testID="list" onPress={() => publish(true)}>List</Button>
      <Button testID="remove" onPress={() => publish()}>Remove</Button>
      <Button testID="boot" onPress={() => { generation = "1"; published = delayColdRead; publish(); }}>Boot</Button>
      <Button testID="publish" onPress={() => { published = true; publish(); }}>Publish models</Button>
    </View>
    <AppShell adapter={host} demo={false} terminalChannelFactory={terminal}
      pickProjectlessDirectory={async () => { sent.set(["picker"]); return null; }} />
  </Window>
));
