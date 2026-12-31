import { matchReviewFile } from "../features/diff/Review";
import { expect, open, test } from "nsh/test";
import {
  buildPdfPreviewHtml,
  classifyFilePreview,
  normalizeWorkspacePath,
  openWorkspaceFileExternal,
  parseLineAnchor,
  resolveAbsoluteWorkspacePath,
  resolveStreamLink,
  revealWorkspaceFileInFinder,
} from "../features/files/fileRouting";

test("fileRouting classifies formats, parses line anchors, and blocks traversal/unsafe schemes", async () => {
  expect(parseLineAnchor("src/app.ts:42")).toEqual({ path: "src/app.ts", line: 42 });
  expect(parseLineAnchor("src/app.ts:42:9")).toEqual({ path: "src/app.ts", line: 42 });
  expect(parseLineAnchor("docs/guide.md#L15-L20")).toEqual({ path: "docs/guide.md", line: 15 });

  expect(classifyFilePreview("src/app.ts")).toBe("code");
  expect(classifyFilePreview("docs/guide.md")).toBe("markdown");
  expect(classifyFilePreview("assets/shot.png")).toBe("image");
  expect(classifyFilePreview("assets/icon.svg")).toBe("svg");
  expect(classifyFilePreview("docs/report.pdf")).toBe("pdf");
  expect(classifyFilePreview("dist/preview.html")).toBe("html");
  expect(classifyFilePreview("docs/deck.pptx")).toBe("external");
  expect(classifyFilePreview("media/clip.mp4")).toBe("external");

  expect(resolveStreamLink("src/app.ts:42", "/repo")).toEqual({
    kind: "workspaceFile",
    path: "src/app.ts",
    line: 42,
    previewKind: "code",
  });
  expect(resolveStreamLink("/repo/docs/guide.md#L7", "/repo")).toEqual({
    kind: "workspaceFile",
    path: "docs/guide.md",
    line: 7,
    previewKind: "markdown",
  });
  expect(resolveStreamLink("file:///repo/docs/report.pdf", "/repo")).toEqual({
    kind: "workspaceFile",
    path: "docs/report.pdf",
    line: undefined,
    previewKind: "pdf",
  });
  expect(resolveStreamLink("https://example.com/docs", "/repo")).toEqual({
    kind: "http",
    url: "https://example.com/docs",
  });
  expect(resolveStreamLink("#heading-1", "/repo")).toEqual({
    kind: "anchor",
    anchor: "heading-1",
  });

  // 安全边界：拒绝路径遍历、工作区外绝对路径与非 http(s) 脚本协议。
  for (const bad of [
    "../../etc/passwd",
    "src/../../etc/passwd",
    "src/%2e%2e/%2e%2e/secret.txt",
    "/etc/passwd",
    "file:///etc/passwd",
    "javascript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
  ]) {
    expect(resolveStreamLink(bad, "/repo").kind).toBe("blocked");
  }
  expect(normalizeWorkspacePath("/repo/src/app.ts", undefined).ok).toBe(false);
  expect(resolveAbsoluteWorkspacePath("src/app.ts", "/repo")).toBe("/repo/src/app.ts");
  expect(resolveAbsoluteWorkspacePath("../escape.txt", "/repo")).toBeNull();

  // 离线 PDF HTML 生成拒绝非 base64 注入载荷。
  const pdfHtml = buildPdfPreviewHtml("data:application/pdf;base64,JVBERi0xLjQK", "Spec <1>");
  expect(pdfHtml).toContain("default-src 'none'");
  expect(pdfHtml).toContain("Spec &lt;1&gt;");
  expect(() => buildPdfPreviewHtml("data:text/html;base64,abc")).toThrow("Invalid PDF data URL");
  expect(() => buildPdfPreviewHtml("data:application/pdf;base64,abc\" onload=1")).toThrow(
    "Invalid PDF data URL",
  );

  // 外部打开与访达定位校验工作区边界。
  const opened: string[] = [];
  const revealed: string[] = [];
  const ops = {
    resolveRoot: async () => "/repo",
    inspect: async (path: string) => ({ mode: 0o644, isFile: () => path.includes("."), isDirectory: () => !path.includes("."), isSymbolicLink: () => false }),
    openPath: async (p: string) => {
      opened.push(p);
    },
    revealPath: async (p: string) => {
      revealed.push(p);
    },
  };
  expect(await openWorkspaceFileExternal("docs/deck.pptx", "/repo", ops)).toEqual({
    ok: true,
    absPath: "/repo/docs/deck.pptx",
  });
  expect(await revealWorkspaceFileInFinder("src/app.ts", "/repo", ops)).toEqual({
    ok: true,
    absPath: "/repo/src/app.ts",
  });
  expect((await openWorkspaceFileExternal("../../etc/passwd", "/repo", ops)).ok).toBe(false);
  expect(opened).toEqual(["/repo/docs/deck.pptx"]);
  expect(revealed).toEqual(["/repo/src/app.ts"]);
});

