import { expect, it } from "vite-plus/test";
import { finished, taskFolderName } from "./taskPresentation.js";
import { mergeRuns } from "./useRunHistory.js";

it("keeps newer run details at the original position when pages overlap", () => {
  const earlier = [
    { id: "a", status: "running" },
    { id: "b", status: "completed" },
  ];
  const arrived = [
    { id: "a", status: "completed" },
    { id: "c", status: "running" },
  ];
  expect(mergeRuns(earlier, arrived)).toEqual([arrived[0], earlier[1], arrived[1]]);
  expect(earlier[0].status).toBe("running");
});

it("marks a missed one-off schedule finished only after work has settled", () => {
  const missed = {
    lastTriggerDecision: { outcome: { kind: "missedWindow" } },
    runs: [{ status: "paused" }],
  };
  expect(finished(missed)).toBe(false);
  expect(finished({ ...missed, hasUnsettledWork: false })).toBe(true);
  expect(finished({ ...missed, hasUnsettledWork: false, nextRunAt: 120 })).toBe(false);
});

it("builds a folder name from local date, safe first line and request identity", () => {
  const now = new Date(2026, 0, 3);
  expect(taskFolderName(" //审阅: 代码...\n忽略", "1234-abcd-5678", now)).toBe(
    "2026-01-03-审阅-代码-1234abcd",
  );
  expect(taskFolderName("...", "1234-abcd-5678", now)).toBe("2026-01-03-1234abcd");
});
