import { observeResize } from "../../lib/observe-resize.js";
import {
  useEffect,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type ElementType,
} from "react";
import { TitleTooltip } from "../../components/tooltip/tooltip.js";
import { cn } from "../../lib/utils.js";

type TaskTitleOverflowTextProps = ComponentPropsWithoutRef<"p"> & {
  as?: "p" | "span";
  /** 已不再滚动，保留参数以兼容旧调用。 */
  reducedMotion?: boolean;
};

/** 长标题单行省略，悬停时用应用提示显示全名。 */
export function TaskTitleOverflowText({
  as = "p",
  reducedMotion: _reducedMotion,
  children,
  className,
  title,
  ...props
}: TaskTitleOverflowTextProps) {
  const Component = as as ElementType;
  const textRef = useRef<HTMLElement | null>(null);
  const [isOverflowing, setOverflowing] = useState(false);

  // 提示出现或消失时，TitleTooltip 会替换触发节点，需要重新观察。
  useEffect(() => {
    const textElement = textRef.current;
    if (!textElement) return;
    const updateOverflow = () => setOverflowing(textElement.scrollWidth > textElement.clientWidth);
    updateOverflow();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", updateOverflow);
      return () => window.removeEventListener("resize", updateOverflow);
    }
    return observeResize(textElement, updateOverflow);
  }, [children, isOverflowing]);

  // clip 而不是 hidden：hidden 仍是滚动容器，点击或聚焦会把标题开头横向滚出视野。
  return (
    <TitleTooltip title={isOverflowing ? title : undefined}>
      <Component
        ref={textRef}
        className={cn("min-w-0 flex-1 overflow-clip text-ellipsis whitespace-nowrap", className)}
        {...props}
      >
        {children}
      </Component>
    </TitleTooltip>
  );
}
