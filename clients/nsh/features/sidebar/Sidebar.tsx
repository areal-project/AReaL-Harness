import { restartMessage } from "../../shared/stopDiagnostic";
import { tr, statusText, uiLocale } from "../../shared/i18n";
import { Scroll, Text, View, colorScheme, signal } from "nsh";
import { Button as BaseButton, TitleBar } from "nsh/base";
import { titleBar, windowState } from "nsh/desktop";
import { Icon } from "nsh-icon";
import {
  ArrowLeft,
  ArrowRight,
  ChevronDown,
  ChevronRight,
  Ellipsis,
  Folder,
  ListFilter,
  ListTodo,
  PanelLeft,
  Pin,
  Plug,
  Plus,
  Search,
  SquarePen,
} from "nsh-icon-lucide";
import {
  Button,
  Input,
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  Tooltip,
} from "nsh-longbridge";

import { HoverReveal } from "../../ui-kit/AnimatedNavIcon";
import { SurfaceButton } from "../../ui-kit/SurfacePrimitives";
import { Palette, RowMenu } from "../../ui-kit/Workbench";
import {
  EDGE_FADE,
  SUBTLE_COLOR_TRANSITION,
  SUBTLE_OPACITY_TRANSITION,
  TITLE_BAR_HEIGHT,
  workspaceHeaderPaddingLeft,
  iconClassFor,
  statusDotColors,
} from "../../ui-kit/design";
import { floatingMaterialStyle, materialPalette } from "../../ui-kit/material";
import { surfacePalette, tokens } from "../../ui-kit/desktopTokens";
import { move, ordered, page, search, type Target, type Group, type Row, type Sort } from "./index";

export type Mutation = { row: Row; operation: "renameThread"; title: string } | {
  row: Row;
  operation: "pinThread" | "archive" | "unarchive" | "orderSidebarThread";
  before?: string | null;
};
const batch = 16;

