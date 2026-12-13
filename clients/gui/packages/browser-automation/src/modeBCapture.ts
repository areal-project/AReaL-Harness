import type { Page } from "playwright-core";

// 在隔离世界执行，页面脚本不能替换观察器、篡改检测结果或清除变更标记。
function startGuard(privateFields: boolean) {
  let changed = false;
  const observer = new MutationObserver(() => {
    changed = true;
  });
  const roots = new Set<Document | ShadowRoot>();
  const sensitive =
    /password|passcode|secret|token|api.?key|credit.?card|cvv|authorization|one.?time.?code|\botp\b|credential/i;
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
        privateFields &&
        element.matches("input,textarea,select,[contenteditable],[role=textbox],[role=searchbox]")
      )
        return false;
      if (element.matches("input,textarea,select")) {
        const hints = ["type", "name", "id", "placeholder", "aria-label", "autocomplete"]
          .map((key) => element.getAttribute(key))
          .join(" ");
        if (sensitive.test(hints) || /cc-|card.?number|otp|cvc|payment|key/i.test(hints))
          return false;
      }
      if (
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

export async function guardedCapture(
  page: Page,
  type: "jpeg" | "png",
  valid: () => boolean,
  clip?: { x: number; y: number; width: number; height: number },
  privateFields = false,
) {
  const frames = page.frames().map((frame) => ({ frame, url: frame.url() }));
  const unchanged = () =>
    valid() &&
    frames.length === page.frames().length &&
    frames.every(({ frame, url }) => !frame.isDetached() && frame.url() === url);
  const session = await page.context().newCDPSession(page);
  let bytes: Buffer | undefined;
  let guard: string | undefined;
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
    const { executionContextId } = await session.send("Page.createIsolatedWorld", {
      frameId: frameTree.frame.id,
      worldName: "areal-mode-b-capture",
    });
    const { result } = await session.send("Runtime.evaluate", {
      expression: `(${startGuard.toString()})(${privateFields})`,
      contextId: executionContextId,
    });
    if (result.type !== "function" || !result.objectId) return;
    guard = result.objectId;
    if ((await opaque()) || !unchanged()) return;
    bytes = await page.screenshot({
      type,
      scale: "css",
      clip,
      ...(type === "jpeg" ? { quality: 70 } : {}),
    });
    if (await opaque()) return;
    const after = await finish(guard);
    guard = undefined;
    if (after.result.value !== true || !unchanged()) return;
    const output = bytes;
    bytes = undefined;
    return output;
  } finally {
    bytes?.fill(0);
    if (guard) await finish(guard).catch(() => {});
    await session.detach().catch(() => {});
  }
}
