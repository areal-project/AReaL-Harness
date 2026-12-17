import { Button } from "@areal/ui-web";
import { useState } from "react";
import { ChevronDown, ChevronRight, WrapText } from "lucide-react";
import { CopyTextAction } from "../MessageActions.js";
import { useI18n } from "../i18n/IntlProvider.js";

function JsonNode({
  name,
  value,
  depth,
  defaultExpandDepth,
  wrapStrings,
  collapseLabel,
  expandLabel,
}: {
  name?: string;
  value: unknown;
  depth: number;
  defaultExpandDepth: number;
  wrapStrings: boolean;
  collapseLabel: string;
  expandLabel: string;
}) {
  const isArray = Array.isArray(value);
  const isObject = value !== null && typeof value === "object" && !isArray;
  const isBranch = isArray || isObject;
  const [open, setOpen] = useState(depth < defaultExpandDepth);

  if (!isBranch) {
    let valueClass = "trajectory-json-primitive";
    let rendered: string;
    if (typeof value === "string") {
      valueClass = "trajectory-json-string";
      rendered = JSON.stringify(value);
    } else if (typeof value === "number" || typeof value === "boolean") {
      valueClass = "trajectory-json-literal";
      rendered = String(value);
    } else if (value === null) {
      valueClass = "trajectory-json-keyword";
      rendered = "null";
    } else {
      rendered = String(value);
    }
    return (
      <div className="trajectory-json-row" data-wrap={wrapStrings || undefined}>
        <span className="trajectory-json-spacer" aria-hidden="true" />
        {name !== undefined && (
          <>
            <span className="trajectory-json-key">{name}</span>
            <span className="trajectory-json-punct">: </span>
          </>
        )}
        <span className={valueClass}>{rendered}</span>
      </div>
    );
  }

  const entries: Array<[string, unknown]> = isArray
    ? value.map((item, idx) => [String(idx), item])
    : Object.entries(value as Record<string, unknown>);
  const openBracket = isArray ? "[" : "{";
  const closeBracket = isArray ? "]" : "}";

  if (entries.length === 0) {
    return (
      <div className="trajectory-json-row">
        <span className="trajectory-json-spacer" aria-hidden="true" />
        {name !== undefined && (
          <>
            <span className="trajectory-json-key">{name}</span>
            <span className="trajectory-json-punct">: </span>
          </>
        )}
        <span className="trajectory-json-punct">
          {openBracket}
          {closeBracket}
        </span>
      </div>
    );
  }

  return (
    <div className="trajectory-json-branch">
      <div className="trajectory-json-row">
        <Button
          size="icon-xs"
          variant="ghost-subtle"
          type="button"
          aria-expanded={open}
          aria-label={
            name
              ? `${open ? collapseLabel : expandLabel} ${name}`
              : open
                ? collapseLabel
                : expandLabel
          }
          onClick={() => setOpen((prev) => !prev)}
        >
          {open ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
        </Button>
        {name !== undefined && (
          <>
            <span className="trajectory-json-key">{name}</span>
            <span className="trajectory-json-punct">: </span>
          </>
        )}
        <span className="trajectory-json-punct">{openBracket}</span>
        {!open && (
          <>
            <span className="trajectory-json-summary">
              {isArray ? `${entries.length} items` : `${entries.length} keys`}
            </span>
            <span className="trajectory-json-punct">{closeBracket}</span>
          </>
        )}
      </div>
      {open && (
        <div className="trajectory-json-children">
          {entries.map(([key, child]) => (
            <JsonNode
              key={key}
              name={key}
              value={child}
              depth={depth + 1}
              defaultExpandDepth={defaultExpandDepth}
              wrapStrings={wrapStrings}
              collapseLabel={collapseLabel}
              expandLabel={expandLabel}
            />
          ))}
          <div className="trajectory-json-row">
            <span className="trajectory-json-spacer" aria-hidden="true" />
            <span className="trajectory-json-punct">{closeBracket}</span>
          </div>
        </div>
      )}
    </div>
  );
}

export function TrajectoryJsonTree({
  data,
  rawFallback,
  preview = false,
  isError = false,
  copyNoun,
}: {
  data: unknown;
  rawFallback?: string;
  preview?: boolean;
  isError?: boolean;
  copyNoun?: string;
}) {
  const { t } = useI18n();
  const [wrapStrings, setWrapStrings] = useState(true);

  if (data === undefined && !rawFallback) {
    return <p className="trajectory-inspector-empty">{t("trace.entryEmpty")}</p>;
  }

  const copyPayload = () =>
    data !== undefined ? (JSON.stringify(data, null, 2) ?? "") : (rawFallback ?? "");

  return (
    <div
      className="trajectory-json-tree"
      data-error={isError || undefined}
      data-preview={preview || undefined}
    >
      {!preview && (
        <div className="trajectory-json-toolbar">
          <Button
            size="xs"
            variant="ghost-subtle"
            type="button"
            aria-pressed={wrapStrings}
            onClick={() => setWrapStrings((prev) => !prev)}
          >
            <WrapText size={12} aria-hidden="true" />
            <span>{t("trace.wrapLines")}</span>
          </Button>
          <CopyTextAction
            text={copyPayload}
            noun={copyNoun ?? t("trace.copyEntry")}
            iconSize={12}
          />
        </div>
      )}
      {data !== undefined && typeof data === "object" && data !== null ? (
        <div className="trajectory-json-body">
          <JsonNode
            value={data}
            depth={0}
            defaultExpandDepth={preview ? 1 : 2}
            wrapStrings={wrapStrings}
            collapseLabel={t("trace.collapseNode")}
            expandLabel={t("trace.expandNode")}
          />
        </div>
      ) : (
        <pre className="trajectory-inspector-pre" data-wrap={wrapStrings || undefined}>
          {typeof data === "string" ? data : (rawFallback ?? String(data ?? ""))}
        </pre>
      )}
    </div>
  );
}
