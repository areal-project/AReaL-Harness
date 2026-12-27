import { connect } from "node:net";
import { once } from "node:events";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import {
  constants,
  closeSync,
  existsSync,
  fstatSync,
  fsyncSync,
  linkSync,
  mkdtempSync,
  openSync,
  rmSync,
  writeSync,
} from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual as same } from "node:util";
import { nativeSave } from "./nativeSave.js";
import type { Download, Frame, Page, Route } from "playwright-core";
import type { FeatureContext } from "./context.js";
import { permits } from "../modeBPolicy.js";

type Target = { projectId: string; threadId: string; serviceGeneration: string };
type Fence = {
  page: { pageId: string; target: Target };
  pageGeneration: number;
  documentGeneration: number;
  controlEpoch: number;
};
type Params = {
  fence: Fence;
  op: string;
  url: string;
  frameId: string;
  origin: string;
  revision: number;
  intentId: string;
  downloadId: string;
  documentRef: string;
  scope: string;
};
type Source = {
  length?: number;
  navigationWithoutCommit?: boolean;
  chunks: AsyncIterable<Uint8Array>;
  cancel(): Promise<void>;
};
type DocumentFile = {
  path: string;
  workspacePath: string;
  projectId: string;
  threadId: string;
  valid(): boolean;
};
type Hooks = NonNullable<FeatureContext["transferHooks"]> & {
  source?(): Source;
  choosePath?(signal: AbortSignal): Promise<string | undefined>;
};
type Context = FeatureContext & { transferHooks?: Hooks };
function check(ok: unknown): asserts ok {
  if (!ok) throw Error("FORBIDDEN");
}
function focused(hooks: Hooks) {
  const state = hooks.state();
  return state.selected && state.visible && state.focused;
}
function selected(ctx: Context, owner: "human" | "agent" = "human") {
  const tab = ctx.pages.tabs.get(ctx.pageId);
  check(
    tab &&
      tab.side.input === ctx.window &&
      !tab.side.page.isClosed() &&
      tab.side.snapshot().owner === owner,
  );
  return tab;
}
const maximum = 64 * 1024 * 1024;
type Outcome = "completed" | "cancelled" | "UNKNOWN";
type Saving = { id: string; done: Promise<Outcome>; stop: (outcome: Outcome) => void };
type Permit = {
  id: string;
  downloadId?: string;
  fence: Fence;
  url: string;
  epoch: number;
  expires: number;
  clear: () => void;
  consume: (download: Download) => void;
};
const watched = new WeakSet<Page>();
const permitsByPage = new WeakMap<Page, Permit>();
const saves = new WeakMap<Page, Saving>();
const latest = new WeakMap<Page, { downloadId: string; done: Promise<Outcome> }>();
export function downloadStatus(page: Page) {
  return latest.get(page);
}

function allow(ctx: Context, p: Params) {
  const tab = selected(ctx);
  const { side } = tab;
  const page = side.page;
  const hooks = ctx.transferHooks;
  const snap = side.snapshot();
  if (hooks?.onDownload && !watched.has(page)) {
    watched.add(page);
    // 事件只消费当前页仍有效的许可，过期或重复下载立即取消。
    const unsubscribe = hooks.onDownload((_id, download) => {
      const permit = permitsByPage.get(page);
      if (permit && ctx.side?.headed) return permit.consume(download);
      permit?.clear();
      void download
        .cancel()
        .catch(() => {})
        .then(() => download.delete())
        .catch(() => {});
    });
    page.once("close", unsubscribe);
  }
  check(
    hooks &&
      focused(hooks) &&
      !tab.loading &&
      !snap.drag.active &&
      !snap.pendingPlanIds.length &&
      !permitsByPage.has(page) &&
      !saves.has(page),
  );
  check(p.url === page.url() && tab.generation === p.fence.documentGeneration);
  const record: Permit = {
    id: randomUUID(),
    url: p.url,
    fence: structuredClone(p.fence),
    epoch: snap.identity.controlEpoch,
    expires: performance.now() + 30000,
    clear,
    consume(download) {
      clear();
      void handoff(ctx, p, record, download).catch(async () => {
        await download.cancel().catch(() => {});
        await download.delete().catch(() => {});
      });
    },
  };
  function clear() {
    if (permitsByPage.get(page) !== record) return;
    permitsByPage.delete(page);
    clearTimeout(timer);
    page.off("close", clear);
    page.off("framenavigated", navigation);
    off();
  }
  function navigation(frame: Frame) {
    if (frame === page.mainFrame()) clear();
  }
  const timer = setTimeout(clear, 30000).unref();
  const off = hooks.onInvalidate(clear);
  page.once("close", clear);
  page.on("framenavigated", navigation);
  permitsByPage.set(page, record);
  return { intentId: record.id };
}

