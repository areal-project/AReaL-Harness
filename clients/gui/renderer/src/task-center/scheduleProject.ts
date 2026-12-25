import type { Data } from "../services.js";
// Host 用注册 ID 确定执行归属，工作台导航和项目标题使用本地别名。
export const scheduleProjectId = (project: Data): string => project.hostProjectId ?? project.id;
export const scheduleProject = (projects: Data[], id: string) =>
  projects.find((p) => scheduleProjectId(p) === id);
export const scheduleTarget = (p: Data) =>
  !p.projectless &&
  p.kind !== "cloud" &&
  !p.id.startsWith("cloud-session:") &&
  !scheduleProjectId(p).startsWith("cloud-session:");
