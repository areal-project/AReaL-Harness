import type { Translate } from "./i18n/IntlProvider.js";
import type { Data, Snapshot } from "./services.js";

export function projectLabels(
  owners: readonly Data[],
  t: Translate,
  titles?: NonNullable<Snapshot["library"]>["projects"],
) {
  const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
  const names = new Map<string, string>();
  const counts = new Map<string, number>();
  const rows = owners.map(({ id, root, name: displayName }) => {
    const parts = String(root ?? "")
      .split(/[\\/]/)
      .filter(Boolean);
    const leaf = parts.pop() || displayName || id;
    const temporary = uuid.test(leaf);
    const name = temporary ? t("common.navigation.temporaryProject") : leaf;
    const title = titles?.[id]?.title;
    counts.set(title || name, (counts.get(title || name) ?? 0) + 1);
    return { id, name, title, temporary, parts };
  });
  // 各入口的排序不同，同名同父目录时按稳定身份决定谁需要短 ID。
  rows.sort((a, b) => a.id.localeCompare(b.id));
  const used = new Set<string>();
  for (const { id, name, title, temporary, parts } of rows) {
    let label = title || name;
    if ((!title && temporary) || counts.get(label)! > 1) {
      const parent = parts.findLast((part) => !uuid.test(part));
      label += " · " + (parent || id.slice(0, 6));
      if (used.has(label)) label += " · " + id.slice(0, 6);
    }
    names.set(id, label);
    used.add(label);
  }
  return names;
}
