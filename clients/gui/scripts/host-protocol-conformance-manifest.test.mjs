import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import * as M from "./host-protocol-conformance-manifest.mts";

const url = new URL("../../../schemas/areal-host-protocol-v1.json", import.meta.url);
const schema = JSON.parse(await readFile(url, "utf8"));
const run = (headSchema, executedScenarios) =>
  M.verifyDiffMappedConformance({ baseSchema: schema, headSchema, executedScenarios });

test("manifest validates against schema and rejects stale or incomplete entries", () => {
  const ok = M.validateManifest(schema);
  assert.equal(ok.ok, true, ok.errors.join("\n"));
  assert.ok(ok.methodToScenarios.size > 0);
  const bad = M.validateManifest(schema, [
    {
      scenario: "bad",
      kind: "query",
      methods: { local: ["nope.op"] },
      checks: { effect: "ok", identity: "", state: "ok" },
    },
  ]);
  assert.ok(
    !bad.ok &&
      bad.errors.some((e) => e.includes("stale method local:nope.op")) &&
      bad.errors.some((e) => e.includes("missing checks.identity")),
  );
});

test("unmapped direct and transitive $ref method diffs fail closed", () => {
  const direct = structuredClone(schema);
  direct["x-current"].local.methods["side.create"].description = "modified";
  direct["x-current"].remote.methods["unmapped.future"] = structuredClone(
    direct["x-current"].remote.methods["host.describe"],
  );
  const names = new Set(run(direct).unmapped.map((e) => e.method));
  assert.ok(names.has("local:side.create") && names.has("remote:unmapped.future"));
  assert.throws(
    () => M.assertDiffMappedConformance({ baseSchema: schema, headSchema: direct }),
    /unmapped changed method/,
  );
  assert.ok(M.methodTransitiveRefs(schema).get("local:side.close")?.has("NativeSideCloseParams"));
  const trans = structuredClone(schema);
  trans.$defs.NativeSideCloseParams.description = "transitive change";
  assert.deepEqual(M.diffChangedMethods(schema, trans).changedDefs, ["NativeSideCloseParams"]);
  assert.ok(
    run(trans)
      .unmapped.find((e) => e.method === "local:side.close")
      ?.reasons.includes("$defs/NativeSideCloseParams"),
  );
});

test("mapped method change passes only when its mapped scenario executes", () => {
  const head = structuredClone(schema);
  head["x-current"].local.methods["terminals.settle"].description = "mapped change";
  assert.equal(run(head, new Set()).notExecuted[0]?.method, "local:terminals.settle");
  assert.equal(run(head, new Set(["window-bound-loopback-hello-and-settle"])).ok, true);
});
