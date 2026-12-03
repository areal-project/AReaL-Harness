// @ts-check
"use strict";

const { WorkspaceNetworkPolicy } = require("./browser-network.cjs");
const PARTITION = "persist:areal-embedded-browser";
/** @typedef {{controlEndpoints:()=>string[],quiesce:()=>Promise<void>}} ProfileHost */
/** @typedef {{contents:import('electron').WebContents,current:()=>boolean,devToolsContents?:()=>import('electron').WebContents|null|undefined,id?:number}} RegisteredContents */
/** @typedef {RegisteredContents & {kind:'page',documentRequest?:(details:import('./browser-network.cjs').NetworkRequest)=>import('./preview-native/documents.cjs').DocumentRequestDecision|null,download:(event:Electron.Event,item:import('electron').DownloadItem,source:import('electron').WebContents)=>void}} RegisteredPage */
/** @typedef {RegisteredContents & {kind:'importer'}} RegisteredImporter */
/** @typedef {(options:Omit<import('@areal/browser-data').ChromeBrowserDataImportOptions,'logger'>)=>Promise<import('@areal/browser-data').ChromeBrowserDataImportResult>} ChromeImporter */

class SharedBrowserProfile {
  constructor() {
    /** @type {Map<symbol, ProfileHost>} */
    this.hostRegistrations = new Map();
    /** @type {Set<ProfileHost>} */
    this.hosts = new Set();
    /** @type {Set<()=>string[]>} */
    this.endpointProviders = new Set();
    /** @type {Map<number,RegisteredPage|RegisteredImporter>} */
    this.contents = new Map();
    /** @type {import("electron").Session|null} */
    this.targetSession = null;
    /** @type {{operation:string}|null} */
    this.operation = null;
    this.policy = new WorkspaceNetworkPolicy(
      () => [...this.endpointProviders].flatMap((provider) => provider()),
      (id) =>
        [...this.contents.values()].some(
          (record) => record.current() && record.devToolsContents?.()?.id === id,
        ),
      (details) => this.permitsRequest(details),
      (details) => {
        const record =
          details.webContentsId === undefined
            ? undefined
            : this.contents.get(details.webContentsId);
        return record?.kind === "page" && record.current()
          ? (record.documentRequest?.(details) ?? null)
          : null;
      },
    );
  }
  status() {
    return { persistent: true, shared: true, busy: this.operation !== null };
  }
  assertAvailable() {
    if (this.operation)
      throw Object.assign(new Error("browser_profile_busy"), { code: "browser_profile_busy" });
  }
  get partition() {
    return PARTITION;
  }
  get session() {
    if (!this.targetSession) {
      const session = require("electron").session.fromPartition(PARTITION);
      this.policy.install(session);
      session.setPermissionRequestHandler((_contents, _permission, respond) => respond(false));
      session.setPermissionCheckHandler(() => false);
      session.on("will-download", (event, item, source) => {
        const record = source && this.contents.get(source.id);
        if (this.operation || !record || record.kind !== "page" || !record.current()) {
          event.preventDefault();
          return;
        }
        record.download(event, item, source);
      });
      this.targetSession = session;
    }
    return this.targetSession;
  }
  /** @param {boolean} blocked */
  setExternalNetworkBlocked(blocked) {
    this.policy.setExternalNetworkBlocked(blocked);
  }
  /** @param {ProfileHost} host */
  registerHost(host) {
    // 每次注册绑定独立令牌；旧关闭代际的延迟注销绝不能删掉后续重开窗口的新注册。
    const token = Symbol("profile-host");
    this.hostRegistrations.set(token, host);
    this.rebuildHostRegistry();
    return () => {
      if (!this.hostRegistrations.delete(token)) return false;
      this.rebuildHostRegistry();
      return true;
    };
  }
  rebuildHostRegistry() {
    this.hosts.clear();
    this.endpointProviders.clear();
    for (const host of this.hostRegistrations.values()) {
      this.hosts.add(host);
      this.endpointProviders.add(host.controlEndpoints);
    }
  }
  /** @param {Omit<RegisteredPage,"kind">} record */
  registerPage(record) {
    this.assertAvailable();
    return this.register({ ...record, kind: "page" });
  }
  /** @param {RegisteredPage|RegisteredImporter} record */
  register(record) {
    if (
      record.contents.isDestroyed() ||
      record.contents.session !== this.session ||
      this.contents.has(record.contents.id)
    )
      throw new Error("browser_profile_contents_invalid");
    const id = record.contents.id;
    record.id = id;
    this.contents.set(id, record);
    const unregister = () => {
      if (this.contents.get(id) === record) this.contents.delete(id);
      this.policy.revokeFrameGrant(id);
      record.contents.removeListener("destroyed", unregister);
    };
    record.contents.once("destroyed", unregister);
    return unregister;
  }
  /** @param {import("./browser-network.cjs").NetworkRequest} details */
  permitsRequest(details) {
    const id = details.webContentsId;
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) return !this.operation;
    const record = this.contents.get(id);
    if (record) return record.current() && (!this.operation || record.kind === "importer");
    return (
      !this.operation &&
      [...this.contents.values()].some(
        (item) => item.current() && item.devToolsContents?.()?.id === id,
      )
    );
  }
  async flush() {
    if (!this.targetSession) return;
    this.targetSession.flushStorageData();
    await this.targetSession.cookies.flushStore();
  }
  /** @param {string} operation @param {{importChrome?:ChromeImporter}} options */
  async browserData(operation, { importChrome } = {}) {
    if (operation === "status") return this.status();
    if (!["clearCache", "clearAll", "importChrome"].includes(operation))
      throw new Error("browser_profile_operation_invalid");
    this.assertAvailable();
    if (operation === "importChrome" && typeof importChrome !== "function")
      throw new Error("browser_import_unavailable");
    const importer = operation === "importChrome" ? importChrome : undefined;
    const active = { operation };
    this.operation = active;
    /** @type {Set<RegisteredImporter>} */
    const importers = new Set();
    try {
      const closed = await Promise.allSettled([...this.hosts].map((host) => host.quiesce()));
      if (closed.some((result) => result.status === "rejected"))
        throw new Error("browser_profile_close_failed");
      const targetSession = this.session;
      await targetSession.closeAllConnections();
      /** @type {{success:true}|import("@areal/browser-data").ChromeBrowserDataImportResult} */
      let result = { success: true };
      if (importer) {
        /** @param {import("electron").WebContents} contents */
        const registerWebContents = (contents) => {
          if (this.operation !== active) throw new Error("browser_import_inactive");
          contents.setWindowOpenHandler(() => ({ action: "deny" }));
          /** @type {RegisteredImporter} */
          const record = {
            kind: "importer",
            contents,
            current: () => this.operation === active && !contents.isDestroyed(),
          };
          const unregister = this.register(record);
          importers.add(record);
          return unregister;
        };
        result = await importer({ targetSession, registerWebContents });
      } else {
        await targetSession.clearCache();
        if (operation === "clearAll") {
          await targetSession.clearStorageData();
          await targetSession.clearAuthCache();
        } else
          await targetSession.clearStorageData({
            storages: ["shadercache", "serviceworkers", "cachestorage"],
          });
      }
      await this.flush();
      return result;
    } finally {
      try {
        await Promise.all(
          [...importers].map((record) => {
            if (record.contents.isDestroyed()) return;
            return new Promise((resolve) => {
              // 5 秒兜底超时，防止临时 importer WebContents 未触发 destroyed 永久锁死 browser_profile_busy。
              const timer = setTimeout(() => {
                record.contents.removeListener("destroyed", done);
                resolve(undefined);
              }, 5_000);
              const done = () => {
                clearTimeout(timer);
                resolve(undefined);
              };
              record.contents.once("destroyed", done);
              record.contents.close({ waitForBeforeUnload: false });
            });
          }),
        );
      } finally {
        this.operation = null;
      }
    }
  }
}

const sharedBrowserProfile = new SharedBrowserProfile();
module.exports = { SharedBrowserProfile, sharedBrowserProfile, PARTITION };
