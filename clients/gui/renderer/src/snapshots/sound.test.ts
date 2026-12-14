import { isValidElement, type ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import click from "../assets/snap-shot-click.mp3?url";
import whoosh from "../assets/snap-shot-whoosh.mp3?url";
import { readSnapShotSettings, type SnapShotServices } from "../services.js";
import { SnapShotCoordinator } from "./SnapShotCoordinator.js";
import { SnapShotSettings } from "./SnapShotSettings.js";
import { playSnapShotSound } from "./sound.js";

const effects = vi.hoisted(() => [] as Array<() => void>);
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useState: (initial: unknown) => [typeof initial === "function" ? initial() : initial, vi.fn()],
  useRef: (current: unknown) => ({ current }),
  useEffect: (effect: () => void | (() => void)) => {
    const cleanup = effect();
    if (cleanup) effects.push(cleanup);
  },
}));
vi.mock("../i18n/IntlProvider.js", () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock("../settings/applicationPreferences.js", () => ({ useReducedMotion: () => false }));
vi.mock("./drafts.js", () => ({ restoreSnapShotDrafts: async () => {} }));

// 在 play 调用时取样，不能用调用后才设置的属性证明播放前已就绪。
const played = vi.fn();
beforeEach(() => {
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("document", new EventTarget());
  vi.stubGlobal(
    "Audio",
    class {
      preload = "";
      currentTime = 1;
      src: string;
      constructor(src: string) {
        this.src = src;
      }
      play() {
        return played(this.src, this.preload, this.currentTime);
      }
    },
  );
  played.mockResolvedValue(undefined);
});
afterEach(() => {
  for (const cleanup of effects.splice(0)) cleanup();
  vi.unstubAllGlobals();
  played.mockReset();
});

function capture(snapShotPlaySound: boolean) {
  const subscribe = vi.fn<SnapShotServices["onSnapShotEvent"]>(() => () => {});
  const bridge = {
    onSnapShotEvent: subscribe,
    listPendingSnapShots: async () => [],
    getSnapShotState: async () => ({}),
  } as unknown as SnapShotServices;
  const settings = {
    ...readSnapShotSettings(undefined),
    snapShotEnabled: true,
    snapShotPlaySound,
    snapShotSound: "camera-shutter" as const,
  };
  SnapShotCoordinator({ bridge, settings });
  const [notify] = subscribe.mock.calls[0];
  notify({ type: "started", id: "shot" });
  notify({ type: "started", id: "shot" });
  return { bridge, settings };
}

it("plays the configured sound once on automatic capture start", () => {
  capture(true);
  expect(played.mock.calls).toEqual([[click, "auto", 0]]);
});
it("suppresses automatic capture when sound is off", () => {
  capture(false);
  expect(played).not.toHaveBeenCalled();
});

function findPreview(node: ReactNode, label: string): (() => void) | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const result = findPreview(child, label);
      if (result) return result;
    }
  }
  if (
    !isValidElement<{
      "aria-label"?: string;
      onClick?: () => void;
      children?: ReactNode;
      control?: ReactNode;
    }>(node)
  )
    return;
  if (node.props["aria-label"] === label) return node.props.onClick;
  return findPreview(node.props.children, label) ?? findPreview(node.props.control, label);
}

it("allows both explicit settings previews with automatic sound off", () => {
  const tree = SnapShotSettings({ ...capture(false), action: vi.fn(), connected: true });
  findPreview(tree, "snapshots.playWhoosh")!();
  findPreview(tree, "snapshots.playClick")!();
  expect(played.mock.calls).toEqual([
    [whoosh, "auto", 0],
    [click, "auto", 0],
  ]);
});
it("handles rejected playback without an unhandled rejection", async () => {
  const denied = Promise.reject(new Error("playback denied"));
  const handler = vi.spyOn(denied, "catch");
  played.mockReturnValueOnce(denied);
  playSnapShotSound("soft-pop");
  expect(handler).toHaveBeenCalledOnce();
  await expect(handler.mock.results[0].value).resolves.toBeUndefined();
});
