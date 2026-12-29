import type { ShellHostAdapter } from "../../chat/types";
import type {
  LocalDesktopResourceParams,
  LocalDesktopResourceResult,
  WorkbenchManagedSkillResult,
  WorkbenchManagedSkillsResult,
  WorkbenchManagedPluginsResult,
  WorkbenchManageReadParams,
} from "../../../../client-ts/generated/host-protocol";
import { decodeBase64Chunks, encodeBase64Bytes } from "../../chat/chatFormat";
import {
  CrudSession,
  notDispatchedError,
  record,
  requireValue,
  revision,
  safeObject,
  sha256Hex,
  text,
  type SettingsTarget,
} from "./session";
import { blocked } from "./plugins";

type Scope = "user" | "project";
type List = Extract<LocalDesktopResourceResult, { data: unknown[] }>;
type SkillWrite = Extract<LocalDesktopResourceParams, { operation: "skillSave" | "skillToggle" }>;
type ReaderContext =
  | { threadId: string; agentProfile?: never }
  | { agentProfile: { id: string; revision: string }; threadId?: never };
export type SkillRow = {
  scope: Scope | "task" | "plugin";
  id: string;
  name: string;
  description?: string;
  revision?: string;
  enabled: boolean;
  overridden?: boolean;
  error?: string;
  projectId?: string;
  pluginId?: string;
  digest?: string;
};
export const standaloneCapabilities = {
  create: true,
  toggle: true,
  edit: false,
  remove: false,
} as const;
export function skillRows(
  input: {
    user?: List;
    project?: List;
    plugins?: WorkbenchManagedPluginsResult;
    task?: WorkbenchManagedSkillsResult;
    projectId?: string;
  },
  query = "",
) {
  const rows: SkillRow[] = [];
  for (const list of [input.user, input.project]) {
    for (const r of list?.data ?? [])
      rows.push({
        ...r,
        projectId: r.scope === "project" ? input.projectId : undefined,
        ...("error" in r && {
          error: /escapes/.test(r.error) ? "Skill path leaves its trusted directory" : r.error,
        }),
      });
  }
  for (const p of input.plugins?.data ?? [])
    if (p.installed && p.installedDigest)
      for (const s of p.installedSkills ?? []) {
        rows.push({
          scope: "plugin",
          id: s.id,
          name: s.name,
          description: s.description,
          revision: s.revision,
          pluginId: p.id,
          projectId: input.projectId,
          digest: p.installedDigest,
          enabled: p.enabled && !blocked(p) && !p.componentChoices?.disabledSkills?.includes(s.id),
        });
      }
  for (const s of input.task?.data ?? [])
    rows.push({
      scope: "task",
      id: s.id,
      name: s.name,
      description: s.description,
      revision: s.revision,
      projectId: input.projectId,
      enabled: s.available,
    });
  return rows.filter((r) =>
    [r.name, r.id, r.description, r.pluginId]
      .join(" ")
      .toLowerCase()
      .includes(query.trim().toLowerCase()),
  );
}
function validateId(id: string) {
  requireValue(
    /^[a-zA-Z0-9_:-][a-zA-Z0-9_.:-]{0,127}$/.test(id) &&
      !["__proto__", "constructor", "prototype"].includes(id),
    "Invalid skill ID",
  );
}
function relative(resource: string) {
  text(resource);
  requireValue(
    !/[:\\]/.test(resource) && resource.split("/").every((s) => s && s !== ".." && s !== "."),
    "Use a relative skill resource",
  );
}
export class SkillsController extends CrudSession {
  private knownIds = new Map<string, Set<string>>();

