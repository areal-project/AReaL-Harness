import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import config from "../../vite.config.mts";

const guiRoot = fileURLToPath(new URL("../../", import.meta.url));
type Task = { command: string | string[]; cwd?: string; dependsOn?: string[] };
export const buildTasks = config.run.tasks as Record<string, Task>;

// 一个包可以有多个导出条件，冷构建必须先准备好所有需要 dist 的包。
export function checkBuildGraph(tasks = buildTasks, gui = guiRoot) {
  const owners = new Map<string, string>();
  const wrappers = new Set<string>();
  const commands = (task: Task) => [task.command].flat();
  const isSource = (path: string) =>
    /\.(?:[cm]?[tj]sx?|css)$/.test(path) && !/\.(?:test|spec|d)\./.test(path);
  const sources = new Map<string, Set<string>>();
  const read = (file: string) => readFileSync(join(gui, file), "utf8");
  const add = (task: string, file: string) => {
    if (!sources.has(task)) sources.set(task, new Set());
    sources.get(task)!.add(file);
  };
  const scan = (task: string, dir: string) => {
    for (const path of readdirSync(join(gui, dir), { recursive: true })) {
      if (isSource(path)) add(task, join(dir, path));
    }
  };
  for (const [name, task] of Object.entries(tasks)) {
    for (const command of commands(task))
      for (const match of command.matchAll(/\bnode (scripts\/[\w.-]+\.[cm]?[jt]s)\b/g))
        add(name, join(task.cwd ?? "", match[1]));
    if (
      task.cwd === "renderer" ||
      commands(task).some((cmd) => cmd.includes("--filter @areal/gui-renderer "))
    ) {
      add(name, "renderer/vite.config.ts");
      scan(name, "renderer/src");
    }
  }
  const packageRoots = ["packages"];
  if (existsSync(join(gui, "../../packages"))) packageRoots.push("../../packages");
  const packageDirs = packageRoots.flatMap((root) =>
    readdirSync(join(gui, root), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(root, entry.name)),
  );
  for (const cwd of packageDirs) {
    const pkg = JSON.parse(read(cwd + "/package.json"));
    const owner = pkg.scripts?.build
      ? Object.keys(tasks).find(
          (name) =>
            tasks[name].cwd === cwd ||
            commands(tasks[name]).some((cmd) => cmd.includes("--filter " + pkg.name + " build")),
        )
      : pkg.name;
    if (!owner) throw new Error("Missing build task for " + pkg.name);
    if (pkg.scripts?.build) owners.set(pkg.name, owner);
    else wrappers.add(pkg.name);
    for (const file of readdirSync(join(gui, cwd), { withFileTypes: true })) {
      if (file.isDirectory() && ["src", "client", "scripts"].includes(file.name))
        scan(owner, join(cwd, file.name));
      if (file.isFile() && isSource(file.name)) add(owner, join(cwd, file.name));
    }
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
    if (wrappers.has(name)) continue;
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
        // 无构建任务的包由使用方直接加载。Set 遍历会继续检查新增文件，并自然终止循环引用。
        if (wrappers.has(pkg)) for (const source of sources.get(pkg) ?? []) files.add(source);
        const owner = owners.get(pkg);
        if (owner && !closure.has(owner))
          throw new Error(name + " needs " + owner + " via dependsOn: " + file + " imports " + pkg);
      }
    }
  }
}
