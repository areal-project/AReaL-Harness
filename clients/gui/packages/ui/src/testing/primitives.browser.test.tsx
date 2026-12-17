import * as React from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { afterEach, expect, test } from "vite-plus/test";
import { page, userEvent, cdp } from "vite-plus/test/browser";
import axe from "axe-core";
import "ui-browser-style";
import { Button } from "../components/button/button.js";
import { Switch } from "../components/switch/switch.js";
import {
  Select,
  SelectTrigger,
  SelectContent,
  SelectItem,
  SelectValue,
} from "../components/select/select.js";
import { Dialog, DialogTrigger, DialogContent, DialogTitle } from "../components/dialog/dialog.js";
import { MarkdownTable } from "../conversation/markdown-table/markdown-table.js";
import { inspectTarget, inspectScrollbars, inspectComposerToolbar } from "./physics-dom.js";

document.documentElement.lang = "zh-CN";
document.title = "组件测试";
const host = document.createElement("main");
document.body.append(host);
let root: ReturnType<typeof createRoot>;
function mount(children: React.ReactNode) {
  root = createRoot(host);
  flushSync(() =>
    root.render(
      <>
        <h1>组件测试</h1>
        {children}
      </>,
    ),
  );
}
afterEach(() => root?.unmount());
async function audit() {
  const { violations } = await axe.run(document);
  expect(violations.map((v) => [v.id, v.nodes.map((n) => [n.target, n.failureSummary])])).toEqual(
    [],
  );
}
test("pilot", async () => {
  await page.viewport(360, 900);
  mount(
    <>
      <div id="dense">
        <Button size="xs">选择</Button>
        <Button size="icon-xs" aria-label="添加">
          +
        </Button>
      </div>
      <Switch size="sm" aria-label="通知" />
      <Select defaultValue="a">
        <SelectTrigger size="xs" aria-label="主题">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="a">亮色</SelectItem>
          <SelectItem value="b">暗色</SelectItem>
        </SelectContent>
      </Select>
      <Dialog>
        <DialogTrigger render={<Button />}>编辑</DialogTrigger>
        <DialogContent>
          <DialogTitle>编辑标题</DialogTitle>
          <Button>保存</Button>
        </DialogContent>
      </Dialog>
      <MarkdownTable>
        <thead>
          <tr>
            <th>名称</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>文件</td>
          </tr>
        </tbody>
      </MarkdownTable>
    </>,
  );
  for (const el of host.querySelectorAll<HTMLElement>("button")) inspectTarget(el);
  expect(inspectComposerToolbar(host.querySelector("#dense")!).violations).toEqual([]);
  await audit();
  await page.getByRole("button", { name: "编辑" }).click();
  await expect.element(page.getByRole("dialog")).toBeVisible();
  await audit();
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("button", { name: "编辑" })).toHaveFocus();
});
test("reject tiny target", () => {
  mount(
    <Button style={{ width: 18, height: 18, minWidth: 0, minHeight: 0, padding: 0 }}>+</Button>,
  );
  expect(() => inspectTarget(host.querySelector("button")!)).toThrow("small target");
});
test("reject hidden gutters", () => {
  mount(
    <div style={{ width: 40, height: 40, overflow: "scroll", scrollbarWidth: "none" }}>
      <div style={{ width: 60, height: 60 }} />
    </div>,
  );
  expect(() => inspectScrollbars(host.querySelector("div")!)).toThrow("scrollbars");
});

declare const __LINUX__: boolean;
test("iframe CJK fallback and classic scrollbars", async () => {
  mount(
    <div
      id="glyph-check"
      style={{ width: 60, height: 60, overflow: "scroll", border: "1px solid" }}
    >
      汉字
      <div style={{ width: 80, height: 80 }} />
    </div>,
  );
  const glyph = host.querySelector<HTMLElement>("#glyph-check")!;
  await document.fonts.ready;
  inspectScrollbars(glyph);
  const client = cdp();
  await client.send("DOM.enable");
  await client.send("CSS.enable");
  const { root: tree } = await client.send("DOM.getDocument", { depth: -1, pierce: true });
  function find(node: typeof tree): number[] {
    const ids: number[] = [];
    if (node.contentDocument?.documentURL === location.href) {
      const locate = (el: typeof tree) => {
        if (el.attributes?.includes("glyph-check")) ids.push(el.nodeId);
        el.children?.forEach(locate);
      };
      locate(node.contentDocument);
    }
    for (const child of node.children ?? []) ids.push(...find(child));
    return ids;
  }
  const ids = find(tree);
  expect(ids).toHaveLength(1);
  const { fonts } = await client.send("CSS.getPlatformFontsForNode", { nodeId: ids[0] });
  console.log("CJK", fonts);
  expect(
    fonts.some(
      (f) =>
        f.glyphCount >= 2 &&
        (__LINUX__
          ? /Noto Sans CJK SC|Noto/.test(f.familyName)
          : /PingFang|Songti|Hiragino|Heiti|Noto|Microsoft YaHei/.test(f.familyName)),
    ),
  ).toBe(true);
});

function theme(dark: boolean) {
  const html = document.documentElement;
  html.classList.toggle("dark", dark);
  html.style.colorScheme = dark ? "dark" : "light";
}
test("theme switch preserves the active editor", async () => {
  theme(false);
  mount(<input aria-label="草稿" />);
  const input = host.querySelector("input")!;
  input.focus();
  await userEvent.keyboard("draft");
  const ink = () => getComputedStyle(input).getPropertyValue("--color-foreground");
  const light = ink();
  const requests = () =>
    performance.getEntriesByType("resource").filter((r) => /\.css(\?|$)/.test(r.name));
  const before = requests();
  theme(true);
  expect(getComputedStyle(input).colorScheme).toBe("dark");
  expect(ink()).not.toBe(light);
  expect(host.querySelector("input")).toBe(input);
  expect(document.activeElement).toBe(input);
  expect(input.value).toBe("draft");
  expect(requests()).toEqual(before);
  theme(false);
});
