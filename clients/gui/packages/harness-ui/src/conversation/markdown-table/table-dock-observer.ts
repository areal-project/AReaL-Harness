import { observeResize } from "@areal/ui-web/observe-resize";
import {
  MARKDOWN_TABLE_V4_BACK_TO_BOTTOM_SELECTOR,
  MARKDOWN_TABLE_V4_COMPOSER_DOCK_SELECTOR,
  readMarkdownTableBackToBottomClearance,
  readMarkdownTableDockHeight,
} from "./table-layout.js";

const BACK_TO_BOTTOM_ANCHOR_SELECTOR = '[data-v4-back-to-bottom-anchor="composer-dock"]';
const STREAM_CONTENT_SELECTOR =
  '.message-column, [data-turn-id], [data-side-item-id], [data-streamdown="table"]';

export type MarkdownTableDockMetrics = {
  dockHeight: number;
  backToBottomClearance: number;
};

type DockSubscriber = {
  verticalViewport: HTMLElement | null;
  onChange: (metrics: MarkdownTableDockMetrics) => void;
};

function isStreamBranchElement(
  element: HTMLElement,
  streamAncestors: ReadonlySet<HTMLElement>,
): boolean {
  if (streamAncestors.has(element)) return true;
  if (element.matches(STREAM_CONTENT_SELECTOR)) return true;
  if (element.querySelector(STREAM_CONTENT_SELECTOR)) return true;
  return false;
}

function isDockOrAnchorNode(node: Node): boolean {
  if (!(node instanceof HTMLElement)) return false;
  if (
    node.matches(MARKDOWN_TABLE_V4_COMPOSER_DOCK_SELECTOR) ||
    node.matches(BACK_TO_BOTTOM_ANCHOR_SELECTOR)
  ) {
    return true;
  }
  return Boolean(
    node.querySelector(MARKDOWN_TABLE_V4_COMPOSER_DOCK_SELECTOR) ||
    node.querySelector(BACK_TO_BOTTOM_ANCHOR_SELECTOR),
  );
}

class RootDockController {
  private readonly root: HTMLElement;
  private readonly subscribers = new Set<DockSubscriber>();
  private readonly shallowObservers = new Map<HTMLElement, MutationObserver>();
  private readonly branchObservers = new Map<HTMLElement, MutationObserver>();
  private observedDock: HTMLElement | null = null;
  private observedButton: HTMLElement | null = null;
  private stopDockResize: (() => void) | undefined;
  private stopButtonResize: (() => void) | undefined;
  private rafId: number | null = null;
  private metrics: MarkdownTableDockMetrics = { dockHeight: 0, backToBottomClearance: 0 };

  constructor(root: HTMLElement) {
    this.root = root;
  }

  add(subscriber: DockSubscriber): () => void {
    const first = this.subscribers.size === 0;
    this.subscribers.add(subscriber);
    if (first) {
      this.syncTopology(false);
    } else {
      this.syncTopology(false);
    }
    return () => {
      this.subscribers.delete(subscriber);
      if (this.subscribers.size === 0) {
        this.dispose();
        controllers.delete(this.root);
      } else {
        this.syncTopology(false);
      }
    };
  }

  readMetrics(): MarkdownTableDockMetrics {
    this.metrics = {
      dockHeight: readMarkdownTableDockHeight(this.root),
      backToBottomClearance: readMarkdownTableBackToBottomClearance(this.root),
    };
    return this.metrics;
  }

  private collectStreamAncestors(): Set<HTMLElement> {
    const ancestors = new Set<HTMLElement>();
    ancestors.add(this.root);
    for (const subscriber of this.subscribers) {
      let current = subscriber.verticalViewport;
      while (current && this.root.contains(current)) {
        ancestors.add(current);
        if (current === this.root) break;
        current = current.parentElement;
      }
    }
    return ancestors;
  }

  private scheduleNotify = () => {
    if (this.rafId !== null) return;
    if (typeof requestAnimationFrame === "undefined") {
      this.flushNotify();
      return;
    }
    this.rafId = requestAnimationFrame(() => {
      this.rafId = null;
      this.flushNotify();
    });
  };

  private flushNotify() {
    const next = this.readMetrics();
    for (const subscriber of this.subscribers) {
      subscriber.onChange(next);
    }
  }

