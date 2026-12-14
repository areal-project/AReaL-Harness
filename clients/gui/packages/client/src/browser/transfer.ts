import type { BrowserTransferCommandParams as Params, BrowserUpdated } from "../protocol.js";
import { isHostUuid } from "../host-uuid.js";

const fields = {
  discoverFrames: ["userIntent"],
  registerDocument: ["userIntent", "relativePath", "scope"],
  allowNextDownload: ["url"],
  cancelFileHandoff: ["intentId"],
  cancelDownload: ["downloadId"],
  authorizeFrameOrigin: ["frameId", "origin", "revision"],
  reloadFrameOrigin: ["frameId", "origin", "revision"],
  revokeFrameOrigin: ["frameId", "origin", "revision"],
  openDocument: ["documentRef", "scope"],
  fileHandoff: ["intentId"],
} satisfies Record<Params["op"], string[]>;
export const transfer = {
  capability: "browserTransferV1",
  prefix: "browser.transfer.",
  handles(op: string): op is Params["op"] {
    return Object.hasOwn(fields, op);
  },
  params(op: Params["op"], fence: Params["fence"], input: Record<string, unknown>) {
    const params = {
      op,
      fence,
      ...Object.fromEntries(fields[op].map((key) => [key, input[key]])),
    } as Params;
    this.validate(params);
    return params;
  },
  validate(params: Params) {
    if (!this.handles(params.op) || Object.keys(params).length !== fields[params.op].length + 2)
      throw Error("INVALID_PARAMS");
    for (const key of fields[params.op]) {
      const value: unknown = Reflect.get(params, key);
      if (
        key === "revision" &&
        typeof value === "number" &&
        Number.isSafeInteger(value) &&
        value >= 0
      )
        continue;
      if (key === "userIntent" && value === true) continue;
      if (typeof value !== "string") throw Error("INVALID_PARAMS");
      if (key === "relativePath") {
        if (
          new TextEncoder().encode(value).length <= 4096 &&
          /\.html?$/i.test(value) &&
          value
            .split("/")
            .every((part) => part.length && !part.startsWith(".") && !/[\\:?#\0]/.test(part))
        )
          continue;
      } else if (key === "scope") {
        if (value === "exactHtml" || value === "workspaceDirectory") continue;
      } else if (key === "origin" || key === "url") {
        const url = new URL(value);
        if (
          ["https:", "http:"].includes(url.protocol) &&
          !url.username &&
          !url.password &&
          (key !== "origin" || url.origin === value)
        )
          continue;
      } else if (isHostUuid(value)) continue;
      throw Error("INVALID_PARAMS");
    }
  },
  event(_event: BrowserUpdated): void {},
};
