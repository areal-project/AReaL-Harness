import { Button } from "@areal/ui-web";
import { useLibraryReadOnly } from "./PlatformReadContext.js";
import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  type HTMLAttributes,
  type Ref,
  type KeyboardEventHandler,
} from "react";
import {
  KeyboardSensor,
  PointerSensor,
  closestCorners,
  pointerWithin,
  rectIntersection,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
  type CollisionDetection,
  type DragEndEvent,
  type DragMoveEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import { GripVertical } from "lucide-react";
import type { CommandParams } from "./services.js";

export type SidebarDragSource =
  | { type: "thread"; id: string; projectId: string; group: string }
  | { type: "project"; id: string; group: string }
  | { type: "section"; id: string };
export type SidebarDropEdge = "before" | "after";
export type SidebarRect = { top: number; height: number };
type DropRequest = Extract<CommandParams<"library">, { operation: "dropSidebar" }>;
export type SidebarDropResolver = (
  source: SidebarDragSource,
  edge: SidebarDropEdge,
) => Omit<DropRequest, "expectedSidebarRevision"> | null;
type DropTarget = {
  id: string;
  resolve: SidebarDropResolver;
};
export type SidebarSurfaceDragProps = {
  // A resource may have tree and Recents instances in the same DndContext.
  dragId?: string;
  dragSource?: SidebarDragSource;
  dragDisabled?: boolean;
  dropTarget?: DropTarget;
};

type SidebarDragActivatorContextValue = {
  setActivatorNodeRef: (element: HTMLElement | null) => void;
  onKeyDown?: KeyboardEventHandler<HTMLElement>;
  ariaDescribedBy?: string;
  isDragging: boolean;
  disabled: boolean;
};

const SidebarDragActivatorContext = createContext<SidebarDragActivatorContextValue | null>(null);
// 必须模块级稳定引用：内联对象会导致 @dnd-kit useSensor 每帧重建并唤醒全部 200+ 个 draggable/droppable 订阅者。
// 行本身也是点击目标，给按下到抬起间的指针漂移留出空间，避免误提交排序。
const POINTER_SENSOR_OPTIONS = { activationConstraint: { distance: 10 } };

/**
 * 指针与键盘拖拽共用的单一落点边缘判定函数，供碰撞检测、落点预览与提交三处一致复用（Round 3 N7）。
 * 指针拖拽以 `pointerY` 相对目标中线判定；键盘拖拽以活动元素中线相对目标中线判定。
 */
export function computeSidebarDropEdge(
  targetRect: SidebarRect,
  pointerY: number | null,
  activeRect: SidebarRect | null,
): SidebarDropEdge {
  const referenceY =
    pointerY !== null
      ? pointerY
      : activeRect !== null
        ? activeRect.top + activeRect.height / 2
        : targetRect.top;
  return referenceY < targetRect.top + targetRect.height / 2 ? "before" : "after";
}

/** Page-local pointer & keyboard dragging reuses the panel's dnd-kit dependency. The
 * Library owns the atomic placement/order transaction; no external drag payload
 * is interpreted and no Core execution command participates in a drop. */
export function useSidebarDrag(
  commit: (request: DropRequest) => Promise<unknown>,
  sidebarRevision: number,
) {
  const [active, setActive] = useState<SidebarDragSource | null>(null);
  const [over, setOver] = useState<{ key: string; position: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const sourceAtStart = useRef<SidebarDragSource | null>(null);
  const revisionAtStart = useRef(0);
  const pointerY = useRef<number | null>(null);
  const lastActiveRect = useRef<SidebarRect | null>(null);
  const committedForDrag = useRef(false);
  const commitRef = useRef(commit);
  commitRef.current = commit;
  const revisionRef = useRef(sidebarRevision);
  revisionRef.current = sidebarRevision;
  const sensors = useSensors(
    useSensor(PointerSensor, POINTER_SENSOR_OPTIONS),
    useSensor(KeyboardSensor),
  );
  const collisionDetection = useCallback<CollisionDetection>((args) => {
    const currentPointerY = args.pointerCoordinates ? args.pointerCoordinates.y : null;
    pointerY.current = currentPointerY;
    lastActiveRect.current = args.collisionRect;
    const source = sourceAtStart.current;
    if (!source) return [];
    const filterValid = (candidates: ReturnType<typeof pointerWithin>) =>
      candidates.filter((hit) => {
        const drop: DropTarget | undefined = args.droppableContainers.find(
          (item) => item.id === hit.id,
        )?.data.current?.drop;
        const rect = args.droppableRects.get(hit.id);
        if (!drop || !rect) return false;
        const edge = computeSidebarDropEdge(rect, currentPointerY, args.collisionRect);
        return Boolean(drop.resolve(source, edge));
      });
    if (currentPointerY !== null) {
      return filterValid(pointerWithin(args));
    }
    const cornerHits = filterValid(closestCorners(args));
    if (cornerHits.length > 0) return cornerHits;
    return filterValid(rectIntersection(args));
  }, []);
  const request = useCallback((event: DragEndEvent | DragMoveEvent) => {
    const source = sourceAtStart.current;
    const drop: DropTarget | undefined = event.over?.data.current?.drop;
    if (!source || !drop || !event.over) return null;
    const activeRect =
      event.active.rect.current.translated ??
      event.active.rect.current.initial ??
      lastActiveRect.current;
    const edge = computeSidebarDropEdge(event.over.rect, pointerY.current, activeRect);
    return drop.resolve(source, edge);
  }, []);
  const updateOver = useCallback(
    (event: DragMoveEvent) => {
      const value = request(event);
      const next =
        value && event.over
          ? {
              key: String(event.over.id),
              position:
                value.anchor || value.source.type === "section"
                  ? (value.edge ?? "inside")
                  : "inside",
            }
          : null;
      setOver((old) => (old?.key === next?.key && old?.position === next?.position ? old : next));
    },
    [request],
  );
  const clear = useCallback(() => {
    sourceAtStart.current = null;
    pointerY.current = null;
    lastActiveRect.current = null;
    setActive(null);
    setOver(null);
  }, []);
  const context = useMemo(
    () => ({
      sensors,
      collisionDetection,
      onDragStart: (event: DragStartEvent) => {
        sourceAtStart.current = event.active.data.current?.source ?? null;
        revisionAtStart.current = revisionRef.current;
        committedForDrag.current = false;
        const activatorEvent = event.activatorEvent;
        pointerY.current =
          activatorEvent &&
          "clientY" in activatorEvent &&
          typeof activatorEvent.clientY === "number"
            ? activatorEvent.clientY
            : null;
        lastActiveRect.current =
          event.active.rect.current.translated ?? event.active.rect.current.initial ?? null;
        setActive(sourceAtStart.current);
      },
      onDragMove: updateOver,
      onDragOver: updateOver,
      onDragCancel: clear,
      onDragEnd: (event: DragEndEvent) => {
        const value = request(event);
        const expectedSidebarRevision = revisionAtStart.current;
        clear();
        if (!value || committedForDrag.current) return;
        committedForDrag.current = true;
        setBusy(true);
        void commitRef
          .current({ ...value, expectedSidebarRevision })
          .catch(() => {})
          .finally(() => setBusy(false));
      },
    }),
    [sensors, collisionDetection, updateOver, clear, request],
  );
  return {
    active,
    over,
    busy,
    context,
    source: (dragSource: SidebarDragSource, disabled = false) => ({
      dragSource,
      dragDisabled: busy || disabled,
    }),
    target: (id: string, resolve: DropTarget["resolve"]) => ({
      dropTarget: { id, resolve },
      "data-sidebar-drop-position": over?.key === id ? over.position : undefined,
    }),
  };
}

/** 独立可聚焦键盘拖拽激活器：仅在焦点或拖拽中显现，确保行本身 Enter/Space 严格保留为选择/展开。 */
export function SidebarDragHandle({ label }: { label: string }) {
  const activator = useContext(SidebarDragActivatorContext);
  if (!activator || activator.disabled) return null;
  return (
    <span className="sidebar-drag-handle">
      <Button
        ref={activator.setActivatorNodeRef}
        type="button"
        variant="ghost-subtle"
        size="icon-xs"
        data-sidebar-drag-handle="true"
        aria-label={label}
        aria-roledescription="draggable"
        aria-pressed={activator.isDragging}
        aria-describedby={activator.ariaDescribedBy}
        onClick={(event) => event.stopPropagation()}
        onPointerDown={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          // 不可调用 stopPropagation：KeyboardSensor 在 document 监听第二次 Space/Enter 提交落点；
          // <li> 已通过 target === currentTarget 隔离，项目/分组按钮与激活器为兄弟节点。
          if (!activator.isDragging) {
            activator.onKeyDown?.(event);
          }
        }}
      >
        <GripVertical className="size-3" aria-hidden="true" />
      </Button>
    </span>
  );
}

export function SidebarDragSurface({
  as: Tag = "div",
  ref,
  dragId,
  dragSource,
  dragDisabled,
  dropTarget,
  children,
  onPointerDown,
  ...props
}: SidebarSurfaceDragProps &
  HTMLAttributes<HTMLElement> & { as?: "li" | "div"; ref?: Ref<HTMLElement> }) {
  const readOnly = useLibraryReadOnly();
  const id =
    dragId ??
    (dragSource
      ? `${dragSource.type}:${dragSource.type === "thread" ? `${dragSource.projectId}:` : ""}${dragSource.id}`
      : `zone:${dropTarget?.id}`);
  const disabled = readOnly || !dragSource || Boolean(dragDisabled);
  const draggable = useDraggable({
    id,
    data: { source: dragSource },
    disabled,
  });
  const droppable = useDroppable({
    id: dropTarget?.id ?? `source:${id}`,
    data: { drop: dropTarget },
    disabled: readOnly || !dropTarget,
  });
  // 仅向行表面绑定指针监听，键盘监听只交给独立 SidebarDragHandle，防止劫持行 Enter/Space 选择。
  const pointerDownFromDrag = draggable.listeners?.onPointerDown as
    | HTMLAttributes<HTMLElement>["onPointerDown"]
    | undefined;
  const keyDownFromDrag = draggable.listeners?.onKeyDown as
    | KeyboardEventHandler<HTMLElement>
    | undefined;
  const activatorValue = useMemo<SidebarDragActivatorContextValue>(
    () => ({
      setActivatorNodeRef: draggable.setActivatorNodeRef,
      onKeyDown: keyDownFromDrag,
      ariaDescribedBy: draggable.attributes["aria-describedby"],
      isDragging: draggable.isDragging,
      disabled,
    }),
    [
      draggable.setActivatorNodeRef,
      keyDownFromDrag,
      draggable.attributes,
      draggable.isDragging,
      disabled,
    ],
  );
  return (
    <SidebarDragActivatorContext.Provider value={activatorValue}>
      <Tag
        {...props}
        onPointerDown={(event) => {
          onPointerDown?.(event);
          if (
            !event.defaultPrevented &&
            // 无障碍合成按压可能没有主键按住，却伴随指针位置跳变。
            (event.buttons & 1) !== 0 &&
            !(
              event.target instanceof Element &&
              event.target.closest("[data-sidebar-drag-handle], [aria-haspopup]")
            )
          )
            pointerDownFromDrag?.(event);
        }}
        draggable={false}
        ref={(element: HTMLElement | null) => {
          draggable.setNodeRef(element);
          droppable.setNodeRef(element);
          if (typeof ref === "function") return ref(element);
          if (ref) ref.current = element;
        }}
        data-sidebar-drag-disabled={!dragSource || dragDisabled ? "true" : undefined}
        data-sidebar-dragging={draggable.isDragging ? "true" : undefined}
        data-sidebar-drag-source={dragSource ? "" : undefined}
      >
        {children}
      </Tag>
    </SidebarDragActivatorContext.Provider>
  );
}
