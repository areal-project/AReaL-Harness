import type { Page, CDPSession } from "playwright-core";

// 在隔离世界执行，页面脚本不能替换观察器、篡改检测结果或清除变更标记。
function startGuard(localPick: boolean) {
  let changed = false;
  const observer = new MutationObserver(() => {
    changed = true;
  });
  const roots = new Set<Document | ShadowRoot>();
  const sensitive =
    /password|passcode|secret|token|api.?key|credit.?card|cvv|authorization|one.?time.?code|\botp\b|credential/i;
  function protectedField(element: Element) {
    if (element.matches('input[type="password" i]')) return true;
    if (!element.matches("input,textarea,[contenteditable],[role=textbox i],[role=searchbox i]"))
      return false;
    // 显示密码后 type 可能已变成 text。按完整的自动填充词及实际遮蔽样式判断。
    const tokens = element
      .getAttribute("autocomplete")
      ?.toLowerCase()
      .split(/[\t\n\f\r ]+/);
    return (
      tokens?.some((token) =>
        ["current-password", "new-password", "one-time-code", "cc-number", "cc-csc"].includes(
          token,
        ),
      ) || getComputedStyle(element).getPropertyValue("-webkit-text-security") !== "none"
    );
  }
  function scan(root: Document | ShadowRoot, initial: boolean): boolean {
    if (initial) {
      roots.add(root);
      observer.observe(root, {
        subtree: true,
        childList: true,
        attributes: true,
        characterData: true,
      });
    } else if (!roots.has(root)) return false;
    for (const element of root.querySelectorAll("*")) {
      if (
        localPick
          ? protectedField(element)
          : element.matches(
              "input,textarea,select,[contenteditable],[role=textbox],[role=searchbox]",
            )
      )
        return false;
      if (
        !localPick &&
        !element.matches("script,style,template,noscript") &&
        [...element.childNodes].some(
          (child) => child.nodeType === Node.TEXT_NODE && sensitive.test(child.textContent ?? ""),
        )
      )
        return false;
      if (element.shadowRoot && !scan(element.shadowRoot, initial)) return false;
      if (element.matches("iframe,frame")) {
        const doc = (element as HTMLIFrameElement).contentDocument;
        if (!doc || !scan(doc, initial)) return false;
      }
      if (element.matches("object,embed,fencedframe")) return false;
    }
    return true;
  }
  try {
    if (scan(document, true))
      return () => {
        try {
          return scan(document, false) && !changed && observer.takeRecords().length === 0;
        } finally {
          observer.disconnect();
        }
      };
  } catch {
    /* 无法读取的文档拒绝截图。 */
  }
  observer.disconnect();
  return null;
}

// 模态框会挂起渲染进程，甚至可能阻塞创建 CDP 会话。每次截图都需要一个独立的取消点，
// 使处理对话框的命令可以继续，迟到的字节不得交付。
const pending = new WeakMap<Page, Set<() => void>>();
export function interruptCapture(page: Page) {
  for (const cancel of pending.get(page) ?? []) cancel();
}

