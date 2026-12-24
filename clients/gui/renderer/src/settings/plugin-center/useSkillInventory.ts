import { useCallback, useEffect, useRef, useState } from "react";
import { projectUserState } from "../../state/userStates.js";
import type { Action, Data } from "../../services.js";
import type { CenterSkill } from "../PluginSkillsPage.js";

// 两个入口及换页前尚未完成的请求共用配额，给同一连接上的其他查询留出空间。
const maxConcurrency = 4;
const workers = Array.from({ length: maxConcurrency }, () => Promise.resolve());

type Source = { value: string; label: string; root?: string };
type Inventory = { items: CenterSkill[]; failure?: { cause: unknown } };
const sourceKey = ({ value, root }: Source) => JSON.stringify([value, root]);

export function useSkillInventory(
  action: Action,
  sources: Source[],
  project: Data | undefined,
  scopeId: string,
  visible: boolean,
) {
  const [inventory, setInventory] = useState(new Map<string, Inventory>());
  const [loading, setLoading] = useState(true);
  const generation = useRef(0);
  const activeId = project?.id;
  const ready = projectUserState(project).canAct;
  const triedReady = useRef(false);
  const latest = useRef({ sources, scopeId, ready, visible });
  latest.current = { sources, scopeId, ready, visible };
  const sourceIds = JSON.stringify(sources.map(sourceKey));
  const refresh = useCallback(
    async (only?: string) => {
      if (!latest.current.visible) return;
      const version = ++generation.current;
      setLoading(true);
      const { sources, scopeId } = latest.current;
      triedReady.current = latest.current.ready;
      const priority = ["user", activeId, scopeId];
      const rank = (source: Source) =>
        priority.includes(source.value) ? priority.indexOf(source.value) : priority.length;
      const queue = sources
        .filter((source) => !only || only === source.value)
        .sort((a, b) => rank(a) - rank(b));
      const updates = new Map<string, Inventory>();
      const read = async () => {
        while (version === generation.current) {
          const source = queue.shift();
          if (!source) return;
          const owner =
            source.value === "user"
              ? { scope: "user" as const }
              : { scope: "project" as const, projectId: source.value };
          try {
            const result = await action("resources", { operation: "skills", ...owner });
            updates.set(sourceKey(source), {
              items: (result.data ?? []).map((item) => ({
                ...item,
                ...owner,
                key: owner.scope + ":" + source.value + ":" + item.id,
                sourceLabel: source.label,
                catalogRevision: result.revision,
              })),
            });
          } catch (cause) {
            updates.set(sourceKey(source), {
              items: [],
              failure: { cause },
            });
          }
        }
      };
      await Promise.all(workers.map((worker, index) => (workers[index] = worker.then(read))));
      if (version !== generation.current) return;
      setInventory((previous) => {
        const next = new Map<string, Inventory>();
        for (const source of sources) {
          const key = sourceKey(source);
          const update = updates.get(key);
          const known = previous.get(key);
          if (update?.failure && known) next.set(key, { ...known, failure: update.failure });
          else if (update) next.set(key, update);
          else if (known) next.set(key, known);
        }
        return next;
      });
      setLoading(false);
    },
    [action, sourceIds, activeId],
  );
  useEffect(() => {
    if (!visible) return;
    void refresh();
    const changed = () => void refresh();
    window.addEventListener("areal-plugins-changed", changed);
    return () => {
      generation.current++;
      window.removeEventListener("areal-plugins-changed", changed);
    };
  }, [refresh, visible]);
  const active = sources.find((source) => source.value === activeId);
  const activeFailed = active && inventory.get(sourceKey(active))?.failure;
  // 每次重新就绪只补读失败的当前项目，失败本身不会触发下一轮。
  useEffect(() => {
    if (!ready) triedReady.current = false;
    else if (activeFailed && !loading && !triedReady.current) void refresh(activeId);
  }, [loading, ready, activeFailed, activeId, refresh]);
  const entries = sources.map((source) => ({ source, ...inventory.get(sourceKey(source)) }));
  return {
    refresh,
    loading,
    items: entries.flatMap(({ items, source }) =>
      (items ?? []).map((item) => ({ ...item, sourceLabel: source.label })),
    ),
    failures: entries.flatMap(({ source, failure }) =>
      failure ? [{ ...source, cause: failure.cause }] : [],
    ),
  };
}