async function handoff(ctx: Context, p: Params, record: Permit, download?: Download) {
  const tab = selected(ctx);
  const { side } = tab;
  const page = side.page;
  const hooks = ctx.transferHooks;
  check(hooks);
  const source = hooks.source?.();
  check(download || source);
  const valid = () => {
    const snap = side.snapshot();
    return (
      !page.isClosed() &&
      ctx.pages.tabs.get(ctx.pageId) === tab &&
      page.url() === record.url &&
      snap.owner === "human" &&
      snap.identity.controlEpoch === record.epoch &&
      focused(hooks) &&
      tab.generation === p.fence.documentGeneration
    );
  };
  const delta = p.fence.documentGeneration - record.fence.documentGeneration;
  if (
    (!download && !hooks.choosePath) ||
    !valid() ||
    performance.now() >= record.expires ||
    !same({ ...record.fence, documentGeneration: p.fence.documentGeneration }, p.fence) ||
    !(delta === 0 || (delta === 1 && source?.navigationWithoutCommit === true)) ||
    (source?.length !== undefined &&
      (!Number.isSafeInteger(source.length) || source.length < 0 || source.length > maximum))
  ) {
    await source?.cancel();
    throw Error("FORBIDDEN");
  }
  const choosePath = hooks.choosePath;
  const controller = new AbortController();
  const { signal } = controller;
  const id = record.downloadId ?? randomUUID();
  const stop = (outcome: Outcome) => controller.abort(outcome);
  const invalidate = () => stop("UNKNOWN");
  const navigation = (frame: Frame) => {
    if (frame === page.mainFrame()) invalidate();
  };
  const off = hooks.onInvalidate(invalidate);
  page.once("close", invalidate);
  page.on("framenavigated", navigation);
  const timer = setTimeout(invalidate, 120000).unref();
  const deadline = performance.now() + 120000;
  async function untilCancelled<T>(work: Promise<T>) {
    let interrupt!: () => void;
    const cancelled = new Promise<never>((_, reject) => {
      interrupt = () => reject(Error("cancelled"));
      signal.addEventListener("abort", interrupt, { once: true });
    });
    try {
      return await Promise.race([work, cancelled]);
    } finally {
      signal.removeEventListener("abort", interrupt);
    }
  }
  function verify() {
    check(performance.now() < deadline && !signal.aborted && saves.get(page) === saving && valid());
  }
  async function save(): Promise<Outcome> {
    let dir: string | undefined, fd: number | undefined;
    try {
      verify();
      if (download) return await untilCancelled(nativeSave(side.input, download, signal, verify));
      check(choosePath && source);
      const path = await untilCancelled(choosePath(signal));
      verify();
      if (!path) {
        stop("cancelled");
        throw Error("cancelled");
      }
      check(isAbsolute(path));
      // 同卷私有目录，最终用硬链接原子发布，绝不覆盖同名文件。
      dir = mkdtempSync(join(dirname(path), ".areal-"));
      const temp = join(dir, "download");
      fd = openSync(temp, "wx", 0o600);
      let bytes = 0;
      const stream = source.chunks[Symbol.asyncIterator]();
      for (;;) {
        const chunk = await untilCancelled(stream.next());
        verify();
        if (chunk.done) break;
        bytes += chunk.value.byteLength;
        check(bytes <= maximum && bytes <= (source.length ?? maximum));
        check(writeSync(fd, chunk.value) === chunk.value.byteLength);
      }
      check(
        (source.length === undefined || source.length === bytes) && fstatSync(fd).size === bytes,
      );
      fsyncSync(fd);
      verify();
      linkSync(temp, path);
      return "completed";
    } catch {
      await source?.cancel();
      return signal.reason === "cancelled" ? "cancelled" : "UNKNOWN";
    } finally {
      clearTimeout(timer);
      off();
      page.off("close", invalidate);
      page.off("framenavigated", navigation);
      if (fd !== undefined) closeSync(fd);
      if (dir) {
        rmSync(dir, { recursive: true });
        check(!existsSync(dir));
      }
      if (saves.get(page) === saving) saves.delete(page);
    }
  }
  const saving: Saving = {
    id,
    stop,
    done: Promise.resolve()
      .then(save)
      .catch(() => "UNKNOWN" as const),
  };
  saves.set(page, saving);
  latest.set(page, { downloadId: id, done: saving.done });
  return { downloadId: id };
}
const MAX_BYTES = 20 * 1024 * 1024;
const TYPES = new Map(
  Object.entries({
    ".css": "text/css",
    ".js": "text/javascript",
    ".mjs": "text/javascript",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".avif": "image/avif",
    ".ico": "image/x-icon",
    ".svg": "image/svg+xml",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
    ".ttf": "font/ttf",
    ".otf": "font/otf",
  }),
);
// 本地讲解页可能内嵌依赖 `new Function` 的运行时；文档 origin 仍完全隔离网络、frame、worker 和对象权限。
const CSP =
  "default-src 'none'; script-src 'self' 'unsafe-inline' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; frame-src 'none'; worker-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
