import { createHash } from "node:crypto";
import { mkdir, realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { HostClient } from "@areal/client/node";
import type { Source as GuiSource, LocalGuiSourceResult } from "@areal/client/protocol";

const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
async function canonicalSource(source: unknown): Promise<GuiSource> {
  if (!record(source)) throw new Error("GUI source is required");
  // 过渡：到 0.2.0 删。完整路径三元组仍是 Host 的来源身份。
  const paths = [source.profile, source.coreHome, source.legacyServiceHome].map((path) => {
    if (typeof path !== "string" || !isAbsolute(path))
      throw new Error("GUI homes must be absolute");
    return path;
  });
  const [profile, coreHome, legacyServiceHome] = await Promise.all(
    paths.map((path) => realpath(path)),
  );
  // 过渡：到 0.2.0 删。维持已登记来源的协议字段。
  if (new Set([profile, coreHome, legacyServiceHome]).size !== 3)
    throw new Error("GUI profile, Core home and legacy service home must be separate");
  return { profile, coreHome, legacyServiceHome };
}

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
export const requestIdFor = (value: string) => {
  const hash = digest(value);
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
};

// 桌面只登记来源并传入当前环境变量。项目投影和凭据由 Host 持有。
type SessionOptions = {
  binary?: string;
  home: string;
  source: GuiSource;
  singletonHeld: boolean;
  requireAttached?: boolean;
};

export class GuiSourceSession {
  options: SessionOptions;
  client = new HostClient();
  home: string;
  source: GuiSource;
  sourceId = "";
  environmentCredentials: Record<string, string> | undefined;
  state: LocalGuiSourceResult | null = null;
  constructor(options: SessionOptions) {
    this.options = options;
    this.home = options.home;
    this.source = options.source;
  }
  async prepareNative(
    options: Record<string, unknown> & { guiProfile?: string },
    environment: NodeJS.ProcessEnv,
  ) {
    // 附着后由 Host 持有可执行文件。Host 来自暂存运行包时不能重放应用配置的路径。
    const backendOptions: Record<string, unknown> = {
      ...options,
      applicationOwner: undefined,
    };
    if (this.options.binary) backendOptions.binary = this.options.binary;
    else delete backendOptions.binary;
    const params = { profile: options.guiProfile, options: backendOptions };
    const result = await this.client.request("backend.credentialNames", params);
    if (
      !result ||
      typeof result !== "object" ||
      !Array.isArray(result.names) ||
      result.names.some((name: unknown) => typeof name !== "string" || !name) ||
      (result.configurationError !== undefined && typeof result.configurationError !== "boolean")
    )
      throw new Error("环境凭据引用无效");
    const credentials = Object.fromEntries(
      result.names.flatMap((name: string) =>
        typeof environment[name] === "string" ? [[name, environment[name]]] : [],
      ),
    );
    this.environmentCredentials = result.configurationError ? undefined : credentials;
    return result.configurationError ? params : { ...params, environmentCredentials: credentials };
  }
  async publish() {
    for (const path of Object.values(this.source))
      await mkdir(path, { recursive: true, mode: 0o700 });
    this.source = await canonicalSource(this.source);
    if (!this.client.socket) {
      if (this.options.requireAttached)
        throw new Error("Desktop Host disconnected during registration");
      if (!this.options.binary) throw new Error("Desktop Host executable is unavailable");
      await this.client.connectOrStart(this.home, this.options.binary);
    }
    // 过渡：到 0.2.0 删。旧 Host 已支持来源查询和登记，附着不调用旧导入接口。
    if (!this.client.capabilities.includes("guiImport"))
      this.client.requireCapability("guiSourceV1");
    this.client.requireCapability("scheduledActivation");
    this.client.requireCapability("scheduledPreparation");
    let state = await this.client.sourceState(this.source);
    if (!state) {
      if (!this.options.singletonHeld)
        throw new Error("GUI source registration requires the original singleton");
      await this.client.request("gui.registerSource", {
        requestId: requestIdFor("gui.registerSource:" + JSON.stringify(this.source)),
        expectedGeneration: this.client.generation,
        source: this.source,
      });
      state = await this.client.sourceState(this.source);
    }
    if (!state) throw new Error("Host source publication is unavailable");
    this.state = state;
    this.sourceId = state.sourceId;
  }
  close() {
    this.client.close();
  }
}
