import {
  List,
  Text,
  View,
  cleanup,
  colorScheme,
  effect,
  signal,
  untracked,
  type ListRef,
} from "nsh";
import { Input, TextView } from "nsh/base";
import { ActionButton } from "../../ui-kit/SurfacePrimitives";
import { surfacePalette, tokens } from "../../ui-kit/tokens";
import type { ChatFeatureProps } from "./ChatFeature";
import type { ExistingThreadWorkflow } from "./workflows";
import type { ReadingSnapshot } from "./types";
import { Rows, type Anchor, type Hit } from "./rows";

export function Transcript(props: {
  chat: ChatFeatureProps;
  workflow: ExistingThreadWorkflow;
  snapshot: () => ReadingSnapshot;
  publish: (s: ReadingSnapshot) => void;
  fail: (s: string) => void;
}) {
  const { chat, workflow } = props;
  const bridge = workflow.bridge;
  const source = signal(new Rows(props.snapshot()));
  const finding = signal(false),
    query = signal(""),
    hits = signal<Hit[]>([]),
    active = signal(-1),
    loading = signal(false);
  let list: ListRef | undefined,
    atEnd = true,
    disposed = false,
    restoring = false,
    restored = false;
  let searchVersion = 0;
  cleanup(() => {
    disposed = true;
    searchVersion++;
  });
  function search() {
    searchVersion++;
    const rows = source().rows;
    if (!query()) {
      if (hits().length) hits.set([]);
      active.set(-1);
      return;
    }
    bridge.replaceFindRows(
      chat.threadId,
      JSON.stringify(
        rows.map(({ turnId, itemId, text, revision }) => ({
          turnId,
          itemId,
          text,
          revision,
        })),
      ),
      !!props.snapshot().historyComplete,
    );
    const result: { hits: Hit[] } = JSON.parse(bridge.findInThread(query()));
    const old = hits()[active()];
    hits.set(result.hits);
    active.set(
      old
        ? result.hits.findIndex((h) => h.rowKey === old.rowKey && h.startUtf16 === old.startUtf16)
        : -1,
    );
  }
  async function step(direction: number) {
    const all = hits(),
      version = ++searchVersion;
    if (!all.length || !list) return;
    const next =
      active() < 0
        ? direction === 1
          ? 0
          : all.length - 1
        : (active() + direction + all.length) % all.length;
    const hit = all[next],
      index = source().index.get(hit.rowKey);
    if (index === undefined) return;
    list.scrollToIndex({ index, viewPosition: 0.5, animated: false });
    await list.measureScrollPosition();
    if (!disposed && version === searchVersion && bridge.isCurrentHit(hit.rowKey, hit.revision))
      active.set(next);
  }
  function close() {
    finding.set(false);
    query.set("");
    search();
    chat.onFindClose?.();
  }
  effect(() => {
    const open = chat.findOpen;
    if (open !== undefined)
      untracked(() => {
        finding.set(open);
        if (!open) {
          query.set("");
          search();
        }
      });
  });
  effect(() => {
    const move = chat.findStepSignal;
    if (move?.seq) untracked(() => void step(move.direction === "next" ? 1 : -1));
  });
  async function position(): Promise<Anchor | undefined> {
    const rows = source();
    const p = await list?.measureScrollPosition();
    if (!p || disposed || rows !== source()) return;
    return { firstVisibleKey: rows.at(p.index)?.key ?? null, offsetPt: p.offset, atEnd };
  }
  async function restore(anchor: Anchor) {
    const index = source().rows.findIndex((r) => r.key === anchor.firstVisibleKey);
    if (!list || index < 0 || disposed) return;
    for (let i = 0; i < 3 && !disposed; i++) {
      const after = await position();
      if (
        after?.firstVisibleKey === anchor.firstVisibleKey &&
        Math.abs(after.offsetPt - anchor.offsetPt) <= 1
      ) {
        chat.onAnchorChange?.(after);
        return;
      }
      list.scrollToIndex({ index, viewOffset: -anchor.offsetPt, animated: false });
    }
    const final = await position();
    if (
      !disposed &&
      (final?.firstVisibleKey !== anchor.firstVisibleKey ||
        Math.abs((final?.offsetPt ?? 0) - anchor.offsetPt) > 1)
    )
      props.fail("Reading position changed");
  }
  async function older() {
    if (loading() || props.snapshot().historyComplete || !chat.capabilities.canLoadHistory) return;
    loading.set(true);
    let anchor: Anchor | undefined;
    try {
      await workflow.older(async () => {
        anchor = await position();
        restoring = true;
      }, props.publish);
      if (anchor) await restore(anchor);
    } catch {
      if (!disposed) props.fail("Could not load earlier messages");
    } finally {
      restoring = false;
      loading.set(false);
    }
  }
  effect(() => {
    const snapshot = props.snapshot();
    untracked(() => {
      const rows = new Rows(snapshot, source());
      source.set(rows);
      search();
      if (!rows.length || restoring) return;
      const saved = chat.restoreAnchor;
      if (!restored && saved?.threadId === chat.threadId && !saved.atEnd) {
        atEnd = false;
        void restore(saved);
      } else if (atEnd) list?.scrollToEnd({ animated: false });
      restored = true;
    });
  });
  return (
    <View style={{ flex: 1 }}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: tokens.spacing.xs,
          flexWrap: "wrap",
        }}
      >
        <ActionButton
          label={finding() ? "Close find" : "Find"}
          onPress={() => (finding() ? close() : finding.set(true))}
        />
        {() =>
          finding() ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
              <Input
                testID="chat.find"
                autoFocus
                placeholder="Find in thread"
                value={query()}
                style={{ width: 155 }}
                onChange={(e) => {
                  query.set(e.value);
                  active.set(-1);
                  search();
                  void step(1);
                }}
                onSubmit={() => void step(1)}
              />
              <Text>{active() + 1 + " / " + hits().length}</Text>
              <ActionButton label="Prev" onPress={() => void step(-1)} />
              <ActionButton label="Next" onPress={() => void step(1)} />
            </View>
          ) : null
        }
        {() =>
          props.snapshot().freshness === "fresh" && !props.snapshot().historyComplete ? (
            <View style={{ flexDirection: "row", alignItems: "center" }}>
              <Text>Searching loaded messages only</Text>
              <ActionButton
                label="Load earlier"
                disabled={loading() || !chat.capabilities.canLoadHistory}
                onPress={() => void older()}
              />
            </View>
          ) : null
        }
      </View>
      <List
        testID="chat.list"
        role="list"
        ref={(node) => {
          list = node;
        }}
        each={source()}
        keyExtractor={(r) => r.key}
        initialScrollAtEnd
        onLoadMoreAtStart={() => void older()}
        onScroll={(e) => {
          atEnd = e.contentSize.height - e.offset.y - e.size.height <= 1;
          if (chat.onAnchorChange && !restoring)
            void position().then((p) => {
              if (p && !restoring) chat.onAnchorChange?.(p);
            });
        }}
        style={{ flex: 1, padding: tokens.spacing.md }}
      >
        {(row) => (
          <View
            testID={row().key}
            role="group"
            accessibilityLabel={row().type === "userMessage" ? "Your message" : row().type}
            style={{
              marginBottom: tokens.spacing.sm,
              padding: tokens.spacing.md,
              borderRadius: tokens.radius.md,
              borderWidth: 1,
              borderColor: surfacePalette(colorScheme()).border,
              backgroundColor:
                row().type === "userMessage"
                  ? surfacePalette(colorScheme()).userBubble
                  : surfacePalette(colorScheme()).surfaceElevated,
              gap: tokens.spacing.xs,
            }}
          >
            <Text
              style={{
                fontSize: tokens.typography.micro,
                color: surfacePalette(colorScheme()).muted,
              }}
            >
              {row().type === "userMessage"
                ? "You"
                : row().type === "agentMessage"
                  ? "Assistant"
                  : row().type}
            </Text>
            {() => {
              const r = row(),
                hit = hits()[active()];
              if (
                hit?.rowKey === r.rowKey &&
                hit.revision === r.revision &&
                bridge.isCurrentHit(r.rowKey, r.revision)
              )
                return (
                  <Text testID="chat.match">
                    {r.text.slice(0, hit.startUtf16)}
                    <Text
                      style={{
                        backgroundColor: surfacePalette(colorScheme()).accent,
                        color: surfacePalette(colorScheme()).bg,
                      }}
                    >
                      {r.text.slice(hit.startUtf16, hit.endUtf16)}
                    </Text>
                    {r.text.slice(hit.endUtf16)}
                  </Text>
                );
              return r.type === "agentMessage" ? (
                <TextView document={r.document()} selectable />
              ) : (
                <Text>{r.text}</Text>
              );
            }}
          </View>
        )}
      </List>
    </View>
  );
}
