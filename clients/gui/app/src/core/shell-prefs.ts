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

// 只有缺少缓存时使用冷启动默认值，损坏的代理策略须进入修复流程。
export function readShellPreferences(profile: string) {
  let fd: number;
  try {
    fd = openSync(
      join(profile, filename),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return { ...defaultMainOsSettings, hardwareAcceleration: true };
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.size > limit ||
      stat.uid !== process.getuid?.() ||
      (stat.mode & 0o077) !== 0
    )
      throw new Error("Unsafe shell preferences");
    const data = Buffer.alloc(stat.size + 1);
    if (readSync(fd, data, 0, data.length, 0) !== stat.size)
      throw new Error("Shell preferences changed");
    const raw: unknown = JSON.parse(data.toString("utf8", 0, stat.size));
    if (
      raw &&
      typeof raw === "object" &&
      "hardwareAcceleration" in raw &&
      typeof raw.hardwareAcceleration === "boolean" &&
      "networkSettings" in raw
    ) {
      const settings = readMainOsSettings(raw.networkSettings);
      if (settings) return { ...settings, hardwareAcceleration: raw.hardwareAcceleration };
    }
    throw new Error("Invalid shell preferences");
  } finally {
    closeSync(fd);
  }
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
