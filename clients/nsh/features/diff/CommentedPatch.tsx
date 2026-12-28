import { colorScheme, signal, Text, View } from "nsh";
import { DiffView, type DiffAnnotation, type DiffLineRange, type DiffLayout } from "nsh/base";
import { Button, Input } from "nsh-longbridge";
import { Icon } from "nsh-icon";
import { Plus } from "nsh-icon-lucide";
import { tr } from "../../shared/i18n";
import { surfacePalette, tokens } from "../../ui-kit/desktopTokens";
import { buildPatchLineMap, virtualLineForReal } from "./patchLineMap";
import {
  addReviewComment,
  captureReviewComment,
  deleteReviewComment,
  editReviewComment,
  type ReviewComment,
  type ReviewVersion,
} from "./reviewComments";

export function createEditor() {
  const active = signal<ReviewComment | null>(null);
  const text = signal("");
  function open(comment: ReviewComment | null) {
    text.set(comment?.body ?? "");
    active.set(comment);
  }
  return { active, text, open };
}

export function CommentedPatch(props: {
  patch: string;
  layout: DiffLayout;
  path: string;
  version: ReviewVersion;
  draftKey: string;
  editor: ReturnType<typeof createEditor>;
  comments: ReviewComment[];
  report: (message: string) => void;
  send: () => void;
}) {
  const map = buildPatchLineMap(props.patch);
  const editor = props.editor;
  const selected = signal<DiffLineRange | null>(null);
  const palette = () => surfacePalette(colorScheme());
  const cards = () => props.comments.filter((c) => c.path === props.path);
  function begin(range: DiffLineRange) {
    if (editor.active()) return;
    try {
      editor.open(captureReviewComment(props.path, props.patch, range, props.version));
      props.report("");
    } catch (cause) {
      props.report(String(cause));
    }
  }
  function annotations(): DiffAnnotation[] {
    const active = editor.active();
    const visible = cards().filter((c) => c.id !== active?.id);
    if (active) visible.push(active);
    return visible.flatMap((c) => {
      const side = c.side === "deletions" ? "old" : "new";
      const line = virtualLineForReal(map, side, c.end);
      return line === undefined ? [] : [{ id: c === active ? "draft" : c.id, side, line }];
    });
  }
  function save() {
    const comment = editor.active(),
      body = editor.text().trim();
    if (!comment || !body) return;
    try {
      if (cards().some((c) => c.id === comment.id))
        editReviewComment(props.draftKey, comment.id, body);
      else addReviewComment(props.draftKey, { ...comment, body });
      editor.open(null);
      props.report("");
      return true;
    } catch {
      props.report(tr("Use up to 32 comments and 65,536 characters per field."));
      return false;
    }
  }
  function render({ id }: DiffAnnotation) {
    if (id === "draft")
      return (
        <View
          style={{ padding: 6, gap: 4, backgroundColor: palette().surface }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && e.modifiers?.platform && editor.text().trim()) {
              if (save()) props.send();
            }
          }}
        >
          <Input
            testID="review.comment.draft"
            size="sm"
            accessibilityLabel={tr("Review comment")}
            placeholder={tr("Review comment")}
            value={editor.text()}
            onChange={(e) => editor.text.set(e.value)}
          />
          <View style={{ flexDirection: "row", gap: 4 }}>
            <Button
              size="xs"
              testID="review.comment.save"
              disabled={!editor.text().trim()}
              onPress={save}
            >
              {editor.active()?.body ? tr("Save") : tr("Add comment")}
            </Button>
            <Button size="xs" variant="ghost" onPress={() => editor.open(null)}>
              {tr("Cancel")}
            </Button>
          </View>
        </View>
      );
    const comment = cards().find((c) => c.id === id);
    if (!comment) return null;
    return (
      <View style={{ padding: 6, gap: 4, backgroundColor: palette().surface }}>
        <Text style={{ fontSize: tokens.typography.meta, color: palette().text }}>
          {comment.body}
        </Text>
        <View style={{ flexDirection: "row", gap: 4 }}>
          <Button
            size="xs"
            variant="ghost"
            disabled={!!editor.active()}
            onPress={() => editor.open(comment)}
          >
            {tr("Edit")}
          </Button>
          <Button
            size="xs"
            variant="ghost"
            disabled={!!editor.active()}
            onPress={() => editor.open({ ...comment, id: crypto.randomUUID(), body: "" })}
          >
            {tr("Reply")}
          </Button>
          <Button size="xs" variant="ghost" onPress={() => deleteReviewComment(props.draftKey, id)}>
            {tr("Delete")}
          </Button>
        </View>
      </View>
    );
  }
  return (
    <View style={{ flex: 1, minWidth: 0 }} testID={"review.layout.active." + props.layout}>
      <DiffView
        testID="review.patch"
        accessibilityLabel={tr("Read only · {0}", props.path)}
        style={{ flex: 1, minWidth: 0 }}
        fontSize={tokens.typography.meta}
        layout={props.layout}
        patch={props.patch}
        softWrap
        selectLineOnPress
        annotations={annotations()}
        renderAnnotation={render}
        renderAddAnnotation={(range) => (
          <Button
            testID="review.comment.add"
            variant="ghost"
            size="xs"
            iconOnly
            accessibilityLabel={tr("Add line comment")}
            onPress={() => begin(range)}
          >
            <Icon icon={Plus} size={12} />
          </Button>
        )}
        onLineSelectionChange={(e) => selected.set(e.range)}
        onLineNumberPress={({ line }) => {
          const range = selected();
          begin(
            range && range.side === line.side && line.line >= range.start && line.line <= range.end
              ? range
              : { side: line.side, start: line.line, end: line.line },
          );
        }}
      />
    </View>
  );
}