  constructor(
    host: ShellHostAdapter,
    target: SettingsTarget,
    private observeList?: (scope: Scope | "managed", read: Promise<unknown>) => void,
  ) {
    super(host, target, "skills");
  }
  private scopeKey(scope: Scope) {
    return scope === "project" ? `project:${this.project()}` : "user";
  }
  private resourceOwner(scope: Scope) {
    requireValue(scope === "project" || scope === "user");
    return scope === "project"
      ? ({ scope, projectId: this.project() } as const)
      : ({ scope, ...(this.target.projectId && { projectId: this.target.projectId }) } as const);
  }
  list(scope: Scope) {
    const read = this.readList(scope);
    this.observeList?.(scope, read);
    return read;
  }
  private async readList(scope: Scope) {
    const r = await this.desktop("resources", {
      operation: "skills",
      ...(scope === "project" ? {includeDefaultSelection:true} : {}),
      ...this.resourceOwner(scope),
    } satisfies LocalDesktopResourceParams);
    requireValue(
      record(r) &&
        Array.isArray(r.data) &&
        r.data.every((s) => record(s) && s.scope === scope && typeof s.id === "string"),
    );
    revision(r.revision);
    this.knownIds.set(
      this.scopeKey(scope),
      new Set(
        r.data
          .filter((s): s is { id: string } => record(s) && typeof s.id === "string")
          .map((s) => s.id),
      ),
    );
    return r as List;
  }
  async body(scope: Scope, id: string) {
    validateId(id);
    const r = await this.desktop("resources", {
      operation: "skillRead",
      id,
      ...this.resourceOwner(scope),
    } satisfies LocalDesktopResourceParams);
    requireValue(
      record(r) && typeof r.content === "string" && r.truncated === false,
      "Incomplete skill content",
    );
    return r.content;
  }
  async save(
    scope: Scope,
    expectedRevision: number,
    draft: { id: string; name?: string; description?: string; content: string },
  ) {
    safeObject(draft);
    validateId(draft.id);
    text(draft.content);
    requireValue(draft.id !== "openai-skill-creator");
    const bytes = (s: string) => new TextEncoder().encode(s).length;
    requireValue(
      bytes(draft.content) <= 128 * 1024 &&
        bytes(draft.name ?? "") <= 256 &&
        (draft.description?.length ?? 0) <= 2048,
      "Skill exceeds size limit",
    );
    const key = this.scopeKey(scope);
    if (this.knownIds.get(key)?.has(draft.id)) {
      throw notDispatchedError(`Skill "${draft.id}" already exists in ${scope} scope.`);
    }
    const res = await this.change({
      ...draft,
      operation: "skillSave",
      expectedRevision,
      ...this.resourceOwner(scope),
    });
    const set = this.knownIds.get(key);
    if (set) set.add(draft.id);
    return res;
  }
  toggle(scope: Scope, expectedRevision: number, id: string, enabled: boolean) {
    requireValue(typeof enabled === "boolean");
    return this.change({
      id,
      enabled,
      operation: "skillToggle",
      expectedRevision,
      ...this.resourceOwner(scope),
    });
  }
  private change(request: SkillWrite) {
    validateId(request.id);
    revision(request.expectedRevision);
    const reconcile =
      request.operation === "skillToggle"
        ? {
            kind: "skillToggle" as const,
            scope: request.scope,
            skillId: request.id,
            expectedRevision: request.expectedRevision,
            targetEnabled: request.enabled,
          }
        : {
            kind: "skillSave" as const,
            scope: request.scope,
            skillId: request.id,
            expectedRevision: request.expectedRevision,
            bodySha256: sha256Hex(request.content.trim()),
            // 与 Host metadata 一致，名称去首尾空白后回退到 ID，描述保留原始空白。
            nameSha256: sha256Hex(request.name?.trim() || request.id),
            descriptionSha256: sha256Hex(request.description ?? ""),
          };
    return this.guarded(
      "resources",
      request.operation,
      async (requestId) => {
        const r = await this.desktop("resources", {...request,requestId});
        requireValue(
          record(r) &&
            r.revision === request.expectedRevision + 1 &&
            (r.warning === null || typeof r.warning === "string"),
          "Unconfirmed skill change",
        );
        return { revision: r.revision, warning: r.warning };
      },
      undefined,
      undefined,
      reconcile,
    );
  }
  private context(context: ReaderContext) {
    safeObject(context);
    if (context.threadId !== undefined) {
      text(context.threadId);
      requireValue(!context.agentProfile);
      return { threadId: context.threadId };
    }
    text(context.agentProfile?.id);
    text(context.agentProfile?.revision);
    return {
      agentProfile: { id: context.agentProfile.id, revision: context.agentProfile.revision },
    };
  }
  managed(context: ReaderContext) {
    const read = this.read<WorkbenchManagedSkillsResult>("manage.read", {
      ...this.context(context),
      operation: "skills",
      projectId: this.project(),
    } satisfies WorkbenchManageReadParams);
    this.observeList?.("managed", read);
    return read;
  }
  async page(
    context: ReaderContext,
    skill: { id: string; revision: string },
    resource = "SKILL.md",
    offset = 0,
    maxBytes = 8192,
  ) {
    relative(resource);
    revision(offset);
    revision(maxBytes);
    text(skill.id);
    text(skill.revision);
    requireValue(maxBytes > 0 && maxBytes <= 8192);
    const page = await this.read<WorkbenchManagedSkillResult>("manage.read", {
      ...this.context(context),
      operation: "skill",
      skill: { id: skill.id, revision: skill.revision },
      projectId: this.project(),
      resource,
      offset,
      maxBytes,
    } satisfies WorkbenchManageReadParams);
    revision(page.sizeBytes);
    revision(page.nextOffset);
    requireValue(
      page.id === skill.id &&
        page.revision === skill.revision &&
        page.resource === resource &&
        page.sizeBytes <= 256 * 1024 &&
        page.nextOffset <= page.sizeBytes &&
        page.eof === (page.nextOffset === page.sizeBytes) &&
        (page.nextOffset > offset || page.eof) &&
        typeof page.dataBase64 === "string",
      "Invalid skill page",
    );
    requireValue(page.dataBase64.length <= Math.ceil(maxBytes / 3) * 4);
    const bytes = decodeBase64Chunks([page.dataBase64]);
    requireValue(
      encodeBase64Bytes(bytes) === page.dataBase64 &&
        bytes.length <= maxBytes &&
        bytes.length + offset === page.nextOffset,
      "Invalid skill offsets",
    );
    return { page, bytes };
  }
  async readFile(
    context: ReaderContext,
    skill: { id: string; revision: string },
    resource = "SKILL.md",
  ) {
    // 每页请求锁定同一连接、配置和资源修订，避免把切换后的内容拼进旧文件。
    const connectionId = this.connection().connectionId;
    const owner = this.context(context);
    const reference = { id: skill.id, revision: skill.revision };
    let offset = 0,
      body: Uint8Array | undefined;
    for (;;) {
      const { page, bytes } = await this.page(owner, reference, resource, offset);
      requireValue(this.connection().connectionId === connectionId, "Skill connection changed");
      body ??= new Uint8Array(page.sizeBytes);
      requireValue(body.length === page.sizeBytes);
      body.set(bytes, offset);
      if (page.eof) return body;
      offset = page.nextOffset;
    }
  }
  async binding(row: SkillRow, source: string, message: string) {
    safeObject(row);
    row = { ...row };
    text(row.id);
    text(row.name);
    requireValue(
      row.enabled === true &&
        !row.error &&
        !row.overridden &&
        row.description !== undefined &&
        (row.scope === "user" || (!!row.projectId && row.projectId === this.target.projectId)),
      "Skill unavailable",
    );
    text(row.revision);
    text(source);
    text(message);
    if (row.scope === "plugin") {
      text(row.pluginId);
      text(row.digest);
      const connectionId = this.connection().connectionId;
      const owner = await this.read<WorkbenchManagedPluginsResult["data"][number]>("manage.read", {
        operation: "plugin",
        projectId: this.project(),
        id: row.pluginId,
      });
      requireValue(
        owner.id === row.pluginId &&
          owner.installed &&
          owner.enabled &&
          !blocked(owner) &&
          owner.installedDigest === row.digest &&
          !owner.componentChoices?.disabledSkills?.includes(row.id) &&
          owner.installedSkills?.some((s) => s.id === row.id && s.revision === row.revision),
        "Plugin changed",
      );
      const ready = await this.desktop("manage", {
        operation: "pluginReadiness",
        projectId: this.project(),
        id: row.pluginId,
        expectedDigest: row.digest,
      });
      requireValue(
        this.connection().connectionId === connectionId &&
          record(ready) &&
          ready.available === true,
        "Plugin tools unavailable",
      );
    }
    return {
      ...((row.scope === "user" || row.scope === "project") && {
        standalone: { projectId: row.projectId },
      }),
      text: message,
      skill: {
        id: row.id,
        revision: row.revision,
        name: row.name,
        description: row.description,
        source,
      },
    };
  }
}
