import { downloadAttachment } from "../../shared/attachmentDownloads";
import type {
  OpenSessionResult,
  SessionActions,
  TimelineItem,
  HistoryFragmentPage,
  DiffHunk,
} from "./types";
type Owner = OpenSessionResult["identity"];
export type Call = <T>(method: string, params: Record<string, unknown>) => Promise<T>;
const bytes = (s: string) => new TextEncoder().encode(s).length;
type Page = { offset: number; totalBytes: number; chunk: string; encoding: string };
const limit = 4 * 1024 * 1024;
function checkOwner(owner: Owner, r: Owner, subscription: boolean) {
  if (
    r.projectId !== owner.projectId ||
    r.threadId !== owner.threadId ||
    r.serviceGeneration !== owner.serviceGeneration ||
    r.connectionId !== owner.connectionId ||
    r.gatewayGeneration !== owner.gatewayGeneration ||
    (subscription && r.subscriptionId !== owner.subscriptionId)
  )
    throw Error("TARGET_CHANGED");
}
async function pages(owner: Owner, query: Call, turnId: string, itemId?: string) {
  let cursor: string | undefined,
    total: number | undefined,
    offset = 0,
    raw = "";

  const seen = new Set<string>();
  do {
    const r = await query<
      Owner & { turnId: string; itemId: string | null; review: Page; nextCursor: string | null }
    >("review.read", { threadId: owner.threadId, turnId, itemId, cursor });
    checkOwner(owner, r, false);
    const p = r.review;
    if (
      r.turnId !== turnId ||
      r.itemId !== (itemId ?? null) ||
      !p ||
      typeof p.chunk !== "string" ||
      !p.chunk ||
      bytes(p.chunk) > 16384 ||
      p.offset !== offset ||
      !Number.isSafeInteger(p.totalBytes) ||
      p.totalBytes > limit ||
      (total !== undefined && total !== p.totalBytes) ||
      p.encoding !== "json-utf8"
    )
      throw Error("Invalid detail page");
    total = p.totalBytes;
    offset += bytes(p.chunk);
    raw += p.chunk;
    if (
      offset > total ||
      (offset === total ? r.nextCursor !== null : !r.nextCursor || seen.has(r.nextCursor))
    )
      throw Error("Incomplete detail");
    cursor = r.nextCursor ?? undefined;
    if (cursor) seen.add(cursor);
  } while (cursor);
  return JSON.parse(raw) as unknown;
}

// Trajectory reads can target a legacy source without switching the active chat subscription.
export function previewReader(owner: Owner | Pick<Owner, "projectId" | "threadId" | "serviceGeneration" | "connectionId">, query: Call): SessionActions["preview"] {
  const { threadId, serviceGeneration } = owner;
  const readPreview: SessionActions["preview"] = async ({ uri, artifact }) => {
    if (!/^areal:\/\/blob\/[a-f0-9]{64}$/.test(uri)) throw Error("Invalid blob URI");
    const chunks: string[] = [],
      length = artifact ? 65536 : 262144;
    let offset = 0,
      total: number | undefined,
      mime: string | undefined;
    for (;;) {
      const r = await query<
        Owner & {
          itemId: string;
          turnId: string;
          view: string;
          sourceThreadId: string;
          uri: string;
          offset: number;
          nextOffset: number | null;
          totalBytes: number;
          mimeType: string;
          raster?: { mime?: unknown; width?: unknown; height?: unknown };
          base64: string;
        }
      >(artifact ? "artifact.read" : "attachment.read", {
        threadId,
        uri,
        offset,
        ...(artifact && {
          view: "conversation",
          subscriptionId: "subscriptionId" in owner ? owner.subscriptionId : undefined,
          serviceGeneration,
          turnId: artifact.turnId,
          itemId: artifact.itemId,
          sourceThreadId: artifact.sourceThreadId,
          length,
        }),
      });
      if (artifact) {
        if (!("subscriptionId" in owner)) throw Error("Subscription required");
        checkOwner(owner, r, true);
        if (
          r.view !== "conversation" ||
          !Number.isSafeInteger(r.sequence) ||
          r.sequence < owner.sequence ||
          r.itemId !== artifact.itemId ||
          r.turnId !== artifact.turnId ||
          r.sourceThreadId !== (artifact.sourceThreadId ?? threadId)
        )
          throw Error("TARGET_CHANGED");
      }
      total ??= r.totalBytes;
      mime ??= r.mimeType;
      if (
        r.projectId !== owner.projectId ||
        r.serviceGeneration !== serviceGeneration ||
        r.threadId !== threadId ||
        r.uri !== uri ||
        r.offset !== offset ||
        !Number.isSafeInteger(total) ||
        total < 0 ||
        total > 16777216 ||
        r.totalBytes !== total ||
        typeof r.mimeType !== "string" ||
        !mime ||
        mime.length > 256 ||
        /[\r\n\0]/.test(mime) ||
        mime !== r.mimeType ||
        (r.raster !== undefined &&
          (!r.raster ||
            typeof r.raster !== "object" ||
            Array.isArray(r.raster) ||
            r.raster.mime !== mime ||
            !Number.isSafeInteger(r.raster.width) ||
            Number(r.raster.width) <= 0 ||
            !Number.isSafeInteger(r.raster.height) ||
            Number(r.raster.height) <= 0))
      )
        throw Error("Invalid preview target");
      const count = Math.min(length, total - offset),
        s = r.base64;
      if (
        typeof s !== "string" ||
        s.length !== 4 * Math.ceil(count / 3) ||
        !/^[A-Za-z0-9+/]*={0,2}$/.test(s) ||
        (s.length / 4) * 3 - (s.endsWith("==") ? 2 : s.endsWith("=") ? 1 : 0) !== count
      )
        throw Error("Invalid preview bytes");
      chunks.push(s);
      offset += count;
      if (r.nextOffset !== (offset === total ? null : offset))
        throw Error("Invalid preview range");
      if (offset === total) return { mimeType: mime, totalBytes: total, chunks };
    }
  };
  return (target) => target.artifact
    ? readPreview(target)
    : downloadAttachment(owner.connectionId, () => readPreview(target));
}