function within(root: string, path: string) {
  const part = relative(root, path);
  return !isAbsolute(part) && part !== ".." && !part.startsWith(".." + sep);
}
async function readVersion(path: string, valid: () => boolean) {
  const before = await stat(path);
  check(before.isFile() && before.size <= MAX_BYTES && (await realpath(path)) === path && valid());
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = await file.stat();
    check(
      opened.isFile() &&
        opened.dev === before.dev &&
        opened.ino === before.ino &&
        opened.size <= MAX_BYTES,
    );
    const bytes = Buffer.alloc(opened.size + 1);
    let n = 0;
    while (n < bytes.length) {
      const { bytesRead } = await file.read(bytes, n, bytes.length - n, n);
      if (!bytesRead) break;
      n += bytesRead;
    }
    const after = await file.stat();
    const current = await stat(path);
    check(
      current.dev === opened.dev &&
        current.ino === opened.ino &&
        n === opened.size &&
        after.size === n &&
        after.mtimeMs === opened.mtimeMs &&
        after.ctimeMs === opened.ctimeMs &&
        (await realpath(path)) === path &&
        valid(),
    );
    return bytes.subarray(0, n);
  } finally {
    await file.close();
  }
}

// 私有头只在提供方内部传递。虚拟源没有监听套接字，其他标签和复用端口均取不到内容。
type DocumentSource = { read(name: string): Promise<Buffer>; close(): void };
type Binding = { documentRef: string; fence: Fence; scope: string; socket: string; secret: string };
const bindings = new WeakMap<Page, { binding: Binding; source: DocumentSource }>();

