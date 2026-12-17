import { Maximize2, Minimize2 } from "lucide-react";
import { PanelPresence } from "./PanelPresence.js";
import { SidePaneFrame } from "@areal/ui/compositions";
import { observeResize } from "@areal/ui/observe-resize";
import { useI18n } from "../i18n/IntlProvider.js";
import { useLayoutEffect, useRef, useState, type ReactNode, type PointerEvent } from "react";
import { SideChatIcon as MessageCircle, SearchIcon as Search } from "../interfaceIcons.js";
import { SidePanelIcon } from "../homeChromeIcons.js";
import {
  BrowserPanelIcon,
  FilesPanelIcon,
  ReviewPanelIcon,
  TerminalPanelIcon,
  FullViewPanelIcon,
  AddPanelIcon,
} from "./panelIcons.js";
import {
  DndContext,
  PointerSensor,
  KeyboardSensor,
  closestCenter,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import {
  SortableContext,
  horizontalListSortingStrategy,
  sortableKeyboardCoordinates,
  arrayMove,
} from "@dnd-kit/sortable";
import { Tabs, TabsList, TabsTrigger } from "../components/ui/tabs.js";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
} from "../components/ui/dropdown-menu.js";
import { Button } from "../components/ui/button.js";
import { SidePaneTabOverview } from "./SidePaneTabOverview.js";
import { SortableSidePaneTabTrigger } from "./SidePaneTabTrigger.js";
import { isBrowserTab } from "./useBrowserWorkspace.js";
import { SidePaneLauncher } from "./SidePaneLauncher.js";
import type { WorkspaceSidePaneTab, RecentClosedSidePaneTab } from "./sidePaneModel.js";

export const SIDE_PANE_TITLES: Record<string, string> = {
  changes: "审查",
  files: "文件",
  terminal: "终端",
  preview: "浏览器",
  "side-chat": "侧边聊天",
  "side-chat-history": "历史旁路讨论",
  subagents: "子代理",
  context: "上下文",
  processes: "进程",
  plan: "执行计划",
  permissions: "已保存授权",
  workgroups: "工作组",
  "edit-goal": "编辑目标",
  trajectory: "调用轨迹",
  subtasks: "子任务",
  usage: "用量",
  queue: "队列",
  settings: "设置",
  "task-resources": "任务资源",
  "image-annotation": "图片标注",
};

