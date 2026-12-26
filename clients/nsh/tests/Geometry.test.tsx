import { expect, open, test, type LayoutTreeNode, type WorkCounts } from "nsh/test";

function flatten(nodes: LayoutTreeNode[]): LayoutTreeNode[] {
  return nodes.flatMap((node) => [node, ...flatten(node.children)]);
}

test("composer stays reachable while history scrolls and sidebar resizes", async () => {
  const app = await open("../verification/Demo.tsx", { platform: "macos", width: 1120, height: 740 });
  await app.waitFor("Stage 0 Host history loaded");
  const geometry = () => {
    const nodes = flatten(app.layoutTree());
    const frame = (id: string) => {
      const matches = nodes.filter((n) => n.testID === id);
      expect(matches.length).toBe(1);
      const { frame: f, hidden, clipped } = matches[0];
      expect(!hidden && !clipped && f.width > 0 && f.height > 0).toBe(true);
      expect(f.x >= 0 && f.y >= 0 && f.x + f.width <= 1120 && f.y + f.height <= 740).toBe(true);
      return f;
    };
    const input = frame("composer.input");
    const send = frame("composer.send");
    const list = frame("chat.list");
    expect(input.y + input.height <= send.y && list.y + list.height <= input.y).toBe(true);
    const sidebar = frame("sidebar.root");
    expect(sidebar.x + sidebar.width <= list.x).toBe(true);
    expect(list.x + list.width).toBe(1120);
    return sidebar.width;
  };
  const step = async (id: string, budget: WorkCounts) => {
    const before = app.workCounts();
    await app.press(id);
    const after = app.workCounts();
    const delta = { ...after };
    for (const k of Object.keys(after) as (keyof WorkCounts)[]) delta[k] -= before[k];
    console.log("workCounts", id, JSON.stringify(delta));
    for (const k of Object.keys(budget) as (keyof WorkCounts)[]) {
      if (delta[k] < 0 || delta[k] > budget[k]) throw Error(id + " exceeded " + k);
    }
    expect(delta.commits).toBeGreaterThan(0);
    return geometry();
  };
  const width = geometry();
  expect(await step("id:sidebar.resize", { ops: 3, commits: 2, mountItems: 58, layouts: 72, textMeasures: 8 })).toBeGreaterThan(width);
  expect(await step("Narrow", { ops: 3, commits: 2, mountItems: 58, layouts: 41, textMeasures: 1 })).toBe(width);
});

test("a clipped history row intersects its scroll viewport", async () => {
  const app = await open("./ChatHistory.tsx", { platform: "macos" });
  await app.waitUntil(() => app.texts().some(t => t.startsWith("chat.turn/45/a ")));
  const nodes = flatten(app.layoutTree());
  const list = nodes.find(n => n.testID === "chat.list")!;
  const row = nodes.find(n => n.testID === "chat.turn/45/a")!;
  expect(row.clipped && !row.hidden).toBe(true);
  expect(row.frame.y < list.frame.y && row.frame.y + row.frame.height > list.frame.y).toBe(true);
  expect(Math.abs(list.frame.y - row.frame.y - 12) <= 1).toBe(true);
});

test("one and four turns share both composer edges and leave the rail outside the content", async () => {
  const app = await open("./ComposerUIProbe.tsx", { platform: "macos", width: 1120, height: 900 });
  for (const count of [1, 4]) {
    if (count === 4) await app.press("id:probe.mode.empty");
    const id = count === 1 ? "chat.turn/turn-c-1/a-c-1" : "chat.turn/turn-c-4/a-c-1-4";
    await app.waitFor("id:" + id);
    if (count === 4) await app.waitFor("id:chat.rail.item.turn-c-4");
    const nodes = flatten(app.layoutTree());
    const frame = (key: string) => nodes.find(n => n.testID === key && !n.hidden)!.frame;
    const card = frame("composer.card");
    const track = frame(id);
    expect(Math.abs(track.x - card.x)).toBeLessThanOrEqual(2);
    expect(Math.abs(track.x + track.width - card.x - card.width)).toBeLessThanOrEqual(2);
    if (count === 4) {
      const rail = frame("chat.rail");
      expect(rail.width > 0 && rail.height > 0).toBe(true);
      expect(rail.x + rail.width).toBeLessThanOrEqual(track.x);
      for (const row of nodes.filter(n => n.testID?.startsWith("chat.turn/") && !n.hidden)) {
        expect(rail.x + rail.width).toBeLessThanOrEqual(row.frame.x);
      }
    }
  }
});
