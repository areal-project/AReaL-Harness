import type { LoopbackSessionWatchParams } from "./protocol.js";
import { record } from "./bootstrap.js";
import {
  applyConversationPatch,
  identity,
  stale,
  type Fresh,
  type JsonObject,
  type ReadFailure,
  type SessionRead,
  type ShellProject,
} from "./read-state.js";
import type { ReadConnectionIdentity, ReadTransport } from "./index.js";

/** 选中会话之外的附加观察，例如侧边讨论；键为 `${projectId}:${threadId}`。 */
export type WatchedSessions = ReadonlyMap<string, Fresh<SessionRead>>;
type Target = { projectId: string; threadId: string };
type Watched = {
  target: Target;
  refs: number;
  read: Fresh<SessionRead>;
  generation: number;
  opening?: {
    connection?: ReadConnectionIdentity;
    persisted: boolean;
    settled: Promise<void>;
    wait: Promise<void>;
    supersede(): void;
  };
};
type Owner = {
  transport(): ReadTransport | undefined;
  connection(): ReadConnectionIdentity | undefined;
  project(projectId: string): ShellProject | undefined;
  changed(): void;
  peekCached?(target: Target): SessionRead | undefined;
  cacheSession?(session: SessionRead): void;
  evictCached?(target: Target): void;
  isAuthoritativeUnavailable?(error: unknown): boolean;
  readFailure?(error: unknown): ReadFailure;
};

/** 同一会话多次观察只开一个订阅；连接或项目代次变化后重开，序号断档或失效时重读基线。 */
export class WatchedSessionSet {
  #entries = new Map<string, Watched>();
  view: WatchedSessions = new Map();
  constructor(private readonly owner: Owner) {}

