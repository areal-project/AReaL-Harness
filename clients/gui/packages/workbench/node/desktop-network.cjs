// @ts-check
"use strict";
const { openSync, fstatSync, readSync, closeSync, constants, existsSync } = require("node:fs");
const { mkdir, mkdtemp, writeFile } = require("node:fs/promises");
const { isAbsolute, join } = require("node:path");
const { tmpdir } = require("node:os");
const { X509Certificate, createHash, webcrypto } = require("node:crypto");
const { isIP } = require("node:net");
const tls = require("node:tls");
const { systemProxyEnvironment } = require("./system-proxy.cjs");

const MAX_CA_BYTES = 1024 * 1024;
const LOOPBACK_BYPASS = ["localhost", ".localhost", "127.0.0.0/8", "::1"];
const SUPPORTED_CRITICAL_EXTENSIONS = new Set(["2.5.29.15", "2.5.29.17", "2.5.29.19", "2.5.29.37"]);
const CA_FILE_ENV = [
  "SSL_CERT_FILE",
  "NODE_EXTRA_CA_CERTS",
  "REQUESTS_CA_BUNDLE",
  "CURL_CA_BUNDLE",
  "GIT_SSL_CAINFO",
];
const PEM_CERTIFICATE = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g;

function desktopTlsOptions() {
  const bundledCa = join(__dirname, "../assets/relay-ca.pem");
  const roots = existsSync(bundledCa) ? readCaBundle(bundledCa).map((cert) => cert.toString()) : [];
  // 显式 ca 会替换 Node 默认根；同时保留公共根、启动时额外 CA 和系统信任根。
  return {
    ca: [
      ...new Set([
        ...tls.getCACertificates("default"),
        ...tls.getCACertificates("system"),
        ...roots,
      ]),
    ],
    rejectUnauthorized: true,
  };
}

/** @param {unknown} value @param {string} name */
function settingString(value, name, limit = 4096) {
  if (value === undefined) return "";
  if (
    typeof value !== "string" ||
    value.length > limit ||
    Array.from(value).some(
      (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
    )
  )
    throw new Error(`Invalid ${name}`);
  return value.trim();
}
/** @param {unknown} value */
function proxySetting(value) {
  const text = settingString(value, "HTTP proxy");
  if (!text || text === "direct") return text;
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new Error("HTTP proxy must be an absolute HTTP(S) URL");
  }
  if (
    !["http:", "https:"].includes(url.protocol) ||
    !url.hostname ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  )
    throw new Error(
      "HTTP proxy requires an HTTP(S) host and port without credentials, path or query",
    );
  return url.origin;
}
/** @param {unknown} value */
function bypassSetting(value) {
  const text = settingString(value, "proxy bypass");
  return [
    ...new Set(
      text
        .split(/[;,\s]+/)
        .filter(Boolean)
        .map((raw) => {
          const entry = raw
            .toLowerCase()
            .replace(/^\*\./, ".")
            .replace(/^\[([^\]]+)\]$/, "$1");
          if (entry === "*" || isIP(entry)) return entry;
          if (entry.includes("/")) {
            const [address, bits, extra] = entry.split("/");
            const version = isIP(address);
            if (
              !extra &&
              version &&
              /^\d+$/.test(bits) &&
              Number(bits) <= (version === 6 ? 128 : 32)
            )
              return `${address}/${Number(bits)}`;
          } else if (
            /^\.?[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.?$/.test(
              entry,
            ) &&
            entry.length <= 253
          )
            return entry.replace(/\.$/, "");
          throw new Error(
            "Proxy bypass supports hosts, domains, IP addresses and CIDR ranges without ports",
          );
        }),
    ),
  ].join(",");
}
/** @param {string} path */
function readCaBundle(path, requireSelfSigned = true) {
  if (!isAbsolute(path)) throw new Error("CA certificate must be an absolute PEM file path");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  let text;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_CA_BYTES)
      throw new Error("CA certificate must be a regular PEM file no larger than 1 MiB");
    const buffer = Buffer.alloc(MAX_CA_BYTES + 1);
    const count = readSync(fd, buffer, 0, buffer.length, 0);
    if (count > MAX_CA_BYTES) throw new Error("CA certificate exceeds 1 MiB");
    text = buffer.subarray(0, count).toString("utf8");
  } finally {
    closeSync(fd);
  }
  const blocks = text.match(PEM_CERTIFICATE) ?? [];
  if (
    !blocks.length ||
    blocks.length > (requireSelfSigned ? 128 : 1024) ||
    (requireSelfSigned && text.replace(PEM_CERTIFICATE, "").trim())
  )
    throw new Error("CA certificate must contain only PEM certificates");
  const roots = blocks.map((pem) => new X509Certificate(pem));
  if (
    requireSelfSigned &&
    roots.some((cert) => !cert.ca || !cert.checkIssued(cert) || !cert.verify(cert.publicKey))
  )
    throw new Error("CA bundle must contain self-signed certificate authorities");
  return roots;
}
/** @param {string} key @param {unknown} value */
function normalizeNetworkSetting(key, value) {
  if (key === "httpProxy") return proxySetting(value);
  if (key === "httpProxyNoProxy") return bypassSetting(value);
  if (key === "httpProxyCaCertPath") {
    const path = settingString(value, "CA certificate path");
    if (path) readCaBundle(path);
    return path;
  }
  throw new Error("Unknown network setting");
}
/** @typedef {{httpProxy?:unknown,httpProxyNoProxy?:unknown,httpProxyCaCertPath?:unknown}} DesktopNetworkSettings */
/** @param {DesktopNetworkSettings} [settings] @param {NodeJS.ProcessEnv} [source]
 * @param {{platform?:NodeJS.Platform,run?:Parameters<typeof systemProxyEnvironment>[2],caBundleDirectory?:string}} [options] */
