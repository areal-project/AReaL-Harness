// @ts-check
"use strict";
const { realpath, stat, open, rename, unlink } = require("node:fs/promises");
const { createWriteStream, constants } = require("node:fs");
const { pipeline } = require("node:stream/promises");
const { randomUUID } = require("node:crypto");
const { join, resolve, sep, basename, dirname } = require("node:path");
const childProcess = require("node:child_process");
const { modelRecord } = require("@areal/workbench/core-model-contract");
// 对话里内联显示工作区图片：只按文件头识别常见位图，SVG 等可执行格式只给文件卡。
const MAX_PDF_BYTES = 20 * 1024 * 1024;
const MAX_INLINE_IMAGE_BYTES = 20 * 1024 * 1024;
/** @param {Buffer} bytes */
function imageMimeType(bytes) {
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])))
    return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  const head = bytes.subarray(0, 6).toString("latin1");
  if (head === "GIF87a" || head === "GIF89a") return "image/gif";
  if (
    bytes.subarray(0, 4).toString("latin1") === "RIFF" &&
    bytes.subarray(8, 12).toString("latin1") === "WEBP"
  )
    return "image/webp";
  return undefined;
}
const editors = [
  { id: "zed", label: "Zed", bundle: "Zed.app" },
  { id: "vscode", label: "Visual Studio Code", bundle: "Visual Studio Code.app" },
  { id: "cursor", label: "Cursor", bundle: "Cursor.app" },
];

/** @param {Pick<InstanceType<typeof import("./service-client.cjs").SharedCoreBackend>,"snapshot"|"nativeBrowserWorkspace">} backend @param {Record<string,unknown>} request @returns {import("@areal/workbench/desktop-contract/shared").ServiceProject} */
function fileWorkspace(backend, request) {
  const native = backend.nativeBrowserWorkspace?.(request);
  if (native) return native;
  /** @type {import("@areal/workbench/desktop-contract/shared").ServiceProject|undefined} */
  const project = backend.snapshot().projects.find((value) => value.id === request.projectId);
  if (!project) throw new Error("未知工作区");
  if (request.threadId === undefined) return project;
  if (typeof request.threadId !== "string" || !request.threadId) throw new Error("无效会话身份");
  const thread =
    project.state?.threads?.[request.threadId] ??
    (Array.isArray(project.summaries)
      ? project.summaries.filter(modelRecord).find((value) => value.id === request.threadId)
      : undefined);
  if (!modelRecord(thread)) throw new Error("会话工作目录尚未确认，请先打开会话");
  if (thread.cloud) {
    if (request.operation === "readPdf") throw new Error("云端 PDF 不能通过本地文件路径读取");
    if (request.operation === "openHtml" || request.operation === "openDocument")
      throw new Error("云端 HTML 不能通过本地文件路径打开");
  }
  if (!thread.worktree) return project;
  if (
    !modelRecord(thread.worktree) ||
    thread.worktree.state !== "ready" ||
    typeof thread.worktree.directory !== "string"
  )
    throw new Error("工作树绑定尚未确认");
  return {
    ...project,
    root: thread.worktree.directory,
    executionProjectId: thread.executionProjectId,
  };
}

