import { signal } from "nsh";
import {
  BOOKMARKS_DOMAIN as domain,
  BOOKMARKS_METHODS as methods,
  type BookmarkListParams,
  type BookmarkMutationResult,
  type BookmarkRemoveParams,
  type BookmarkSnapshot,
  type BookmarkUpsertParams,
} from "../../generated/domains/bookmarks";
import type { DomainSubscriptionHandle } from "../../shared/domainTransport";
import type { SlotContext } from "../../shared/slotContext";

type Change =
  | { operation: "upsert"; params: BookmarkUpsertParams }
  | { operation: "remove"; params: BookmarkRemoveParams };

export function reference(item: Pick<BookmarkUpsertParams, "filePath" | "lineNumber">) {
  return item.filePath + (item.lineNumber === null ? "" : ":" + item.lineNumber);
}

export function parseReference(input: string) {
  const text = input.trim();
  const suffix = /:(-?\d+)$/.exec(text);
  const lineNumber = suffix ? Number(suffix[1]) : null;
  const filePath = suffix ? text.slice(0, suffix.index) : text;
  if (lineNumber !== null && (!Number.isInteger(lineNumber) || lineNumber < 1 || lineNumber > 0xffffffff)) return null;
  if (!filePath.trim() || filePath.includes("\\") || /^[a-z]:/i.test(filePath) ||
      filePath.split("/").some(part => !part || part === "." || part === "..")) return null;
  return { filePath, lineNumber };
}

export function createBookmarksModel(ctx: Pick<SlotContext, "transport" | "projectId" | "isCurrent" | "onDispose">) {
  if (!ctx.projectId) throw new Error("Bookmarks require a project");
  const scope = { kind: "project", projectId: ctx.projectId } as const;
  const { transport, isCurrent } = ctx;
  const query = signal("");
  const snapshot = signal<BookmarkSnapshot>({ revision: 0, bookmarks: [] });
  const pending = signal<Change | null>(null);
  const status = signal<"loading" | "ready" | "offline">("loading");
  const error = signal<"unknown" | "invalid" | "failed" | null>(null);
  const readOnly = signal(transport.getConnectionState().readOnly);
  let unresolved: (Change & { commandId: string }) | null = null;
  let watch: DomainSubscriptionHandle<BookmarkSnapshot> | undefined;
  let epoch = 0;

  const rows = () => {
    const change = pending();
    let items: readonly BookmarkUpsertParams[] = snapshot().bookmarks;
    if (change) {
      items = items.filter(item => item.bookmarkId !== change.params.bookmarkId);
      if (change.operation === "upsert") items = [change.params, ...items];
    }
    const term = query().trim().toLowerCase();
    return term ? items.filter(item =>
      [reference(item), item.label, item.note].some(text => text.toLowerCase().includes(term)),
    ) : items;
  };

  function accept(next: BookmarkSnapshot) {
    if (isCurrent() && next.revision >= snapshot().revision) snapshot.set(next);
  }

  async function refresh() {
    const visit = epoch;
    try {
      const result = await transport.call<BookmarkListParams, BookmarkSnapshot>({
        kind: "query", domain, method: methods.list.method, scope, params: {},
      });
      if (visit === epoch) accept(result);
    } catch {
      if (isCurrent() && visit === epoch) status.set("offline");
    }
  }

  // An interrupted write is resolved only by its original receipt, never by resubmitting it.
  async function checkReceipt() {
    const change = unresolved;
    if (!change || !isCurrent()) return false;
    try {
      const receipt = await transport.receipt<BookmarkMutationResult>({
        scope, commandId: change.commandId, expectedDomain: domain,
        expectedMethod: methods[change.operation].method,
        expectedTarget: "bookmark:" + change.params.bookmarkId,
      });
      if (!isCurrent() || unresolved !== change || receipt.submissionUnknown ||
          receipt.commandId !== change.commandId) return false;
      if (receipt.admissionState === "accepted" && receipt.result?.bookmarkId === change.params.bookmarkId) {
        unresolved = null;
        error.set(null);
        if (snapshot().revision < receipt.result.revision) await refresh();
        return true;
      }
      if (receipt.admissionState === "rejected" && receipt.error?.noMutation) {
        unresolved = null;
        error.set("failed");
      }
    } catch {
      // Retain the binding until reconnect or an explicit receipt check.
    }
    return false;
  }

  async function connect() {
    if (!isCurrent()) return;
    const visit = ++epoch;
    const current = () => isCurrent() && visit === epoch;
    status.set("loading");
    void watch?.dispose();
    watch = undefined;
    try {
      const sub = await transport.watch<BookmarkListParams, BookmarkSnapshot>({
        domain, method: methods.watch.method, scope, params: {},
        onDelta: next => { if (current()) accept(next); },
        onInvalidate: () => { if (current()) status.set("offline"); },
      });
      if (!current()) return void sub.dispose();
      watch = sub;
      if (sub.isDisposed()) return status.set("offline");
      accept(sub.snapshot);
      status.set("ready");
      await checkReceipt();
    } catch {
      if (current()) status.set("offline");
    }
  }

  const unsubscribe = transport.onConnectionStateChange(state => {
    if (!isCurrent()) return;
    readOnly.set(state.readOnly);
    if (state.phase === "connected") void connect();
    else {
      epoch++;
      status.set("offline");
    }
  });
  ctx.onDispose(() => {
    epoch++;
    unsubscribe();
    void watch?.dispose();
  });
  void connect();

  const writable = () => status() === "ready" && !readOnly() && !pending() && error() !== "unknown";
  async function mutate(change: Change) {
    if (!isCurrent() || !writable()) return false;
    const commandId = crypto.randomUUID().toLowerCase();
    pending.set(change);
    error.set(null);
    try {
      const result = await transport.mutate<Change["params"], BookmarkMutationResult>({
        domain, method: methods[change.operation].method, scope, commandId, params: change.params,
      });
      if (!isCurrent()) return false;
      if (snapshot().revision < result.revision) await refresh();
      return isCurrent();
    } catch (cause) {
      if (!isCurrent()) return false;
      const failure = cause as { notDispatched?: boolean; submissionUnknown?: boolean; code?: string };
      if (failure?.notDispatched || failure?.submissionUnknown === false) {
        error.set(failure.code === "INVALID_PARAMS" ? "invalid" : "failed");
        return false;
      }
      unresolved = { ...change, commandId };
      error.set("unknown");
      return await checkReceipt();
    } finally {
      if (isCurrent()) pending.set(null);
    }
  }

  return {
    rows, query, status, readOnly, writable, error, pending, connect, checkReceipt,
    upsert: (params: BookmarkUpsertParams) => mutate({ operation: "upsert", params }),
    remove: (bookmarkId: string) => mutate({ operation: "remove", params: { bookmarkId } }),
  };
}