async function resolveDesktopNetwork(settings = {}, source = process.env, options = {}) {
  const configured = proxySetting(settings.httpProxy);
  const direct = configured === "direct";
  const proxy = direct ? "" : configured;
  const bypass = bypassSetting(settings.httpProxyNoProxy);
  const caPath = normalizeNetworkSetting("httpProxyCaCertPath", settings.httpProxyCaCertPath);
  /** @type {NodeJS.ProcessEnv} */
  const env = configured
    ? Object.fromEntries(
        ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"].map(
          (key) => [key, proxy],
        ),
      )
    : await systemProxyEnvironment(source, options.platform, options.run);
  if (direct || proxy) env.AREAL_CHATGPT_SYSTEM_PROXY = direct ? "DIRECT" : proxy;
  env.NO_PROXY = env.no_proxy = [
    ...new Set([env.NO_PROXY, bypass, ...LOOPBACK_BYPASS].filter(Boolean)),
  ].join(",");
  for (const key of [...CA_FILE_ENV, "SSL_CERT_DIR"]) if (source[key]) env[key] = source[key];
  if (caPath) {
    const roots = readCaBundle(caPath).map((cert) => cert.toString());
    for (const inherited of new Set(
      CA_FILE_ENV.map((key) => source[key]).filter((value) => typeof value === "string"),
    ))
      roots.push(...readCaBundle(inherited, false).map((cert) => cert.toString()));
    const combined = [
      ...new Set([
        ...tls.getCACertificates("default"),
        ...tls.getCACertificates("system"),
        ...roots,
      ]),
    ].join("\n");
    const directory =
      options.caBundleDirectory ?? (await mkdtemp(join(tmpdir(), "areal-network-ca-")));
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const path = join(directory, `${createHash("sha256").update(combined).digest("hex")}.pem`);
    try {
      await writeFile(path, combined, { mode: 0o600, flag: "wx" });
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "EEXIST") throw error;
    }
    env.SSL_CERT_FILE = path;
    env.NODE_EXTRA_CA_CERTS = path;
    env.REQUESTS_CA_BUNDLE = env.CURL_CA_BUNDLE = env.GIT_SSL_CAINFO = path;
  }
  return env;
}

