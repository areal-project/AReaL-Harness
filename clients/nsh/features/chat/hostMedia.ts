import { SessionBridge } from "../../shared/sessionStateRuntime";
import type { Preview } from "./types";
import { encodeBytesToBase64 } from "./composer/uiHelpers";

export type HostMediaOperation = "readImage" | "readPdf";

export type HostMediaRequest = {
  projectId: string;
  threadId?: string;
  path: string;
  operation: HostMediaOperation;
  signal?: AbortSignal;
};

export type HostMediaTicket = {
  origin: string;
  ticket: string;
  nativeParent?: string;
};

const NSH_MEDIA_ORIGIN = "areal-nsh://app";
const CHUNK_SIZE = 32768;

/** 判断路径是否为支持的图像或 PDF 工作区媒体。 */
export function inferHostMediaOperation(
  pathOrName: string,
  mimeType?: string,
): HostMediaOperation | null {
  const mime = (mimeType ?? "").toLowerCase();
  if (mime === "application/pdf") return "readPdf";
  if (mime.startsWith("image/")) return "readImage";
  const lower = pathOrName.toLowerCase();
  if (lower.endsWith(".pdf")) return "readPdf";
  if (/\.(png|jpe?g|gif|webp|bmp|ico|avif|heic|tiff?)$/.test(lower)) return "readImage";
  return null;
}

/**
 * 复用现有 `POST /host/media`（`NativeNsh` 一次性回环票据）读取工作区图片或 PDF 预览字节，
 * 不新增任何 Host 路由，返回与 `AttachmentPreviewBody` 兼容的 `Preview` 分片结构。
 */
export async function fetchHostWorkspaceMedia(
  request: HostMediaRequest,
  deps?: {
    issueTicket?: () => Promise<HostMediaTicket>;
    fetchImpl?: typeof fetch;
    bridge?: Pick<typeof SessionBridge, "connectHost" | "releaseNativeParent">;
  },
): Promise<Preview> {
  const bridge = deps?.bridge ?? SessionBridge;
  let ownedParent: string | undefined;
  try {
    let issued: HostMediaTicket;
    if (deps?.issueTicket) {
      issued = await deps.issueTicket();
    } else if (!deps?.bridge && process.env.AREAL_NSH_TICKET_FILE) {
      issued = JSON.parse(new SessionBridge().readLocalHostTicket());
    } else {
      issued = JSON.parse(await bridge.connectHost());
      ownedParent = issued.nativeParent;
    }
    if (!issued.origin || !issued.ticket) throw Error("HOST_MEDIA_TICKET_UNAVAILABLE");
    if (request.signal?.aborted) throw Error("Aborted");
    return await readMedia(request, issued, deps?.fetchImpl ?? fetch);
  } finally {
    // 仅 connectHost 新建的父连接属于本次读取，外部票据可能与主会话共享。
    if (ownedParent) bridge.releaseNativeParent(ownedParent);
  }
}

async function readMedia(request: HostMediaRequest, { origin, ticket }: HostMediaTicket, fetchImpl: typeof fetch) {
  const payload: Record<string, string> = {
    projectId: request.projectId,
    operation: request.operation,
    path: request.path,
  };
  if (request.threadId) payload.threadId = request.threadId;

  const res = await fetchImpl(`${origin}/host/media`, {
    method: "POST",
    signal: request.signal,
    headers: {
      origin: NSH_MEDIA_ORIGIN,
      authorization: `Bearer ${ticket}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    throw Object.assign(Error(`Host media request failed (${res.status})`), {
      code: res.status === 403 ? "FORBIDDEN" : `HTTP_${res.status}`,
    });
  }

  const mimeType =
    res.headers.get("content-type")?.split(";")[0]?.trim() ||
    (request.operation === "readPdf" ? "application/pdf" : "image/png");
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (request.signal?.aborted) throw Error("Aborted");
  if (bytes.length > 20 * 1024 * 1024) throw Error("MEDIA_TOO_LARGE");
  const chunks: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += CHUNK_SIZE) {
    chunks.push(encodeBytesToBase64(bytes.subarray(offset, offset + CHUNK_SIZE)));
  }
  return {
    mimeType,
    totalBytes: bytes.length,
    chunks,
  };
}
