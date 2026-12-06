import { ActivityRowButton, ActivityRowChevron, ActivityRowText } from "@areal/ui/compositions";
import { Fragment, useId, useState, type ReactNode } from "react";
import type { Data } from "./services.js";
import { reasoningPreview } from "./conversationPresentation.js";
import { readingDisclosure, rememberDisclosure } from "./conversationReading.js";
import { useI18n } from "./i18n/IntlProvider.js";

/** Public reasoning stays available without repeating a row for every model step. */
export function ReasoningGroup({
  items,
  readingKey,
  secondary = false,
  renderGap,
}: {
  items: Data[];
  readingKey?: string;
  /** 活动组底部的次级合并推理抽屉：只给温和入口与步数，不泄露冗长的原始草稿预览。 */
  secondary?: boolean;
  renderGap?: (item: Data) => ReactNode;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(
    () => (readingKey ? readingDisclosure(readingKey) : undefined) ?? false,
  );
  const count = items.filter((item) => item.type === "reasoning").length;
  const label = secondary
    ? t("chat.activity.reasoningSteps", { count })
    : t("common.turn.reasoningCount", { count });
  const preview = open || secondary ? undefined : reasoningPreview(items);
  const sections: ({ type: "gap"; item: Data } | { type: "reasoning"; items: Data[] })[] = [];
  for (const item of items) {
    const last = sections.at(-1);
    if (item.type === "historyPageGap") sections.push({ type: "gap", item });
    else if (last?.type === "reasoning") last.items.push(item);
    else sections.push({ type: "reasoning", items: [item] });
  }
  const id = useId();
  return (
    <div
      className="reasoning-group"
      data-testid="reasoning-group"
      data-secondary={secondary ? "true" : undefined}
    >
      <ActivityRowButton
        variant="reasoning"
        aria-label={t("common.turn.reasoning")}
        title={label}
        aria-expanded={open}
        aria-controls={id}
        onClick={() => {
          if (readingKey) rememberDisclosure(readingKey, !open);
          setOpen(!open);
        }}
      >
        <ActivityRowText action={label} detail={preview} />
        <ActivityRowChevron open={open} />
      </ActivityRowButton>
      <div id={id}>
        {sections.map((section) =>
          section.type === "gap" ? (
            <Fragment key={section.item.id}>{renderGap?.(section.item)}</Fragment>
          ) : (
            <div
              key={section.items[0].id}
              className="reasoning-group-details reasoning-details"
              hidden={!open}
            >
              {section.items.map((item) => (
                <div
                  key={item.id}
                  className="reasoning-group-entry"
                  data-side-item-id={item.id}
                  data-testid="reasoning"
                >
                  {(item.summary ?? [])
                    .filter((part: unknown) => typeof part === "string" && part.trim())
                    .map((part: string, index: number) => (
                      <p key={`summary-${index}`}>{part}</p>
                    ))}
                  {(item.content ?? [])
                    .filter((part: unknown) => typeof part === "string" && part.trim())
                    .map((part: string, index: number) => (
                      <p key={`content-${index}`}>{part}</p>
                    ))}
                </div>
              ))}
            </div>
          ),
        )}
      </div>
    </div>
  );
}
