import { cleanup, colorScheme, signal, Text, View } from "nsh";
import { Editor, ResizablePanel, ResizablePanelGroup, Tree, type TreeItem } from "nsh/base";
import { Icon } from "nsh-icon";
import { ChevronDown, ChevronRight, FileText, RefreshCw, X } from "nsh-icon-lucide";
import { Button, Tooltip } from "nsh-longbridge";
import { statusText, tr } from "../../shared/i18n";
import { iconClassFor } from "../../ui-kit/design";
import { surfacePalette, tokens } from "../../ui-kit/desktopTokens";
import { copyToClipboard } from "../chat/copy";
import type { Scope } from "../diff/workspace";
import { fileLimit, listFolder, readText } from "./workspace";

export function FilesPane(props: Scope & { close(): void }) {
  const palette = () => surfacePalette(colorScheme());
  const items = signal<TreeItem[]>([]);
  const expanded = signal<string[]>([]);
  const selected = signal("");
  const path = signal("");
  const text = signal<string | undefined>(undefined);
  const message = signal("");
  const copied = signal("");
  const treeError = signal("");
  const truncated = signal(false);
  const pending = signal(0);
  const folders = new Map<string, TreeItem[]>();
  const sizes = new Map<string, number>();
  const loading = new Set<string>();
  let generation = 0;
  let readId = 0;
  cleanup(() => { generation++; readId++; });

  function children(parent: string): TreeItem[] {
    return (folders.get(parent) ?? []).map(item => item.expandable
      ? { ...item, children: children(item.id) } : item);
  }
  async function load(folder: string) {
    if (loading.has(folder) || folders.has(folder)) return;
    const current = generation;
    loading.add(folder);
    pending.set(loading.size);
    try {
      const result = await listFolder(props, folder);
      if (current !== generation) return;
      treeError.set("");
      if (result.truncated) truncated.set(true);
      folders.set(folder, result.entries.map(entry => {
        const id = folder ? folder + "/" + entry.name : entry.name;
        if (!entry.dir) sizes.set(id, entry.size);
        return { id, label: entry.name, expandable: entry.dir };
      }));
      items.set(children(""));
    } catch {
      if (current === generation) treeError.set(tr("Could not list {0}. Refresh to retry.", folder || "/"));
    } finally {
      if (current === generation) {
        loading.delete(folder);
        pending.set(loading.size);
      }
    }
  }
  async function select(id: string) {
    selected.set(id);
    const size = sizes.get(id);
    if (size === undefined) return;
    const current = ++readId;
    path.set(id);
    copied.set("");
    text.set(undefined);
    if (size > fileLimit) return message.set(tr("File exceeds 2 MiB"));
    message.set(tr("Loading…"));
    try {
      const content = await readText(props, id);
      if (current !== readId) return;
      if (content.includes("\0")) return message.set(tr("Cannot display binary data"));
      text.set(content);
      message.set("");
    } catch {
      if (current === readId)
        message.set(tr("Could not read this file. Check that it is accessible UTF-8 text up to 2 MiB."));
    }
  }
  function refresh() {
    generation++;
    readId++;
    loading.clear();
    folders.clear();
    sizes.clear();
    expanded.set([]);
    selected.set("");
    items.set([]);
    path.set("");
    text.set(undefined);
    message.set("");
    treeError.set("");
    truncated.set(false);
    void load("");
  }
  void Promise.resolve().then(() => { if (!generation) void load(""); });
  const row = { flexDirection: "row", alignItems: "center", paddingHorizontal: 10, height: 36, gap: 6 } as const;
  const meta = () => ({ color: palette().muted, fontSize: tokens.typography.meta });
  return (
    <View style={{ flex: 1, minWidth: 0 }}>
      <View style={row}>
        <Text style={{ flex: 1, color: palette().text, fontWeight: "600" }}>{tr("Files")}</Text>
        <Button variant="ghost" iconOnly size="xs" testID="files.refresh" onPress={refresh}
          accessibilityLabel={tr("Refresh")} tooltip={<Tooltip>{tr("Refresh")}</Tooltip>}>
          <Icon icon={RefreshCw} size={14} class={iconClassFor(colorScheme(), "muted")} />
        </Button>
        <Button variant="ghost" iconOnly size="xs" testID="files.close" onPress={props.close}
          accessibilityLabel={tr("Close files")} tooltip={<Tooltip>{tr("Close files")}</Tooltip>}>
          <Icon icon={X} size={14} class={iconClassFor(colorScheme(), "muted")} />
        </Button>
      </View>
      <ResizablePanelGroup axis="vertical" style={{ flex: 1, minHeight: 0 }}
        handleAccessibilityLabel={tr("Files")} handleStyle={{ height: 1, backgroundColor: palette().border }}>
        <ResizablePanel size={240} minSize={80}>
          <Tree testID="files.tree" accessibilityLabel={tr("Files")} reveal style={{ flex: 1 }}
            items={items()} expanded={expanded()} selected={selected()}
            onExpandedChange={e => expanded.set(e.expanded)}
            onExpand={e => void load(e.id)}
            onSelectedChange={e => void select(e.selected)}
            onAction={e => { if (path() !== e.id || message()) void select(e.id); }}
            itemClass="hover:bg-muted selected:bg-muted focus-visible:border-foreground focus-visible:border"
            renderItem={entry => (
              <View style={{ flexDirection: "row", alignItems: "center", height: 26,
                paddingLeft: 10 + entry.depth * 14, gap: 5 }}>
                <Icon icon={entry.folder ? (expanded().includes(entry.id) ? ChevronDown : ChevronRight) : FileText}
                  size={13} class={iconClassFor(colorScheme(), "muted")} />
                <Text style={{ flex: 1, color: palette().text, fontSize: tokens.typography.meta, numberOfLines: 1 }}>
                  {entry.label}
                </Text>
              </View>
            )}
          />
          {() => {
            const info = treeError() || (pending() ? tr("Loading…") : !items().length ||
              (expanded().includes(selected()) && folders.get(selected())?.length === 0)
              ? tr("Empty folder") : truncated() ? tr("Showing up to 1,000 entries per folder") : "");
            return info ? <Text role="status" style={{ ...meta(), padding: 8 }}>{info}</Text> : null;
          }}
        </ResizablePanel>
        <ResizablePanel minSize={120}>
          <View style={row}>
            <Text style={{ ...meta(), flex: 1, numberOfLines: 1, textOverflow: "ellipsis" }}>
              {path() || tr("Select a file")}
            </Text>
            {() => path() ? (
              <Button size="xs" variant="ghost" testID="files.copy" onPress={async () => {
                const current = readId;
                const result = await copyToClipboard(path());
                if (current === readId) copied.set(statusText(result.label));
              }}>{copied() || tr("Copy path")}</Button>
            ) : null}
          </View>
          {() => text() !== undefined ? (
            <Editor testID="files.editor" accessibilityLabel={tr("Read only · {0}", path())}
              style={{ flex: 1 }} defaultValue={text()} language={path().split("/").pop()}
              readOnly lineNumbers softWrap highlighting />
          ) : message() ? (
            <Text testID={message() === tr("Loading…") ? "files.loading" : "files.error"}
              role="status" style={{ ...meta(), padding: 10 }}>{message()}</Text>
          ) : null}
        </ResizablePanel>
      </ResizablePanelGroup>
    </View>
  );
}
