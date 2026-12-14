import type { Data, Action } from "../services.js";
import { useState, useRef } from "react";
import { useI18n } from "../i18n/IntlProvider.js";
import {
  readSubmissionIdentityJson,
  safeReadPreferenceJson,
  safeReadString,
  safeRemoveItem,
  safeWritePreference,
  writeSubmissionIdentity,
} from "../resilience/safeStorage.js";
import { Button } from "../components/ui/button.js";
import { Textarea } from "../components/ui/textarea.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select.js";
import { channelQuestions, channelQuestionOptions } from "../data-shapes.js";
import { date } from "./taskPresentation.js";
import type { ReadChannel } from "./types.js";

const pendingReplyPrefix = "areal-gui:channel-pending:";
// Pending markers describe a GUI submission, not a Core execution fact. Only
// registered projects may contribute retained drafts to the global Inbox.
export function pendingChannelQuestions(projects: Data[]): Data[] {
  const allowed = new Set(projects.map((project) => project.id));
  const rows: Data[] = [];
  let keys: string[] = [];
  try {
    if (
      typeof globalThis !== "undefined" &&
      "localStorage" in globalThis &&
      globalThis.localStorage
    ) {
      for (let i = 0; i < globalThis.localStorage.length; i++) {
        const key = globalThis.localStorage.key(i);
        if (key?.startsWith(pendingReplyPrefix)) keys.push(key);
      }
    }
  } catch {
    return rows;
  }
  for (const key of keys) {
    const loaded = readSubmissionIdentityJson<{ row?: Data }>(key);
    if (loaded.status !== "ok") continue;
    const row = loaded.value.row;
    if (
      allowed.has(row?.projectId) &&
      typeof row?.taskId === "string" &&
      typeof row.message?.id === "string" &&
      typeof row.message.runId === "string" &&
      Array.isArray(row.message.questions)
    )
      rows.push(row);
  }
  return rows;
}

export type ChannelQuestionProps = {
  freshness?: "live" | "cached";
  row: Data;
  projectId: string;
  action: Action;
  disabled: boolean;
  onReplied: () => void;
  showTitle?: boolean;
};

