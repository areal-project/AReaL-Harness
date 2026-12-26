import { UiMessageError } from "./i18n/uiMessage.js";
import { DelayedVisible, Button, Popover, PopoverContent, PopoverTrigger } from "@areal/ui-web";
import { currentErrorText } from "./errors/currentErrorText.js";
import { composerDraftStorage } from "./composerDraftStorage.js";
import { startTransition, useEffect, useRef, useState } from "react";
import { Box } from "lucide-react";
import { CloseIcon } from "./interfaceIcons.js";
import type { Action, Data } from "./services.js";
import type { ComposerCatalogData, ComposerCatalogEntry } from "./prompt-editor/ComposerCatalog.js";
import { invalidateAllHostReadCaches } from "./host-read-cache.js";

export interface ComposerSkill {
  id: string;
  revision: string;
  name: string;
  description: string;
  source: string;
}
const identity = (skill: Pick<ComposerSkill, "id" | "revision">) => `${skill.id}/${skill.revision}`;
type DefaultSkill = Pick<ComposerSkill, "id" | "revision"> &
  Partial<Pick<ComposerSkill, "name" | "description">>;
// 插件仍从 Core 授权目录获取；独立 Skill 按普通新会话将绑定的目录选取。
function defaultCatalog(
  rows: (DefaultSkill & { pluginId?: string | null })[],
  selected: DefaultSkill[] | undefined,
) {
  if (!selected) return rows;
  const active = new Map(rows.map((row) => [identity(row), row]));
  const result = rows.filter((row) => row.pluginId);
  for (const ref of selected) {
    const row = active.get(identity(ref));
    if (row && !row.pluginId) result.push(row);
    else if (ref.name) result.push(ref);
  }
  return result;
}
export async function draftSkillsAvailable(
  action: Action,
  projectId: string,
  profile: Data | undefined,
  skills: Pick<ComposerSkill, "id" | "revision">[],
  useDefaultSelection: boolean,
) {
  const active = profile
    ? await action("manage", {
        projectId,
        operation: "skills",
        agentProfile: { id: profile.id, revision: profile.revision },
      })
    : null;
  const preview = useDefaultSelection
    ? await action("resources", {
        operation: "skills",
        scope: "project",
        projectId,
        includeDefaultSelection: true,
      })
    : undefined;
  const available = defaultCatalog(
    (active?.data ?? []).filter((item: Data) => item.available),
    preview?.defaultSelection,
  );
  return skills.every((skill) =>
    available.some((item) => item.id === skill.id && item.revision === skill.revision),
  );
}

export function readComposerSkills(key: string): ComposerSkill[] {
  const raw = composerDraftStorage.getItem(`${key}:skills`) ?? "[]";
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new UiMessageError({ id: "errors.skillDraft" });
  }
  if (
    !Array.isArray(value) ||
    value.some(
      (item) =>
        typeof item?.id !== "string" ||
        typeof item?.revision !== "string" ||
        typeof item?.name !== "string",
    )
  )
    throw new UiMessageError({ id: "errors.skillDraft" });
  return value;
}
export const clearComposerSkills = (key: string) =>
  composerDraftStorage.removeItem(`${key}:skills`);
