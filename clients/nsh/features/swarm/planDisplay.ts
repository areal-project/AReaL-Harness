export type SwarmPlanGoal = {
    title?: string;
    summary?: string;
};

export type SwarmPlanTask = {
    id?: string;
    title?: string;
    text: string;
};

export type SwarmPlanGroup = {
    id?: string;
    title: string;
    tasks: SwarmPlanTask[];
};

export type SwarmPlanDetail = {
    label: string;
    value: string;
};

export type SwarmPlanDisplay =
    | { kind: "empty" }
    | { kind: "text"; text: string }
    | {
          kind: "structured";
          goal?: SwarmPlanGoal;
          groups: SwarmPlanGroup[];
          tasks: SwarmPlanTask[];
          details: SwarmPlanDetail[];
      };

const FENCED_JSON_RE = /^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
    if (typeof value !== "string") return undefined;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
}

function pickString(obj: Record<string, unknown>, keys: readonly string[]): string | undefined {
    for (const key of keys) {
        const value = nonEmptyString(obj[key]);
        if (value) return value;
    }
    return undefined;
}

function humanizeKey(key: string): string {
    const cleaned = key
        .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
        .replace(/[_-]+/g, " ")
        .trim();
    if (!cleaned) return key;
    return cleaned.charAt(0).toUpperCase() + cleaned.slice(1).toLowerCase();
}

const MAX_FORMAT_DEPTH = 3;

function formatReadableValue(value: unknown, depth = 0): string {
    if (value === null || value === undefined) return "";
    if (typeof value === "string") return value.trim();
    if (typeof value === "number" || typeof value === "boolean") return String(value);
    if (depth >= MAX_FORMAT_DEPTH) {
        if (isRecord(value)) {
            return Object.keys(value).map(humanizeKey).join(", ");
        }
        return "";
    }
    if (Array.isArray(value)) {
        const parts: string[] = [];
        for (const item of value) {
            const formatted = formatReadableValue(item, depth + 1);
            if (formatted) parts.push(formatted);
        }
        return parts.join(", ");
    }
    if (isRecord(value)) {
        const pairs: string[] = [];
        for (const [k, v] of Object.entries(value)) {
            const formatted = formatReadableValue(v, depth + 1);
            if (formatted) pairs.push(`${humanizeKey(k)}: ${formatted}`);
        }
        return pairs.join(" · ");
    }
    return String(value);
}

function parseTaskEntry(entry: unknown, fallbackId?: string): SwarmPlanTask | undefined {
    if (typeof entry === "string") {
        const text = entry.trim();
        if (!text) return undefined;
        return fallbackId ? { id: fallbackId, text } : { text };
    }
    if (isRecord(entry)) {
        const id = pickString(entry, ["id", "key", "slug"]) ?? fallbackId;
        const title = pickString(entry, ["title", "name", "label"]);
        const text =
            pickString(entry, ["description", "summary", "line", "text", "task", "brief", "objective"]) ??
            formatReadableValue(
                Object.fromEntries(
                    Object.entries(entry).filter(
                        ([k]) => !["id", "key", "slug", "title", "name", "label"].includes(k),
                    ),
                ),
            );
        if (title && text && title !== text) {
            return { ...(id ? { id } : {}), title, text };
        }
        const body = text || title;
        if (!body) return undefined;
        return { ...(id ? { id } : {}), text: body };
    }
    const text = formatReadableValue(entry);
    return text ? { ...(fallbackId ? { id: fallbackId } : {}), text } : undefined;
}

function parseGoalValue(value: unknown): SwarmPlanGoal | undefined {
    if (typeof value === "string") {
        const summary = value.trim();
        return summary ? { summary } : undefined;
    }
    if (!isRecord(value)) return undefined;
    const title = pickString(value, ["title", "name", "heading"]);
    const summary = pickString(value, ["line", "summary", "description", "text", "objective"]);
    if (title || summary) {
        return {
            ...(title ? { title } : {}),
            ...(summary && summary !== title ? { summary } : {}),
        };
    }
    const fallback = formatReadableValue(value);
    return fallback ? { summary: fallback } : undefined;
}

function extractTaskLookup(rawTasks: unknown): {
    ordered: SwarmPlanTask[];
    byId: Map<string, SwarmPlanTask>;
} {
    const ordered: SwarmPlanTask[] = [];
    const byId = new Map<string, SwarmPlanTask>();
    if (Array.isArray(rawTasks)) {
        for (const item of rawTasks) {
            const parsed = parseTaskEntry(item);
            if (!parsed) continue;
            ordered.push(parsed);
            if (parsed.id && !byId.has(parsed.id)) byId.set(parsed.id, parsed);
        }
    } else if (isRecord(rawTasks)) {
        for (const [id, entry] of Object.entries(rawTasks)) {
            const parsed = parseTaskEntry(entry, id);
            if (!parsed) continue;
            ordered.push(parsed);
            byId.set(id, parsed);
        }
    }
    return { ordered, byId };
}

