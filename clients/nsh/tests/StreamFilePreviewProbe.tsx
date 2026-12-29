import { mount, signal, Text, View } from "nsh";
import { Button } from "nsh-longbridge";
import { Window } from "nsh/desktop";
import { AppShell } from "../app-shell/AppShell";
import { sessionActions } from "../features/chat/actions";
import type { HostMediaRequest } from "../features/chat/hostMedia";
import type { Preview, TimelineTurn } from "../features/chat/types";
import { onExternalUrlAttempt } from "../features/surfaces/launch";
import { createMockWorkbenchHost } from "./NativeSettingsTasksProbe";
import { makeComposerCatalog } from "./visual/composerFixtures";

// 合法 1x1 蓝色 PNG base64，供离线无头渲染解码。
const VALID_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const VALID_PNG_BYTES = 70;
// 最小合法 PDF 头字节 base64，供离线沙箱 PDF 预览测试。
const SAMPLE_PDF_BASE64 = "JVBERi0xLjQKJSBtaW5pbWFsIHBkZgo=";
const SAMPLE_PDF_BYTES = 23;

const BLOB_USER_IMG = "areal://blob/" + "a".repeat(64);
const BLOB_AGENT_IMG = "areal://blob/" + "b".repeat(64);
const BLOB_TOOL_IMG = "areal://blob/" + "c".repeat(64);

const events = signal<string[]>([]);
const pushEvent = (entry: string) => events.set([...events(), entry]);

let delayNext = false;
let resume: (() => void) | undefined;
async function hold(kind: string) {
  delayNext = false;
  pushEvent("waiting:" + kind);
  await new Promise<void>((resolve) => { resume = resolve; });
  pushEvent("finished:" + kind);
}

onExternalUrlAttempt((url) => pushEvent(`externalUrl:${url}`));

const host = createMockWorkbenchHost();
const baseSubscribe = host.subscribeShell;
host.subscribeShell = (listener) =>
  baseSubscribe((frame) => {
    const rawProjects = Array.isArray(frame.snapshot?.projects)
      ? (frame.snapshot.projects as Array<Record<string, unknown>>)
      : undefined;
    listener({
      ...frame,
      snapshot:
        frame.snapshot && rawProjects
          ? {
              ...frame.snapshot,
              projects: rawProjects.map((p) =>
                p.projectId === "proj-areal" ? { ...p, workspace: "/repo" } : p,
              ),
            }
          : frame.snapshot,
    });
  });

host.composerModels = async (projectId, serviceGeneration) => ({
  ...makeComposerCatalog(),
  projectId,
  serviceGeneration,
});

const OWNER = {
  connectionId: "conn-stream-1",
  gatewayGeneration: "gw-stream-1",
  subscriptionId: "sub-stream-1",
  projectId: "proj-areal",
  serviceGeneration: "svc-stream-1",
  threadId: "thread-main",
  sequence: 1,
};

const TURNS: TimelineTurn[] = [
  {
    id: "turn-1",
    status: "completed",
    durationMs: 420,
    items: [
      {
        id: "u-1",
        type: "userMessage",
        text: "",
        content: [
          { type: "text", text: "Check the app file and preview media." },
          {
            type: "image",
            name: "user-shot.png",
            url: BLOB_USER_IMG,
            mimeType: "image/png",
            sizeBytes: VALID_PNG_BYTES,
          },
        ],
      },
      {
        id: "tool-edit-1",
        type: "dynamicToolCall",
        text: "",
        tool: "fs_write",
        status: "completed",
        success: true,
        arguments: { path: "src/app.ts", line: 12 },
        contentItems: [{ type: "inputText", text: "Updated src/app.ts" }],
      },
      {
        id: "tool-shot-1",
        type: "dynamicToolCall",
        text: "",
        tool: "browser_v1",
        status: "completed",
        success: true,
        arguments: { operation: "capture" },
        contentItems: [
          {
            type: "arealMedia",
            modality: "image",
            media: {
              name: "tool-capture.png",
              uri: BLOB_TOOL_IMG,
              mimeType: "image/png",
              sizeBytes: VALID_PNG_BYTES,
            },
          },
        ],
      },
      {
        id: "m-1",
        type: "agentMedia",
        text: "",
        modality: "image",
        media: {
          name: "produced-chart.png",
          uri: BLOB_AGENT_IMG,
          mimeType: "image/png",
          sizeBytes: VALID_PNG_BYTES,
        },
      },
      {
        id: "a-1",
        type: "agentMessage",
        text: [
          "Open [Link app.ts:42](src/app.ts:42), [Link guide.md](docs/guide.md), [Link report.pdf](docs/report.pdf), [Link shot.png](assets/shot.png), [Link preview.html](dist/preview.html), [Link deck.pptx](docs/deck.pptx), [Link example.com](https://example.com/docs), or [Link escape](../../etc/passwd).",
          "",
          "![Workspace Diagram](assets/diagram.png)",
          "",
          "![Blocked Image](../../etc/secret.png)",
        ].join("\n"),
      },
    ],
  },
];