export function transferComposerSkills(from: string, to: string) {
  const value = composerDraftStorage.getItem(`${from}:skills`);
  if (value) composerDraftStorage.setItem(`${to}:skills`, value);
}
// 同一目录的连续配置失效只读最新版本。切换执行归属与手动刷新可立即读取。
export function scheduleComposerSkillsRead(
  previous: { owner: string; revision: number; started: number },
  owner: string,
  revision: number,
  read: () => void,
) {
  const start = () => {
    Object.assign(previous, { owner, revision, started: performance.now() });
    read();
  };
  const remaining =
    previous.owner === owner && previous.revision === revision
      ? 1000 - (performance.now() - previous.started)
      : 0;
  if (remaining > 0) {
    const timer = setTimeout(start, remaining);
    return () => clearTimeout(timer);
  }
  start();
  return () => {};
}
export function useComposerSkills({
  project,
  threadId,
  profile,
  draftKey,
  action,
  disabled,
  useDefaultSelection = false,
}: {
  project: Data;
  threadId?: string;
  profile?: Data;
  draftKey: string;
  action: Action;
  disabled?: boolean;
  useDefaultSelection?: boolean;
}) {
  const [selected, setSelected] = useState<ComposerSkill[]>([]);
  const [catalog, setCatalog] = useState<ComposerSkill[]>([]);
  const [sourceLabels, setSourceLabels] = useState<Map<string, string>>(() => new Map());
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [revision, setRevision] = useState(0);
  const lastRead = useRef({ owner: "", revision: 0, started: 0 });
  useEffect(() => {
    const read = () => {
      try {
        setSelected(readComposerSkills(draftKey));
      } catch (cause) {
        setError(currentErrorText(cause));
      }
    };
    const refresh = (event: Event) => {
      if ((event as CustomEvent<string>).detail === draftKey) read();
    };
    read();
    window.addEventListener("areal-draft-change", refresh);
    return () => window.removeEventListener("areal-draft-change", refresh);
  }, [draftKey]);
  useEffect(() => {
    let active = true;
    setCatalog([]);
    setSourceLabels(new Map());
    setLoading(false);
    if (!project.state?.connected || (!threadId && !profile)) return;
    const requestId = crypto.randomUUID();
    let stage: "core" | "labels" | undefined;
    let startedAt = performance.now();
    const trace = (
      outcome: "begin" | "ready" | "partial" | "failed" | "abandoned",
      rows?: number,
    ) => {
      console.info(
        `[composer-skills] ${JSON.stringify({
          requestId,
          stage,
          outcome,
          projectId: project.id,
          coreInstanceId: project.core?.instanceId,
          connectionGeneration: project.core?.connectionGeneration,
          threadId,
          profileId: profile?.id,
          profileRevision: profile?.revision,
          configurationRevision: project.configurations?.[threadId ?? ""]?.revision,
          elapsedMs: performance.now() - startedAt,
          ...(rows === undefined ? {} : { rows }),
        })}`,
      );
    };
    setLoading(true);
    const owner = JSON.stringify([
      project.id,
      project.core?.instanceId,
      project.core?.connectionGeneration,
      threadId,
      profile?.id,
      useDefaultSelection,
    ]);
    const cancel = scheduleComposerSkillsRead(lastRead.current, owner, revision, () => {
      stage = "core";
      startedAt = performance.now();
      trace("begin");
      void action("manage", {
        projectId: project.id,
        operation: "skills",
        ...(threadId
          ? { threadId }
          : { agentProfile: { id: profile!.id, revision: profile!.revision } }),
      })
        .then((result) => {
          if (!active) return;
          const rows = (result.data ?? []).filter((row: Data) => row.available);
          const show = (items: Data[]) =>
            setCatalog(
              items.map((row) => ({
                id: row.id,
                revision: row.revision,
                name: row.name ?? row.id,
                description: row.description ?? "",
                source: row.pluginId ? "插件 · " + row.pluginId : `任务配置 · ${row.id}`,
              })),
            );
          startTransition(() => {
            show(rows);
            setError("");
            setLoading(false);
          });
          trace("ready", rows.length);
          stage = "labels";
          startedAt = performance.now();
          void Promise.allSettled([
            action("resources", {
              operation: "skills",
              scope: "project",
              projectId: project.id,
              ...(useDefaultSelection ? { includeDefaultSelection: true } : {}),
            }),
            action("resources", { operation: "skills", scope: "user", projectId: project.id }),
          ]).then((sources) => {
            if (!active) return;
            const labels = new Map<string, string>();
            const projected =
              sources[0].status === "fulfilled" ? sources[0].value.defaultSelection : undefined;
            const available = useDefaultSelection ? defaultCatalog(rows, projected) : rows;
            for (const row of available) {
              if ("pluginId" in row && row.pluginId) continue;
              const scope = sources.findIndex(
                (value) =>
                  value.status === "fulfilled" &&
                  value.value.data?.some(
                    (item: Data) => item.id === row.id && item.revision === row.revision,
                  ),
              );
              if (scope >= 0)
                labels.set(identity(row), scope === 0 ? (project.name ?? "当前项目") : "个人");
            }
            startTransition(() => {
              if (useDefaultSelection && projected) show(available);
              setSourceLabels(labels);
            });
            const failures = sources.filter((value) => value.status === "rejected").length;
            trace(
              failures === sources.length ? "failed" : failures ? "partial" : "ready",
              labels.size,
            );
            stage = undefined;
          });
        })
        .catch((cause) => {
          if (!active) return;
          setError(`无法读取 Skills：${currentErrorText(cause)}`);
          setLoading(false);
          trace("failed");
          stage = undefined;
        });
    });
    return () => {
      cancel();
      active = false;
      if (stage) trace("abandoned");
    };
  }, [
    project.id,
    project.state?.connected,
    project.core?.instanceId,
    project.core?.connectionGeneration,
    threadId,
    profile?.id,
    profile?.revision,
    project.configurations?.[threadId ?? ""]?.revision,
    revision,
    useDefaultSelection,
  ]);
  const update = (next: ComposerSkill[]) => {
    composerDraftStorage.setItem(`${draftKey}:skills`, JSON.stringify(next));
    setSelected(next);
  };
  const entries: ComposerCatalogEntry[] = catalog.map((row) => {
    const skill = { ...row, source: sourceLabels.get(identity(row)) ?? row.source };
    return {
      value: `skill:${identity(skill)}`,
      label: skill.name,
      description: skill.description,
      source: skill.source,
      group: "Skills",
      icon: <Box size={16} />,
      attached: selected.some((item) => identity(item) === identity(skill)),
      run: () => {
        if (!selected.some((item) => identity(item) === identity(skill)))
          update([...selected, skill]);
      },
    };
  });
  return {
    selected,
    error,
    catalog: {
      entries,
      loading,
      error,
      refresh: () => {
        invalidateAllHostReadCaches(["skills"]);
        setRevision((value) => value + 1);
      },
    } satisfies ComposerCatalogData,
    clear: () => {
      clearComposerSkills(draftKey);
      setSelected([]);
    },
    tags: (
      <div className="composer-skill-tags">
        {selected.map((skill) => (
          <ComposerSkillTag
            key={identity(skill)}
            skill={skill}
            duplicate={selected.filter((item) => item.name === skill.name).length > 1}
            disabled={disabled}
            onRemove={() => update(selected.filter((item) => identity(item) !== identity(skill)))}
            read={() => composerSkillContent(action, project.id, threadId, [skill], profile)}
          />
        ))}
      </div>
    ),
  };
}

