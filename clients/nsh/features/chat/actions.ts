import type {
  Attachment,
  HistoryPage,
  Model,
  OpenSessionResult,
  Review,
  SessionActions,
} from "./types";

type Fields = Record<string, unknown>;
type Call = <T>(method: string, params: Fields) => Promise<T>;

export function sessionActions(
  owner: OpenSessionResult["identity"],
  query: Call,
  command: Call,
): SessionActions {
  const { threadId, subscriptionId, projectId, serviceGeneration } = owner;
  async function admit(method: string, params: Fields) {
    const result = await command<{
      admissionState: string;
      submissionUnknown?: boolean;
      error?: { code: string };
    }>(method, { threadId, ...params });
    if (result.admissionState !== "accepted" || result.submissionUnknown)
      throw Error(result.error?.code ?? "UNKNOWN");
  }
  return {
    async history(cursor) {
      const result = await query<
        typeof owner & {
          view: string;
          page: Omit<HistoryPage, "turns"> & { data: HistoryPage["turns"] };
        }
      >("session.history", {
        threadId,
        subscriptionId,
        view: "own",
        cursor,
      });
      if (
        result.view !== "conversation" ||
        result.connectionId !== owner.connectionId ||
        result.gatewayGeneration !== owner.gatewayGeneration ||
        result.subscriptionId !== subscriptionId ||
        result.projectId !== projectId ||
        result.serviceGeneration !== serviceGeneration ||
        result.threadId !== threadId ||
        !(result.sequence >= owner.sequence) ||
        !Array.isArray(result.page?.data) ||
        typeof result.page.complete !== "boolean"
      )
        throw Error("History target changed");
      return { ...result.page, turns: result.page.data };
    },
    interrupt: (expectedTurnId) => admit("turn.stop", { expectedTurnId }),
    async review(target) {
      let cursor: string | undefined,
        raw = "",
        offset = 0,
        total: number | undefined,
        digest: string | undefined;
      for (;;) {
        const result = await query<
          Review & {
            threadId: string;
            serviceGeneration: string;
            projectId: string;
            status: string;
            complete: boolean;
            nextCursor?: string;
            review?: { offset: number; totalBytes: number; chunk: string };
            effectiveArguments?: unknown;
            effectivePermissions?: unknown;
            questions?: Review["body"]["questions"];
          }
        >("attention.read", { threadId, ...target, cursor });
        if (
          result.threadId !== threadId ||
          result.serviceGeneration !== serviceGeneration ||
          result.projectId !== projectId ||
          result.status !== "pending" ||
          result.turnId !== target.turnId ||
          result.interactionId !== target.interactionId ||
          (digest !== undefined && digest !== result.argumentsDigest)
        )
          throw Error("TARGET_CHANGED");
        digest = result.argumentsDigest;
        if (result.review) {
          const page = result.review;
          total ??= page.totalBytes;
          if (page.offset !== offset || total !== page.totalBytes || total > 4194304 || !page.chunk)
            throw Error("Invalid review page");
          raw += page.chunk;
          offset += new TextEncoder().encode(page.chunk).length;
        }
        if (result.complete && result.reviewToken && (total === undefined || offset === total)) {
          const { effectiveArguments, effectivePermissions, questions } = result;
          const body = raw
            ? JSON.parse(raw)
            : { effectiveArguments, effectivePermissions, questions };
          if (!body || !Object.keys(body).some((k) => body[k] != null))
            throw Error("Missing review");
          return { ...target, argumentsDigest: digest, reviewToken: result.reviewToken, body };
        }
        if (!result.nextCursor || !result.review || offset >= (total ?? 0))
          throw Error("Incomplete review");
        cursor = result.nextCursor;
      }
    },
    respond({ interactionId, turnId, reviewToken, argumentsDigest }, answer) {
      return admit("interaction.respond", {
        interactionId,
        turnId,
        reviewToken,
        ...(typeof answer === "string"
          ? { argumentsDigest, decision: answer }
          : { answers: answer }),
      });
    },
    async upload({ type, name, mimeType, sizeBytes, chunks }) {
      const uploadId = crypto.randomUUID();
      let offset = 0;
      for (const base64 of chunks) {
        const result = await query<{
          uploadId: string;
          receivedBytes: number;
          attachment?: { uri: string; mimeType: string; sizeBytes: number };
        }>("attachment.upload", { threadId, uploadId, mimeType, sizeBytes, offset, base64 });
        offset = Math.min(sizeBytes, offset + 262144);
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
      const result = await query<{
        projectId: string;
        models: (Model & { available?: boolean })[];
      }>("project.models", {});
      if (result.projectId !== projectId) throw Error("Foreign models");
      return result.models
        .filter((m) => m.providerId && m.available !== false)
        .map(({ providerId, modelId }) => ({ providerId, modelId }));
    },
    configure: (expectedRevision, values) =>
      admit("session.control", { operation: "configure", expectedRevision, values }),
  };
}
