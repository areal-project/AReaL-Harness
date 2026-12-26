import { SessionBridge } from "areal-nsh-native";
import type { Preview } from "./types";
import { encodeBytesToBase64 } from "./composer/uiHelpers";

export type HostMediaOperation = "readImage" | "readPdf";

export type HostMediaRequest = {
  projectId: string;
  threadId?: string;
  path: string;
  operation: HostMediaOperation;
};

export type HostMediaTicket = {
  origin: string;
  ticket: string;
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
  },
): Promise<Preview> {
  const issueTicket =
    deps?.issueTicket ??
    (async () => {
      const raw = process.env.AREAL_NSH_TICKET_FILE
        ? new SessionBridge().readLocalHostTicket()
        : await SessionBridge.connectHost();
      const parsed = JSON.parse(raw) as { origin?: string; ticket?: string };
      if (!parsed.origin || !parsed.ticket) {
        throw Error("HOST_MEDIA_TICKET_UNAVAILABLE");
      }
      return { origin: parsed.origin, ticket: parsed.ticket };
    });
  const fetchImpl = deps?.fetchImpl ?? fetch;

  const { origin, ticket } = await issueTicket();
  const payload: Record<string, string> = {
    projectId: request.projectId,
    operation: request.operation,
    path: request.path,
  };
  if (request.threadId) payload.threadId = request.threadId;

  const res = await fetchImpl(`${origin}/host/media`, {
    method: "POST",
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
