import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

export const TRANSPORTS = ["local", "remote", "loopback"] as const;
type Obj = Record<string, unknown>;
type MMap = Record<string, { request: string; result: string }>;
type Schema = { $defs?: Obj; "x-current"?: Record<string, { methods?: MMap }> };
type Entry = { scenario: string; kind: string; methods: Record<string, string[]>; checks: Obj };
type SMap = Map<string, Set<string>>;
type RpcRes = { error?: { code?: string }; result?: Obj };
const KINDS = new Set(["write-receipt-reread", "query", "event", "denial", "retirement"]);
const isRet = (k: string) => k === "denial" || k === "retirement";
// 仅登记在 host-protocol-conformance.test.mjs 中真实执行并逐方法断言实际效果、原身份与可观测状态的场景。
const TABLE = `
archive-import-journal-and-recovery | write-receipt-reread | local:hello plugins.read plugins.importArchive native.receipt web.ticket web.mintSurfaceBootstrap web.redeemSurfaceBootstrap web.revokeSurfaceBootstrap;loopback:hello plugins.importArchive | import,FORBIDDEN,revoke,lost-reply | commandId/method/receipt | plugins.read+revoked grant
project-skills-write-and-selection | write-receipt-reread | local:worktree.project.add resources.command;loopback:resources.command | add project,skillSave,defaultSelection | projectId+skill revision | catalog+builtin parity
window-bound-loopback-hello-and-settle | query | local:worktree.project.add web.ticket terminals.settle;loopback:hello | window-bound ticket+settle | hostId,generation,windowEpoch | writeMethods+cleanupConfirmed
local-status-and-loopback-shell-subscription | event | local:host.status resources.status resources.command host.subscribe web.endpoint web.ticket;loopback:hello shell.subscribe shell.unsubscribe | status/shell deltas+bad envelope close | subscriptionId,sequence,generation | upserts+unsubscribe
remote-manage-command-denial | denial | remote:manage.command | FORBIDDEN on remote | commandId,method | no archive import effect
remote-relay-utf8-send-and-paged-body | write-receipt-reread | remote:host.describe project.list session.open session.send session.history session.body shell.subscribe shell.unsubscribe subscription.close project.models command.read | Relay 65536B UTF-8 send+paged body | commandId,nativeRequestId,threadId,turnId | Core turn+observe+history parity
`;
export const parseManifest = (text: string): Entry[] =>
  text
    .trim()
    .split("\n")
    .map((l) => {
      const [scenario, kind, spec, effect, identity, state] = l.split(" | ");
      const pairs = spec.split(";").map((p) => [p.split(":")[0], p.split(":")[1].split(" ")]);
      const [methods, checks] = [Object.fromEntries(pairs), { effect, identity, state }];
      return { scenario, kind, methods, checks };
    });
