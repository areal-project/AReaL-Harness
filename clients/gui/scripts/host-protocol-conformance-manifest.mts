import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

export const TRANSPORTS = ["local", "remote", "loopback"] as const;
type MethodMap = Record<string, { request: string; result: string }>;
type Schema = {
  $defs?: Record<string, unknown>;
  "x-current"?: Record<string, { methods?: MethodMap }>;
};
type Entry = {
  scenario: string;
  kind: string;
  methods: Record<string, string[]>;
  checks: Record<"effect" | "identity" | "state", string>;
};
const KINDS = new Set(["write-receipt-reread", "query", "event", "denial"]);

// 仅登记在 host-protocol-conformance.test.mjs 中真实执行并断言实际效果、原身份与可观测状态的场景。
// 格式：scenario | kind | transport:m1 m2;... | effect | identity | state
const TABLE = `
archive-import-journal-and-recovery | write-receipt-reread | local:hello plugins.read plugins.importArchive native.receipt web.ticket web.mintSurfaceBootstrap web.redeemSurfaceBootstrap web.revokeSurfaceBootstrap;loopback:hello plugins.importArchive | import,FORBIDDEN,lost-reply | commandId/method/receipt | plugins.read revision+row
project-skills-write-and-selection | write-receipt-reread | local:worktree.project.add resources.command;loopback:resources.command | add project,skillSave,defaultSelection | projectId+skill revision | catalog+builtin parity
window-bound-loopback-hello-and-settle | query | local:worktree.project.add web.ticket terminals.settle;loopback:hello | window-bound ticket+settle | hostId,generation,windowEpoch | writeMethods+cleanupConfirmed
local-status-and-loopback-shell-subscription | event | local:host.status resources.status resources.command host.subscribe web.endpoint web.ticket;loopback:hello shell.subscribe shell.unsubscribe | status/shell deltas+bad envelope close | subscriptionId,sequence,generation | upserts+unsubscribe
remote-relay-utf8-send-and-paged-body | write-receipt-reread | remote:host.describe project.list session.open session.send session.history session.body shell.subscribe shell.unsubscribe subscription.close project.models command.read manage.command | Relay 65536B UTF-8 send+paged body | commandId,nativeRequestId,threadId | Core turn+observe parity
`;

export const CONFORMANCE_MANIFEST: Entry[] = TABLE.trim()
  .split("\n")
  .map((line) => {
    const [scenario, kind, spec, effect, identity, state] = line.split(" | ");
    const pairs = spec.split(";").map((p) => [p.split(":")[0], p.split(":")[1].split(" ")]);
    const methods = Object.fromEntries(pairs);
    return { scenario, kind, methods, checks: { effect, identity, state } };
  });

