import { expect, open, test } from "nsh/test";
import { commands } from "../app-shell/commands";
import { projectIndex } from "../features/sidebar";
import { createDeterministicTestAdapter } from "../transports/localHostTransport";

test("rename uses the alias and trimmed title, waits for projection and preserves pin, order and archive", async () => {
  let title = "Before";
  const index = () => projectIndex([{
    projectId: "p", alias: { sourceId: "src", projectId: "alias" },
    summaries: { items: [{ id: "t", desktop: { archived: true } }] },
  }], [{
    sourceId: "src", threads: { "alias:t": { title, pinned: true } }, sidebarThreadOrder: ["alias:t"],
  }]);
  let groups = index();
  let message = "";
  let reject = true;
  const calls: unknown[] = [];
  const q = commands({
    ...createDeterministicTestAdapter(),
    async command<T>(method: string, params?: Record<string, unknown>) {
      calls.push([method, params]);
      if (reject) throw Object.assign(Error("denied"), { submissionUnknown: false });
      return { method, commandId: params?.commandId, admissionState: "accepted",
        submissionUnknown: false, receipt: { threads: { "alias:t": { title: "After" } } } } as T;
    },
  }, () => groups, () => {}, (value) => { message = value; });
  const rename = (value: string) => q.run(groups[0], {
    operation: "renameThread", row: groups[0].rows[0], title: value,
  });
  await rename("  ");
  await rename("x".repeat(201));
  expect(calls.length).toBe(0);
  await rename("  After ");
  expect(message).toBe("Request declined");
  expect(groups[0].rows[0].title).toBe("Before");
  reject = false;
  await rename(" After ");
  const [method, params] = calls[1] as [string, Record<string, unknown>];
  expect(method).toBe("library.command");
  expect(typeof params.commandId).toBe("string");
  expect(JSON.parse(JSON.stringify(params))).toEqual({
    projectId: "alias", sourceId: "src", threadId: "t", operation: "renameThread", title: "After", commandId: params.commandId,
  });
  q.updated();
  expect(message).toBe("Waiting for confirmation…");
  title = "After";
  groups = index();
  q.updated();
  expect(message).toBe("");
  const row = groups[0].rows[0];
  expect([row.title, row.pinned, row.manual, row.archived]).toEqual(["After", true, 0, true]);
});

test("rename editor cancels with Escape and submits a trimmed title with Enter", async () => {
  const app = await open("./ThreadRenameProbe.tsx", { platform: "macos", width: 460, height: 600 });
  const edit = async () => {
    await app.rightClick("id:sidebar.thread/p/t");
    await app.press("Rename");
    await app.waitFor("id:sidebar.rename.input");
    await app.clear("id:sidebar.rename.input");
    await app.type("id:sidebar.rename.input", "  After  ");
  };
  await edit();
  await app.keyboard.press("escape");
  await app.waitFor("id:sidebar.rename.input", { state: "gone" });
  expect(app.count("Submitted After")).toBe(0);
  await edit();
  await app.submit("id:sidebar.rename.input");
  await app.waitFor("Submitted After");
});

test("production row actions open rename by keyboard and offer reversible archive", async () => {
  const app = await open("./ThreadRenameProbe.tsx", { platform: "macos", width: 460, height: 600 });
  await app.waitFor("id:sidebar.thread/p/t");
  await app.press("id:sidebar.actions/p/t");
  await app.press("Rename");
  await app.waitFor("id:sidebar.rename.input");
  await app.keyboard.press("escape");
  await app.waitFor("id:sidebar.rename.input", { state: "gone" });
  await app.press("id:sidebar.actions/p/t");
  await app.press("Archive");
  await app.waitFor("Submitted archive");
});

test("right click Rename gives the editor focus without clicking the input", async () => {
  const app = await open("./ThreadRenameProbe.tsx", { platform: "macos", width: 460, height: 600 });
  await app.rightClick("id:sidebar.thread/p/t");
  await app.press("Rename");
  await app.waitFor("id:sidebar.rename.input");
  await app.keyboard.press("escape");
  await app.waitFor("id:sidebar.rename.input", { state: "gone" });
});

for (const id of ["running", "attention"]) {
  test("Archive is disabled for a thread marked " + id, async () => {
    const app = await open("./ThreadRenameProbe.tsx", { platform: "macos", width: 460, height: 600 });
    await app.rightClick("id:sidebar.thread/p/" + id);
    await app.waitFor("Archive");
    expect(app.enabled("Archive")).toBe(false);
  });
}
