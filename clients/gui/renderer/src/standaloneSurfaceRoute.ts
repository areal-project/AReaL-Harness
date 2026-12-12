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
  const base = new URL(baseHref);
  if (base.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(base.hostname))
    throw new TypeError("Invalid Host origin");
  // 只取本代 Host 的源，丢弃凭据、路径、查询串与片段。
  const url = new URL(base.origin);
  if (route.kind !== "bots" && route.kind !== "trajectory") throw new TypeError("Invalid surface");
  url.searchParams.set("surface", route.kind);
  if (route.kind === "trajectory") {
    for (const name of ["projectId", "threadId"] as const) {
      const id = route[name];
      if (!id) continue;
      if (!/^[\w.:-]+$/.test(id) || id === "." || id === "..")
        throw new TypeError("Invalid surface identifier");
      url.searchParams.set(name, id);
    }
  }
  return url.toString();
}
