import { createStreamSmoother } from "../features/chat/streamSmoother";
import { expect, open, test } from "nsh/test";
import { Rows } from "../features/chat/rows";
import type { ReadingSnapshot } from "../features/chat/types";

const live = (id: string, text: string, status = "inProgress"): ReadingSnapshot => ({
  threadId: "thread", freshness: "fresh", canSend: true, pendingUnknownCount: 0,
  turns: [{ id: "turn", status, items: [
    { type: "userMessage", id: id + "-u", text: "question" },
    { type: "agentMessage", id, text },
  ] }],
});

test("message promotion keeps both list keys while actions follow persisted ids", () => {
  const a = new Rows(live("local", "Hi"));
  const b = new Rows(live("server", "Hi there"), a);
  const c = new Rows(live("server", "Hi there!", "completed"), b);
  for (const i of [0, 1]) {
    expect(typeof a.at(i).renderKey).toBe("string");
    expect(c.at(i).renderKey).toBe(a.at(i).renderKey);
    expect(b.at(i).key === a.at(i).key).toBe(false);
  }
  const accepted = live("host", "Hi!");
  accepted.turns[0].id = "persisted-turn";
  const unrelated = new Rows(accepted, a);
  expect(unrelated.at(0).renderKey === a.at(0).renderKey).toBe(false);
  accepted.receipt = { outcome: "accepted", turnId: "persisted-turn" };
  const promoted = new Rows(accepted, a);
  expect(promoted.at(0).renderKey).toBe(a.at(0).renderKey);
  expect(promoted.at(1).renderKey).toBe(a.at(1).renderKey);
  expect(new Rows({ ...live("other", "Hi"), generation: 2 }, a).at(1).renderKey === a.at(1).renderKey).toBe(false);
});

test("late reasoning precedes the live and completed answer without mutating the source or row identity", () => {
  const snapshot = live("answer", "Done");
  const turn = snapshot.turns[0];
  for (const id of ["first", "second"]) {
    turn.items.push({ id, type: "reasoning", text: "", summary: [id] });
  }
  const active = new Rows(snapshot);
  const done = new Rows({ ...snapshot, turns: [{ ...turn, status: "completed" }] }, active);
  expect(turn.items.map(item => item.id)).toEqual(["answer-u", "answer", "first", "second"]);
  expect(active.rows.map(row => row.itemId)).toEqual(["answer-u", "first", "second", "answer", "__activity"]);
  expect(done.rows.map(row => row.itemId)).toEqual(["answer-u", "first", "second", "answer"]);
  expect(done.at(3).isFinalAssistantInTurn).toBe(true);
  expect(done.at(3).renderKey).toBe(active.at(3).renderKey);
  for (const [index, row] of done.rows.entries()) expect(done.index.get(row.rowKey)).toBe(index);
});

test("streaming after a tool keeps both reasoning summaries above the live Markdown through completion", () => {
  const snapshot = live("answer", "## Notes");
  const turn = snapshot.turns[0];
  turn.items.splice(1, 0,
    { id: "plan", type: "reasoning", text: "", summary: ["Inspect files"] },
    { id: "read", type: "dynamicToolCall", tool: "fs_read", text: "", status: "completed", success: true },
  );
  turn.items.push({ id: "result", type: "reasoning", text: "", summary: ["Summarize findings"] });
  const active = new Rows(snapshot);
  expect(active.rows.map(row => row.itemId)).toEqual(["answer-u", "plan", "read", "result", "answer", "__activity"]);
  expect(active.at(4).live).toBe(true);
  const done = new Rows({ ...snapshot, turns: [{ ...turn, status: "completed" }] }, active);
  expect(done.rows.map(row => row.renderKey)).toEqual(active.rows.slice(0, -1).map(row => row.renderKey));
  expect(done.at(4).live).toBe(false);
});