export function detailReads(
  owner: Owner,
  query: Call,
  fragment: SessionActions["fragment"],
): Pick<SessionActions, "body" | "files" | "preview" | "decisionReceipt"> {
  const { threadId } = owner;
  return {
    async body(turnId, item) {
      if (item.type !== "historyDeferred") throw Error("History cursor required");
      let cursor = item.cursor,
        offset = 0,
        raw = "",
        snapshot: string | undefined;
      const seen = new Set<string>();
      if (!cursor || !item.version || !item.totalBytes || item.totalBytes > limit)
        throw Error("History detail unavailable");
      while (cursor) {
        if (seen.has(cursor)) throw Error("Repeated history cursor");
        seen.add(cursor);
        const page: HistoryFragmentPage = await fragment(cursor, owner.sequence);
        snapshot ??= page.snapshotId;
        if (!snapshot || snapshot !== page.snapshotId || !page.data.length)
          throw Error("TARGET_CHANGED");
        for (const row of page.data) {
          const f = row.fragment;
          if (
            row.sourceThreadId !== threadId ||
            row.sourceTurnId !== turnId ||
            row.sourceItemId !== item.id ||
            f.version !== item.version ||
            f.totalBytes !== item.totalBytes ||
            f.offsetUtf8 !== offset ||
            !f.text
          )
            throw Error("TARGET_CHANGED");
          raw += f.text;
          offset += bytes(f.text);
          if (offset !== f.nextOffsetUtf8 || offset > item.totalBytes)
            throw Error("Invalid history fragment");
        }
        if (
          page.complete !== (offset === item.totalBytes) ||
          page.complete === Boolean(page.nextCursor)
        )
          throw Error("Incomplete history");
        cursor = page.nextCursor ?? undefined;
      }
      const entry = JSON.parse(raw);
      if (
        entry.sourceThreadId !== threadId ||
        entry.sourceTurnId !== turnId ||
        entry.sourceItemId !== item.id ||
        entry.item?.id !== item.id ||
        entry.item.type !== item.originalType
      )
        throw Error("TARGET_CHANGED");
      return entry.item as TimelineItem;
    },
    async files(turnId, itemId) {
      const data = (await pages(owner, query, turnId, itemId)) as {
        threadId: string;
        turnId: string;
        itemId: string | null;
        partial: boolean;
        diff: {
          state: string;
          notice: string;
          head: string;
          base: string;
          files: { path: string; additions: number; deletions: number; hunks: DiffHunk[] }[];
        };
      };
      if (data?.threadId !== threadId || data.turnId !== turnId || data.itemId !== (itemId ?? null))
        throw Error("TARGET_CHANGED");
      const { state, notice, head, base, files } = data.diff;
      if (state === "unavailable") return { state, notice };
      if (state !== "available" || !head || !base || !Array.isArray(files))
        throw Error("Invalid diff");
      return {
        state,
        notice,
        head,
        base,
        partial: data.partial,
        files: files.map((f) => {
          if (
            !f.path ||
            ![f.additions, f.deletions].every((n) => Number.isSafeInteger(n) && n >= 0) ||
            !Array.isArray(f.hunks) ||
            !f.hunks.every(
              (h) =>
                Array.isArray(h.lines) &&
                h.lines.every(
                  (l) =>
                    typeof l.text === "string" &&
                    ["add", "del", "context", "meta"].includes(l.kind),
                ),
            )
          )
            throw Error("Invalid file diff");
          return { ...f, status: "changed" as const, reference: { turnId, itemId, path: f.path } };
        }),
      };
    },
    preview: previewReader(owner, query),
    async decisionReceipt(commandId, target) {
      const r = await query<{
        commandId: string;
        method?: string;
        target?: { threadId: string; turnId: string; interactionId: string };
        submissionUnknown: boolean;
        admissionState: string;
      }>("command.read", { commandId });
      if (
        r.commandId !== commandId ||
        r.method !== "interaction.respond" ||
        r.target?.threadId !== threadId ||
        r.target.turnId !== target.turnId ||
        r.target.interactionId !== target.interactionId ||
        r.submissionUnknown !== false
      )
        return "unknown";
      return r.admissionState === "accepted" || r.admissionState === "rejected"
        ? r.admissionState
        : "unknown";
    },
  };
}
