import { mount, signal, Storage, Text } from "nsh";
import { Window } from "nsh/desktop";
import type { WorkbenchHost } from "../app-shell/contracts";
import { ReviewPane } from "../features/diff/Review";
import { createDeterministicTestAdapter } from "../transports/localHostTransport";

const scene = signal<string | null>(null);
const sent = signal("");
let revision = 0;
let head = "head-0";
void Storage.getItem("scene").then((v) => scene.set(v ?? "default"));
const host: WorkbenchHost = {
  ...createDeterministicTestAdapter(),
  async command<T>(_method: string, fields?: Record<string, unknown>) {
    const request = fields?.request as {
      operation: string;
      token: string;
      message?: string;
      remote?: string;
      targetBranch?: string;
    };
    if (request.token !== "state-" + revision) throw Error("Stale Git token");
    revision++;
    if (request.operation === "gitCommit") head = "head-" + revision;
    return {
      applied: true,
      head,
      remote: request.remote,
      targetBranch: request.targetBranch,
    } as T;
  },
  async request<T>(_method: string, fields?: Record<string, unknown>) {
    const request = fields?.request as {
      operation: string;
      scope?: string;
      summaryOnly?: boolean;
      turnId?: string;
    };
    if (request.operation === "gitState")
      return {
        root: "/repo",
        branch: "topic",
        head,
        token: "state-" + revision,
        staged: scene() === "cleanCommitted" ? [] : ["staged.ts"],
        unstaged: scene() === "cleanCommitted" ? [] : ["sample.ts"],
        remotes: ["origin"],
      } as T;
    const hunk = {
      oldStart: 1,
      oldLines: 1,
      newStart: 1,
      newLines: 1,
      lines: [
        { kind: "del", text: "old" },
        { kind: "add", text: "new" },
      ],
    };
    if (scene() === "cleanCommitted") {
      if (!request.turnId) {
        return {
          token: request.scope + "-" + revision,
          root: "/repo",
          head,
          base: "base",
          scope: request.scope,
          files: [],
        } as T;
      }
      return {
        token: request.turnId + "-" + revision,
        root: "/repo",
        head,
        base: "base",
        turnId: request.turnId,
        notice: "仅显示本轮可验证的文件工具修改；Shell 或外部编辑不计入。",
        files: [
          {
            path: "committed.ts",
            additions: 2,
            deletions: 1,
            hunks: request.summaryOnly ? [] : [hunk],
          },
        ],
      } as T;
    }
    return {
      token: (request.turnId ?? request.scope) + "-" + revision,
      root: "/repo",
      head,
      base: "base",
      scope: request.scope,
      turnId: request.turnId,
      truncated: !!request.turnId,
      files: [
        {
          path: request.turnId
            ? "original.ts"
            : request.scope === "unstaged"
              ? "sample.ts"
              : request.scope + ".ts",
          additions: 1,
          deletions: 1,
          hunks: request.summaryOnly ? [] : [hunk],
        },
        { path: "image.png", binary: true, hunks: [] },
      ],
    } as T;
  },
};
mount(() => (
  <Window id="main" title="Changes">
    {() =>
      scene() ? (
        <ReviewPane
          host={host}
          project={{ projectId: "p", alias: { projectId: "p", sourceId: "source" } }}
          target={{ projectId: "p", threadId: "t" }}
          turns={scene() === "cleanCommitted" ? [{ id: "turn-1", number: 1 }] : ["original"]}
          onSendComments={(batch) => {
            sent.set(batch.comments.map((c) => [c.path, c.start, c.body].join("/")).join(","));
            return true;
          }}
          close={() => {}}
        />
      ) : null
    }
    <Text>{sent()}</Text>
  </Window>
));