test("Stage 3: stream Markdown links, workspace images, tool cards, file summary, auto-inline lightbox & multi-format FilesPane", async () => {
  const app = await open("./StreamFilePreviewProbe.tsx", {
    platform: "macos",
    width: 1320,
    height: 880,
  });

  // 1. Auto-inline images render automatically WITHOUT clicking any Preview button:
  //    - User message attachment (u-1)
  //    - Tool arealMedia image (tool-shot-1)
  //    - Agent media image (m-1)
  //    - Markdown workspace image (assets/diagram.png), while traversal image is blocked
  await app.waitFor("id:attachment.image.open.chat.turn/turn-1/u-1.0");
  await app.waitFor("id:attachment.image.open.chat.turn/turn-1/m-1.0");
  await app.waitFor("id:chat.markdown.image.open.assets/diagram.png");
  await app.waitFor("id:chat.markdown.image.blocked");
  const eventsText = () => app.texts().find((t) => t.includes("hostMedia:") || t.includes("blob:")) ?? "";
  expect(eventsText()).toContain("hostMedia:readImage:assets/diagram.png");
  expect(eventsText()).not.toContain("etc/secret.png");

  // 2. Clicking an auto-inline image opens fullscreen zoomable lightbox; zoom & Esc close work
  await app.press("id:attachment.image.open.chat.turn/turn-1/m-1.0");
  await app.waitFor("id:stream.image.modal");
  expect(app.count("id:attachment.openFile.chat.turn/turn-1/u-1.0")).toBe(0);
  expect(app.count("id:attachment.openFile.chat.turn/turn-1/m-1.0")).toBe(0);
  expect(app.count("id:stream.image.openInFiles")).toBe(0);
  expect(app.texts()).toContain("100%");
  await app.press("id:stream.image.zoomIn");
  await app.waitUntil(() => app.texts().includes("125%"));
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:stream.image.modal") === 0);

  const reads = () => eventsText().split("blob:artifact.read:aaaa").length - 1;
  const beforePreview = reads();
  expect(beforePreview > 0).toBe(true);
  expect(app.count("id:attachment.preview.toggle.chat.turn/turn-1/u-1.0")).toBe(0);
  await app.press("id:attachment.image.open.chat.turn/turn-1/u-1.0");
  await app.waitFor("id:stream.image.modal");
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:stream.image.modal") === 0);
  expect(reads()).toBe(beforePreview);
  expect(eventsText()).not.toContain("hostMedia:readImage:user-shot.png");

  // 3. Markdown links in Transcript:
  //    (a) Code link with :42 opens right-side FilesPane on src/app.ts + L42 badge
  await app.press("Link app.ts:42");
  await app.waitFor("id:files.pane");
  await app.waitFor("id:files.editor");
  await app.waitFor("id:files.targetLine");
  expect(app.texts()).toContain("L42");
  expect(app.texts()).toContain("src/app.ts");

  //    (b) Markdown file link opens in Preview mode with Preview | Source toggle
  await app.press("Link guide.md");
  await app.waitFor("id:files.markdown");
  await app.waitFor("id:files.mode.preview");
  await app.waitFor("id:files.mode.source");
  await app.press("id:files.mode.source");
  await app.waitFor("id:files.editor");
  await app.press("id:files.mode.preview");
  await app.waitFor("id:files.markdown");

  //    (c) Image link opens native Image preview in FilesPane via POST /host/media (readImage)
  await app.press("Link shot.png");
  await app.waitFor("id:files.image");
  await app.waitUntil(() => eventsText().includes("hostMedia:readImage:assets/shot.png"));

  //    (d) PDF link opens offline sandboxed WebView preview via POST /host/media (readPdf)
  await app.press("Link report.pdf");
  await app.waitFor("id:files.pdf");
  await app.waitUntil(() => eventsText().includes("hostMedia:readPdf:docs/report.pdf"));

  //    (e) HTML link opens offline HTML WebView preview with Source toggle
  await app.press("Link preview.html");
  await app.waitFor("id:files.html");
  await app.press("id:files.mode.source");
  await app.waitFor("id:files.editor");

  //    (f) External binary/office link invokes native external openPath
  await app.press("Link deck.pptx");
  await app.waitUntil(() => eventsText().includes("openPath:/repo/docs/deck.pptx"));

  //    (g) External https link invokes openExternalUrl
  await app.press("Link example.com");
  await app.waitUntil(() => eventsText().includes("externalUrl:https://example.com/docs"));

  //    (h) Traversal link is safely blocked (never opens or reads)
  await app.press("Link escape");
  await app.waitUntil(() =>
    app.texts().some((t) => t.includes("Path traversal outside workspace is not allowed")),
  );
  expect(eventsText()).not.toContain("etc/passwd");

  // 4. FilesPane header Reveal & Open actions work on binary files too
  await app.press("archive.bin");
  await app.waitFor("id:files.binary");
  await app.press("id:files.reveal");
  await app.waitUntil(() => eventsText().includes("revealPath:/repo/src/archive.bin"));
  await app.press("id:files.openExternal");
  await app.waitUntil(() => eventsText().split("revealPath:/repo/src/archive.bin").length === 3);
  expect(eventsText()).not.toContain("openPath:/repo/src/archive.bin");

  // 5. TurnFileSummaryCard: click file row -> opens FilesPane; click Review -> opens ReviewPane on turn-1 & file
  await app.waitFor("id:turn.files.available.turn-1");
  await app.press("id:turn.file.open.turn-1.1");
  await app.waitFor("id:files.editor");
  await app.waitUntil(() => app.texts().includes("src/utils.ts"));

  await app.press("id:turn.file.review.turn-1.1");
  await app.waitFor("id:review.pane");
  await app.waitUntil(() => eventsText().includes("workspace.turnReview:turn-1"));
  await app.waitFor("id:review.file.src%2Futils.ts");
  expect(app.accessibility("id:review.file.src%2Futils.ts")?.selected).toBe(true);

  // 6. ToolEventCard: expand group, click file path in header & diff header, verify tool arealMedia image
  await app.press("id:execution.group.toggle.tools:u-1");
  await app.waitFor("id:execution.group.items.tools:u-1");
  await app.waitFor("id:tool.media.tool-shot-1");
  await app.waitFor("id:attachment.image.open.tool.turn-1.tool-shot-1.0");
  await app.press("id:tool.file.tool-edit-1");
  await app.waitFor("id:files.pane");
  await app.waitFor("id:files.editor");
  await app.waitFor("id:files.targetLine");
  expect(app.texts()).toContain("L12");

  // Expand tool edit diff and click its diff header path
  await app.press("id:tool.toggle.tool-edit-1");
  await app.waitFor("id:tool.diff.file.tool-edit-1.0");
  await app.press("id:tool.diff.file.tool-edit-1.0");
  await app.waitFor("id:files.pane");
  await app.waitFor("id:files.editor");
});

