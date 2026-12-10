import { useLibraryReadOnly } from "./PlatformReadContext.js";
import { useCallback, useMemo, useRef, useState, type HTMLAttributes } from "react";
import {
  PointerSensor,
  pointerWithin,
  useDndContext,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
  type CollisionDetection,
  type DragEndEvent,
  type DragMoveEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import type { CommandParams } from "./services.js";

export type SidebarDragSource =
  | { type: "thread"; id: string; projectId: string; group: string }
  | { type: "project"; id: string; group: string }
  | { type: "section"; id: string };
type Edge = "before" | "after";
type DropRequest = Extract<CommandParams<"library">, { operation: "dropSidebar" }>;
export type SidebarDropResolver = (
  source: SidebarDragSource,
  edge: Edge,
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

/** Page-local pointer dragging reuses the panel's dnd-kit dependency. The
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
  const pointerY = useRef(0);
  const commitRef = useRef(commit);
  commitRef.current = commit;
  const revisionRef = useRef(sidebarRevision);
  revisionRef.current = sidebarRevision;
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }));
  const edgeAt = useCallback(
    (top: number, height: number): Edge =>
      pointerY.current < top + height / 2 ? "before" : "after",
    [],
  );
  const collisionDetection = useCallback<CollisionDetection>(
    (args) => {
      if (args.pointerCoordinates) pointerY.current = args.pointerCoordinates.y;
      const source = sourceAtStart.current;
      return pointerWithin(args).filter((hit) => {
        const drop: DropTarget | undefined = args.droppableContainers.find(
          (item) => item.id === hit.id,
        )?.data.current?.drop;
        const rect = args.droppableRects.get(hit.id);
        return source && drop && rect && drop.resolve(source, edgeAt(rect.top, rect.height));
      });
    },
    [edgeAt],
  );
  const request = useCallback(
    (event: DragEndEvent | DragMoveEvent) => {
      const source = sourceAtStart.current;
      const drop: DropTarget | undefined = event.over?.data.current?.drop;
      return source && drop && event.over
        ? drop.resolve(source, edgeAt(event.over.rect.top, event.over.rect.height))
        : null;
    },
    [edgeAt],
  );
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
        setActive(sourceAtStart.current);
      },
      onDragMove: updateOver,
      onDragOver: updateOver,
      onDragCancel: clear,
      onDragEnd: (event: DragEndEvent) => {
        const value = request(event);
        clear();
        if (!value) return;
        setBusy(true);
        void commitRef
          .current({ ...value, expectedSidebarRevision: revisionAtStart.current })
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

export function SidebarDragSurface({
  as: Tag = "div",
  dragId,
  dragSource,
  dragDisabled,
  dropTarget,
  children,
  style,
  ...props
}: SidebarSurfaceDragProps & HTMLAttributes<HTMLElement> & { as?: "li" | "div" }) {
  const readOnly = useLibraryReadOnly();
  const id =
    dragId ??
    (dragSource
      ? `${dragSource.type}:${dragSource.type === "thread" ? `${dragSource.projectId}:` : ""}${dragSource.id}`
      : `zone:${dropTarget?.id}`);
  const draggable = useDraggable({
    id,
    data: { source: dragSource },
    disabled: readOnly || !dragSource || dragDisabled,
  });
  const droppable = useDroppable({
    id: dropTarget?.id ?? `source:${id}`,
    data: { drop: dropTarget },
    disabled: readOnly || !dropTarget,
  });
  const { active } = useDndContext();
  return (
    <Tag
      {...props}
      {...draggable.listeners}
      draggable={false}
      ref={(element: HTMLElement | null) => {
        draggable.setNodeRef(element);
        droppable.setNodeRef(element);
      }}
      data-sidebar-drag-disabled={!dragSource || dragDisabled ? "true" : undefined}
      data-sidebar-dragging={draggable.isDragging ? "true" : undefined}
      style={{ ...style, ...(dragSource ? { touchAction: "none" } : {}) }}
      aria-describedby={active && dragSource ? draggable.attributes["aria-describedby"] : undefined}
    >
      {children}
    </Tag>
  );
}