test("native list promotes user and assistant without remounting either cell", async () => {
  const app = await open("./ChatKeyProbe.tsx", { platform: "macos", width: 640, height: 420 });
  await app.waitFor("local-agentMessage");
  await app.press("id:promote");
  await app.waitFor("host-userMessage");
  await app.waitFor("host-agentMessage");
  await app.press("id:inspect");
  expect(app.texts()).toContain("mounted=2 disposed=0");
});

const openReading = () => open("./ChatReadingProbe.tsx", { platform: "macos", width: 840, height: 500, reducedMotion: false });
const pill = "id:chat.newMessages", jump = "id:chat.jumpToBottom";

test("reasoning disclosure keeps accessible actions and expands the full summary", async () => {
  const app = await openReading();
  await app.press("id:thinking");
  const toggle = "id:reasoning.toggle.chat.turn/17/thought";
  await app.waitFor(toggle);
  for (const [step, expanded] of [false, true, false].entries()) {
    if (step) await app.press(toggle);
    const label = expanded ? "Hide" : "Show";
    expect(app.accessibility(toggle)?.name).toBe(label);
    expect(app.accessibility(toggle)?.expanded).toBe(expanded);
    expect(app.texts().includes(label)).toBe(false);
    expect(app.texts()).toContain("Reviewing files");
    expect(app.texts().includes("Reading the guide")).toBe(expanded);
  }
});

test("thinking survives pre-tool commentary, a tool and blank text, then yields to prose without hiding retries", async () => {
  const app = await openReading();
  await app.waitFor("id:chat.turn/17/local");
  await app.press("id:thinking");
  await app.waitFor("id:tool.toggle.read");
  expect(app.texts()).toContain("Checking the guide.");
  expect(app.texts()).toContain("Thinking…");
  await app.press("id:append");
  await app.waitUntil(() => !app.texts().includes("Running"));
  expect(app.texts()).toContain("Thinking…");
  await app.press("id:append");
  await app.waitFor("id:chat.turn/17/host");
  expect(app.texts()).toContain("Found it.");
  expect(app.texts().includes("Thinking…")).toBe(false);
  await app.press("id:retry");
  await app.waitUntil(() => app.texts().some(t => t.includes("Retrying (attempt 2")));
});

for (const resume of [false, true]) test("stream follows " + (resume ? "after unread press" : "at bottom"), async () => {
  const app = await openReading();
  await app.waitFor("id:chat.turn/17/local");
  if (resume) {
    await app.scroll("id:chat.list", -800);
    await app.waitFor(jump);
    await app.press("id:append");
    await app.waitFor(pill);
    await app.press(pill);
  }
  await app.press("id:burst");
  await app.waitUntil(() => {
    expect(app.count(jump)).toBe(0);
    expect(app.count(pill)).toBe(0);
    return app.texts().includes("Burst complete");
  });
  const tail = app.layout("id:chat.turn/17/host")!, list = app.layout("id:chat.list")!;
  expect(tail.height > 300 && tail.y + tail.height <= list.y + list.height + 1).toBe(true);
});

test("unread requires incoming text away from the tail and clears on press, scroll or switch", async () => {
  const app = await openReading();
  await app.waitFor("id:chat.turn/17/local");
  await app.press("id:append");
  await app.waitFor("id:chat.turn/17/host");
  expect(app.count(pill)).toBe(0);
  for (const action of ["press", "scroll", "switch"]) {
    await app.scroll("id:chat.list", -800);
    await app.waitFor(jump);
    expect(app.count(pill)).toBe(0);
    expect(app.count("id:chat.newMessages.dot")).toBe(0);
    expect(app.texts().some((t) => t.includes("Jump to bottom"))).toBe(false);
    await app.press("id:append");
    await app.waitFor(pill);
    expect(app.count("id:chat.newMessages.dot")).toBe(1);
    expect(app.texts().some((t) => t.includes("New messages"))).toBe(false);
    expect(app.accessibility(pill)?.name).toBe("New messages");
    if (action === "scroll") {
      // 首次进入视口的行测量后可能撑高列表，再滚过剩余距离。
      await app.scroll("id:chat.list", 2400);
      if (app.count(pill)) await app.scroll("id:chat.list", 240);
    } else await app.press(action === "press" ? pill : "id:switch");
    if (action === "press") expect(app.count(jump)).toBe(0);
    await app.waitUntil(() => app.count(pill) === 0);
  }
  await app.scroll("id:chat.list", -800);
  await app.waitFor(jump);
  await app.press("id:send");
  expect(app.count(jump)).toBe(1);
  expect(app.count(pill)).toBe(0);
});

