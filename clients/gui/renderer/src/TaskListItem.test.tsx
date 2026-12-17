import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";
import { IntlProvider } from "react-intl";
import { catalogs } from "./i18n/messages.js";
import { MemoTaskItem } from "./TaskListItem.js";

function renderRow(locale: "zh-CN" | "en", title: string, pinned = false) {
  return renderToStaticMarkup(
    createElement(
      IntlProvider,
      { locale, messages: catalogs[locale] },
      createElement(MemoTaskItem, {
        id: "thread-1",
        title,
        active: false,
        pinned,
        running: false,
        attention: false,
        archived: false,
        disabled: false,
        onSelect() {},
        onRename() {},
        onPin() {},
        onArchive() {},
      }),
    ),
  );
}

it("ellipsizes session titles without masking the text or shortening the accessible name", () => {
  const shell = readFileSync(
    new URL(
      "../../packages/harness-ui/src/workbench/workbench-shell/workbench-shell.css",
      import.meta.url,
    ),
    "utf8",
  );
  const titleStyle = shell.match(/\.navigation-task-title\s*\{[^}]*\}/)?.[0];
  expect(titleStyle).toBeDefined();
  expect(titleStyle).not.toMatch(/mask-image|text-overflow:\s*clip/);
  for (const title of ["Short", "Long session ".repeat(20)]) {
    const html = renderRow("en", title);
    const label = html.match(/<p[^>]*navigation-task-title[^>]*>.*?<\/p>/)?.[0];
    expect(label).toContain("text-ellipsis");
    expect(label).not.toContain("mask-image");
    expect(label).toContain(title);
  }
});

describe("TaskListItem localized and bounded action aria-labels", () => {
  it("exposes one localized menu trigger with a bounded title in both zh-CN and en", () => {
    const longPrompt =
      "# Title\n请作为全自动制作工程师，在 `/workspace/projects/demo-storybook` 内制作绘本\n" +
      "正文 ".repeat(1500);

    const zhHtml = renderRow("zh-CN", longPrompt, false);
    const enHtml = renderRow("en", longPrompt, true);

    for (const [html, prefix, inlineActions] of [
      [zhHtml, "任务操作 ", /^(置顶|归档) /],
      [enHtml, "Task actions for ", /^(Unpin|Archive) /],
    ] as const) {
      const labels = [...html.matchAll(/aria-label="([^"]+)"/g)].map((m) => m[1]);
      expect(labels.some((label) => inlineActions.test(label))).toBe(false);
      const triggers = labels.filter((label) => label.startsWith(prefix));
      expect(triggers).toHaveLength(1);
      const title = triggers[0].slice(prefix.length);
      expect(title).toMatch(/^# Title 请作为.*…$/);
      expect(Array.from(title).length).toBeLessThanOrEqual(48);
      expect(title).not.toContain("`");
    }
  });
});
