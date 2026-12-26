import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  openSync,
  readSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  defaultMainOsSettings,
  readMainOsSettings,
  type MainOsSettings,
} from "@areal/workbench/desktop-contract/library-media";

const filename = "electron-shell-prefs.json";
const limit = 96 * 1024;

function readPrivateJson(path: string, maxBytes: number): unknown {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.size > maxBytes ||
      stat.uid !== process.getuid?.() ||
      (stat.mode & 0o077) !== 0
    )
      throw new Error("Unsafe shell preferences");
    const data = Buffer.alloc(stat.size + 1);
    if (readSync(fd, data, 0, data.length, 0) !== stat.size)
      throw new Error("Shell preferences changed");
    return JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(data.subarray(0, stat.size)),
    );
  } finally {
    closeSync(fd);
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

// 仅在首次升级时读旧库。已有来源不可读时交给修复流程，不能绕过代理策略。
export function readShellPreferences(profile: string, hostHome?: string) {
  const raw = readPrivateJson(join(profile, filename), limit);
  if (raw !== undefined) {
    if (record(raw) && typeof raw.hardwareAcceleration === "boolean") {
      const settings = readMainOsSettings(raw.networkSettings);
      if (settings) return { ...settings, hardwareAcceleration: raw.hardwareAcceleration };
    }
    throw new Error("Invalid shell preferences");
  }
  const roots = hostHome ? [join(hostHome, "workbench", "native")] : [];
  roots.push(join(profile, "areal-core"));
  for (const root of roots) {
    const library = readPrivateJson(join(root, "library.json"), 32 * 1024 * 1024);
    if (library === undefined) continue;
    if (!record(library)) throw new Error("Invalid settings library");
    const values = library.settings === undefined ? {} : library.settings;
    if (!record(values)) throw new Error("Invalid settings library");
    const {
      hardwareAcceleration = true,
      httpProxy = "",
      httpProxyNoProxy = "",
      httpProxyCaCertPath = "",
    } = values;
    const settings = readMainOsSettings({ httpProxy, httpProxyNoProxy, httpProxyCaCertPath });
    if (!settings || typeof hardwareAcceleration !== "boolean")
      throw new Error("Invalid shell settings in library");
    writeShellPreferences(profile, settings, hardwareAcceleration);
    return { ...settings, hardwareAcceleration };
  }
  return { ...defaultMainOsSettings, hardwareAcceleration: true };
}

export function writeShellPreferences(
  profile: string,
  settings: MainOsSettings,
  hardwareAcceleration: boolean,
) {
  const { httpProxy, httpProxyNoProxy, httpProxyCaCertPath } = settings;
  const body = JSON.stringify({
    hardwareAcceleration,
    networkSettings: { httpProxy, httpProxyNoProxy, httpProxyCaCertPath },
  });
  const temp = join(profile, filename + "." + randomUUID());
  const fd = openSync(temp, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, body);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, join(profile, filename));
  } catch (error) {
    try {
      unlinkSync(temp);
    } catch {}
    throw error;
  }
}
