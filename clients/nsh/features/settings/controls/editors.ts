import type {
  LocalDesktopResourceHook as Hook,
  WorkbenchManagedVersionRef,
  WorkbenchManagedModelRef,
  WorkbenchManageInputModelParameters,
  WorkbenchEnvironment,
  WorkbenchWorktreeSettings,
} from "../../../../gui/packages/client/generated/host-protocol";
import { record, requireValue, text } from "../crud/session";
import { copy, integer, list, object, page, type SettingsContext } from "./state";
import type { Fields } from "./wire";

export type SessionDraft = {
  baseRevision: number;
  model: WorkbenchManagedModelRef | null;
  options: {
    permissionPreset?: "ask" | "autoReview" | "fullAccess" | null;
    readOnly: boolean;
    appendInstructions: string;
    maxModelRounds: number | null;
    systemPrompt?: string | null;
    toolAllowlist?: string[] | null;
    approvalTools?: string[];
    preapprovedTools?: string[];
    interactionMode?: string;
  };
  parameters: WorkbenchManageInputModelParameters;
  skillMode: "profile" | "custom";
  selectedSkills: WorkbenchManagedVersionRef[];
};
function fromConfig(c: Fields): SessionDraft {
  integer(c.revision);
  const options = object(c.options),
    selectedSkills = list(c.selectedSkills ?? []).map((item) => {
      const { id, revision } = object(item);
      text(id);
      text(revision);
      return { id, revision };
    });
  const model = record(c.model) ? c.model : null;
  const draft = {
    baseRevision: c.revision,
    model: model ? { providerId: model.providerId, modelId: model.modelId } : null,
    options: {
      ...options,
      readOnly: options.readOnly === true || object(c.profile ?? {}).readOnly === true,
      appendInstructions: options.appendInstructions ?? "",
      maxModelRounds: options.maxModelRounds ?? null,
    },
    parameters: c.parameters ?? {},
    skillMode: selectedSkills.length ? "custom" : "profile",
    selectedSkills,
  };
  return draft as SessionDraft;
}
export function validateSessionDraft(draft: SessionDraft) {
  integer(draft.baseRevision);
  const { options, parameters, selectedSkills, model } = draft;
  if (model) {
    text(model.providerId);
    text(model.modelId);
  }
  if (options.maxModelRounds != null) integer(options.maxModelRounds, 1, 1024);
  requireValue(
    typeof options.readOnly === "boolean" && typeof options.appendInstructions === "string",
  );
  requireValue(
    options.permissionPreset == null ||
      ["ask", "autoReview", "fullAccess"].includes(options.permissionPreset),
  );
  if (parameters.temperature != null)
    requireValue(
      Number.isFinite(parameters.temperature) &&
        parameters.temperature >= 0 &&
        parameters.temperature <= 2,
    );
  if (parameters.maxOutputTokens != null) integer(parameters.maxOutputTokens, 1);
  requireValue(
    draft.skillMode === "profile" || (draft.skillMode === "custom" && selectedSkills.length > 0),
  );
  const ids = new Set<string>();
  for (const s of selectedSkills) {
    text(s.id);
    text(s.revision);
    requireValue(!ids.has(s.id));
    ids.add(s.id);
  }
}
export function createSessionController(ctx: SettingsContext, ownsTarget = () => true) {
  const p = page(ctx, "session", { dirty: false, conflict: false });
  const threadId = ctx.target.threadId;
  text(threadId);
  const projectId = p.project();
  const draft = () => copy(p.values.draft as SessionDraft);
  const swarmLocked = () => ctx.host.swarmReadOnly?.(ctx.target.projectId ?? projectId, threadId) === true;
  const locked = () => swarmLocked() || object(object(p.values.latest).profile ?? {}).readOnly === true;
  function refresh() {
    const call = p.desktop("manage", { operation: "inspect", projectId, threadId });
    const { target, host } = ctx;
    const current = () => ownsTarget() && host.connectionIdentity()?.connectionId === target.connectionId;
    return p.read(
      "inspect",
      async () => {
        if (target.serviceGeneration) {
          try {
            return await p.request(call);
          } catch (error) {
            if ((error as { code?: string })?.code !== "RESOURCE_UNAVAILABLE") throw error;
          }
        }
        // 激活会同步刷新 shell。若页面已随代际重建，由新控制器负责读取。
        requireValue(current() && host.activateProject && target.projectId);
        const active = await host.activateProject(target.projectId, current);
        requireValue(current() && active.connectionId === target.connectionId && active.serviceGeneration);
        return host.settingsRequest({ ...target, serviceGeneration: active.serviceGeneration }, call);
      },
      (raw) => {
        const inspect = object(raw),
          latest = object(inspect.configuration);
        const fresh = fromConfig(latest);
        return {
          latest,
          running: !!inspect.activeTurnId,
          profileSkills: object(latest.profile ?? {}).skills ?? [],
          draft: p.values.dirty ? draft() : fresh,
          conflict: !!p.values.dirty && draft().baseRevision !== latest.revision,
        };
      },
    );
  }
  function restore() {
    return p.restore((saved) => {
      if (!saved.draft) return {};
      const d = object(saved.draft);
      integer(d.baseRevision);
      return {
        draft: d,
        dirty: true,
        conflict: !!p.values.latest && object(p.values.latest).revision !== d.baseRevision,
      };
    });
  }
  function edit(
    changes: Partial<Omit<SessionDraft, "baseRevision" | "options">> & {
      options?: Partial<SessionDraft["options"]>;
    },
  ) {
    const old = draft();
    const next = {
      ...old,
      ...changes,
      baseRevision: old.baseRevision,
      options: { ...old.options, ...changes.options },
      parameters: { ...old.parameters, ...changes.parameters },
    };
    if (locked()) next.options.readOnly = true;
    p.local({ draft: next, dirty: true }, { draft: next });
  }
  function adoptLatest() {
    const next = fromConfig(object(p.values.latest));
    p.local({ draft: next, dirty: false, conflict: false }, {});
  }
  async function save(force = false, clear = false) {
    requireValue(!p.values.running, "Session is running");
    const d = draft();
    const latest = object(p.values.latest);
    integer(latest.revision);
    requireValue(force || d.baseRevision === latest.revision, "Revision conflict");
    if (clear) {
      requireValue(!swarmLocked(), "READ_ONLY");
      d.model = null;
      d.parameters = {};
      d.selectedSkills = [];
      d.skillMode = "profile";
      d.options = {
        ...d.options,
        readOnly: locked(),
        appendInstructions: "",
        maxModelRounds: null,
      };
    }
    if (locked()) d.options.readOnly = true;
    validateSessionDraft(d);
    const expectedRevision = force ? latest.revision : d.baseRevision;
    // inspect 还含 automaticSessionName 等只读字段。Host 合并原值，只允许回传客户端可编辑项。
    const {
      readOnly,
      appendInstructions,
      maxModelRounds,
      permissionPreset,
      interactionMode,
      systemPrompt,
      toolAllowlist,
      approvalTools,
      preapprovedTools,
    } = d.options;
    const options = {
      readOnly,
      appendInstructions,
      maxModelRounds,
      permissionPreset,
      interactionMode,
      systemPrompt: systemPrompt ?? null,
      toolAllowlist: toolAllowlist ?? null,
      approvalTools: approvalTools ?? [],
      preapprovedTools: preapprovedTools ?? [],
    };
    const parameters = clear
      ? {}
      : { temperature: null, maxOutputTokens: null, reasoningEffort: null, ...d.parameters };
    const ok = await p.write(
      "configure",
      (requestId) =>
        p.request(
          p.desktop("configure", {
            projectId,
            threadId,
            expectedRevision,
            requestId,
            options,
            parameters,
            model: d.model,
            selectedSkills: d.skillMode === "custom" ? d.selectedSkills : [],
          }),
        ),
      (raw) => {
        const result = object(raw);
        requireValue(Array.isArray(result.projects) && record(result.library));
        p.persist({});
        return { dirty: false, conflict: false, latest: null, draft: null };
      },
      "configure",
      expectedRevision,
    );
    const reloaded = await refresh();
    return ok && reloaded;
  }
  return {
    ...p.api,
    refresh,
    restore,
    edit,
    adoptLatest,
    save: () => save(),
    restoreDefaults: () => save(false, true),
    forceResubmit: () => save(true),
    reload: refresh,
    async checkReceipt() {
      const settled = await p.api.checkReceipt();
      if (settled && !p.api.snapshot().operation) {
        p.persist({});
        p.set({ dirty: false, draft: null, latest: null });
      }
      await refresh();
      return settled;
    },
  };
}

