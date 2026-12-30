import { expect, open, test } from "nsh/test";

const workspace = (scene = "default") =>
    open("./TrajectoryProbe.tsx", {
        width: 1240,
        height: 840,
        platform: "macos",
        storage: { scene },
    });
const tool = "id:trace.row.main:one:tool:call";
const assistant = "id:trace.row.main:one:a";
const child = "id:trace.row.worker:review:tool:call";

test("trajectory shows initial loading, empty, and retryable read failure", async () => {
    const app = await workspace("loading");
    await app.waitFor("id:trace.loading");
    expect(app.count("id:trace.ledger")).toBe(0);
    await app.waitFor("id:trace.empty");
    const failure = await workspace("error");
    await failure.waitFor("id:trace.warning");
    expect(failure.texts().join(" ")).toContain("History read failed");
    await failure.press("id:trace.refresh");
    await failure.waitFor("id:trace.failed");
});
test("trajectory stops 2s polling on error, keeps the last ledger and retries manually", async () => {
    const app = await workspace("poll");
    await app.waitFor(tool);
    await app.waitFor("id:trace.warning");
    await app.waitUntil(() => app.texts().join(" ").includes("History read failed"));
    await app.wait(2200);
    expect(app.texts()).toContain("Reads 2 · Results 0");
    expect(app.count(tool)).toBe(1);
    await app.press("id:trace.refresh");
    await app.waitFor("Reads 3 · Results 0");
    await app.waitFor("id:trace.warning", { state: "gone" });
});
test("trajectory expands nested branches and collapses turns and assistant tools independently", async () => {
    const app = await workspace();
    await app.waitFor(tool);
    expect(app.count(child)).toBe(0);
    await app.press("id:trace.agent.review");
    await app.waitFor(child);
    await app.press("id:trace.collapse.main:one");
    await app.waitFor(tool, { state: "gone" });
    await app.press("id:trace.collapse.main:one");
    await app.waitFor(tool);
    await app.press("id:trace.calls");
    await app.waitFor(tool, { state: "gone" });
    await app.press("id:trace.calls");
    await app.waitFor(tool);
    await app.press("id:trace.turns");
    await app.waitFor(assistant, { state: "gone" });
    await app.press("id:trace.turns");
    await app.waitFor(assistant);
    await app.press("id:trace.copyAll");
    await app.waitUntil(() => !!app.clipboard());
    expect(JSON.parse(app.clipboard()!).children[0].sources[0].threadId).toBe("worker");
});
test("trajectory search opens descendants, reports no matches and resets filters", async () => {
    const app = await workspace();
    await app.waitFor(tool);
    await app.keyboard.press("mod+f");
    await app.type("id:trace.search", "blocking findings");
    await app.waitFor(child);
    await app.type("id:trace.search", " unmatched");
    await app.waitFor("id:trace.noMatches");
    await app.keyboard.press("escape");
    await app.waitFor(tool);
    await app.press("id:trace.filter");
    await app.press("id:trace.status");
    await app.press("Final failure");
    await app.waitFor(tool, { state: "gone" });
    await app.press("id:trace.status");
    await app.press("Long duration");
    await app.waitFor("id:trace.threshold");
    await app.press("id:trace.threshold");
    await app.press("Custom seconds");
    await app.waitFor("id:trace.custom");
    await app.type("id:trace.custom", "0");
    await app.waitFor("id:trace.noMatches");
    await app.keyboard.press("backspace");
    await app.waitFor(tool);
    await app.press("id:trace.sort");
    await app.press("Longest first");
    await app.waitFor("id:trace.turn.main:one", { state: "gone" });
    await app.press("id:trace.copyFiltered");
    await app.waitUntil(() => !!app.clipboard());
    const copy = JSON.parse(app.clipboard()!);
    expect([copy.scope, copy.filter, copy.sort, copy.records.length]).toEqual([
        "filtered",
        "slow",
        "duration",
        4,
    ]);
    await app.press("id:trace.reset");
    await app.waitFor("id:trace.turn.main:one");
});
test("trajectory timeline maps all lanes, TTFT, clicks, zoom, drag range and mode reset", async () => {
    const app = await workspace();
    await app.waitFor(tool);
    for (const i of [0, 1, 2]) expect(app.count("id:trace.lane." + i)).toBe(1);
    const span = "id:trace.span.main:one:a",
        track = "id:trace.track";
    const box = app.layout(span)!,
        frame = app.layout(track)!;
    expect(app.layout("id:trace.ttft.main:one:a")!.width < box.width).toBe(true);
    await app.press(track, { position: { x: box.x - frame.x + box.width / 2, y: 27 } });
    await app.waitFor("id:trace.inspect.record");
    await app.press("id:trace.mode");
    await app.waitUntil(() => app.layout(span)!.width !== box.width);
    await app.drag(track, { x: 180 });
    await app.waitFor("id:trace.clearRange");
    await app.press("id:trace.clearRange");
    await app.waitFor("id:trace.clearRange", { state: "gone" });
    await app.press("id:trace.mode");
    await app.wheel(track, { y: -100 });
    await app.waitUntil(() => app.layout("id:trace.span.main:two:a")!.width > box.width);
});
test("trajectory exposes turn, request and record inspectors, timestamps and rich previews", async () => {
    const app = await workspace();
    await app.waitFor(tool);
    await app.press("id:trace.turn.main:one");
    await app.waitFor("id:trace.inspect.turn");
    await app.press("id:trace.time.timingStarted");
    await app.waitFor("1798617600000");
    await app.press("id:trace.request.1");
    await app.waitFor("id:trace.inspect.request");
    await app.press("id:trace.tab.usage");
    await app.waitFor("1240");
    await app.press("id:trace.tab.summary");
    await app.press("id:trace.resultRecord");
    await app.waitFor("id:trace.inspect.record");
    await app.press("id:trace.tab.preview");
    await app.press("id:trace.thinking");
    await app.press("id:trace.tab.raw");
    await app.waitFor("id:trace.content.raw");
    await app.press("id:trace.tab.timing");
    await app.waitFor("Subsequent generation");
    await app.press(tool);
    await app.press("id:trace.tab.payload");
    await app.press("id:trace.wrap");
    await app.press("id:trace.json.node.0.root");
    await app.press("id:trace.tab.summary");
    await app.press("id:trace.parent");
    await app.waitFor("id:trace.tab.preview");
    await app.press("id:trace.inspector.close");
    await app.waitFor("id:trace.inspector", { state: "gone" });
    await app.press("id:trace.close");
    await app.waitFor("Closed");
});
test("trajectory retains nested JSON expansion and Wrap lines across live ticks and polling", async () => {
    const app = await workspace("live");
    await app.waitFor(tool);
    await app.press(tool);
    await app.press("id:trace.tab.payload");
    const wrap = "id:trace.wrap";
    expect(app.accessibility(wrap)?.selected).toBe(true);
    await app.press(wrap);
    await app.press("id:trace.json.node.2.env");
    const state = () => [app.accessibility(wrap)?.selected, app.texts().join(" ").includes("live-value")];
    expect(state()).toEqual([false, true]);
    const queue = () => app.texts().find((text) => text.includes("Verify artifacts"));
    const before = queue();
    await app.wait(1200);
    expect(queue() !== before).toBe(true);
    expect(state()).toEqual([false, true]);
    await app.waitFor("Reads 2 · Results 0");
    expect(state()).toEqual([false, true]);
});
test("trajectory fetches original tool bytes only on demand and filters lines for main and worker", async () => {
    const app = await workspace("original");
    await app.waitFor(tool);
    await app.press(tool);
    await app.press("id:trace.tab.result");
    await app.waitFor("Reads 1 · Results 0");
    await app.press("id:trace.original");
    await app.waitUntil(() => app.texts().join(" ").includes("Main original"));
    await app.type("id:trace.original.search", "second");
    await app.waitUntil(() => !app.texts().join(" ").includes("Main original"));
    expect(app.texts().join(" ")).toContain("second line");
    await app.press("id:trace.agent.review");
    await app.press(child);
    await app.press("id:trace.tab.result");
    await app.waitFor("Reads 1 · Results 1");
    await app.press("id:trace.original");
    await app.waitUntil(() => app.texts().join(" ").includes("独立检查"));
    await app.waitFor("Reads 1 · Results 2");
});
test("AppShell mounts native trajectory without a WebView origin and closes back to chat", async () => {
    const app = await workspace("shell");
    await app.waitFor("Loaded thread thread-main");
    await app.press("id:workspace.more");
    await app.press("id:surface.trajectory");
    await app.waitFor("id:trace.workspace");
    await app.waitFor("id:trace.ledger");
    await app.press("id:trace.close");
    await app.waitFor("Loaded thread thread-main");
});

