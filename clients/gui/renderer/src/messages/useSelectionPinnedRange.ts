import { useEffect, useRef, type RefObject } from "react";
import type { Data } from "../services.js";
import type { TurnPinRegistry } from "./transcriptHandle.js";

/** 允许在 DOM 内完整固定连续跨轮选区的最大轮次数；超过时切换逻辑选区与自定义 copy 序列化。 */
export const MAX_SELECTION_PIN_TURNS = 120;

export type SelectionEndpoint = {
  readonly turnId: string;
  readonly itemId?: string;
  readonly blockIndex?: number;
  readonly charOffset: number;
};

export type SelectionPinPlan =
  | {
      readonly status: "empty";
      readonly pinnedTurnIds: readonly string[];
      readonly exceedsPinCap: false;
    }
  | {
      readonly status: "evicted";
      readonly missingEndpoint: "anchor" | "focus" | "both";
      readonly pinnedTurnIds: readonly string[];
      readonly exceedsPinCap: false;
    }
  | {
      readonly status: "pinned";
      readonly startIndex: number;
      readonly endIndex: number;
      readonly pinnedTurnIds: readonly string[];
      readonly exceedsPinCap: false;
    }
  | {
      readonly status: "logical-overflow";
      readonly startIndex: number;
      readonly endIndex: number;
      readonly pinnedTurnIds: readonly string[];
      readonly exceedsPinCap: true;
    };

/**
 * 基于稳定 turnId 动态解析选区起止跨度：
 * - 不依赖易随前置分页偏移的数值索引；
 * - 跨度 <= 120 轮时固定完整连续区间以支持原生拖选与 Cmd+C；
 * - 跨度 > 120 轮时仅固定起止两端并标记 logical-overflow，由自定义 copy 完整序列化常驻文本。
 */
export function resolveSelectionPinPlan(params: {
  turns: readonly Data[];
  anchorTurnId: string | undefined;
  focusTurnId: string | undefined;
  maxPinnedTurns?: number;
}): SelectionPinPlan {
  const { turns, anchorTurnId, focusTurnId, maxPinnedTurns = MAX_SELECTION_PIN_TURNS } = params;
  if (!anchorTurnId || !focusTurnId) {
    return { status: "empty", pinnedTurnIds: [], exceedsPinCap: false };
  }

  let anchorIdx = -1;
  let focusIdx = -1;
  for (let i = 0; i < turns.length; i += 1) {
    const id = String(turns[i]?.id ?? "");
    if (id === anchorTurnId) anchorIdx = i;
    if (id === focusTurnId) focusIdx = i;
    if (anchorIdx >= 0 && focusIdx >= 0) break;
  }

  if (anchorIdx < 0 || focusIdx < 0) {
    const missingEndpoint =
      anchorIdx < 0 && focusIdx < 0 ? "both" : anchorIdx < 0 ? "anchor" : "focus";
    return { status: "evicted", missingEndpoint, pinnedTurnIds: [], exceedsPinCap: false };
  }

  const startIndex = Math.min(anchorIdx, focusIdx);
  const endIndex = Math.max(anchorIdx, focusIdx);
  const spanLength = endIndex - startIndex + 1;

  if (spanLength <= maxPinnedTurns) {
    const pinnedTurnIds: string[] = [];
    for (let i = startIndex; i <= endIndex; i += 1) {
      const id = String(turns[i]?.id ?? "");
      if (id) pinnedTurnIds.push(id);
    }
    return {
      status: "pinned",
      startIndex,
      endIndex,
      pinnedTurnIds,
      exceedsPinCap: false,
    };
  }

  const startId = String(turns[startIndex]?.id ?? "");
  const endId = String(turns[endIndex]?.id ?? "");
  const endpoints =
    startId === endId ? (startId ? [startId] : []) : [startId, endId].filter(Boolean);
  return {
    status: "logical-overflow",
    startIndex,
    endIndex,
    pinnedTurnIds: endpoints,
    exceedsPinCap: true,
  };
}

/** 提取单轮在常驻历史内的可读投影纯文本（供 >120 轮或 Mod+A 确定性复制使用）。 */
export function projectTurnPlainText(turn: Data): string {
  const items = Array.isArray(turn.items) ? (turn.items as Data[]) : [];
  const parts: string[] = [];
  for (const item of items) {
    if (!item || item.historyOmitted === true) continue;
    if (item.type === "userMessage" && Array.isArray(item.content)) {
      const text = (item.content as Data[])
        .map((part) => (typeof part?.text === "string" ? part.text : ""))
        .filter(Boolean)
        .join("\n");
      if (text) parts.push(text);
    } else if (item.type === "agentMessage" && typeof item.text === "string" && item.text) {
      parts.push(item.text);
    } else if (
      item.type === "dynamicToolCall" &&
      Array.isArray(item.contentItems) &&
      item.contentItems.length > 0
    ) {
      const text = (item.contentItems as Data[])
        .map((entry) => (typeof entry?.text === "string" ? entry.text : ""))
        .filter(Boolean)
        .join("\n");
      if (text) parts.push(text);
    } else if (typeof item.text === "string" && item.text) {
      parts.push(item.text);
    }
  }
  return parts.join("\n");
}

