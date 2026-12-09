import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { SentAttachment } from "./MessageAttachment.js";
import { disposeWorkspaceMediaForReader, WorkspaceImage } from "./WorkspaceMedia.js";
import { TurnTranscriptProvider } from "./messages/turnTranscriptContext.js";
import { TurnUiStateStore } from "./messages/turnUiStateStore.js";
import { sentMediaCache } from "./messages/sentMediaCache.js";
import { createTurnPinRegistry } from "./messages/transcriptHandle.js";
import type { Action, PlatformServices } from "./services.js";

vi.mock("./i18n/IntlProvider.js", () => ({
  useI18n: () => ({ t: (id: string) => id }),
}));

afterEach(() => {
  sentMediaCache.disposeAll();
  vi.restoreAllMocks();
});

describe("SentAttachment & WorkspaceImage synchronous cache hits and explicit disposal", () => {
  it("paints remounted SentAttachment synchronously from sentMediaCache with 0 IPC calls", () => {
    const createSpy = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:warm/img-1");
    const revokeSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});

    const lease = sentMediaCache.putAndAcquire(
      {
        connectionId: "conn-media",
        sourceThreadId: "thread-src",
        resourceKind: "attachment-image",
        generation: "gen-1",
        turnId: "turn-3",
        itemId: "item-3",
        uri: "areal://blob/warm-1",
      },
      { bytes: new Uint8Array([1, 2, 3, 4]), mime: "image/png" },
    );
    lease.release();

    const action = vi.fn() as unknown as Action;
    const html = renderToStaticMarkup(
      createElement(
        TurnTranscriptProvider,
        { value: { viewId: "main", connectionId: "conn-media", generation: "gen-1" } },
        createElement(SentAttachment, {
          part: { type: "image", name: "chart.png", uri: "areal://blob/warm-1" },
          projectId: "proj-1",
          threadId: "thread-local",
          action,
          mediaSource: {
            turnId: "turn-3",
            itemId: "item-3",
            sourceThreadId: "thread-src",
            generation: "gen-1",
          },
        }),
      ),
    );

    expect(html).toContain('src="blob:warm/img-1"');
    expect(action).not.toHaveBeenCalled();
    expect(revokeSpy).not.toHaveBeenCalled();

    sentMediaCache.disposeConnection("conn-media");
    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(revokeSpy).toHaveBeenCalledTimes(1);
    expect(revokeSpy).toHaveBeenCalledWith("blob:warm/img-1");
  });

  it("renders warm cached audio attachment synchronously and exposes TurnPinRegistry contract", () => {
    const createSpy = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:warm/audio-1");
    const revokeSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const store = new TurnUiStateStore();
    const pinRegistry = createTurnPinRegistry();

    const lease = sentMediaCache.putAndAcquire(
      {
        connectionId: "conn-audio",
        sourceThreadId: "thread-1",
        resourceKind: "attachment-audio",
        generation: "gen-1",
        turnId: "turn-audio",
        itemId: "item-audio",
        uri: "areal://blob/audio-1",
      },
      { bytes: new Uint8Array(64), mime: "audio/mpeg" },
    );
    lease.release();

    const html = renderToStaticMarkup(
      createElement(
        TurnTranscriptProvider,
        {
          value: {
            viewId: "main",
            ownerKey: "owner-audio",
            connectionId: "conn-audio",
            generation: "gen-1",
            pinRegistry,
            uiStateStore: store,
          },
        },
        createElement(SentAttachment, {
          part: { type: "audio", name: "voice.mp3", uri: "areal://blob/audio-1" },
          projectId: "proj-1",
          threadId: "thread-1",
          action: vi.fn() as unknown as Action,
          mediaSource: {
            turnId: "turn-audio",
            itemId: "item-audio",
            generation: "gen-1",
          },
        }),
      ),
    );

    expect(html).toContain("<audio");
    expect(html).toContain('src="blob:warm/audio-1"');

    sentMediaCache.disposeConnection("conn-audio");
    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(revokeSpy).toHaveBeenCalledTimes(1);
  });

  it("paints remounted WorkspaceImage synchronously with natural aspect ratio and revokes on explicit reader disposal", () => {
    const createSpy = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:warm/ws-img-1");
    const revokeSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});

    const fileOpen = vi.fn() as unknown as NonNullable<PlatformServices["fileOpen"]>;
    // Prime cache via explicit connectionId matching reader disposal test.
    const key = {
      connectionId: "conn-ws",
      sourceThreadId: "owner-ws",
      resourceKind: "workspace-image" as const,
      generation: "gen-ws",
      turnId: "turn-ws",
      itemId: "",
      uri: "proj-1\0./out/plot.png",
    };
    const lease = sentMediaCache.putAndAcquire(key, {
      bytes: new Uint8Array(256),
      mime: "image/png",
      naturalWidth: 320,
      naturalHeight: 180,
    });
    lease.release();

    const html = renderToStaticMarkup(
      createElement(
        TurnTranscriptProvider,
        {
          value: {
            viewId: "main",
            ownerKey: "owner-ws",
            connectionId: "conn-ws",
            generation: "gen-ws",
            turnId: "turn-ws",
          },
        },
        createElement(WorkspaceImage, {
          path: "./out/plot.png",
          alt: "Plot",
          projectId: "proj-1",
          fileOpen,
        }),
      ),
    );

    expect(html).toContain('src="blob:warm/ws-img-1"');
    expect(html).toContain('width="320"');
    expect(html).toContain('height="180"');
    expect(html).toContain("aspect-ratio:320 / 180");
    expect(fileOpen).not.toHaveBeenCalled();

    // Explicit disposal revokes all URLs owned by that connection (and disposeWorkspaceMediaForReader works cleanly).
    sentMediaCache.disposeConnection("conn-ws");
    disposeWorkspaceMediaForReader(fileOpen);
    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(revokeSpy).toHaveBeenCalledTimes(1);
    expect(revokeSpy).toHaveBeenCalledWith("blob:warm/ws-img-1");
  });
});
