import { View, reduceMotion } from "nsh";
import { Skeleton } from "nsh-longbridge";
import { tr } from "../shared/i18n";

/** 返回当前骨架占位符的动效模式（受 `reduceMotion()` 严格门控）。 */
export function skeletonMotionMode(reduced = safeReduceMotion()): "static" | "pulse" {
  return reduced ? "static" : "pulse";
}

function safeReduceMotion(): boolean {
  try {
    return reduceMotion();
  } catch {
    return false;
  }
}

export type ChatTranscriptSkeletonProps = {
  testID?: string;
  innerTestID?: string;
};

/**
 * 冷会话加载期间的 2 轮对话骨架占位符：
 * - 零额外装饰框线，采用 `corner-squircle` 连续曲率，贴合用户右对齐气泡 + 助手左对齐正文节奏；
 * - 底层 `nsh-longbridge` `<Skeleton>` 与 `skeletonMotionMode()` 均严格遵循 `reduceMotion()`；
 * - 仅使用语义 Tailwind 类，零内联 `style={{}}`。
 */
export function ChatTranscriptSkeleton(props: ChatTranscriptSkeletonProps) {
  return (
    <View
      testID={props.testID ?? "chat.skeleton"}
      role="status"
      accessibilityLabel={tr("Opening conversation…")}
      accessibilityState={{ busy: true }}
      accessibilityValue={{ text: skeletonMotionMode() }}
      class="w-full max-w-[736px] self-center px-5 py-6 gap-6"
    >
      <View testID={props.innerTestID ?? "chat.skeleton.turns"} class="w-full gap-6">
        {/* Turn 1 */}
        <View testID="chat.skeleton.turn.0" class="w-full gap-3">
          <View class="w-full items-end">
            <Skeleton class="h-9 w-[46%] max-w-[320px] rounded-[18px] corner-squircle" />
          </View>
          <View class="w-full gap-2">
            <Skeleton class="h-3.5 w-[88%] rounded-sm corner-squircle" />
            <Skeleton class="h-3.5 w-[74%] rounded-sm corner-squircle" />
            <Skeleton class="h-3.5 w-[52%] rounded-sm corner-squircle" />
          </View>
        </View>

        {/* Turn 2 */}
        <View testID="chat.skeleton.turn.1" class="w-full gap-3">
          <View class="w-full items-end">
            <Skeleton class="h-9 w-[34%] max-w-[240px] rounded-[18px] corner-squircle" />
          </View>
          <View class="w-full gap-2">
            <Skeleton class="h-3.5 w-[82%] rounded-sm corner-squircle" />
            <Skeleton class="h-3.5 w-[60%] rounded-sm corner-squircle" />
          </View>
        </View>
      </View>
    </View>
  );
}