export function validateHooks(hooks: Hook[]) {
  requireValue(Array.isArray(hooks) && hooks.length <= 64);
  const names = new Set<string>();
  for (const h of hooks) {
    text(h.name);
    requireValue(!names.has(h.name) && new TextEncoder().encode(h.name).length <= 128);
    names.add(h.name);
    requireValue(["PreToolUse", "PostToolUse", "PostToolUseFailure"].includes(h.event));
    requireValue(h.matcher === "*" || /^[a-zA-Z0-9_-]{1,64}$/.test(h.matcher));
    integer(h.timeoutMs, 1);
    requireValue(
      Array.isArray(h.argv) &&
        h.argv.length > 0 &&
        h.argv.length <= 256 &&
        h.argv.every((a) => typeof a === "string" && !a.includes("\0")),
    );
  }
}
export function createHooksController(ctx: SettingsContext) {
  const p = page(ctx, "hooks", { dirty: false });
  const draft = () => copy(p.values.draft as Hook[]);
  function stage(hooks: Hook[]) {
    const expectedRevision = p.values.expectedRevision;
    text(expectedRevision);
    requireValue(hooks.length <= 64);
    p.local({ draft: hooks, dirty: true }, { draft: hooks, expectedRevision });
  }
  function status(raw: unknown, preserve: boolean) {
    const r = object(raw);
    text(r.revision);
    list(r.hooks);
    list(r.projects);
    return preserve
      ? { status: r, conflict: p.values.expectedRevision !== r.revision }
      : { status: r, expectedRevision: r.revision, draft: r.hooks, dirty: false, conflict: false };
  }
  return {
    ...p.api,
    refresh: () =>
      p.query("hooks", p.desktop("resources", { operation: "hooks" }), (r) =>
        status(r, !!p.values.dirty),
      ),
    restore: () =>
      p.restore((s) => {
        if (!s.draft) return {};
        text(s.expectedRevision);
        list(s.draft);
        return {
          draft: s.draft,
          expectedRevision: s.expectedRevision,
          dirty: true,
          conflict: !!p.values.status && object(p.values.status).revision !== s.expectedRevision,
        };
      }),
    stage,
    discard: () => p.local(status(p.values.status, false), {}),
    move(from: number, to: number) {
      const a = draft();
      integer(from, 0, a.length - 1);
      integer(to, 0, a.length - 1);
      a.splice(to, 0, ...a.splice(from, 1));
      stage(a);
    },
    save() {
      const hooks = draft(),
        expectedRevision = p.values.expectedRevision;
      text(expectedRevision);
      validateHooks(hooks);
      requireValue(!p.values.conflict);
      return p.write(
        "hooksSave",
        (commandId) =>
          p.request({...p.desktop("resources", { operation: "hooksSave", expectedRevision, hooks }), commandId}),
        (r) => {
          const next = status(r, false);
          requireValue(
            JSON.stringify(next.draft) === JSON.stringify(hooks) ||
              (list(next.draft).length === hooks.length &&
                hooks.every((h, i) => {
                  const saved = object(list(next.draft)[i]);
                  return (
                    h.name === saved.name &&
                    h.event === saved.event &&
                    h.matcher === saved.matcher &&
                    h.timeoutMs === saved.timeoutMs &&
                    JSON.stringify(h.argv) === JSON.stringify(saved.argv)
                  );
                })),
          );
          p.persist({});
          return next;
        },
        "none",
        expectedRevision,
      );
    },
    relaunch: () => p.native("relaunch", { operation: "relaunch" }),
  };
}
export function createWorktreeController(ctx: SettingsContext) {
  const p = page(ctx, "worktree", { dirty: false });
  const { sourceId } = ctx.target;
  function refresh() {
    return p.query(
      "listing",
      { method: "worktree.read", params: { operation: "worktreeList", sourceId } },
      (raw) => {
        const listing = object(raw);
        const groups = new Map<string, unknown[]>();
        for (const item of list(listing.worktrees ?? [])) {
          const id = object(item).projectId;
          text(id);
          if (!groups.has(id)) groups.set(id, []);
          groups.get(id)!.push(item);
        }
        return {
          listing,
          groups: Array.from(groups, ([projectId, worktrees]) => ({ projectId, worktrees })),
          ...(!p.values.dirty ? { defaults: listing.settings, revision: listing.revision } : {}),
        };
      },
    );
  }
  function stage(defaults: WorkbenchWorktreeSettings) {
    p.local({ defaults, dirty: true });
  }
  function environment(projectId: string, expectedRevision: number, changes: Fields) {
    text(projectId);
    integer(expectedRevision);
    return p.command(
      "worktree.command",
      { sourceId, projectId, expectedRevision, ...changes },
      (raw) => {
        const result = object(raw);
        integer(result.environmentRevision);
        list(result.environments);
        return { environment: { projectId, ...result }, editor: null };
      },
      expectedRevision,
    );
  }
  return {
    ...p.api,
    refresh,
    stage,
    discard() {
      const listing = object(p.values.listing);
      p.local({
        dirty: false,
        defaults: listing.settings,
        revision: listing.revision,
        editor: null,
      });
    },
    save() {
      const defaults = object(p.values.defaults),
        expectedRevision = p.values.revision;
      integer(defaults.keepCount, 1, 1000);
      integer(expectedRevision);
      text(defaults.branchPrefix);
      requireValue(
        /^[A-Za-z0-9_./-]{1,120}$/.test(defaults.branchPrefix) &&
          !/^[-]|\.\.|\/\/|\/$/.test(defaults.branchPrefix),
      );
      requireValue(
        defaults.worktreeRoot === "" ||
          (typeof defaults.worktreeRoot === "string" &&
            defaults.worktreeRoot.startsWith("/") &&
            !defaults.worktreeRoot.split("/").some((v) => v === ".." || v === ".")),
      );
      return p.command(
        "worktree.command",
        { ...defaults, sourceId, operation: "worktreeSettings", expectedRevision },
        (raw) => {
          integer(object(raw).keepCount, 1, 1000);
          return { dirty: false, defaults: raw, revision: expectedRevision + 1 };
        },
        expectedRevision,
      );
    },
    addProject(root: string) {
      text(root);
      requireValue(root.startsWith("/"));
      return p.write(
        "worktree.project.add",
        (commandId) => p.request({ method: "worktree.project.add", commandId, params: { root } }),
        (r) => ({ added: object(r) }),
      );
    },
    editEnvironment(
      projectId: string,
      expectedRevision: number,
      environment: WorkbenchEnvironment,
    ) {
      text(projectId);
      integer(expectedRevision);
      p.local({ editor: { projectId, expectedRevision, environment } });
    },
    saveEnvironment() {
      const editor = object(p.values.editor),
        env = editor.environment as WorkbenchEnvironment;
      text(env.name);
      text(env.id);
      requireValue(env.actions.length <= 50);
      const ids = new Set<string>();
      for (const a of env.actions) {
        text(a.id);
        text(a.name);
        requireValue(!ids.has(a.id));
        ids.add(a.id);
      }
      for (const s of [env.setup, env.cleanup, ...env.actions.map((a) => a.script)])
        requireValue(
          typeof s.default === "string" &&
            Object.values(s).every(
              (v) =>
                typeof v === "string" &&
                !v.includes("\0") &&
                new TextEncoder().encode(v).length <= 65536,
            ),
        );
      text(editor.projectId);
      integer(editor.expectedRevision);
      return environment(editor.projectId, editor.expectedRevision, {
        operation: "worktreeEnvironmentSave",
        environment: env,
      });
    },
    deleteEnvironment(
      projectId: string,
      expectedRevision: number,
      environmentId: string,
      confirmed: boolean,
    ) {
      requireValue(confirmed);
      text(environmentId);
      return environment(projectId, expectedRevision, {
        operation: "worktreeEnvironmentDelete",
        environmentId,
      });
    },
    async deleteWorktree(projectId: string, worktreeRequestId: string, confirmed: boolean) {
      requireValue(confirmed);
      text(projectId);
      text(worktreeRequestId);
      const ok = await p.write(
        "worktree.command",
        (id) =>
          p.request({
            method: "worktree.command",
            commandId: id,
            params: {
              sourceId,
              projectId,
              operation: "worktreeDelete",
              worktreeRequestId,
              requestId: id,
            },
          }),
        (raw) => {
          const result = object(raw);
          requireValue(result.requestId === worktreeRequestId && result.projectId === projectId);
          return { deletion: result };
        },
        "command",
      );
      return ok && object(p.values.deletion).deleted === true;
    },
  };
}
