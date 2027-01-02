import { cleanup, colorScheme, computed, effect, Scroll, signal, Text, untracked, View, WebView, type InputRef } from "nsh";
import { Input } from "nsh/base";
import { Button, DropdownMenu, DropdownMenuItem, Tooltip } from "nsh-longbridge";
import { Icon } from "nsh-icon";
import {
  ArrowRight,
  ChevronLeft,
  ChevronRight,
  CodeXml,
  Cookie,
  ExternalLink,
  Glasses,
  Globe,
  MoreHorizontal,
  Plus,
  RotateCw,
  Trash2,
  X,
} from "nsh-icon-lucide";
import { iconClassFor } from "../../ui-kit/design";
import { floatingMaterialStyle } from "../../ui-kit/material";
import { createFeatureI18n } from "../../shared/featureI18n";
import { tr } from "../../shared/i18n";
import type { SlotContext } from "../../shared/slotContext";
import { displayBrowserHost, normalizeBrowserAddress } from "./address";
import { BrowserPool, type Tab } from "./pool";
import { browserProvider } from "./provider";
import type { DomainTransport } from "../../shared/domainTransport";
import type { BrowserCommand, BrowserPort, ViewIdentity, PickCitation } from "./port";

const { t } = createFeatureI18n("browser", {
  "zh-CN": {
    "New Incognito Tab": "新建隐私标签页",
    "New Tab": "新建标签页",
    Stop: "停止",
    "Clear Data": "清除数据",
    "Open in External Browser": "在外部浏览器打开",
    "Clear this site": "清除此站点数据",
    "Clear all sites": "清除全部站点数据",
    "Import Cookies for This Site": "导入此站点登录状态",
    "Imported {count} cookies for this site into the shared browser profile.": "已为此站点导入 {count} 项登录状态到共享配置。",
    "No matching cookies found for this site.": "未找到此站点的可导入登录状态。",
    "Keychain access was denied. No cookies were imported.": "钥匙串授权已拒绝，未导入任何登录状态。",
    "Browser cookie database is busy. Try again shortly.": "外部浏览器数据库正忙，请稍后重试。",
    "Cookie import was cancelled because the page changed.": "页面已变化，已取消导入登录状态。",
    "Cookie import was cancelled because the page changed after writing {count} cookies into the shared browser profile.":
      "页面已变化，已取消导入登录状态，但已向共享配置写入 {count} 项登录状态。",
    "Cookie import timed out after writing {count} cookies into the shared browser profile.":
      "导入登录状态超时，已向共享配置写入 {count} 项登录状态。",
    "Cookie import was cancelled after writing {count} cookies into the shared browser profile.":
      "导入登录状态已取消，已向共享配置写入 {count} 项登录状态。",
    "Cookie import failed ({reason}) after writing {count} cookies into the shared browser profile.":
      "导入登录状态失败（{reason}），已向共享配置写入 {count} 项登录状态。",
    "Cookie import is not available for this site.": "当前站点不支持导入登录状态。",
    "This incognito tab keeps its cookies separate.": "此隐私标签页的登录状态与其他标签页隔离。",
    "Clearing site data can sign you out across projects in this app.": "清除站点数据可能会让你在所有项目中退出登录。",
    "This page stopped responding.": "页面已停止响应。",
    OK: "确定",
    "Pick element": "选取元素",
    "Allow capture": "允许截图",
    "Disable capture": "禁用截图",
  },
});

type Props = {
  context: () => SlotContext | undefined;
  visible: () => boolean;
  port: BrowserPort;
  onFocus(): void;
  onMount?(): void;
  onStateChange?: (summary: { tabCount: number }) => void;
  transport?: DomainTransport;
  currentProject(): string | null;
  serviceGeneration(id: string): string | null;
  composing(): boolean;
  reveal(): void;
  preparePick?(): ((png: string, citation: PickCitation, current: () => boolean) => Promise<boolean>) | undefined;
};

