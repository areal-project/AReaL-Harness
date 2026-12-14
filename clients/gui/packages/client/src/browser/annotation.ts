import { isHostUuid } from "../host-uuid.js";
import type {
  BrowserAnnotationCommandParams,
  BrowserAnnotationQueryParams,
  BrowserAnnotationQueryResult,
  BrowserUpdated,
} from "../protocol.js";

type Edit = Extract<BrowserAnnotationCommandParams, { op: "applyStyleTrial" }>;
const properties = new Set<string>([
  "text",
  "color",
  "background-color",
  "font-size",
  "font-weight",
  "font-family",
  "letter-spacing",
  "line-height",
  "margin",
  "padding",
  "width",
  "height",
  ...["margin", "padding"].flatMap((name) =>
    ["top", "right", "bottom", "left"].map((side) => name + "-" + side),
  ),
]);
export function editProperty(value: string): Edit["property"] {
  if (!properties.has(value)) throw Error("INVALID_PARAMS");
  return value as Edit["property"];
}

export const annotation = {
  capability: "browserAnnotationV1",
  prefix: "browser.annotation.",
  validate(params: BrowserAnnotationCommandParams | BrowserAnnotationQueryParams): void {
    if (
      "revision" in params &&
      (!Number.isSafeInteger(params.revision) || params.revision < 1 || params.revision > 61)
    )
      throw Error("INVALID_PARAMS");
    const ids =
      "trialId" in params
        ? [params.trialId]
        : "selectionId" in params
          ? [params.captureId, params.selectionId]
          : [params.captureId];
    for (const value of ids) {
      if (!isHostUuid(value) || value.length !== 36 || value !== value.toLowerCase())
        throw Error("INVALID_PARAMS");
    }
    if (params.op === "applyStyleTrial") {
      editProperty(params.property);
      if (
        !params.value ||
        new TextEncoder().encode(params.value).length > 500 ||
        (params.property !== "text" &&
          /url\s*\(|@import|expression\s*\(|javascript:|[;{}\\]/i.test(params.value))
      )
        throw Error("INVALID_PARAMS");
    }
  },
  state(result: BrowserAnnotationQueryResult) {
    const { steps, cursor, revision, stale, canUndo, canRedo } = result;
    if (
      ![steps, cursor, revision].every(Number.isSafeInteger) ||
      steps > 20 ||
      cursor < 0 ||
      cursor > steps ||
      revision <= steps ||
      revision > 61 ||
      typeof stale !== "boolean" ||
      canUndo !== (!stale && cursor > 0) ||
      canRedo !== (!stale && cursor < steps)
    )
      throw Error("Invalid trial state");
    return result;
  },
  event(_event: BrowserUpdated): void {},
};