  watch(target: Target) {
    const key = `${target.projectId}:${target.threadId}`;
    const existing = this.#entries.get(key);
    if (existing) existing.refs++;
    else {
      const cached =
        this.owner.connection() &&
        this.owner.project(target.projectId) &&
        this.owner.peekCached?.(target);
      this.#entries.set(key, {
        target,
        refs: 1,
        read: cached ? { state: "stale", value: cached } : { state: "loading" },
        generation: 0,
      });
      this.#publish();
      this.#begin(key);
    }
    const watched = this.#entries.get(key);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const entry = this.#entries.get(key);
      if (!entry || entry !== watched || --entry.refs > 0) return;
      this.#entries.delete(key);
      entry.generation++;
      const value = entry.read.state === "fresh" ? entry.read.value : undefined;
      if (value) this.owner.cacheSession?.(value);
      if (value) this.#close(value);
      this.#publish();
    };
  }

  lease(target: Target) {
    const key = `${target.projectId}:${target.threadId}`;
    const entry = this.#entries.get(key);
    const connection = this.owner.connection();
    return () =>
      !!entry &&
      !!connection &&
      this.owner.connection() === connection &&
      this.#entries.get(key) === entry;
  }

  async capture<T>(target: Target, snapshot: () => T): Promise<T> {
    const transport = this.owner.transport();
    const connection = this.owner.connection();
    const project = this.owner.project(target.projectId);
    if (!transport || !connection || !project) throw new Error("Project Core unavailable");
    const key = `${target.projectId}:${target.threadId}`;
    const release = this.watch(target);
    try {
      const entry = this.#entries.get(key);
      if (!entry) throw new Error("Conversation unavailable");
      if (!entry.opening && entry.read.state !== "fresh") this.#begin(key);
      // 读取期间项目可能转为就绪，跟随同一观察的最新基线，不等待已被替换的响应。
      while (entry.opening && this.owner.connection() === connection) await entry.opening.wait;
      const read = entry.read;
      const current = this.owner.project(target.projectId);
      if (
        read.state !== "fresh" ||
        read.value.connectionId !== connection.connectionId ||
        read.value.gatewayGeneration !== connection.gatewayGeneration ||
        !current ||
        (read.value.access?.kind === "persisted"
          ? !this.#canReadPersisted(current, connection)
          : current.state !== "ready" ||
            read.value.serviceGeneration !== current.serviceGeneration) ||
        this.#entries.get(key) !== entry ||
        this.owner.transport() !== transport ||
        this.owner.connection() !== connection
      )
        throw new Error("Conversation unavailable");
      return snapshot();
    } finally {
      release();
    }
  }

  markStale() {
    if (!this.#entries.size) return;
    for (const entry of this.#entries.values()) entry.read = stale(entry.read);
    this.#publish();
  }

  reopen(changed?: (projectId: string) => boolean) {
    if (!this.#entries.size) return;
    for (const [key, entry] of this.#entries) {
      if (changed && !changed(entry.target.projectId)) continue;
      const connection = this.owner.connection();
      if (
        connection &&
        this.owner.project(entry.target.projectId)?.state === "starting" &&
        ((entry.opening?.persisted && entry.opening.connection === connection) ||
          (entry.read.state === "fresh" &&
            entry.read.value.access?.kind === "persisted" &&
            entry.read.value.connectionId === connection.connectionId))
      )
        continue;
      if (entry.read.state === "fresh") {
        this.#close(entry.read.value);
        entry.read = stale(entry.read);
      }
      this.#begin(key);
    }
    this.#publish();
  }

  resetOwner() {
    for (const entry of this.#entries.values()) {
      entry.generation++;
      entry.read = { state: "loading" };
    }
    this.#publish();
  }

  clear() {
    this.#entries.clear();
    this.view = new Map();
  }

  /** 属于某个附加观察的事件在这里消费，返回 true；其余交回选中会话处理。 */
  accept(event: JsonObject & { subscriptionId: string; sequence: number }) {
    for (const [key, entry] of this.#entries) {
      if (entry.read.state !== "fresh") continue;
      const current = entry.read.value;
      const fields = [
        "connectionId",
        "gatewayGeneration",
        "subscriptionId",
        "projectId",
        "serviceGeneration",
        "threadId",
      ] as const;
      if (fields.some((field) => event[field] !== current[field])) continue;
      if (event.sequence <= current.sequence) return true;
      if (event.sequence !== current.sequence + 1 || event.event === "session.invalidated") {
        const eventError = record(event.error) ? event.error : undefined;
        const deterministicInvalidation =
          event.event === "session.invalidated" &&
          eventError !== undefined &&
          (eventError.code === "HISTORY_BUDGET_TOO_SMALL" ||
            eventError.code === "RESPONSE_TOO_LARGE");
        if (deterministicInvalidation) {
          this.#close(current);
          const failure =
            this.owner.readFailure?.(eventError) ??
            ({
              message:
                typeof eventError.message === "string" && eventError.message
                  ? eventError.message
                  : "Conversation unavailable",
              ...(typeof eventError.code === "string" ? { code: eventError.code } : {}),
            } satisfies ReadFailure);
          this.#set(key, entry, stale(entry.read, failure));
          return true;
        }
        this.#reload(key, entry);
        return true;
      }
      try {
        this.#set(key, entry, {
          state: "fresh",
          value: {
            ...current,
            sequence: event.sequence,
            snapshot: applyConversationPatch(current.snapshot, event.patch),
          },
        });
      } catch {
        this.#reload(key, entry);
      }
      return true;
    }
    return false;
  }

  #publish() {
    this.view = new Map([...this.#entries].map(([key, entry]) => [key, entry.read]));
    this.owner.changed();
  }
  #set(key: string, entry: Watched, read: Fresh<SessionRead>) {
    if (this.#entries.get(key) !== entry) return;
    entry.read = read;
    this.#publish();
  }
  #close(value: SessionRead) {
    if (value.connectionId !== this.owner.connection()?.connectionId) return;
    void this.owner
      .transport()
      ?.request(
        "subscription.close",
        { subscriptionId: value.subscriptionId },
        { projectId: value.projectId, serviceGeneration: value.serviceGeneration },
      )
      .catch(() => {});
  }
  #reload(key: string, entry: Watched) {
    if (entry.read.state === "fresh") this.#close(entry.read.value);
    this.#set(key, entry, stale(entry.read));
    this.#begin(key);
  }

  #canReadPersisted(project: ShellProject, connection: ReadConnectionIdentity) {
    return !!(
      connection.persistedHistory &&
      connection.persistedWatch &&
      project.kind !== "cloud" &&
      !project.projectId.startsWith("cloud-session:") &&
      ["stopped", "stopping", "starting"].includes(project.state)
    );
  }

  #begin(key: string) {
    const entry = this.#entries.get(key);
    if (!entry) return;
    const previous = entry.opening;
    previous?.supersede();
    const connection = this.owner.connection();
    const project = this.owner.project(entry.target.projectId);
    const persisted = !!(connection && project && this.#canReadPersisted(project, connection));
    let supersede!: () => void;
    const replaced = new Promise<void>((resolve) => {
      supersede = resolve;
    });
    const settled = this.#open(key, entry, persisted).finally(() => {
      if (entry.opening?.settled === settled) entry.opening = undefined;
    });
    const wait = Promise.race([settled, replaced]);
    entry.opening = { connection, persisted, settled, wait, supersede };
    void wait.catch(() => {});
  }

  async #open(key: string, entry: Watched, persisted: boolean): Promise<void> {
    const generation = ++entry.generation;
    const transport = this.owner.transport();
    const connection = this.owner.connection();
    if (!transport || !connection) return;
    const previous = entry.opening;
    const project = this.owner.project(entry.target.projectId);
    if (!project) {
      this.owner.evictCached?.(entry.target);
      this.#set(key, entry, { state: "unavailable", error: "Project unavailable" });
      return;
    }
    if (!persisted && (!project.serviceGeneration || project.state !== "ready")) {
      this.#set(key, entry, stale(entry.read, "Project Core unavailable"));
      return;
    }
    const context = {
      projectId: entry.target.projectId,
      ...(project.serviceGeneration ? { serviceGeneration: project.serviceGeneration } : {}),
    };
    const current = () =>
      this.#entries.get(key) === entry &&
      entry.generation === generation &&
      transport === this.owner.transport();
    try {
      const request = () =>
        transport.request(
          "session.watch",
          {
            threadId: entry.target.threadId,
            view: "conversation",
            ...(persisted ? { mode: "persisted" } : {}),
          } satisfies LoopbackSessionWatchParams,
          context,
        );
      const value = await request().catch(async (error: unknown) => {
        // 部分 Host 在旧观察返回前仍计入名额。只在本连接切换为实时读取时补试一次。
        if (
          persisted ||
          !previous?.persisted ||
          previous.connection !== connection ||
          this.owner.readFailure?.(error).code !== "LIMIT_EXCEEDED" ||
          !current()
        )
          throw error;
        await previous.settled.catch(() => {});
        if (!current()) throw error;
        return request();
      });
      if (!current()) {
        if (identity(value))
          void transport
            .request("subscription.close", { subscriptionId: value.subscriptionId }, context)
            .catch(() => {});
        return;
      }
      const live = this.owner.connection();
      if (
        !identity(value) ||
        value.sequence !== 0 ||
        value.projectId !== entry.target.projectId ||
        value.threadId !== entry.target.threadId ||
        typeof value.serviceGeneration !== "string" ||
        !value.serviceGeneration ||
        (context.serviceGeneration !== undefined &&
          value.serviceGeneration !== context.serviceGeneration) ||
        (persisted
          ? !record(value.access) ||
            value.access.kind !== "persisted" ||
            value.access.readOnly !== true ||
            typeof value.access.snapshotId !== "string" ||
            !value.access.snapshotId
          : value.access !== undefined) ||
        !record(value.snapshot) ||
        !record(value.snapshot.thread) ||
        value.snapshot.thread.id !== entry.target.threadId ||
        value.view !== "conversation" ||
        value.connectionId !== live?.connectionId ||
        value.gatewayGeneration !== live?.gatewayGeneration
      ) {
        if (
          identity(value) &&
          value.connectionId === live?.connectionId &&
          value.projectId === context.projectId
        )
          void transport
            .request("subscription.close", { subscriptionId: value.subscriptionId }, context)
            .catch(() => {});
        throw new Error("Invalid conversation baseline");
      }
      const freshValue: SessionRead = {
        ...value,
        projectId: context.projectId,
        serviceGeneration: value.serviceGeneration,
        threadId: entry.target.threadId,
        view: "conversation",
        snapshot: value.snapshot,
      };
      this.owner.cacheSession?.(freshValue);
      this.#set(key, entry, {
        state: "fresh",
        value: freshValue,
      });
    } catch (error) {
      if (current()) {
        const failure = this.owner.readFailure?.(error);
        const message =
          failure?.message ?? (error instanceof Error ? error.message : "Conversation unavailable");
        if (
          this.owner.isAuthoritativeUnavailable?.(error) ||
          ["UNAUTHORIZED", "FORBIDDEN", "PERMISSION_DENIED"].includes(failure?.code ?? "") ||
          !this.owner.project(entry.target.projectId)
        ) {
          this.owner.evictCached?.(entry.target);
          this.#set(key, entry, {
            state: "unavailable",
            error: message,
            ...(failure ? { failure } : {}),
          });
        } else {
          this.#set(key, entry, stale(entry.read, failure ?? message));
        }
      }
      throw error;
    }
  }
}
