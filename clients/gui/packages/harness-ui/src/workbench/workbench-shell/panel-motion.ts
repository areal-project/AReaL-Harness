import { useInsertionEffect, useLayoutEffect, useRef, type RefObject } from "react";
import { observeResize } from "@areal/ui-web/observe-resize";

type Layout = { panelOpen: boolean; split: boolean; width: number };

function readingColumns(surface: HTMLElement) {
  return [
    ...surface.querySelectorAll<HTMLElement>(
      ".message-column:not(.message-embedded-column), .composer-dock, .composer-project-bar, .composer-dock > .composer-input-stack, .composer-dock > .draft-message-preview, .composer-dock > .worktree-creation-preview",
    ),
  ].filter(
    (column) =>
      column.getClientRects().length &&
      (!column.parentElement?.matches(".composer-dock") ||
        getComputedStyle(column.parentElement).display === "contents"),
  );
}

export function usePanelMotion(
  surface: RefObject<HTMLDivElement | null>,
  panelOpen: boolean,
  split: boolean,
  reducedMotion: boolean,
) {
  const previous = useRef<Layout | null>(null);
  const running = useRef<Animation[]>([]);
  const frame = useRef<number | undefined>(undefined);
  function clear(element: HTMLElement) {
    if (frame.current !== undefined) cancelAnimationFrame(frame.current);
    frame.current = undefined;
    for (const animation of running.current) animation.cancel();
    running.current = [];
    delete element.dataset.panelTransition;
  }

  // 子组件的 layout effect 可能先读布局。先锁住上次提交的宽度，
  // 让阅读控制器看不到仅用于测量的终点，尤其避免短暂夹紧 scrollTop。
  useInsertionEffect(() => {
    const prior = previous.current;
    const element = surface.current;
    if (element && !split) clear(element);
    if (
      element &&
      prior?.split &&
      split &&
      prior.panelOpen !== panelOpen &&
      !reducedMotion &&
      !running.current.length
    ) {
      element.style.flex = `0 0 ${prior.width}px`;
    }
  }, [surface, panelOpen, split, reducedMotion]);

  useLayoutEffect(() => {
    const element = surface.current;
    if (!element) return;
    const prior = previous.current;
    const pane = element.parentElement?.querySelector<HTMLElement>(
      ":scope > .workspace-side-panel:is([data-open=true], [data-exiting])",
    );
    const root = getComputedStyle(document.documentElement);
    // 构建压缩会将毫秒改写为秒，Web Animations 只接受毫秒。
    const token = root.getPropertyValue("--motion-slow").trim();
    const duration = Number.parseFloat(token) * (token.endsWith("ms") ? 1 : 1000);
    const width = () => element.getBoundingClientRect().width;
    if (
      !prior?.split ||
      !split ||
      prior.panelOpen === panelOpen ||
      reducedMotion ||
      !pane ||
      !(duration > 0)
    ) {
      clear(element);
      element.style.removeProperty("flex");
      previous.current = { panelOpen, split, width: width() };
      return;
    }

    // 反转先取正在绘制的尺寸和透明度。普通开合则先还原上一帧的容器宽度，
    // 让两种独立的容器查询（含滚动条占位）各自给出真实起点。
    const reversing = running.current.length > 0;
    const from = reversing ? width() : prior.width;
    const opacity = reversing ? Number(getComputedStyle(pane).opacity) : Number(!panelOpen);
    const columns = readingColumns(element).map((node) => ({
      node,
      start: node.getBoundingClientRect().width,
    }));
    // 仅测量终点时撑住旧高度，避免浏览器先夹紧 scrollTop，破坏阅读控制器的锚点。
    const prose = columns.find(({ node }) => node.matches(".message-column"))?.node;
    const minHeight = prose?.style.minHeight;
    if (prose) prose.style.minHeight = `${prose.getBoundingClientRect().height}px`;
    clear(element);
    element.style.removeProperty("flex");
    const to = width();
    previous.current = { panelOpen, split, width: to };
    const targets = columns.map(({ node, start }) => ({
      node,
      start,
      end: node.getBoundingClientRect().width,
    }));
    if (prose) prose.style.minHeight = minHeight ?? "";
    if (Math.abs(from - to) < 0.01) return;

    const timing = {
      duration,
      easing: root.getPropertyValue("--ease-standard").trim(),
      fill: "both",
    } as const;
    element.dataset.panelTransition = "true";
    const current = element.animate(
      [
        { width: `${from}px`, flex: "0 0 auto" },
        { width: `${to}px`, flex: "0 0 auto" },
      ],
      timing,
    );
    // 同一时间轴插值实测列宽，左右 auto margin 自然给出同进度的居中位置。
    running.current = [
      current,
      pane.animate([{ opacity }, { opacity: Number(panelOpen) }], {
        ...timing,
        id: "panel-motion",
      }),
      ...targets.map(({ node, start, end }) =>
        node.animate([{ maxWidth: `${start}px` }, { maxWidth: `${end}px` }], timing),
      ),
    ];
    // 宽度在帧回调内与淡入同步推进。这样同一帧的 ResizeObserver 能在绘制前
    // 完成阅读锚点补偿，下一帧的读取不会看到已换行但尚未校正的段落。
    const clock = running.current[1];
    const geometry = running.current.filter((animation) => animation !== clock);
    for (const animation of geometry) animation.pause();
    const advance = () => {
      if (running.current[0] !== current) return;
      frame.current = undefined;
      if (clock.playState === "idle" || !element.isConnected || !pane.isConnected) {
        clear(element);
        return;
      }
      for (const animation of geometry) animation.currentTime = clock.currentTime;
      if (clock.playState !== "finished") frame.current = requestAnimationFrame(advance);
    };
    frame.current = requestAnimationFrame(advance);
    clock.oncancel = clock.onfinish = () => {
      if (running.current[0] === current) clear(element);
    };
  }, [surface, panelOpen, split, reducedMotion]);

  useLayoutEffect(() => {
    const element = surface.current;
    if (!element) return;
    const stop = observeResize(
      element,
      () => {
        if (previous.current && !running.current.length)
          previous.current.width = element.getBoundingClientRect().width;
      },
      { flush: "none" },
    );
    return () => {
      stop();
      clear(element);
    };
  }, [surface]);
}
