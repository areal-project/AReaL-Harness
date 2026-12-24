import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";

// 只接受夹具亲自启动并握手确认的子进程，不能按进程名或发现文件终止进程。
export async function hostLossQuit(
  host: ChildProcess,
  authenticatedPid: number,
  quit: () => Promise<unknown>,
) {
  assert.equal(host.pid, authenticatedPid);
  const exited = once(host, "exit");
  assert.ok(host.kill("SIGKILL"));
  assert.deepEqual(await exited, [null, "SIGKILL"]);
  const timeout = new AbortController();
  try {
    return await Promise.race([
      quit(),
      delay(4000, undefined, { signal: timeout.signal }).then(() =>
        assert.fail("Quit exceeded 4s after Host loss"),
      ),
    ]);
  } finally {
    timeout.abort();
  }
}

type Binding = { projectId: string; generation: string; lease: string };
export async function projectCoreRestart(
  read: () => Promise<Binding>,
  restart: () => Promise<void>,
  ownsLease: (lease: string) => Promise<boolean>,
) {
  const before = await read();
  assert.ok(await ownsLease(before.lease));
  await restart();
  const after = await read();
  assert.equal(after.projectId, before.projectId);
  assert.notEqual(after.generation, before.generation);
  assert.notEqual(after.lease, before.lease);
  assert.equal(await ownsLease(before.lease), false);
  assert.ok(await ownsLease(after.lease));
}

// 调用方复用同一连接池，读取完整响应。空闲超时允许重建连接，不能中断下一次读取。
export async function loopbackKeepAlive(readBody: () => Promise<string>) {
  const first = await readBody();
  assert.ok(first.length);
  await delay(10500);
  assert.equal(await readBody(), first);
}
