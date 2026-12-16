import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { DesktopBridge } from "@areal/workbench/desktop-contract";
import type { PlatformServices } from "../../renderer/src/services.js";

const execute = promisify(execFile);

export function readHostSnapshot(page: { evaluate<T>(read: () => Promise<T>): Promise<T> }) {
  return page.evaluate(() => {
    const observer = (
      globalThis as typeof globalThis & { [key: symbol]: Pick<PlatformServices, "snapshot"> }
    )[Symbol.for("areal.host.read")];
    return observer.snapshot();
  });
}

export function readNativeState(page: { evaluate<T>(read: () => Promise<T>): Promise<T> }) {
  return page.evaluate(() =>
    (
      window as unknown as Window & { arealDesktop: Pick<DesktopBridge, "nativeState"> }
    ).arealDesktop.nativeState(),
  );
}

// Host 投影的 instanceId 是代际；本机服务目录按 serviceId 命名。
export async function readProjectService(
  binary: string,
  env: NodeJS.ProcessEnv,
  project: { root: string; core: { serviceGeneration: string } },
) {
  assert.ok(project.core.serviceGeneration, "Expected a connected project generation");
  const { stdout } = await execute(
    binary,
    ["service", "status", "--workspace", project.root, "--json"],
    { env, timeout: 20000 },
  );
  const descriptor = JSON.parse(stdout);
  assert.equal(descriptor.workspace, project.root);
  assert.equal(descriptor.generation, project.core.serviceGeneration);
  return descriptor;
}
