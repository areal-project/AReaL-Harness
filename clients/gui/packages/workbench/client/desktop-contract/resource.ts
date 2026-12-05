import { resourceRef } from "@areal/workbench/desktop-contract/shared";
export type Fields = Record<string, unknown>;
export type ResourceState = { revision: number; skills: Record<string, Record<string, boolean>> };
export type AvailableSkill = {
  id: string;
  scope: string;
  managed: boolean;
  enabled: boolean;
  root: string;
  name: string;
  description: string;
  revision: string;
  error?: undefined;
};
export type Skill =
  | AvailableSkill
  | {
      id: string;
      scope: string;
      managed: boolean;
      enabled: false;
      name: string;
      root?: string;
      error: string;
    };
export type DeployedSkill = {
  id: string;
  revision: string;
  root: string;
  metadata: { name: string; description: string };
};
export type PluginConnection = Fields & {
  pluginId: string;
  installedDigest: string;
  trusted: boolean;
  state: string;
};
export function record(value: unknown): value is Fields {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}
export function resources(value: unknown): ResourceState {
  if (
    !record(value) ||
    typeof value.revision !== "number" ||
    !Number.isSafeInteger(value.revision) ||
    value.revision < 0 ||
    !record(value.skills)
  )
    throw new Error("资源配置记录无效");
  const skills = Object.fromEntries(
    Object.entries(value.skills).map(([scope, entries]) => {
      if (!record(entries)) throw new Error("技能启用记录无效");
      return [
        scope,
        Object.fromEntries(
          Object.entries(entries).map(([id, enabled]) => {
            if (typeof enabled !== "boolean") throw new Error("技能启用记录无效");
            return [id, enabled];
          }),
        ),
      ];
    }),
  );
  return { revision: value.revision, skills };
}
export function deployedSkills(value: unknown): DeployedSkill[] {
  if (!Array.isArray(value)) throw new Error("技能部署记录无效");
  return value.map((item) => {
    if (
      !record(item) ||
      typeof item.id !== "string" ||
      typeof item.revision !== "string" ||
      typeof item.root !== "string" ||
      !record(item.metadata) ||
      typeof item.metadata.name !== "string" ||
      typeof item.metadata.description !== "string"
    )
      throw new Error("技能部署记录无效");
    return {
      id: item.id,
      revision: item.revision,
      root: item.root,
      metadata: { name: item.metadata.name, description: item.metadata.description },
    };
  });
}
export function deployment(value: unknown) {
  if (!record(value) || !Array.isArray(value.profiles) || !value.profiles.length)
    throw new Error("桌面资源配置无效");
  const profiles = value.profiles.map((item) => {
    if (!record(item) || typeof item.id !== "string" || typeof item.revision !== "string")
      throw new Error("桌面任务配置无效");
    return { ...item, id: item.id, revision: item.revision };
  });
  return { ...value, profiles };
}
export function pluginConnections(value: unknown): { data: PluginConnection[] } {
  if (!record(value) || !Array.isArray(value.data)) throw new Error("Core 插件连接目录无效");
  const data = value.data.map((item) => {
    if (
      !record(item) ||
      typeof item.pluginId !== "string" ||
      typeof item.installedDigest !== "string" ||
      typeof item.trusted !== "boolean" ||
      typeof item.state !== "string"
    )
      throw new Error("Core 插件连接记录无效");
    return {
      ...item,
      pluginId: item.pluginId,
      installedDigest: item.installedDigest,
      trusted: item.trusted,
      state: item.state,
    };
  });
  return { data };
}
export function availableSkills(value: unknown) {
  if (!record(value) || !Array.isArray(value.data)) throw new Error("Core 技能目录无效");
  const data = value.data.map((item) => {
    if (
      !record(item) ||
      typeof item.id !== "string" ||
      typeof item.revision !== "string" ||
      typeof item.available !== "boolean"
    )
      throw new Error("Core 技能记录无效");
    return { ...item, id: item.id, revision: item.revision, available: item.available };
  });
  return { data };
}

export type Scope = { scope: "user"; projectId?: string } | { scope: "project"; projectId: string };
export type Hook = {
  name: string;
  event: "PreToolUse" | "PostToolUse" | "PostToolUseFailure";
  matcher: string;
  argv: string[];
  timeoutMs: number;
};
export type ResourceRequest =
  | { operation: "hooks" }
  | { operation: "hooksSave"; expectedRevision: string; hooks: Hook[] }
  | { operation: "builtinSkill"; id: "openai-skill-creator" }
  | { scope: "project"; projectId: string; operation: "skills"; includeDefaultSelection: boolean }
  | (Scope &
      (
        | { operation: "skills" }
        | { operation: "skillRead"; id: string }
        | { operation: "skillToggle"; id: string; enabled: boolean; expectedRevision: number }
        | {
            operation: "skillSave";
            id: string;
            name?: string | null;
            description?: string | null;
            content: string;
            expectedRevision: number;
          }
      ));
export type HooksStatus = {
  path: string;
  external: boolean;
  revision: string;
  hooks: Hook[];
  projects: Array<{ projectId: string; root: string; connected: boolean; applied: boolean }>;
};
export type BuiltinSkill = {
  skill: { id: string; revision: string; name: string; description: string };
  provenance: { upstream: string; revision: string; contentDigest: string };
};
export type DefaultSkill = { id: string; revision: string; name?: string; description?: string };
export type SkillsStatus = {
  revision: number;
  data: Array<Skill & { overridden: boolean }>;
  customDeployment: boolean;
  defaultSelection?: DefaultSkill[];
};
export type ResourceSaved = { revision: number; warning: string | null };
export type Request<N extends string> = N extends "resources" ? ResourceRequest : never;
export type Response<N extends string, P> = N extends "resources"
  ? P extends { operation: "hooks" | "hooksSave" }
    ? HooksStatus
    : P extends { operation: "builtinSkill" }
      ? BuiltinSkill
      : P extends { operation: "skills" }
        ? SkillsStatus
        : P extends { operation: "skillRead" }
          ? { content: string; truncated: boolean }
          : P extends { operation: "skillToggle" | "skillSave" }
            ? ResourceSaved
            : never
  : never;
