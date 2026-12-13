import { Scroll, Text, View, colorScheme, signal } from "nsh";

import { Search, Plus } from "nsh-icon-lucide";

import { ActionButton } from "../../ui-kit/SurfacePrimitives";
import { Palette, RowMenu } from "../../ui-kit/Workbench";
import { surfacePalette, tokens } from "../../ui-kit/tokens";
import { move, ordered, page, search, type Target, type Group, type Row, type Sort } from "./index";

export type Mutation = {
  row: Row;
  operation: "pinThread" | "archive" | "unarchive" | "orderSidebarThread";
  before?: string | null;
};
const batch = 16;

export function Sidebar(props: {
  groups: Group[];
  active: Target | null;
  select: (target: Target) => void;
  actions: { label: string; shortcut: string; onSelect: () => void }[];
  open: boolean;
  close: () => void;
  manage: boolean;
  change: (input: Mutation) => void;
  busy: string;
}) {
  const archived = signal(false);
  const sort = signal<Sort | null>(null);
  const query = signal("");
  const collapsed = signal(new Set<string>());
  const limits = signal(new Map<string, number>());
  function expand(project: string, count: number) {
    limits.set(new Map(limits()).set(project, count));
  }
  function collapse(id: string, value: boolean) {
    const next = new Set(collapsed());
    if (value) next.add(id);
    else next.delete(id);
    collapsed.set(next);
  }
  function menu(row: Row, rows: Row[], limit: number, manual: boolean) {
    const item = (direction: "up" | "down") => {
      const adjacent = rows[rows.indexOf(row) + (direction === "up" ? -1 : 1)];
      return {
        label: "Move " + direction,
        disabled: !manual || adjacent?.pinned !== row.pinned,
        onSelect: () => {
          const target = move(rows, row, limit, direction);
          if (!target) return;
          if (target.expand) expand(row.target.projectId, target.expand);
          props.change({ row, operation: "orderSidebarThread", before: target.before });
        },
      };
    };
    return [
      {
        label: row.pinned ? "Unpin" : "Pin",
        onSelect: () => props.change({ row, operation: "pinThread" }),
      },
      {
        label: row.archived ? "Unarchive" : "Archive",
        onSelect: () => props.change({ row, operation: row.archived ? "unarchive" : "archive" }),
      },
      item("up"),
      item("down"),
    ];
  }
  function group(g: Group) {
    const id = g.project.projectId;
    const limit = limits().get(id) ?? batch;
    const mode = sort() ?? g.sort;
    const rows = ordered(g.rows, archived(), mode);
    const visible = page(rows, limit);
    const selectedRow = rows.find(
      (r) =>
        r.target.projectId === props.active?.projectId && r.summary.id === props.active.threadId,
    );
    if (selectedRow && !visible.includes(selectedRow)) visible.push(selectedRow);
    const closed = collapsed().has(id);
    return (
      <View
        role="group"
        accessibilityLabel={g.name}
        testID={"sidebar.project/" + encodeURIComponent(id)}
        onKeyDown={(e) => {
          if (e.key === "ArrowLeft" || e.key === "ArrowRight") collapse(id, e.key === "ArrowLeft");
        }}
      >
        <ActionButton
          variant="ghost"
          label={(closed ? "▸ " : "▾ ") + g.name}
          onPress={() => collapse(id, !closed)}
        />
        {!closed &&
          visible.map((row) => {
            const selected =
              props.active?.projectId === id && props.active.threadId === row.summary.id;
            const prefix = row.attention
              ? "Needs you · "
              : row.running
                ? "Running · "
                : row.failed
                  ? "Failed · "
                  : row.pinned
                    ? "Pinned · "
                    : "";
            const trigger = (
              <ActionButton
                variant="ghost"
                active={selected}
                testID={
                  "sidebar.thread/" +
                  encodeURIComponent(id) +
                  "/" +
                  encodeURIComponent(row.summary.id)
                }
                label={prefix + row.title}
                onPress={() => props.select(row.target)}
              />
            );
            return props.manage && !props.busy ? (
              <RowMenu trigger={trigger} items={menu(row, rows, limit, mode === "manual")} />
            ) : (
              trigger
            );
          })}
        {!closed && rows.length > visible.length && (
          <ActionButton label="Show more" onPress={() => expand(id, limit + batch)} />
        )}
      </View>
    );
  }
  function items() {
    const needle = query().trim().toLowerCase();
    const rows = props.groups.flatMap((g) => g.rows);
    return [
      ...props.actions
        .map((a, i) => ({ id: String(i), label: a.label, shortcut: a.shortcut }))
        .filter((a) => a.label.toLowerCase().includes(needle)),
      ...[false, true].flatMap((flag) =>
        search(rows, flag, needle).map((row) => ({
          id: row.id,
          label: row.title,
          group:
            (flag ? "Archived · " : "") +
            (props.groups.find((g) => g.project.projectId === row.target.projectId)?.name ?? ""),
        })),
      ),
    ];
  }
  function close() {
    query.set("");
    props.close();
  }
  return (
    <View style={{ flex: 1, gap: tokens.spacing.xs }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: tokens.spacing.xs }}>
        <ActionButton
          label="Search"
          icon={Search}
          testID="shell.palette"
          onPress={props.actions[0].onSelect}
        />
        <ActionButton
          label="New"
          icon={Plus}
          onPress={props.actions[1].onSelect}
          disabled={!!props.busy}
        />
        <ActionButton
          label={archived() ? "Active" : "Archived"}
          variant="ghost"
          onPress={() => archived.set(!archived())}
        />
        <ActionButton
          variant="ghost"
          label={
            sort() === "updated_at"
              ? "Recent"
              : sort() === "priority"
                ? "Priority"
                : sort() === "manual"
                  ? "Manual"
                  : "Sort"
          }
          onPress={() =>
            sort.set(
              sort() === "manual" ? "priority" : sort() === "priority" ? "updated_at" : "manual",
            )
          }
        />
      </View>
      {() =>
        props.busy ? (
          <Text
            accessibilityLiveRegion="polite"
            style={{ color: surfacePalette(colorScheme()).muted }}
          >
            {props.busy}
          </Text>
        ) : null
      }
      <Scroll style={{ flex: 1 }}>
        <View style={{ gap: tokens.spacing.sm }}>
          {() => props.groups.filter((g) => !g.hidden).map(group)}
        </View>
      </Scroll>
      <Palette
        open={props.open}
        items={props.open ? items() : []}
        query={query()}
        filter={(q) => query.set(q)}
        close={close}
        select={(id) => {
          close();
          const action = props.actions[Number(id)];
          if (action) return action.onSelect();
          const row = props.groups.flatMap((g) => g.rows).find((r) => r.id === id);
          if (row) {
            archived.set(row.archived);
            collapse(row.target.projectId, false);
            props.select(row.target);
          }
        }}
      />
    </View>
  );
}