  private handleShallowMutation = (records: MutationRecord[]) => {
    let relevant =
      (this.observedDock !== null && !this.observedDock.isConnected) ||
      (this.observedButton !== null && !this.observedButton.isConnected);
    if (!relevant) {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (isDockOrAnchorNode(node) || this.isPotentialNonStreamContainer(node)) {
            relevant = true;
            break;
          }
        }
        if (relevant) break;
        for (const node of record.removedNodes) {
          if (
            node === this.observedDock ||
            node === this.observedButton ||
            isDockOrAnchorNode(node) ||
            (node instanceof HTMLElement && this.branchObservers.has(node))
          ) {
            relevant = true;
            break;
          }
        }
        if (relevant) break;
      }
    }
    if (!relevant) return;
    this.syncTopology(true);
  };

  private isPotentialNonStreamContainer(node: Node): boolean {
    if (!(node instanceof HTMLElement)) return false;
    if (
      node.matches(STREAM_CONTENT_SELECTOR) ||
      node.tagName === "P" ||
      node.tagName === "PRE" ||
      node.tagName === "TABLE"
    ) {
      return false;
    }
    return !node.querySelector(STREAM_CONTENT_SELECTOR);
  }

  private handleBranchMutation = () => {
    this.syncTopology(true);
  };

  private syncTopology(notify: boolean) {
    const streamAncestors = this.collectStreamAncestors();
    const nextShallow = new Set<HTMLElement>(streamAncestors);
    const nextBranches = new Set<HTMLElement>();

    // 对 root 与流式纵向视口链仅观察直接子级（subtree: false），流式 token 更新完全不会唤醒；
    // 对非流式兄弟容器（dock/wrapper/floating anchor）做局部子树观察，精确捕获 dock 延迟挂载、替换与同高度按钮显隐。
    for (const ancestor of streamAncestors) {
      for (const child of Array.from(ancestor.children)) {
        if (!(child instanceof HTMLElement)) continue;
        if (!isStreamBranchElement(child, streamAncestors)) {
          nextBranches.add(child);
        }
      }
    }

    const nextDock =
      this.root.querySelector<HTMLElement>(MARKDOWN_TABLE_V4_COMPOSER_DOCK_SELECTOR) ?? null;
    const nextAnchor = this.root.querySelector<HTMLElement>(BACK_TO_BOTTOM_ANCHOR_SELECTOR) ?? null;
    const nextButton =
      this.root.querySelector<HTMLElement>(MARKDOWN_TABLE_V4_BACK_TO_BOTTOM_SELECTOR) ?? null;

    if (nextDock && !nextBranches.has(nextDock)) {
      nextBranches.add(nextDock);
    }
    if (nextAnchor && !nextBranches.has(nextAnchor)) {
      nextBranches.add(nextAnchor);
    }

    if (typeof MutationObserver !== "undefined") {
      for (const [node, observer] of this.shallowObservers) {
        if (!nextShallow.has(node)) {
          observer.disconnect();
          this.shallowObservers.delete(node);
        }
      }
      for (const node of nextShallow) {
        if (!this.shallowObservers.has(node)) {
          const observer = new MutationObserver(this.handleShallowMutation);
          observer.observe(node, { childList: true, subtree: false });
          this.shallowObservers.set(node, observer);
        }
      }

      for (const [node, observer] of this.branchObservers) {
        if (!nextBranches.has(node)) {
          observer.disconnect();
          this.branchObservers.delete(node);
        }
      }
      for (const node of nextBranches) {
        if (!this.branchObservers.has(node)) {
          const observer = new MutationObserver(this.handleBranchMutation);
          observer.observe(node, { childList: true, subtree: true });
          this.branchObservers.set(node, observer);
        }
      }
    }

    if (nextDock !== this.observedDock) {
      this.stopDockResize?.();
      this.observedDock = nextDock;
      this.stopDockResize =
        this.observedDock && typeof ResizeObserver !== "undefined"
          ? observeResize(this.observedDock, this.scheduleNotify, { flush: "none" })
          : undefined;
    }

    if (nextButton !== this.observedButton) {
      this.stopButtonResize?.();
      this.observedButton = nextButton;
      this.stopButtonResize =
        this.observedButton && typeof ResizeObserver !== "undefined"
          ? observeResize(this.observedButton, this.scheduleNotify, { flush: "none" })
          : undefined;
    }

    if (notify) {
      this.scheduleNotify();
    }
  }

  private dispose() {
    for (const observer of this.shallowObservers.values()) observer.disconnect();
    this.shallowObservers.clear();
    for (const observer of this.branchObservers.values()) observer.disconnect();
    this.branchObservers.clear();
    this.stopDockResize?.();
    this.stopDockResize = undefined;
    this.stopButtonResize?.();
    this.stopButtonResize = undefined;
    this.observedDock = null;
    this.observedButton = null;
    if (this.rafId !== null && typeof cancelAnimationFrame !== "undefined") {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }
}

const controllers = new WeakMap<HTMLElement, RootDockController>();

/**
 * 为同一个会话布局根复用单一 composer dock / 回底按钮避让订阅，
 * 避免长对话中每张表格在根节点挂全子树 MutationObserver 引发流式 token 风暴。
 */
export function subscribeMarkdownTableDock(
  root: HTMLElement,
  verticalViewport: HTMLElement | null,
  onChange: (metrics: MarkdownTableDockMetrics) => void,
): { readMetrics: () => MarkdownTableDockMetrics; unsubscribe: () => void } {
  let controller = controllers.get(root);
  if (!controller) {
    controller = new RootDockController(root);
    controllers.set(root, controller);
  }
  const unsubscribe = controller.add({ verticalViewport, onChange });
  return {
    readMetrics: () => controller.readMetrics(),
    unsubscribe,
  };
}
