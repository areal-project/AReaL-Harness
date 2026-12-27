import { expect, test } from "nsh/test";
import { createDesktopChrome } from "../app-shell/desktopChrome";

function fixture(refresh = async () => {}) {
  const events: string[] = [];
  const chrome = createDesktopChrome({
    progress: busy => events.push(busy ? "busy" : "idle"),
    badge: count => events.push("badge " + count),
    attention: () => events.push("attention"),
    refresh,
  });
  const update = (focused: boolean | undefined, ...activities: string[]) =>
    chrome.update([{
      projectId: "p", serviceGeneration: "g",
      summaries: { items: activities.map((activity, i) => ({ id: String(i), activity: activity === "idle" ? undefined : activity })) },
    }], focused);
  return { chrome, events, update };
}

test("Dock progress follows all concurrent turns and clears on disconnect or disposal", () => {
  const { update, chrome, events } = fixture();
  update(true, "idle");
  update(true, "working", "working");
  update(true, "working", "idle");
  expect(events).toEqual(["busy"]);
  update(true, "idle", "idle");
  update(false, "working");
  chrome.disconnect();
  update(false, "idle");
  update(false, "working");
  chrome.dispose();
  update(false, "working");
  expect(events).toEqual(["busy", "idle", "busy", "idle", "busy", "idle"]);
});

test("only new background completions and approvals badge until focus returns", () => {
  const { update, chrome, events } = fixture();
  update(false, "working", "working");
  update(false, "idle", "working");
  update(false, "idle", "needsYou");
  update(false, "idle", "needsYou");
  expect(events).toEqual(["busy", "badge 1", "attention", "idle", "badge 2", "attention"]);
  chrome.focus();
  chrome.focus();
  update(false, "idle", "needsYou");
  expect(events.slice(6)).toEqual(["badge 0"]);
});

test("focused, unknown focus, removed threads and replaced owners cannot synthesize alerts", () => {
  const { update, chrome, events } = fixture();
  update(false, "needsYou");
  update(true, "working");
  update(true, "needsYou");
  update(true, "working");
  update(undefined, "idle");
  update(false, "working");
  update(false);
  update(false, "working");
  chrome.update([{ projectId: "p", serviceGeneration: "new",
    summaries: { items: [{ id: "0" }] } }], false);
  expect(events.filter(event => event.startsWith("badge") || event === "attention")).toEqual([]);
});

test("wake consumes initial, repeated, in-flight, offline and disposed ticks without replay", async () => {
  let calls = 0;
  let release!: () => void;
  const { chrome, update } = fixture(async () => {
    calls++;
    if (calls === 1) await new Promise<void>(resolve => { release = resolve; });
    if (calls === 2) throw Error("socket closed");
  });
  update(true);
  await chrome.wake(3);
  const first = chrome.wake(4);
  await chrome.wake(4);
  await chrome.wake(5);
  expect(calls).toBe(1);
  release();
  await first;
  await chrome.wake(5);
  chrome.disconnect();
  await chrome.wake(6);
  update(true);
  await chrome.wake(6);
  expect(calls).toBe(1);
  await chrome.wake(7);
  await chrome.wake(8);
  chrome.dispose();
  await chrome.wake(9);
  expect(calls).toBe(3);
});
