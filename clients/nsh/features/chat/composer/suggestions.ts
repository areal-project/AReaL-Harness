import { cleanup, effect, keymap, signal, untracked } from "nsh";
import type { ShellHostAdapter } from "../types";
import { candidates, catalogEntries, loadEntries, searchFiles, type Candidate, type Project, triggerAt } from "./catalog";

type Trigger = ReturnType<typeof triggerAt>;

export function composerSuggestions(options: {
  trigger: () => Trigger;
  menuOpen?: () => boolean;
  target: () => { host: ShellHostAdapter; project: Project; threadId?: string } | undefined;
  threads: () => { threadId: string; title: string }[];
  focused: () => boolean;
  accept: (item: Candidate) => void;
  dismiss: () => void;
}) {
  const base = signal<Candidate[]>([]);
  const files = signal<Candidate[]>([]);
  const truncated = signal(false);
  const catalogErrors = signal<string[]>([]);
  const fileError = signal("");
  const noFiles = signal(false);
  const loadingCatalog = signal(false);
  const loadingFiles = signal(false);
  const index = signal(0);
  let scope = "";
  let query: string | undefined;
  let catalogEpoch = 0;
  let fileEpoch = 0;
  const reset = () => {
    scope = "";
    query = undefined;
    catalogEpoch++;
    fileEpoch++;
  };
  cleanup(reset);

  function refresh(trigger: Trigger, target: ReturnType<typeof options.target>) {
    if (!trigger || !target) {
      reset();
      return;
    }
    const { host, project, threadId } = target;
    const owner = JSON.stringify([host.connectionIdentity?.(), project, threadId, trigger.symbol]);
    if (scope !== owner) {
      scope = owner;
      query = undefined;
      const seq = ++catalogEpoch;
      const threads = options.threads();
      base.set(catalogEntries(undefined, undefined, threads, threadId));
      catalogErrors.set([]);
      loadingCatalog.set(Boolean(host.workbenchRead));
      if (host.workbenchRead) {
        void loadEntries(host, project, threads, threadId, trigger.symbol).then(result => {
          if (seq !== catalogEpoch) return;
          base.set(result.entries);
          catalogErrors.set(result.errors);
        }).catch(() => {
          if (seq === catalogEpoch) catalogErrors.set(["catalog-unavailable"]);
        }).finally(() => {
          if (seq === catalogEpoch) loadingCatalog.set(false);
        });
      }
    }
    const next = trigger.symbol === "@" ? trigger.query : undefined;
    if (next === query && query !== undefined) return;
    query = next;
    const seq = ++fileEpoch;
    files.set([]);
    fileError.set("");
    noFiles.set(false);
    truncated.set(false);
    loadingFiles.set(false);
    if (next === undefined || !host.workbenchRead) return;
    loadingFiles.set(true);
    void searchFiles(host, project, next).then(result => {
      if (seq !== fileEpoch) return;
      files.set(result.entries);
      noFiles.set(Boolean(next) && !result.entries.length && !result.truncated);
      truncated.set(result.truncated);
    }).catch(error => {
      if (seq === fileEpoch) fileError.set(error instanceof Error ? error.message : "files-unavailable");
    }).finally(() => {
      if (seq === fileEpoch) loadingFiles.set(false);
    });
  }

  // 功能菜单复用斜杠目录，键盘绑定只属于输入框内真实存在的触发符。
  const catalogTrigger = () => options.menuOpen?.() ? triggerAt("/", 1) : options.trigger();
  effect(() => {
    const trigger = catalogTrigger();
    const target = options.target();
    untracked(() => refresh(trigger, target));
  });
  const items = () => candidates(catalogTrigger(), [...files(), ...base()]);
  function press(key: string) {
    if (!options.trigger()) return false;
    if (key === "Escape") {
      options.dismiss();
      return true;
    }
    const rows = items();
    if (key === "Enter" || key === "Tab") {
      const row = rows[Math.min(index(), rows.length - 1)];
      if (row) options.accept(row);
      return true;
    }
    if (key !== "ArrowUp" && key !== "ArrowDown") return false;
    if (rows.length) index.set((index() + (key === "ArrowUp" ? -1 : 1) + rows.length) % rows.length);
    return true;
  }
  // 原生输入框会先消费箭头和 Tab。仅在候选打开且输入框持有焦点时接管这些键。
  effect(() => {
    if (!options.focused() || !options.trigger()) return;
    for (const [binding, key] of [["up", "ArrowUp"], ["down", "ArrowDown"], ["tab", "Tab"], ["enter", "Enter"], ["escape", "Escape"]]) {
      keymap.bind(binding, () => press(key), { when: "always", forFocus: true });
    }
  });
  return {
    items, index, press, truncated, noFiles,
    errors: () => [...new Set([...catalogErrors(), fileError()].filter(Boolean))],
    loading: () => loadingCatalog() || loadingFiles(),
    retry() {
      reset();
      refresh(catalogTrigger(), options.target());
    },
  };
}