const TURN_FILES = {
  state: "available" as const,
  partial: false,
  files: [
    {
      path: "src/app.ts",
      status: "changed" as const,
      additions: 2,
      deletions: 1,
      reference: { turnId: "turn-1", path: "src/app.ts" },
      hunks: [
        {
          oldStart: 1,
          oldLines: 1,
          newStart: 1,
          newLines: 2,
          lines: [
            { kind: "del" as const, text: "export const v = 1;", oldLine: 1, newLine: null },
            { kind: "add" as const, text: "export const v = 2;", oldLine: null, newLine: 1 },
            { kind: "add" as const, text: "export const ok = true;", oldLine: null, newLine: 2 },
          ],
        },
      ],
    },
    {
      path: "src/utils.ts",
      status: "changed" as const,
      additions: 1,
      deletions: 0,
      reference: { turnId: "turn-1", path: "src/utils.ts" },
      hunks: [
        {
          oldStart: 1,
          oldLines: 0,
          newStart: 1,
          newLines: 1,
          lines: [{ kind: "add" as const, text: "export const helper = () => 1;", oldLine: null, newLine: 1 }],
        },
      ],
    },
  ],
};

host.openThread = async (projectId, threadId) => ({
  identity: {
    connectionId: "conn-native-1",
    gatewayGeneration: "gen-native-1",
    subscriptionId: `sub-${threadId}`,
    projectId,
    serviceGeneration: projectId === "proj-areal" ? "svc-1" : "svc-2",
    threadId,
    sequence: 1,
  },
  writable: true,
  access: { kind: "live" },
  snapshot: {
    thread: {
      id: threadId,
      updatedAt: 5000,
      turns: TURNS,
      desktop: {
        configuration: {
          revision: 2,
          readOnly: false,
          model: { providerId: "anthropic", modelId: "claude-sonnet-4" },
          options: { permissionPreset: "autoReview" },
        },
        interactions: [],
      },
    },
    history: { view: "own", complete: true },
  },
});

host.actions = (identity) =>
  sessionActions(
    identity,
    async <T,>(method: string, params: Record<string, unknown>) => {
      if (method === "review.read") {
        const turnId = String(params.turnId ?? "turn-1");
        const itemId = params.itemId == null ? null : String(params.itemId);
        const payload = {
          threadId: identity.threadId,
          turnId,
          itemId,
          partial: false,
          diff: {
            state: "available",
            notice: "",
            head: "head-1",
            base: "base-1",
            files: itemId ? [TURN_FILES.files[0]] : TURN_FILES.files,
          },
        };
        const json = JSON.stringify(payload);
        const totalBytes = new TextEncoder().encode(json).length;
        return {
          projectId: identity.projectId,
          threadId: identity.threadId,
          turnId,
          itemId,
          connectionId: identity.connectionId,
          gatewayGeneration: identity.gatewayGeneration,
          serviceGeneration: identity.serviceGeneration,
          artifacts: [],
          review: { offset: 0, totalBytes, chunk: json, encoding: "json-utf8" },
          nextCursor: null,
        } as T;
      }
      if (method === "artifact.read") {
        const uri = String(params.uri ?? "");
        const item = new Map([[BLOB_USER_IMG, "u-1"], [BLOB_AGENT_IMG, "m-1"], [BLOB_TOOL_IMG, "tool-shot-1"]]).get(uri);
        if (!item || params.itemId !== item || params.turnId !== "turn-1" ||
            params.view !== "conversation" || params.subscriptionId !== identity.subscriptionId) {
          throw Error("Wrong conversation media owner");
        }
        pushEvent(`blob:artifact.read:${uri.slice(-4)}`);
        return {
          connectionId: identity.connectionId,
          gatewayGeneration: identity.gatewayGeneration,
          subscriptionId: identity.subscriptionId,
          projectId: identity.projectId,
          serviceGeneration: identity.serviceGeneration,
          threadId: identity.threadId,
          sourceThreadId: String(params.sourceThreadId ?? identity.threadId),
          turnId: String(params.turnId ?? "turn-1"),
          itemId: String(params.itemId ?? "m-1"),
          uri,
          mimeType: "image/png",
          sequence: identity.sequence,
          view: "conversation",
          offset: 0,
          totalBytes: VALID_PNG_BYTES,
          nextOffset: null,
          base64: VALID_PNG_BASE64,
          raster: { mime: "image/png", width: 1, height: 1 },
        } as T;
      }
      throw Error(`Unexpected session action method: ${method}`);
    },
    async <T,>() => ({ admissionState: "accepted", submissionUnknown: false }) as T,
  );