export const CONFORMANCE_MANIFEST = parseManifest(TABLE);
const DEF_M = CONFORMANCE_MANIFEST;
const canon = (v: unknown): string => {
  if (!v || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canon).join(",")}]`;
  const ks = Object.keys(v as Obj).sort();
  return `{${ks.map((k) => `${JSON.stringify(k)}:${canon((v as Obj)[k])}`).join(",")}}`;
};
const walkRefs = (defs: Obj, root: string) => {
  const seen = new Set<string>();
  const walk = (n: unknown) => {
    if (!n || typeof n !== "object") return;
    const rv = (n as Obj).$ref;
    const r = typeof rv === "string" && rv.startsWith("#/$defs/") ? rv.slice(8) : "";
    if (r && !seen.has(r) && seen.add(r) && defs[r]) walk(defs[r]);
    for (const c of Array.isArray(n) ? n : Object.values(n)) walk(c);
  };
  walk({ $ref: root });
  return seen;
};
export function validateManifest(head: Schema, manifest = DEF_M, base?: Schema) {
  const [errors, seen, byM] = [[] as string[], new Set<string>(), new Map<string, Entry[]>()];
  for (const e of manifest) {
    if (!e?.scenario || seen.has(e.scenario)) {
      errors.push(`invalid scenario: ${e?.scenario}`);
      continue;
    }
    seen.add(e.scenario);
    if (!KINDS.has(e.kind)) errors.push(`${e.scenario}: invalid kind ${e.kind}`);
    for (const f of ["effect", "identity", "state"])
      if (!String(e.checks?.[f] ?? "").trim()) errors.push(`${e.scenario}: missing checks.${f}`);
    for (const [t, list] of Object.entries(e.methods ?? {})) {
      const hD = head["x-current"]?.[t]?.methods ?? {};
      const bD = base?.["x-current"]?.[t]?.methods ?? {};
      if (!TRANSPORTS.includes(t as (typeof TRANSPORTS)[number]) || !Array.isArray(list))
        errors.push(`${e.scenario}: bad transport ${t}`);
      else
        for (const m of list) {
          const [k, inH, inB] = [`${t}:${m}`, m in hD, !!base && m in bD];
          const ok =
            e.kind === "retirement" ? !inH && (!base || inB) : inH || (e.kind === "denial" && inB);
          if (!ok) errors.push(`${e.scenario}: stale ${k}`);
          byM.set(k, [...(byM.get(k) ?? []), e]);
        }
    }
    if (!Object.values(e.methods ?? {}).some((l) => Array.isArray(l) && l.length))
      errors.push(`${e.scenario}: maps zero methods`);
  }
  return { ok: !errors.length, errors, byM };
}
export const creditMethod = (exec: SMap, sc: string, spec: string) => {
  for (const p of spec.split(";")) {
    const [t, ms] = p.split(":");
    for (const m of ms.split(" "))
      exec.set(`${t}:${m}`, (exec.get(`${t}:${m}`) ?? new Set()).add(sc));
  }
};
export function verifyDiffMappedConformance(b: Schema, h: Schema, ex?: SMap, m = DEF_M) {
  const val = validateManifest(h, m, b);
  const [bD, hD] = [b.$defs ?? {}, h.$defs ?? {}];
  const allD = new Set([...Object.keys(bD), ...Object.keys(hD)]);
  const chD = new Set([...allD].filter((n) => canon(bD[n]) !== canon(hD[n])));
  const [changedMethods, removedMethods] = [new Map<string, string[]>(), new Set<string>()];
  const [unmapped, notExecuted] = [[] as string[], [] as string[]];
  for (const t of TRANSPORTS) {
    const [bM, hM] = [b["x-current"]?.[t]?.methods ?? {}, h["x-current"]?.[t]?.methods ?? {}];
    for (const name of new Set([...Object.keys(bM), ...Object.keys(hM)])) {
      const [k, rem] = [`${t}:${name}`, !(name in hM)];
      let [pos, rs] = [false, ["method:removed"]];
      if (rem) removedMethods.add(k);
      else {
        const [req, res] = [walkRefs(hD, hM[name].request), walkRefs(hD, hM[name].result)];
        rs = [...new Set([...req, ...res])].filter((r) => chD.has(r)).map((r) => `$defs/${r}`);
        const resCh = !(name in bM) || bM[name].result !== hM[name].result;
        if (!(name in bM)) rs.push("method:added");
        else if (canon(bM[name]) !== canon(hM[name]))
          rs.push(resCh ? "method:result" : "method:entry");
        if (!rs.length) continue;
        pos = resCh || [...res].some((r) => chD.has(r));
      }
      changedMethods.set(k, rs.sort());
      const es = val.byM.get(k) ?? [];
      const okE = es.filter((e) =>
        rem ? isRet(e.kind) : pos ? !isRet(e.kind) : e.kind !== "retirement",
      );
      if (!okE.length) {
        const why = !rem && pos && es.length ? [...rs, "denial-only"] : rs;
        unmapped.push(`${k} (${why.join(", ")})`);
      } else if (ex && !okE.some((e) => ex.get(k)?.has(e.scenario)))
        notExecuted.push(
          `${k} [${okE
            .map((e) => e.scenario)
            .sort()
            .join(", ")}]`,
        );
    }
  }
  const msg = [
    ...val.errors,
    ...unmapped.map((u) => `unmapped changed method ${u}`),
    ...notExecuted,
  ].join("\n");
  const [ok, changedDefs] = [val.ok && !unmapped.length && !notExecuted.length, [...chD].sort()];
  return { ok, message: msg, changedDefs, changedMethods, removedMethods, unmapped, notExecuted };
}
export function assertLiveConformance(head: Schema, exec: SMap, env = process.env) {
  for (const e of DEF_M)
    for (const [t, ms] of Object.entries(e.methods))
      for (const m of ms)
        assert.ok(exec.get(`${t}:${m}`)?.has(e.scenario), `${e.scenario} -> ${t}:${m}`);
  const f = env.AREAL_CONFORMANCE_BASE_SCHEMA;
  const ref = env.AREAL_CONFORMANCE_BASE || env.AREAL_DESIGN_BASE || "origin/main";
  let base: Schema;
  try {
    const opts = { encoding: "utf8" as const, maxBuffer: 32 * 1024 * 1024, env };
    const args = ["show", `${ref}:schemas/areal-host-protocol-v1.json`];
    const p = JSON.parse(f ? readFileSync(f, "utf8") : execFileSync("git", args, opts));
    if (!p || typeof p !== "object" || !p["x-current"]) throw new Error("missing x-current");
    base = p as Schema;
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    throw new Error(`Unavailable conformance base schema (${f || ref}): ${why}`);
  }
  const r = verifyDiffMappedConformance(base, head, exec);
  assert.equal(r.ok, true, r.message);
  return r;
}
export const assertRemoteHistory = (res: RpcRes, tid: string, turnId: string) => {
  const r = res?.result as { threadId?: string; turns?: { id?: string }[] } | undefined;
  assert.ok(!res?.error && r?.threadId === tid && r?.turns?.some((t) => t.id === turnId));
};
export const assertRemoteCommandReceipt = (res: RpcRes, cmdId: string, nid?: string | true) => {
  const r = res?.result;
  const g = r?.nativeRequestId;
  const idOk = nid === true ? typeof g === "string" && !!g : !nid || g === nid;
  assert.ok(!res?.error && r?.commandId === cmdId && r?.admissionState === "accepted");
  assert.ok(r?.submissionUnknown === false && idOk);
};
export const assertSurfaceRevoked = (rev: { revoked?: boolean }, redeem: RpcRes) =>
  assert.ok(rev?.revoked === true && redeem?.error?.code === "FORBIDDEN");
