import { readModelCatalog } from "../index.ts";

const model = { id: "a", provider: "provider", available: true, displayName: "Alpha" };
const first = {
  projectId: "project",
  backendId: "areal-core",
  catalogRevision: "revision",
  models: [model],
  nextCursor: "next",
};
const complete = { ...first, nextCursor: undefined, models: [{ ...model, id: "b" }] };
const original = await readModelCatalog("project", false, async (method, params) => {
  if (method !== "project.models" || Object.keys(params).length) throw Error("unexpected request");
  return complete;
});
if (original !== complete) throw Error("unpaged response changed");

let calls = 0;
const catalog = await readModelCatalog("project", true, async (method, params) => {
  if (method !== "project.models.page") throw Error("wrong method");
  if (++calls === 1 && !Object.keys(params).length) return first;
  if (calls !== 2 || params.cursor !== "next" || params.catalogRevision !== "revision")
    throw Error("page not bound to original revision");
  return complete;
});
const expected = [model, ...complete.models].map((m) => ({
  ...m,
  providerId: m.provider,
  modelId: m.id,
}));
if (JSON.stringify(catalog) !== JSON.stringify({ ...complete, models: expected }))
  throw Error("invalid model order, aliases or metadata");

for (const [last, code] of [
  [{ ...complete, projectId: "other" }, "TARGET_CHANGED"],
  [{ ...complete, catalogRevision: "other" }, "TARGET_CHANGED"],
  [{ ...complete, backendId: "other" }, "TARGET_CHANGED"],
  [{ ...complete, models: [{ ...model, available: null }] }, "INVALID_RESPONSE"],
  [first, "INVALID_RESPONSE"],
] as const) {
  try {
    await readModelCatalog("project", true, async (_, params) => (params.cursor ? last : first));
    throw Error("partial or inconsistent catalog returned");
  } catch (error) {
    if (!(error instanceof Error) || error.message !== code) throw error;
  }
}