test("root line links preserve literal percent names through pane and native routing", () => {
  for (const link of ["app.ts:42", "app.ts:42:9", "app.ts#L42"]) {
    expect(resolveStreamLink(link)).toEqual({kind:"workspaceFile", path:"app.ts", line:42, previewKind:"code"});
  }
  for (const link of ["javascript:42", "data:42", "tel:123", "javascript:alert(1):42", "javascript%3Aalert(1)"]) {
    expect(resolveStreamLink(link).kind).toBe("blocked");
  }
  for (const [link, expected] of [["docs/a%2520b.md", "docs/a%20b.md"], ["docs/a%20b.md", "docs/a b.md"], ["file:///repo/a%2520b.md", "a%20b.md"]]) {
    const target = resolveStreamLink(link, "/repo");
    if (target.kind !== "workspaceFile") throw Error(link);
    expect(normalizeWorkspacePath(target.path)).toEqual({ok:true, path:expected});
    expect(resolveAbsoluteWorkspacePath(target.path, "/repo")).toBe("/repo/" + expected);
  }
});

test("review prefers a normalized exact path and never guesses ambiguous or absent files", () => {
  const exact = {path:"src/index.ts"}, other = {path:"packages/src/index.ts"};
  for (const files of [[exact, other], [other, exact]]) {
    expect(matchReviewFile(files, "/repo/./src/index.ts", "/repo")).toBe(exact);
    expect(matchReviewFile(files, "index.ts")).toBe(undefined);
    expect(matchReviewFile(files, "missing.ts")).toBe(undefined);
  }
  expect(matchReviewFile([other], "src/index.ts")).toBe(other);
});