function parseGroupList(
    rawGroups: unknown,
    taskById: Map<string, SwarmPlanTask>,
    referencedIds: Set<string>,
): SwarmPlanGroup[] {
    if (!Array.isArray(rawGroups)) return [];
    const groups: SwarmPlanGroup[] = [];
    for (const entry of rawGroups) {
        if (!isRecord(entry)) continue;
        const id = pickString(entry, ["id", "key"]);
        const title = pickString(entry, ["title", "name", "label", "id", "key"]);
        const rawItems = entry.tasks ?? entry.items ?? entry.steps;
        const tasks: SwarmPlanTask[] = [];
        if (Array.isArray(rawItems)) {
            for (const item of rawItems) {
                if (typeof item === "string") {
                    const key = item.trim();
                    if (!key) continue;
                    const resolved = taskById.get(key);
                    if (resolved) {
                        referencedIds.add(key);
                        tasks.push(resolved);
                    } else {
                        tasks.push({ text: key });
                    }
                } else {
                    const parsed = parseTaskEntry(item);
                    if (parsed) {
                        if (parsed.id && taskById.has(parsed.id)) {
                            referencedIds.add(parsed.id);
                        }
                        tasks.push(parsed);
                    }
                }
            }
        }
        const desc = pickString(entry, ["line", "summary", "description"]);
        if (desc && tasks.length === 0) {
            tasks.push({ text: desc });
        }
        if (title || tasks.length > 0) {
            groups.push({
                ...(id ? { id } : {}),
                title: title ?? "Group",
                tasks,
            });
        }
    }
    return groups;
}

function isGroupLikeRecord(value: unknown): boolean {
    if (!isRecord(value)) return false;
    return Array.isArray(value.tasks) || Array.isArray(value.items) || Array.isArray(value.steps);
}

export function parseSwarmPlanDisplay(raw?: string | null): SwarmPlanDisplay {
    const trimmed = raw?.trim() ?? "";
    if (!trimmed) return { kind: "empty" };

    const fenced = FENCED_JSON_RE.exec(trimmed);
    const candidate = fenced ? fenced[1].trim() : trimmed;
    if (!candidate.startsWith("{") && !candidate.startsWith("[")) {
        return { kind: "text", text: trimmed };
    }

    let parsed: unknown;
    try {
        parsed = JSON.parse(candidate);
    } catch {
        return { kind: "text", text: trimmed };
    }

    try {
        if (Array.isArray(parsed)) {
            if (parsed.length === 0) return { kind: "empty" };
            if (parsed.some(isGroupLikeRecord)) {
                const groups = parseGroupList(parsed, new Map(), new Set());
                if (groups.length > 0) {
                    return { kind: "structured", groups, tasks: [], details: [] };
                }
            }
            const tasks = parsed
                .map((item) => parseTaskEntry(item))
                .filter((item): item is SwarmPlanTask => Boolean(item));
            return tasks.length > 0
                ? { kind: "structured", groups: [], tasks, details: [] }
                : { kind: "text", text: trimmed };
        }

        if (!isRecord(parsed)) {
            return { kind: "text", text: trimmed };
        }

        const handledKeys = new Set<string>();
        let goal = parseGoalValue(parsed.goal);
        if (goal) handledKeys.add("goal");

        if (!goal) {
            const topTitle = pickString(parsed, ["title", "name", "heading"]);
            const topSummary = pickString(parsed, ["summary", "description", "line", "objective"]);
            if (topTitle || topSummary) {
                goal = {
                    ...(topTitle ? { title: topTitle } : {}),
                    ...(topSummary && topSummary !== topTitle ? { summary: topSummary } : {}),
                };
                for (const key of ["title", "name", "heading", "summary", "description", "line", "objective"]) {
                    if (key in parsed) handledKeys.add(key);
                }
            }
        }

        const taskField =
            "tasks" in parsed
                ? "tasks"
                : "steps" in parsed
                  ? "steps"
                  : "items" in parsed
                    ? "items"
                    : undefined;
        const { ordered: allTasks, byId: taskById } = taskField
            ? extractTaskLookup(parsed[taskField])
            : { ordered: [], byId: new Map<string, SwarmPlanTask>() };
        if (taskField) handledKeys.add(taskField);

        const referencedIds = new Set<string>();
        const groupFields = ["threads", "groups", "sections", "tracks", "workstreams"] as const;
        const groups: SwarmPlanGroup[] = [];
        for (const field of groupFields) {
            if (field in parsed) {
                const extracted = parseGroupList(parsed[field], taskById, referencedIds);
                if (extracted.length > 0 || Array.isArray(parsed[field])) {
                    groups.push(...extracted);
                    handledKeys.add(field);
                }
            }
        }

        const remainingTasks = allTasks.filter((task) => !task.id || !referencedIds.has(task.id));

        const details: SwarmPlanDetail[] = [];
        for (const [key, value] of Object.entries(parsed)) {
            if (handledKeys.has(key)) continue;
            const formatted = formatReadableValue(value);
            if (formatted) {
                details.push({ label: humanizeKey(key), value: formatted });
            }
        }

        if (!goal && groups.length === 0 && remainingTasks.length === 0 && details.length === 0) {
            return { kind: "empty" };
        }

        return {
            kind: "structured",
            ...(goal ? { goal } : {}),
            groups,
            tasks: remainingTasks,
            details,
        };
    } catch {
        return { kind: "text", text: trimmed };
    }
}