// 仅 Host 能在私有提供方通道发起绑定。单连接串行传输，避免多资源响应串线。
async function bindDocument(ctx: Context) {
  const binding = ctx.params as Binding & { agent?: boolean };
  const page = selected(ctx, binding.agent ? "agent" : "human").side.page;
  const socket = connect(binding.socket);
  socket.on("error", () => socket.destroy());
  await once(socket, "connect");
  socket.write(binding.secret);
  const input = socket[Symbol.asyncIterator]();
  let carry: Buffer = Buffer.alloc(0);
  async function exact(size: number) {
    const result = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      if (!carry.length) {
        const next = await input.next();
        check(!next.done && Buffer.isBuffer(next.value));
        carry = next.value;
      }
      const n = carry.copy(result, offset);
      carry = carry.subarray(n);
      offset += n;
    }
    return result;
  }
  let pending = Promise.resolve();
  function close() {
    clearTimeout(timer);
    page.off("close", close);
    socket.destroy();
    if (bindings.get(page)?.source === source) bindings.delete(page);
  }
  const source: DocumentSource = {
    close,
    read(name) {
      const result = pending.then(async () => {
        const bytes = Buffer.from(name);
        check(bytes.length > 0 && bytes.length <= 4096 && !socket.destroyed);
        const header = Buffer.alloc(4);
        header.writeUInt32BE(bytes.length);
        socket.write(Buffer.concat([header, bytes]));
        const size = (await exact(4)).readUInt32BE();
        check(size <= MAX_BYTES);
        return exact(size);
      });
      pending = result.then(
        () => {},
        () => {},
      );
      return result;
    },
  };
  bindings.get(page)?.source.close();
  const timer = setTimeout(() => {
    if (bindings.get(page)?.source === source) close();
  }, 10000).unref();
  bindings.set(page, { binding, source });
  page.once("close", close);
  return { confirmed: true };
}

function ephemeralOrigin() {
  return "https://" + randomBytes(16).toString("hex") + ".invalid";
}
export async function prepareDocument(
  input: DocumentFile,
  target: Target,
  scope: string,
  origin = ephemeralOrigin(),
  source?: DocumentSource,
) {
  check(
    input.projectId === target.projectId && input.threadId === target.threadId && input.valid(),
  );
  check(
    input.path.length <= 4096 &&
      !/^(?:[a-z]+:|[\\/]{2})/i.test(input.path) &&
      /\.html?$/i.test(input.path),
  );
  const root = source ? input.workspacePath : await realpath(input.workspacePath);
  const requested = resolve(root, input.path);
  const file = source ? requested : await realpath(requested);
  check(
    /\.html?$/i.test(file) && !basename(file).startsWith(".") && !basename(file).includes("\\"),
  );
  check(scope === "exactHtml" || (scope === "workspaceDirectory" && within(root, file)));
  const bytes = source ? await source.read(basename(file)) : await readVersion(file, input.valid);
  if (!source)
    check(
      (await realpath(requested)) === file &&
        (await realpath(input.workspacePath)) === root &&
        input.valid(),
    );

  const prefix = "/" + randomBytes(16).toString("hex") + "/";
  const entry = origin + prefix + encodeURIComponent(basename(file));
  const secret = randomBytes(32);
  let live = true;
  const valid = () => live && input.valid();
  return {
    entry,
    origin,
    header: secret.toString("hex"),
    revoke() {
      live = false;
      secret.fill(0);
      source?.close();
    },
    async resource(raw: string, header: string) {
      check(
        valid() &&
          /^[a-f0-9]{64}$/.test(header) &&
          timingSafeEqual(secret, Buffer.from(header, "hex")),
      );
      const url = new URL(raw);
      check(
        raw.startsWith(origin + prefix) &&
          url.origin === origin &&
          url.pathname.startsWith(prefix) &&
          !/%2f|%5c|%00|\\/i.test(raw),
      );
      const parts = decodeURIComponent(
        raw.split("?")[0].slice(origin.length + prefix.length),
      ).split("/");
      check(
        parts.every(
          (part) => part && !part.startsWith(".") && !part.includes("\\") && !part.includes("\0"),
        ),
      );
      const entryRequest = parts.length === 1 && parts[0] === basename(file);
      const mime = entryRequest
        ? "text/html; charset=utf-8"
        : TYPES.get(extname(parts.at(-1)!).toLowerCase());
      check(mime && (entryRequest || scope === "workspaceDirectory"));
      const path = resolve(dirname(file), ...parts);
      check(within(dirname(file), path));
      const body = entryRequest
        ? bytes
        : source
          ? await source.read(parts.join("/"))
          : await readVersion(path, valid);
      check(valid());
      return {
        body,
        headers: {
          "Content-Type": mime,
          "Content-Length": String(body.length),
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          "Referrer-Policy": "no-referrer",
          "Cross-Origin-Resource-Policy": "same-origin",
          "Content-Security-Policy": CSP,
        },
      };
    },
  };
}