export function SidePane({
  workspaceKey,
  ownerTaskId,
  active,
  names,
  onSelect,
  onChange,
  onHide,
  render,
  dirtyFiles,
  canClose,
  auxiliary,
  titleFor,
  workspaceView,
  previewTabId,
  onKeepTab,
  transient = false,
  hideDisabled = false,
  onNewSide,
  sideCreationUnconfirmed = false,
  retainedPanels = [],
}: {
  workspaceView?: {
    mode: "split" | "panel" | "conversation";
    title: string;
    onChange: (mode: "split" | "panel" | "conversation") => void;
    navigation?: ReactNode;
    actions?: ReactNode;
  };
  workspaceKey: string;
  ownerTaskId: string | null;
  active: string;
  names: string[];
  previewTabId?: string;
  onKeepTab?: (id: string) => void;
  transient?: boolean;
  hideDisabled?: boolean;
  onNewSide?: () => void;
  sideCreationUnconfirmed?: boolean;
  retainedPanels?: { id: string; visible: boolean; content: ReactNode }[];
  onSelect: (name: string) => void;
  onChange: (names: string[]) => void;
  onHide: () => void;
  render: (name: string) => ReactNode;
  dirtyFiles: Record<string, boolean>;
  canClose: (names: string[]) => boolean | Promise<boolean>;
  auxiliary?: ReactNode;
  titleFor?: (name: string) => string | undefined;
}) {
  const { t } = useI18n();
  const fullView = !!workspaceView && workspaceView.mode !== "split";
  const conversationActive = workspaceView?.mode === "conversation";
  const browserChrome =
    !!ownerTaskId &&
    !conversationActive &&
    (isBrowserTab(active) || active === "preview") &&
    !transient;
  const panel = useRef<HTMLElement>(null);
  const mounted = useRef(true);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const tabList = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const list = tabList.current;
    if (!list || !active) return;
    const root = list.closest(".side-pane-tabs-root");
    const edges = () => {
      if (!root) return;
      const left = root.toggleAttribute("data-left", list.scrollLeft > 1);
      const right = root.toggleAttribute(
        "data-right",
        list.scrollWidth - list.clientWidth - list.scrollLeft > 1,
      );
      if (left || right) root.setAttribute("data-layout-role", "fade-mask");
      else root.removeAttribute("data-layout-role");
    };
    const reveal = () => {
      edges();
      if (list.scrollWidth <= list.clientWidth) return;
      const selected = list.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
      if (!selected) return;
      const bounds = list.getBoundingClientRect();
      const tab = selected.getBoundingClientRect();
      if (tab.left < bounds.left) list.scrollLeft += tab.left - bounds.left;
      else if (tab.right > bounds.right) list.scrollLeft += tab.right - bounds.right;
    };
    reveal();
    list.addEventListener("scroll", edges);
    const disconnect = observeResize(list, reveal, { flush: "none" });
    return () => {
      disconnect();
      list.removeEventListener("scroll", edges);
    };
  }, [active, conversationActive, names, transient]);
  const closingFocusedTab = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (closingFocusedTab.current === null || names.includes(closingFocusedTab.current)) return;
    closingFocusedTab.current = null;
    // Restore keyboard navigation only after a focused tab was actually removed.
    const target = panel.current?.querySelector<HTMLElement>(
      '[role="tab"][aria-selected="true"], [data-side-pane-open-tab-item]',
    );
    target?.focus();
  }, [names]);
  const initialWidth = Number(localStorage.getItem("areal-gui:side-width"));
  const [width, setWidth] = useState(initialWidth >= 25 && initialWidth <= 65 ? initialWidth : 45);
  const [closed, setClosed] = useState<RecentClosedSidePaneTab[]>([]);
  const [tabOverviewOpen, setTabOverviewOpen] = useState(false);
  const newTabButton = useRef<HTMLButtonElement>(null);
  const known = useRef(new Map<string, WorkspaceSidePaneTab>());
  const owner = `${workspaceKey}:${ownerTaskId ?? ""}`;
  const currentOwner = useRef(owner);
  currentOwner.current = owner;
  useLayoutEffect(() => {
    known.current.clear();
    setClosed([]);
    setTabOverviewOpen(false);
    closingFocusedTab.current = null;
  }, [owner]);
  const tabs = names.map((name) => {
    if (!known.current.has(name))
      known.current.set(name, {
        id: name,
        title: name.startsWith("file:")
          ? name.slice(5).split("/").pop()!
          : (SIDE_PANE_TITLES[name] ?? name),
        openedAt: Date.now(),
        ownerTaskId,
        workspaceKey,
      });
    const tab = known.current.get(name)!;
    return {
      ...tab,
      title:
        (titleFor?.(name) ?? tab.title) +
        (name.startsWith("file:") && dirtyFiles[name.slice(5)] ? " •" : ""),
    };
  });
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const current = useRef({ names, active });
  current.current = { names, active };
  const closing = useRef(new Set<string>());
  const allowClose = async (ids: string[]) => {
    if (ids.some((id) => closing.current.has(id))) return false;
    ids.forEach((id) => closing.current.add(id));
    try {
      return await canClose(ids);
    } finally {
      ids.forEach((id) => closing.current.delete(id));
    }
  };
  const close = async (id: string) => {
    const closingOwner = currentOwner.current;
    if (!(await allowClose([id])) || !mounted.current || closingOwner !== currentOwner.current)
      return;
    if (
      document.activeElement
        ?.closest("[data-side-pane-tab-id]")
        ?.getAttribute("data-side-pane-tab-id") === id
    ) {
      closingFocusedTab.current = id;
    }
    const tab = known.current.get(id)!;
    if (
      !id.startsWith("terminal:") &&
      !isBrowserTab(id) &&
      !id.startsWith("side:") &&
      !id.startsWith("side-resource:")
    )
      setClosed((previous) =>
        [{ tab, closedAt: Date.now() }, ...previous.filter((p) => p.tab.id !== id)].slice(0, 20),
      );
    const remaining = current.current.names.filter((name) => name !== id);
    if (!remaining.length) setTabOverviewOpen(false);
    onChange(remaining);
    if (!remaining.length) onHide();
    else if (current.current.active === id) onSelect(remaining.at(-1)!);
  };
  const closeGroup = async (keep?: string) => {
    const closingOwner = currentOwner.current;
    const targets = names.filter((name) => name !== keep);
    if (!(await allowClose(targets)) || !mounted.current || closingOwner !== currentOwner.current)
      return;
    setClosed((previous) =>
      [
        ...tabs
          .filter(
            (t) =>
              t.id !== keep &&
              !t.id.startsWith("terminal:") &&
              !isBrowserTab(t.id) &&
              !t.id.startsWith("side:") &&
              !t.id.startsWith("side-resource:"),
          )
          .map((tab) => ({ tab, closedAt: Date.now() })),
        ...previous.filter((p) => !names.includes(p.tab.id)),
      ].slice(0, 20),
    );
    const remaining = current.current.names.filter((name) => !targets.includes(name));
    if (!remaining.length) setTabOverviewOpen(false);
    onChange(remaining);
    if (!remaining.length) onHide();
    else if (targets.includes(current.current.active)) onSelect(keep ?? remaining.at(-1)!);
  };
  const resize = (event: PointerEvent<HTMLDivElement>) => {
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const mac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);
  const browserItem = {
    id: "browser",
    panel: "preview",
    label: t(browserChrome ? "browser.chrome.new" : "panel.browser"),
    shortcut: mac ? "⌘T" : "Ctrl+T",
    icon: BrowserPanelIcon,
    onOpen: () => onSelect("preview"),
  };
  const items = [
    ...(browserChrome ? [browserItem] : []),
    ...(onNewSide
      ? [
          {
            id: "side",
            panel: "side-chat",
            label: t(sideCreationUnconfirmed ? "chat.side.inspectCreation" : "chat.side.title"),
            shortcut: "",
            icon: MessageCircle,
            onOpen: onNewSide,
          },
        ]
      : []),
    {
      id: "review",
      panel: "changes",
      label: t("panel.review"),
      shortcut: mac ? "⌃⇧G" : "Ctrl+Shift+G",
      icon: ReviewPanelIcon,
      onOpen: () => onSelect("changes"),
    },
    ...(ownerTaskId
      ? [
          {
            id: "terminal",
            panel: "terminal",
            label: t("terminal.title"),
            shortcut: mac ? "⌃`" : "Ctrl+`",
            icon: TerminalPanelIcon,
            onOpen: () => onSelect("terminal"),
          },
        ]
      : []),
    ...(!browserChrome ? [browserItem] : []),
    {
      id: "files",
      panel: "files",
      label: t("panel.files"),
      shortcut: mac ? "⌘P" : "Ctrl+P",
      icon: FilesPanelIcon,
      onOpen: () => onSelect("files"),
    },
  ].filter(
    (item) =>
      item.id === "side" ||
      item.id === "terminal" ||
      item.id === "browser" ||
      !names.includes(item.panel),
  );
  return (
    <PanelPresence panel={panel} owner={owner} open={Boolean(active)} widthPercent={width}>
      <div
        data-layout-role="edge-resizer"
        className="side-pane-resize"
        hidden={fullView}
        role="separator"
        aria-label="调整侧边面板宽度"
        aria-orientation="vertical"
        aria-valuemin={25}
        aria-valuemax={65}
        aria-valuenow={Math.round(width)}
        tabIndex={0}
        onPointerDown={resize}
        onPointerMove={(event) => {
          if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
          const rect = panel.current!.parentElement!.getBoundingClientRect();
          const next = Math.min(
            65,
            Math.max((240 / rect.width) * 100, ((rect.right - event.clientX) / rect.width) * 100),
          );
          setWidth(next);
          localStorage.setItem("areal-gui:side-width", String(next));
        }}
        onKeyDown={(event) => {
          if (!["ArrowLeft", "ArrowRight"].includes(event.key)) return;
          event.preventDefault();
          const next = Math.min(65, Math.max(25, width + (event.key === "ArrowLeft" ? 2 : -2)));
          setWidth(next);
          localStorage.setItem("areal-gui:side-width", String(next));
        }}
      />
      <div className="side-pane-tabbar" data-browser={browserChrome || undefined}>
        {fullView && workspaceView.navigation}
        {transient ? (
          <strong className="flex-1 px-3 text-ui-sm">
            {titleFor?.(active) ?? SIDE_PANE_TITLES[active] ?? active}
          </strong>
        ) : (
          <div
            className="side-pane-tabs-root"
            style={{
              width: Math.max(
                0,
                tabs.length * (browserChrome ? 170 : 240) - 2 + (fullView ? 220 : 0),
              ),
            }}
          >
            <Tabs
              value={conversationActive ? "__conversation" : active}
              onValueChange={(id) =>
                id === "__conversation" ? workspaceView?.onChange("conversation") : onSelect(id)
              }
              className="min-w-0 flex-1"
            >
              <DndContext
                sensors={sensors}
                collisionDetection={closestCenter}
                onDragEnd={({ active, over }) => {
                  if (over && active.id !== over.id)
                    onChange(
                      arrayMove(
                        names,
                        names.indexOf(String(active.id)),
                        names.indexOf(String(over.id)),
                      ),
                    );
                }}
              >
                <SortableContext items={names} strategy={horizontalListSortingStrategy}>
                  <TabsList
                    ref={tabList}
                    variant="strip"
                    className="min-w-0 flex-1 overflow-x-auto overflow-y-hidden"
                    aria-label={t("browser.chrome.tabs")}
                  >
                    {fullView && (
                      <TabsTrigger
                        value="__conversation"
                        className="max-w-52 shrink-0"
                        aria-label={workspaceView.title}
                      >
                        <MessageCircle className="size-4 shrink-0" />
                        <span className="truncate">{workspaceView.title}</span>
                      </TabsTrigger>
                    )}
                    {tabs.map((tab) => (
                      <SortableSidePaneTabTrigger
                        key={tab.id}
                        tab={tab}
                        title={tab.title}
                        closeTabLabel={t("browser.chrome.close", { title: tab.title })}
                        closeTabMenuLabel={t("browser.chrome.closeTab")}
                        closeOtherTabsLabel={t("browser.chrome.others")}
                        closeAllTabsLabel={t("browser.chrome.all")}
                        diffBadgeLabel="改动"
                        isActive={!conversationActive && active === tab.id}
                        isPreview={tab.id === previewTabId}
                        onDoubleClick={() => {
                          onKeepTab?.(tab.id);
                          workspaceView?.onChange(fullView ? "split" : "panel");
                        }}
                        onKeepTab={onKeepTab}
                        onCloseTab={close}
                        onCloseOtherTabs={closeGroup}
                        onCloseAllTabs={() => closeGroup()}
                        canCloseOtherTabs={tabs.length > 1}
                      />
                    ))}
                  </TabsList>
                </SortableContext>
              </DndContext>
            </Tabs>
          </div>
        )}
        {/* 任务操作菜单按钮放在 .side-pane-tabbar 同行内且在 role="tablist" 之外，避免换行与 ARIA 违规。 */}
        {!transient && fullView && workspaceView.actions}
        {!transient && tabs.length > 0 && (
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  ref={newTabButton}
                  size="icon"
                  variant="ghost"
                  aria-label={t("panel.openTab")}
                >
                  <AddPanelIcon />
                </Button>
              }
            />
            <DropdownMenuContent align="end" finalFocus={tabOverviewOpen ? false : undefined}>
              {items.map((item) => (
                <DropdownMenuItem key={item.id} onClick={item.onOpen}>
                  <item.icon />
                  {item.label}
                  {item.shortcut && (
                    <kbd className="side-pane-launcher-shortcut">{item.shortcut}</kbd>
                  )}
                </DropdownMenuItem>
              ))}
              <DropdownMenuSeparator />
              <DropdownMenuItem onClick={() => setTabOverviewOpen(true)}>
                <Search />
                {t("panel.search")}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        {!transient && tabs.length > 0 && (
          <SidePaneTabOverview
            tabs={tabs}
            activeTabId={active}
            recentClosedTabs={closed.filter((c) => !names.includes(c.tab.id))}
            menuEntry={{
              open: tabOverviewOpen,
              onOpenChange: setTabOverviewOpen,
              anchor: newTabButton,
            }}
            labels={{
              title: t("panel.search"),
              searchPlaceholder: t("panel.search") + "…",
              openTabs: t("panel.openTabs"),
              recentlyClosedTabs: t("panel.closed"),
              noResults: t("panel.none"),
              closeTab: (title) => t("browser.chrome.close", { title }),
              relativeTime: (timestamp) =>
                Date.now() - timestamp < 60000
                  ? t("panel.justNow")
                  : t("panel.minutesAgo", { count: Math.floor((Date.now() - timestamp) / 60000) }),
            }}
            onActivateTab={onSelect}
            onCloseTab={close}
            onReopenClosedTab={(id) => {
              onSelect(id);
              setClosed((previous) => previous.filter((p) => p.tab.id !== id));
            }}
          />
        )}
        {browserChrome && workspaceView && (
          <SidePaneFrame.BrowserButton
            className="ml-auto"
            title={t(fullView ? "browser.chrome.collapse" : "browser.chrome.expand")}
            aria-label={t(fullView ? "browser.chrome.collapse" : "browser.chrome.expand")}
            aria-pressed={fullView}
            onClick={() => workspaceView.onChange(fullView ? "split" : "panel")}
          >
            {fullView ? <Minimize2 /> : <Maximize2 />}
          </SidePaneFrame.BrowserButton>
        )}
        {!browserChrome && workspaceView && (
          <Button
            size="icon"
            variant="ghost"
            className="ml-auto"
            aria-label={fullView ? "退出完整视图" : "进入完整视图"}
            aria-pressed={fullView}
            onClick={() => workspaceView.onChange(fullView ? "split" : "panel")}
          >
            <FullViewPanelIcon expanded={fullView} />
          </Button>
        )}
        {(!browserChrome || !workspaceView) && (
          <Button
            className={workspaceView ? undefined : "ml-auto"}
            size="icon"
            variant="ghost"
            disabled={hideDisabled}
            aria-label={fullView ? "进入分屏视图" : "关闭面板"}
            onClick={() => (fullView ? workspaceView.onChange("split") : onHide())}
          >
            <SidePanelIcon />
          </Button>
        )}
      </div>
      <SidePaneFrame.Layout data-file-preview={active.startsWith("file:") || undefined}>
        <SidePaneFrame.Content
          fullHeight={
            active === "launcher" ||
            [
              "preview",
              "terminal",
              "changes",
              "files",
              "side-chat",
              "image-annotation",
              "trajectory",
            ].includes(active) ||
            active.startsWith("file:") ||
            active.startsWith("terminal:") ||
            active.startsWith("side:") ||
            active.startsWith("side-resource:") ||
            isBrowserTab(active)
          }
        >
          {retainedPanels.map((pane) => (
            <div
              key={pane.id}
              className="side-pane-retained-content"
              style={{
                display: pane.visible ? "flex" : "none",
                flex: 1,
                minHeight: 0,
                height: "100%",
                flexDirection: "column",
              }}
            >
              {pane.content}
            </div>
          ))}
          {active &&
            !retainedPanels.some((pane) => pane.visible) &&
            (active === "launcher" ? <SidePaneLauncher items={items} /> : render(active))}
        </SidePaneFrame.Content>
        {auxiliary && (
          <SidePaneFrame.Auxiliary aria-label="文件列表">{auxiliary}</SidePaneFrame.Auxiliary>
        )}
      </SidePaneFrame.Layout>
    </PanelPresence>
  );
}
