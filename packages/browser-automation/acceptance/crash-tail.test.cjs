const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { mkdtemp, rm, writeFile } = require("node:fs/promises");
const { connect } = require("node:net");
const { join } = require("node:path");
const test = require("node:test");

for (const mode of ["startup", "exit", "clean", "crashed", "blocked"]) {
  test(`worker stderr through provider: ${mode}`, async (t) => {
    const root = await mkdtemp("/tmp/browser-tail-");
    t.after(() => rm(root, { recursive: true, force: true }));
    const path = join(root, "worker.cjs");
    await writeFile(
      path,
      `
      const mode = ${JSON.stringify(mode)};
      process.stderr.write("EACCES\\n" + "x".repeat(200000) + "\\n");
      process.stderr.write("Cookie: sensitive\\n".repeat(80));
      process.stderr.write("Authorization: Bearer sensitive\\nhttps://site/?ticket=sensitive\\n");
      process.stderr.write("Error: ENOSPC password=sensitive", () => {
      if (mode === "startup") process.exitCode = 1;
      else {
        console.log("READY");
        process.stdin.once("data", line => {
          if (mode === "exit") return process.exit(2);
          console.log(JSON.stringify({id:JSON.parse(line).id,result:mode==="blocked"?{error:"blocked"}:{confirmed:true,crashed:mode==="crashed"}}));
        });
        process.stdin.on("end", () => console.log("CLEAN"));
      }
      });
    `,
    );
    const socket = join(root, "provider.sock");
    const provider = spawn(process.execPath, [require.resolve("../dist/modeBProvider.cjs")]);
    const done = once(provider, "close");
    t.after(() => provider.kill());
    let log = "";
    provider.stderr.on("data", (chunk) => (log += chunk));
    const pin = { path, sha256: "fixture" };
    const identity = { generation: "generation", authority: "fixture" };
    provider.stdin.write(
      JSON.stringify({
        ...identity,
        socket,
        hostId: "host",
        scratch: root,
        runtime: { path: process.execPath },
        worker: pin,
        chromium: pin,
        node: pin,
      }) + "\n",
    );
    assert.equal(String((await once(provider.stdout, "data"))[0]), "READY\n");
    const client = connect(socket);
    const page = {
      sessionId: "session",
      target: { projectId: "project" },
      providerGeneration: identity.generation,
    };
    client.write(
      JSON.stringify({
        ...identity,
        workspace: root,
        id: "open",
        fence: { page },
        method: "browser.session.open",
        params: {},
      }) + "\n",
    );
    let response = "";
    for await (const chunk of client) response += chunk;
    provider.stdin.end();
    const [code] = await done;
    assert.equal(code, mode === "startup" || mode === "exit" ? 1 : 0);
    assert.equal(
      JSON.parse(response).result.confirmed,
      mode === "clean" || mode === "crashed" ? true : undefined,
    );
    if (mode === "clean") return assert.equal(log, "");
    assert.equal(log.trim().split("\n").length, 1);
    assert.match(log, /^browser-worker (startup|exit|crash) (redacted,){31}ENOSPC\n$/);
    assert.ok(
      log.startsWith(
        "browser-worker " +
          (mode === "crashed" ? "crash" : mode === "blocked" ? "startup" : mode) +
          " ",
      ),
    );
  });
}
