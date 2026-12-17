import { CommandDetails as DetailsView } from "@areal/harness-ui/compositions";
import { recordItems, stringItems } from "./data-shapes.js";
import { useI18n } from "./i18n/IntlProvider.js";
import { CopyTextAction } from "./MessageActions.js";
import { commandResult, toolPresentation } from "./conversationPresentation.js";
import type { Data } from "./services.js";
import { ToolCallDuration } from "./ToolCallDuration.js";
import { Disclosure } from "@areal/ui-web";

/** Input / collected output / Core outcome, with original member records one
 * disclosure deeper. This view never requests more output or executes commands.
 */
export function CommandDetails({
  item,
  expanded,
  onExpandedChange,
}: {
  item: Data;
  expanded?: boolean;
  onExpandedChange?: (expanded: boolean) => void;
}) {
  const { t } = useI18n();
  const view = toolPresentation(item);
  const output = commandResult(item);
  const process = item.processResult ?? output;
  const command = item.arguments?.command ?? stringItems(item.arguments?.argv).join(" ") ?? "";
  const rawText = recordItems(item.contentItems)
    .map((part: Data) => part.text ?? "")
    .join("\n");
  const pages: Data[] =
    item.processObservations == null ? [output] : recordItems(item.processObservations);
  const text =
    pages
      .map((page) => [page.stdout, page.stderr].filter(Boolean).join(""))
      .filter(Boolean)
      .join("") ||
    (output.error
      ? JSON.stringify(output.error, null, 2) // raw-error-ok: 工具输出详情
      : typeof output.prefix === "string"
        ? output.prefix
        : !Object.keys(output).length
          ? rawText
          : "");
  const reads = recordItems(item.processRecords).filter(
    (record: Data) => record.tool === "read_process",
  ).length;
  return (
    <DetailsView
      heading={t("chat.command.details")}
      expanded={expanded}
      onExpandedChange={onExpandedChange}
      status={
        t("chat.activity.status", { state: view.state }) +
        (process.exitCode != null
          ? ` · ${t("chat.command.exitCode", { code: process.exitCode })}`
          : "")
      }
      failed={view.failed}
      directory={item.arguments?.cwd}
      command={command}
      output={text}
      placeholder={view.running ? "等待输出…" : "无文本输出"}
      commandCopy={
        command && (
          <CopyTextAction text={command} noun="命令" className="command-copy" iconSize={14} />
        )
      }
      outputCopy={
        text && <CopyTextAction text={text} noun="输出" className="command-copy" iconSize={14} />
      }
      metadata={
        <>
          {reads > 0 && <span>{reads} 次输出读取</span>}
          <ToolCallDuration item={item} />
        </>
      }
      notices={
        <>
          {(item.processOutputIncomplete || output.truncated) && (
            <p className="command-output-notice" role="status">
              部分输出缺失或已截断
            </p>
          )}
          {item.processOutputPending && (
            <p className="command-output-notice" role="status">
              输出尚未收集完整
            </p>
          )}
          {process.stopReason && (
            <p className="command-output-notice">停止原因：{process.stopReason}</p>
          )}
        </>
      }
      raw={
        <div className="command-raw">
          <Disclosure variant="text-action" title="原始记录">
            <pre>{JSON.stringify(item.processRecords ?? [item], null, 2)}</pre>
          </Disclosure>
        </div>
      }
    />
  );
}