test("trajectory keyboard traversal, source jumps and inspector resizing", async () => {
    const app = await workspace();
    await app.waitFor(tool);
    await app.press(assistant);
    await app.waitFor("id:trace.tab.preview");
    await app.keyboard.press("down");
    await app.waitFor("id:trace.tab.payload");
    await app.keyboard.press("up");
    await app.waitFor("id:trace.tab.preview");
    await app.press("id:trace.jump.main:one:tool:call");
    await app.press("id:trace.source");
    await app.waitFor("id:trace.inspect.request");
    const width = app.layout("id:trace.inspector")!.width;
    await app.drag("label:Resize inspector width", { x: -80 });
    expect(app.layout("id:trace.inspector")!.width).toBeGreaterThan(width);
    await app.keyboard.press("escape");
    await app.waitFor("id:trace.inspector", { state: "gone" });
    await app.press("id:trace.row.main:two:tool:call");
    await app.press("id:trace.ref.review");
    await app.waitFor(child);
});

test("trajectory preserves the queue and readable main rows on partial worker failure at 840pt", async () => {
    const app = await open("./TrajectoryProbe.tsx", {
        width: 840,
        height: 740,
        platform: "macos",
        storage: { scene: "partial" },
    });
    await app.waitFor("id:trace.warning");
    await app.waitFor(tool);
    const texts = app.texts().join(" ");
    expect(texts).toContain("Worker history unavailable");
    expect(texts).toContain("Verify artifacts");
    await app.press(tool);
    await app.waitFor("id:trace.inspector");
    const left = app.layout("id:trace.ledger")!,
        right = app.layout("id:trace.inspector")!;
    expect(left.width >= 240 && left.x + left.width <= right.x + 1 && right.width >= 300).toBe(
        true,
    );
    expect(app.layout("id:trace.tab.result")!.clipped).toBe(false);
    await app.press("id:trace.refresh");
    await app.waitFor("id:trace.inspect.record");
});
