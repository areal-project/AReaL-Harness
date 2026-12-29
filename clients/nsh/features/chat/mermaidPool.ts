export type Diagram = { source: string; theme: "light" | "dark"; scale: number };
export type Raster = { png: string; vector: string };
export type RenderRequest = Diagram & { id: number };
type Listener = (image: Raster | null) => void;
type Job = { request: RenderRequest; key: string; listeners: Set<Listener>; retried: boolean };
export type Renderer = {
  ready(send: (request: RenderRequest) => void): void;
  message(data: string): void;
  failed(code?: string): void;
};

const MAX_JOBS = 32;
const MAX_CACHE = 64;
const MAX_BYTES = 12 * 1024 * 1024;
const MAX_REPLY = 2 * 1024 * 1024;

function cacheKey({ source, theme, scale }: Diagram) {
  let hash = 2166136261;
  for (let i = 0; i < source.length; i++) hash = Math.imul(hash ^ source.charCodeAt(i), 16777619);
  return hash + ":" + theme + ":" + scale;
}

// 只接收图片数据，绝不把来自 WebView 的字符串解释为网络地址或 HTML。
function decode(data: string, id: number): Raster | null | undefined {
  if (data.length > MAX_REPLY) return null;
  try {
    const reply = JSON.parse(data);
    if (reply?.id !== id) return undefined;
    const { png, vector } = reply;
    if (typeof png === "string" && /^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/=]*$/.test(png) &&
        typeof vector === "string" && /^data:image\/svg\+xml;base64,[A-Za-z0-9+/=]+$/.test(vector)) {
      return { png, vector };
    }
  } catch { /* 非法回执只影响当前图。 */ }
  return null;
}

export class MermaidPool {
  private cache = new Map<string, { source: string; image: Raster; bytes: number }>();
  private bytes = 0;
  private queue: Job[] = [];
  private next = 0;
  private renderer?: Renderer;
  private send?: (request: RenderRequest) => void;
  private timer?: ReturnType<typeof setTimeout>;
  private disposed = false;

  constructor(private mount: (renderer: Renderer | null) => void, private timeoutMs = 5000) {}

  request(diagram: Diagram, callback: Listener) {
    if (this.disposed || diagram.source.length > 50000) {
      callback(null);
      return;
    }
    const key = cacheKey(diagram);
    const hit = this.cache.get(key);
    // 哈希碰撞时必须比较原文，禁止跨消息展示其他图。
    if (hit?.source === diagram.source) {
      this.cache.delete(key);
      this.cache.set(key, hit);
      callback(hit.image);
      return;
    }
    let job = this.queue.find(j => j.key === key && j.request.source === diagram.source);
    if (!job) {
      if (this.queue.length >= MAX_JOBS) {
        callback(null);
        return;
      }
      job = { key, request: { ...diagram, id: ++this.next }, listeners: new Set(), retried: false };
      this.queue.push(job);
    }
    job.listeners.add(callback);
    if (this.queue.length === 1 && this.timer === undefined) this.start();
    return () => {
      job.listeners.delete(callback);
      // 已发出的任务仍占用串行通道，等其回执或超时；尚未开始的任务立即出队。
      const index = this.queue.indexOf(job);
      if (!job.listeners.size && index > 0) this.queue.splice(index, 1);
    };
  }

  private start() {
    const job = this.queue[0];
    if (!job || this.disposed) return;
    this.timer = setTimeout(() => this.reset(false), this.timeoutMs);
    if (this.send) return this.dispatch();
    const renderer: Renderer = {
      ready: send => {
        if (this.renderer !== renderer || this.send) return;
        this.send = send;
        this.dispatch();
      },
      message: data => {
        if (this.renderer !== renderer || !this.queue.length) return;
        const image = decode(data, this.queue[0].request.id);
        if (image !== undefined) this.finish(image);
      },
      failed: code => {
        if (this.renderer === renderer) this.reset(code === "ERR_NSH_WEBVIEW_TERMINATED");
      },
    };
    this.renderer = renderer;
    this.mount(renderer);
  }

  private dispatch() {
    const job = this.queue[0];
    if (!job.listeners.size) return this.finish(null);
    try { this.send?.(job.request); } catch { this.reset(false); }
  }

  private reset(retry: boolean) {
    clearTimeout(this.timer);
    this.renderer = this.send = undefined;
    this.mount(null);
    const job = this.queue[0];
    if (!job) return;
    if (retry && !job.retried && job.listeners.size) {
      job.retried = true;
      this.start();
    } else this.finish(null);
  }

  private finish(image: Raster | null) {
    clearTimeout(this.timer);
    const job = this.queue.shift()!;
    if (image && job.listeners.size) {
      const source = job.request.source;
      const bytes = source.length * 2 + image.png.length + image.vector.length;
      this.bytes -= this.cache.get(job.key)?.bytes ?? 0;
      this.cache.delete(job.key);
      this.cache.set(job.key, { source, image, bytes });
      this.bytes += bytes;
      while (this.cache.size > MAX_CACHE || this.bytes > MAX_BYTES) {
        const oldest = this.cache.keys().next().value!;
        this.bytes -= this.cache.get(oldest)!.bytes;
        this.cache.delete(oldest);
      }
    }
    try {
      for (const listener of job.listeners) listener(image);
    } finally {
      job.listeners.clear();
      this.timer = undefined;
      this.start();
    }
  }

  dispose() {
    this.disposed = true;
    clearTimeout(this.timer);
    this.renderer = this.send = undefined;
    this.queue = [];
    this.cache.clear();
  }
}