const canon = (v: unknown): string => {
  if (!v || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canon).join(",")}]`;
  const rec = v as Record<string, unknown>;
  const keys = Object.keys(rec).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canon(rec[k])}`).join(",")}}`;
};

export function methodTransitiveRefs(schema: Schema) {
  const defs = schema.$defs ?? {};
  const out = new Map<string, Set<string>>();
  const walk = (node: unknown, seen: Set<string>) => {
    if (!node || typeof node !== "object") return;
    const rv = (node as Record<string, unknown>).$ref;
    const r = typeof rv === "string" && rv.startsWith("#/$defs/") ? rv.slice(8) : "";
    if (r && !seen.has(r) && seen.add(r) && defs[r]) walk(defs[r], seen);
    for (const c of Array.isArray(node) ? node : Object.values(node)) walk(c, seen);
  };
  for (const t of TRANSPORTS)
    for (const [m, e] of Object.entries(schema["x-current"]?.[t]?.methods ?? {})) {
      const refs = new Set<string>();
      walk([{ $ref: e.request }, { $ref: e.result }], refs);
      out.set(`${t}:${m}`, refs);
    }
  return out;
}

export function diffChangedMethods(base: Schema, head: Schema) {
  const [bD, hD] = [base.$defs ?? {}, head.$defs ?? {}];
  const all = [...new Set([...Object.keys(bD), ...Object.keys(hD)])];
  const changedDefs = new Set(all.filter((n) => canon(bD[n]) !== canon(hD[n])));
  const refs = methodTransitiveRefs(head);
  const changedMethods = new Map<string, string[]>();
  for (const t of TRANSPORTS) {
    const bM = base["x-current"]?.[t]?.methods ?? {};
    for (const [m, e] of Object.entries(head["x-current"]?.[t]?.methods ?? {})) {
      const k = `${t}:${m}`;
      const hit = [...(refs.get(k) ?? [])].filter((r) => changedDefs.has(r));
      const why = hit.map((r) => `$defs/${r}`);
      if (!(m in bM)) why.push("method:added");
      else if (canon(bM[m]) !== canon(e)) why.push("method:entry");
      if (why.length) changedMethods.set(k, why.sort());
    }
  }
  return { changedDefs: [...changedDefs].sort(), changedMethods };
}

export function validateManifest(head: Schema, manifest = CONFORMANCE_MANIFEST) {
  const errors: string[] = [];
  const methodToScenarios = new Map<string, Set<string>>();
  const seen = new Set<string>();
  for (const e of manifest) {
    if (!e?.scenario || seen.has(e.scenario)) {
      errors.push(`invalid scenario: ${e?.scenario}`);
      continue;
    }
    seen.add(e.scenario);
    if (!KINDS.has(e.kind)) errors.push(`${e.scenario}: invalid kind ${e.kind}`);
    for (const f of ["effect", "identity", "state"] as const)
      if (!e.checks?.[f]?.trim?.()) errors.push(`${e.scenario}: missing checks.${f}`);
    let count = 0;
    for (const [t, list] of Object.entries(e.methods ?? {})) {
      const decl = head["x-current"]?.[t]?.methods ?? {};
      if (!TRANSPORTS.includes(t as (typeof TRANSPORTS)[number]) || !Array.isArray(list))
        errors.push(`${e.scenario}: bad transport ${t}`);
      else
        for (const m of list) {
          count++;
          if (!(m in decl)) errors.push(`${e.scenario}: stale method ${t}:${m}`);
          const k = `${t}:${m}`;
          methodToScenarios.set(k, (methodToScenarios.get(k) ?? new Set()).add(e.scenario));
        }
    }
    if (!count) errors.push(`${e.scenario}: maps zero methods`);
  }
  return { ok: !errors.length, errors, methodToScenarios };
}

export function verifyDiffMappedConformance(opts: {
  baseSchema: Schema;
  headSchema: Schema;
  manifest?: Entry[];
  executedScenarios?: Set<string>;
}) {
  const { baseSchema, headSchema, manifest = CONFORMANCE_MANIFEST, executedScenarios } = opts;
  const val = validateManifest(headSchema, manifest);
  const diff = diffChangedMethods(baseSchema, headSchema);
  const unmapped: { method: string; reasons: string[] }[] = [];
  const notExecuted: { method: string; scenarios: string[]; reasons: string[] }[] = [];
  for (const [method, reasons] of diff.changedMethods) {
    const mapped = val.methodToScenarios.get(method);
    if (!mapped?.size) unmapped.push({ method, reasons });
    else if (executedScenarios && ![...mapped].some((s) => executedScenarios.has(s)))
      notExecuted.push({ method, scenarios: [...mapped].sort(), reasons });
  }
  const errLines = [
    ...val.errors.map((e) => `manifest error: ${e}`),
    ...unmapped.map((u) => `unmapped changed method ${u.method} (${u.reasons.join(", ")})`),
    ...notExecuted.map((n) => `unexecuted ${n.method} [${n.scenarios.join(", ")}]`),
  ];
  const ok = val.ok && !unmapped.length && !notExecuted.length;
  return { ok, message: errLines.join("\n"), errors: val.errors, ...diff, unmapped, notExecuted };
}

export function assertDiffMappedConformance(
  opts: Parameters<typeof verifyDiffMappedConformance>[0],
) {
  const r = verifyDiffMappedConformance(opts);
  assert.equal(r.ok, true, r.message);
  return r;
}

export function assertLiveConformance(headSchema: Schema, executedScenarios: Set<string>) {
  for (const e of CONFORMANCE_MANIFEST) assert.ok(executedScenarios.has(e.scenario), e.scenario);
  let baseSchema = headSchema;
  const p = process.env.AREAL_CONFORMANCE_BASE_SCHEMA;
  try {
    const ref = process.env.AREAL_CONFORMANCE_BASE || "origin/main";
    const gitOpts = { encoding: "utf8" as const, maxBuffer: 32 * 1024 * 1024 };
    const args = ["show", `${ref}:schemas/areal-host-protocol-v1.json`];
    baseSchema = JSON.parse(p ? readFileSync(p, "utf8") : execFileSync("git", args, gitOpts));
  } catch (err) {
    if (p) throw err;
  }
  return assertDiffMappedConformance({ baseSchema, headSchema, executedScenarios });
}
