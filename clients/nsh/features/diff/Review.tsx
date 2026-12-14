import { Scroll, Text, View, cleanup, colorScheme, signal } from "nsh";
import { DiffView } from "nsh/base";

import { ActionButton } from "../../ui-kit/SurfacePrimitives";
import { surfacePalette, tokens } from "../../ui-kit/tokens";
import type { ShellProjectRow, Target } from "../sidebar/index";

type FileChange = {
  path: string;
  binary?: boolean;
  additions: number;
  deletions: number;
  hunks: Array<{
    oldStart: number;
    oldLines: number;
    newStart: number;
    newLines: number;
    lines: Array<{ kind: "add" | "del" | "context" | "meta"; text: string }>;
  }>;
};
type Review = {
  token: string;
  files: FileChange[];
  truncated?: boolean;
  turnId?: string;
  notice?: string;
  stale?: boolean;
};
export type Scope = {
  host: { request?<T>(method: string, params?: Record<string, unknown>): Promise<T> };
  target: Target;
  project: ShellProjectRow;
};

export async function readReview(
  scope: Scope,
  mode: "summary" | "detail" | { turnId: string },
): Promise<Review> {
  const { host, project, target } = scope;
  if (!host.request || project.projectId !== target.projectId) throw Error("Review unavailable");
  const request = {
    projectId: project.alias?.projectId ?? target.projectId,
    threadId: target.threadId,
    ...(typeof mode === "string"
      ? { operation: "review", scope: "unstaged", summaryOnly: mode === "summary" }
      : { operation: "turnReview", turnId: mode.turnId }),
  };
  const review = await host.request<Review>("desktop.command", {
    ...target,
    sourceId: project.alias?.sourceId,
    serviceGeneration: project.serviceGeneration,
    command: "workspace",
    request,
  });
  if (
    !Array.isArray(review.files) ||
    review.stale ||
    (typeof mode !== "string" && review.turnId !== mode.turnId)
  )
    throw Error("Stale review");
  return review;
}
export function filePatch(summary: Review, detail: Review, path: string) {
  if (
    !summary.token ||
    detail.stale ||
    summary.token !== detail.token ||
    summary.turnId !== detail.turnId ||
    !summary.files.some((f) => f.path === path)
  )
    throw Error("Stale review");
  const file = detail.files.find((f) => f.path === path);
  if (!file) throw Error("Stale review");
  if (file.binary || !file.hunks.length) return "";
  const prefix = { add: "+", del: "-", context: " ", meta: "\\" };
  // 文件名只作标题，不能让换行或特殊路径改变补丁结构。
  return (
    [
      "--- a/file",
      "+++ b/file",
      ...file.hunks.flatMap((h) => [
        "@@ -" + h.oldStart + "," + h.oldLines + " +" + h.newStart + "," + h.newLines + " @@",
        ...h.lines.map((l) => prefix[l.kind] + l.text),
      ]),
    ].join("\n") + "\n"
  );
}

export function ReviewPane(props: Scope & { turns: string[]; close: () => void }) {
  const data = signal<Review | null>(null);
  const status = signal("");
  const patch = signal("");
  const selected = signal("");
  let epoch = 0;
  cleanup(() => {
    epoch++;
  });
  async function load(turnId?: string) {
    const id = ++epoch;
    data.set(null);
    patch.set("");
    selected.set("");
    status.set("Loading changes…");
    try {
      const review = await readReview(props, turnId ? { turnId } : "summary");
      if (id !== epoch) return;
      data.set(review);
      status.set(review.notice || (review.files.length ? "" : "No changes"));
    } catch {
      if (id === epoch) status.set("Review unavailable or stale. Refresh to retry.");
    }
  }
  async function show(file: FileChange) {
    const summary = data();
    if (!summary) return;
    const id = ++epoch;
    patch.set("");
    selected.set(file.path);
    if (file.binary) {
      status.set("Binary file · no text diff");
      return;
    }
    status.set("Loading patch…");
    try {
      const detail = summary.turnId ? summary : await readReview(props, "detail");
      if (id !== epoch) return;
      const text = filePatch(summary, detail, file.path);
      patch.set(text);
      status.set(detail.truncated ? "Truncated diff" : text ? "" : "No text hunks");
    } catch {
      if (id === epoch) status.set("Stale or unavailable diff. Refresh changes.");
    }
  }
  void load();
  return (
    <View style={{ flex: 1, gap: tokens.spacing.sm }}>
      <Text
        style={{
          color: surfacePalette(colorScheme()).text,
          fontSize: tokens.typography.subtitle,
        }}
      >
        Changes · Read only
      </Text>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: tokens.spacing.xs }}>
        <ActionButton label="Refresh" onPress={() => void load()} />
        <ActionButton label="Close" onPress={props.close} />
      </View>
      <Scroll style={{ maxHeight: 110 }}>
        <View>
          {() =>
            props.turns.map((id, i) => (
              <ActionButton
                variant="ghost"
                active={data()?.turnId === id}
                label={"Turn " + (props.turns.length - i)}
                onPress={() => void load(id)}
              />
            ))
          }
        </View>
      </Scroll>
      <Text accessibilityLiveRegion="polite" style={{ color: surfacePalette(colorScheme()).muted }}>
        {(data()?.truncated ? "Truncated · " : "") + status()}
      </Text>
      <Scroll style={{ maxHeight: 160 }}>
        <View>
          {() =>
            data()?.files.map((f) => (
              <ActionButton
                variant="ghost"
                active={selected() === f.path}
                label={f.path + (f.binary ? " · Binary" : " +" + f.additions + " −" + f.deletions)}
                onPress={() => void show(f)}
              />
            )) ?? []
          }
        </View>
      </Scroll>
      {() =>
        patch() ? (
          <DiffView
            testID="review.patch"
            accessibilityLabel={"Read only · " + selected()}
            style={{ flex: 1 }}
            fontSize={tokens.typography.meta}
            layout="unified"
            patch={patch()}
          />
        ) : null
      }
    </View>
  );
}
