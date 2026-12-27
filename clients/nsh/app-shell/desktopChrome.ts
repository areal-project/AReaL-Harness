import type { ShellProjectRow } from "../features/sidebar";

type DesktopEffects = {
  progress(busy: boolean): void;
  badge(count: number): void;
  attention(): void;
  refresh(): Promise<void>;
};

export function createDesktopChrome(effects: DesktopEffects) {
  let previous: Map<string, string | undefined> | undefined;
  let busy = false;
  let disposed = false;
  let lastWake: number | undefined;
  let refreshing = false;
  const unread = new Set<string>();

  function progress(next: boolean) {
    if (busy !== next) effects.progress(next);
    busy = next;
  }
  function focus() {
    if (unread.size) effects.badge(0);
    unread.clear();
  }
  function disconnect() {
    previous = undefined;
    progress(false);
    focus();
  }
  return {
    update(projects: ShellProjectRow[], focused: boolean | undefined) {
      if (disposed) return;
      if (focused) focus();
      const next = new Map<string, string | undefined>();
      let working = false;
      let alert = false;
      for (const project of projects) {
        for (const { id, activity } of project.summaries?.items ?? []) {
          const key = JSON.stringify([project.projectId, project.serviceGeneration, id]);
          next.set(key, activity);
          if (activity === "working") working = true;
          // 初次快照和切代只建立基线。空闲时 Host 省略 activity，线程消失不能算作完成。
          if (focused !== false || !previous?.has(key)) continue;
          const before = previous.get(key);
          if ((before === "working" && !activity) || (activity === "needsYou" && before !== activity)) {
            unread.add(key);
            alert = true;
          }
        }
      }
      previous = next;
      progress(working);
      const count = unread.size;
      for (const key of unread) if (!next.has(key)) unread.delete(key);
      if (alert || count !== unread.size) effects.badge(unread.size);
      if (alert) effects.attention();
    },
    focus,
    disconnect,
    async wake(count: number) {
      const before = lastWake;
      lastWake = count;
      if (disposed || !previous || refreshing || before === undefined || count <= before) return;
      refreshing = true;
      try {
        await effects.refresh();
      } catch {
        // refreshShell 已在原连接上安排恢复，不重复订阅或重放命令。
      } finally {
        refreshing = false;
      }
    },
    dispose() {
      disposed = true;
      disconnect();
    },
  };
}