test("compact approval dock keeps decisions and composer in view when toggled", async () => {
  const app = await open("./visual/ProdDecisionCardsApp.tsx", { platform: "macos", width: 760, height: 520 });
  await app.waitFor("id:decision.approval.allowOnce");
  await app.type("id:composer.input", "keep this draft");
  await app.scroll("id:decision.approval.details", 600);
  await app.press("id:decision.approval.contextToggle");
  const toggle = "id:decision.approval.toggle";
  for (const expanded of [true, false, true]) {
    expect(app.value("id:composer.input")).toContain("keep this draft");
    if (!expanded) expect(app.texts()).toContain("$ pnpm --dir clients/nsh test:wire --isolated");
    expect(app.accessibility(toggle)?.expanded).toBe(expanded);
    expect(app.count("id:decision.approval.details")).toBe(expanded ? 1 : 0);
    for (const id of ["decision.approval.allowOnce", "decision.approval.deny", "composer.card", "composer.input"]) {
      const box = app.layout("id:" + id)!;
      expect(box.y >= 0 && box.height > 0 && box.y + box.height <= 520).toBe(true);
    }
    await app.press(toggle);
  }
  await app.press("id:decision.approval.deny");
  await app.waitFor("id:decision.accepted");
});

test("display frames drain ordered Unicode chunks, flush synchronously and cancel on dispose", () => {
  const frames = new Set<() => void>();
  const output: string[] = [];
  const rendered: number[] = [];
  const stream = createStreamSmoother((s) => output.push(s), (frame) => {
    frames.add(frame);
    return () => frames.delete(frame);
  }, () => rendered.push(output.length));
  const chunks = ["0123456", "🙂中文", "\n```ts\n", "x".repeat(300), "\n```"];
  chunks.forEach(stream.push);
  expect(frames.size).toBe(1);
  expect(output.length).toBe(0);
  const tick = () => {
    const frame = [...frames][0];
    frames.delete(frame);
    frame();
  };
  tick();
  expect(output.length).toBe(1);
  expect(rendered).toEqual([1]);
  expect(frames.size).toBe(1);
  stream.push("end");
  stream.flush();
  expect(output.join("")).toBe(chunks.join("") + "end");
  expect(frames.size).toBe(0);
  stream.push("a🙂more");
  // Wait enough frames to drain through the surrogate pair without splitting UTF-16 halves.
  while (stream.pending()) tick();
  expect(rendered.length).toBeGreaterThanOrEqual(2);
  expect(output.every((part) => !/[\uD800-\uDBFF]$|^[\uDC00-\uDFFF]/.test(part))).toBe(true);
  expect(output.join("")).toBe(chunks.join("") + "end" + "a🙂more");
  stream.push("tail");
  stream.dispose();
  expect(frames.size).toBe(0);
  expect(output.join("")).toBe(chunks.join("") + "end" + "a🙂moretail");
});

test("completion, failure, abort and thread switch drain the active Markdown parser synchronously", () => {
  for (const status of ["completed", "failed", "interrupted", "switch"]) {
    const a = new Rows(live("id", "start"));
    a.at(1).document();
    const text = "start" + "long suffix ".repeat(50);
    const b = new Rows(live("id", text), a, true);
    expect(b.streaming?.pending()).toBe(true);
    const next = live("id", text, status);
    if (status === "switch") next.threadId = "other";
    new Rows(next, b, true);
    expect(b.streaming?.pending()).toBe(false);
    expect(b.at(1).searchableText().trim()).toBe(text.trim());
  }
});

