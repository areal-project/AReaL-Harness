import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";
import { createTurnPinRegistry } from "./transcriptHandle.js";
import {
  DisclosureRevealStore,
  MAX_ENTRIES_PER_OWNER,
  MAX_OWNERS,
  TurnUiStateStore,
  useDisclosureReveal,
  useDraftLease,
  usePersistedTurnState,
} from "./turnUiStateStore.js";

describe("TurnUiStateStore", () => {
  it("isolates state by (viewId, ownerKey) and enforces LRU caps (MAX_OWNERS=8, MAX_ENTRIES_PER_OWNER=512)", () => {
    const store = new TurnUiStateStore();

    store.setEntry("main", "owner-a", "collapsible:t1", true);
    store.setEntry("side", "owner-a", "collapsible:t1", false);
    expect(store.getEntry("main", "owner-a", "collapsible:t1")).toBe(true);
    expect(store.getEntry("side", "owner-a", "collapsible:t1")).toBe(false);

    // Fill > MAX_ENTRIES_PER_OWNER entries in one owner and verify oldest entries evict.
    for (let i = 0; i < MAX_ENTRIES_PER_OWNER + 20; i += 1) {
      store.setEntry("main", "owner-a", `entry-${i}`, i);
    }
    expect(store.stats("main", "owner-a").entryCount).toBe(MAX_ENTRIES_PER_OWNER);
    expect(store.getEntry("main", "owner-a", "entry-0")).toBeUndefined();
    expect(store.getEntry("main", "owner-a", `entry-${MAX_ENTRIES_PER_OWNER + 19}`)).toBe(
      MAX_ENTRIES_PER_OWNER + 19,
    );

    // Fill > MAX_OWNERS owners within view "main" and verify oldest owners evict without touching "side".
    for (let i = 0; i < MAX_OWNERS + 3; i += 1) {
      store.setEntry("main", `owner-${i}`, "flag", i);
    }
    expect(store.stats("main", `owner-${MAX_OWNERS + 2}`).ownerCount).toBe(MAX_OWNERS);
    expect(
      store.getEntry("main", "owner-a", `entry-${MAX_ENTRIES_PER_OWNER + 19}`),
    ).toBeUndefined();
    expect(store.getEntry("main", "owner-0", "flag")).toBeUndefined();
    expect(store.getEntry("main", `owner-${MAX_OWNERS + 2}`, "flag")).toBe(MAX_OWNERS + 2);
    expect(store.getEntry("side", "owner-a", "collapsible:t1")).toBe(false);
  });

  it("protects active draft leases from both entry-level and owner-level LRU eviction until explicitly released or disposed", () => {
    const store = new TurnUiStateStore();

    store.setDraft("main", "owner-draft", "feedback:t1", { text: "unsaved user note" });
    expect(store.hasDraft("main", "owner-draft", "feedback:t1")).toBe(true);

    // Flood 600 UI entries in the same owner -> draft must remain intact.
    for (let i = 0; i < MAX_ENTRIES_PER_OWNER + 100; i += 1) {
      store.setEntry("main", "owner-draft", `k-${i}`, i);
    }
    expect(store.getDraft("main", "owner-draft", "feedback:t1")).toEqual({
      text: "unsaved user note",
    });

    // Flood > MAX_OWNERS other owners in the same view -> UI entries evict, draft stays protected!
    for (let i = 0; i < MAX_OWNERS + 5; i += 1) {
      store.setEntry("main", `other-${i}`, "x", true);
    }
    expect(
      store.getEntry("main", "owner-draft", `k-${MAX_ENTRIES_PER_OWNER + 99}`),
    ).toBeUndefined();
    expect(store.getDraft("main", "owner-draft", "feedback:t1")).toEqual({
      text: "unsaved user note",
    });
    expect(store.listDraftKeys("main", "owner-draft")).toEqual(["feedback:t1"]);

    // Explicit release removes the draft and notifies subscribers.
    const onDraftChange = vi.fn();
    const unsub = store.subscribeDraft("main", "owner-draft", "feedback:t1", onDraftChange);
    expect(store.releaseDraft("main", "owner-draft", "feedback:t1")).toBe(true);
    expect(store.hasDraft("main", "owner-draft", "feedback:t1")).toBe(false);
    expect(store.getDraft("main", "owner-draft", "feedback:t1")).toBeUndefined();
    expect(onDraftChange).toHaveBeenCalledTimes(1);
    unsub();

    // Owner/view disposal clears remaining drafts cleanly.
    store.setDraft("main", "owner-draft", "feedback:t2", { text: "still open" });
    store.disposeOwner("main", "owner-draft");
    expect(store.hasDraft("main", "owner-draft", "feedback:t2")).toBe(false);

    store.setDraft("side", "owner-z", "feedback:t9", { text: "side draft" });
    store.disposeView("side");
    expect(store.hasDraft("side", "owner-z", "feedback:t9")).toBe(false);
  });

  it("emits entry and draft subscription updates only when values change", () => {
    const store = new TurnUiStateStore();
    const onEntry = vi.fn();
    const onDraft = vi.fn();
    const unsubEntry = store.subscribeEntry("main", "owner-1", "wrap:code-1", onEntry);
    const unsubDraft = store.subscribeDraft("main", "owner-1", "draft:1", onDraft);

    store.setEntry("main", "owner-1", "wrap:code-1", true);
    store.setEntry("main", "owner-1", "wrap:code-1", true);
    store.setEntry("main", "owner-1", "wrap:code-1", false);
    expect(onEntry).toHaveBeenCalledTimes(2);

    store.setDraft("main", "owner-1", "draft:1", "abc");
    store.setDraft("main", "owner-1", "draft:1", "abc");
    store.setDraft("main", "owner-1", "draft:1", "abcd");
    expect(onDraft).toHaveBeenCalledTimes(2);

    unsubEntry();
    unsubDraft();
  });

  it("supports React hooks usePersistedTurnState, useDraftLease, and useDisclosureReveal", () => {
    const store = new TurnUiStateStore();
    store.setEntry("main", "owner-1", "diff:item-1", true);
    store.setDraft("main", "owner-1", "feedback:t1", "in-progress draft");
    const revealStore = store.getDisclosureRevealStore("main", "owner-1");
    revealStore.requestReveal("t1", "item-9");

    function Probe() {
      const [diffOpen] = usePersistedTurnState("main", "owner-1", "diff:item-1", false, store);
      const [fallback] = usePersistedTurnState("main", "owner-1", "missing", "default-val", store);
      const draft = useDraftLease<string>("main", "owner-1", "feedback:t1", store);
      const revealVersion = useDisclosureReveal(revealStore, "t1", "item-9");
      return createElement(
        "div",
        null,
        `${String(diffOpen)}|${fallback}|${draft.hasLease ? draft.value : "none"}|${revealVersion}`,
      );
    }

    const html = renderToStaticMarkup(createElement(Probe));
    expect(html).toContain("true|default-val|in-progress draft|1");
  });
});

