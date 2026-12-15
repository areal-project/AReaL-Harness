import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vite-plus/test";
import { useWorkbenchNavigation } from "./useWorkbenchNavigation.js";

vi.mock("../ProjectPathDialog.js", () => ({ useChooseProject: () => vi.fn() }));

it("restores a catalogued thread without a live body but never resurrects removed targets", () => {
  const selectConversation = vi.fn();
  const traverse = vi.fn();
  const setError = vi.fn();
  const entries = [
    { projectId: "a", threadId: "first" },
    { projectId: "b", threadId: "second" },
    { projectId: "a", threadId: "first" },
  ];
  const projects = [{ id: "a" }, { id: "b" }].map((p) => ({ ...p, state: { threads: {} } }));
  const session = {
    snapshot: { projects },
    summaries: projects.map((owner, i) => ({ owner, summary: { id: entries[i].threadId } })),
    workspaceHistory: { entries, index: 2 },
    traverse,
    selectConversation,
  };
  type Args = Parameters<typeof useWorkbenchNavigation>;
  function Harness({ delta }: { delta: -1 | 1 }) {
    useWorkbenchNavigation(
      {} as Args[0],
      session as unknown as Args[1],
      { leaveWorkspacePages: vi.fn() } as unknown as Args[2],
      {} as Args[3],
      {} as Args[4],
      {} as Args[5],
      true,
      false,
      async (navigate) => {
        navigate();
        return true;
      },
      vi.fn(),
      setError,
    ).traverseWorkspaceHistory(delta);
    return null;
  }
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  try {
    renderToStaticMarkup(createElement(Harness, { delta: -1 }));
    expect(traverse).toHaveBeenCalledWith(1);
    expect(selectConversation).toHaveBeenLastCalledWith("b", "second", { waitForReady: false });
    session.workspaceHistory.index = 1;
    renderToStaticMarkup(createElement(Harness, { delta: 1 }));
    expect(traverse).toHaveBeenLastCalledWith(2);
    expect(selectConversation).toHaveBeenLastCalledWith("a", "first", { waitForReady: false });
    session.workspaceHistory.index = 2;
    session.summaries[1].owner = projects[0];
    renderToStaticMarkup(createElement(Harness, { delta: -1 }));
    expect(setError).toHaveBeenCalledOnce();
    expect(selectConversation).toHaveBeenCalledTimes(2);
  } finally {
    vi.unstubAllGlobals();
  }
});