const documents = new WeakMap<Page, () => void>();
export function revokeDocument(page: Page) {
  documents.get(page)?.();
}
export async function openDocument(
  ctx: Context,
  p: Pick<Params, "documentRef" | "scope" | "fence">,
  owner: "human" | "agent" = "human",
) {
  const tab = selected(ctx, owner);
  const page = tab.side.page;
  const origin = ephemeralOrigin();
  const file = ctx.transferHooks?.resolveDocument?.(p.documentRef, origin);
  check(file);
  const pending = bindings.get(page);
  if (owner === "agent") check(pending && p.scope === "exactHtml");
  if (pending) {
    check(
      pending.binding.documentRef === p.documentRef &&
        pending.binding.scope === p.scope &&
        same(pending.binding.fence, p.fence),
    );
    bindings.delete(page);
  }
  const doc = await prepareDocument(
    file,
    p.fence.page.target,
    p.scope,
    origin,
    pending?.source,
  ).catch((error) => {
    pending?.source.close();
    throw error;
  });
  try {
    check(
      file.valid() && selected(ctx, owner) === tab && tab.generation === p.fence.documentGeneration,
    );
  } catch (error) {
    doc.revoke();
    throw error;
  }
  documents.get(page)?.();
  let loading = true;
  const route = async (route: Route) => {
    try {
      const req = route.request();
      check(
        documents.get(page) === revoke &&
          req.method() === "GET" &&
          req.frame() === page.mainFrame() &&
          !req.redirectedFrom(),
      );
      check(
        req.isNavigationRequest()
          ? loading && req.url() === doc.entry
          : new URL(page.url()).origin === doc.origin,
      );
      const data = await doc.resource(req.url(), doc.header);
      check(documents.get(page) === revoke);
      await route.fulfill(data);
    } catch {
      await route.abort("blockedbyclient").catch(() => {});
    }
  };
  function changed(frame: Frame) {
    if (frame === page.mainFrame() && frame.url().split("#")[0] !== doc.entry) revoke();
  }
  function revoke() {
    doc.revoke();
    if (documents.get(page) === revoke) documents.delete(page);
    page.off("close", revoke);
    page.off("framenavigated", changed);
    void page.unroute("**/*", route).catch(() => {});
  }
  documents.set(page, revoke);
  page.once("close", revoke);
  page.on("framenavigated", changed);
  try {
    await page.route("**/*", route);
    check(file.valid() && selected(ctx, owner) === tab);
    const response = await page.goto(doc.entry, { waitUntil: "load", timeout: 6000 });
    loading = false;
    check(response?.ok() && documents.get(page) === revoke && file.valid());
    return {};
  } catch (e) {
    revoke();
    throw e;
  }
}
type Grant = {
  frame: Frame;
  origin: string;
  revision: number;
  fence: Fence;
  active: boolean;
  beginReload: () => void;
  valid: () => boolean;
};
const frames = new WeakMap<Frame, Grant>();
export function frameAllowed(frame: Frame) {
  const grant = frames.get(frame);
  return !!grant?.valid() && new URL(frame.url()).origin === grant.origin;
}
async function frameCommand(ctx: Context, p: Params) {
  const tab = selected(ctx);
  const page = tab.side.page;
  const lookup = () => ctx.transferHooks?.frames().find((entry) => entry.frameId === p.frameId);
  const found = lookup();
  check(found);
  const { frame } = found;
  check(frame.parentFrame() === page.mainFrame() && !frame.isDetached());

  const current = frames.get(frame);
  if (p.op === "authorizeFrameOrigin") {
    check(
      found.revision === p.revision &&
        !current?.valid() &&
        new URL(frame.url()).origin === p.origin &&
        new URL(page.url()).origin !== p.origin,
    );
    let revision = found.revision;
    let epoch = tab.side.snapshot().identity.controlEpoch;
    let reloading = false;
    const navigated = (next: Frame) => {
      if (next !== frame) return;
      if (reloading && new URL(frame.url()).origin === p.origin) {
        revision = lookup()?.revision ?? -1;
        epoch = tab.side.snapshot().identity.controlEpoch;
        reloading = false;
      } else grant.active = false;
    };
    const grant: Grant = {
      frame,
      origin: p.origin,
      revision: p.revision,
      fence: structuredClone(p.fence),
      active: true,
      beginReload() {
        reloading = true;
      },
      valid() {
        const live = lookup();
        return (
          grant.active &&
          frames.get(frame) === grant &&
          tab.side.snapshot().identity.controlEpoch === epoch &&
          !frame.isDetached() &&
          live?.frame === frame &&
          live.revision === revision &&
          tab.generation === grant.fence.documentGeneration &&
          tab.side.snapshot().owner === "human"
        );
      },
    };
    if (!current) {
      // Playwright 默认只拦首跳。禁止 Chromium 自动续跳，在授权帧内仅交付无重定向的响应。
      const intercept = async (route: Route) => {
        try {
          const req = route.request();
          if (req.frame() !== frame) return await route.fallback();
          const active = frames.get(frame);
          check(
            active &&
              active.valid() &&
              new URL(req.url()).origin === active.origin &&
              permits(req.url(), await ctx.network.ports()) &&
              active.valid(),
          );
          const response = await route.fetch({ maxRedirects: 0, timeout: 5000 });
          try {
            if (response.status() >= 300 && response.status() < 400) active.active = false;
            check(active.valid());
            await route.fulfill({ response });
          } finally {
            await response.dispose();
          }
        } catch {
          await route.abort("blockedbyclient").catch(() => {});
        }
      };
      await page.route("**/*", intercept);
      const detached = (next: Frame) => {
        if (next !== frame) return;
        page.off("framedetached", detached);
        void page.unroute("**/*", intercept).catch(() => {});
      };
      page.on("framedetached", detached);
    }
    page.on("framenavigated", navigated);
    const cleanup = (next: Frame) => {
      if (next !== frame) return;
      page.off("framenavigated", navigated);
      page.off("framedetached", cleanup);
    };
    page.on("framedetached", cleanup);
    frames.set(frame, grant);
    check(grant.valid());
    ctx.transferHooks?.setOrigin?.(p.frameId, revision, p.origin);
    return {};
  }
  check(
    current &&
      current.valid() &&
      current.origin === p.origin &&
      current.revision === p.revision &&
      same(current.fence, p.fence),
  );
  if (p.op === "revokeFrameOrigin") {
    current.active = false;
    // 移除原 frame，使已建立的连接、脚本和像素一起失效。
    try {
      const element = await frame.frameElement();
      await Promise.all([
        page.waitForEvent("framedetached", { predicate: (next) => next === frame, timeout: 3000 }),
        element.evaluate((node) => {
          node.parentNode?.removeChild(node);
        }),
      ]);
      await element.dispose();
      check(frame.isDetached());
    } catch {
      if (!frame.isDetached()) {
        await page.close();
        throw Error("FORBIDDEN");
      }
    }
    return {};
  }
  check(p.op === "reloadFrameOrigin" && frameAllowed(frame));
  current.beginReload();
  // 带片段的同址 goto 会成为同文档跳转，没有网络响应。仅重新加载原请求的网络部分。
  const address = new URL(frame.url());
  address.hash = "";
  const response = await frame
    .goto(address.href, { timeout: 6000, waitUntil: "load" })
    .catch(() => {
      current.active = false;
      throw Error("FORBIDDEN");
    });
  check(response?.ok() && current.valid() && frameAllowed(frame));
  return {};
}