/** @param {import("electron").Request} request @param {X509Certificate[]} roots */
async function verifyAdditionalCertificate(request, roots) {
  const { Certificate, CertificateChainValidationEngine, CryptoEngine } = require("pkijs");
  const chain = [],
    seen = new Set();
  for (let current = request.certificate; current; current = current.issuerCert) {
    if (typeof current.data !== "string" || current.data.length > 64 * 1024) return false;
    const cert = new X509Certificate(current.data);
    if (seen.has(cert.fingerprint256)) break;
    if (chain.length === 8) return false;
    seen.add(cert.fingerprint256);
    chain.push(cert);
  }
  if (!chain.length || chain[0].ca) return false;
  const host = request.hostname.replace(/^\[|\]$/g, "");
  if (!(isIP(host) ? chain[0].checkIP(host) : chain[0].checkHost(host, { subject: "never" })))
    return false;
  const parsed = chain.map((cert) => Certificate.fromBER(cert.raw));
  const trustedCerts = roots.map((cert) => Certificate.fromBER(cert.raw));
  const engine = new CertificateChainValidationEngine({ certs: parsed.reverse(), trustedCerts });
  const crypto = new CryptoEngine({
    name: "NodeWebCrypto",
    crypto: /** @type {Crypto} */ (webcrypto),
  });
  const result = await engine.verify({}, crypto);
  if (!result.result) return false;
  for (const [index, cert] of engine.certs.entries()) {
    for (const extension of cert.extensions ?? []) {
      if (
        extension.parsedValue?.parsingError !== undefined ||
        (extension.critical &&
          (!SUPPORTED_CRITICAL_EXTENSIONS.has(extension.extnID) || !extension.parsedValue))
      )
        return false;
      if (
        extension.extnID === "2.5.29.37" &&
        !extension.parsedValue.keyPurposes.some(
          /** @param {string} oid */ (oid) => ["1.3.6.1.5.5.7.3.1", "2.5.29.37.0"].includes(oid),
        )
      )
        return false;
      if (
        extension.extnID === "2.5.29.19" &&
        extension.parsedValue.pathLenConstraint !== undefined &&
        Math.max(0, index - 1) > extension.parsedValue.pathLenConstraint
      )
        return false;
      if (
        index === 0 &&
        extension.extnID === "2.5.29.15" &&
        !(extension.parsedValue.valueBlock.valueHexView[0] & 0xa0)
      )
        return false;
    }
  }
  return true;
}
/** @param {import('electron').Session} session @param {DesktopNetworkSettings} [settings]
 * @param {ManagedNetworkSession["options"]} [options] */
