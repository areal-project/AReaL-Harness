import { NativeContent } from "@areal/harness-ui/compositions";
import { useI18n } from "./i18n/IntlProvider.js";
import type { ReactNode } from "react";
import type { ConversationContentBlock } from "./conversationContent.js";
import { SettingsDisclosure } from "./settings/SettingsDisclosure.js";

export function ConversationContentView({
  blocks,
  markdown,
}: {
  blocks: readonly ConversationContentBlock[];
  markdown: (text: string, offset: number) => ReactNode;
}) {
  const { t } = useI18n();
  return (
    <>
      {blocks.map((block) => (
        <div
          key={`${block.kind}:${block.offset}`}
          className="conversation-content-block"
          data-content-kind={block.kind}
        >
          {block.kind === "markdown" ? (
            markdown(block.raw, block.offset)
          ) : block.kind === "native" ? (
            <NativeContent
              value={block.data}
              copyLabel={t("content.copy")}
              copiedLabel={t("content.copied")}
              failedLabel={t("content.copyFailed")}
              dataLabel={t("content.data")}
            />
          ) : block.kind === "pending" ? (
            <p role="status" className="conversation-content-pending">
              {t("content.preparing")}
            </p>
          ) : (
            <SettingsDisclosure
              className="conversation-content-fallback"
              title={t("content.fallback")}
            >
              <pre>{block.raw}</pre>
            </SettingsDisclosure>
          )}
        </div>
      ))}
    </>
  );
}