function Action(props: { id: string; label: string; icon: string; press(): void; disabled?: boolean }) {
  return (
    <Button
      testID={"browser." + props.id}
      variant="ghost"
      size="xs"
      iconOnly
      accessibilityLabel={props.label}
      tooltip={<Tooltip>{props.label}</Tooltip>}
      disabled={props.disabled}
      onPress={props.press}
    >
      <Icon icon={props.icon} size={14} class={iconClassFor(colorScheme(), "muted")} />
    </Button>
  );
}

export function BrowserWorkbench(props: Props) {
  const pool = new BrowserPool(props.port);
  const project = computed(() => props.currentProject() ?? "");
  const list = signal<Tab[]>([]);
  const live = signal<{ tab: Tab; view: ViewIdentity }[]>([]);
  const selected = signal<Tab | undefined>(undefined);
  const version = signal(0);
  const message = signal("");
  const importNotice = signal("");
  const menu = signal<"clear" | "">("");
  const prompt = signal("");
  let urlInput: InputRef | undefined;
  const touch = () => version.update((v) => v + 1);
  const state = (tab = selected()) => {
    version();
    return tab?.state ?? {};
  };
  const address = () => {
    version();
    return selected()?.draft ?? selected()?.pendingUrl ?? state().url ?? "";
  };
  const visible = () => props.visible() && !!project();
  const refresh = () => {
    const pid = project();
    const projectTabs = pool.tabs.filter((t) => t.projectId === pid);
    selected.set(pool.current(pid));
    list.set(projectTabs);
    live.set(pool.tabs.flatMap((tab) => (tab.view ? [{ tab, view: tab.view }] : [])));
    menu.set("");
    prompt.set(selected()?.state.dialog?.initial ?? "");
    props.onStateChange?.({ tabCount: projectTabs.length });
    touch();
  };
  const provider = props.transport && browserProvider({
    pool, port: props.port, transport: props.transport, composing: props.composing,
    currentProject: props.currentProject, serviceGeneration: props.serviceGeneration, reveal: props.reveal,
    refresh: () => untracked(refresh),
  });
  cleanup(() => provider?.dispose());
  const change = (fn: () => void) => {
    message.set("");
    importNotice.set("");
    try {
      fn();
    } catch (e) {
      message.set(e instanceof Error ? e.message : tr("Browser unavailable"));
    }
    refresh();
  };
  const open = (ephemeral = false, url?: string) => change(() => pool.open(project(), ephemeral, url));
  const openAndFocus = (ephemeral = false, url?: string) => {
    open(ephemeral, url);
    urlInput?.focus();
  };
  effect(() => {
    const pid = project();
    // The pane can become visible before BrowserSlot has installed its lease.
    // Track both signals so a late lease opens the initial tab exactly once.
    const show = visible() && props.context()?.isCurrent();
    untracked(() => {
      if (show) {
        const tab = pool.current(pid);
        if (tab) change(() => pool.activate(tab));
        else open();
      } else refresh();
    });
  });
  cleanup(() => pool.dispose());

  const busyOps = new WeakMap<Tab, number>();
  const enterBusy = (tab: Tab) => {
    busyOps.set(tab, (busyOps.get(tab) ?? 0) + 1);
    tab.busy = true;
  };
  const leaveBusy = (tab: Tab) => {
    const remaining = Math.max(0, (busyOps.get(tab) ?? 1) - 1);
    busyOps.set(tab, remaining);
    tab.busy = remaining > 0;
  };

  async function send(tab: Tab | undefined, command: BrowserCommand) {
    const view = tab?.view;
    if (!tab || !view || tab.pinned) return;
    enterBusy(tab);
    try {
      const reply = await props.port.send(view, command);
      if (view === tab.view && reply.error) {
        if (reply.error === "SLOT_UNAVAILABLE" && command.op === "navigate") tab.pendingUrl = command.url;
        else if (reply.error === "SLOT_UNAVAILABLE") tab.state.error = reply.error;
        else if (tab === selected()) message.set(reply.error);
      }
    } catch {
      if (view === tab.view && tab === selected()) message.set(tr("Browser unavailable"));
    } finally {
      if (view === tab.view) {
        leaveBusy(tab);
        touch();
      }
    }
  }
  function submit() {
    const tab = selected();
    if (!tab || tab.pinned || !props.context()?.isCurrent()) return;
    const parsed = normalizeBrowserAddress(address());
    if (!parsed.ok) {
      message.set(parsed.reason);
      return;
    }
    message.set("");
    importNotice.set("");
    tab.draft = undefined;
    tab.restoreScroll = undefined;
    if (tab.state.error && tab.state.ready === false) {
      message.set(tab.state.error);
      return;
    }
    tab.pendingUrl = parsed.url;
    tab.state.error = undefined;
    touch();
  }
  async function pick() {
    const tab = selected(), view = tab?.view;
    const epoch = tab?.state.docEpoch, origin = tab?.state.origin;
    const attach = props.preparePick?.();
    if (!attach || !tab || !view || epoch === undefined || !origin || tab.pinned || tab.busy) return;
    const current = () => visible() && selected() === tab && tab.view === view && tab.state.docEpoch === epoch;
    tab.pinned = true;
    try {
      const result = await props.port.send(view, { op:"agent", command:{ op:"pick", origin, docEpoch:epoch } });
      if (!current()) return;
      if (!result.png || !result.citation || !(await attach(result.png,result.citation,current)))
        message.set(result.code ?? tr("Browser unavailable"));
    } catch {
      if (current()) message.set(tr("Browser unavailable"));
    } finally {
      tab.pinned = false;
      touch();
    }
  }
  async function importCookies() {
    const tab = selected();
    const view = tab?.view;
    const expectedDocEpoch = tab?.state.docEpoch;
    const expectedOrigin = tab?.state.origin;
    if (
      !tab ||
      !view ||
      tab.ephemeral ||
      tab.pinned ||
      tab.busy ||
      expectedDocEpoch === undefined ||
      !expectedOrigin
    ) {
      return;
    }
    message.set("");
    importNotice.set("");
    menu.set("");
    enterBusy(tab);
    touch();
    try {
      const reply = await props.port.send(view, {
        op: "importChromeCookies",
        expectedDocEpoch,
        expectedOrigin,
      });
      if (view !== tab.view || selected() !== tab) return;
      const written = typeof reply.written === "number" && reply.written > 0 ? reply.written : 0;
      if (reply.error) {
        if (written > 0) {
          const template =
            reply.error === "TIMEOUT"
              ? t("Cookie import timed out after writing {count} cookies into the shared browser profile.")
              : reply.error === "CANCELLED"
                ? t("Cookie import was cancelled after writing {count} cookies into the shared browser profile.")
                : t("Cookie import failed ({reason}) after writing {count} cookies into the shared browser profile.");
          message.set(template.replace("{reason}", reply.error).replace("{count}", String(written)));
        } else {
          message.set(reply.error);
        }
        return;
      }
      if (reply.status === "ok") {
        importNotice.set(
          written > 0
            ? t("Imported {count} cookies for this site into the shared browser profile.").replace(
                "{count}",
                String(written),
              )
            : t("No matching cookies found for this site."),
        );
      } else if (reply.status === "denied") {
        importNotice.set(t("Keychain access was denied. No cookies were imported."));
      } else if (reply.status === "busy") {
        importNotice.set(t("Browser cookie database is busy. Try again shortly."));
      } else if (reply.status === "cancelled") {
        importNotice.set(
          written > 0
            ? t("Cookie import was cancelled because the page changed after writing {count} cookies into the shared browser profile.").replace(
                "{count}",
                String(written),
              )
            : t("Cookie import was cancelled because the page changed."),
        );
      } else {
        importNotice.set(t("Cookie import is not available for this site."));
      }
    } catch {
      if (view === tab.view && selected() === tab) message.set(tr("Browser unavailable"));
    } finally {
      if (view === tab.view) {
        leaveBusy(tab);
        touch();
      }
    }
  }
  async function close(tab: Tab) {
    if (tab.busy || tab.pinned || tab.state.pinned) return;
    if (tab.agent) {
      tab.pinned = true;
      try { if (!await provider?.revoke(tab)) return; }
      catch { message.set(tr("Browser unavailable")); return; }
      finally { tab.pinned = false; }
    }
    change(() => {
      pool.close(tab);
      if (!pool.current(project())) pool.open(project());
    });
  }

  // Each owns exactly one immutable view identity. KVO snapshots update the
  // chrome without replacing the holder or rerunning registration.
  function Holder({ tab, view }: { tab: Tab; view: ViewIdentity }) {
    props.onMount?.();
    const hidden = () => !visible() || tab !== selected();
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let parked: boolean | undefined;
    let misses = 0;
    const current = () => !disposed && tab.view === view;
    const syncVisibility = (hide: boolean) => {
      if (parked === hide) return;
      parked = hide;
      void props.port.send(view, { op: "park", hidden: hide }).then(
        (r) => {
          if (r.error) parked = undefined;
        },
        () => {
          parked = undefined;
        },
      );
    };
    effect(() => syncVisibility(hidden()));
    async function poll() {
      try {
        const next = await props.port.send(view, { op: "state" });
        if (!current()) return;
        if (next.error === "SLOT_UNAVAILABLE") {
          if (++misses === 25) {
            tab.state.error = tr("Browser unavailable");
            touch();
          }
          return;
        }
        if (!next.ready && next.error) {
          tab.pendingUrl = undefined;
          tab.restoreScroll = undefined;
        }
        misses = 0;
        syncVisibility(hidden());
        if (tab.agent && tab.pinned) return;
        if (tab.agent) await provider?.invalidated(tab, next);
        if (!current()) return;
        if (next.dialog && !tab.state.dialog && !hidden()) prompt.set(next.dialog.initial);
        if (JSON.stringify(tab.state) !== JSON.stringify(next)) {
          tab.state = next;
          touch();
        }
        if (next.onNewWindow && !hidden() && props.context()?.isCurrent()) {
          const parsed = normalizeBrowserAddress(next.onNewWindow);
          if (parsed.ok) open(tab.ephemeral, parsed.url);
        }
        if (!tab.pinned && next.ready && tab.pendingUrl) {
          const url = tab.pendingUrl;
          tab.pendingUrl = undefined;
          tab.state.url = url;
          touch();
          await send(tab, { op: "navigate", url });
        } else if (tab.restoreScroll && next.url && !next.loading && next.estimatedProgress === 1) {
          const y = tab.restoreScroll;
          tab.restoreScroll = undefined;
          await send(tab, { op: "evaluate", script: "scrollTo(0," + Number(y) + ")" });
        }
      } catch {
        if (current()) {
          tab.state.error = tr("Browser unavailable");
          touch();
        }
      } finally {
        if (current()) timer = setTimeout(poll, hidden() ? 900 : 120);
      }
    }
    void poll();
    cleanup(() => {
      disposed = true;
      if (timer !== undefined) clearTimeout(timer);
    });
    return (
      <View class="flex-1 min-h-0" classList={{ hidden: hidden() }}>
        <WebView testID={view.slotToken} incognito={tab.ephemeral} class="flex-1 min-h-0" />
      </View>
    );
  }
  const run = (command: BrowserCommand) => {
    message.set("");
    importNotice.set("");
    menu.set("");
    void send(selected(), command);
  };
  const canImportCookies = () => {
    const tab = selected();
    const st = state(tab);
    if (
      !tab ||
      tab.ephemeral ||
      tab.pinned ||
      tab.busy ||
      !st.ready ||
      st.loading ||
      st.error ||
      !st.url ||
      st.docEpoch === undefined ||
      !st.origin ||
      st.origin === "about:blank"
    ) {
      return false;
    }
    try {
      const parsed = new URL(st.url);
      return (parsed.protocol === "http:" || parsed.protocol === "https:") && !!parsed.hostname;
    } catch {
      return false;
    }
  };
  const error = () => message() || state().error;
  const terminated = () => error() === "ERR_NSH_WEBVIEW_TERMINATED";
  const profileNotice = () => {
    if (menu() === "clear") return t("Clearing site data can sign you out across projects in this app.");
    if (importNotice()) return importNotice();
    if (!selected() || error() || state().loading || (state().url && state().url !== "about:blank")) return "";
    return selected()?.ephemeral
      ? t("This incognito tab keeps its cookies separate.")
      : "";
  };
  const label = (tab: Tab) =>
    state(tab).title ||
    displayBrowserHost(state(tab).url) ||
    (tab.ephemeral ? t("New Incognito Tab") : t("New Tab"));

  return (
    <View class="flex-1 min-h-0" classList={{ hidden: !visible() }} testID="workbench.slot.browser">
      {() =>
        visible() ? (
          <View testID="browser.pane" class="gap-1 p-1">
            <View testID="browser.tabs" class="h-7 flex-row items-center rounded-md bg-sidebar px-1">
              <Scroll horizontal class="flex-1 min-w-0">
                <View class="flex-row items-center gap-1">
                  <Each of={list()} key={(tab) => tab.id}>
                    {(tab) => {
                      const active = () => selected() === tab();
                      return (
                        <View
                          testID={"browser.tabChip." + tab().id}
                          class="group flex-row items-center h-6 min-w-[96px] max-w-[180px] shrink-0 rounded-md border pl-2 pr-0.5 gap-1"
                          classList={{
                            "bg-background": active(),
                            "border-border": active(),
                            "border-transparent": !active(),
                            "hover:bg-nav-hover": !active(),
                          }}
                        >
                          <View
                            testID={"browser.tab." + tab().id}
                            class="flex-1 min-w-0 flex-row items-center gap-1.5"
                            role="button"
                            accessibilityLabel={label(tab())}
                            onPress={() => change(() => pool.activate(tab()))}
                          >
                            <Icon
                              icon={tab().ephemeral ? Glasses : Globe}
                              size={12}
                              class={iconClassFor(colorScheme(), active() ? "default" : "muted")}
                            />
                            <Text
                              class="text-xs flex-1 truncate"
                              classList={{
                                "text-foreground": active(),
                                "font-medium": active(),
                                "text-muted-foreground": !active(),
                              }}
                            >
                              {() => (state(tab()).loading ? "… " : "") + label(tab())}
                            </Text>
                          </View>
                          <View
                            class={
                              active()
                                ? "shrink-0 opacity-100"
                                : "shrink-0 opacity-0 group-hover:opacity-100 focus-within:opacity-100"
                            }
                          >
                            <Button
                              testID={"browser.close." + tab().id}
                              variant="ghost"
                              size="xs"
                              iconOnly
                              class="size-5 rounded-sm"
                              accessibilityLabel={tr("Close tab")}
                              tooltip={<Tooltip>{tr("Close tab")}</Tooltip>}
                              onPress={() => close(tab())}
                            >
                              <Icon icon={X} size={11} class={iconClassFor(colorScheme(), "muted")} />
                            </Button>
                          </View>
                        </View>
                      );
                    }}
                  </Each>
                  <Action
                    id="add"
                    label={t("New Tab")}
                    icon={Plus}
                    press={() => openAndFocus(false)}
                  />
                </View>
              </Scroll>
            </View>
            <View class="flex-row items-center gap-1" testID="browser.toolbar">
              <Action
                id="back"
                icon={ChevronLeft}
                label={tr("Back")}
                disabled={!state().canGoBack}
                press={() => run({ op: "back" })}
              />
              <Action
                id="forward"
                icon={ChevronRight}
                label={tr("Forward")}
                disabled={!state().canGoForward}
                press={() => run({ op: "forward" })}
              />
              <Action
                id="reload"
                icon={state().loading ? X : RotateCw}
                label={state().loading ? t("Stop") : tr("Reload")}
                press={() => run({ op: state().loading ? "stop" : "reload" })}
              />
              <Input
                ref={(node) => {
                  urlInput = node;
                }}
                testID="browser.url"
                role="textbox"
                accessibilityLabel={tr("Browser URL")}
                class="flex-1 min-w-0 text-xs text-foreground bg-muted rounded-md px-2 h-7"
                value={address()}
                placeholder={tr("Enter URL or domain")}
                onFocus={props.onFocus}
                onChange={(e) => {
                  const t = selected();
                  if (t) t.draft = e.value;
                  message.set("");
                  touch();
                }}
                onSubmit={submit}
              />
              <Button testID="browser.pick" size="xs" variant="ghost" accessibilityLabel={t("Pick element")}
                disabled={!state().ready || !state().url} onPress={() => void pick()}>⌖</Button>
              {() => selected()?.agent ? (
                <Button testID="browser.captureGrant" size="xs" variant="ghost"
                  onPress={() => {const tab = selected(); if (tab) void provider?.grant(tab).then(touch, () => message.set(tr("Browser unavailable")));}}>
                  {selected()?.captureGranted ? t("Disable capture") : t("Allow capture")}
                </Button>
              ) : null}
              <Action id="go" icon={ArrowRight} label={tr("Go")} press={submit} />
              <Action
                id="importCookies"
                icon={Cookie}
                label={t("Import Cookies for This Site")}
                disabled={!canImportCookies()}
                press={() => void importCookies()}
              />
              <Action
                id="clear"
                icon={Trash2}
                label={t("Clear Data")}
                disabled={!!selected()?.ephemeral}
                press={() => menu.set(menu() === "clear" ? "" : "clear")}
              />
              <Action
                id="inspect"
                icon={CodeXml}
                label={tr("Inspect")}
                press={() => run({ op: "inspect" })}
              />
              <Action
                id="external"
                icon={ExternalLink}
                label={t("Open in External Browser")}
                press={() => run({ op: "external" })}
              />
              <DropdownMenu
                contentStyle={floatingMaterialStyle(colorScheme(), "native")}
                placement="bottom"
                align="end"
                trigger={
                  <Button
                    testID="browser.more"
                    variant="ghost"
                    size="xs"
                    iconOnly
                    accessibilityLabel={tr("More options")}
                    tooltip={<Tooltip>{tr("More")}</Tooltip>}
                  >
                    <Icon icon={MoreHorizontal} size={14} class={iconClassFor(colorScheme(), "muted")} />
                  </Button>
                }
              >
                <DropdownMenuItem
                  testID="browser.private"
                  onSelect={() => openAndFocus(true)}
                >
                  {t("New Incognito Tab")}
                </DropdownMenuItem>
              </DropdownMenu>
            </View>
            {() =>
              profileNotice() ? (
                <Text testID="browser.profileNotice" class="text-xs text-muted-foreground px-1">
                  {profileNotice()}
                </Text>
              ) : null
            }
            {() =>
              menu() === "clear" ? (
                <View class="flex-row gap-1">
                  <Button
                    variant="ghost"
                    size="xs"
                    onPress={() => run({ op: "clearSiteData", scope: "domain" })}
                  >
                    {t("Clear this site")}
                  </Button>
                  <Button
                    variant="ghost"
                    size="xs"
                    onPress={() => run({ op: "clearSiteData", scope: "all" })}
                  >
                    {t("Clear all sites")}
                  </Button>
                </View>
              ) : null
            }
            {() =>
              error() ? (
                <View class="flex-row items-center gap-1">
                  <Text testID="browser.error" class="text-xs text-muted-foreground flex-1">
                    {terminated() ? t("This page stopped responding.") : error()}
                  </Text>
                  {terminated() && (
                    <Button size="xs" onPress={() => run({ op: "reload" })}>
                      {tr("Reload")}
                    </Button>
                  )}
                </View>
              ) : null
            }
            {() =>
              state().dialog ? (
                <View class="gap-1 p-1 bg-muted rounded-md">
                  <Text class="text-xs text-foreground truncate">{state().dialog?.message}</Text>
                  {state().dialog?.kind === "prompt" && (
                    <Input value={prompt()} onChange={(e) => prompt.set(e.value)} />
                  )}
                  <View class="flex-row gap-1">
                    <Button size="xs" onPress={() => run({ op: "dialog", accept: true, text: prompt() })}>
                      {t("OK")}
                    </Button>
                    {state().dialog?.kind !== "alert" && (
                      <Button
                        size="xs"
                        variant="ghost"
                        onPress={() => run({ op: "dialog", accept: false, text: "" })}
                      >
                        {tr("Cancel")}
                      </Button>
                    )}
                  </View>
                </View>
              ) : null
            }
          </View>
        ) : null
      }
      <View testID="browser.viewport" class="flex-1 min-h-0">
        <Each of={live()} key={(item) => item.view.slotToken}>
          {(item) => <Holder tab={item().tab} view={item().view} />}
        </Each>
      </View>
    </View>
  );
}
