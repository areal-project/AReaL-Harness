import * as fs from "node:fs";
import { dirname, join } from "node:path";

const blocked = (message: string) =>
  Object.assign(new Error(message), { code: "LIFECYCLE_BLOCKED" });

// 所有用户共享同一内核目录身份，别名、配置目录和 HOME 均不参与键。
// 原生替换产生新的目录身份。旧包的未知交接即使进程退出也不能自动重试。
function installIdentity(executable: string) {
  const actual = fs.realpathSync.native(executable);
  const boundary = actual.lastIndexOf(".app/Contents/");
  if (boundary < 0) throw blocked("无法核对安装包身份。");
  const bundle = actual.slice(0, boundary + 4);
  const { dev, ino, uid } = fs.statSync(bundle, { bigint: true });
  return { path: join("/var/tmp", `areal-install-${dev}-${ino}.fence`), uid };
}
export function installMarker(executable: string) {
  return installIdentity(executable).path;
}
export function admitPackageLaunch(executable: string) {
  const { path, uid } = installIdentity(executable);
  const trusted = (entry: fs.BigIntStats) =>
    entry.isFile() && [0n, uid, BigInt(process.geteuid?.() ?? -1)].includes(entry.uid);
  const entry = fs.lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!entry || !trusted(entry)) return;
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  let fd;
  try {
    fd = fs.openSync(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    if (!trusted(fs.fstatSync(fd, { bigint: true }))) return;
  } catch (error) {
    // 其他用户的有效围栏可能为 0600，不能因不可读而放行。
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  throw blocked("安装交接尚未确认。请核查原生安装结果或重新安装。");
}
function syncParent(path: string) {
  const parent = fs.openSync(dirname(path), "r");
  try {
    fs.fsyncSync(parent);
  } finally {
    fs.closeSync(parent);
  }
}
export function acquireInstallFence(executable: string, version: string) {
  const path = installMarker(executable);
  let fd: number;
  try {
    const { O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW } = fs.constants;
    fd = fs.openSync(path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600);
  } catch {
    throw blocked("此安装包已有安装交接，无法重复安装。");
  }
  const identity = fs.fstatSync(fd, { bigint: true });
  function removeOwned() {
    const current = fs.lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (current?.dev === identity.dev && current.ino === identity.ino) {
      fs.unlinkSync(path);
      syncParent(path);
    }
  }
  function check() {
    const current = fs.lstatSync(path, { bigint: true });
    if (
      current.dev !== identity.dev ||
      current.ino !== identity.ino ||
      installMarker(executable) !== path
    )
      throw blocked("安装包或安装锁已变化。");
  }
  function record(phase: string) {
    check();
    const time = Date.now();
    fs.writeFileSync(
      fd,
      JSON.stringify({ phase, version, time, unknownAfter: time + 150000 }) + "\n",
    );
    fs.fsyncSync(fd);
  }
  try {
    record("acquired");
    syncParent(path);
  } catch (error) {
    try {
      removeOwned();
    } finally {
      fs.closeSync(fd);
    }
    throw error;
  }
  let submitted = false;
  let closed = false;
  return {
    check,
    submit() {
      record("submitted");
      submitted = true;
    },
    takeover() {
      if (!closed) record("nativeTakeover");
    },
    fail() {
      if (closed) return;
      closed = true;
      try {
        if (submitted) record("unknown");
        else removeOwned();
      } finally {
        fs.closeSync(fd);
      }
    },
  };
}
