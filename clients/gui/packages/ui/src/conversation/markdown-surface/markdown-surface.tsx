import { Component, Fragment, type ComponentProps, type ReactNode } from "react";
import { Streamdown } from "streamdown";
import { cn } from "../../lib/utils.js";

type MarkdownBoundaryProps = {
  children: ReactNode;
  text: string;
  streaming: boolean;
};

type MarkdownBoundaryState = {
  failed: boolean;
  pendingFailureCapture: boolean;
  failedText: string | null;
  failedStreaming: boolean | null;
  recoveryAttempt: number;
};

/**
 * 仅在渲染抛错后按输入内容与流式态变化执行有界单次恢复：
 * - 健康流式→静态切换不通过边界 key 强制重挂；
 * - 静态文本修正为等长合法内容时可按值变化恢复；
 * - 相同失败输入重渲染不再重复尝试，避免无限抛错循环。
 */
export class MarkdownBoundary extends Component<MarkdownBoundaryProps, MarkdownBoundaryState> {
  state: MarkdownBoundaryState = {
    failed: false,
    pendingFailureCapture: false,
    failedText: null,
    failedStreaming: null,
    recoveryAttempt: 0,
  };

  static getDerivedStateFromError(): Partial<MarkdownBoundaryState> {
    return {
      failed: true,
      pendingFailureCapture: true,
    };
  }

  static getDerivedStateFromProps(
    props: MarkdownBoundaryProps,
    state: MarkdownBoundaryState,
  ): Partial<MarkdownBoundaryState> | null {
    if (state.pendingFailureCapture) {
      return {
        pendingFailureCapture: false,
        failedText: props.text,
        failedStreaming: props.streaming,
      };
    }
    if (
      state.failed &&
      (props.text !== state.failedText || props.streaming !== state.failedStreaming)
    ) {
      return {
        failed: false,
        pendingFailureCapture: false,
        failedText: null,
        failedStreaming: null,
        recoveryAttempt: state.recoveryAttempt + 1,
      };
    }
    return null;
  }

  render() {
    if (this.state.failed) {
      return <div className="whitespace-pre-wrap break-words">{this.props.text}</div>;
    }
    return <Fragment key={this.state.recoveryAttempt}>{this.props.children}</Fragment>;
  }
}

export function MarkdownSurface({
  children,
  streaming = false,
  theme = "light",
  className,
  ...props
}: Omit<ComponentProps<typeof Streamdown>, "children"> & {
  children: string;
  streaming?: boolean;
  theme?: "light" | "dark";
}) {
  return (
    <MarkdownBoundary text={children} streaming={streaming}>
      <Streamdown
        {...props}
        key={theme}
        className={cn(
          "size-full text-ui-base leading-[1.75] tracking-conversation [&>*:first-child]:mt-0 [&>*:last-child]:mb-0",
          className,
        )}
        mode={streaming ? "streaming" : "static"}
        parseIncompleteMarkdown={streaming}
        animated={false}
        isAnimating={streaming}
      >
        {children}
      </Streamdown>
    </MarkdownBoundary>
  );
}
