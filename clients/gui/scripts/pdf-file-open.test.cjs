"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { mkdtemp, mkdir, writeFile, rm, realpath, symlink } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { fileOpen } = require("../app/src/core/file-open.cjs");

test("Main rejects media reads even for an authorized workspace", async () => {
  const backend = {
    snapshot: () => ({ library: { settings: {} }, projects: [{ id: "p", root: tmpdir() }] }),
  };
  await assert.rejects(
    fileOpen(
      { backend, home: tmpdir() },
      { operation: "readPdf", projectId: "p", path: "sample.pdf" },
    ),
    /无效文件打开请求/,
  );
});

test("Main refuses HTML browser requests and confines the generic opener to the workspace", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "areal-html-files-")));
  try {
    const root = join(home, "source");
    const directory = join(home, "tree");
    await mkdir(root);
    await mkdir(directory);
    const outside = join(home, "中文 %20#L12?.html");
    await writeFile(outside, "<!doctype html><title>interactive document</title>");
    await writeFile(join(directory, "local.HTM"), "<!doctype html>");
    await writeFile(join(home, "script.command"), "echo unsafe");
    await symlink(join(home, "script.command"), join(directory, "alias.html"));
    await symlink(outside, join(directory, "alias.txt"));
    await mkdir(join(directory, "directory.html"));
    const thread = { id: "t", worktree: { state: "ready", directory } };
    const opened = [];
    const dependencies = {
      backend: {
        resolveWorkspace: async () => ({ root: directory, executionProjectId: "t" }),
        snapshot: () => ({
          library: { settings: { fileOpenTarget: "finder" } },
          projects: [{ id: "p", root, state: { threads: { t: thread } } }],
        }),
      },
      home,
      shell: {
        openPath: (path) => opened.push(path),
        showItemInFolder: (path) => opened.push(path),
      },
      authorize: () => assert.fail("unauthorized file must not reach dispatch"),
      chooseSave: () => assert.fail("opening HTML never saves"),
    };
    const request = { projectId: "p", threadId: "t" };
    // 仅 Host 可注册 HTML 文档。桌面通用打开器也不能通过别名越出工作区。
    for (const path of [
      outside,
      "local.HTM",
      "alias.html",
      "alias.txt",
      "directory.html",
      "missing.html",
      "//server/page.html",
    ])
      await assert.rejects(
        fileOpen(dependencies, { ...request, operation: "openHtml", path }),
        /无效文件打开请求/,
      );
    for (const path of [outside, "alias.html", "alias.txt"])
      await assert.rejects(
        fileOpen(dependencies, { ...request, operation: "open", path }),
        /当前工作区/,
      );
    assert.deepEqual(opened, []);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
