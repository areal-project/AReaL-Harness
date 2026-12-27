type RemoteProjectModelsPageParams = { catalogRevision?: string; cursor?: string };
type RemoteProjectModelsPageResult = {
  projectId: string;
  backendId: string;
  catalogRevision: string;
  models: { provider: string; id: string; available: boolean }[];
  nextCursor?: string;
};

const MAX_PAGES = 256;

/** 只在同一连接、同一目录修订的末页到齐后交付菜单。旧 Host 继续读取完整目录。 */
export async function readModelCatalog(
  projectId: string,
  paged: boolean,
  request: (method: string, params: RemoteProjectModelsPageParams) => Promise<unknown>,
) {
  if (!paged) return request("project.models", {});
  const models = [];
  const seen = new Set<string>();
  let catalogRevision: string | undefined;
  let cursor: string | undefined;
  for (let pageIndex = 0; pageIndex < MAX_PAGES; pageIndex++) {
    const page = (await request(
      "project.models.page",
      cursor ? { catalogRevision, cursor } : {},
    )) as RemoteProjectModelsPageResult;
    if (
      page.projectId !== projectId ||
      page.backendId !== "areal-core" ||
      !page.catalogRevision ||
      (catalogRevision && catalogRevision !== page.catalogRevision) ||
      !Array.isArray(page.models)
    )
      throw Error("TARGET_CHANGED");
    catalogRevision = page.catalogRevision;
    for (const model of page.models) {
      if (!model.provider || !model.id || typeof model.available !== "boolean")
        throw Error("INVALID_RESPONSE");
      models.push({ ...model, providerId: model.provider, modelId: model.id });
    }
    cursor = page.nextCursor;
    if (cursor === undefined) return { ...page, models };
    if (!cursor || !page.models.length || seen.has(cursor)) throw Error("INVALID_RESPONSE");
    seen.add(cursor);
  }
  throw Error("LIMIT_EXCEEDED");
}