/**
 * 确定性序列化常驻历史中起止端点之间的完整投影文本（自动规范化向上/向下拖选方向，绝不静默截断）。
 */
export function serializeResidentTurnSpan(
  turns: readonly Data[],
  anchor: SelectionEndpoint,
  focus: SelectionEndpoint,
): { text: string; evicted: boolean } {
  const anchorIdx = turns.findIndex((t) => String(t?.id ?? "") === anchor.turnId);
  const focusIdx = turns.findIndex((t) => String(t?.id ?? "") === focus.turnId);
  if (anchorIdx < 0 || focusIdx < 0) {
    return { text: "", evicted: true };
  }
  const forward =
    anchorIdx < focusIdx || (anchorIdx === focusIdx && anchor.charOffset <= focus.charOffset);
  const start = forward ? anchor : focus;
  const end = forward ? focus : anchor;
  const startIdx = Math.min(anchorIdx, focusIdx);
  const endIdx = Math.max(anchorIdx, focusIdx);

  if (startIdx === endIdx) {
    const full = projectTurnPlainText(turns[startIdx]!);
    const from = Math.max(0, Math.min(start.charOffset, full.length));
    const to =
      end.charOffset > 0 ? Math.max(from, Math.min(end.charOffset, full.length)) : full.length;
    return { text: full.slice(from, to), evicted: false };
  }

  const chunks: string[] = [];
  for (let i = startIdx; i <= endIdx; i += 1) {
    const raw = projectTurnPlainText(turns[i]!);
    if (i === startIdx) {
      const from = Math.max(0, Math.min(start.charOffset, raw.length));
      chunks.push(raw.slice(from));
    } else if (i === endIdx) {
      const to = end.charOffset > 0 ? Math.min(end.charOffset, raw.length) : raw.length;
      chunks.push(raw.slice(0, to));
    } else {
      chunks.push(raw);
    }
  }
  return { text: chunks.filter((chunk) => chunk.length > 0).join("\n\n"), evicted: false };
}

function resolveEndpointFromDom(
  container: HTMLElement,
  node: Node | null,
  offset: number,
): SelectionEndpoint | undefined {
  if (!node || !container.contains(node)) return undefined;
  const element = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
  const section = element?.closest<HTMLElement>("section[data-turn-id]");
  const turnId = section?.dataset.turnId;
  if (!section || !turnId) return undefined;
  const sideItem = element?.closest<HTMLElement>("[data-side-item-id]");
  const itemId = sideItem?.dataset.sideItemId || undefined;

  let charOffset = Math.max(0, offset);
  if (typeof document !== "undefined" && typeof document.createRange === "function") {
    try {
      const prefix = document.createRange();
      prefix.selectNodeContents(section);
      prefix.setEnd(node, offset);
      charOffset = prefix.toString().length;
    } catch {
      charOffset = Math.max(0, offset);
    }
  }

  let blockIndex: number | undefined;
  if (sideItem) {
    const children = Array.from(section.children);
    const idx = children.findIndex((child) => child === sideItem || child.contains(sideItem));
    if (idx >= 0) blockIndex = idx;
  }

  return { turnId, itemId, blockIndex, charOffset };
}

export type LogicalSelectionState = {
  readonly anchor: SelectionEndpoint;
  readonly focus: SelectionEndpoint;
  readonly selectAllResident?: boolean;
};

/**
 * 基于稳定 turnId 的跨轮选区固定与超长常驻复制钩子：
 * - 普通跨轮选区（<= 120 轮）持续固定连续区间；
 * - 超过 120 轮或在超长线程内按 Mod+A 时维持逻辑选区并拦截 copy 输出完整常驻投影文本；
 * - 端点被驱逐时清理固定集并通知上层。
 */
