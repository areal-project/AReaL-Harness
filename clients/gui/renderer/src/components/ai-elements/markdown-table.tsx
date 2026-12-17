import { MarkdownTable as View, type MarkdownTableProps } from "@areal/harness-ui/compositions";
import { useMemo } from "react";
import type { ExtraProps } from "streamdown";
import { useZCodeIntl } from "../../i18n/IntlProvider.js";
import { toast } from "../../state/toastBus.js";
import { useTurnTranscriptScope } from "../../messages/turnTranscriptContext.js";
export {
  buildMarkdownTableText,
  buildCsvTableText,
  resolveMarkdownTableStickyScrollbarMode,
  resolveMarkdownTableStickyScrollbarOffset,
  resolveMarkdownTableFrameDistances,
  resolveMarkdownTableVirtualScrollbarMetrics,
  resolveMarkdownTableVirtualScrollMax,
} from "@areal/harness-ui/conversation-utils";
export {
  MarkdownTableHeader,
  MarkdownTableBody,
  MarkdownTableRow,
  MarkdownTableHead,
  MarkdownTableCell,
} from "@areal/harness-ui/compositions";
export type {
  MarkdownTableRows,
  MarkdownTableLabels,
  MarkdownTableProps,
  MarkdownTableHeaderProps,
  MarkdownTableBodyProps,
  MarkdownTableRowProps,
  MarkdownTableHeadProps,
  MarkdownTableCellProps,
} from "@areal/harness-ui/compositions";
export function MarkdownTable({ node, continuityScope, ...props }: MarkdownTableProps) {
  const { intl } = useZCodeIntl();
  const scope = useTurnTranscriptScope();
  const labels = useMemo(
    () => ({
      copyFailed: (error: string) =>
        intl.formatMessage({ id: "markdownTable.copyFailed" }, { error }),
      copySucceeded: intl.formatMessage({ id: "markdownTable.copySucceeded" }),
      downloadFailed: intl.formatMessage({ id: "markdownTable.downloadFailed" }),
      copyMarkdown: intl.formatMessage({ id: "markdownTable.copyMarkdown" }),
      downloadCsv: intl.formatMessage({ id: "markdownTable.downloadCsv" }),
      openPreview: intl.formatMessage({ id: "markdownTable.openPreview" }),
      collapseScrollMode: intl.formatMessage({ id: "markdownTable.collapseScrollMode" }),
      expandScrollMode: intl.formatMessage({ id: "markdownTable.expandScrollMode" }),
      previewTitle: intl.formatMessage({ id: "markdownTable.previewTitle" }),
      previewDescription: intl.formatMessage({ id: "markdownTable.previewDescription" }),
      closeDialog: intl.formatMessage({ id: "common.closeDialog" }),
    }),
    [intl],
  );
  const data = (node as ExtraProps["node"])?.data;
  const source = data && "tableMarkdown" in data ? data.tableMarkdown : undefined;
  const resolvedContinuityScope =
    continuityScope ??
    (scope.ownerKey && scope.turnId
      ? JSON.stringify([scope.viewId, scope.ownerKey, scope.turnId])
      : undefined);
  return (
    <View
      labels={labels}
      onNotify={toast}
      sourceMarkdown={typeof source === "string" ? source : undefined}
      continuityScope={resolvedContinuityScope}
      {...props}
    />
  );
}