describe("DisclosureRevealStore", () => {
  it("tracks item-level and turn-level reveal versions reactively and clears cleanly", () => {
    const reveal = new DisclosureRevealStore();
    const listener = vi.fn();
    const unsubscribe = reveal.subscribe(listener);

    expect(reveal.getRevealVersion("t1")).toBe(0);
    expect(reveal.getRevealVersion("t1", "item-a")).toBe(0);

    // Item-targeted reveal bumps both the specific item version and enclosing turn version.
    expect(reveal.requestReveal("t1", "item-a")).toBe(1);
    expect(reveal.getRevealVersion("t1", "item-a")).toBe(1);
    expect(reveal.getRevealVersion("t1")).toBe(1);
    expect(reveal.getLatestRevealItemId("t1")).toBe("item-a");
    expect(reveal.getRevealVersion("t1", "item-b")).toBe(0);

    // Repeated reveal increments version even when already revealed once before.
    expect(reveal.requestReveal("t1", "item-a")).toBe(2);
    expect(reveal.getRevealVersion("t1", "item-a")).toBe(2);
    expect(reveal.getRevealVersion("t1")).toBe(2);

    // Turn-scoped clear resets only t1, leaving t2 untouched.
    reveal.requestReveal("t2", "item-x");
    reveal.clear("t1");
    expect(reveal.getRevealVersion("t1")).toBe(0);
    expect(reveal.getRevealVersion("t1", "item-a")).toBe(0);
    expect(reveal.getLatestRevealItemId("t1")).toBeUndefined();
    expect(reveal.getRevealVersion("t2", "item-x")).toBe(1);

    // Redundant clear emits no extra notification.
    const callsBeforeNoopClear = listener.mock.calls.length;
    reveal.clear("t1");
    expect(listener).toHaveBeenCalledTimes(callsBeforeNoopClear);

    reveal.clear();
    expect(reveal.getRevealVersion("t2", "item-x")).toBe(0);
    unsubscribe();
  });
});

describe("createTurnPinRegistry", () => {
  it("combines source pins and ref-counted interaction leases with monotonic version bumps", () => {
    const registry = createTurnPinRegistry();
    const listener = vi.fn();
    const unsub = registry.subscribe(listener);

    registry.setPinnedTurnIds("selection", ["t2", "t3"]);
    expect(Array.from(registry.getPinnedTurnIds())).toEqual(["t2", "t3"]);
    expect(registry.getVersion()).toBe(1);

    // Idempotent update does not bump version or notify.
    registry.setPinnedTurnIds("selection", ["t2", "t3"]);
    expect(registry.getVersion()).toBe(1);
    expect(listener).toHaveBeenCalledTimes(1);

    // Overlapping leases keep turn pinned until all leases are released.
    const leaseA = registry.acquirePinLease("audio-playing", "t5");
    const leaseB = registry.acquirePinLease("focus", "t5");
    expect(registry.getPinnedTurnIds().has("t5")).toBe(true);
    expect(registry.getVersion()).toBe(2);

    leaseA.release();
    leaseA.release(); // idempotent release
    expect(registry.getPinnedTurnIds().has("t5")).toBe(true);
    expect(registry.getVersion()).toBe(2);

    leaseB.release();
    expect(registry.getPinnedTurnIds().has("t5")).toBe(false);
    expect(registry.getVersion()).toBe(3);

    registry.clearSource("selection");
    expect(registry.getPinnedTurnIds().size).toBe(0);
    expect(registry.getVersion()).toBe(4);
    unsub();
  });
});