function text(value: unknown): value is string {
  return typeof value === "string";
}
function integer(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
export function hook(value: unknown): value is Hook {
  return (
    record(value) &&
    text(value.name) &&
    ["PreToolUse", "PostToolUse", "PostToolUseFailure"].some((entry) => entry === value.event) &&
    text(value.matcher) &&
    strings(value.argv) &&
    integer(value.timeoutMs)
  );
}
export function isRequest<N extends string>(name: N, value: unknown): value is Request<N> {
  if (name !== "resources" || !record(value)) return false;
  if (value.operation === "hooks") return true;
  if (value.operation === "hooksSave")
    return text(value.expectedRevision) && Array.isArray(value.hooks) && value.hooks.every(hook);
  if (value.operation === "builtinSkill")
    return (
      value.id === "openai-skill-creator" &&
      Object.keys(value).every((key) => ["operation", "id"].includes(key))
    );
  if (
    !(value.scope === "user" || value.scope === "project") ||
    (value.projectId !== undefined && !text(value.projectId)) ||
    (value.scope === "project" && !text(value.projectId))
  )
    return false;
  if (value.operation === "skills")
    return (
      value.includeDefaultSelection === undefined ||
      (value.scope === "project" && typeof value.includeDefaultSelection === "boolean")
    );
  if (!text(value.id)) return false;
  if (value.operation === "skillRead") return true;
  if (!integer(value.expectedRevision)) return false;
  if (value.operation === "skillToggle") return typeof value.enabled === "boolean";
  return (
    value.operation === "skillSave" &&
    text(value.content) &&
    (value.name == null || text(value.name)) &&
    (value.description == null || text(value.description))
  );
}
export function builtin(value: unknown): value is BuiltinSkill {
  return (
    record(value) &&
    record(value.skill) &&
    ["id", "revision", "name", "description"].every((k) =>
      text(value.skill && record(value.skill) ? value.skill[k] : undefined),
    ) &&
    record(value.provenance) &&
    ["upstream", "revision", "contentDigest"].every(
      (k) => record(value.provenance) && text(value.provenance[k]),
    )
  );
}
function skill(value: unknown): value is Skill {
  return (
    record(value) &&
    text(value.id) &&
    text(value.scope) &&
    typeof value.managed === "boolean" &&
    typeof value.enabled === "boolean" &&
    text(value.name) &&
    (value.error === undefined
      ? text(value.root) && text(value.description) && text(value.revision)
      : text(value.error) &&
        value.enabled === false &&
        (value.root === undefined || text(value.root)))
  );
}
function saved(value: unknown): value is ResourceSaved {
  return (
    record(value) && integer(value.revision) && (value.warning === null || text(value.warning))
  );
}
export function isResponse<N extends string, P>(
  name: N,
  request: P,
  value: unknown,
): value is Response<N, P> {
  if (name !== "resources" || !record(request) || !record(value)) return false;
  if (request.operation === "hooks" || request.operation === "hooksSave")
    return (
      text(value.path) &&
      typeof value.external === "boolean" &&
      text(value.revision) &&
      Array.isArray(value.hooks) &&
      value.hooks.every(hook) &&
      (request.operation !== "hooksSave" || sameHooks(value.hooks, readHooks(request.hooks))) &&
      Array.isArray(value.projects) &&
      value.projects.every(
        (item) =>
          record(item) &&
          text(item.projectId) &&
          text(item.root) &&
          typeof item.connected === "boolean" &&
          typeof item.applied === "boolean",
      )
    );
  if (request.operation === "builtinSkill") return builtin(value);
  if (request.operation === "skills")
    return (
      integer(value.revision) &&
      Array.isArray(value.data) &&
      value.data.every(
        (item) => record(item) && typeof item.overridden === "boolean" && skill(item),
      ) &&
      typeof value.customDeployment === "boolean" &&
      (value.defaultSelection === undefined ||
        (Array.isArray(value.defaultSelection) &&
          value.defaultSelection.every(
            (item) =>
              record(item) &&
              resourceRef(item) &&
              (item.name === undefined || text(item.name)) &&
              (item.description === undefined || text(item.description)),
          )))
    );
  if (request.operation === "skillRead")
    return text(value.content) && typeof value.truncated === "boolean";
  return (
    ["skillSave", "skillToggle"].some((entry) => entry === request.operation) &&
    saved(value) &&
    integer(request.expectedRevision) &&
    value.revision === request.expectedRevision + 1
  );
}
function sameHooks(actual: Hook[], expected: Hook[]) {
  return (
    actual.length === expected.length &&
    actual.every((entry, index) => {
      const other = expected[index];
      return (
        entry.name === other.name &&
        entry.event === other.event &&
        entry.matcher === other.matcher &&
        entry.timeoutMs === other.timeoutMs &&
        entry.argv.length === other.argv.length &&
        entry.argv.every((argument, position) => argument === other.argv[position])
      );
    })
  );
}
export function readHooks(value: unknown): Hook[] {
  if (!Array.isArray(value) || !value.every(hook)) throw new Error("钩子配置结构无效");
  return value;
}
