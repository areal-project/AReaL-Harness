import type { CDPSession, Download } from "playwright-core";

// 只有原窗口的真实瞬时用户激活才能打开系统面板。不设置 userGesture，也不指定建议文件名。
// 句柄、原子临时写入及提交均留在隔离世界，网站、Agent 与工作进程都拿不到用户路径。
async function choosePath() {
  const picker = (
    window as Window & {
      showSaveFilePicker?: () => Promise<FileSystemFileHandle>;
    }
  ).showSaveFilePicker;
  if (
    !isSecureContext ||
    !document.hasFocus() ||
    document.hidden ||
    !navigator.userActivation.isActive ||
    !picker
  )
    throw Error("FORBIDDEN");
  try {
    const handle = await picker.call(window);
    if (!document.hasFocus() || document.hidden) throw Error("FORBIDDEN");
    const writer = await handle.createWritable();
    return async (action: string, encoded: string) => {
      if (action === "abort") return writer.abort();
      if (!document.hasFocus() || document.hidden) throw Error("FORBIDDEN");
      if (action === "commit") return writer.close();
      const raw = atob(encoded);
      const data = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i++) data[i] = raw.charCodeAt(i);
      try {
        await writer.write(data);
      } finally {
        data.fill(0);
      }
    };
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") return null;
    throw error;
  }
}

export async function nativeSave(
  input: CDPSession,
  download: Download,
  signal: AbortSignal,
  verify: () => void,
) {
  let objectId: string | undefined;
  let committed = false;
  const call = async (action: string, data = "") => {
    const result = await input.send("Runtime.callFunctionOn", {
      objectId,
      functionDeclaration: "function(action,data){return this(action,data)}",
      arguments: [{ value: action }, { value: data }],
      awaitPromise: true,
      silent: true,
    });
    if (result.exceptionDetails) throw Error("FORBIDDEN");
  };
  const cancel = () => {
    void download.cancel().catch(() => {});
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const { frameTree } = await input.send("Page.getFrameTree");
    const { executionContextId } = await input.send("Page.createIsolatedWorld", {
      frameId: frameTree.frame.id,
      worldName: "areal-native-save",
    });
    verify();
    const { result, exceptionDetails } = await input.send("Runtime.evaluate", {
      contextId: executionContextId,
      expression: `(${choosePath.toString()})()`,
      awaitPromise: true,
      silent: true,
    });
    if (!exceptionDetails && result.subtype === "null") return "cancelled";
    if (exceptionDetails || result.type !== "function" || !result.objectId)
      throw Error("FORBIDDEN");
    objectId = result.objectId;
    verify();
    const stream = await download.createReadStream();
    let size = 0;
    for await (const chunk of stream) {
      verify();
      size += chunk.byteLength;
      if (size > 64 * 1024 * 1024) throw Error("LIMIT_EXCEEDED");
      await call("write", chunk.toString("base64"));
    }
    if (await download.failure()) throw Error("UNKNOWN");
    verify();
    await call("commit");
    committed = true;
    verify();
    return "completed";
  } finally {
    signal.removeEventListener("abort", cancel);
    if (objectId) {
      if (!committed) await call("abort").catch(() => {});
      await input.send("Runtime.releaseObject", { objectId }).catch(() => {});
    }
    if (!committed) await download.cancel().catch(() => {});
    await download.delete();
  }
}
