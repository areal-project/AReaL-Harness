import { createElement, type ComponentProps, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { ProjectlessDraft } from "./ProjectlessDraft.js";
import type { DraftComposerProps } from "./draftComposerTypes.js";
import { waitForProjectCapabilities } from "./state/projectExecution.js";

let prepare: NonNullable<DraftComposerProps["prepareProject"]>;
vi.mock("./DraftComposer.js", () => ({
  DraftComposer: ({
    project,
    preparationStatus,
    prepareProject,
  }: {
    project: { id: string };
    preparationStatus: ReactNode;
    prepareProject: typeof prepare;
  }) => {
    prepare = prepareProject;
    return createElement("section", { "data-owner": project.id }, preparationStatus);
  },
}));
vi.mock("./WorkspacePreparationStatus.js", () => ({
  WorkspacePreparationStatus: ({ state }: { state: { kind: string } }) =>
    createElement("output", null, state.kind),
}));
afterEach(() => vi.unstubAllGlobals());

type Props = ComponentProps<typeof ProjectlessDraft>;
const readyProject = { id: "host-projectless", projectless: true, state: { connected: true } };
function render(
  projects: Props["snapshot"]["projects"],
  ownerId: string | null = null,
  services: Partial<Props["services"]> = {},
) {
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => (key.endsWith(":project") ? ownerId : null),
    setItem: vi.fn(),
  });
  return renderToStaticMarkup(
    createElement(ProjectlessDraft, {
      snapshot: { connection: { state: "ready" }, projects } as Props["snapshot"],
      services: services as Props["services"],
      action: vi.fn() as unknown as Props["action"],
      readAction: vi.fn() as unknown as Props["readAction"],
      onOpen: async () => {},
      onPanel: () => {},
    }),
  );
}

it.each(["published", "already available"])(
  "prepares the first send with the allocated owner's capabilities (%s)",
  async (order) => {
    const owner = {
      ...readyProject,
      scheduling: { suppressed: true },
      core: { serviceGeneration: "current" },
    };
    const ready = {
      ...owner,
      core: { ...owner.core, features: { permissionPresets: true, permissionFullAccess: false } },
    };
    const unsubscribe = vi.fn();
    const command = vi.fn().mockResolvedValue({
      ok: true,
      value: { projectId: owner.id, cwd: "/workspace" },
    });
    render([owner], owner.id, {
      command,
      snapshot: vi
        .fn()
        .mockResolvedValueOnce({ projects: [owner] })
        .mockResolvedValue({
          projects: [order === "already available" ? ready : owner],
        }),
      onState(listener) {
        if (order === "published") {
          queueMicrotask(() => {
            listener({ projects: [{ ...ready, id: "other" }] });
            listener({ projects: [ready] });
          });
        }
        return unsubscribe;
      },
    });
    await expect(prepare()).resolves.toBe(ready);
    expect(command).toHaveBeenCalledTimes(1);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  },
);

it("does not borrow permissions from a replacement Core or a disconnected owner", async () => {
  const owner = { ...readyProject, core: { serviceGeneration: "original" } };
  for (const replacement of [
    { ...owner, core: { serviceGeneration: "replacement" } },
    { ...owner, state: { connected: false }, core: { serviceGeneration: "retired" } },
  ]) {
    const unsubscribe = vi.fn();
    const services = {
      snapshot: async () => ({ projects: [owner] }),
      onState(listener) {
        listener({
          projects: [
            {
              ...replacement,
              core: { ...replacement.core, features: { permissionFullAccess: true } },
            },
          ],
        });
        return unsubscribe;
      },
    } satisfies Partial<Props["services"]>;
    await expect(waitForProjectCapabilities(services, owner)).resolves.toBe(owner);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  }
});

it("times out without accepting capabilities from a disconnected owner", async () => {
  vi.useFakeTimers();
  try {
    const unsubscribe = vi.fn();
    const disconnected = {
      ...readyProject,
      state: { connected: false },
      core: { features: { permissionPresets: true } },
    };
    const pending = waitForProjectCapabilities(
      {
        snapshot: async () => ({ projects: [disconnected] }),
        onState: () => unsubscribe,
      },
      readyProject,
    );
    await vi.advanceTimersByTimeAsync(2999);
    expect(unsubscribe).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toBe(readyProject);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

it("adopts a ready projectless directory published after cold-start preparation", () => {
  expect(render([])).toContain("preparing");
  const recovered = render([readyProject]);
  expect(recovered).toContain('data-owner="host-projectless"');
  expect(recovered).toContain("ready");
});

it("keeps a persisted draft bound to its original project while another directory becomes ready", () => {
  const html = render(
    [readyProject, { id: "original", projectless: true, state: { connected: false } }],
    "original",
  );
  expect(html).toContain('data-owner="original"');
  expect(html).toContain("preparing");
  expect(render([readyProject], "original")).not.toContain('data-owner="host-projectless"');
});

it("does not adopt a normal project or an unconnected projectless directory", () => {
  const html = render([
    { id: "normal", state: { connected: true } },
    { id: "opening", projectless: true, state: { connected: false } },
  ]);
  expect(html).toContain('data-owner="projectless"');
  expect(html).toContain("preparing");
});
