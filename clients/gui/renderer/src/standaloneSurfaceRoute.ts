/**
 * 独立子界面路由契约：允许低频重型功能（Bots 管理台、Trajectory 诊断）以独立页面/窗口挂载，
 * 不与默认桌面对话工作台耦合，也不在默认启动路径预加载其代码包。
 */
export type StandaloneSurfaceRoute =
  | { kind: "bots" }
  | { kind: "trajectory"; projectId: string; threadId: string };

export function parseStandaloneSurface(search: string): StandaloneSurfaceRoute | null {
  const params = new URLSearchParams(search);
  const surface = params.get("surface")?.trim();
  if (surface === "bots") return { kind: "bots" };
  if (surface === "trajectory") {
    return {
      kind: "trajectory",
      projectId: params.get("projectId")?.trim() ?? "",
      threadId: params.get("threadId")?.trim() ?? "",
    };
  }
  return null;
}

export function buildStandaloneSurfaceUrl(
  route: StandaloneSurfaceRoute,
  baseHref = "http://localhost/",
): string {
  const url = new URL(baseHref);
  url.searchParams.set("surface", route.kind);
  if (route.kind === "trajectory") {
    if (route.projectId) url.searchParams.set("projectId", route.projectId);
    else url.searchParams.delete("projectId");
    if (route.threadId) url.searchParams.set("threadId", route.threadId);
    else url.searchParams.delete("threadId");
  } else {
    url.searchParams.delete("projectId");
    url.searchParams.delete("threadId");
  }
  return url.toString();
}
