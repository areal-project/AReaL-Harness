import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

export const TRANSPORTS = ["local", "remote", "loopback"] as const;
type Obj = Record<string, unknown>;
type MDef = { request: string; result: string };
type Schema = { $defs?: Obj; "x-current"?: Record<string, { methods?: Record<string, MDef> }> };
type Entry = { scenario: string; kind: string; methods: Record<string, string[]>; checks: Obj };
type SMap = Map<string, Set<string>>;
type RpcRes = { error?: { code?: string }; result?: Obj };
const KINDS = new Set(["write-receipt-reread", "query", "event", "denial", "retirement"]);
const isRet = (k: string) => k === "denial" || k === "retirement";
const mOf = (s: Schema | undefined, t: string) => s?.["x-current"]?.[t]?.methods ?? {};
const keys = (a: Obj, b: Obj) => new Set([...Object.keys(a), ...Object.keys(b)]);
// 仅登记在 host-protocol-conformance.test.mjs 中真实执行并逐方法断言实际效果、原身份与可观测状态的场景。
const TABLE = `
provider-settings-roundtrip | write-receipt-reread | local:providers.read providers.command;remote:providers.read providers.command | native save and desktop gateway edit through Remote envelopes | commandId,providerId,revision | Azure header and API version on reread
paired-provider-denial | denial | remote:providers.read providers.command | FORBIDDEN for local detection and import | request id,method | no provider data or import receipt
swarm-capability-discovery | query | local:hello host.status swarm.open swarm.update swarm.close swarm.member.spawn swarm.member.control swarm.member.send swarm.board.post swarm.read swarm.board.list swarm.member.diff swarm.subscribe swarm.unsubscribe;loopback:hello host.status swarm.open swarm.update swarm.close swarm.member.spawn swarm.member.control swarm.member.send swarm.board.post swarm.read swarm.board.list swarm.member.diff swarm.subscribe swarm.unsubscribe;remote:host.describe swarm.open swarm.update swarm.close swarm.member.spawn swarm.member.control swarm.member.send swarm.board.post swarm.read swarm.board.list swarm.member.diff swarm.subscribe swarm.unsubscribe | disabled offer and method probes on all transports | request id,hostId,method | unchanged status and capability inventory after probes
deferred-send-fallback | write-receipt-reread | remote:session.sendDeferred command.cancel command.read session.send | unnegotiated,unavailable,notFound,ordinary send | commandId,nativeRequestId | same ID remains unused until ordinary admission and reread
side-create-watch | write-receipt-reread | local:side.create;loopback:hello side.create | ordinary create,denial,watch fallback | requestId,threadId,serviceGeneration | Core admission and child readback
archive-import-journal-and-recovery | write-receipt-reread | local:hello plugins.read plugins.importArchive native.receipt web.ticket web.mintSurfaceBootstrap web.redeemSurfaceBootstrap web.revokeSurfaceBootstrap;loopback:hello plugins.importArchive | import,FORBIDDEN,revoke,lost-reply | commandId/method/receipt | plugins.read+revoked grant
project-skills-write-and-selection | write-receipt-reread | local:worktree.project.add resources.command;loopback:resources.command | add project,skillSave,defaultSelection | commandId/method/projectId+skill revision | catalog+builtin parity
window-bound-loopback-hello-and-settle | query | local:worktree.project.add web.ticket terminals.settle;loopback:hello | window-bound ticket+settle | commandId/method,hostId,generation,windowEpoch | writeMethods+cleanupConfirmed
local-status-and-loopback-shell-subscription | event | local:host.status resources.status resources.command host.subscribe web.endpoint web.ticket;loopback:hello resources.status resources.command shell.subscribe shell.unsubscribe | status/shell deltas+bad envelope close | subscriptionId,sequence,generation | upserts+unsubscribe
session-control-and-readback | write-receipt-reread | remote:session.control | denial,pause,resume,remove | commandId,threadId | queue state and receipt readback
remote-manage-command-denial | denial | remote:manage.command | FORBIDDEN on remote | commandId,method | no archive import effect
remote-relay-utf8-send-and-paged-body | write-receipt-reread | remote:host.describe project.list session.open session.send session.history session.body shell.subscribe shell.unsubscribe subscription.close project.models command.read | Relay 65536B UTF-8 send+paged body | commandId,nativeRequestId,threadId,turnId | Core turn+observe+history parity
`;
export const parseManifest = (text: string): Entry[] =>
  Array.from(text.trim().split("\n"), (l) => {
    const [scenario, kind, spec, effect, identity, state] = l.split(" | ");
    const ps = spec.split(";").map((p) => [p.split(":")[0], p.split(":")[1].split(" ")]);
    return { scenario, kind, methods: Object.fromEntries(ps), checks: { effect, identity, state } };
  });
