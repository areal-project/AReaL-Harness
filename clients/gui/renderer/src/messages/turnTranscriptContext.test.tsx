import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { createTurnPinRegistry } from "./transcriptHandle.js";

const hooks = vi.hoisted(() => ({
  effects: [] as Array<{ deps?: unknown[]; cleanup?: () => void }>,
  effectIdx: 0,
  active: false,
  reset() {
    for (const effect of this.effects) effect.cleanup?.();
    this.effects = [];
    this.effectIdx = 0;
    this.active = false;
  },
}));

vi.mock("react", async (importOriginal) => {
  const react = await importOriginal<typeof import("react")>();
  return {
    ...react,
    useEffect: (fn: () => void | (() => void), deps?: unknown[]) => {
      if (!hooks.active) return react.useEffect(fn, deps);
      const index = hooks.effectIdx++;
      const prev = hooks.effects[index];
      const changed =
        !prev ||
        !deps ||
        !prev.deps ||
        deps.length !== prev.deps.length ||
        deps.some((value, i) => !Object.is(value, prev.deps![i]));
      if (changed) {
        prev?.cleanup?.();
        const cleanup = fn() || undefined;
        hooks.effects[index] = { deps, cleanup };
      }
    },
  };
});

import {
  objectAuthorityId,
  parseReadingKeyTuple,
  resolveConnectionId,
  TurnTranscriptProvider,
  usePinTurnWhile,
} from "./turnTranscriptContext.js";

afterEach(() => {
  hooks.reset();
});

describe("turnTranscriptContext helpers & usePinTurnWhile", () => {
  it("acquires and releases TurnPinRegistry leases cleanly when active toggles or component unmounts", () => {
    const registry = createTurnPinRegistry();

    function AudioPinProbe({ playing }: { playing: boolean }) {
      usePinTurnWhile("turn-audio-1", "audio-playing", playing);
      return createElement("div", null, playing ? "playing" : "paused");
    }

    const renderProbe = (playing: boolean) => {
      hooks.active = true;
      hooks.effectIdx = 0;
      renderToStaticMarkup(
        createElement(
          TurnTranscriptProvider,
          { value: { viewId: "main", pinRegistry: registry } },
          createElement(AudioPinProbe, { playing }),
        ),
      );
      hooks.active = false;
    };

    renderProbe(false);
    expect(registry.getPinnedTurnIds().has("turn-audio-1")).toBe(false);

    renderProbe(true);
    expect(registry.getPinnedTurnIds().has("turn-audio-1")).toBe(true);

    renderProbe(false);
    expect(registry.getPinnedTurnIds().has("turn-audio-1")).toBe(false);

    renderProbe(true);
    expect(registry.getPinnedTurnIds().has("turn-audio-1")).toBe(true);

    // Unmount cleanup releases the lease automatically.
    hooks.reset();
    expect(registry.getPinnedTurnIds().has("turn-audio-1")).toBe(false);
  });

  it("parses nested readingKey tuples and resolves connection authorities deterministically", () => {
    const simple = parseReadingKeyTuple(JSON.stringify(["proj-1", "thread-1", "turn-4", "g1"]));
    expect(simple).toEqual({
      projectId: "proj-1",
      threadId: "thread-1",
      turnId: "turn-4",
      ownerKey: JSON.stringify(["proj-1", "thread-1"]),
    });

    const nested = parseReadingKeyTuple(
      JSON.stringify([
        JSON.stringify(["proj-1", "thread-1", "turn-9", "exec-1"]),
        "run-1",
        "activity",
      ]),
    );
    expect(nested.turnId).toBe("turn-9");
    expect(nested.ownerKey).toBe(JSON.stringify(["proj-1", "thread-1"]));

    const fnA = () => {};
    const fnB = () => {};
    expect(objectAuthorityId(fnA)).toBe(objectAuthorityId(fnA));
    expect(objectAuthorityId(fnA)).not.toBe(objectAuthorityId(fnB));
    expect(
      resolveConnectionId(undefined, { projectId: "proj-1", connectionGeneration: "g2" }),
    ).toBe("conn:proj-1:g2");
    expect(resolveConnectionId("explicit-conn", { projectId: "proj-1" })).toBe("explicit-conn");
  });
});
