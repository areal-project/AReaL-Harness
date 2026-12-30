import { detailReads, type Call } from "./detailReads";
import { validateAnswer } from "./decisions";
import type {
  Attachment,
  HistoryPage,
  HistoryFragmentPage,
  Model,
  OpenSessionResult,
  Review,
  SessionActions,
} from "./types";

type Fields = Record<string, unknown>;
const issued = new WeakMap<OpenSessionResult["identity"], Map<string, string>>();
const reviewKey = (t: { turnId: string; interactionId: string }) =>
  JSON.stringify([t.turnId, t.interactionId]);

export function sessionActions(
  owner: OpenSessionResult["identity"],
  query: Call,
  command: Call,
): SessionActions {
  const { threadId, subscriptionId, projectId, serviceGeneration } = owner;
  const tokens = issued.get(owner) ?? new Map<string, string>();
  issued.set(owner, tokens);
  async function admit(method: string, params: Fields) {
    const result = await command<{
      admissionState: string;
      commandId?: string;
      method?: string;
      target?: { threadId?: string; expectedTurnId?: string };
      submissionUnknown?: boolean;
      error?: { code: string };
    }>(method, { threadId, ...params });
    if (method === "turn.stop" && params.commandId &&
        (result.commandId !== params.commandId || result.method !== method ||
         result.target?.threadId !== threadId || result.target.expectedTurnId !== params.expectedTurnId))
      throw Error("UNKNOWN");
    if (result.admissionState !== "accepted" || result.submissionUnknown !== false)
      throw Object.assign(
        Error(result.submissionUnknown ? "UNKNOWN" : (result.error?.code ?? "UNKNOWN")),
        {
          commandId: result.commandId,
          submissionUnknown:
            result.submissionUnknown !== false || result.admissionState !== "rejected",
        },
      );
  }
  async function readPage<T extends { data: unknown[]; complete: boolean; snapshotId: string }>(
    cursor: string,
    sequence: number,
  ) {
    const result = await query<typeof owner & { view: string; page: T }>("session.history", {
      threadId,
      subscriptionId,
      view: "own",
      cursor,
      maxBytes: 131072,
    });
    if (
      result.view !== "conversation" ||
      result.connectionId !== owner.connectionId ||
      result.gatewayGeneration !== owner.gatewayGeneration ||
      result.subscriptionId !== subscriptionId ||
      result.projectId !== projectId ||
      result.serviceGeneration !== serviceGeneration ||
      result.threadId !== threadId ||
      !Number.isSafeInteger(result.sequence) ||
      result.sequence < sequence ||
      !Array.isArray(result.page?.data) ||
      typeof result.page.snapshotId !== "string" ||
      typeof result.page.complete !== "boolean"
    )
      throw Error("History target changed");
    return result.page;
  }
  return {
    ...detailReads(owner, query, readPage<HistoryFragmentPage>),
    history: readPage<HistoryPage>,
    fragment: readPage<HistoryFragmentPage>,
    interrupt: (expectedTurnId, commandId) => admit("turn.stop", { expectedTurnId, ...(commandId && { commandId }) }),
    async review({ turnId, interactionId }) {
      const target = { turnId, interactionId };
      const key = reviewKey(target);
      const epoch = crypto.randomUUID();
      tokens.set(key, epoch);
      const seen = new Set<string>();
      let identity: string | undefined;
      let cursor: string | undefined,
        raw = "",
        offset = 0,
        total: number | undefined,
        digest: string | null | undefined;
      for (;;) {
        const result = await query<
          Review & {
            threadId: string;
            serviceGeneration: string;
            projectId: string;
            status: string;
            complete: boolean;
            nextCursor?: string;
            review?: { encoding: string; offset: number; totalBytes: number; chunk: string };
            effectiveArguments?: unknown;
            effectivePermissions?: unknown;
            questions?: Review["body"]["questions"];
          }
        >("attention.read", { threadId, ...target, cursor });
        if (
          tokens.get(key) !== epoch ||
          result.threadId !== threadId ||
          result.serviceGeneration !== serviceGeneration ||
          result.projectId !== projectId ||
          result.status !== "pending" ||
          result.turnId !== target.turnId ||
          result.interactionId !== target.interactionId ||
          (digest !== undefined && digest !== result.argumentsDigest)
        )
          throw Error("TARGET_CHANGED");
        const stamp = JSON.stringify([result.kind, result.expiresAt]);
        if (identity !== undefined && identity !== stamp) throw Error("TARGET_CHANGED");
        identity = stamp;
        digest = result.argumentsDigest;
        if (result.review) {
          const page = result.review;
          total ??= page.totalBytes;
          if (
            page.encoding !== "json-utf8" ||
            !Number.isSafeInteger(total) ||
            typeof page.chunk !== "string" ||
            page.offset !== offset ||
            total !== page.totalBytes ||
            total > 4194304 ||
            !page.chunk
          )
            throw Error("Invalid review page");
          raw += page.chunk;
          offset += new TextEncoder().encode(page.chunk).length;
        }
        if (
          result.complete &&
          !result.nextCursor &&
          typeof result.reviewToken === "string" &&
          result.reviewToken &&
          (total === undefined || offset === total)
        ) {
          const { effectiveArguments, effectivePermissions, questions } = result;
          const body = raw
            ? JSON.parse(raw)
            : { effectiveArguments, effectivePermissions, questions };
          if (!body || !Object.keys(body).some((k) => body[k] != null))
            throw Error("Missing review");
          const kind = result.kind;
          if (kind === "syncQuestion") {
            const q = body.questions as Review["body"]["questions"];
            if (
              !Array.isArray(q) ||
              !q.length ||
              q.length > 8 ||
              new Set(q.map((v) => v.id)).size !== q.length ||
              q.some(
                (v) =>
                  !v.id ||
                  typeof v.title !== "string" ||
                  !Array.isArray(v.options) ||
                  !v.options.every((x) => typeof x === "string") ||
                  typeof v.allowFreeText !== "boolean",
              )
            )
              throw Error("Invalid questions");
          } else if (kind !== "approval" || !digest || !/^[0-9a-f]{64}$/i.test(digest))
            throw Error("Invalid approval");
          const detail = {
            ...target,
            kind,
            expiresAt: result.expiresAt,
            argumentsDigest: digest,
            reviewToken: result.reviewToken,
            body,
          };
          tokens.set(key, JSON.stringify(detail));
          return detail;
        }
        if (
          result.complete ||
          !result.nextCursor ||
          seen.has(result.nextCursor) ||
          !result.review ||
          offset >= (total ?? 0)
        )
          throw Error("Incomplete review");
        seen.add(result.nextCursor);
        cursor = result.nextCursor;
      }
    },
    async denyPending({ turnId, interactionId }, argumentsDigest, commandId) {
      if (!/^[a-f0-9]{64}$/i.test(argumentsDigest)) throw Error("TARGET_CHANGED");
      // 拒绝无需读完参数。取消同一目标尚在分页的审阅，禁止迟到结果恢复许可按钮。
      tokens.delete(reviewKey({ turnId, interactionId }));
      return admit("interaction.respond", {
        commandId, turnId, interactionId, argumentsDigest, decision: "deny",
      });
    },
    async respond(detail, answer, commandId = crypto.randomUUID()) {
      const key = reviewKey(detail);
      if (tokens.get(key) !== JSON.stringify(detail)) throw Error("TARGET_CHANGED");
      if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(commandId))
        throw Error("Invalid commandId");
      validateAnswer(detail, answer);
      const { interactionId, turnId, reviewToken, argumentsDigest } = detail;
      tokens.delete(key);
      return admit("interaction.respond", {
        commandId,
        interactionId,
        turnId,
        reviewToken,
        ...(typeof answer === "string"
          ? { argumentsDigest, decision: answer }
          : { answers: { ...answer } }),
      });
    },
    async upload({ type, name, mimeType, sizeBytes, chunks }) {
      if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0 || sizeBytes > 16 * 1024 * 1024)
        throw Error("Attachment exceeds 16 MiB limit");
      const uploadId = crypto.randomUUID();
      let offset = 0;
      for (const base64 of chunks) {
        if (typeof base64 !== "string" || base64.length % 4 !== 0)
          throw Error("Invalid upload chunk");
        const chunkBytes =
          (base64.length / 4) * 3 - (base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0);
        if (chunkBytes < 0 || (sizeBytes > 0 && chunkBytes === 0) || offset + chunkBytes > sizeBytes)
          throw Error("Invalid upload chunk size");
        const result = await query<{
          uploadId: string;
          receivedBytes: number;
          attachment?: { uri: string; mimeType: string; sizeBytes: number };
        }>("attachment.upload", { threadId, uploadId, mimeType, sizeBytes, offset, base64 });
        offset += chunkBytes;
        if (result.uploadId !== uploadId || result.receivedBytes !== offset)
          throw Error("Upload target changed");
        const ref = result.attachment;
        if (
          offset === sizeBytes &&
          ref &&
          ref.sizeBytes === sizeBytes &&
          ref.mimeType === mimeType &&
          /^areal:\/\/blob\/[0-9a-f]{64}$/.test(ref.uri)
        )
          return { type, name, url: ref.uri, mimeType } satisfies Attachment;
      }
      throw Error("Missing upload receipt");
    },
    async models() {
      const read = async () => {
        const page = await query<{
          projectId: string;
          backendId?: string;
          catalogRevision?: string;
          serviceGeneration?: string;
          models: (Model & { available?: boolean })[];
        }>("project.models", {});
        if (page.projectId !== projectId) throw Error("Foreign models");
        if (page.backendId === "areal-core" && page.serviceGeneration !== serviceGeneration)
          throw Error("Session changed");
        return page;
      };
      let result = await read();
      // 首读触发 Core 加载目录，分页摘要将 checking 映射为不可用。只对同代全不可用的
      // 首版目录做有限次完整重读，不拼接不同版本，也不重试失败的请求。
      if (
        result.backendId === "areal-core" &&
        result.catalogRevision &&
        result.models.length &&
        result.models.every((m) => m.available === false)
      ) {
        const revision = result.catalogRevision;
        for (const delay of [100, 250, 500]) {
          await new Promise<void>((resolve) => setTimeout(resolve, delay));
          result = await read();
          if (result.backendId !== "areal-core") throw Error("Session changed");
          if (result.catalogRevision !== revision) break;
        }
      }
      return result.models
        .filter((m) => m.providerId && m.available !== false)
        .map(({ providerId, modelId }) => ({ providerId, modelId }));
    },
    configure: (expectedRevision, values) =>
      admit("session.control", { operation: "configure", expectedRevision, values }),
  };
}
