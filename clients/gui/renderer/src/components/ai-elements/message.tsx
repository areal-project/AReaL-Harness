import { Component, Fragment, lazy, memo, Suspense, type ReactNode } from "react";
import { useI18n } from "../../i18n/IntlProvider.js";
import { cn } from "../lib/utils.js";
import type { MessageResponseProps } from "./message-response-renderer.js";

let messageResponseModule:
  | Promise<{ default: typeof import("./message-response-renderer.js").MessageResponse }>
  | undefined;

function loadMessageResponse() {
  messageResponseModule ??= import("./message-response-renderer.js").then(
    ({ MessageResponse }) => ({ default: MessageResponse }),
  );
  return messageResponseModule;
}

/** 在启动空闲期或会话切换开始时预热 Markdown 渲染块，避免首次切入长会话先画纯文本占位再二次撑开。 */
export function preloadMessageResponse() {
  return loadMessageResponse().catch(() => {
    messageResponseModule = undefined;
  });
}

const MarkdownResponse = lazy(loadMessageResponse);

type MessageResponseBoundaryProps = {
  children: ReactNode;
  text: string;
  streaming: boolean;
  className?: string;
};

type MessageResponseBoundaryState = {
  failed: boolean;
  pendingFailureCapture: boolean;
  failedText: string | null;
  failedStreaming: boolean | null;
  recoveryAttempt: number;
};

class MessageResponseBoundary extends Component<
  MessageResponseBoundaryProps,
  MessageResponseBoundaryState
> {
  state: MessageResponseBoundaryState = {
    failed: false,
    pendingFailureCapture: false,
    failedText: null,
    failedStreaming: null,
    recoveryAttempt: 0,
  };

  static getDerivedStateFromError(): Partial<MessageResponseBoundaryState> {
    return { failed: true, pendingFailureCapture: true };
  }

  static getDerivedStateFromProps(
    props: MessageResponseBoundaryProps,
    state: MessageResponseBoundaryState,
  ): Partial<MessageResponseBoundaryState> | null {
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
      return (
        <div className={cn("whitespace-pre-wrap break-words", this.props.className)}>
          {this.props.text}
        </div>
      );
    }
    return <Fragment key={this.state.recoveryAttempt}>{this.props.children}</Fragment>;
  }
}

// 仅在懒加载占位实际挂载时分段，沿用正文段距，避免切回会话时同一滚动位置落在另一段。
function PendingText({ children }: { children: string }) {
  return children.split(/\r?\n\r?\n/).map((paragraph, index) => (
    <p key={index} className="m-0 whitespace-pre-wrap break-words">
      {paragraph}
    </p>
  ));
}

export const MessageResponse = memo(function MessageResponse(props: MessageResponseProps) {
  const { t } = useI18n();
  return (
    <MessageResponseBoundary
      text={props.children}
      streaming={Boolean(props.streaming)}
      className={props.className}
    >
      <Suspense
        fallback={
          props.preserveLineBreaks ? (
            <div data-reading-pending className={props.className}>
              <PendingText>{props.children}</PendingText>
            </div>
          ) : (
            <p
              role="status"
              data-reading-pending
              className="p-3 text-ui-base text-foreground-subtle"
            >
              {t("common.loading")}
            </p>
          )
        }
      >
        <MarkdownResponse {...props} />
      </Suspense>
    </MessageResponseBoundary>
  );
});
