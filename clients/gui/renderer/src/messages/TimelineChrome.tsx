import { memo } from "react";
import { TimelineBottomButton } from "../TimelineBottomButton.js";
import { useReadingChrome, type ReadingChromeStore } from "./readingChromeStore.js";

export type TimelineChromeProps = {
  store: ReadingChromeStore;
  onReturnToBottom: () => void;
};

/**
 * 独立订阅 ReadingChromeStore 的底部渐隐与“滚动到底部”浮层：
 * 2px / 120px 阈值翻转只触发本轻量组件重渲染，父级 Messages 与轮次子树保持 0 次提交。
 */
export const TimelineChrome = memo(function TimelineChrome({
  store,
  onReturnToBottom,
}: TimelineChromeProps) {
  const { readingHistory, overflowBelow } = useReadingChrome(store);
  return (
    <>
      {/* 时间线在下方仍有内容时于 Composer 上沿渐隐，滚到底后消失以避免遮挡末尾实时状态行（CONV-PROCESS-01）。 */}
      <div
        aria-hidden="true"
        className={
          overflowBelow
            ? "pointer-events-none absolute inset-x-0 bottom-[var(--timeline-clearance,0)] z-1 h-(--conversation-fade) bg-linear-to-b from-transparent to-background transition-opacity duration-(--motion-fast)"
            : "pointer-events-none absolute inset-x-0 bottom-[var(--timeline-clearance,0)] z-1 h-(--conversation-fade) bg-linear-to-b from-transparent to-background opacity-0 transition-opacity duration-(--motion-fast)"
        }
      />
      {/* 回看历史时显示“滚动到底部”入口。 */}
      <div className="timeline-float pointer-events-none absolute bottom-(--spacing-inline) left-1/2 z-3 flex -translate-x-1/2 items-center gap-(--spacing-inline) *:pointer-events-auto">
        {readingHistory && <TimelineBottomButton onClick={onReturnToBottom} />}
      </div>
    </>
  );
});
