import { createServer } from "node:net";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

export async function applicationFixture(gui, directory, bootstrap = "") {
  const root = join(gui, "../..");
  const preflightModule = "./browser-" + "preflight.mjs";
  const { checkBrowserPreflight, formatBrowserPreflight } = await import(preflightModule);
  const preflight = await checkBrowserPreflight({ root, mode: "electron" });
  if (!preflight.passed)
    throw new Error(`Electron preflight failed before spawn\n${formatBrowserPreflight(preflight)}`);
  const copyStarted = Date.now();
  await mkdir(directory, { recursive: true });
  const sockets = new Set();
  const ownerPath = join(directory, "owner.sock");
  const owner = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve) => owner.listen(ownerPath, resolve));
  await writeFile(
    join(directory, "package.json"),
    JSON.stringify({ name: "areal-application-fixture", main: "bootstrap.cjs" }),
  );
  await writeFile(
    join(directory, "bootstrap.cjs"),
    `
if (!process.argv.includes('--areal-core-service')) {
  console.error('[electron-smoke] spawn ' + Math.round(process.uptime() * 1000) + 'ms');
  const { spawnSync } = require('node:child_process');
  const { join, resolve } = require('node:path');
  const root = ${JSON.stringify(join(gui, "../.."))};
  const report = join(${JSON.stringify(directory)}, 'startup-' + require('node:crypto').randomUUID() + '.json');
  const result = spawnSync('python3', [join(root, 'scripts/verification.py'), '--root', root, 'doctor',
    '--core', resolve(process.env.AREAL_CORE_BIN || join(root, 'target/debug/areal')), '--report', report], { encoding: 'utf8' });
  if (result.error || result.status !== 0) throw new Error('Verification preflight failed: ' + report + '\\n' + result.stdout + result.stderr);
  const owner = require('node:net').connect(${JSON.stringify(ownerPath)});
  owner.on('error', () => require('electron').app.exit(1));
  owner.on('close', () => require('electron').app.exit(1));
}
const started = Date.now();
setTimeout(() => console.error('[electron-smoke] WARNING startup exceeded 90s'), 90000).unref();
require('electron').app.once('browser-window-created', () => console.error('[electron-smoke] firstWindow ' + (Date.now() - started) + 'ms'));
${bootstrap}
require(${JSON.stringify(join(gui, "app/src/main.cjs"))});
require('electron').app.once('ready', () => console.error('[electron-smoke] startup-ready ' + (Date.now() - started) + 'ms'));
`,
  );
  console.error(`[electron-smoke] copy ${Date.now() - copyStarted}ms`);
  let closing;
  const close = () =>
    (closing ??= new Promise((resolve) => {
      for (const signal of ["SIGTERM", "SIGINT"]) process.removeListener(signal, onSignal);
      for (const socket of sockets) socket.destroy();
      owner.close(resolve);
    }));
  const onSignal = () => {
    void close().finally(() => process.exit(1));
  };
  for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, onSignal);
  return { path: directory, close };
}
