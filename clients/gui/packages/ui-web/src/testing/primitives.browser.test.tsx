/// <reference types="vite-plus/client" />
import type {} from "@vitest/browser-playwright";
import * as React from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { afterEach, afterAll, expect, test, vi } from "vite-plus/test";
import { page, userEvent, cdp } from "vite-plus/test/browser";
import axe from "axe-core";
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
import { MarkdownTable } from "@areal/harness-ui/compositions";
import {
  inspectOverflow,
  inspectTarget,
  inspectScrollbars,
  inspectComposerToolbar,
} from "@areal/ui-contracts/physics-dom";

import * as Cmd from "../command.js";
import * as UI from "../index.js";
import { SettingsRow } from "@areal/harness-ui/compositions";
import { SegmentedControl } from "../components/segmented-control/segmented-control.js";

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
let violationsFound = 0;
let samplesChecked = 0;
let restyleRebuilds = 0;
afterAll(() => {
  console.log({
    families: ids.length,
    base_states: samplesChecked,
    axe_violations: violationsFound,
    restyle_rebuilds: restyleRebuilds,
  });
});
afterEach(() => {
  root?.unmount();
  vi.restoreAllMocks();
  theme(false);
  document.documentElement.style.removeProperty("--ui-font-size");
});
async function audit() {
  const { violations } = await axe.run(document);
  violationsFound += violations.length;
  expect(violations.map((v) => [v.id, v.nodes.map((n) => [n.target, n.failureSummary])])).toEqual(
    [],
  );
}
test("dense toolbar, settings dialog and table coexist at 360px", async () => {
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
        <SelectContent aria-label="位置选项">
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

test("reject overflow and clipping", () => {
  mount(
    <>
      <div style={{ width: 40 }}>
        <div style={{ width: 80, height: 10 }} />
      </div>
      <div style={{ width: 80 }}>
        <div style={{ width: 40, overflow: "hidden" }}>
          <div style={{ width: 80, height: 10 }} />
        </div>
      </div>
      <div style={{ width: 80 }}>
        <div style={{ height: 10, overflow: "clip" }}>
          <div style={{ height: 40 }} />
        </div>
      </div>
    </>,
  );
  const [wide, clippedX, clippedY] = host.querySelectorAll<HTMLElement>(":scope > div");
  expect(() => inspectOverflow(wide)).toThrow("horizontal overflow");
  for (const scope of [clippedX, clippedY]) {
    expect(scope.scrollWidth).toBe(scope.clientWidth);
    expect(() => inspectOverflow(scope)).toThrow("unmanaged clipping");
  }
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
          ? /Noto (?:Sans|Serif) CJK/.test(f.familyName)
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
  mount(<UI.Input aria-label="草稿" />);
  const input = host.querySelector("input")!;
  input.focus();
  await userEvent.keyboard("draft");
  const ink = () => getComputedStyle(input).getPropertyValue("--color-foreground");
  const light = ink();
  const requests = () =>
    performance.getEntriesByType("resource").filter((r) => /\.css(\?|$)/.test(r.name));
  const before = requests();
  const sheets = [...document.styleSheets];
  for (const dark of [true, false]) {
    theme(dark);
    await settled();
    restyleRebuilds += Number(host.querySelector("input") !== input);
    expect(restyleRebuilds).toBe(0);
    expect(document.styleSheets.length).toBe(sheets.length);
    sheets.forEach((sheet, index) => expect(document.styleSheets[index]).toBe(sheet));
    expect(getComputedStyle(input).colorScheme).toBe(dark ? "dark" : "light");
    if (dark) expect(ink()).not.toBe(light);
    else expect(ink()).toBe(light);
    expect(host.querySelector("input")).toBe(input);
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe("draft");
    expect(requests()).toEqual(before);
  }
});

const contracts = import.meta.glob<string>(["../components/*/*.md"], {
  query: "?raw",
  import: "default",
  eager: true,
});
const ids = Object.values(contracts)
  .map((md) => md.match(/^id: (.+)$/m)![1])
  .sort();
const choices = [
  { value: "one", label: "项目" },
  { value: "two", label: "文件" },
];

function ConfirmSample() {
  const [open, set] = React.useState(false);
  return (
    <>
      <Button onClick={() => set(true)}>移除草稿</Button>
      <UI.ConfirmDialog
        open={open}
        onOpenChange={set}
        title="移除草稿"
        confirmLabel="删除草稿"
        cancelLabel="保留草稿"
        onConfirm={() => set(false)}
      />
    </>
  );
}
function Segments() {
  const [value, set] = React.useState("one");
  return <SegmentedControl ariaLabel="视图" items={choices} value={value} onValueChange={set} />;
}
const samples: Record<string, React.ReactNode> = {
  "action-button": <UI.ActionButton>刷新</UI.ActionButton>,
  badge: <UI.Badge>已完成</UI.Badge>,
  button: (
    <div id="buttons">
      <Button size="xs">保存</Button>
      <Button size="chip">移除</Button>
      <Button size="icon-xs" aria-label="添加">
        +
      </Button>
    </div>
  ),
  callout: <UI.Callout title="即将同步">保留现有文件</UI.Callout>,
  card: (
    <UI.Card size="sm">
      <UI.CardContent>项目设置</UI.CardContent>
    </UI.Card>
  ),
  command: (
    <Cmd.Command label="操作">
      <Cmd.CommandInput aria-label="查找操作" />
      <Cmd.CommandList aria-label="可用操作">
        <Cmd.CommandItem>保存文件</Cmd.CommandItem>
      </Cmd.CommandList>
    </Cmd.Command>
  ),
  "confirm-dialog": <ConfirmSample />,
  "context-menu": (
    <UI.ContextMenu>
      <UI.ContextMenuTrigger render={<Button />}>文件菜单</UI.ContextMenuTrigger>
      <UI.ContextMenuContent aria-label="文件操作">
        <UI.ContextMenuItem>重命名</UI.ContextMenuItem>
      </UI.ContextMenuContent>
    </UI.ContextMenu>
  ),
  "control-hint-tooltip": (
    <UI.ControlHintTooltip standalone title="打开文件" shortcut="Ctrl+O">
      <Button>打开</Button>
    </UI.ControlHintTooltip>
  ),
  dialog: (
    <Dialog>
      <DialogTrigger render={<Button />}>编辑</DialogTrigger>
      <DialogContent>
        <DialogTitle>编辑标题</DialogTitle>
        <Button>保存编辑</Button>
      </DialogContent>
    </Dialog>
  ),
  disclosure: <UI.Disclosure label="查看详情">版本说明</UI.Disclosure>,
  "dropdown-menu": (
    <UI.DropdownMenu>
      <UI.DropdownMenuTrigger render={<Button />}>更多</UI.DropdownMenuTrigger>
      <UI.DropdownMenuContent aria-label="更多操作">
        <UI.DropdownMenuItem>另存</UI.DropdownMenuItem>
      </UI.DropdownMenuContent>
    </UI.DropdownMenu>
  ),
  "empty-state": <UI.EmptyState title="项目列表" action={<Button>新建项目</Button>} />,
  "feedback-notice": <UI.FeedbackNotice tone="info" message="草稿已保存" />,
  "hover-actions": (
    <UI.HoverActions>
      <Button>重试</Button>
    </UI.HoverActions>
  ),
  input: <UI.Input size="xs" aria-label="草稿" />,
  "input-group": (
    <UI.InputGroup>
      <UI.InputGroupInput aria-label="搜索" />
      <UI.InputGroupButton>搜索</UI.InputGroupButton>
    </UI.InputGroup>
  ),
  kbd: <UI.Kbd variant="keycap">Esc</UI.Kbd>,
  "notification-toast": (
    <UI.NotificationToast message="已保存" dismissLabel="关闭提示" onDismiss={() => {}} />
  ),
  popover: (
    <UI.Popover>
      <UI.PopoverTrigger render={<Button />}>预览</UI.PopoverTrigger>
      <UI.PopoverContent aria-label="预览内容">预览内容</UI.PopoverContent>
    </UI.Popover>
  ),
  select: (
    <Select items={choices} defaultValue="one">
      <SelectTrigger size="xs" aria-label="选择位置">
        <SelectValue />
      </SelectTrigger>
      <SelectContent aria-label="位置选项">
        {choices.map((c) => (
          <SelectItem key={c.value} value={c.value}>
            {c.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  ),
  sheet: (
    <UI.Sheet>
      <UI.SheetTrigger render={<Button />}>侧栏</UI.SheetTrigger>
      <UI.SheetContent>
        <UI.SheetTitle>项目详情</UI.SheetTitle>
      </UI.SheetContent>
    </UI.Sheet>
  ),
  skeleton: <UI.Skeleton />,
  spinner: <UI.Spinner label="加载中" />,
  switch: (
    <>
      <Switch size="sm" aria-label="提醒" />
      <Switch aria-label="静音" defaultChecked />
    </>
  ),
  tabs: (
    <UI.Tabs defaultValue="one">
      <UI.TabsList aria-label="范围">
        {choices.map((c) => (
          <UI.TabsTrigger key={c.value} value={c.value}>
            {c.label}
          </UI.TabsTrigger>
        ))}
      </UI.TabsList>
      {choices.map((c) => (
        <UI.TabsContent key={c.value} value={c.value}>
          {c.label}
        </UI.TabsContent>
      ))}
    </UI.Tabs>
  ),
  textarea: <UI.Textarea aria-label="备注" />,
  tooltip: (
    <UI.Tooltip>
      <UI.TooltipTrigger render={<Button />}>提示</UI.TooltipTrigger>
      <UI.TooltipContent>说明</UI.TooltipContent>
    </UI.Tooltip>
  ),
  "segmented-control": <Segments />,
  checkbox: (
    <>
      <UI.Checkbox aria-label="允许通知" />
      <UI.Checkbox chipLabel="深度思考" defaultChecked />
    </>
  ),
  "number-input": <UI.NumberInput aria-label="并发数" defaultValue={2} />,
  "file-trigger": <UI.FileTrigger>选择文件</UI.FileTrigger>,
  "radio-group": (
    <UI.RadioGroup aria-label="模式" defaultValue="one">
      {choices.map((c) => (
        <label key={c.value}>
          <UI.Radio value={c.value} />
          {c.label}
        </label>
      ))}
    </UI.RadioGroup>
  ),
  slider: <UI.Slider aria-label="对比度" defaultValue={50} />,
  progress: <UI.Progress aria-label="完成进度" value={50} />,
  "copy-button": (
    <UI.CopyButton text="路径" labels={{ copy: "复制", copied: "已复制", failed: "复制失败" }} />
  ),
};
const states = [14, 18].flatMap((font) =>
  [false, true].flatMap((dark) => [360, 1280].map((width) => ({ font, dark, width }))),
);
test("contract inventory", () => {
  expect(ids).toEqual(Object.keys(samples).sort());
  expect(ids).toHaveLength(36);
  expect(ids.length * states.length).toBe(288);
});
async function settled() {
  await document.fonts.ready;
  // Base UI 在定位后的下一帧才移除起始样式，等待动画真正启动。
  await new Promise<void>((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
  );
  document.body.getBoundingClientRect();
  await Promise.all(
    document
      .getAnimations()
      .filter((a) => a.effect?.getTiming().iterations !== Infinity)
      .map((a) => a.finished.catch(() => {})),
  );
}
function checkTargets(scope: HTMLElement) {
  for (const el of scope.querySelectorAll<HTMLElement>(
    'button,a[href],input,textarea,select,[role="option"],[role="menuitem"],[role="tab"],[role="switch"],[role="radio"],[role="checkbox"]',
  )) {
    if (el.matches("input[aria-hidden=true],input[hidden],input[type=hidden]")) {
      expect(el.tabIndex < 0 || el.getClientRects().length === 0).toBe(true);
      continue;
    }
    if (el.matches("input[type=range]")) {
      const thumb = el.closest<HTMLElement>('[data-slot="slider-thumb"]')!;
      expect(el.getBoundingClientRect().width).toBeGreaterThanOrEqual(24);
      expect(el.getBoundingClientRect().height).toBeGreaterThanOrEqual(24);
      inspectTarget(thumb);
    } else inspectTarget(el);
  }
}
for (const { font, dark, width } of states) {
  test(`contracts at ${font}px ${dark ? "dark" : "light"} ${width}px`, async () => {
    await page.viewport(width, 3200);
    theme(dark);
    document.documentElement.style.setProperty("--ui-font-size", font + "px");
    mount(
      <UI.TooltipProvider>
        {ids.map((id) => (
          <div key={id} data-family={id} style={{ marginBlock: 12 }}>
            {samples[id]}
          </div>
        ))}
      </UI.TooltipProvider>,
    );
    await settled();
    await page
      .elementLocator(host.querySelector<HTMLElement>("[data-family=hover-actions]")!)
      .hover();
    expect(innerWidth).toBe(width);
    expect(getComputedStyle(document.body).fontSize).toBe(font + "px");
    expect(getComputedStyle(document.body).colorScheme).toBe(dark ? "dark" : "light");
    expect(host.querySelectorAll("[data-family]")).toHaveLength(ids.length);
    for (const el of host.querySelectorAll<HTMLElement>("[data-family]")) {
      expect(el.getBoundingClientRect().height, el.dataset.family).toBeGreaterThan(0);
      inspectOverflow(el);
      checkTargets(el);
      samplesChecked++;
    }
    const toolbar = host.querySelector<HTMLElement>("#buttons")!;
    toolbar.scrollIntoView({ block: "center", inline: "nearest" });
    expect(inspectComposerToolbar(toolbar).violations).toEqual([]);
    await audit();
  });
}

for (const [id, name, role] of [
  ["confirm-dialog", "移除草稿", "dialog"],
  ["dialog", "编辑", "dialog"],
  ["sheet", "侧栏", "dialog"],
  ["popover", "预览", "dialog"],
  ["dropdown-menu", "更多", "menu"],
  ["context-menu", "文件菜单", "menu"],
  ["select", "选择位置", "listbox"],
  ["tooltip", "提示", "tooltip"],
  ["control-hint-tooltip", "打开", "tooltip"],
] as const) {
  test(`${id} portal geometry and keyboard`, async () => {
    await page.viewport(360, 720);
    mount(<UI.TooltipProvider>{samples[id]}</UI.TooltipProvider>);
    const trigger = page.getByRole(id === "select" ? "combobox" : "button", { name });
    if (role === "tooltip") await trigger.hover();
    else await trigger.click({ button: id === "context-menu" ? "right" : "left" });
    const portal = page.getByRole(role);
    await expect.element(portal).toBeVisible();
    await expect.element(portal).not.toHaveAttribute("data-starting-style");
    await settled();
    const popup = portal.element() as HTMLElement;
    expect(host.contains(popup)).toBe(false);
    await expect
      .poll(() => {
        for (let el: HTMLElement | null = popup; el; el = el.parentElement) {
          if (getComputedStyle(el).opacity !== "1") return false;
        }
        return true;
      })
      .toBe(true);
    expect(popup.getBoundingClientRect().left).toBeGreaterThanOrEqual(0);
    expect(popup.getBoundingClientRect().right).toBeLessThanOrEqual(innerWidth);
    checkTargets(popup);
    await audit();
    if (["dialog", "confirm-dialog", "sheet"].includes(id)) {
      for (let i = 0; i < 4; i++) {
        await userEvent.keyboard("{Tab}");
        expect(popup.contains(document.activeElement)).toBe(true);
      }
    }
    if (id === "select") {
      await userEvent.keyboard("{End}{Home}{ArrowDown}{Enter}");
      await expect.element(trigger).toHaveTextContent("文件");
    } else await userEvent.keyboard("{Escape}");
    await expect.element(portal).not.toBeInTheDocument();
    if (["dialog", "sheet", "select", "dropdown-menu"].includes(id))
      await expect.element(trigger).toHaveFocus();
  });
}

function Toggles({ controlled }: { controlled: boolean }) {
  const [checked, set] = React.useState(false);
  const props = controlled ? { checked, onCheckedChange: set } : { defaultChecked: false };
  return (
    <>
      <UI.Checkbox aria-label="通知" {...props} />
      <Switch aria-label="静音" {...props} />
      <Button>完成</Button>
    </>
  );
}
for (const controlled of [false, true]) {
  test(`checkbox and switch pointer and keyboard controlled=${controlled}`, async () => {
    mount(<Toggles controlled={controlled} />);
    const box = page.getByRole("checkbox");
    await box.click();
    await expect.element(box).toBeChecked();
    await userEvent.keyboard(" ");
    await expect.element(box).not.toBeChecked();
    await userEvent.keyboard("{Tab}");
    const toggle = page.getByRole("switch");
    await expect.element(toggle).toHaveFocus();
    await userEvent.keyboard(" ");
    await expect.element(toggle).toBeChecked();
    await toggle.click();
    await expect.element(toggle).not.toBeChecked();
    await userEvent.keyboard("{Tab}");
    await expect.element(page.getByRole("button", { name: "完成" })).toHaveFocus();
  });
}

test("radio, numeric and slider keyboard interaction", async () => {
  mount(
    <>
      {samples["radio-group"]}
      {samples["number-input"]}
      {samples.slider}
    </>,
  );
  const radio = page.getByRole("radio", { name: "项目" });
  await radio.click();
  await userEvent.keyboard("{ArrowRight}");
  await expect.element(page.getByRole("radio", { name: "文件" })).toBeChecked();
  const number = page.getByLabelText("并发数");
  await number.click();
  await userEvent.keyboard("{ArrowUp}");
  await expect.element(number).toHaveValue("3");
  await userEvent.keyboard("{Tab}{Home}");
  const slider = page.getByRole("slider");
  await expect.element(slider).toHaveFocus();
  await expect.element(slider).toHaveValue("0");
  await userEvent.keyboard("{End}");
  await expect.element(slider).toHaveValue("100");
});

for (const text of ["项目文件".repeat(18), "a".repeat(108)]) {
  test(`long label ${text.slice(0, 2)}`, async () => {
    await page.viewport(360, 1200);
    mount(
      <>
        <Button wrap>{text}</Button>
        <UI.Disclosure label={text}>详情</UI.Disclosure>
        <UI.FeedbackNotice tone="info" message={text} />
      </>,
    );
    for (const el of host.querySelectorAll<HTMLElement>("button,button span,.feedback-statement")) {
      expect(el.scrollWidth).toBeLessThanOrEqual(el.clientWidth);
      expect(el.scrollHeight).toBeLessThanOrEqual(el.clientHeight);
    }
    inspectOverflow(host);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(innerWidth);
    checkTargets(host);
    await audit();
  });
}

test("file trigger delegates keyboard activation to its own file input", async () => {
  const select = vi.fn();
  mount(
    <UI.FileTrigger
      multiple
      accept=".txt"
      onChange={(e) => select(e.currentTarget.files?.[0]?.name)}
    >
      添加文件
    </UI.FileTrigger>,
  );
  const input = host.querySelector<HTMLInputElement>("input[type=file]")!;
  const open = vi.fn((event: MouseEvent) => event.preventDefault());
  input.addEventListener("click", open);
  await userEvent.keyboard("{Tab}{Enter}");
  expect(open).toHaveBeenCalledOnce();
  expect(input.multiple).toBe(true);
  expect(input.accept).toBe(".txt");
  await userEvent.upload(input, new File(["one"], "draft.txt", { type: "text/plain" }));
  expect(select).toHaveBeenCalledWith("draft.txt");
});
for (const ok of [true, false]) {
  test(`clipboard feedback resets after ${ok ? "success" : "denial"}`, async () => {
    const write = vi.spyOn(navigator.clipboard, "writeText");
    if (ok) write.mockResolvedValue(undefined);
    else write.mockRejectedValue(new Error("denied"));
    mount(samples["copy-button"]);
    const copy = page.getByRole("button", { name: "复制", exact: true });
    await copy.click();
    expect(write).toHaveBeenCalledWith("路径");
    await expect
      .element(page.getByRole("button", { name: ok ? "已复制" : "复制失败", exact: true }))
      .toBeVisible();
    await expect.element(copy).toBeVisible();
  });
}

test("slider keeps usable travel in a fit-content settings column", async () => {
  await page.viewport(360, 720);
  mount(
    <>
      <SettingsRow
        label="对比度"
        control={
          <div className="flex items-center gap-3">
            <UI.Slider
              className="w-[calc(var(--spacing-inline)*73/4)]"
              aria-label="对比度"
              defaultValue={50}
            />
            <output>50</output>
          </div>
        }
      />
      <div style={{ display: "flex", width: "fit-content" }}>
        <UI.Slider aria-label="亮度" defaultValue={50} />
      </div>
    </>,
  );
  await settled();
  const controls = host.querySelectorAll<HTMLElement>('[data-slot="slider-control"]');
  expect(controls).toHaveLength(2);
  expect(controls[0].getBoundingClientRect().width).toBe(146);
  for (const control of controls) {
    const thumb = control.querySelector<HTMLElement>('[data-slot="slider-thumb"]')!;
    expect(
      control.getBoundingClientRect().width - thumb.getBoundingClientRect().width,
    ).toBeGreaterThanOrEqual(100);
    inspectTarget(thumb);
  }
  await audit();
});

test("slider exposes pending state without disabling the native control", async () => {
  mount(<UI.Slider aria-label="思考强度" aria-disabled defaultValue={50} />);
  const slider = page.getByRole("slider", { name: "思考强度" });
  await expect.element(slider).toHaveAttribute("aria-disabled", "true");
  const input = slider.element() as HTMLInputElement;
  expect(input.disabled).toBe(false);
  input.focus();
  flushSync(() =>
    root.render(
      <>
        <h1>组件测试</h1>
        <UI.Slider aria-label="思考强度" defaultValue={50} />
      </>,
    ),
  );
  expect(slider.element()).toBe(input);
  expect(input).toHaveFocus();
  expect(input).not.toHaveAttribute("aria-disabled");
});

test("radio labels retain the visible selection indicator", async () => {
  mount(
    <UI.RadioGroup aria-label="模式" defaultValue="a">
      <UI.Radio value="a">项目</UI.Radio>
      <UI.Radio value="b">文件</UI.Radio>
    </UI.RadioGroup>,
  );
  const a = page.getByRole("radio", { name: "项目" });
  const b = page.getByRole("radio", { name: "文件" });
  const indicator = (radio: typeof a) =>
    radio.element().querySelector('[data-slot="radio-indicator"]');
  await expect.element(a).toBeChecked();
  expect(indicator(a)).toBeVisible();
  expect(indicator(b)).toBeNull();
  await b.click();
  await settled();
  await expect.element(b).toBeChecked();
  await expect.element(a).not.toBeChecked();
  expect(indicator(b)).toBeVisible();
  expect(indicator(a)).toBeNull();
  await audit();
});

// R-ACTIONBUTTON-007、R-ACTIONBUTTON-008、R-SELECT-005、R-SWITCH-005、R-SWITCH-007、R-FEEDBACK-005：禁用与等待不能改变选择或丢失恢复上下文。
test("disabled choices retain values, pending actions keep their label and recovery stays with the host", async () => {
  const changed = vi.fn();
  const dismiss = vi.fn();
  mount(
    <>
      <UI.ActionButton pending onClick={changed}>
        Stop
      </UI.ActionButton>
      <UI.ActionButton disabled onClick={changed}>
        Clear
      </UI.ActionButton>
      <Switch aria-label="Enabled" checked disabled onCheckedChange={changed} />
      <Select disabled defaultValue="a" onValueChange={changed}>
        <SelectTrigger aria-label="Mode">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="a">A</SelectItem>
        </SelectContent>
      </Select>
      <input aria-label="Draft" defaultValue="saved" />
      <UI.FeedbackNotice
        tone="error"
        message="Failed"
        layout="inline"
        data-recovery-request-id="operation"
        onDismiss={dismiss}
      />
    </>,
  );
  const buttons = host.querySelectorAll("button");
  expect(buttons[0].textContent).toBe("Stop");
  expect(buttons[0].getAttribute("aria-busy")).toBe("true");
  expect(buttons[2].getAttribute("role")).toBe("switch");
  for (const button of Array.from(buttons).slice(0, 4)) button.click();
  expect(changed).not.toHaveBeenCalled();
  expect(buttons[2].getAttribute("aria-checked")).toBe("true");
  expect(buttons[3].getAttribute("aria-expanded")).toBe("false");
  const recoveryNotice = host.querySelector('[data-recovery-request-id="operation"]')!;
  recoveryNotice.querySelector("button")!.click();
  expect(dismiss).toHaveBeenCalledOnce();
  expect(host.querySelector<HTMLInputElement>('input[aria-label="Draft"]')!.value).toBe("saved");
});