const TREE_FILES: Record<string, Array<{ name: string; dir: boolean; size: number; hidden: boolean }>> = {
  "": [
    { name: "user-shot.png", dir: false, size: 12, hidden: false },
    { name: "src", dir: true, size: 0, hidden: false },
    { name: "docs", dir: true, size: 0, hidden: false },
    { name: "assets", dir: true, size: 0, hidden: false },
    { name: "dist", dir: true, size: 0, hidden: false },
  ],
  src: [
    { name: "app.ts", dir: false, size: 1200, hidden: false },
    { name: "utils.ts", dir: false, size: 320, hidden: false },
    { name: "archive.bin", dir: false, size: 16, hidden: false },
  ],
  docs: [
    { name: "guide.md", dir: false, size: 400, hidden: false },
    { name: "report.pdf", dir: false, size: SAMPLE_PDF_BYTES, hidden: false },
    { name: "deck.pptx", dir: false, size: 4096, hidden: false },
  ],
  assets: [
    { name: "shot.png", dir: false, size: VALID_PNG_BYTES, hidden: false },
    { name: "diagram.png", dir: false, size: VALID_PNG_BYTES, hidden: false },
  ],
  dist: [{ name: "preview.html", dir: false, size: 256, hidden: false }],
};

const TEXT_CONTENTS: Record<string, string> = {
  "src/app.ts": Array.from({ length: 60 }, (_, i) => `export const line_${i + 1} = ${i + 1};`).join(
    "\n",
  ),
  "src/utils.ts": "export const helper = () => 1;\n",
  "src/archive.bin": "bin\0data",
  "docs/guide.md": "# Guide Title\n\nWelcome to the **Markdown** preview.\n",
  "dist/preview.html": "<!doctype html><html><body><h1>Offline Preview</h1></body></html>",
};

host.request = async <T,>(method: string, params?: Record<string, unknown>) => {
  if (method === "desktop.command" && params?.command === "workspace") {
    const request = params.request as Record<string, unknown>;
    if (request.operation === "status") return { available: false, entries: [] } as T;
    if (request.operation === "list") {
      const folder = String(request.path ?? "");
      if (delayNext && folder === "docs") await hold("list");
      const entries = TREE_FILES[folder] ?? [];
      return { path: folder, truncated: false, total: entries.length, entries } as T;
    }
    if (request.operation === "read") {
      const rel = String(request.path ?? "");
      pushEvent(`workspace.read:${rel}`);
      const text = TEXT_CONTENTS[rel];
      if (text === undefined) throw Error("NOT_FOUND");
      return { path: rel, text, revision: "a".repeat(64) } as T;
    }
    if (request.operation === "turnReview") {
      const turnId = String(request.turnId ?? "");
      pushEvent(`workspace.turnReview:${turnId}`);
      return {
        root: "/repo",
        token: `tok-${turnId}`,
        turnId,
        git: false,
        files: [{...TURN_FILES.files[1], path: "nested/src/utils.ts"}, ...TURN_FILES.files],
      } as T;
    }
    if (request.operation === "review") {
      return {
        root: "/repo",
        token: "tok-unstaged",
        scope: request.scope ?? "unstaged",
        git: false,
        files: TURN_FILES.files,
      } as T;
    }
  }
  return { files: [] } as T;
};

async function mockHostMediaLoader(request: HostMediaRequest): Promise<Preview> {
  pushEvent(`hostMedia:${request.operation}:${request.path}`);
  if (request.operation === "readPdf") {
    return {
      mimeType: "application/pdf",
      totalBytes: SAMPLE_PDF_BYTES,
      chunks: [SAMPLE_PDF_BASE64],
    };
  }
  return {
    mimeType: "image/png",
    totalBytes: VALID_PNG_BYTES,
    chunks: [VALID_PNG_BASE64],
  };
}

host.resolveWorkspace = async (projectId, threadId) => {
  if (projectId !== "proj-areal" || !threadId) throw Error("Missing thread scope");
  return "/repo";
};
const externalFileOps = {
  async inspect(path: string) {
    return { mode: 0o644, isFile: () => path.includes("."), isDirectory: () => !path.includes("."), isSymbolicLink: () => false };
  },
  async openPath(absPath: string) {
    if (delayNext) {
      await hold("external");
      throw Error("No handler");
    }
    pushEvent(`openPath:${absPath}`);
  },
  async revealPath(absPath: string) {
    pushEvent(`revealPath:${absPath}`);
  },
};

mount(() => (
  <Window id="main" title="StreamFilePreviewProbe" defaultSize={{ width: 1320, height: 880 }}>
    <View class="flex-1">
      <View class="flex-row">
        <Button testID="probe.delay" onPress={() => { delayNext = true; }}>Delay</Button>
        <Button testID="probe.resume" onPress={() => resume?.()}>Resume</Button>
      </View>
      <Text testID="probe.events" class="text-xs text-muted-foreground">
        {() => events().join(" | ")}
      </Text>
      <AppShell
        adapter={host}
        demo={false}
        hostMediaLoader={mockHostMediaLoader}
        externalFileOps={externalFileOps}
      />
    </View>
  </Window>
));