export async function guardedCapture(
  page: Page,
  type: "jpeg" | "png",
  valid: () => boolean,
  clip?: { x: number; y: number; width: number; height: number },
  fullPage = false,
  viewportSession?: CDPSession,
  policy: "strict" | "localPick" = "strict",
) {
  if (!valid()) return;
  const active = pending.get(page) ?? new Set<() => void>();
  pending.set(page, active);
  const controller = new AbortController();
  const { signal } = controller;
  const cancelled = new Promise<undefined>((resolve) =>
    signal.addEventListener("abort", () => resolve(undefined), { once: true }),
  );
  const cancel = () => controller.abort();
  const timer = setTimeout(cancel, 2500);
  timer.unref();
  active.add(cancel);
  try {
    const capture = inspect(
      page,
      type,
      () => !signal.aborted && valid(),
      signal,
      clip,
      fullPage,
      viewportSession,
      policy === "localPick" && type === "png" && !fullPage,
    )
      .catch(() => undefined)
      .then((bytes) => {
        if (!signal.aborted && valid()) return bytes;
        bytes?.fill(0);
      });
    return await Promise.race([capture, cancelled]);
  } finally {
    active.delete(cancel);
    clearTimeout(timer);
  }
}
async function inspect(
  page: Page,
  type: "jpeg" | "png",
  valid: () => boolean,
  signal: AbortSignal,
  clip: { x: number; y: number; width: number; height: number } | undefined,
  fullPage: boolean,
  viewportSession: CDPSession | undefined,
  localPick: boolean,
) {
  if (!valid()) return;
  const frames = page.frames().map((frame) => ({ frame, url: frame.url() }));
  const unchanged = () =>
    valid() &&
    frames.length === page.frames().length &&
    frames.every(({ frame, url }) => !frame.isDetached() && frame.url() === url);
  const session = await page.context().newCDPSession(page);
  let bytes: Buffer | undefined;
  const guards: string[] = [];
  const detach = () => {
    void session.detach().catch(() => {});
  };
  if (signal.aborted) return detach();
  signal.addEventListener("abort", detach, { once: true });
  // 封闭的 shadow root 无法安装观察器。拒绝整帧，避免把未检查的内容当成安全。
  const opaque = async () => {
    const { root } = await session.send("DOM.getDocument", { depth: -1, pierce: true });
    const visit = (node: typeof root): boolean =>
      node.shadowRootType === "closed" ||
      !!node.shadowRoots?.some(visit) ||
      !!node.children?.some(visit) ||
      (!!node.contentDocument && visit(node.contentDocument));
    return visit(root);
  };
  const finish = (objectId: string) =>
    session.send("Runtime.callFunctionOn", {
      objectId,
      functionDeclaration: "function(){return this()}",
      returnByValue: true,
    });
  try {
    const { frameTree } = await session.send("Page.getFrameTree");
    // 每个子文档都要有自己的隔离上下文。跨进程或不可读的文档不能参与合成。
    let loading = false;
    let scale = 1;
    let viewport: { width: number; height: number } | undefined;
    const pending = [frameTree];
    while (pending.length) {
      const tree = pending.pop()!;
      pending.push(...(tree.childFrames ?? []));
      const { executionContextId } = await session.send("Page.createIsolatedWorld", {
        frameId: tree.frame.id,
        worldName: "areal-mode-b-capture",
      });
      if (tree === frameTree) {
        const ready = await session.send("Runtime.evaluate", {
          expression: "[document.readyState,devicePixelRatio,innerWidth,innerHeight]",
          contextId: executionContextId,
          returnByValue: true,
        });
        const [state, dpr, width, height] = ready.result.value as [string, number, number, number];
        if (
          !(width >= 1 && height >= 1 && width <= 1920 && height <= 1080 && dpr >= 0.5 && dpr <= 4)
        )
          return;
        if (!["interactive", "complete"].includes(state)) return;
        viewport = { width, height };
        scale = 1 / dpr;
        loading = state === "interactive";
      }
      const { result } = await session.send("Runtime.evaluate", {
        expression: `(${startGuard.toString()})(${localPick})`,
        contextId: executionContextId,
      });
      if (result.type !== "function" || !result.objectId) return;
      guards.push(result.objectId);
    }
    if (guards.length !== frames.length) return;
    if ((await opaque()) || !unchanged()) return;
    // 已提交但仍有资源未完成时，Playwright 等待字体可能永远不收敛。沿用同一隔离检查和时限。
    if (fullPage || clip) {
      const { cssContentSize: size, cssVisualViewport: v } =
        await session.send("Page.getLayoutMetrics");
      if (
        fullPage &&
        (size.width > 4096 || size.height > 8192 || size.width * size.height > 8388608 || loading)
      )
        return;
      if (
        clip &&
        (!Object.values(clip).every(Number.isFinite) ||
          clip.x < 0 ||
          clip.y < 0 ||
          clip.width <= 0 ||
          clip.height <= 0 ||
          clip.x + clip.width > v.clientWidth ||
          clip.y + clip.height > v.clientHeight)
      )
        return;
    }
    if (loading || (!fullPage && scale !== 1)) {
      const { cssVisualViewport: v } = await session.send("Page.getLayoutMetrics");
      // clientWidth 不含非覆盖式滚动条，整帧必须与输入坐标所用的 CSS 视口一致。
      if (!viewport) return;
      const rect = clip ?? { x: 0, y: 0, ...viewport };
      if (!(scale >= 0.25 && scale <= 2) || !unchanged()) return;
      // 有设备模拟时必须在设置 DPR 的原会话中截图，另一个会话退出会重置设备参数。
      const result = await (viewportSession ?? session).send("Page.captureScreenshot", {
        format: type,
        ...(type === "jpeg" ? { quality: 70 } : {}),
        captureBeyondViewport: false,
        clip: { ...rect, x: rect.x + v.pageX, y: rect.y + v.pageY, scale },
      });
      bytes = Buffer.from(result.data, "base64");
    } else
      bytes = await page.screenshot({
        type,
        scale: "css",
        // Playwright 默认隐藏光标会改写输入框的 style，触发本次截图的 DOM 变更保护。
        caret: localPick ? "initial" : "hide",
        fullPage,
        timeout: 2000,
        clip,
        ...(type === "jpeg" ? { quality: 70 } : {}),
      });
    if (await opaque()) return;
    while (guards.length) {
      const after = await finish(guards.pop()!);
      if (after.result.value !== true) return;
    }
    if (!unchanged()) return;
    const output = bytes;
    bytes = undefined;
    return output;
  } catch {
    return;
  } finally {
    bytes?.fill(0);
    await Promise.allSettled(guards.map(finish));
    await session.detach().catch(() => {});
    signal.removeEventListener("abort", detach);
  }
}
