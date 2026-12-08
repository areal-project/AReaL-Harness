import { expect, it } from "vite-plus/test";
import { projectCatalog, type OwnerRows, type OwnerRead } from "./catalogProjection.js";

const identity = { requestId: "read-1", viewEpoch: 1 };
const task = (id: string, revision = 1, channelSequence = 2) => ({
  id,
  projectId: "owner",
  mode: "scheduled",
  revision,
  channelSequence,
});
const snapshot: OwnerRows = {
  data: [task("same", 5, 5)],
  hasMore: false,
  source: "live",
  readAt: 1,
  connectionGeneration: 3,
  coverage: { kind: "complete" },
};

it.each([
  [4, 5],
  [5, 4],
])(
  "keeps the catalog row when the live revision or channel falls behind (%i, %i)",
  (revision, sequence) => {
    const owner = {
      id: "owner",
      state: { tasks: { same: task("same", revision, sequence), extra: task("extra") } },
    };
    const catalog: Record<string, OwnerRead> = {
      owner: { status: "ready", identity, value: snapshot },
    };
    const view = projectCatalog([owner], catalog, true, "owner:same", 1);
    expect(view.listed).toEqual(snapshot.data);
    expect(view.listedTask).toBe(snapshot.data[0]);
    expect(view.fresh).toBe(true);
  },
);

it("retains the last rows while their owner is pending or failed", () => {
  const owners = [{ id: "owner" }];
  const pending: OwnerRead = { status: "pending", identity, previous: snapshot };
  expect(projectCatalog(owners, { owner: pending }, true, "", 1)).toMatchObject({
    listed: snapshot.data,
    loading: true,
    initialLoading: false,
    fresh: false,
  });
  const error: OwnerRead = { status: "error", identity, previous: snapshot, message: "offline" };
  expect(projectCatalog(owners, { owner: error }, true, "", 1)).toMatchObject({
    listed: snapshot.data,
    failedProjects: ["owner"],
    loading: false,
    fresh: false,
  });
});

it("keeps a selected task past the per-project page limit", () => {
  const tasks = Array.from({ length: 32 }, (_, i) => task(String(i).padStart(2, "0")));
  const owner = {
    id: "owner",
    state: { tasks: Object.fromEntries(tasks.map((row) => [row.id, row])) },
  };
  const first = projectCatalog([owner], {}, true, "owner:31", 1);
  expect(first.listed.map((row) => row.id)).toEqual(
    [...tasks.slice(0, 30), tasks[31]].map((row) => row.id),
  );
  expect(first.listedTask?.id).toBe("31");
  expect(first.moreAvailable).toBe(true);
  const second = projectCatalog([owner], {}, true, "owner:31", 2);
  expect(second.listed).toHaveLength(32);
  expect(second.moreAvailable).toBe(false);
});