export function Sidebar(props: {
  groups: Group[];
  active: Target | null;
  select: (target: Target) => void;
  newConversation?: () => void;
  onNewProjectConversation?: (projectId: string) => void;
  onAddProject?: () => void;
  canAddProject?: boolean;
  actions: { label: string; shortcut: string; onSelect: () => void }[];
  onSearch?: () => void;
  open: boolean;
  close: () => void;
  manage: boolean;
  change: (input: Mutation) => void;
  busy: string;
  demo?: boolean;
  onCollapseSidebar?: () => void;
  onOpenPlugins?: () => void;
  canGoBack?: () => boolean;
  canGoForward?: () => boolean;
  onGoBack?: () => void;
  onGoForward?: () => void;
  onOpenSurface?: (kind: "tasks") => void;
  activeSurface?: "chat" | "tasks" | "trajectory";
  managementUnavailable?: boolean;
  tasksUnavailable?: boolean;
  unreadSchedules?: () => number;
  nativeRowMenu?: boolean;
}) {
  const archived = signal(false);
  const sort = signal<Sort | null>(null);
  const query = signal("");
  const collapsed = signal(new Map<string, boolean>());
  const limits = signal(new Map<string, number>());
  const hoveredProject = signal<string | null>(null);
  const focusedProjectNew = signal<string | null>(null);
  function expand(project: string, count: number) {
    limits.set(new Map(limits()).set(project, count));
  }
  function collapse(id: string, value: boolean) {
    const next = new Map(collapsed());
    next.set(id, value);
    collapsed.set(next);
  }
  const editing = signal<string | null>(null);
  const draft = signal("");
  function editor(row: Row) {
    const invalid = () => !draft().trim() || draft().trim().length > 200;
    const cancel = () => editing.set(null);
    const save = () => {
      if (props.busy || !props.manage || invalid()) return;
      const title = draft().trim();
      cancel();
      if (title !== row.title) props.change({ row, operation: "renameThread", title });
    };
    return (
      <View style={{ gap: tokens.spacing.xs }}>
        <Input testID="sidebar.rename.input" size="sm" autoFocus
          accessibilityLabel={tr("Rename")} value={draft()}
          onChange={(e) => draft.set(e.value)}
          onKeyPress={(e) => { if (e.key === "Escape") cancel(); }}
          onSubmit={save} />
        {() => invalid() ? (
          <Text role="alert" style={{ color: surfacePalette(colorScheme()).warningText }}>
            {tr("Enter a title of 1–200 characters.")}
          </Text>
        ) : null}
        <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: tokens.spacing.xs }}>
          <Button size="xs" variant="ghost" onPress={cancel}>{tr("Cancel")}</Button>
          <Button size="xs" disabled={invalid() || !!props.busy || !props.manage} onPress={save}>
            {tr("Save")}
          </Button>
        </View>
      </View>
    );
  }
  function liveRowById(rowId: string): { group: Group; row: Row } | undefined {
    for (const group of props.groups) {
      const found = group.rows.find((candidate) => candidate.id === rowId);
      if (found) return { group, row: found };
    }
    return undefined;
  }
  function menu(row: Row, rows: Row[], limit: number, manual: boolean, canRename: boolean): Parameters<typeof RowMenu>[0]["items"] {
    const item = (direction: "up" | "down") => {
      const adjacent = rows[rows.indexOf(row) + (direction === "up" ? -1 : 1)];
      return {
        label: direction === "up" ? tr("Move up") : tr("Move down"),
        symbol: direction === "up" ? "arrow.up" : "arrow.down",
        separatorBefore: direction === "up",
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
        label: row.pinned ? tr("Unpin") : tr("Pin"),
        symbol: row.pinned ? "pin.slash" : "pin",
        onSelect: () => props.change({ row, operation: "pinThread" }),
      },
      {
        label: tr("Rename"),
        symbol: "pencil",
        disabled: !canRename,
        onSelect: () => {
          if (props.busy || !props.manage) return;
          const live = liveRowById(row.id);
          if (!live || !live.group.project.alias) return;
          draft.set(live.row.title);
          editing.set(live.row.id);
        },
      },
      {
        label: row.archived ? tr("Unarchive") : tr("Archive"),
        symbol: row.archived ? "tray.and.arrow.up" : "archivebox",
        disabled: !row.archived && (row.running || row.attention),
        onSelect: () => props.change({ row, operation: row.archived ? "unarchive" : "archive" }),
      },
      item("up"),
      item("down"),
    ];
  }
  function demoGroup(g: Group) {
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
    const closed = collapsed().get(id) ?? (g.temporary && !selectedRow);
    return (
      <View
        role="group"
        accessibilityLabel={g.name}
        testID={"sidebar.project/" + encodeURIComponent(id)}
        onKeyDown={(e) => {
          if (e.key === "ArrowLeft" || e.key === "ArrowRight") collapse(id, e.key === "ArrowLeft");
        }}
      >
        <SurfaceButton
          variant="ghost"
          label={(closed ? "▸ " : "▾ ") + g.name}
          onPress={() => collapse(id, !closed)}
        />
        {!closed &&
          visible.map((row) => {
            if (editing() === row.id) return editor(row);
            const selected =
              (!props.activeSurface || props.activeSurface === "chat") &&
              Boolean(props.active) &&
              props.active?.projectId === id &&
              props.active.threadId === row.summary.id;
            const prefix = row.attention
              ? tr("Needs you · ")
              : row.running
                ? tr("Running") + " · "
                : row.failed
                  ? tr("Failed") + " · "
                  : row.pinned
                    ? tr("Pinned") + " · "
                    : "";
            const trigger = (
              <SurfaceButton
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
              <RowMenu trigger={trigger} items={menu(row, rows, limit, mode === "manual", !!g.project.alias)} />
            ) : (
              trigger
            );
          })}
        {!closed && rows.length > visible.length && (
          <SurfaceButton label={tr("Show more")} onPress={() => expand(id, limit + batch)} />
        )}
      </View>
    );
  }
  function prodGroup(g: Group) {
    const scheme = colorScheme();
    const windowFocused = windowState()?.focused ?? true;
    const palette = materialPalette(scheme, windowFocused);
    const dots = statusDotColors(scheme);
    const id = g.project.projectId;
    const limit = limits().get(id) ?? 5;
    const mode = sort() ?? g.sort;
    const rows = ordered(g.rows, archived(), mode);
    const visible = page(rows, limit);
    const selectedRow = rows.find(
      (r) =>
        r.target.projectId === props.active?.projectId && r.summary.id === props.active.threadId,
    );
    if (selectedRow && !visible.includes(selectedRow)) visible.push(selectedRow);
    const closed = collapsed().get(id) ?? (g.temporary && !selectedRow);
    return (
      <View
        role="group"
        accessibilityLabel={g.name}
        testID={"sidebar.project/" + encodeURIComponent(id)}
        class="gap-0.5"
        onKeyDown={(e) => {
          if (e.key === "ArrowLeft" || e.key === "ArrowRight") collapse(id, e.key === "ArrowLeft");
        }}
      >
        <View
          testID={"sidebar.projectHeader/" + encodeURIComponent(id)}
          onMouseEnter={() => hoveredProject.set(id)}
          onMouseLeave={() => {
            if (hoveredProject() === id) hoveredProject.set(null);
          }}
          class={`group flex-row items-center gap-0.5 h-7 rounded-(--radius-nav) hover:bg-nav-hover pr-0.5 ${SUBTLE_COLOR_TRANSITION}`}
        >
          <BaseButton
            accessibilityLabel={g.name}
            onPress={() => collapse(id, !closed)}
            class="flex-row items-center gap-1.5 pl-1.5 pr-1 flex-1 h-7 min-w-0"
          >
            <View class={`opacity-55 group-hover:opacity-100 shrink-0 ${SUBTLE_OPACITY_TRANSITION}`}>
              <Icon
                icon={closed ? ChevronRight : ChevronDown}
                size={12}
                class={iconClassFor(scheme, "muted")}
              />
            </View>
            <Icon icon={Folder} size={14} class={iconClassFor(scheme, "muted")} />
            <Text
              style={{
                flex: 1,
                fontSize: 12.5,
                fontWeight: "400",
                color: palette.text,
                numberOfLines: 1,
                textOverflow: "ellipsis",
              }}
            >
              {g.name}
            </Text>
          </BaseButton>
          {props.onNewProjectConversation || props.newConversation ? (
            <HoverReveal
              visible={hoveredProject() === id || focusedProjectNew() === id}
              onFocusIn={() => focusedProjectNew.set(id)}
              onFocusOut={() => {
                if (focusedProjectNew() === id) focusedProjectNew.set(null);
              }}
            >
              <Button
                variant="ghost"
                size="xs"
                iconOnly
                testID={"sidebar.projectNew/" + encodeURIComponent(id)}
                disabled={!!props.busy}
                accessibilityLabel={tr("New conversation in {0}", g.name)}
                tooltip={<Tooltip>{tr("New conversation")}</Tooltip>}
                onPress={() =>
                  props.onNewProjectConversation
                    ? props.onNewProjectConversation(id)
                    : props.newConversation?.()
                }
              >
                <Icon icon={Plus} size={13} class={iconClassFor(scheme, "muted")} />
              </Button>
            </HoverReveal>
          ) : null}
        </View>
        {!closed &&
          visible.map((row) => {
            if (editing() === row.id) return editor(row);
            const selected =
              (!props.activeSurface || props.activeSurface === "chat") &&
              Boolean(props.active) &&
              props.active?.projectId === id &&
              props.active.threadId === row.summary.id;
            const sameTitle = visible.filter(other => other.title === row.title);
            const marker = sameTitle.length > 1 ? " · " + (sameTitle.indexOf(row) + 1) : "";
            const dotColor = row.attention
              ? dots.attention
              : row.running
                ? dots.running
                : row.failed
                  ? dots.failed
                  : null;
            const hasActions = selected && props.manage && !props.busy;
            const rowPadClass = hasActions ? "pl-2 pr-8" : "px-2";
            const trigger = (
              <BaseButton
                testID={
                  "sidebar.thread/" +
                  encodeURIComponent(id) +
                  "/" +
                  encodeURIComponent(row.summary.id)
                }
                selected={selected}
                accessibilityLabel={row.title.replace(/\s+/g, " ") + marker}
                onPress={() => props.select(row.target)}
                class={
                  windowFocused
                    ? `flex-row items-center gap-2 h-[30px] ml-2.5 ${rowPadClass} rounded-(--radius-sm) corner-squircle hover:bg-nav-hover selected:bg-nav-selected selected:hover:bg-nav-selected-hover ${SUBTLE_COLOR_TRANSITION}`
                    : `flex-row items-center gap-2 h-[30px] ml-2.5 ${rowPadClass} rounded-(--radius-sm) corner-squircle selected:bg-nav-selected ${SUBTLE_COLOR_TRANSITION}`
                }
              >
                {dotColor ? (
                  <View
                    style={{
                      width: 7,
                      height: 7,
                      borderRadius: 4,
                      backgroundColor: dotColor,
                    }}
                  />
                ) : row.pinned ? (
                  <Icon icon={Pin} size={11} class={iconClassFor(scheme, "muted")} />
                ) : null}
                <Text
                  style={{
                    flex: 1,
                    fontSize: 13,
                    fontWeight: selected ? "500" : "400",
                    color: palette.text,
                    numberOfLines: 1,
                    textOverflow: "ellipsis",
                  }}
                >
                  {row.title.replace(/\s+/g, " ")}
                </Text>
                {marker ? <Text style={{ fontSize: tokens.typography.micro, color: palette.muted }}>{marker}</Text> : null}
              </BaseButton>
            );
            if (!props.manage || props.busy) return trigger;
            const actions = menu(row, rows, limit, mode === "manual", !!g.project.alias);
            const context = <RowMenu nativePopup={props.nativeRowMenu} trigger={trigger} items={actions} />;
            if (!selected) return context;
            return (
              <View class="relative justify-center">
                {context}
                <View class="absolute right-0.5 top-0 bottom-0 justify-center">
                  <DropdownMenu
                    placement="bottom" align="end"
                    contentStyle={floatingMaterialStyle(scheme, "native")}
                    trigger={
                      <Button variant="ghost" size="xs" iconOnly
                        testID={"sidebar.actions/" + encodeURIComponent(id) + "/" + encodeURIComponent(row.summary.id)}
                        accessibilityLabel={tr("More options") + " · " + row.title}>
                        <Icon icon={Ellipsis} size={14} class={iconClassFor(scheme, "muted")} />
                      </Button>
                    }>
                    {actions.map(action => (
                      <DropdownMenuItem disabled={action.disabled} onSelect={action.onSelect}>
                        {action.label}
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenu>
                </View>
              </View>
            );
          })}
        {!closed && rows.length > visible.length && (
          <BaseButton
            testID={"sidebar.more/" + encodeURIComponent(id)}
            accessibilityLabel={tr("Show more")}
            onPress={() => expand(id, limit + batch)}
            class={`flex-row items-center rounded-(--radius-nav) px-2 hover:bg-nav-hover h-6 ml-2.5 ${SUBTLE_COLOR_TRANSITION}`}
          >
            <Text class="text-xs text-muted-foreground">{tr("Show more")}</Text>
          </BaseButton>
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
            (flag ? tr("Archived") + " · " : "") +
            (props.groups.find((g) => g.project.projectId === row.target.projectId)?.name ?? ""),
        })),
      ),
    ];
  }
  function close() {
    query.set("");
    props.close();
  }

  if (props.demo) {
    return (
      <View style={{ flex: 1, gap: tokens.spacing.xs }}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: tokens.spacing.xs }}>
          <SurfaceButton
            label={tr("Search")}
            icon={Search}
            testID="shell.palette"
            onPress={props.onSearch ?? props.actions[0].onSelect}
          />
          <SurfaceButton
            label={tr("New")}
            icon={Plus}
            onPress={props.newConversation ?? props.actions[1].onSelect}
            disabled={!!props.busy}
          />
          <SurfaceButton
            label={archived() ? tr("Active") : tr("Archived")}
            variant="ghost"
            onPress={() => archived.set(!archived())}
          />
          <SurfaceButton
            variant="ghost"
            label={
              sort() === "updated_at"
                ? tr("Recent")
                : sort() === "priority"
                  ? tr("Priority")
                  : sort() === "manual"
                    ? tr("Manual")
                    : tr("Sort")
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
              {statusText(props.busy)}
            </Text>
          ) : null
        }
        <Scroll fadingEdgeLength={EDGE_FADE} style={{ flex: 1 }}>
          <View style={{ gap: tokens.spacing.sm }}>
            {() => props.groups.filter((g) => !g.hidden).map(demoGroup)}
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

  return (
    <View style={{ flex: 1, minHeight: 0, overflow: "hidden" }}>
      {/* 46pt 无边框窗口顶栏：左侧预留 macOS 交通灯安全区后放收起侧栏，右侧放后退/前进历史箭头（1:1 对齐 Electron） */}
      <TitleBar
        testID="sidebar.titlebar"
        style={{
          height: TITLE_BAR_HEIGHT,
          paddingLeft: workspaceHeaderPaddingLeft({
            nativeTitleBar: true,
            sidebarVisible: false,
            windowMode: windowState()?.mode,
            titleBarLeftInset: titleBar()?.left,
          }),
          paddingRight: 10,
          alignItems: "center",
          justifyContent: "space-between",
        }}
      >
        {props.onCollapseSidebar ? (
          <Button
            variant="ghost"
            size="sm"
            iconOnly
            testID="sidebar.collapse"
            accessibilityLabel={tr("Hide sidebar")}
            tooltip={<Tooltip>{tr("Hide sidebar")}</Tooltip>}
            onPress={props.onCollapseSidebar}
          >
            <Icon icon={PanelLeft} size={15} class={iconClassFor(colorScheme(), "muted")} />
          </Button>
        ) : <View />}
        <View style={{ flexDirection: "row", alignItems: "center", gap: 2 }}>
          <Button
            variant="ghost"
            size="xs"
            iconOnly
            testID="sidebar.nav.back"
            disabled={!props.canGoBack?.()}
            accessibilityLabel={tr("Back")}
            tooltip={<Tooltip>{tr("Back")}</Tooltip>}
            onPress={() => props.onGoBack?.()}
          >
            <Icon icon={ArrowLeft} size={14} class={iconClassFor(colorScheme(), "muted")} />
          </Button>
          <Button
            variant="ghost"
            size="xs"
            iconOnly
            testID="sidebar.nav.forward"
            disabled={!props.canGoForward?.()}
            accessibilityLabel={tr("Forward")}
            tooltip={<Tooltip>{tr("Forward")}</Tooltip>}
            onPress={() => props.onGoForward?.()}
          >
            <Icon icon={ArrowRight} size={14} class={iconClassFor(colorScheme(), "muted")} />
          </Button>
        </View>
      </TitleBar>

      {/* 品牌行与紧凑图标工具（Filter/Sort + Search） */}
      <View class="flex-row items-center pl-3 pr-2.5 pt-0.5 pb-2.5 gap-0.5">
        <Text
          style={{
            flex: 1,
            fontSize: 15,
            fontWeight: "600",
            color: surfacePalette(colorScheme()).text,
            numberOfLines: 1,
            textOverflow: "ellipsis",
          }}
        >
          AReaL Harness
        </Text>
        <DropdownMenu
          placement="bottom"
          align="end"
          contentStyle={floatingMaterialStyle(colorScheme(), "elevated")}
          trigger={
            <Button
              variant="ghost"
              size="sm"
              iconOnly
              testID="sidebar.organize"
              accessibilityLabel={tr("Filter and sort conversations")}
              tooltip={<Tooltip>{tr("Filter & sort")}</Tooltip>}
            >
              <Icon icon={ListFilter} size={15} class={iconClassFor(colorScheme(), "muted")} />
            </Button>
          }
        >
          <DropdownMenuLabel>{tr("Sort by")}</DropdownMenuLabel>
          <DropdownMenuRadioGroup
            value={sort() ?? "updated_at"}
            onChange={(e) => sort.set(e.value as Sort)}
          >
            <DropdownMenuRadioItem
              value="updated_at"
              labelStyle={{ color: surfacePalette(colorScheme()).text }}
            >
              {tr("Recent")}
            </DropdownMenuRadioItem>
            <DropdownMenuRadioItem
              value="priority"
              labelStyle={{ color: surfacePalette(colorScheme()).text }}
            >
              {tr("Priority")}
            </DropdownMenuRadioItem>
            <DropdownMenuRadioItem
              value="manual"
              labelStyle={{ color: surfacePalette(colorScheme()).text }}
            >
              {tr("Manual")}
            </DropdownMenuRadioItem>
          </DropdownMenuRadioGroup>
          <DropdownMenuSeparator />
          <DropdownMenuCheckboxItem
            checked={archived()}
            onChange={(e) => archived.set(e.checked)}
            labelStyle={{ color: surfacePalette(colorScheme()).text }}
          >
            {tr("Show archived")}
          </DropdownMenuCheckboxItem>
        </DropdownMenu>
        <Button
          variant="ghost"
          size="sm"
          iconOnly
          testID="shell.palette"
          accessibilityLabel={tr("Search conversations")}
          tooltip={<Tooltip>{tr("Search (⌘K)")}</Tooltip>}
          onPress={props.onSearch ?? props.actions[0].onSelect}
        >
          <Icon icon={Search} size={15} class={iconClassFor(colorScheme(), "muted")} />
        </Button>
      </View>

      {/* 主操作与顶部应用级入口（New conversation / Tasks） */}
      <View class="px-2 pb-3 gap-0.5">
        <BaseButton
          testID="sidebar.newConversation"
          accessibilityLabel={tr("New conversation")}
          disabled={!!props.busy}
          onPress={props.newConversation ?? props.actions[1].onSelect}
          class={`flex-row items-center gap-2 rounded-(--radius-nav) px-2.5 h-8 hover:bg-nav-hover disabled:opacity-50 ${SUBTLE_COLOR_TRANSITION}`}
        >
          <Icon icon={SquarePen} size={15} class={iconClassFor(colorScheme(), "muted")} />
          <Text
            style={{
              flex: 1,
              fontSize: 13.5,
              fontWeight: "400",
              color: surfacePalette(colorScheme()).text,
              numberOfLines: 1,
              textOverflow: "ellipsis",
            }}
          >
            {tr("New conversation")}
          </Text>
        </BaseButton>
        {props.onOpenSurface ? (
          <BaseButton
            testID="surface.tasks"
            selected={props.activeSurface === "tasks"}
            accessibilityLabel={uiLocale() === "zh-CN" ? "自动化" : "Automations"}
            onPress={() => props.onOpenSurface?.("tasks")}
            class={`flex-row items-center gap-2 rounded-(--radius-nav) px-2.5 h-[30px] hover:bg-nav-hover selected:bg-nav-selected selected:hover:bg-nav-selected-hover ${SUBTLE_COLOR_TRANSITION}`}
            classList={{
              "opacity-65": props.tasksUnavailable,
            }}
          >
            <Icon
              icon={ListTodo}
              size={15}
              class={iconClassFor(
                colorScheme(),
                props.activeSurface === "tasks" ? "default" : "muted",
              )}
            />
            <Text
              style={{
                flex: 1,
                fontSize: 13,
                fontWeight: props.activeSurface === "tasks" ? "500" : "400",
                color: surfacePalette(colorScheme()).text,
                numberOfLines: 1,
                textOverflow: "ellipsis",
              }}
            >
              {uiLocale() === "zh-CN" ? "自动化" : "Automations"}
            </Text>
            {() => props.unreadSchedules?.() ? (
              <Text testID="surface.tasks.unread" class="text-xs font-medium text-foreground tabular-nums">
                {String(props.unreadSchedules())}
              </Text>
            ) : null}
          </BaseButton>
        ) : null}
        {props.onOpenPlugins ? (
          <BaseButton
            testID="surface.plugins"
            accessibilityLabel={tr("Plugins")}
            onPress={props.onOpenPlugins}
            class={`flex-row items-center gap-2 rounded-(--radius-nav) px-2.5 h-[30px] hover:bg-nav-hover ${SUBTLE_COLOR_TRANSITION}`}
          >
            <Icon icon={Plug} size={15} class={iconClassFor(colorScheme(), "muted")} />
            <Text
              style={{
                flex: 1,
                fontSize: 13,
                fontWeight: "400",
                color: surfacePalette(colorScheme()).text,
                numberOfLines: 1,
                textOverflow: "ellipsis",
              }}
            >
              {tr("Plugins")}
            </Text>
          </BaseButton>
        ) : null}
      </View>

      {() =>
        props.busy ? (
          <Text
            accessibilityLiveRegion="polite"
            style={{
              paddingLeft: 12,
              paddingRight: 12,
              paddingBottom: 6,
              fontSize: tokens.typography.meta,
              color: surfacePalette(colorScheme()).muted,
            }}
          >
            {statusText(props.busy)}
          </Text>
        ) : null
      }

      {/* 项目分区标题与打开项目入口（1:1 对齐 Electron 侧栏） */}
      <View class="flex-row items-center pl-3 pr-2 pt-1.5 pb-1.5">
        <Text
          style={{
            flex: 1,
            fontSize: 11.5,
            fontWeight: "500",
            color: surfacePalette(colorScheme()).muted,
          }}
        >
          {tr("Projects")}
        </Text>
        {props.onAddProject ? (
          <Button
            variant="ghost"
            size="sm"
            iconOnly
            testID="sidebar.addProject"
            disabled={props.canAddProject === false || !!props.busy}
            accessibilityLabel={tr("Open project")}
            tooltip={<Tooltip>{tr("Open project")}</Tooltip>}
            onPress={props.onAddProject}
          >
            <Icon icon={Plus} size={14} class={iconClassFor(colorScheme(), "muted")} />
          </Button>
        ) : null}
      </View>

      {/* 可滚动项目 / 会话树 */}
      <Scroll
        testID="sidebar.projects"
        fadingEdgeLength={EDGE_FADE}
        class="flex-1 min-h-0 overflow-hidden px-2"
      >
        <View class="gap-4 pt-0.5 pb-6">
          {() => {
            const visibleGroups = props.groups.filter((g) => !g.hidden);
            if (visibleGroups.length === 0 && props.onAddProject) {
              return (
                <BaseButton
                  testID="sidebar.emptyAddProject"
                  accessibilityLabel={tr("Open a project (optional)")}
                  disabled={props.canAddProject === false || !!props.busy}
                  onPress={props.onAddProject}
                  class={`flex-row items-center gap-2 rounded-(--radius-nav) px-2.5 h-[30px] hover:bg-nav-hover disabled:opacity-50 ${SUBTLE_COLOR_TRANSITION}`}
                >
                  <Text
                    style={{
                      flex: 1,
                      fontSize: 12.5,
                      color: surfacePalette(colorScheme()).muted,
                      numberOfLines: 1,
                      textOverflow: "ellipsis",
                    }}
                  >
                    {tr("Open a project (optional)")}
                  </Text>
                </BaseButton>
              );
            }
            return visibleGroups.map(prodGroup);
          }}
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

export function RestartNotice(props: {
  upgrade?: boolean;
  owner?: import("../chat/types").SessionCapabilities["hostOwner"];
  demo: boolean;
  message: string;
  projectName?: string;
  detail?: import("../../shared/stopDiagnostic").StopDiagnostic;
  busy: boolean;
  retry?: () => void;
}) {
  if (props.upgrade && !props.detail) {
    const label = () => {
      const zh = uiLocale() === "zh-CN";
      if (props.owner === "external_desktop_owner") return zh ? "请在原桌面应用中更新服务" : "Update Host in the desktop app";
      if (props.owner === "managed_service") return zh ? "请通过系统服务管理器更新服务" : "Update Host via service manager";
      return zh ? "空闲时更新后台服务" : "Update Host when idle";
    };
    return (
      <View testID="host.upgrade" class="shrink-0 px-3 py-1">
        {props.retry ? (
          <BaseButton testID="host.upgrade.restart-when-idle" disabled={props.busy}
            class={`h-7 justify-center px-2 rounded-(--radius-nav) hover:bg-nav-hover focus-visible:bg-nav-hover ${SUBTLE_COLOR_TRANSITION}`}
            onPress={props.retry}>
            <Text testID="host.upgrade.message" class="text-xs text-muted-foreground">
              {props.busy ? tr("Checking…") : label()}
            </Text>
          </BaseButton>
        ) : <Text testID="host.upgrade.message" class="text-xs text-muted-foreground">{label()}</Text>}
      </View>
    );
  }
  const detail = props.detail;
  const hint = props.projectName || detail?.projectLabel?.trim();
  const project = hint && !/[a-f0-9]{8}|[\r\n/\\]/i.test(hint) ? hint.slice(0, 24) : "";
  const message = () => detail ? restartMessage(detail) : statusText(props.message);
  const dismissed = signal(false);
  return () => dismissed() ? null : (
    <View testID="host.upgrade" style={{
      flexDirection: "column", borderTopWidth: 1, borderColor: surfacePalette(colorScheme()).border,
      paddingTop: 10, flexShrink: 0, gap: tokens.spacing.sm,
      paddingLeft: props.demo ? 0 : 12, paddingRight: props.demo ? 0 : 12, paddingBottom: props.demo ? 0 : 8,
    }}>
      <Text testID="host.upgrade.message" style={{ width: "100%", numberOfLines: 4, textOverflow: "ellipsis", fontSize: 12, color: surfacePalette(colorScheme()).muted }}>
        {message()}{project ? "\n" + project : ""}
      </Text>
      <Button testID="host.upgrade.dismiss" variant="outline" size="sm" onPress={() => dismissed.set(true)}>
        {tr("Dismiss")}
      </Button>
      {props.retry ? (
        <BaseButton
          testID="host.upgrade.restart-when-idle"
          disabled={props.busy}
          onPress={props.retry}
          class={`h-[30px] w-full justify-center rounded-(--radius-nav) px-2.5 bg-border hover:bg-nav-hover ${SUBTLE_COLOR_TRANSITION}`}
        >
          <Text style={{ fontSize: tokens.typography.micro, color: surfacePalette(colorScheme()).text }}>
            {props.busy ? tr("Checking…") : detail?.category === "globalStopPending" ? tr("Check stop status") : detail ? tr("Retry if idle") : tr("Restart Host if idle")}
          </Text>
        </BaseButton>
      ) : null}
    </View>
  );
}
