import type {
  ShellHostAdapter,
  OpenSessionResult,
  ReadingSnapshot,
  ChatHostAdapter,
} from "../chat/types";
import { ExistingThreadWorkflow } from "../chat/workflows";
import type { NativeTaskRecord, NativeTaskRunItem } from "./tasksController";

type Owner = { projectId: string; serviceGeneration: string };
export function taskConversationThread(task: NativeTaskRecord, run?: NativeTaskRunItem) {
  return task.delivery === "newThread" ? run?.threadId : (task.sourceThreadId ?? task.threadId);
}
export type TaskConversationSnapshot = { mode: "thread" | "history"; snapshot: ReadingSnapshot };

type HostWatchGate = {
  serial: Promise<void>;
  active?: TaskConversation;
};
const hostWatchGates = new WeakMap<ShellHostAdapter, HostWatchGate>();
function gateFor(host: ShellHostAdapter): HostWatchGate {
  let gate = hostWatchGates.get(host);
  if (!gate) {
    gate = { serial: Promise.resolve() };
    hostWatchGates.set(host, gate);
  }
  return gate;
}

function enqueue<T>(gate: HostWatchGate, operation: () => Promise<T>): Promise<T> {
  const step = gate.serial.then(operation);
  gate.serial = step.then(
    () => undefined,
    () => undefined,
  );
  return step;
}

export class TaskConversation {
  private cleanupFn?: () => Promise<void>;
  private workflow?: ExistingThreadWorkflow;
  private publish?: (snapshot: ReadingSnapshot) => void;
  constructor(private host: ShellHostAdapter) {}

  invalidate(): Promise<void> {
    const gate = gateFor(this.host);
    if (gate.active === this) gate.active = undefined;
    const cleanup = this.cleanupFn;
    this.cleanupFn = undefined;
    this.workflow?.dispose();
    this.workflow = undefined;
    this.publish = undefined;
    return cleanup?.() ?? Promise.resolve();
  }

  dispose(): Promise<void> {
    return this.invalidate();
  }

  async open(
    owner: Owner,
    task: NativeTaskRecord,
    run: NativeTaskRunItem | undefined,
    listener: (value: TaskConversationSnapshot) => void,
  ): Promise<void> {
    const gate = gateFor(this.host);
    // 同步交接所有权，旧实例稍后的 dispose 不能再撤销新订阅。
    const prior = gate.active?.invalidate();
    const host = this.host;
    const identity = host.connectionIdentity?.();
    const thread = taskConversationThread(task, run);
    if (
      !identity ||
      !thread ||
      !host.watchThread ||
      !host.unwatchThread ||
      !host.onWatchedSessionEvent
    ) {
      await prior;
      throw Error("Task conversation unavailable");
    }
    const current = () =>
      this.workflow === workflow && identity.connectionId === host.connectionIdentity?.()?.connectionId;
    let watched: OpenSessionResult["identity"] | undefined;
    const mode = task.delivery === "newThread" ? "history" : "thread";
    const publish = (snapshot: ReadingSnapshot) => {
      if (current()) listener({ mode, snapshot: { ...snapshot, canSend: false } });
    };
    const release = async () => {
      const old = watched;
      watched = undefined;
      if (old) await host.unwatchThread!(old);
    };
    const adapter: ChatHostAdapter = {
      // 首次订阅和事件缺口、历史翻页触发的重订都经过同一个宿主队列。
      openThread: (projectId, threadId) =>
        enqueue(gate, async () => {
          await release();
          if (!current()) throw Error("Task changed");
          const result = await host.watchThread!(projectId, threadId, owner.serviceGeneration);
          watched = result.identity;
          if (
            !current() ||
            watched.connectionId !== identity.connectionId ||
            watched.gatewayGeneration !== identity.generation ||
            watched.projectId !== owner.projectId ||
            watched.serviceGeneration !== owner.serviceGeneration ||
            watched.threadId !== thread
          ) {
            await release();
            throw Error("Task conversation changed");
          }
          return { ...result, writable: false };
        }),
      onSessionEvent: (cb) => host.onWatchedSessionEvent!(watched!.subscriptionId, cb),
      onDisconnect: host.onDisconnect,
      actions: host.actions,
      async sendTurn() {
        throw Error("Use the execution conversation to send");
      },
      async checkCommandReceipt() {
        throw Error("No task conversation writes");
      },
    };
    const workflow = new ExistingThreadWorkflow(adapter, owner.projectId, thread);
    this.workflow = workflow;
    this.publish = publish;
    gate.active = this;
    // 未返回的 watch 由其队列步骤自行回收，卸载不能等待尚未获得的句柄。
    this.cleanupFn = () => (watched ? enqueue(gate, release) : Promise.resolve());
    try {
      await prior;
      if (this.workflow !== workflow) return;
      await workflow.open(publish, {
        connectionId: identity.connectionId,
        gatewayGeneration: identity.generation,
        serviceGeneration: owner.serviceGeneration,
      });
      if (this.workflow === workflow && !current()) await this.invalidate();
    } catch (error) {
      if (this.workflow !== workflow) return;
      await this.invalidate();
      throw error;
    }
  }

  async older() {
    if (!this.workflow || !this.publish) throw Error("Open the task conversation first");
    await this.workflow.older(async () => {}, this.publish);
  }
}
