import type {} from "@vitest/browser-playwright";
import * as React from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { afterEach, expect, test } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import axe from "axe-core";
import { inspectComposerToolbar, inspectTarget } from "@areal/ui-contracts/physics-dom";
import {
  Button,
  Dialog,
  DialogContent,
  DialogTitle,
  DialogTrigger,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Slider,
  Switch,
} from "@areal/ui-web";
import {
  WorkSurface,
  ComposerActionButton,
  ComposerToolbar,
  MarkdownTable,
  SettingsRow,
} from "@areal/harness-ui/compositions";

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
  const dialog = page.getByRole("dialog");
  await expect.element(dialog).toBeVisible();
  // 入场过渡中弹窗已可见，axe 会按当时的透明度合成文字和背景色。
  await expect.element(dialog).not.toHaveAttribute("data-starting-style");
  await expect.element(dialog).toHaveStyle({ opacity: "1" });
  await audit();
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("button", { name: "编辑" })).toHaveFocus();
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

test("slider keeps usable travel in a fit-content settings column", async () => {
  await page.viewport(360, 720);
  mount(
    <>
      <SettingsRow
        label="对比度"
        control={
          <div className="flex items-center gap-3">
            <Slider
              className="w-[calc(var(--spacing-inline)*73/4)]"
              aria-label="对比度"
              defaultValue={50}
            />
            <output>50</output>
          </div>
        }
      />
      <div style={{ display: "flex", width: "fit-content" }}>
        <Slider aria-label="亮度" defaultValue={50} />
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

test.each([14, 18])(
  "composer action hit boxes include all nine inset points at %ipx",
  async (font) => {
    await page.viewport(980, 620);
    const style = document.documentElement.style;
    const previous = style.getPropertyValue("--ui-font-size");
    try {
      style.setProperty("--ui-font-size", font + "px");
      mount(
        <ComposerToolbar
          leading={null}
          trailing={
            <>
              <ComposerActionButton mode="stop" emphasis="secondary" aria-label="暂停执行" />
              <ComposerActionButton mode="send" aria-label="发送" />
            </>
          }
        />,
      );
      await settled();
      const buttons = [...host.querySelectorAll("button")];
      expect(buttons).toHaveLength(2);
      expect(buttons[0].getBoundingClientRect().right).toBeLessThanOrEqual(
        buttons[1].getBoundingClientRect().left,
      );
      for (const button of buttons) {
        const { x, y, width, height } = button.getBoundingClientRect();
        for (const dx of [4, width / 2, width - 4]) {
          for (const dy of [4, height / 2, height - 4]) {
            expect(button.contains(document.elementFromPoint(x + dx, y + dy))).toBe(true);
          }
        }
      }
    } finally {
      style.setProperty("--ui-font-size", previous);
    }
  },
);

test("cancelling the panel clock releases the width animation and transition marker", async () => {
  const layout = (open: boolean) => (
    <div className="flex">
      <WorkSurface panelOpen={open} split>
        正文
      </WorkSurface>
      <aside hidden={!open} data-open={open} className="workspace-side-panel">
        侧栏
      </aside>
    </div>
  );
  mount(layout(false));
  await settled();
  flushSync(() =>
    root.render(
      <>
        <h1>组件测试</h1>
        {layout(true)}
      </>,
    ),
  );
  const surface = host.querySelector(".work-surface")!;
  const clock = host
    .querySelector("aside")!
    .getAnimations()
    .find((a) => a.id === "panel-motion");
  expect(clock).toBeDefined();
  expect(surface.hasAttribute("data-panel-transition")).toBe(true);
  clock!.cancel();
  await settled();
  expect(surface.hasAttribute("data-panel-transition")).toBe(false);
  expect(surface.getAnimations()).toHaveLength(0);
});
