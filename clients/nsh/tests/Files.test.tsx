import { expect, open, test } from "nsh/test";
import { listFolder, readText } from "../features/files/workspace";

test("file queries bind source, generation, thread and project alias, rejecting foreign replies", async () => {
  const calls: unknown[] = [];
  const scope = {
    project: { projectId: "p", serviceGeneration: "g", alias: { projectId: "alias", sourceId: "s" } },
    target: { projectId: "p", threadId: "t" },
    host: {
      async request<T>(method: string, fields?: Record<string, unknown>) {
        calls.push([method, fields]);
        return { path: "foreign", text: "", revision: "b".repeat(64), entries: [], truncated: false, total: 0 } as T;
      },
    },
  };
  await expect(listFolder(scope, "")).rejects.toThrow("Invalid directory listing");
  await expect(readText(scope, "a")).rejects.toThrow("Invalid file response");
  expect(calls).toEqual(["list", "read"].map((operation, i) => ["desktop.command", {
    projectId: "p", threadId: "t", sourceId: "s", serviceGeneration: "g", command: "workspace",
    request: { projectId: "alias", threadId: "t", operation, path: i ? "a" : "" },
  }]));
});

test("Files opens lazy folders and reads only bounded text in the active thread", async () => {
  const app = await open("./StandaloneShellProbe.tsx", { platform: "macos", width: 1180, height: 820 });
  await app.waitFor("Loaded thread thread-main");
  await app.press("id:workbench.toggle");
  await app.waitFor("src");
  expect(app.count("hello.ts")).toBe(0);
  await app.press("src");
  await app.press("hello.ts");
  await app.waitFor("id:files.editor");
  await app.waitFor("read/src/hello.ts/proj-areal/thread-main");
  await app.press("id:files.copy");
  await app.waitUntil(() => app.clipboard() === "src/hello.ts");
  await app.press("huge");
  await app.waitFor("File exceeds 2 MiB");
  expect(app.texts().some(t => t.includes("read/src/huge"))).toBe(false);
  await app.press("binary");
  await app.waitFor("Cannot display binary data");
  await app.press("gone");
  await app.waitFor("Could not read this file. Check that it is accessible UTF-8 text up to 2 MiB.");
  expect(app.count("id:files.editor")).toBe(0);
  await app.press("id:files.refresh");
  await app.waitFor("src");
  expect(app.count("id:files.close")).toBe(0);
  await app.press("id:workbench.close");
  expect(app.count("id:files.tree")).toBe(0);
});

test("Files clears a failed listing after collapsing and successfully expanding the same folder", async () => {
  const app = await open("./StandaloneShellProbe.tsx", {
    platform: "macos", width: 1180, height: 820, storage: { failFirstListing: "yes" },
  });
  await app.waitFor("Loaded thread thread-main");
  await app.press("id:workbench.toggle");
  await app.waitFor("src");
  await app.press("src");
  const error = "Could not list src. Refresh to retry.";
  await app.waitFor(error);
  await app.press("src");
  await app.press("src");
  await app.waitFor("hello.ts");
  expect(app.count(error)).toBe(0);
});

test("switching to a different project draft unmounts the previous workspace and terminals", async () => {
  const app = await open("./StandaloneShellProbe.tsx", { platform: "macos", width: 1300, height: 820 });
  await app.waitFor("Loaded thread thread-main");
  await app.press("id:workbench.toggle");
  await app.waitFor("id:workbench.tab.terminal");
  await app.press("id:workbench.tab.terminal");
  await app.press("id:terminal.add");
  await app.waitFor("id:terminal.tab.2");
  await app.press("id:workbench.tab.files");
  await app.waitFor("src");
  await app.press("src");
  await app.press("hello.ts");
  await app.waitFor("id:files.editor");
  await app.setViewport(1480, 820);
  await app.press("id:sidebar.projectNew/B");
  await app.waitFor("id:draft.composer.input");
  expect(app.count("id:files.editor")).toBe(0);
  expect(app.count("id:terminal.pane")).toBe(0);
});
