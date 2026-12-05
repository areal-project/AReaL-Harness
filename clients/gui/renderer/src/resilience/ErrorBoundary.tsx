import React from "react";
import { navigateToSafeMode, recordRootRenderCrash } from "./crashBreaker.js";
import { buildPrefilledGithubIssueUrl, openFeedbackUrl } from "./feedbackLinks.js";
import {
  formatRedactedDiagnosticSummary,
  recordRendererError,
  type ErrorBoundaryLevel,
  type RendererErrorRecord,
} from "./rendererErrorBuffer.js";

export interface ErrorBoundaryProps {
  level: ErrorBoundaryLevel;
  scope: string;
  resetKey?: string | number | boolean | null;
  children: React.ReactNode;
  fallback?: (context: {
    record: RendererErrorRecord;
    retry: () => void;
    enterSafeMode: () => void;
    copyDiagnostic: () => void;
    copied: boolean;
  }) => React.ReactNode;
  onError?: (record: RendererErrorRecord) => void;
}

interface ErrorBoundaryState {
  resetKey: ErrorBoundaryProps["resetKey"];
  record: RendererErrorRecord | null;
  copied: boolean;
}

export class ErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { resetKey: this.props.resetKey, record: null, copied: false };

  static getDerivedStateFromProps(
    props: ErrorBoundaryProps,
    state: ErrorBoundaryState,
  ): ErrorBoundaryState | null {
    return props.resetKey === state.resetKey
      ? null
      : { resetKey: props.resetKey, record: null, copied: false };
  }

  static getDerivedStateFromError(error: Error): Partial<ErrorBoundaryState> {
    return {
      record: {
        id: "pending",
        at: new Date().toISOString(),
        source: "error-boundary",
        errorName: error?.name || "Error",
        frames: [],
      },
    };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    const record = recordRendererError({
      source: "error-boundary",
      level: this.props.level,
      scope: this.props.scope,
      cause: error,
      componentStack: info?.componentStack ?? undefined,
    });
    if (this.props.level === "root") {
      recordRootRenderCrash();
    }
    this.setState({ record, copied: false });
    this.props.onError?.(record);
  }

  private readonly retry = () => {
    this.setState({ record: null, copied: false });
  };

  private readonly enterSafeMode = () => {
    navigateToSafeMode();
  };

  private readonly copyDiagnostic = () => {
    const summary = formatRedactedDiagnosticSummary({
      boundaryLevel: this.props.level,
      boundaryScope: this.props.scope,
      incidentId: this.state.record?.id ?? "unknown",
    });
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(summary).then(
        () => this.setState({ copied: true }),
        () => {},
      );
    }
  };

  private readonly openGithubFeedback = () => {
    const url = buildPrefilledGithubIssueUrl({
      surface: "boundary",
      boundaryLevel: this.props.level,
      boundaryScope: this.props.scope,
      incidentId: this.state.record?.id ?? "unknown",
    });
    openFeedbackUrl(url);
  };

  render(): React.ReactNode {
    const { record, copied } = this.state;
    if (!record) return this.props.children;
    if (this.props.fallback) {
      return this.props.fallback({
        record,
        retry: this.retry,
        enterSafeMode: this.enterSafeMode,
        copyDiagnostic: this.copyDiagnostic,
        copied,
      });
    }

    if (this.props.level === "item") {
      return (
        <div
          role="alert"
          data-error-boundary={this.props.scope}
          className="rounded-md border border-border/80 bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
        >
          <span>该条内容渲染失败（诊断 ID: {record.id.slice(0, 8)}），其余消息不受影响。</span>
          <button
            type="button"
            onClick={this.retry}
            className="ml-2 underline hover:text-foreground"
          >
            重试
          </button>
          <button
            type="button"
            onClick={this.copyDiagnostic}
            className="ml-2 underline hover:text-foreground"
          >
            {copied ? "已复制诊断" : "复制诊断"}
          </button>
          <button
            type="button"
            onClick={this.openGithubFeedback}
            className="ml-2 underline hover:text-foreground"
          >
            反馈问题
          </button>
        </div>
      );
    }

    if (this.props.level === "editor") {
      return (
        <div
          role="alert"
          data-error-boundary={this.props.scope}
          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-foreground"
        >
          <span>输入框渲染异常，已保留原草稿内容。</span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={this.retry}
              className="rounded border border-border px-2 py-1 hover:bg-muted"
            >
              重置输入框
            </button>
            <button
              type="button"
              onClick={this.copyDiagnostic}
              className="rounded border border-border px-2 py-1 hover:bg-muted"
            >
              {copied ? "已复制诊断" : "复制诊断"}
            </button>
            <button
              type="button"
              onClick={this.openGithubFeedback}
              className="rounded border border-border px-2 py-1 hover:bg-muted"
            >
              反馈问题
            </button>
          </div>
        </div>
      );
    }

    const isRoot = this.props.level === "root";
    return (
      <div
        role="alert"
        data-error-boundary={this.props.scope}
        style={
          isRoot
            ? {
                minHeight: "100vh",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                padding: "24px",
              }
            : { padding: "16px" }
        }
      >
        <div
          className="max-w-md rounded-lg border border-border bg-background p-4 text-sm text-foreground shadow-sm"
          style={{ width: "100%" }}
        >
          <div className="font-medium">
            {isRoot ? "界面遇到异常，已自动隔离" : "当前面板渲染异常"}
          </div>
          <p className="mt-1.5 text-xs text-muted-foreground">
            {isRoot
              ? "可重试或以安全模式打开，跳过上次会话并保留历史与草稿。"
              : "其他区域与侧栏仍可正常操作。"}
          </p>
          <p className="mt-1 font-mono text-[11px] text-muted-foreground">
            诊断 ID: {record.id.slice(0, 8)} · {record.errorName}
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            <button
              type="button"
              onClick={this.retry}
              className="rounded border border-border bg-primary px-3 py-1.5 text-xs text-primary-foreground"
            >
              重试当前视图
            </button>
            {isRoot && (
              <button
                type="button"
                onClick={this.enterSafeMode}
                className="rounded border border-border px-3 py-1.5 text-xs hover:bg-muted"
              >
                安全模式打开
              </button>
            )}
            <button
              type="button"
              onClick={this.copyDiagnostic}
              className="rounded border border-border px-3 py-1.5 text-xs hover:bg-muted"
            >
              {copied ? "已复制脱敏诊断" : "复制脱敏诊断"}
            </button>
            <button
              type="button"
              onClick={this.openGithubFeedback}
              className="rounded border border-border px-3 py-1.5 text-xs hover:bg-muted"
            >
              反馈问题
            </button>
          </div>
        </div>
      </div>
    );
  }
}