export const CONFORMANCE_MANIFEST = parseManifest(TABLE);
const canon = (v: unknown): string => {
  if (!v || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canon).join(",")}]`;
  const [o, ks] = [v as Obj, Object.keys(v as Obj).sort()];
  return `{${ks.map((k) => `${JSON.stringify(k)}:${canon(o[k])}`).join(",")}}`;
};
const walkRefs = (defs: Obj, root: string, seen = new Set<string>()) => {
  const walk = (n: unknown) => {
    if (!n || typeof n !== "object") return;
    const rv = (n as Obj).$ref;
    const r = typeof rv === "string" && rv.startsWith("#/$defs/") ? rv.slice(8) : "";
    if (r && !seen.has(r) && seen.add(r) && defs[r]) walk(defs[r]);
    for (const c of Array.isArray(n) ? n : Object.values(n)) walk(c);
  };
  return (walk({ $ref: root }), seen);
};
export function validateManifest(head: Schema, manifest = CONFORMANCE_MANIFEST, base?: Schema) {
  const [errors, seen, byM] = [[] as string[], new Set<string>(), new Map<string, Entry[]>()];
  const err = (m: string) => errors.push(m);
  manifest.forEach((e) => {
    const sc = e?.scenario;
    if (!sc || seen.has(sc)) return err(`invalid scenario: ${sc}`);
    seen.add(sc);
    if (!KINDS.has(e.kind)) err(`${sc}: invalid kind ${e.kind}`);
    for (const f of ["effect", "identity", "state"])
      if (!String(e.checks?.[f] ?? "").trim()) err(`${sc}: missing checks.${f}`);
    const entries = Object.entries(e.methods ?? {});
    if (!entries.some(([, l]) => Array.isArray(l) && l.length)) err(`${sc}: maps zero methods`);
    for (const [t, ls] of entries) {
      const [hD, bD] = [mOf(head, t), mOf(base, t)];
      if (!TRANSPORTS.includes(t as never) || !Array.isArray(ls)) err(`${sc}: bad transport ${t}`);
      else
        for (const m of ls) {
          const [kd, k, inH, inB] = [e.kind, `${t}:${m}`, m in hD, !!base && m in bD];
          if (!(kd === "retirement" ? !inH && (!base || inB) : inH || (kd === "denial" && inB)))
            err(`${sc}: stale ${k}`);
          byM.set(k, [...(byM.get(k) ?? []), e]);
        }
    }
  });
  return { ok: !errors.length, errors, byM };
}
export const creditMethod = (ex: SMap, sc: string, spec: string) => {
  for (const p of spec.split(";")) {
    const [t, ms] = p.split(":");
    for (const m of ms.split(" ")) ex.set(`${t}:${m}`, (ex.get(`${t}:${m}`) ?? new Set()).add(sc));
  }
  return ex;
};
// source 只标出入口；分派和实际生成结果的模块也必须命中同一场景。
const producers: [string[], string, string][] = [
  [["server.rs"], "archive-import-journal-and-recovery", "local:hello"],
  [["loopback.rs"], "window-bound-loopback-hello-and-settle", "loopback:hello"],
  [
    ["resources.rs", "native_desktop.rs"],
    "local-status-and-loopback-shell-subscription",
    "local:resources.status resources.command#status;loopback:resources.status resources.command#status",
  ],
  [
    ["resources.rs", "native_desktop.rs"],
    "project-skills-write-and-selection",
    "local:resources.command#defaultSelection;loopback:resources.command#defaultSelection",
  ],
  [
    [
      "native_desktop.rs",
      "manage_service.rs",
      "workbench_route.rs",
      "loopback.rs",
      "gateway/session.rs",
    ],
    "archive-import-journal-and-recovery",
    "local:plugins.importArchive;loopback:plugins.importArchive",
  ],
  [
    ["workbench_route.rs", "gateway/session.rs"],
    "remote-manage-command-denial",
    "remote:manage.command#pluginArchiveImport",
  ],
  [
    ["gateway/controls.rs", "gateway/session.rs", "loopback.rs"],
    "session-control-and-readback",
    "remote:session.control#queuePause session.control#queueResume session.control#queueRemove session.control#denied",
  ],
];
export function verifyDiffMappedConformance(
  b: Schema,
  h: Schema,
  ex?: SMap,
  m?: Entry[],
  paths: string[] = [],
) {
  const val = validateManifest(h, m, b);
  const [bD, hD] = [b.$defs ?? {}, h.$defs ?? {}];
  const chD = new Set([...keys(bD, hD)].filter((n) => canon(bD[n]) !== canon(hD[n])));
  const [changedMethods, removedMethods] = [new Map<string, string[]>(), new Set<string>()];
  const [unmapped, notExecuted] = [[] as string[], [] as string[]];
  for (const t of TRANSPORTS) {
    const [bM, hM] = [mOf(b, t), mOf(h, t)];
    for (const name of keys(bM, hM)) {
      const [k, rem, bm, hm] = [`${t}:${name}`, !(name in hM), bM[name], hM[name]];
      let [pos, rs] = [false, ["method:removed"]];
      if (rem) removedMethods.add(k);
      else {
        const [req, res] = [walkRefs(hD, hm.request), walkRefs(hD, hm.result)];
        rs = [...new Set([...req, ...res])].filter((r) => chD.has(r)).map((r) => `$defs/${r}`);
        const resCh = !bm || bm.result !== hm.result;
        if (!bm) rs.push("method:added");
        else if (canon(bm) !== canon(hm)) rs.push(resCh ? "method:result" : "method:entry");
        if (!rs.length) continue;
        pos = resCh || [...res].some((r) => chD.has(r));
      }
      changedMethods.set(k, rs.sort());
      const es = val.byM.get(k) ?? [];
      const allow = (kd: string) => (rem ? isRet(kd) : pos ? !isRet(kd) : kd !== "retirement");
      const scs = es.filter((e) => allow(e.kind)).map((e) => e.scenario);
      const why = !rem && pos && es.length ? [...rs, "denial-only"] : rs;
      if (!scs.length) unmapped.push(`${k} (${why.join(", ")})`);
      else if (ex && !scs.some((s) => ex.get(k)?.has(s)))
        notExecuted.push(`${k} [${scs.sort().join(", ")}]`);
    }
  }
  for (const [files, scenario, spec] of producers) {
    const hits = files.filter((file) => paths.includes(`core/host/src/${file}`));
    if (!hits.length) continue;
    for (const probe of creditMethod(new Map(), scenario, spec).keys()) {
      const [key] = probe.split("#");
      if (removedMethods.has(key)) continue;
      const reasons = new Set([...(changedMethods.get(key) ?? []), ...hits]);
      changedMethods.set(key, [...reasons].sort());
      if (!val.byM.get(key)?.some((e) => e.scenario === scenario))
        unmapped.push(`${probe} (${hits.join(", ")})`);
      else if (ex && !ex.get(probe)?.has(scenario)) notExecuted.push(`${probe} [${scenario}]`);
    }
  }
  const uMsg = unmapped.map((u) => `unmapped changed method ${u}`);
  const msg = [...val.errors, ...uMsg, ...notExecuted].join("\n");
  const [ok, changedDefs] = [val.ok && !unmapped.length && !notExecuted.length, [...chD].sort()];
  return { ok, message: msg, changedDefs, changedMethods, removedMethods, unmapped, notExecuted };
}
export function assertLiveConformance(head: Schema, ex: SMap, env = process.env) {
  for (const e of CONFORMANCE_MANIFEST)
    for (const [t, ms] of Object.entries(e.methods))
      for (const m of ms)
        assert.ok(ex.get(`${t}:${m}`)?.has(e.scenario), `${e.scenario} -> ${t}:${m}`);
  const f = env.AREAL_CONFORMANCE_BASE_SCHEMA;
  const ref = env.AREAL_CONFORMANCE_BASE || env.AREAL_DESIGN_BASE || "origin/main";
  let base: Schema;
  let paths: string[] = [];
  try {
    const opts = { encoding: "utf8" as const, maxBuffer: 32 * 1024 * 1024, env };
    const args = ["show", `${ref}:schemas/areal-host-protocol-v1.json`];
    base = JSON.parse(f ? readFileSync(f, "utf8") : execFileSync("git", args, opts)) as Schema;
    if (!base?.["x-current"]) throw new Error("missing x-current");
    if (!f) {
      // 与 git show 使用同一基准，比较提交树，避免把本地未提交文件计入探针要求。
      const diff = ["diff", "--name-only", ref, "HEAD", "--", ":/core/host/src"];
      paths = execFileSync("git", diff, opts).split("\n").filter(Boolean);
    }
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    throw new Error(`Unavailable conformance base schema (${f || ref}): ${why}`);
  }
  const r = verifyDiffMappedConformance(base, head, ex, undefined, paths);
  return (assert.equal(r.ok, true, r.message), r);
}
const okCmd = (r: Obj | undefined, id: string) =>
  !!id && r?.commandId === id && r?.admissionState === "accepted" && r?.submissionUnknown === false;
export const assertRemoteHistory = (res: RpcRes, tid: string, turnId: string) => {
  const r = res?.result as { threadId?: string; turns?: { id?: string }[] } | undefined;
  assert.ok(!res?.error && r?.threadId === tid && r?.turns?.some((t) => t.id === turnId));
};
export const assertRemoteCommandReceipt = (res: RpcRes, id: string, nid?: string | true) => {
  const g = res?.result?.nativeRequestId;
  const idOk = nid === true ? typeof g === "string" && !!g : !nid || g === nid;
  assert.ok(!res?.error && okCmd(res?.result, id) && idOk);
};
export function assertNativeMutationReceipt<T = Obj>(r: Obj | undefined, id: string, m: string) {
  assert.ok(okCmd(r, id) && r?.method === m && r?.receipt != null);
  return (r as Obj).receipt as T;
}
export const assertSurfaceRevoked = (rev: { revoked?: boolean }, redeem: RpcRes) =>
  assert.ok(rev?.revoked === true && redeem?.error?.code === "FORBIDDEN");
