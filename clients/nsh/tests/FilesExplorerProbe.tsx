import { mount, signal, Storage, Text, View } from "nsh";
import { Button } from "nsh-longbridge";
import { Window } from "nsh/desktop";
import { FilesPane } from "../features/files/FilesPane";
import type { StreamFileTarget } from "../features/files/fileRouting";
import type { Scope } from "../features/diff/workspace";

const TREE: Record<string, Array<{ name: string; dir: boolean; size: number; hidden: boolean }>> = {
  "": [
    { name: ".agents", dir: true, size: 0, hidden: true },
    { name: ".claude", dir: true, size: 0, hidden: true },
    { name: ".codex", dir: true, size: 0, hidden: true },
    { name: ".env", dir: false, size: 48, hidden: true },
    { name: "docs", dir: true, size: 0, hidden: false },
    { name: "src", dir: true, size: 0, hidden: false },
    { name: "README.md", dir: false, size: 220, hidden: false },
    { name: "package.json", dir: false, size: 320, hidden: false },
  ],
  ".agents": [{ name: "skills.md", dir: false, size: 120, hidden: false }],
  ".claude": [{ name: "settings.json", dir: false, size: 96, hidden: false }],
  ".codex": [{ name: "config.toml", dir: false, size: 64, hidden: false }],
  docs: [{ name: "guide.md", dir: false, size: 240, hidden: false }],
  src: [
    { name: "app.ts", dir: false, size: 480, hidden: false },
    { name: "fast.ts", dir: false, size: 128, hidden: false },
    { name: "newFeature.ts", dir: false, size: 256, hidden: false },
    { name: "slow.ts", dir: false, size: 160, hidden: false },
    { name: "untracked.ts", dir: false, size: 180, hidden: false },
  ],
};

const FILE_CONTENTS: Record<string, string> = {
  "README.md": "# AReaL Harness\n\nHorizontal Files Explorer preview.\n",
  "package.json": '{\n  "name": "areal-nsh",\n  "private": true\n}\n',
  ".env": "AREAL_MODE=local\n",
  ".claude/settings.json": '{\n  "model": "sonnet"\n}\n',
  "docs/guide.md": "# Explorer Guide\n\nMarkdown preview works inside the horizontal split.\n",
  "src/app.ts": [
    "export function mountExplorer() {",
    "  return 'horizontal-workbench';",
    "}",
  ].join("\n"),
  "src/newFeature.ts": "export const addedFeature = true;\n",
  "src/untracked.ts": "export const untrackedDraft = 42;\n",
  "src/slow.ts": "export const winner = 'SLOW_STALE_READ';\n",
  "src/fast.ts": "export const winner = 'FAST_NEWEST_READ';\n",
};

const GIT_STATUS = [
  { path: "src/app.ts", status: "M" },
  { path: "src/newFeature.ts", status: "A" },
  { path: "src/untracked.ts", status: "U" },
  { path: "docs/guide.md", status: "R" },
];

const ALL_SEARCH_ENTRIES = [
  { path: ".claude", dir: true },
  { path: ".claude/settings.json", dir: false },
  { path: "docs", dir: true },
  { path: "docs/guide.md", dir: false },
  { path: "src", dir: true },
  { path: "src/app.ts", dir: false },
  { path: "src/fast.ts", dir: false },
  { path: "src/newFeature.ts", dir: false },
  { path: "src/slow.ts", dir: false },
  { path: "src/untracked.ts", dir: false },
  { path: "README.md", dir: false },
  { path: "package.json", dir: false },
];

const events = signal<string[]>([]);
const targetFile = signal<StreamFileTarget | null>(null);
const closed = signal(false);
let releaseSlowRead: (() => void) | undefined;
let releaseList: (() => void) | undefined;
let releaseSearch: (() => void) | undefined;
let reqSeq = 1;

const pushEvent = (entry: string) => events.set([...events(), entry]);

