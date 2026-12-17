import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ChevronDown, ChevronUp } from "lucide-react";
import { Button } from "../../components/button/button.js";
import { observeResize } from "../../lib/observe-resize.js";

function findVerticalScrollContainer(element: HTMLElement): HTMLElement | null {
  if (typeof window === "undefined") return null;
  let current = element.parentElement;
  while (current) {
    const style = window.getComputedStyle(current);
    const canScrollY = /auto|scroll|overlay/u.test(style.overflowY);
    if (canScrollY && current.scrollHeight > current.clientHeight + 1) {
      return current;
    }
    current = current.parentElement;
  }
  return null;
}

function isReaderHoldingInside(element: HTMLElement): boolean {
  if (typeof document === "undefined") return false;
  const activeElement = document.activeElement;
  if (activeElement instanceof Node && element.contains(activeElement)) {
    return true;
  }
  const selection = typeof window !== "undefined" ? window.getSelection() : null;
  if (selection && !selection.isCollapsed && selection.rangeCount > 0) {
    try {
      const range = selection.getRangeAt(0);
      if (element.contains(range.commonAncestorContainer)) return true;
    } catch {}
  }
  const scroller = findVerticalScrollContainer(element);
  if (!scroller) return false;
  const remaining = scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop;
  if (remaining <= 4) return false;
  const elementRect = element.getBoundingClientRect();
  const scrollerRect = scroller.getBoundingClientRect();
  return elementRect.bottom > scrollerRect.top + 1 && elementRect.top < scrollerRect.bottom - 1;
}

export type CollapsibleTextProps = {
  children: ReactNode;
  expanded?: boolean;
  defaultExpanded?: boolean;
  onExpandedChange?: (expanded: boolean) => void;
  onRequestReveal?: (element: HTMLElement) => void;
  /** 设为 false 时保持 DOM 包裹层级稳定但不启用折叠裁切（供流式 commentary 落定过渡使用）。 */
  active?: boolean;
  expandLabel?: string;
  collapseLabel?: string;
};

/** Presentation only: the original content and caller-owned copy actions stay intact. */
export function CollapsibleText({
  children,
  expanded: controlledExpanded,
  defaultExpanded = false,
  onExpandedChange,
  onRequestReveal,
  active = true,
  expandLabel = "展开全文",
  collapseLabel = "收起",
}: CollapsibleTextProps) {
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const [expandable, setExpandable] = useState(false);
  const [uncontrolledExpanded, setUncontrolledExpanded] = useState(defaultExpanded);
  const isControlled = controlledExpanded !== undefined;
  const expanded = isControlled ? controlledExpanded : uncontrolledExpanded;
  const [deferredClamp, setDeferredClamp] = useState(false);
  const prevActiveRef = useRef(active);
  const pendingRevealRef = useRef(false);
  const onExpandedChangeRef = useRef(onExpandedChange);
  onExpandedChangeRef.current = onExpandedChange;
  const onRequestRevealRef = useRef(onRequestReveal);
  onRequestRevealRef.current = onRequestReveal;

  useLayoutEffect(() => {
    const prevActive = prevActiveRef.current;
    prevActiveRef.current = active;
    if (!active) {
      setExpandable(false);
      setDeferredClamp(false);
      return;
    }
    const outer = viewport.current,
      inner = content.current,
      rootNode = root.current;
    if (!outer || !inner) return;
    const measure = () => {
      const css = getComputedStyle(outer);
      const limit =
        parseFloat(css.lineHeight) * Number(css.getPropertyValue("--long-text-preview-lines"));
      const exceeds = Number.isFinite(limit) && inner.getBoundingClientRect().height > limit + 1;
      setExpandable(exceeds);
      return exceeds;
    };
    const exceeds = measure();
    // 流式过程正文落定切入可折叠态时，若读者正在回看该长段正文，暂缓裁切以免内容在眼前骤缩；
    // 直到读者主动点击收起或回到底部离开该段后再自然收拢。
    if (!prevActive && exceeds && rootNode && isReaderHoldingInside(rootNode)) {
      if (isControlled) {
        onExpandedChangeRef.current?.(true);
      } else {
        setUncontrolledExpanded(true);
      }
      setDeferredClamp(true);
    }
    const stopInner = observeResize(inner, measure);
    const stopOuter = observeResize(outer, measure);
    return () => {
      stopInner();
      stopOuter();
    };
  }, [active, isControlled]);

  useEffect(() => {
    if (!active || !deferredClamp) return;
    const rootNode = root.current;
    if (!rootNode) return;
    const scroller = findVerticalScrollContainer(rootNode);
    if (!scroller) return;
    const settleWhenUnheld = () => {
      const remaining = scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop;
      if (remaining > 2) return;
      const rootRect = rootNode.getBoundingClientRect();
      const scrollerRect = scroller.getBoundingClientRect();
      // 仅当读者已回到底部且该段完全位于视口上方（不可见）时收拢，避免可见区跳动。
      if (rootRect.bottom <= scrollerRect.top) {
        setDeferredClamp(false);
        if (isControlled) {
          onExpandedChangeRef.current?.(false);
        } else {
          setUncontrolledExpanded(false);
        }
      }
    };
    scroller.addEventListener("scroll", settleWhenUnheld, { passive: true });
    return () => scroller.removeEventListener("scroll", settleWhenUnheld);
  }, [active, deferredClamp, isControlled]);

  useLayoutEffect(() => {
    if (!pendingRevealRef.current) return;
    pendingRevealRef.current = false;
    const target = root.current;
    if (!target?.isConnected) return;
    if (onRequestRevealRef.current) {
      onRequestRevealRef.current(target);
      return;
    }
    requestAnimationFrame(() => {
      if (target.isConnected) target.scrollIntoView({ block: "nearest" });
    });
  }, [expanded]);

  const change = (next: boolean) => {
    setDeferredClamp(false);
    onExpandedChange?.(next);
    if (!isControlled) {
      setUncontrolledExpanded(next);
    }
    // A reader may collapse from the bottom of a tall message. Keep its
    // preview/control reachable without changing the surrounding scroll owner.
    if (!next) {
      pendingRevealRef.current = true;
    }
  };
  return (
    <div
      className={active ? "collapsible-text" : undefined}
      ref={root}
      data-expanded={active ? expanded : undefined}
      data-expandable={active ? expandable : undefined}
    >
      <div
        id={id}
        {...(active && expandable && !expanded && { "data-layout-role": "clipped-preview" })}
        className={active ? "collapsible-text-viewport" : undefined}
        ref={viewport}
        onFocusCapture={() => {
          if (active && expandable && !expanded) change(true);
        }}
      >
        <div className={active ? "collapsible-text-content" : undefined} ref={content}>
          {children}
        </div>
      </div>
      {active && expandable && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="collapsible-text-toggle"
          aria-expanded={expanded}
          aria-controls={id}
          onClick={() => change(!expanded)}
        >
          {expanded ? collapseLabel : expandLabel}
          {expanded ? <ChevronUp aria-hidden="true" /> : <ChevronDown aria-hidden="true" />}
        </Button>
      )}
    </div>
  );
}
