import { cleanup } from "nsh";
import { bookmarksPlugin } from "../features/bookmarks/desktop/plugin";
import { ChatFeature } from "../features/chat/ChatFeature";
import type { SlotContext } from "../shared/slotContext";
import { REGISTERED_FEATURE_MODULES } from "../shared/slotRegistry";
import { AppShell, type AppShellProps, type AppShellSlotObserver } from "./AppShell";
import { ObserveWorkbenchMode, type RightWorkbenchMode } from "./RightWorkbenchTabBar";

// Bind the static desktop modules to this window's existing workbench and file navigation.
// No global active project, window or editor is shared between mounts.
export function DesktopShell(props: AppShellProps) {
  let controls: Parameters<NonNullable<AppShellSlotObserver["onSlotControlsReady"]>>[0] | undefined;
  let selected: (() => RightWorkbenchMode) | undefined;
  let chat: Parameters<typeof ChatFeature>[0] | undefined;
  const panes = new Map<string, SlotContext>();
  const modules = {
    ...REGISTERED_FEATURE_MODULES,
    bookmarks: bookmarksPlugin({
      toggleTab(key) {
        if (selected?.() === key && panes.get(key)?.isCurrent()) controls?.closeWorkbench();
        else controls?.openRightPaneTab(key);
      },
      openFile(path, line) { chat?.onOpenFile?.(path, line); },
    }),
    ...props.featureModules,
  };
  const observer: AppShellSlotObserver = {
    ...props.slotObserver,
    onSlotControlsReady(value) {
      controls = value;
      props.slotObserver?.onSlotControlsReady?.(value);
    },
    onSlotContextCreated(ctx, handle) {
      if (ctx.slotKind === "RightPaneTab") {
        const key = "plugin:" + ctx.slotId;
        panes.set(key, ctx);
        ctx.onDispose(() => { if (panes.get(key) === ctx) panes.delete(key); });
      }
      props.slotObserver?.onSlotContextCreated?.(ctx, handle);
    },
  };
  const slots = {
    ...props.slots,
    chat(current: Parameters<typeof ChatFeature>[0]) {
      chat = current;
      cleanup(() => { if (chat === current) chat = undefined; });
      return (props.slots?.chat ?? ChatFeature)(current);
    },
  };
  return (
    <ObserveWorkbenchMode.Provider value={mode => { selected = mode; }}>
      <AppShell {...props} featureModules={modules} slotObserver={observer} slots={slots} />
    </ObserveWorkbenchMode.Provider>
  );
}