export function useSelectionPinnedRange({
  container,
  turns,
  pinRegistry,
  enabled,
  onEvictedSelection,
}: {
  container: RefObject<HTMLDivElement | null>;
  turns: readonly Data[];
  pinRegistry: TurnPinRegistry;
  enabled: boolean;
  onEvictedSelection?: (missingEndpoint: "anchor" | "focus" | "both") => void;
}) {
  const turnsRef = useRef(turns);
  turnsRef.current = turns;
  const onEvictedRef = useRef(onEvictedSelection);
  onEvictedRef.current = onEvictedSelection;
  const logicalSelectionRef = useRef<LogicalSelectionState | null>(null);

  // 每当常驻轮次列表因分页前置插入或淘汰变化时，按稳定 turnId 重算固定集合。
  useEffect(() => {
    if (!enabled) {
      logicalSelectionRef.current = null;
      pinRegistry.clearSource("selection");
      return;
    }
    const logical = logicalSelectionRef.current;
    if (!logical) return;
    const plan = resolveSelectionPinPlan({
      turns,
      anchorTurnId: logical.anchor.turnId,
      focusTurnId: logical.focus.turnId,
    });
    if (plan.status === "evicted") {
      logicalSelectionRef.current = null;
      pinRegistry.clearSource("selection");
      onEvictedRef.current?.(plan.missingEndpoint);
      return;
    }
    pinRegistry.setPinnedTurnIds("selection", plan.pinnedTurnIds);
  }, [enabled, turns, pinRegistry]);

  useEffect(() => {
    if (!enabled) return;
    const element = container.current;
    if (!element) return;

    const syncFromNativeSelection = () => {
      const sel = typeof window !== "undefined" ? window.getSelection() : null;
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
        // 若当前处于超 120 轮逻辑选区模式且仅因虚拟卸载导致原生选区折叠，保留逻辑选区直至显式取消。
        if (!logicalSelectionRef.current?.selectAllResident) {
          const prev = logicalSelectionRef.current;
          if (prev) {
            const plan = resolveSelectionPinPlan({
              turns: turnsRef.current,
              anchorTurnId: prev.anchor.turnId,
              focusTurnId: prev.focus.turnId,
            });
            if (!plan.exceedsPinCap) {
              logicalSelectionRef.current = null;
              pinRegistry.clearSource("selection");
            }
          }
        }
        return;
      }

      const anchor = resolveEndpointFromDom(element, sel.anchorNode, sel.anchorOffset);
      const focus = resolveEndpointFromDom(element, sel.focusNode, sel.focusOffset);
      if (!anchor || !focus) {
        if (!logicalSelectionRef.current?.selectAllResident) {
          logicalSelectionRef.current = null;
          pinRegistry.clearSource("selection");
        }
        return;
      }

      logicalSelectionRef.current = { anchor, focus, selectAllResident: false };
      const plan = resolveSelectionPinPlan({
        turns: turnsRef.current,
        anchorTurnId: anchor.turnId,
        focusTurnId: focus.turnId,
      });
      if (plan.status === "evicted") {
        logicalSelectionRef.current = null;
        pinRegistry.clearSource("selection");
        onEvictedRef.current?.(plan.missingEndpoint);
        return;
      }
      pinRegistry.setPinnedTurnIds("selection", plan.pinnedTurnIds);
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && logicalSelectionRef.current) {
        logicalSelectionRef.current = null;
        pinRegistry.clearSource("selection");
        return;
      }
      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === "a") {
        const target = event.target instanceof Element ? event.target : null;
        if (target?.closest("input, textarea, [contenteditable='true']")) return;
        const currentTurns = turnsRef.current;
        if (currentTurns.length <= MAX_SELECTION_PIN_TURNS) return;
        event.preventDefault();
        const firstId = String(currentTurns[0]?.id ?? "");
        const lastId = String(currentTurns[currentTurns.length - 1]?.id ?? "");
        if (!firstId || !lastId) return;
        const lastTextLen = projectTurnPlainText(currentTurns[currentTurns.length - 1]!).length;
        logicalSelectionRef.current = {
          anchor: { turnId: firstId, charOffset: 0 },
          focus: { turnId: lastId, charOffset: lastTextLen },
          selectAllResident: true,
        };
        pinRegistry.setPinnedTurnIds("selection", [firstId, lastId]);
      }
    };

    const onPointerDown = () => {
      if (logicalSelectionRef.current?.selectAllResident) {
        logicalSelectionRef.current = null;
        pinRegistry.clearSource("selection");
      }
    };

    const onCopy = (event: ClipboardEvent) => {
      const logical = logicalSelectionRef.current;
      if (!logical) return;
      const currentTurns = turnsRef.current;
      const plan = resolveSelectionPinPlan({
        turns: currentTurns,
        anchorTurnId: logical.anchor.turnId,
        focusTurnId: logical.focus.turnId,
      });
      if (plan.status === "evicted") {
        logicalSelectionRef.current = null;
        pinRegistry.clearSource("selection");
        onEvictedRef.current?.(plan.missingEndpoint);
        return;
      }
      if (!plan.exceedsPinCap && !logical.selectAllResident) return;
      const serialized = serializeResidentTurnSpan(currentTurns, logical.anchor, logical.focus);
      if (serialized.evicted) {
        logicalSelectionRef.current = null;
        pinRegistry.clearSource("selection");
        onEvictedRef.current?.("both");
        return;
      }
      if (event.clipboardData) {
        event.preventDefault();
        event.clipboardData.setData("text/plain", serialized.text);
      }
    };

    document.addEventListener("selectionchange", syncFromNativeSelection);
    element.addEventListener("keydown", onKeyDown);
    element.addEventListener("pointerdown", onPointerDown);
    element.addEventListener("copy", onCopy);
    return () => {
      document.removeEventListener("selectionchange", syncFromNativeSelection);
      element.removeEventListener("keydown", onKeyDown);
      element.removeEventListener("pointerdown", onPointerDown);
      element.removeEventListener("copy", onCopy);
      pinRegistry.clearSource("selection");
    };
  }, [container, enabled, pinRegistry]);
}
