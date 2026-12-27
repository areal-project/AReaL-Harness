import { observeResize } from "@areal/ui-web/observe-resize";
import { useLayoutEffect, useRef } from "react";

/** 仅拥有 DOM 布局投影；权限、Plan 和 CUA 业务状态仍由原有 hooks 管理。 */
function fitComposerToolbar(root: HTMLElement) {
  const available = root.querySelector<HTMLElement>("[data-composer-leading-actions]");
  const content = root.querySelector<HTMLElement>("[data-composer-leading-content]");
  if (!available || !content) return;
  const controls = Array.from(
    root.querySelectorAll<HTMLElement>("[data-composer-collapse-priority]"),
  ).sort(
    (a, b) =>
      Number(a.dataset.composerCollapsePriority) - Number(b.dataset.composerCollapsePriority),
  );
  // 每次从完整布局测量，避免各按钮独立 observer 互相抢空间，也覆盖语言与异步入口变化。
  delete root.dataset.composerModelIcon;
  root.style.removeProperty("--composer-model-max-width");
  delete root.dataset.composerProviderCompact;
  for (const control of controls) delete control.dataset.composerCompact;
  const prefixLine = root.querySelector<HTMLElement>(".composer-provider-prefix")?.parentElement;
  if (prefixLine && prefixLine.scrollWidth > prefixLine.clientWidth) {
    root.dataset.composerProviderCompact = "true";
  }
  const trailing = root.querySelector<HTMLElement>("[data-composer-trailing-actions]");
  const gap = Number.parseFloat(getComputedStyle(root).columnGap) || 0;
  const overflow = () => {
    const leadingWidth = content.getBoundingClientRect().width;
    // 左侧可用宽度最小为零，空组也要检查右侧是否单独溢出。
    return Math.max(
      leadingWidth - available.getBoundingClientRect().width,
      trailing
        ? leadingWidth +
            trailing.getBoundingClientRect().width +
            gap -
            root.getBoundingClientRect().width
        : 0,
    );
  };
  for (const control of controls) {
    if (overflow() <= 0) return;
    control.dataset.composerCompact = "true";
    if (control.dataset.composerCollapsePriority === "0" && overflow() > 0) {
      root.dataset.composerProviderCompact = "true";
    }
  }
  const excess = overflow();
  if (excess > 0) {
    const model = root.querySelector<HTMLElement>("[data-composer-model]");
    if (!model) return;
    const modelWidth = Math.max(28, model.getBoundingClientRect().width - excess);
    // 收起左侧文案后，剩余空间必须让给同一行的模型与发送按钮，不能靠换行掩盖溢出。
    if (modelWidth < 56) root.dataset.composerModelIcon = "true";
    else root.style.setProperty("--composer-model-max-width", `${modelWidth}px`);
  }
}

