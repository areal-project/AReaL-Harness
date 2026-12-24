import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import config from "../../vite.config.mts";

const gui = fileURLToPath(new URL("../../", import.meta.url));
type Task = { command: string | string[]; cwd?: string; dependsOn?: string[] };
export const buildTasks = config.run.tasks as Record<string, Task>;

// 一个包可以有多个导出条件，冷构建必须先准备好所有需要 dist 的包。
export function checkBuildGraph(tasks = buildTasks) {
  const owners = new Map<string, string>();
  const sources = new Map<string, Set<string>>();
  const read = (file: string) => readFileSync(join(gui, file), "utf8");
  const add = (task: string, file: string) => {
    if (!sources.has(task)) sources.set(task, new Set());
    sources.get(task)!.add(file);
  };
  const scan = (task: string, dir: string) => {
    for (const path of readdirSync(join(gui, dir), { recursive: true })) {
      if (/\.(?:[cm]?[tj]sx?|css)$/.test(path) && !/\.(?:test|spec|d)\./.test(path))
        add(task, join(dir, path));
    }
  };
  for (const [name, task] of Object.entries(tasks)) {
    if (typeof task.command !== "string") continue;
    for (const match of task.command.matchAll(/\bnode (scripts\/[\w.-]+\.[cm]?[jt]s)\b/g))
      add(name, join(task.cwd ?? "", match[1]));
    if (task.cwd === "renderer") {
      add(name, "renderer/vite.config.ts");
      scan(name, "renderer/src");
    }
  }
  for (const dir of readdirSync(join(gui, "packages"))) {
    const cwd = "packages/" + dir;
    const pkg = JSON.parse(read(cwd + "/package.json"));
    if (!pkg.scripts?.build) continue;
    const owner = Object.keys(tasks).find(
      (name) =>
        tasks[name].cwd === cwd ||
        (typeof tasks[name].command === "string" &&
          tasks[name].command.includes("--filter " + pkg.name + " build")),
    );
    if (!owner) throw new Error("Missing build task for " + pkg.name);
    owners.set(pkg.name, owner);
    for (const folder of readdirSync(join(gui, cwd)))
      if (["src", "client", "scripts"].includes(folder)) scan(owner, join(cwd, folder));
  }
  for (const path of readdirSync(join(gui, "scripts")))
    if (
      /^build-.*\.mjs$/.test(path) &&
      ![...sources.values()].some((files) => files.has(join("scripts", path)))
    )
      throw new Error("Unmapped build script: " + path);
  for (const path of readdirSync(join(gui, "app/src"), { recursive: true })) {
    if (/\.(?:test|spec|d)\.|(?:^|[/\\])(?:generated|build)[/\\]/.test(path)) continue;
    if (/\.[cm]?[tj]sx?$/.test(path))
      add(path.endsWith(".ts") ? "snapshots-build" : "desktop-build", join("app/src", path));
  }
  const imports = new Map<string, Set<string>>();
  for (const [name, files] of sources) {
    const closure = new Set<string>();
    const visit = (id: string) => {
      if (!tasks[id]) throw new Error("Unknown build task: " + id);
      if (closure.has(id)) return;
      closure.add(id);
      for (const dependency of tasks[id].dependsOn ?? []) visit(dependency);
    };
    visit(name);
    for (const file of files) {
      if (!imports.has(file)) {
        const matches = read(file).matchAll(
          /(?:\bfrom\s*|\b(?:import|require)\s*(?:\(\s*)?|@import\s*)["'](@areal\/[\w-]+)(?=[/"'])/g,
        );
        imports.set(file, new Set(Array.from(matches, (match) => match[1])));
      }
      for (const pkg of imports.get(file)!) {
        const owner = owners.get(pkg);
        if (owner && !closure.has(owner))
          throw new Error(name + " needs " + owner + " via dependsOn: " + file + " imports " + pkg);
      }
    }
  }
}