test("empty-text review messages show the file, line range and comment in the transcript", async () => {
  const app = await openReading();
  await app.press("id:review");
  await app.waitFor("id:chat.turn/19/u");
  const bubble = app.texts("id:chat.turn/19/u").join(" ");
  expect(bubble).toContain("hello.ts");
  expect(bubble).toContain("7–8");
  expect(bubble).toContain("Check the greeting suffix");
});

test("user bubble copies only the dragged selection, while Copy keeps the literal prompt", async () => {
  const app = await openReading();
  await app.waitFor("id:chat.turn/17/local");
  await app.press("id:send");
  await app.waitFor("id:chat.user.text");
  const prompt = "Next **literal** prompt";
  expect(app.texts()).toContain(prompt);
  await app.drag("id:chat.user.text", { x: 34 });
  await app.keyboard.press("mod+c");
  const selection = app.clipboard() ?? "";
  expect(selection.length > 0 && selection.length < prompt.length && prompt.includes(selection)).toBe(true);
  await app.press("id:copy.chat.turn/18/u");
  await app.waitUntil(() => app.clipboard() === prompt);
  await app.waitFor("Copied");
});

test("user prompt search offsets follow rendered UTF-16 text before attachment names", () => {
  const snapshot = live("a", "reply");
  snapshot.turns[0].items[0] = { id: "u", type: "userMessage", text: "", content: [
    { type: "file", name: "outline.pdf" }, { type: "text", text: "📄 first" },
    { type: "file", name: "notes.txt" }, { type: "text", text: "second" },
  ] };
  const row = new Rows(snapshot).at(0);
  expect(row.searchableText().indexOf("second")).toBe("📄 first\n".length);
  expect(row.searchableText()).toContain("outline.pdf");
});

test("find marks an attachment-only user bubble as the active match", async () => {
  const app = await openReading();
  await app.press("id:attachment");
  await app.waitFor("id:chat.find");
  await app.type("id:chat.find", "outline");
  await app.waitFor("id:chat.match");
  expect(app.count("id:chat.match")).toBe(1);
});

test("empty assistant shells leave no spacing and promote when text arrives", () => {
  const empty = new Rows(live("local", "   "));
  expect(empty.rows.map(row => row.type)).toEqual(["userMessage", "turnActivity"]);
  const next = live("host", "hello");
  const started = new Rows(next, empty);
  expect(started.at(1).text).toBe("hello");
  expect(started.at(1).live).toBe(true);
  const turn = next.turns[0];
  turn.items.push({ id: "read", type: "dynamicToolCall", tool: "fs_read", status: "completed", text: "" },
    { id: "tool", type: "dynamicToolCall", tool: "fs_read", status: "completed", text: "" },
    { id: "shell", type: "agentMessage", text: "" });
  const tools = new Rows(next, started);
  expect(tools.rows.map(row => row.type)).toEqual(["userMessage", "agentMessage", "executionGroup", "turnActivity"]);
  const finished = new Rows(live("host", "hello", "completed"), started);
  expect(finished.at(1).turn?.status).toBe("completed");
  expect(finished.at(1).renderKey).toBe(started.at(1).renderKey);
});

test("upward wheel takes over native follow and streaming leaves the reader in control", async () => {
  const app = await openReading();
  await app.waitFor("id:chat.turn/17/local");
  await app.wheel("id:chat.list", { y: -160 });
  await app.waitFor(jump);
  await app.press("id:burst");
  await app.waitFor(pill);
  const tail = app.layout("id:chat.turn/17/host")!, list = app.layout("id:chat.list")!;
  expect(tail.y + tail.height).toBeGreaterThan(list.y + list.height);
  await app.press(pill);
  await app.waitFor(pill, { state: "gone" });
  expect(app.count(jump)).toBe(0);
});
