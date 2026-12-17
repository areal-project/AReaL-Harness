import type { ReactNode } from "react";
import { ActivityIcon } from "../../activity-icons.js";
import { Disclosure } from "@areal/ui-web";

export type ActivityGroupProps = {
  label: string;
  /** 可选耗时或阶段副标（如 worked-for 汇总），与摘要同行低对比度展示。 */
  duration?: string;
  /** 组内存在失败或待关注项时使用 attention：常显展开箭头，不把可展开入口藏到 hover 后。 */
  tone?: "default" | "attention";
  /** 可选失败摘要（如 "2 个失败"），以状态色紧跟主摘要展示且不加底色。 */
  failureSummary?: string;
  /** 当前组正在活跃执行时启用轻柔扫光聚焦，减少动效时自动静止。 */
  active?: boolean;
  listLabel?: string;
  presentation?: "collapsible" | "inline";
  children: ReactNode;
  icon?: ReactNode;
  indicator?: ReactNode;
  status?: ReactNode;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
};

/** A reading group, not an event grouper or execution-state owner. */
export function ActivityGroup({
  label,
  duration,
  tone,
  failureSummary,
  active = false,
  listLabel = "分组活动列表",
  children,
  icon,
  indicator,
  status,
  presentation,
  open,
  onOpenChange,
}: ActivityGroupProps) {
  const accessibleLabel = failureSummary ? `${label} · ${failureSummary}` : label;
  const meta =
    failureSummary || duration ? (
      <>
        {failureSummary && <span className="areal-activity-failure">{`· ${failureSummary}`}</span>}
        {duration && <span className="areal-activity-duration">{duration}</span>}
      </>
    ) : undefined;
  return (
    <div
      className="areal-activity-group"
      data-presentation={presentation}
      data-active={active || undefined}
      data-tone={tone && tone !== "default" ? tone : undefined}
    >
      <Disclosure
        presentation={presentation}
        open={open}
        onOpenChange={onOpenChange}
        label={accessibleLabel}
        displayLabel={label}
        meta={meta}
        icon={icon}
        indicator={indicator ?? <ActivityIcon kind="chevron" size={14} />}
        keepMounted
      >
        <div className="areal-activity-list" role="region" aria-label={listLabel} tabIndex={0}>
          {children}
        </div>
      </Disclosure>
      {status && <div className="areal-activity-status">{status}</div>}
    </div>
  );
}

export function UserMessageBubble({ children }: { children: ReactNode }) {
  return <div className="user-bubble">{children}</div>;
}
