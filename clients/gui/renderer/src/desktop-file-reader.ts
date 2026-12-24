import { readHostBootstrap } from "@areal/client";

import type { FileOpenRequest } from "./services.js";
import { readFileOpenResult } from "./desktop-response.js";

const mediaConcurrency = 6;

export function desktopFileReader(bridge: {
  getHostTicket?: () => Promise<unknown>;
  fileOpen: (request: FileOpenRequest) => Promise<unknown>;
}) {
  let active = 0;
  const waiting: (() => void)[] = [];
  async function readMedia(
    request: FileOpenRequest,
    retry: boolean,
  ): Promise<ReturnType<typeof readFileOpenResult>> {
    const bootstrap = readHostBootstrap(await bridge.getHostTicket?.());
    if (bootstrap.origin !== "areal-ui://app") throw new Error("Invalid desktop ticket");
    const endpoint = new URL(bootstrap.websocketUrl);
    endpoint.protocol = "http:";
    endpoint.pathname = "/host/media";
    let response: Response;
    let bytes: ArrayBuffer | undefined;
    try {
      response = await fetch(endpoint, {
        method: "POST",
        credentials: "omit",
        redirect: "error",
        headers: {
          Authorization: "Bearer " + bootstrap.ticket,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(request),
      });
      if (response.ok) bytes = await response.arrayBuffer();
    } catch (error) {
      if (
        retry &&
        (error instanceof TypeError ||
          (error instanceof DOMException && error.name === "NetworkError"))
      )
        return readMedia(request, false);
      throw error;
    }
    if (retry && (response.status === 403 || response.status === 503))
      return readMedia(request, false);
    if (response.status === 413) throw new Error("文件超过 20 MB，请在外部应用中打开");
    if (!bytes) throw new Error("无法读取工作区文件");
    return readFileOpenResult({
      mimeType: response.headers.get("content-type"),
      bytes: new Uint8Array(bytes),
    });
  }
  return async (request: FileOpenRequest) => {
    if (request.operation !== "readImage" && request.operation !== "readPdf")
      return readFileOpenResult(await bridge.fileOpen(request));
    // 排到队首才申请一次性票据，读完响应体后把名额直接交给下一项。
    if (active >= mediaConcurrency) await new Promise<void>((resolve) => waiting.push(resolve));
    else active++;
    try {
      return await readMedia(request, true);
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}
