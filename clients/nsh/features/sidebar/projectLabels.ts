import { tr } from "../../shared/i18n";

export type ProjectLabelOwner = {
  id: string;
  root?: string;
  name?: string;
  title?: string;
};

const UUID_PATTERN = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

/**
 * 1:1 移植 Electron `#420` `projectLabels.ts` 项目命名与消歧算法：
 * - UUID 命名的临时目录统一展示为 `Temporary project` 并附非 UUID 父目录或 6 位短 ID；
 * - 同名项目按稳定 `id.localeCompare` 顺序依次追加非 UUID 父目录，仍冲突时追加 6 位短 ID。
 */
export function computeProjectLabels(owners: readonly ProjectLabelOwner[]): Map<string, string> {
  const names = new Map<string, string>();
  const counts = new Map<string, number>();
  const rows = owners.map(({ id, root, name: displayName, title }) => {
    const parts = String(root ?? "")
      .split(/[\\/]/)
      .filter(Boolean);
    const leaf = parts.pop() || displayName || id;
    const temporary = UUID_PATTERN.test(leaf);
    const name = temporary ? tr("Temporary project") : leaf;
    const explicitTitle = title?.trim() || undefined;
    const base = explicitTitle || name;
    counts.set(base, (counts.get(base) ?? 0) + 1);
    return { id, name, title: explicitTitle, temporary, parts };
  });

  // 各入口的排序不同，同名同父目录时按稳定身份决定谁需要短 ID。
  rows.sort((a, b) => a.id.localeCompare(b.id));

  const used = new Set<string>();
  for (const { id, name, title, temporary, parts } of rows) {
    let label = title || name;
    if ((!title && temporary) || (counts.get(label) ?? 0) > 1) {
      let parent: string | undefined;
      for (let i = parts.length - 1; i >= 0; i--) {
        if (!UUID_PATTERN.test(parts[i])) {
          parent = parts[i];
          break;
        }
      }
      label += " · " + (parent || id.slice(0, 6));
      if (used.has(label)) {
        label += " · " + id.slice(0, 6);
      }
    }
    names.set(id, label);
    used.add(label);
  }
  return names;
}

export function isTemporaryProjectLeaf(rootOrName: string | undefined): boolean {
  const parts = String(rootOrName ?? "")
    .split(/[\\/]/)
    .filter(Boolean);
  const leaf = parts.pop() ?? "";
  return UUID_PATTERN.test(leaf);
}