export function ChannelQuestionForm({
  submitReply,
  readChannel,
  row,
  projectId,
  action,
  disabled,
  onReplied,
  showTitle = true,
  freshness,
  isReplyUnknown,
}: ChannelQuestionProps & {
  readChannel: ReadChannel;
  submitReply: (
    action: Action,
    row: Data,
    projectId: string,
    answers: Record<string, string>,
  ) => Promise<void>;
  isReplyUnknown: (cause: unknown) => boolean;
}) {
  const { t } = useI18n();
  const message = row.message;
  const owner = `${projectId}:${row.taskId}:${message.runId}:${message.id}`;
  const key = `areal-gui:channel-reply:${owner}`,
    pendingKey = `${pendingReplyPrefix}${owner}`;
  // 过渡：到 0.2.0 删；兼容无 Run 段旧草稿键，首次编辑后迁移并清理。
  const legacyKey = `areal-gui:channel-reply:${projectId}:${row.taskId}:${message.id}`;
  const [answers, setAnswers] = useState<Record<string, string>>(() => {
    // 过渡：到 0.2.0 删；读取无 Run 段旧草稿键。
    const sourceKey = safeReadString(key) !== null ? key : legacyKey;
    return safeReadPreferenceJson<Record<string, string>>(
      sourceKey,
      {},
      (value): value is Record<string, string> =>
        !!value && typeof value === "object" && !Array.isArray(value),
    );
  });
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [submitted, setSubmitted] = useState(false);
  const [unknown, setUnknown] = useState(() => safeReadString(pendingKey) !== null);
  const locked = useRef(false);
  const inactive = message.status !== "pending";
  const expired = message.expiresAt != null && message.expiresAt * 1000 <= Date.now();
  const change = (id: string, text: string) => {
    const next = { ...answers, [id]: text };
    setAnswers(next);
    safeWritePreference(key, JSON.stringify(next));
    // 过渡：到 0.2.0 删；清理无 Run 段旧草稿键。
    safeRemoveItem(legacyKey);
  };
  const confirmed = () => {
    safeRemoveItem(key);
    // 过渡：到 0.2.0 删；确认回复后清理无 Run 段旧草稿键。
    safeRemoveItem(legacyKey);
    safeRemoveItem(pendingKey);
    setUnknown(false);
    setSubmitted(true);
    onReplied();
  };
  const submit = async () => {
    if (locked.current || submitted || unknown || disabled || expired || inactive) return;
    locked.current = true;
    setBusy(true);
    setError("");
    try {
      const persisted = writeSubmissionIdentity(
        pendingKey,
        JSON.stringify({ row: { ...row, projectId }, answers }),
      );
      if (!persisted.ok) {
        throw new Error(t("chat.composer.sendIdentityUnavailable"));
      }
      await submitReply(action, row, projectId, answers);
      confirmed();
    } catch (cause) {
      if (isReplyUnknown(cause)) setUnknown(true);
      else safeRemoveItem(pendingKey);
      // raw-error-ok: 保留此处已有的操作失败提示。
      setError((cause as Error).message);
      onReplied();
    } finally {
      locked.current = false;
      setBusy(false);
    }
  };
  const reconcile = async () => {
    if (locked.current || disabled) return;
    locked.current = true;
    setBusy(true);
    setError("");
    try {
      const loaded = readSubmissionIdentityJson<{ row: Data; answers: Record<string, string> }>(
        pendingKey,
      );
      const pending = loaded.status === "ok" ? loaded.value : null;
      if (!pending) throw new Error("待核对记录已变化，请刷新 Inbox。");
      const messages: Data[] = [];
      await readChannel(
        action,
        { projectId, executionProjectId: pending.row.executionProjectId, taskId: row.taskId },
        (data) => {
          messages.push(...data);
        },
      );
      const question = messages.find(
        (item) =>
          item.id === message.id && item.runId === message.runId && item.kind === "question",
      );
      const matches = (value: Data) =>
        value &&
        Object.keys(value).length === Object.keys(pending.answers).length &&
        Object.entries(pending.answers).every(([id, answer]) => value[id] === answer);
      const reply = messages.find(
        (item) =>
          item.kind === "reply" &&
          item.runId === message.runId &&
          item.inReplyTo === message.id &&
          matches(item.answers),
      );
      if (question?.status === "answered" && matches(question.answers) && reply) confirmed();
      else setError("原频道尚未确认这份回答。已保留输入，不会自动重发。");
    } catch (cause) {
      // raw-error-ok: 保留此处已有的操作失败提示。
      setError((cause as Error).message);
    } finally {
      locked.current = false;
      setBusy(false);
    }
  };
  return (
    <article
      data-question-id={message.id}
      data-channel-message-id={message.id}
      className="grid gap-2 rounded-control border border-border p-3"
    >
      {showTitle && <h3 className="font-medium">{row.objective}</h3>}
      {row.projectName && <p className="text-foreground-subtle">{row.projectName}</p>}
      <p className="text-foreground-subtle">
        {message.required ? "需要回答" : "可补充回答"} ·{" "}
        {message.expiresAt ? `截止 ${date(message.expiresAt)}` : "无截止时间"}
      </p>
      {freshness && (
        <p className="text-foreground-subtle">
          {freshness === "live" ? "实时问题" : "缓存问题，尚未重新确认"}
        </p>
      )}
      {(inactive || expired) && (
        <p>
          {expired && message.status === "pending"
            ? "已过期"
            : ((
                { answered: "已回答", cancelled: "已取消", expired: "已过期" } as Record<
                  string,
                  string
                >
              )[message.status] ?? "问题已结束")}
        </p>
      )}
      {message.status === "answered" && message.answers && (
        <p>已接受的回答：{Object.values(message.answers).join("；")}</p>
      )}
      {channelQuestions(message).map((q: Data) => {
        const options = channelQuestionOptions(q);
        return (
          <label key={q.id} className="grid gap-1">
            {q.title}
            {q.allowFreeText ? (
              <Textarea
                aria-label={q.title}
                value={answers[q.id] ?? ""}
                disabled={busy || submitted || unknown || disabled || expired || inactive}
                onChange={(e) => change(q.id, e.target.value)}
                placeholder={options.join(" / ")}
              />
            ) : (
              <Select
                value={answers[q.id] ?? ""}
                disabled={busy || submitted || unknown || disabled || expired || inactive}
                onValueChange={(v) => {
                  if (v) change(q.id, v);
                }}
              >
                <SelectTrigger aria-label={q.title}>
                  <SelectValue placeholder="请选择" />
                </SelectTrigger>
                <SelectContent>
                  {options.map((v: string) => (
                    <SelectItem key={v} value={v}>
                      {v}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
          </label>
        );
      })}
      {unknown && <p role="alert">回答提交结果尚未确认，不会重复发送。</p>}
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
      <div className="flex gap-2">
        <Button
          size="sm"
          disabled={
            busy ||
            submitted ||
            unknown ||
            disabled ||
            expired ||
            inactive ||
            channelQuestions(message).some(
              (q: Data) =>
                !answers[q.id]?.trim() || new TextEncoder().encode(answers[q.id]).length > 4096,
            )
          }
          onClick={() => void submit()}
        >
          {submitted ? "已提交" : busy ? "提交中…" : "提交回答"}
        </Button>
        {unknown && (
          <Button
            size="sm"
            variant="outline"
            disabled={busy || disabled}
            onClick={() => void reconcile()}
          >
            核对回答
          </Button>
        )}
      </div>
    </article>
  );
}