const scope: Scope = {
  project: {
    projectId: "proj-explorer",
    name: "AReaL-Harness",
    workspace: "/repo",
    state: "ready",
    serviceGeneration: "gen-1",
  },
  target: { projectId: "proj-explorer", threadId: "thread-1" },
  host: {
    async request<T>(method: string, params?: Record<string, unknown>) {
      if (method !== "desktop.command" || params?.command !== "workspace") {
        throw Error("Unexpected RPC");
      }
      const req = params.request as Record<string, unknown>;
      const op = String(req.operation ?? "");
      if (op === "list") {
        const folder = String(req.path ?? "");
        pushEvent(`list:${folder}`);
        if (folder === "docs" && await Storage.getItem("holdDocs")) {
          await new Promise<void>(resolve => { releaseList = resolve; });
          pushEvent("listed:docs");
        }
        const entries = TREE[folder] ?? [];
        return { path: folder, truncated: false, total: entries.length, entries } as T;
      }
      if (op === "read") {
        const filePath = String(req.path ?? "");
        pushEvent(`read:start:${filePath}`);
        if (filePath === "src/slow.ts") {
          await new Promise<void>((resolve) => {
            releaseSlowRead = resolve;
          });
        }
        const text = FILE_CONTENTS[filePath];
        if (text === undefined) throw Error("NOT_FOUND");
        pushEvent(`read:done:${filePath}`);
        return { path: filePath, text, revision: "a".repeat(64) } as T;
      }
      if (op === "search") {
        const query = String(req.query ?? "").toLowerCase();
        pushEvent(`search:${query}`);
        if (query === await Storage.getItem("holdSearch")) {
          await new Promise<void>(resolve => { releaseSearch = resolve; });
        }
        const entries = ALL_SEARCH_ENTRIES.filter((item) =>
          item.path.toLowerCase().includes(query),
        );
        return { entries, truncated: false } as T;
      }
      if (op === "status") {
        const mode = (await Storage.getItem("gitMode")) || "git";
        pushEvent(`status:${mode}`);
        if (mode === "error" || mode === "FORBIDDEN" || mode === "DISCONNECTED") throw Error(mode);
        if (mode.startsWith("{") || mode === "[]") return JSON.parse(mode) as T;
        if (mode === "nongit") return { available: false, entries: [] } as T;
        return { available: true, entries: GIT_STATUS } as T;
      }
      throw Error(`Unsupported workspace operation: ${op}`);
    },
  },
};

mount(() => (
  <Window id="main" title="Files Explorer Option A" defaultSize={{ width: 1440, height: 900 }}>
    <View class="flex-1 bg-background p-4 gap-2">
      <View class="flex-row items-center gap-2">
        <Button
          size="xs"
          variant="outline"
          testID="probe.resumeSlow"
          onPress={() => releaseSlowRead?.()}
        >
          Resume slow read
        </Button>
        <Button
          size="xs"
          variant="outline"
          testID="probe.openStreamDotfile"
          onPress={() =>
            targetFile.set({ path: ".claude/settings.json", line: 2, requestId: ++reqSeq })
          }
        >
          Open stream dotfile
        </Button>
        <Button
          size="xs"
          variant="outline"
          testID="probe.openStreamGuide"
          onPress={() => targetFile.set({ path: "docs/guide.md", requestId: ++reqSeq })}
        >
          Open stream guide
        </Button>
        <Button size="xs" testID="probe.resumeList" onPress={() => releaseList?.()}>List</Button>
        <Button size="xs" testID="probe.resumeSearch" onPress={() => releaseSearch?.()}>Search</Button>
        <Text testID="probe.events" class="flex-1 text-xs text-muted-foreground truncate">
          {() => events().join(" | ")}
        </Text>
      </View>

      <View
        testID="probe.rightWorkbench"
        class="w-[620px] h-[820px] border border-border rounded-md overflow-hidden"
      >
        {() =>
          closed() ? (
            <Text testID="probe.closed">Closed</Text>
          ) : (
            <FilesPane
              {...scope}
              targetFile={targetFile}
              close={() => closed.set(true)}
            />
          )
        }
      </View>
    </View>
  </Window>
));
