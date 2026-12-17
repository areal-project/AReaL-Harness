import { Button } from "@areal/ui-web";
import { useEffect, useState } from "react";
import { useI18n, type MessageId } from "./i18n/IntlProvider.js";
import type { PendingMessage } from "./pendingMessage.js";
import { parsePromptConversationSelections } from "./conversationSelectionReference.js";
import { ConversationSelectionReferences } from "./ConversationSelectionReferences.js";
import { Box } from "lucide-react";
import { MessageResponse } from "./components/ai-elements/message.js";
import { formatSkillMentionDisplayLabel } from "./mentions/mentionMarkdown.js";
import { DraftAttachment } from "./MessageAttachment.js";
import { MessageActions } from "./MessageActions.js";

type UserMessageProjection = {
  text: string;
  skills: { name: string; source: string; id: string; revision: string }[];
};

const skillHeader =
  /^<skill name=("(?:[^"\\\r\n]|\\.)*") source=("(?:[^"\\\r\n]|\\.)*") id=("(?:[^"\\\r\n]|\\.)*") revision=("(?:[^"\\\r\n]|\\.)*")>\n/;

function skillSuffix(raw: string, start: number): UserMessageProjection["skills"] | undefined {
  const skills: UserMessageProjection["skills"] = [];
  let position = start;
  while (position < raw.length) {
    const header = skillHeader.exec(raw.slice(position));
    if (!header) return;
    try {
      const [name, source, id, revision] = header
        .slice(1)
        .map((value) => JSON.parse(value) as string);
      skills.push({ name, source, id, revision });
    } catch {
      return;
    }
    let close = raw.indexOf("\n</skill>", position + header[0].length);
    for (;;) {
      if (close < 0) return;
      const end = close + "\n</skill>".length;
      if (end === raw.length) return skills;
      if (raw.startsWith("\n\n<skill", end)) {
        position = end + 2;
        break;
      }
      close = raw.indexOf("\n</skill>", end);
    }
  }
}

function projectUserMessage(raw: string): UserMessageProjection {
  let offset = 0;
  let fence: { character: string; length: number } | undefined;
  for (const line of raw.split("\n")) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (
        marker &&
        marker[1][0] === fence.character &&
        marker[1].length >= fence.length &&
        !marker[2].trim()
      )
        fence = undefined;
    } else if (marker) {
      if (marker[1][0] !== "`" || !marker[2].includes("`"))
        fence = { character: marker[1][0], length: marker[1].length };
    } else if (
      line.startsWith("<skill ") &&
      (offset === 0 || raw.slice(offset - 2, offset) === "\n\n")
    ) {
      const skills = skillSuffix(raw, offset);
      return skills
        ? { text: raw.slice(0, offset === 0 ? 0 : offset - 2), skills }
        : { text: raw, skills: [] };
    }
    offset += line.length + 1;
  }
  return { text: raw, skills: [] };
}

export function UserMessageBody({
  children,
  theme,
  onOpenExternalUrl,
  onOpenFileLink,
  fileReferenceRoot,
}: {
  children: string;
  theme: "light" | "dark";
  onOpenExternalUrl?: (url: string) => void;
  onOpenFileLink?: (path: string) => void;
  fileReferenceRoot?: string;
}) {
  const selection = parsePromptConversationSelections(children);
  const { text, skills } = projectUserMessage(selection.visibleContent);
  const markdown = (
    <MessageResponse
      className="conversation-markdown user-message-body"
      preserveLineBreaks
      theme={theme}
      onOpenExternalUrl={onOpenExternalUrl}
      onOpenFileLink={onOpenFileLink}
      fileReferenceRoot={fileReferenceRoot}
    >
      {text}
    </MessageResponse>
  );
  if (!skills.length && !selection.references.length) return markdown;
  return (
    <div className="user-message-with-skills">
      <ConversationSelectionReferences references={selection.references} />
      {skills.map((skill, index) => (
        <span
          key={`${skill.source}:${skill.id}:${skill.revision}:${index}`}
          className="user-message-skill"
        >
          <Box size={16} aria-hidden="true" className="align-[-0.125em]" />
          {formatSkillMentionDisplayLabel(skill.name)}
        </span>
      ))}
      {text && markdown}
    </div>
  );
}

export function PendingMessageView({
  message,
  fileReferenceRoot,
  theme = "light",
  status,
}: {
  message: PendingMessage;
  fileReferenceRoot?: string;
  theme?: "light" | "dark";
  status?: MessageId;
}) {
  const { t } = useI18n();
  const [now, setNow] = useState(() => Date.now());
  const ticking = message.startedAt != null && message.elapsedSeconds == null;
  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [ticking, message.startedAt]);
  const elapsed =
    message.elapsedSeconds ??
    (message.startedAt != null
      ? Math.max(0, Math.floor((now - message.startedAt) / 1000))
      : undefined);
  const statusId =
    status ??
    message.status ??
    (message.starting ? "chat.submission.starting" : "chat.submission.sending");
  const statusLabel =
    statusId === "cloud.startingSandbox" && elapsed != null && elapsed > 0
      ? t("cloud.startingSandboxElapsed", { seconds: elapsed })
      : statusId === "cloud.sandboxReadySending" && elapsed != null
        ? t("cloud.sandboxReadySending", { seconds: elapsed })
        : t(statusId);
  return (
    <section className="pending-message" data-testid="pending-message" aria-busy="true">
      <div className="user-message">
        <div className="user-message-content">
          {!!message.files.length && (
            <div className="user-attachments">
              {message.files.map((file, index) => (
                <DraftAttachment key={index} file={file} />
              ))}
            </div>
          )}
          {(message.text || !message.files.length) && (
            <div
              className={
                message.text
                  ? "user-bubble break-words"
                  : "user-bubble whitespace-pre-wrap break-words"
              }
            >
              {message.text ? (
                <UserMessageBody theme={theme} fileReferenceRoot={fileReferenceRoot}>
                  {message.text}
                </UserMessageBody>
              ) : (
                t("chat.submission.context")
              )}
            </div>
          )}
          {message.text.trim() && <MessageActions text={message.text} />}
        </div>
      </div>
      <div className="turn-activity">
        <p className="execution-status tabular-nums" role="status">
          {statusLabel}
        </p>
        {message.cancel && (
          <Button type="button" variant="ghost" size="sm" onClick={message.cancel}>
            {t("common.navigation.cancel")}
          </Button>
        )}
      </div>
    </section>
  );
}