export function useComposerToolbarFit() {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const root = ref.current;
    if (!root) return;
    let lastSignature = "";
    const computeSignature = () => {
      const rootWidth = Math.round(root.getBoundingClientRect().width);
      const leadingContent = root.querySelector<HTMLElement>("[data-composer-leading-content]");
      const trailing = root.querySelector<HTMLElement>("[data-composer-trailing-actions]");
      const controls = Array.from(
        root.querySelectorAll<HTMLElement>("[data-composer-collapse-priority]"),
      ).map((el) => `${el.dataset.composerCollapsePriority}:${(el.textContent ?? "").trim()}`);
      const model = root.querySelector<HTMLElement>("[data-composer-model]");
      const effort = root.querySelector<HTMLElement>('button[aria-label^="选择思考强度"]');
      return JSON.stringify([
        rootWidth,
        Math.round(leadingContent?.getBoundingClientRect().width ?? 0),
        Math.round(trailing?.getBoundingClientRect().width ?? 0),
        controls,
        (model?.textContent ?? "").trim(),
        (effort?.textContent ?? "").trim(),
      ]);
    };
    const update = () => {
      if (!root.parentElement || root.getBoundingClientRect().width <= 0) return;
      const signature = computeSignature();
      if (signature === lastSignature) return;
      // 在不可见副本上尝试展开，避免真实按钮测量时来回移动、丢失 hover 或关闭 Tooltip。
      const probe = root.cloneNode(true) as HTMLElement;
      probe.setAttribute("aria-hidden", "true");
      probe.inert = true;
      Object.assign(probe.style, {
        position: "absolute",
        visibility: "hidden",
        pointerEvents: "none",
        width: `${root.getBoundingClientRect().width}px`,
        left: "0",
        top: "0",
      });
      root.parentElement.append(probe);
      try {
        fitComposerToolbar(probe);
        for (const key of ["composerModelIcon", "composerProviderCompact"]) {
          const next = probe.dataset[key];
          if (next) {
            if (root.dataset[key] !== next) root.dataset[key] = next;
          } else if (key in root.dataset) {
            delete root.dataset[key];
          }
        }
        const modelMaxWidth = probe.style.getPropertyValue("--composer-model-max-width");
        const prevMaxWidth = root.style.getPropertyValue("--composer-model-max-width");
        if (modelMaxWidth) {
          if (prevMaxWidth !== modelMaxWidth)
            root.style.setProperty("--composer-model-max-width", modelMaxWidth);
        } else if (prevMaxWidth) {
          root.style.removeProperty("--composer-model-max-width");
        }
        const live = root.querySelectorAll<HTMLElement>("[data-composer-collapse-priority]");
        const measured = probe.querySelectorAll<HTMLElement>("[data-composer-collapse-priority]");
        live.forEach((control, index) => {
          const nextCompact = measured[index]?.dataset.composerCompact;
          if (nextCompact) {
            if (control.dataset.composerCompact !== "true")
              control.dataset.composerCompact = "true";
          } else if ("composerCompact" in control.dataset) {
            delete control.dataset.composerCompact;
          }
        });
      } finally {
        probe.remove();
      }
      lastSignature = computeSignature();
    };
    let resizeFrame: number | null = null;
    const scheduleUpdate = () => {
      // 将 ResizeObserver 回调合并到绘制帧，避免在尺寸交付期间同步修改被观测子节点触发 ResizeObserver loop。
      if (resizeFrame !== null) return;
      resizeFrame = requestAnimationFrame(() => {
        resizeFrame = null;
        update();
      });
    };
    let stopResize: (() => void) | null = null;
    const observedSlots = new Set<HTMLElement>();
    const syncResizeTargets = () => {
      if (typeof ResizeObserver === "undefined") return;
      const nextTargets: HTMLElement[] = [
        root,
        ...root.querySelectorAll<HTMLElement>(
          "[data-composer-leading-actions], [data-composer-leading-content], [data-composer-trailing-actions]",
        ),
      ];
      if (
        stopResize &&
        nextTargets.length === observedSlots.size &&
        nextTargets.every((el) => observedSlots.has(el))
      ) {
        return;
      }
      stopResize?.();
      observedSlots.clear();
      for (const el of nextTargets) observedSlots.add(el);
      stopResize = observeResize(nextTargets, scheduleUpdate);
    };
    const isTransientIconMutation = (record: MutationRecord) => {
      const target = record.target instanceof Element ? record.target : record.target.parentElement;
      if (!target) return false;
      if (target instanceof SVGElement || target.closest("svg")) return true;
      // 固定 28×28 的主动作与上下文环内部切换图标/文字不影响工具栏宽度，不触发 clone 重排。
      return Boolean(
        target.closest(
          '[data-action-mode], [data-testid="chat-send-button"], [data-testid="context-meter"]',
        ),
      );
    };
    const handleMutations = (records: MutationRecord[]) => {
      if (records.every(isTransientIconMutation)) return;
      syncResizeTargets();
      update();
    };
    // 不观察布局属性自身，防止写 data-composer-compact 引起递归测量。
    const mutations = new MutationObserver(handleMutations);
    mutations.observe(root, { childList: true, subtree: true, characterData: true });
    syncResizeTargets();
    update();
    return () => {
      if (resizeFrame !== null) cancelAnimationFrame(resizeFrame);
      stopResize?.();
      mutations.disconnect();
    };
  }, []);
  return ref;
}