async function dispatch(ctx: Context, p: Params) {
  const tab = selected(ctx);
  const page = tab.side.page;
  check(ctx.pageId === p.fence.page.pageId && tab.generation === p.fence.documentGeneration);
  switch (p.op) {
    case "discoverFrames": {
      const hooks = ctx.transferHooks;
      check(hooks);
      const origin = new URL(page.url()).origin;
      const frames = hooks.frames().flatMap(({ frameId, frame, revision }) => {
        if (frame.isDetached() || frame.parentFrame() !== page.mainFrame()) return [];
        const url = new URL(frame.url());
        if (
          !["http:", "https:"].includes(url.protocol) ||
          url.origin === origin ||
          url.username ||
          url.password ||
          url.origin.length > 2048
        )
          return [];
        return [{ frameId, origin: url.origin, revision, documentGeneration: tab.generation }];
      });
      check(frames.length <= 64);
      return { frames };
    }
    case "allowNextDownload": {
      // 本机授权按钮位于另一个窗口。仅当前仍可见的标签可恢复前台，实际焦点由隔离世界再确认。
      const activity = ctx.transferHooks?.state();
      if (ctx.side?.headed && activity?.selected && activity.visible && !activity.focused)
        await ctx.side.activate();
      return allow(ctx, p);
    }
    case "cancelFileHandoff":
    case "fileHandoff": {
      const record = permitsByPage.get(page);
      check(record && record.id === p.intentId);
      if (p.op === "fileHandoff" && ctx.side?.headed) {
        // 原生下载由同页事件交给系统面板。预留一次取消句柄，不能由调用方指定文件源或路径。
        check(
          !record.downloadId &&
            same(record.fence, p.fence) &&
            ctx.transferHooks &&
            focused(ctx.transferHooks) &&
            page.url() === record.url &&
            performance.now() < record.expires &&
            tab.side.snapshot().identity.controlEpoch === record.epoch,
        );
        record.downloadId = randomUUID();
        return { downloadId: record.downloadId };
      }
      if (p.op === "cancelFileHandoff") check(same(record.fence, p.fence));
      record.clear();
      if (p.op === "fileHandoff") return handoff(ctx, p, record);
      return {};
    }
    case "cancelDownload": {
      const record = permitsByPage.get(page);
      if (record?.downloadId && record.downloadId === p.downloadId) {
        check(same(record.fence, p.fence));
        record.clear();
        return {};
      }
      const saving = saves.get(page);
      check(saving && saving.id === p.downloadId);
      saving.stop("cancelled");
      check((await saving.done) === "cancelled");
      return {};
    }
    case "authorizeFrameOrigin":
    case "revokeFrameOrigin":
    case "reloadFrameOrigin":
      return frameCommand(ctx, p);
    case "openDocument":
      return openDocument(ctx, p);
    default:
      throw Error("INVALID_PARAMS");
  }
}
export const transfer = {
  prefix: "browser.transfer.",
  enabled: true,
  async handle(ctx: Context): Promise<Record<string, unknown>> {
    if (ctx.method === "browser.transfer.bindDocument") return bindDocument(ctx);
    const p = ctx.params as Params;
    const receipt = { confirmed: true, op: p.op, fence: p.fence };
    try {
      check(ctx.method === "browser.transfer.command");
      return { ...receipt, ...(await dispatch(ctx, p)) };
    } catch {
      return { ...receipt, rejected: true, reason: "FORBIDDEN" };
    }
  },
};
