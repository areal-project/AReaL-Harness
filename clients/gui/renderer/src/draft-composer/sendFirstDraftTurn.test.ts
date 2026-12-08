import { afterEach, expect, it, vi } from "vite-plus/test";
import type { Action } from "../services.js";

vi.hoisted(() => {
  vi.stubGlobal("window", new EventTarget());
});

import { composerInput } from "../ComposerAttachments.js";
import { sendFirstDraftTurn } from "./sendFirstDraftTurn.js";

afterEach(() => vi.unstubAllGlobals());

it("sends pasted text without reopening the thread for an upload and settles its send identity", async () => {
  const records = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => records.get(key) ?? null,
    setItem: (key: string, value: string) => records.set(key, value),
    removeItem: (key: string) => records.delete(key),
  });
  const targetKey = "areal-gui:draft:project:thread";
  const pending = `${targetKey}:pending`;
  const files = [{ kind: "pasted-text", text: "clipboard" } as const];
  const action = vi.fn<Action>().mockResolvedValue({});
  const readAction = vi.fn<Action>();
  const dispatches: Array<{ id?: string; stored: string | null }> = [];
  await sendFirstDraftTurn(
    { action: action as Action, readAction: readAction as Action },
    {
      owner: { id: "project" },
      threadId: "thread",
      value: "original",
      files,
      submittedInput: composerInput("original", files),
      targetKey,
      goalMode: false,
      t: (id) => id,
      onDispatch(id) {
        dispatches.push({ id, stored: localStorage.getItem(pending) });
      },
    },
  );
  expect(readAction).not.toHaveBeenCalled();
  const id = dispatches[0]?.id;
  expect(id).toEqual(expect.any(String));
  expect(action).toHaveBeenCalledExactlyOnceWith(
    "send",
    expect.objectContaining({ text: "original\n\nclipboard", requestId: id }),
  );
  expect(dispatches).toEqual([
    { id, stored: id },
    { id: undefined, stored: id },
  ]);
  expect(localStorage.getItem(pending)).toBeNull();
});
