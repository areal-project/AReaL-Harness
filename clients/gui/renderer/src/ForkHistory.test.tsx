import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vite-plus/test";
import { PlatformReadProvider } from "./PlatformReadContext.js";
import { useForkHistory } from "./ForkHistory.js";
import type { Action, PlatformReadServices } from "./services.js";

const state = vi.hoisted(() => ({ values: [] as unknown[], index: 0 }));
const scheduled = vi.hoisted(
  () => [] as Array<{ effect: () => void | (() => void); deps: unknown[] }>,
);
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useState: (initial: unknown) => {
    const index = state.index++;
    if (!(index in state.values)) state.values[index] = initial;
    return [
      state.values[index],
      (next: unknown) => {
        state.values[index] = typeof next === "function" ? next(state.values[index]) : next;
      },
    ];
  },
  useEffect: (effect: () => void | (() => void), deps: unknown[]) => {
    scheduled.push({ effect, deps });
  },
}));

function mount(history: ReturnType<typeof vi.fn>) {
  state.values.length = scheduled.length = 0;
  const reads = { history } as unknown as PlatformReadServices;
  const action = vi.fn() as unknown as Action;
  let previous: unknown[] = [];
  let cleanup: void | (() => void);
  return (viewGeneration: string, freshness = "fresh", staleHistory = false) => {
    const thread = {
      id: "fork",
      staleHistory,
      conversation: { kind: "fork", historySeed: { snapshotId: "seed" } },
      displayHistory: { viewGeneration, freshness },
    };
    let result!: ReturnType<typeof useForkHistory>;
    function View() {
      result = useForkHistory("project", thread, action);
      return null;
    }
    state.index = 0;
    renderToStaticMarkup(
      createElement(PlatformReadProvider, { reads, children: createElement(View) }),
    );
    const { effect, deps } = scheduled.pop()!;
    if (deps.some((value, index) => !Object.is(value, previous[index]))) {
      cleanup?.();
      cleanup = effect();
      previous = deps;
    }
    return result;
  };
}

const page = {
  snapshotId: "seed",
  complete: true,
  data: [{ sourceTurnId: "inherited", item: { id: "i" } }],
};

it("waits for fresh history without showing a premature inherited history failure", async () => {
  const history = vi.fn().mockResolvedValue(page);
  const render = mount(history);
  for (const freshness of ["loading", "stale", "fresh"]) {
    const result = render("sub", freshness, freshness === "fresh");
    expect(result.loading).toBe(true);
    expect(result.error).toBeUndefined();
    expect(history).not.toHaveBeenCalled();
  }
  render("sub");
  await vi.waitFor(() => expect(render("sub").turns[0]?.id).toBe("inherited"));
  expect(history).toHaveBeenCalledTimes(1);
  expect(history).toHaveBeenCalledWith(
    { view: "inherited", maxBytes: 65536 },
    { projectId: "project", threadId: "fork" },
  );
});

it("clears a settled failure on the first render of the replacement subscription", async () => {
  let resolve!: (value: typeof page) => void;
  const pending = new Promise<typeof page>((done) => {
    resolve = done;
  });
  const history = vi
    .fn()
    .mockRejectedValueOnce(new Error("Conversation unavailable"))
    .mockReturnValueOnce(pending);
  const render = mount(history);
  render("old");
  await vi.waitFor(() => expect(render("old").error).toBeTruthy());
  const loading = render("new");
  expect(loading.error).toBeUndefined();
  expect(loading.loading).toBe(true);
  expect(history).toHaveBeenCalledTimes(2);
  resolve(page);
  await vi.waitFor(() => expect(render("new").turns[0]?.id).toBe("inherited"));
});

it("retries a genuine read error on the same subscription", async () => {
  const history = vi
    .fn()
    .mockRejectedValueOnce(new Error("Read failed"))
    .mockResolvedValueOnce(page);
  const render = mount(history);
  render("sub");
  await vi.waitFor(() => expect(render("sub").error).toBeTruthy());
  render("sub").retry();
  expect(render("sub").loading).toBe(true);
  await vi.waitFor(() => expect(render("sub").turns[0]?.id).toBe("inherited"));
});
