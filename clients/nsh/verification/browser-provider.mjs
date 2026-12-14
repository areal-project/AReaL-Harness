import { connect } from "node:net";
import { createInterface } from "node:readline";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { chmod, readFile, realpath, writeFile, mkdir } from "node:fs/promises";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomUUID } from "node:crypto";

export async function deploy(binary, home, registration) {
  const require = createRequire(import.meta.url);
  const automation = fileURLToPath(
    new URL("../../gui/packages/browser-automation/", import.meta.url),
  );
  const { serveModeB } = require(join(automation, "dist/modeBBroker.cjs"));
  const library = await realpath(join(automation, "node_modules/playwright-core"));
  const { registry } = require(join(library, "lib/server/registry/index.js"));
  const pin = async (path) => ({
    path: await realpath(path),
    sha256: createHash("sha256")
      .update(await readFile(path))
      .digest("hex"),
  });
  const worker = await pin(join(automation, "dist/modeBWorker.cjs"));
  await chmod(worker.path, 0o700);
  const { projectId, workspace } = registration;
  const dir = join(home, "host"),
    scratch = join(home, "scratch"),
    generation = randomUUID();
  await mkdir(scratch, { mode: 0o700 });
  const read = (name) => JSON.parse(readFileSync(join(dir, name), "utf8"));
  const save = (name, data) => writeFile(join(dir, name), JSON.stringify(data), { mode: 0o600 });
  await save("browser-deployment.json", { generation, projects: { [projectId]: workspace } });
  const stop = await serveModeB(join(dir, "browser-provider.sock"), {
    worker,
    node: await pin(process.execPath),
    runtime: join(dirname(binary), "areal-browser-worker"),
    library,
    chromium: await pin(registry.findExecutable("chromium").executablePath()),
    headed: true,
    ephemeral: true,
    displaySession: { AREAL_BROWSER_TEST_KEYCHAIN: "1" },
    generation,
    hostGeneration: () => read("host.json").generation,
    controlPorts: () => [read("web-bind.json").port],
    principal: "nsh-guest",
    projectId,
    workspace,
    scratch,
  });
  async function ensure(expectedGeneration) {
    const socket = connect(join(dir, "control.sock"));
    const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
    async function call(method, params) {
      socket.write(JSON.stringify({ version: 1, id: method, method, params }) + "\n");
      const reply = JSON.parse((await lines.next()).value);
      if (reply.error) throw Error(method + " " + reply.error.code);
      return reply.result;
    }
    try {
      const hello = await call("hello", {
        protocolVersions: [1],
        capabilities: ["projects", "scheduledActivation"],
        authToken: read("auth.json"),
      });
      if (hello.generation !== expectedGeneration) throw Error("Host generation changed");
      const result = await call("project.ensure", {
        requestId: randomUUID(),
        projectId,
        expectedGeneration,
      });
      if (!result.service) throw Error("Project unavailable: " + result.state);
    } finally {
      socket.destroy();
    }
  }
  return {
    stop,
    ensure,
    grant: (device, capture = true) =>
      save("browser-permissions.json", {
        providerGeneration: generation,
        projects: {
          [projectId]: { ["browser-" + device]: { view: true, browse: true, capture } },
        },
      }),
  };
}