/** @param {{backend:Pick<InstanceType<typeof import("./service-client.cjs").SharedCoreBackend>,"snapshot"|"nativeBrowserWorkspace"|"ensureBrowserThread">,shell:Pick<typeof import("electron").shell,"showItemInFolder"|"openPath">,home:string,authorize:()=>void,openHtml:(request:{projectId:string,threadId:string,path:string,workspacePath:string,valid:()=>boolean})=>Promise<{pageId:string,url:string,dispatch:string}>,chooseSave:(options:import("electron").SaveDialogOptions)=>Promise<import("electron").SaveDialogReturnValue>}} options @param {unknown} request */
async function fileOpen({ backend, shell, home, authorize, chooseSave, openHtml }, request) {
  if (!modelRecord(request)) throw new Error("无效文件打开请求");
  /** @type {Array<{id:string,label:string,application?:string}>} */
  const targets = [{ id: "system", label: "系统默认应用" }];
  if (process.platform === "darwin") {
    targets.push({ id: "finder", label: "Finder" });
    for (const editor of editors) {
      for (const base of ["/Applications", join(home, "Applications")]) {
        const path = join(base, editor.bundle);
        try {
          if ((await stat(path)).isDirectory()) {
            targets.push({ id: editor.id, label: editor.label, application: path });
            break;
          }
        } catch (error) {
          if (!modelRecord(error) || error.code !== "ENOENT") throw error;
        }
      }
    }
  }
  const preferred = backend.snapshot().library.settings.fileOpenTarget ?? "system";
  if (request.operation === "targets")
    return {
      targets: targets.map(({ id, label }) => ({ id, label })),
      preferred,
      preferredLabel:
        targets.find((t) => t.id === preferred)?.label ??
        `${editors.find((t) => t.id === preferred)?.label ?? preferred}（不可用）`,
    };
  if (
    typeof request.operation !== "string" ||
    !["open", "openHtml", "reveal", "saveAs", "readImage", "readPdf"].includes(request.operation) ||
    typeof request.projectId !== "string" ||
    typeof request.path !== "string" ||
    !request.path ||
    request.path.length > 4096 ||
    request.path.includes("\0") ||
    (request.operation === "open" &&
      request.target !== undefined &&
      typeof request.target !== "string") ||
    (request.operation === "openHtml" &&
      (typeof request.threadId !== "string" || !request.threadId || /^[\\/]{2}/.test(request.path)))
  )
    throw new Error("无效文件打开请求");
  // 聊天中的 HTML 链接可在首次打开浏览器前触发，需先向原 Host 确认会话归属。
  if (request.operation === "openHtml" && typeof request.threadId === "string") {
    const before = fileWorkspace(backend, request);
    await backend.ensureBrowserThread(request.projectId, request.threadId);
    if (before.root !== fileWorkspace(backend, request).root)
      throw new Error("会话工作目录已变化，请重新打开");
  }
  const project = fileWorkspace(backend, request);
  const requestedPath =
    request.operation === "openHtml" && process.platform === "win32"
      ? request.path.replace(/^\/(?=[a-z]:[\\/])/i, "")
      : request.path;
  const root = await realpath(project.root),
    path = await realpath(resolve(root, requestedPath));
  if (request.operation === "openHtml") {
    if (!/\.html?$/i.test(request.path) || !/\.html?$/i.test(path) || !(await stat(path)).isFile())
      throw new Error("仅支持普通 HTML 文件");
    const current = fileWorkspace(backend, request);
    if (current.root !== project.root || current.executionProjectId !== project.executionProjectId)
      throw new Error("会话工作目录已变化，请重新打开");
    authorize();
    await openHtml({
      projectId: /** @type {string} */ (request.projectId),
      threadId: /** @type {string} */ (request.threadId),
      path,
      workspacePath: project.root,
      valid: () => {
        authorize();
        const current = fileWorkspace(backend, request);
        return (
          current.root === project.root && current.executionProjectId === project.executionProjectId
        );
      },
    });
    return {};
  }
  if (path !== root && !path.startsWith(root + sep)) throw new Error("文件不在当前工作区内");
  const info = await stat(path);
  if (!info.isFile() && !info.isDirectory()) throw new Error("仅支持文件或目录");
  if (request.operation === "readPdf") {
    if (!info.isFile()) throw new Error("仅支持 PDF 文件");
    if (info.size > MAX_PDF_BYTES) throw new Error("PDF 超过 20 MB，请在外部应用中打开");
    const source = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const opened = await source.stat();
      if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino)
        throw new Error("PDF 文件已变化，请重新打开");
      const bytes = Buffer.alloc(Math.min(opened.size, MAX_PDF_BYTES) + 1);
      let length = 0;
      while (length < bytes.length) {
        const { bytesRead } = await source.read(bytes, length, bytes.length - length, length);
        if (!bytesRead) break;
        length += bytesRead;
      }
      if (length > MAX_PDF_BYTES) throw new Error("PDF 超过 20 MB，请在外部应用中打开");
      const current = fileWorkspace(backend, request);
      const after = await source.stat();
      if (
        current.root !== project.root ||
        current.executionProjectId !== project.executionProjectId ||
        (await realpath(resolve(root, request.path))) !== path ||
        after.size !== opened.size ||
        after.mtimeMs !== opened.mtimeMs ||
        after.ctimeMs !== opened.ctimeMs ||
        length !== opened.size
      )
        throw new Error("PDF 文件已变化，请重新打开");
      if (!bytes.subarray(0, length).subarray(0, 1024).includes(Buffer.from("%PDF-")))
        throw new Error("不是有效的 PDF 文件");
      return { mimeType: "application/pdf", bytes: new Uint8Array(bytes.subarray(0, length)) };
    } finally {
      await source.close();
    }
  }
  if (request.operation === "readImage") {
    if (!info.isFile()) throw new Error("仅支持图片文件");
    if (info.size > MAX_INLINE_IMAGE_BYTES) throw new Error("图片超过 20 MB，请在外部应用中打开");
    const source = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const bytes = await source.readFile();
      if (bytes.byteLength > MAX_INLINE_IMAGE_BYTES)
        throw new Error("图片超过 20 MB，请在外部应用中打开");
      const mimeType = imageMimeType(bytes);
      if (!mimeType) throw new Error("不是可直接显示的图片");
      return { mimeType, bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) };
    } finally {
      await source.close();
    }
  }
  if (request.operation === "saveAs") {
    if (!info.isFile()) throw new Error("仅支持另存普通文件");
    authorize();
    const source = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    /** @type {string|null|undefined} */ let temporary;
    /** @type {Array<'dev'|'ino'|'size'|'mtimeMs'|'ctimeMs'>} */
    const versionKeys = ["dev", "ino", "size", "mtimeMs", "ctimeMs"];
    /** @param {import('node:fs').Stats} value */
    const sameVersion = (value) =>
      value.isFile() && versionKeys.every((key) => value[key] === info[key]);
    try {
      if (!sameVersion(await source.stat())) throw new Error("源文件已变化，请重新另存");
      // The native chooser alone grants the destination. Pin the source inode
      // and stage the full bytes so a failed copy cannot truncate a destination.
      const result = await chooseSave({ title: "另存文件", defaultPath: basename(path) });
      if (result.canceled || !result.filePath) return { saved: false };
      authorize();
      const current = fileWorkspace(backend, request);
      if (
        current.root !== project.root ||
        current.executionProjectId !== project.executionProjectId ||
        (await realpath(resolve(root, request.path))) !== path ||
        !sameVersion(await stat(path)) ||
        !sameVersion(await source.stat())
      )
        throw new Error("源文件已变化，请重新另存");
      let destination;
      try {
        destination = await stat(result.filePath);
      } catch (error) {
        if (!modelRecord(error) || error.code !== "ENOENT") throw error;
      }
      if (destination?.dev === info.dev && destination?.ino === info.ino)
        throw new Error("另存位置不能是原文件");
      temporary = join(dirname(result.filePath), `.areal-save-${randomUUID()}.tmp`);
      await pipeline(
        source.createReadStream({ autoClose: false }),
        createWriteStream(temporary, { flags: "wx", mode: 0o600 }),
      );
      if (!sameVersion(await stat(path)) || !sameVersion(await source.stat()))
        throw new Error("源文件已变化，请重新另存");
      authorize();
      await rename(temporary, result.filePath);
      temporary = null;
      return { saved: true };
    } catch (error) {
      if (modelRecord(error) && typeof error.code === "string") {
        const message = ["EISDIR", "ENOTDIR"].includes(error.code)
          ? "请选择文件位置，不能覆盖目录"
          : ["EACCES", "EPERM"].includes(error.code)
            ? "所选位置不可写，请重新选择另存位置"
            : error.code === "ENOENT"
              ? "源文件或另存位置已不存在，请重新选择"
              : "无法另存文件，请检查所选位置后重试";
        throw new Error(message);
      }
      throw error;
    } finally {
      if (temporary) await unlink(temporary).catch(() => {});
      await source.close();
    }
  }
  if (request.operation === "reveal") {
    authorize();
    shell.showItemInFolder(path);
    return {};
  }
  const target = targets.find((t) => t.id === (request.target ?? preferred));
  if (!target)
    throw new Error(
      request.target === undefined
        ? "默认打开应用已不可用，请在设置中重新选择"
        : "所选打开应用不可用，请重新选择",
    );
  authorize();
  if (target.id === "finder") {
    shell.showItemInFolder(path);
    return {};
  }
  if (target.id === "system") {
    const error = await shell.openPath(path);
    if (error) throw new Error(error);
    return {};
  }
  const application = target.application;
  if (!application) throw new Error("所选打开应用不可用，请重新选择");
  await new Promise((done, reject) => {
    childProcess.execFile("/usr/bin/open", ["-a", application, path], { timeout: 15000 }, (error) =>
      error ? reject(error) : done(undefined),
    );
  });
  return {};
}
module.exports = { fileOpen, fileWorkspace };