async function applyDesktopSessionNetworkPolicy(
  session,
  settings = {},
  { fallbackProxyMode = "system", sessionForTrust } = {},
) {
  const configured = proxySetting(settings.httpProxy);
  const direct = configured === "direct";
  const proxy = direct ? "" : configured;
  const bypass = bypassSetting(settings.httpProxyNoProxy);
  const caPath = normalizeNetworkSetting("httpProxyCaCertPath", settings.httpProxyCaCertPath);
  const roots = caPath ? readCaBundle(caPath) : [];
  if (sessionForTrust) {
    const next = sessionForTrust(
      roots
        .map((cert) => cert.fingerprint256)
        .sort()
        .join(","),
    );
    if (next !== session) {
      // 旧分区已被协调器阻断。新分区必须在首次异步等待前同步收紧，直到全组成功。
      setSessionExternalBlocked(next, true);
      await session.closeAllConnections();
      session = next;
    }
  }
  if (proxy) {
    const entries = [...new Set([...bypass.split(",").filter(Boolean), ...LOOPBACK_BYPASS])];
    const chromiumBypass = entries.flatMap((entry) => {
      if (entry === "*" || entry.includes("/") || isIP(entry))
        return [isIP(entry) === 6 ? `[${entry}]` : entry];
      const domain = entry.replace(/^\./, "");
      return [domain, `*.${domain}`];
    });
    await session.setProxy({
      mode: "fixed_servers",
      proxyRules: proxy,
      proxyBypassRules: chromiumBypass.join(","),
    });
  } else await session.setProxy({ mode: direct ? "direct" : fallbackProxyMode });
  await session.closeAllConnections();
  if (!caPath) {
    session.setCertificateVerifyProc(null);
    return;
  }
  session.setCertificateVerifyProc((request, callback) => {
    // Preserve Chromium's public roots and non-authority failures, including revocation.
    if (
      request.verificationResult !== "net::ERR_CERT_AUTHORITY_INVALID" &&
      request.errorCode !== -202
    ) {
      callback(-3);
      return;
    }
    void verifyAdditionalCertificate(request, roots).then(
      (valid) => callback(valid ? 0 : -3),
      () => callback(-3),
    );
  });
}
/** 判断 URL 是否为本地 UI 或回环控制地址（网络策略降级时仅放行此类本地连接）。 @param {unknown} rawUrl */
function isLocalSafeUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    if (["areal-ui:", "devtools:", "data:", "blob:", "about:"].includes(parsed.protocol))
      return true;
    if (["http:", "https:", "ws:", "wss:"].includes(parsed.protocol)) {
      const host = parsed.hostname.toLowerCase();
      return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * 切换单个 Electron Session 的外连阻断门禁：仅放行本地 UI 与回环控制连接。
 * @param {import('electron').Session} session
 * @param {boolean} blocked
 * @param {{onExternalBlockChange?: (blocked: boolean) => void}} [options]
 */
function setSessionExternalBlocked(session, blocked, options = {}) {
  if (typeof options.onExternalBlockChange === "function") {
    options.onExternalBlockChange(blocked);
    return;
  }
  if (session?.webRequest?.onBeforeRequest) {
    if (blocked) {
      session.webRequest.onBeforeRequest({ urls: ["<all_urls>"] }, (details, respond) => {
        respond({ cancel: !isLocalSafeUrl(details.url) });
      });
    } else {
      session.webRequest.onBeforeRequest(null);
    }
  }
}

/**
 * @typedef {{
 *   blocked: boolean;
 *   code: 'ca_cert_invalid'|'network_policy_failed'|'config_unreadable'|null;
 *   message: string|null;
 *   updatedAt: string;
 * }} DesktopNetworkPolicyStatus
 */

/**
 * @typedef {{
 *   session: import('electron').Session;
 *   options?: {
 *     sessionForTrust?: (fingerprints: string) => import("electron").Session;
 *     fallbackProxyMode?: 'direct'|'auto_detect'|'pac_script'|'fixed_servers'|'system';
 *     onExternalBlockChange?: (blocked: boolean) => void;
 *   };
 * }} ManagedNetworkSession
 */

/**
 * 统一协调全部桌面 Electron Session（defaultSession 与内嵌浏览器分区）的网络与 CA 策略：
 * - 串行执行代理与证书校验器更新，并按最新代际（generation）隔离并发刷新；
 * - 任一新策略发起前立即关闭全部 Session 外连门禁，只有最新代际在所有 Session 全部成功后才统一放行；
 * - 旧代际迟到完成绝不能重新打开已因新策略失败而关闭的外连门禁；
 * - 配置文件不可读时保持降级阻断，直到权威配置恢复或用户触发显式重试。
 * @param {() => ManagedNetworkSession[]} getSessions
 * @param {(status: DesktopNetworkPolicyStatus) => void} [onStatusChange]
 */
function createDesktopNetworkPolicyCoordinator(getSessions, onStatusChange) {
  let latestGeneration = 0;
  let queue = Promise.resolve();
  /** @type {DesktopNetworkSettings} */
  let lastSettings = {};
  /** @type {{configUnreadable?: boolean, unreadableMessage?: string}} */
  let lastMeta = {};
  /** @type {DesktopNetworkPolicyStatus} */
  let status = {
    blocked: false,
    code: null,
    message: null,
    updatedAt: new Date().toISOString(),
  };

  /** @param {DesktopNetworkPolicyStatus} next */
  function publishStatus(next) {
    status = next;
    try {
      onStatusChange?.(status);
    } catch {
      // 状态通知异常不能破坏外连门禁收敛。
    }
  }

  /** @param {boolean} blocked */
  function setAllBlocked(blocked) {
    for (const target of getSessions()) {
      setSessionExternalBlocked(target.session, blocked, target.options);
    }
  }

  async function closeAllSessionConnections() {
    for (const target of getSessions()) {
      try {
        await target.session?.closeAllConnections?.();
      } catch {
        // 忽略关闭旧连接时的次级错误，继续保持外连阻断。
      }
    }
  }

  /**
   * @param {DesktopNetworkSettings} [settings]
   * @param {{configUnreadable?: boolean, unreadableMessage?: string}} [meta]
   * @returns {Promise<{ok:true}|{ok:false,code:'ca_cert_invalid'|'network_policy_failed'|'config_unreadable',message:string,superseded?:boolean}>}
   */
  function apply(settings = {}, meta = {}) {
    const generation = ++latestGeneration;
    lastSettings = { ...settings };
    lastMeta = { ...meta };
    // 发起新代际策略前立即统一收紧全部 Session 外连，确保无半开或陈旧放行窗口。
    setAllBlocked(true);

    const run = async () => {
      if (generation !== latestGeneration) {
        setAllBlocked(true);
        return {
          ok: /** @type {const} */ (false),
          code: /** @type {const} */ ("network_policy_failed"),
          message: "superseded",
          superseded: true,
        };
      }
      if (meta.configUnreadable) {
        setAllBlocked(true);
        await closeAllSessionConnections();
        const message =
          meta.unreadableMessage || "桌面网络配置文件不可读，已阻断外部连接，请先在设置中修复。";
        if (generation === latestGeneration) {
          publishStatus({
            blocked: true,
            code: "config_unreadable",
            message,
            updatedAt: new Date().toISOString(),
          });
        }
        return {
          ok: /** @type {const} */ (false),
          code: /** @type {const} */ ("config_unreadable"),
          message,
        };
      }

      const targets = getSessions();
      try {
        for (const target of targets) {
          if (generation !== latestGeneration) {
            setAllBlocked(true);
            return {
              ok: /** @type {const} */ (false),
              code: /** @type {const} */ ("network_policy_failed"),
              message: "superseded",
              superseded: true,
            };
          }
          await applyDesktopSessionNetworkPolicy(target.session, settings, target.options);
        }
        // 所有 Session 均完成后再次核对代际，防止旧代际覆盖更新后的失败态。
        if (generation !== latestGeneration) {
          setAllBlocked(true);
          return {
            ok: /** @type {const} */ (false),
            code: /** @type {const} */ ("network_policy_failed"),
            message: "superseded",
            superseded: true,
          };
        }
        setAllBlocked(false);
        publishStatus({
          blocked: false,
          code: null,
          message: null,
          updatedAt: new Date().toISOString(),
        });
        return { ok: /** @type {const} */ (true) };
      } catch (cause) {
        setAllBlocked(true);
        await closeAllSessionConnections();
        const caConfigured =
          typeof settings?.httpProxyCaCertPath === "string" &&
          settings.httpProxyCaCertPath.trim().length > 0;
        const code = /** @type {'ca_cert_invalid'|'network_policy_failed'} */ (
          caConfigured ? "ca_cert_invalid" : "network_policy_failed"
        );
        const message = cause instanceof Error ? cause.message : String(cause);
        if (generation === latestGeneration) {
          publishStatus({
            blocked: true,
            code,
            message,
            updatedAt: new Date().toISOString(),
          });
        }
        return { ok: /** @type {const} */ (false), code, message };
      }
    };

    const resultPromise = queue.then(run, run);
    queue = resultPromise.then(
      () => undefined,
      () => undefined,
    );
    return resultPromise;
  }

  /**
   * 使用当前最新设置重新校验并应用策略（例如用户就地修复 CA 证书文件后手动重试）。
   * @param {DesktopNetworkSettings} [overrideSettings]
   */
  function retry(overrideSettings) {
    const nextSettings = overrideSettings !== undefined ? overrideSettings : lastSettings;
    const nextMeta = overrideSettings !== undefined ? {} : lastMeta;
    return apply(nextSettings, nextMeta);
  }

  function snapshot() {
    return { ...status };
  }

  return { apply, retry, snapshot };
}

/** @type {WeakMap<import('electron').Session, {coordinator: ReturnType<typeof createDesktopNetworkPolicyCoordinator>, setOptions: (next: Record<string, unknown>) => void}>} */
const singleSessionCoordinators = new WeakMap();

/**
 * 安全应用单 Session 桌面网络与 CA 策略（内部按 Session 串行化并按代际防重开）。
 * @param {import('electron').Session} session
 * @param {DesktopNetworkSettings} [settings]
 * @param {{fallbackProxyMode?:'direct'|'auto_detect'|'pac_script'|'fixed_servers'|'system', onExternalBlockChange?: (blocked: boolean) => void}} [options]
 * @returns {Promise<{ok:true}|{ok:false,code:'ca_cert_invalid'|'network_policy_failed'|'config_unreadable',message:string,superseded?:boolean}>}
 */
async function applyDesktopSessionNetworkPolicySafe(session, settings = {}, options = {}) {
  let entry = singleSessionCoordinators.get(session);
  if (!entry) {
    let currentOptions = options;
    const coordinator = createDesktopNetworkPolicyCoordinator(() => [
      { session, options: currentOptions },
    ]);
    entry = {
      coordinator,
      setOptions(next) {
        currentOptions = next;
      },
    };
    singleSessionCoordinators.set(session, entry);
  } else {
    entry.setOptions(options);
  }
  return entry.coordinator.apply(settings);
}

module.exports = {
  desktopTlsOptions,
  normalizeNetworkSetting,
  resolveDesktopNetwork,
  isLocalSafeUrl,
  createDesktopNetworkPolicyCoordinator,
  applyDesktopSessionNetworkPolicy,
  applyDesktopSessionNetworkPolicySafe,
};
