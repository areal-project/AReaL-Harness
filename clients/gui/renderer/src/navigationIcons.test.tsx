import { SettingsNavigation as UiSettingsNavigation } from "@areal/harness-ui/compositions";
import { renderToStaticMarkup } from "react-dom/server";
import { IntlProvider } from "react-intl";
import { afterEach, expect, it } from "vite-plus/test";
import { ApplicationRail, SidebarWorkspaceHeader } from "./app-shell/ApplicationNavigation.js";
import { catalogs } from "./i18n/messages.js";
import {
  NavAddProjectIcon,
  NavBackIcon,
  NavForwardIcon,
  NavNewTaskIcon,
  NavSearchIcon,
  NavSidebarToggleIcon,
  RailBotsIcon,
  RailHomeIcon,
  RailPluginsIcon,
  RailSettingsIcon,
  RailTasksIcon,
} from "./navigationIcons.js";
import { setApplicationPreferences } from "./settings/applicationPreferences.js";
import { settingsNavigationGroups } from "./settings/settingsNavigation.js";

afterEach(() => {
  setApplicationPreferences({ reducedMotion: "system" });
});

it("renders all 14 settings navigation icons with kubai line 1.5px strokes and no native title", () => {
  const items = settingsNavigationGroups.flatMap((group) =>
    group.items.map((item) => ({ id: item.id, icon: item.icon })),
  );
  expect(items).toHaveLength(14);
  for (const item of items) {
    const html = renderToStaticMarkup(item.icon);
    expect(html, item.id).toContain("kubai-line");
    expect(html, item.id).toContain('width="16"');
    expect(html, item.id).toContain('aria-hidden="true"');
    expect(html, item.id).toContain('stroke-width="1.5"');
    expect(html, item.id).not.toContain("<title>");
  }
});

it("renders rail and left sidebar icons with expected sizes and active variants", () => {
  const railHtml = renderToStaticMarkup(
    <>
      <RailHomeIcon />
      <RailTasksIcon />
      <RailPluginsIcon />
      <RailBotsIcon />
      <RailSettingsIcon />
    </>,
  );
  expect(railHtml.match(/width="20"/g)).toHaveLength(5);
  expect(railHtml).toContain("rail-home-icon");
  expect(railHtml).toContain("rail-home-door-leaf");
  expect(railHtml.match(/kubai-line/g)).toHaveLength(4);
  expect(railHtml.match(/stroke-width="1.75"/g)?.length).toBeGreaterThanOrEqual(4);

  const outlineHome = renderToStaticMarkup(<RailHomeIcon filled={false} />);
  const filledHome = renderToStaticMarkup(<RailHomeIcon filled />);
  expect(filledHome).not.toBe(outlineHome);
  expect(filledHome).toContain('data-filled="true"');

  const outlineTasks = renderToStaticMarkup(<RailTasksIcon filled={false} />);
  const filledTasks = renderToStaticMarkup(<RailTasksIcon filled />);
  expect(filledTasks).not.toBe(outlineTasks);
  expect(filledTasks).toContain("var(--kl-fill");

  const chromeHtml = renderToStaticMarkup(
    <>
      <NavSidebarToggleIcon />
      <NavBackIcon />
      <NavForwardIcon />
      <NavSearchIcon />
      <NavNewTaskIcon />
      <NavAddProjectIcon />
    </>,
  );
  expect(chromeHtml.match(/width="16"/g)).toHaveLength(6);
  expect(chromeHtml.match(/kubai-line/g)).toHaveLength(6);
});

it("marks ApplicationRail and SidebarWorkspaceHeader buttons with data-kubai-trigger", () => {
  const railHtml = renderToStaticMarkup(
    <IntlProvider locale="zh-CN" messages={catalogs["zh-CN"]}>
      <ApplicationRail
        activeId="home"
        items={[
          { id: "home", label: "首页", icon: <RailHomeIcon filled />, onSelect: () => {} },
          { id: "tasks", label: "任务", icon: <RailTasksIcon />, onSelect: () => {} },
        ]}
      />
    </IntlProvider>,
  );
  expect(railHtml.match(/data-kubai-trigger/g)).toHaveLength(2);

  const headerHtml = renderToStaticMarkup(
    <IntlProvider locale="zh-CN" messages={catalogs["zh-CN"]}>
      <SidebarWorkspaceHeader title="AReaL Harness" onSearch={() => {}} />
    </IntlProvider>,
  );
  expect(headerHtml).toContain("data-kubai-trigger");
  expect(headerHtml).toContain("kubai-line");

  const settingsHtml = renderToStaticMarkup(
    <UiSettingsNavigation
      groups={settingsNavigationGroups.map((group) => ({
        ...group,
        items: group.items.map((item) => ({ ...item })),
      }))}
      activeId="general"
      onSelect={() => {}}
      onBack={() => {}}
      locale="zh-CN"
      backIcon={<NavBackIcon />}
      forwardIcon={<NavForwardIcon />}
      labels={{
        back: "返回",
        forward: "前进",
        title: "设置",
        search: "搜索",
        searchPlaceholder: "搜索",
        clear: "清除",
        navigation: "设置导航",
        empty: "无结果",
      }}
    />,
  );
  // 14 个设置导航项 + 返回 + 前进 = 16 个父触发容器
  expect(settingsHtml.match(/data-kubai-trigger/g)).toHaveLength(16);
});

it("bridges reducedMotion preference without breaking rendering", () => {
  setApplicationPreferences({ reducedMotion: "on" });
  const reduced = renderToStaticMarkup(<RailSettingsIcon />);
  expect(reduced).toContain("kubai-line");
  setApplicationPreferences({ reducedMotion: "off" });
  const normal = renderToStaticMarkup(<RailSettingsIcon />);
  expect(normal).toContain("kubai-line");
});
