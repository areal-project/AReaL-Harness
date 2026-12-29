import { KeyedStore } from "./chatFormat";
import { failure, type LoadState } from "./decisions";
import type { Preview } from "./types";

type State = LoadState<Preview>;
type Read = (signal: AbortSignal, publish: (state: State) => void) => Promise<void>;
type Job = { key: string; read: Read; controller: AbortController };

/** 同一会话的 Markdown、工具和消息预览共享容量与并发限制。 */
export class PreviewCache {
  private readonly states = new KeyedStore<State>();
  private readonly sizes = new Map<string, number>();
  private readonly jobs = new Map<string, Job>();
  private readonly waiting = new Set<Job>();
  private readonly consumers = new Map<string, Set<object>>();
  private active = 0;
  private bytes = 0;
  private disposed = false;
  private generation = 0;

  constructor(private readonly budget = 32 * 1024 * 1024, private readonly concurrency = 3) {}

  get retainedBytes() { return this.bytes; }
  get epoch() { return this.generation; }

  get(key: string) {
    const size = this.sizes.get(key);
    if (size !== undefined) {
      this.sizes.delete(key);
      this.sizes.set(key, size);
    }
    return this.states.get(key);
  }

  peek(key: string) { return this.states.peek(key); }

  retain(key: string) {
    const owners = this.consumers.get(key) ?? new Set<object>();
    const owner = {};
    owners.add(owner);
    this.consumers.set(key, owners);
    return () => {
      if (this.consumers.get(key) !== owners || !owners.delete(owner) || owners.size) return;
      this.consumers.delete(key);
      this.remove(key);
      this.states.forget(key);
    };
  }

  remove(key: string) {
    const job = this.jobs.get(key);
    if (job) {
      this.jobs.delete(key);
      this.waiting.delete(job);
      job.controller.abort();
    }
    this.bytes -= this.sizes.get(key) ?? 0;
    this.sizes.delete(key);
    this.states.delete(key);
  }

  load(key: string, read: Read, epoch = this.generation) {
    if (this.disposed || epoch !== this.generation || this.jobs.has(key)) return;
    if (this.states.peek(key)?.kind === "ready") return;
    const job = { key, read, controller: new AbortController() };
    this.jobs.set(key, job);
    this.waiting.add(job);
    this.states.set(key, { kind: "loading" });
    this.pump();
  }

  private pump() {
    while (this.active < this.concurrency && this.waiting.size) {
      const job = this.waiting.values().next().value!;
      this.waiting.delete(job);
      this.active++;
      void this.run(job);
    }
  }

  private async run(job: Job) {
    const { key, read, controller } = job;
    const publish = (state: State) => {
      // 旧读取和新读取可能同名，按任务实例核验，不能只检查键是否存在。
      if (this.jobs.get(key) !== job || state.kind === "loading") return;
      if (state.kind === "ready") {
        const size = state.value.chunks.reduce((sum, chunk) => sum + chunk.length, 0);
        if (size > this.budget) throw Error("MEDIA_TOO_LARGE");
        while (this.bytes + size > this.budget) this.remove(this.sizes.keys().next().value!);
        this.bytes += size;
        this.sizes.set(key, size);
      }
      this.jobs.delete(key);
      this.states.set(key, state);
    };
    try {
      await read(controller.signal, publish);
    } catch (error) {
      publish(failure(error));
    } finally {
      if (this.jobs.get(key) === job) this.remove(key);
      this.active--;
      this.pump();
    }
  }

  clear() {
    this.generation++;
    this.consumers.clear();
    this.waiting.clear();
    const jobs = [...this.jobs.values()];
    this.jobs.clear();
    for (const job of jobs) job.controller.abort();
    this.sizes.clear();
    this.bytes = 0;
    this.states.clear();
  }

  dispose() {
    this.disposed = true;
    this.clear();
  }
}