/** 提交前按 Core 的有界读取协议读取正文；任何失败均阻止发送，标签留在原草稿。 */
export async function composerSkillContent(
  action: Action,
  projectId: string,
  threadId: string | undefined,
  skills: ComposerSkill[],
  profile?: Data,
) {
  const blocks: string[] = [];
  for (const skill of skills) {
    try {
      const bytes: Uint8Array[] = [];
      let offset = 0;
      for (;;) {
        const page = await action("manage", {
          projectId,
          ...(threadId
            ? { threadId }
            : { agentProfile: { id: profile?.id, revision: profile?.revision } }),
          operation: "skill",
          skill: { id: skill.id, revision: skill.revision },
          resource: "SKILL.md",
          offset,
          maxBytes: 8192,
        });
        if (page.sizeBytes > 256 * 1024) throw new UiMessageError({ id: "errors.skillSize" });
        bytes.push(Uint8Array.from(atob(page.dataBase64), (char) => char.charCodeAt(0)));
        if (page.eof) break;
        if (!Number.isSafeInteger(page.nextOffset) || page.nextOffset <= offset)
          throw new UiMessageError({ id: "errors.skillPage" });
        offset = page.nextOffset;
      }
      const merged = new Uint8Array(bytes.reduce((sum, chunk) => sum + chunk.length, 0));
      let position = 0;
      for (const chunk of bytes) {
        merged.set(chunk, position);
        position += chunk.length;
      }
      blocks.push(
        `<skill name=${JSON.stringify(skill.name)} source=${JSON.stringify(skill.source)} id=${JSON.stringify(skill.id)} revision=${JSON.stringify(skill.revision)}>\n${new TextDecoder("utf-8", { fatal: true }).decode(merged)}\n</skill>`,
      );
    } catch (cause) {
      throw new UiMessageError(
        { id: "errors.skillRead" },
        {
          id: "errors.skillReadDetail",
          values: { reason: currentErrorText(cause) },
        },
      );
    }
  }
  return blocks.join("\n\n");
}

function ComposerSkillTag({
  skill,
  duplicate,
  disabled,
  onRemove,
  read,
}: {
  skill: ComposerSkill;
  duplicate: boolean;
  disabled?: boolean;
  onRemove: () => void;
  read: () => Promise<string>;
}) {
  const [content, setContent] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  return (
    <span className="composer-skill-tag">
      <Popover
        onOpenChange={(open) => {
          if (!open) return;
          setContent(null);
          setError("");
          setLoading(true);
          void read()
            .then(setContent)
            .catch((cause) => setError(currentErrorText(cause)))
            .finally(() => setLoading(false));
        }}
      >
        <PopoverTrigger
          disabled={disabled}
          aria-label={`查看技能 ${skill.name} ${skill.source}`}
          render={
            <Button
              type="button"
              variant="inline-link"
              size="none"
              align="start"
              className="gap-1"
            />
          }
        >
          <Box size={14} />
          {skill.name}
          {duplicate && <small>{skill.source}</small>}
        </PopoverTrigger>
        <PopoverContent side="top" variant="flush" aria-label={`技能 ${skill.name}`}>
          <div className="composer-skill-preview flex flex-col gap-field overflow-y-auto p-2.5">
            <strong>{skill.name}</strong>
            <small>{skill.source}</small>
            <p>{skill.description}</p>
            {loading ? (
              <DelayedVisible active>
                <p>正在读取内容…</p>
              </DelayedVisible>
            ) : error ? (
              <p role="alert">{error}</p>
            ) : (
              <pre>{content}</pre>
            )}
          </div>
        </PopoverContent>
      </Popover>
      <Button
        variant="ghost"
        size="icon-sm"
        type="button"
        disabled={disabled}
        aria-label={`移除技能 ${skill.name} ${skill.source}`}
        onClick={onRemove}
      >
        <CloseIcon size={12} />
      </Button>
    </span>
  );
}
