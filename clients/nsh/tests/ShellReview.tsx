import { mount } from "nsh";
import { Window } from "nsh/desktop";
import type { WorkbenchHost } from "../app-shell/contracts";
import { ReviewPane } from "../features/diff/Review";
import { createDeterministicTestAdapter } from "../transports/localHostTransport";

const host: WorkbenchHost = {
  ...createDeterministicTestAdapter(),
  async request<T>(_method: string, fields?: Record<string, unknown>) {
    const request = fields?.request as { summaryOnly?: boolean; turnId?: string };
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
    return {
      token: "original",
      turnId: request.turnId,
      truncated: !!request.turnId,
      files: [
        {
          path: request.turnId ? "original.ts" : "sample.ts",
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
    <ReviewPane
      host={host}
      project={{ projectId: "p" }}
      target={{ projectId: "p", threadId: "t" }}
      turns={["original"]}
      close={() => {}}
    />
  </Window>
));