test("native actions reject links across grants and only launch regular non-executable documents", async () => {
  const log: string[] = [];
  const ops = {
    resolveRoot: async () => "/worktree",
    inspect: async (path: string) => ({
      mode: path.endsWith("run.pdf") ? 0o755 : 0o644,
      isDirectory: () => path.endsWith(".app") || path.endsWith("alias") || path.endsWith("bundle.pdf"),
      isFile: () => !path.endsWith(".app") && !path.endsWith("bundle.pdf"),
      isSymbolicLink: () => path === "/worktree/alias" || path === "/worktree/link.pdf",
    }),
    openPath: async (path: string) => { log.push("open " + path); },
    revealPath: async (path: string) => { log.push("show " + path); },
  };
  for (const file of ["alias/b.pdf", "link.pdf", "../other/b.pdf", "/other/b.pdf"]) {
    expect((await openWorkspaceFileExternal(file, "/other", ops)).ok).toBe(false);
    expect((await revealWorkspaceFileInFinder(file, "/other", ops)).ok).toBe(false);
  }
  expect(log).toEqual([]);
  for (const file of ["run.pdf", "bundle.pdf", "fake.app", "run.command", "install.pkg", "thing.bin"]) {
    await openWorkspaceFileExternal(file, "/other", ops);
    expect(log.pop()).toBe("show /worktree/" + file);
  }
  await openWorkspaceFileExternal("doc.pdf", "/other", ops);
  expect(log).toEqual(["open /worktree/doc.pdf"]);
});

test("restored projects recover once on denial only with the exact current folder and preserve cancellation", async () => {
  for (const pick of [null, "/", "/other", "/repo", "changed"]) {
    let grants = 0, opened = 0, root = "/repo";
    const result = await openWorkspaceFileExternal("doc.pdf", "/repo", {
      resolveRoot: async () => root,
      inspect: async () => {
        if (!grants) throw Object.assign(Error("Not granted"), {code:"ERR_ACCESS_DENIED"});
        return {mode:0o644, isDirectory:() => false, isFile:() => true, isSymbolicLink:() => false};
      },
      pickRoot: async (folder) => {
        expect(folder).toBe("/repo");
        grants++;
        if (pick === "changed") { root = "/other"; return "/repo"; }
        return pick;
      },
      openPath: async () => { opened++; },
    });
    expect(grants).toBe(1);
    expect(opened).toBe(pick === "/repo" ? 1 : 0);
    if (pick === null) expect(!result.ok && result.cancelled).toBe(true);
  }
});

test("newer tree selection wins over a delayed ancestor and a late failed native open", async () => {
  const app = await open("./StreamFilePreviewProbe.tsx", {platform:"macos", width:1320, height:960});
  const logged = (event: string) => app.texts().some((text) => text.includes(event));
  await app.waitFor("Link app.ts:42");
  await app.press("Link app.ts:42");
  await app.waitFor("id:files.editor");
  for (const [kind, link, name] of [["list", "Link guide.md", "utils.ts"], ["external", "Link deck.pptx", "app.ts"]]) {
    await app.press("id:probe.delay");
    await app.press(link);
    await app.waitUntil(() => logged("waiting:" + kind));
    await app.press(name);
    await app.waitUntil(() => app.texts().includes("src/" + name));
    await app.waitFor("id:files.editor");
    await app.press("id:probe.resume");
    await app.waitUntil(() => logged("finished:" + kind));
    await app.waitFor("id:files.editor");
    expect(app.texts()).toContain("src/" + name);
    expect(logged("workspace.read:docs/guide.md")).toBe(false);
    expect(app.count("id:files.binary")).toBe(0);
  }
});
