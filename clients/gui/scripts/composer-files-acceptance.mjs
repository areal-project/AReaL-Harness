import { installHostTransportBarrier } from "./support/host-transport-barrier.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile, symlink } from "node:fs/promises";
import { join } from "node:path";
import {
  createProjectConversation,
  selectConversation,
  selectCreatedConversation,
} from "./smoke-navigation.mjs";

const textOf = (message) =>
  typeof message.content === "string"
    ? message.content
    : (message.content ?? []).map((part) => part.text ?? "").join("\n");
export function composerFilesResponse(body, response, fixture) {
  const messages = body.messages ?? body.input ?? [];
  const last = messages.findLastIndex(
    (message) =>
      message.role === "user" &&
      !textOf(message).startsWith("AReaL runtime context (not a user request):"),
  );
  const text = textOf(messages[last] ?? {});
  response.writeHead(200, { "Content-Type": "text/event-stream" });
  if (body.input) {
    response.end(
      [
        { type: "response.output_text.delta", delta: "FILES_OK" },
        {
          type: "response.completed",
          response: {
            status: "completed",
            output: [
              {
                type: "message",
                role: "assistant",
                id: "files-message",
                content: [{ type: "output_text", text: "FILES_OK" }],
              },
            ],
            usage: { input_tokens: 12, output_tokens: 2 },
          },
        },
      ]
        .map((event) => `data: ${JSON.stringify(event)}\n\n`)
        .join(""),
    );
    return;
  }
  const send = (delta, finish_reason = null) =>
    response.write(
      `data: ${JSON.stringify({ id: "files", choices: [{ index: 0, delta, finish_reason }] })}\n\n`,
    );
  if (
    text.includes("FILES_LIVE_DIRECTORY") &&
    !messages.slice(last + 1).some((message) => message.role === "tool")
  ) {
    send({
      tool_calls: [
        {
          index: 0,
          id: "files-read",
          type: "function",
          function: {
            name: "fs_read",
            arguments: JSON.stringify({ path: "workspace://repo/目录/now.txt" }),
          },
        },
      ],
    });
    send({}, "tool_calls");
    response.end("data: [DONE]\n\n");
    return;
  }
  const finish = () => {
    send({ content: "FILES_OK" });
    send({}, "stop");
    response.end("data: [DONE]\n\n");
  };
  if (text.includes("FILES_HOLD")) {
    send({ content: "FILES_WAIT" });
    fixture.held.add(finish);
    response.on("close", () => fixture.held.delete(finish));
  } else finish();
}

export async function runComposerFilesAcceptance({
  page,
  pid,
  workspace,
  scratch,
  endpoint,
  call,
  state,
  project,
  until,
  received,
  checks,
  shot,
  fixture,
  readCoreThread,
}) {
  const input = () => page.getByTestId("chat-input");
  const button = (name) => page.getByRole("button", { name, exact: true });
  const activeId = async () => page.getByTestId("areal-workbench").getAttribute("data-thread-id");
  const current = async () => project(await state()).state.threads[await activeId()];
  const send = async (text, executionWorkspace) => {
    if (text !== undefined) await input().fill(text);
    const count = received.length;
    const original = await activeId();
    const previous = new Set(
      original
        ? (await readCoreThread(original, executionWorkspace)).turns.map((turn) => turn.id)
        : [],
    );
    await button("发送").click();
    let turn;
    await until(async () => {
      const id = await activeId();
      if (!id || (original && id !== original) || received.length <= count) return false;
      const thread = await readCoreThread(id, executionWorkspace);
      turn = thread.turns.find(
        (item) =>
          !previous.has(item.id) &&
          item.status === "completed" &&
          thread.desktop?.receipts?.some(
            (receipt) =>
              receipt.method === "areal/turn/start" && receipt.result?.turn?.id === item.id,
          ),
      );
      return turn;
    }, "file input completed").catch(async (error) => {
      // 超时时带上卡在哪一步：模型请求没发出、轮次没结束，还是提交还挂着。
      const thread = await current();
      throw new Error(
        `file input did not complete: ${JSON.stringify({
          requests: received.length - count,
          thread: await activeId(),
          turns: thread?.turns.length,
          last: thread?.turns.at(-1)?.status,
          pending: project(await state()).pending.length,
          draft: await input().textContent(),
          sendDisabled: await button("发送")
            .isDisabled()
            .catch(() => null),
        })}`,
        { cause: error },
      );
    });
    await page.waitForFunction(
      () => !document.querySelector('[data-testid="chat-input"]')?.textContent,
    );
    await page.locator(`[data-turn-id="${turn.id}"][data-turn-status="completed"]`).waitFor();
    await page.getByTestId("pending-message").waitFor({ state: "hidden" });
    await until(async () => project(await state()).pending.length === 0, "submission settled");
    return turn;
  };
  const users = (body) =>
    (body.messages ?? body.input)
      .filter(
        (message) =>
          message.role === "user" &&
          !textOf(message).startsWith("AReaL runtime context (not a user request):"),
      )
      .map(textOf);
  await mkdir(join(workspace, "mention-files"));
  await writeFile(join(workspace, "mention-root.txt"), "MENTION_ROOT\n");
  await writeFile(join(workspace, "mention-files/balanced(中文(bar)).ts"), "MENTION_BALANCED\n");
  await writeFile(join(workspace, "mention-files/nested.ts"), "MENTION_NESTED\n");
  await writeFile(join(workspace, "mention-files/other.ts"), "MENTION_OTHER\n");
  const fileGroup = () => page.getByRole("group", { name: "文件", exact: true });
  const fileOptions = () => fileGroup().getByRole("option");
  const rootFile = () => fileOptions().filter({ hasText: "mention-root.txt" });
  const nestedFile = () => fileOptions().filter({ hasText: "nested.ts" });
  const assertInlineFileHover = async (identifier, absolutePath, screenshot) => {
    await identifier.waitFor();
    const hovered = await identifier.elementHandle();
    // 悬停提示遇到任何滚动都会收起；记下悬停后的滚动，超时时一并报出。
    await page.evaluate(() => {
      const start = performance.now();
      const scrolls = (window.__hoverScrolls = []);
      document.addEventListener(
        "scroll",
        (event) => {
          const target = event.target instanceof Element ? event.target : null;
          if (scrolls.length < 8)
            scrolls.push({
              ms: Math.round(performance.now() - start),
              target: target ? `${target.tagName}.${target.className}`.slice(0, 120) : "document",
            });
        },
        { capture: true, passive: true },
      );
    });
    await hovered.evaluate((element) => {
      const probe = (window.__hoverPointerProbe = { events: [], point: null });
      const onPointer = (event) => {
        probe.point = { x: event.clientX, y: event.clientY };
        if (probe.events.length < 12)
          probe.events.push({
            type: event.type,
            targetIsReference: element === event.target || element.contains(event.target),
          });
      };
      for (const name of ["pointermove", "pointerover", "pointerout"])
        document.addEventListener(name, onPointer, true);
      window.__hoverPointerCleanup = () => {
        for (const name of ["pointermove", "pointerover", "pointerout"])
          document.removeEventListener(name, onPointer, true);
      };
    });
    await identifier.hover();
    const tooltip = page.getByRole("tooltip").filter({ hasText: absolutePath });
    await tooltip.waitFor().catch(async (error) => {
      // 超时时带上当时实际显示的提示和悬停目标的去向，区分“没弹出”“路径不对”和“目标被重建”。
      const shown = await page.getByRole("tooltip").allTextContents();
      const target = await hovered.evaluate((element) => {
        const rect = element.getBoundingClientRect();
        const probe = window.__hoverPointerProbe;
        const hit = probe.point && document.elementFromPoint(probe.point.x, probe.point.y);
        return {
          connected: element.isConnected,
          hover: element.matches(":hover"),
          rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
          point: probe.point,
          hitIsReference: !!hit && (hit === element || element.contains(hit)),
          hitTag: hit?.tagName ?? null,
          pageFocused: document.hasFocus(),
          activeRole: document.activeElement?.getAttribute("role"),
          events: probe.events,
        };
      });
      const scrolls = await page.evaluate(() => window.__hoverScrolls);
      throw new Error(
        `expected path tooltip ${absolutePath}, shown ${JSON.stringify(shown)}, target ${JSON.stringify(target)}, scrolls ${JSON.stringify(scrolls)}`,
        { cause: error },
      );
    });
    await page.evaluate(() => window.__hoverPointerCleanup());
    assert.equal(
      await tooltip.textContent(),
      absolutePath,
      "R-COMPOSERSURFACE-007 exposes the full active workspace path on hover",
    );
    if (screenshot) await shot(screenshot);
    await page.mouse.move(0, 0);
    await tooltip.waitFor({ state: "hidden" });
  };
  const assertNoReferenceAttachment = async () => {
    assert.equal(
      await page.getByTestId("composer-attachment").count(),
      0,
      "R-COMPOSERSURFACE-007 keeps project references out of attachment cards",
    );
  };
  const mentionCount = received.length;
  await input().fill("@");
  await page.getByTestId("composer-catalog").waitFor();
  // R-COMPOSERSURFACE-007：裸 @ 直接列出项目根目录。
  await fileGroup().waitFor();
  assert.equal(await page.getByTestId("composer-catalog").getByRole("textbox").count(), 0);
  assert.equal(await input().textContent(), "@");
  await shot("files-at-empty-query-draft");
  await input().pressSequentially("mention-root");
  await rootFile().waitFor();
  assert.equal(await input().textContent(), "@mention-root");
  assert.equal(await input().evaluate((element) => element === document.activeElement), true);
  assert.equal(
    await page.getByTestId("composer-catalog").getByRole("group").last().getAttribute("aria-label"),
    "文件",
  );
  await input().fill("@");
  await fileGroup().waitFor();
  assert.equal(await input().textContent(), "@");
  await input().pressSequentially("mention-root");
  await rootFile().waitFor();
  const menuBox = await page.getByTestId("composer-catalog").boundingBox();
  const editorBox = await input().boundingBox();
  assert(
    menuBox && editorBox && menuBox.y + menuBox.height <= editorBox.y + 2,
    "file popup sits above the editor",
  );
  await shot("files-at-root-draft");
  await rootFile().click();
  await input().locator('[data-mention-category="files"]').waitFor();
  assert.equal(await input().textContent(), "mention-root.txt ");
  await assertNoReferenceAttachment();
  await assertInlineFileHover(
    input().locator('[data-mention-category="files"]'),
    join(workspace, "mention-root.txt"),
    "files-inline-root-path-hover",
  );
  assert.equal(received.length, mentionCount);
  await input().fill("@mention-files/nested");
  await nestedFile().waitFor();
  assert.equal(await fileOptions().count(), 1);
  assert((await nestedFile().textContent()).includes("mention-files"));
  await input().press("Tab");
  await input().locator('[data-mention-category="files"]').waitFor();
  assert.equal(received.length, mentionCount);
  await input().fill("@this-file-does-not-exist");
  await page.getByText("未找到文件，可继续输入文件名或相对路径", { exact: true }).waitFor();
  await input().press("Enter");
  assert.equal(received.length, mentionCount);
  assert.equal(await input().textContent(), "@this-file-does-not-exist");
  await input().press("Escape");
  await page.getByTestId("composer-catalog").waitFor({ state: "hidden" });
  await input().fill("");
  checks.push(
    "new draft bare @ hides files and popup search; inline query reveals files in the last group, pointer and path-query Tab insert file chips without sending; empty and Escape preserve input",
  );
  const original = "PKG_CONFIG=中文\nexport const text = `原文 <xml> \\n`;\n";
  await page.locator("input[type=file]").setInputFiles({
    name: "中文.ts",
    mimeType: "application/typescript",
    buffer: Buffer.from(original),
  });
  await shot("files-text-card-draft");
  let turn = await send("FILES_FIRST");
  const tid = await activeId();
  const file = turn.items
    .find((item) => item.type === "userMessage")
    .content.find((part) => part.type === "file");
  assert.equal(file.name, "中文.ts");
  assert.equal(file.mime_type, "text/plain");
  assert(users(received.at(-1)).at(-1).includes(original));
  const bytes = await call("media", {
    projectId: pid,
    threadId: tid,
    operation: "read",
    uri: file.url,
  });
  assert.equal(Buffer.from(Object.values(bytes.bytes)).toString("utf8"), original);
  checks.push(
    "new-draft picker fixture transfers named UTF-8 source as original File/blob, complete text reaches Chat Completions",
  );

  await input().fill("");
  await input().pressSequentially("前缀 @mention-files/");
  await nestedFile().waitFor();
  const beforeKeyboardMention = received.length;
  await input().press("ArrowDown");
  await input().press("ArrowUp");
  const selectedFile = await fileGroup()
    .locator('[aria-selected="true"] .composer-catalog-name')
    .textContent();
  assert.equal(selectedFile, "balanced(中文(bar)).ts");
  await input().press("Enter");
  assert.equal(received.length, beforeKeyboardMention);
  assert.equal(await input().textContent(), `前缀 ${selectedFile} `);
  await assertNoReferenceAttachment();
  await assertInlineFileHover(
    input().locator('[data-mention-category="files"]'),
    join(workspace, "mention-files", selectedFile),
  );
  await createProjectConversation(page, "workspace");
  await selectConversation(page, tid);
  // 返回对话会异步读取上一轮附件；等实际卡片出现再对后续消息进行悬停。
  await page.getByTestId("user-attachments").getByText("中文.ts", { exact: true }).waitFor();
  await input().locator('[data-mention-category="files"]').waitFor();
  assert.equal(await input().textContent(), `前缀 ${selectedFile} `);
  await assertInlineFileHover(
    input().locator('[data-mention-category="files"]'),
    join(workspace, "mention-files", selectedFile),
    "files-inline-restored-path-hover",
  );
  turn = await send();
  assert.equal(
    turn.items
      .find((item) => item.type === "userMessage")
      .content.some((part) => part.type === "file"),
    false,
  );
  const sentReference = page
    .locator(".user-message-body .markdown-file-reference")
    .filter({ hasText: selectedFile })
    .last();
  assert(
    ["inline", "inline-block", "inline-flex"].includes(
      await sentReference.evaluate((element) => getComputedStyle(element).display),
    ),
    "R-COMPOSERSURFACE-007 keeps the file identifier in inline formatting",
  );
  await assertInlineFileHover(
    sentReference,
    join(workspace, "mention-files", selectedFile),
    "files-inline-sent-path-hover",
  );
  await assertNoReferenceAttachment();
  assert(
    users(received.at(-1)).at(-1).includes(`[${selectedFile}](<./mention-files/${selectedFile}>)`),
  );
  assert(!users(received.at(-1)).at(-1).includes(workspace));
  checks.push(
    "R-COMPOSERSURFACE-007 main chat restores and sends inline file identifiers with full absolute hover paths, no upload cards or file payload, and canonical workspace-relative Markdown",
  );

  await page.evaluate(() => {
    globalThis.filesHoldSearch = "mention-files/nested";
    globalThis.filesSearchEntered = false;
    globalThis.filesSearchCompleted = false;
  });
  await input().fill("@mention-files/nested");
  await until(
    async () => page.evaluate(() => globalThis.filesSearchEntered),
    "file search held at privileged boundary",
  );
  await input().fill("@mention-files/other");
  await fileOptions().filter({ hasText: "other.ts" }).waitFor();
  assert.equal(await nestedFile().count(), 0);
  await page.evaluate(() => globalThis.filesReleaseSearch());
  await until(
    async () => page.evaluate(() => globalThis.filesSearchCompleted),
    "old file search completed",
  );
  assert.equal(await nestedFile().count(), 0);
  assert.equal(await fileOptions().count(), 1);
  await input().press("Escape");
  await input().fill("");
  checks.push("late query response cannot replace current selectable file results");

  await page.evaluate(() => {
    globalThis.filesFailSearch = "mention-files/nested";
  });
  await input().fill("@mention-files/nested");
  await page.getByRole("alert").filter({ hasText: "无法搜索工作区文件，请重试" }).waitFor();
  assert.equal(await fileOptions().count(), 0);
  await fileGroup().getByRole("button", { name: "重试", exact: true }).click();
  await nestedFile().waitFor();
  await input().press("Escape");
  await input().fill("@" + "x".repeat(257));
  await page.getByRole("alert").filter({ hasText: "文件搜索最多支持 256 个字符" }).waitFor();
  await input().press("Escape");
  await input().fill("");
  checks.push(
    "failed file search exposes localized retry, retry recovers the matching file, and oversized queries remain editable",
  );

  await Promise.all(
    Array.from({ length: 105 }, (_, index) =>
      writeFile(
        join(workspace, `mention-files/limited-${String(index).padStart(3, "0")}.txt`),
        "LIMITED\n",
      ),
    ),
  );
  await input().fill("@mention-files/limited-");
  await page.getByText("仅显示部分文件，请缩小搜索范围", { exact: true }).waitFor();
  assert.equal(await fileOptions().count(), 100);
  await shot("files-at-bounded-results");
  await input().press("Escape");
  await input().fill("");
  checks.push(
    "workspace file picker bounds visible results to 100 and identifies incomplete results",
  );

  const injectFile = async (kind, name, mime, text) =>
    input().evaluate(
      (element, fixture) => {
        const transfer = new DataTransfer();
        transfer.items.add(new File([fixture.text], fixture.name, { type: fixture.mime }));
        const event =
          fixture.kind === "paste"
            ? new ClipboardEvent("paste", {
                clipboardData: transfer,
                bubbles: true,
                cancelable: true,
              })
            : new DragEvent("drop", { dataTransfer: transfer, bubbles: true, cancelable: true });
        element.dispatchEvent(event);
      },
      { kind, name, mime, text },
    );
  for (const [kind, name, mime, text] of [
    ["paste", "config.yaml", "application/yaml", "yaml: 中文\n"],
    ["drop", "mime-empty", "", "MZ_SOURCE=valid UTF-8\n"],
  ]) {
    await injectFile(kind, name, mime, text);
    await button(`移除附件 ${name}`).waitFor();
    turn = await send(`FILES_${kind}`);
    assert(users(received.at(-1)).at(-1).includes(text));
    assert.equal(
      turn.items
        .find((item) => item.type === "userMessage")
        .content.find((part) => part.type === "file").mime_type,
      "text/plain",
    );
  }
  checks.push(
    "clipboard file and browser byte drop share canonical MIME and exact source projection",
  );
  const formats = [
    ["data.json", "application/json", '{"中文":true}\n'],
    ["table.csv", "text/csv", "name,value\n中文,1\n"],
    ["readme.md", "text/markdown", "# 中文\n原文\n"],
  ];
  await page
    .locator("input[type=file]")
    .setInputFiles(
      formats.map(([name, mimeType, text]) => ({ name, mimeType, buffer: Buffer.from(text) })),
    );
  await send("FILES_FORMATS");
  for (const [, , text] of formats) assert(users(received.at(-1)).at(-1).includes(text));

  for (const [name, mimeType, buffer] of [
    ["nul.txt", "text/plain", Buffer.from([65, 0, 66])],
    ["bad.ts", "application/typescript", Buffer.from([0xff, 0xfe])],
    ["zip.txt", "text/plain", Buffer.from("PK\x03\x04fake archive")],
    ["fake.png", "image/png", Buffer.from("looks textual")],
    ["empty.txt", "text/plain", Buffer.alloc(0)],
  ]) {
    const count = received.length,
      turns = (await readCoreThread(await activeId())).turns.length;
    await input().fill("FILES_REFUSAL_DRAFT");
    await page.locator("input[type=file]").setInputFiles({ name, mimeType, buffer });
    await button("发送").click();
    await page
      .getByRole("alert")
      .filter({ hasText: /不支持|UTF-8|unsupported|binary|附件必须/ })
      .first()
      .waitFor();
    assert.equal(received.length, count);
    assert.equal((await readCoreThread(await activeId())).turns.length, turns);
    assert.equal(await input().textContent(), "FILES_REFUSAL_DRAFT");
    await button(`移除附件 ${name}`).click();
  }
  await input().fill("FILES_BUDGET_DRAFT");
  await page.locator("input[type=file]").setInputFiles({
    name: "limit.txt",
    mimeType: "text/plain",
    buffer: Buffer.alloc(1024 * 1024, 65),
  });
  const budgetRequests = received.length;
  await button("发送").click();
  await page.getByRole("alert").filter({ hasText: "输入内容超过 1 MiB" }).first().waitFor();
  assert.equal(received.length, budgetRequests);
  assert.equal(await input().textContent(), "FILES_BUDGET_DRAFT");
  await button("移除附件 limit.txt").click();
  await input().fill("");
  checks.push(
    "UTF-8, controls, binary signature, explicit MIME mismatch, empty input and aggregate label budget refuse without consuming drafts",
  );

  await mkdir(join(workspace, "目录"));
  await writeFile(join(workspace, "目录/now.txt"), "BEFORE_DIRECTORY_REFERENCE\n");
  await writeFile(join(scratch, "outside.txt"), "OUTSIDE");
  await symlink(scratch, join(workspace, "escape"));
  await button("添加功能与 Skills").click();
  await page.getByRole("option").filter({ hasText: "工作区文件与文件夹" }).click();
  const folder = page.getByRole("treeitem", { name: "目录", exact: true });
  await folder.waitFor();
  await folder.click({ button: "right" });
  await page.getByRole("menuitem", { name: "添加到对话", exact: true }).click();
  await page.waitForFunction(() =>
    document.querySelector('[data-testid="chat-input"]')?.textContent.includes("目录"),
  );
  await shot("files-folder-reference-draft");
  await writeFile(
    join(workspace, "目录/now.txt"),
    "AFTER_DIRECTORY_REFERENCE_CURRENT_RUNTIME_BYTES\n",
  );
  await input().press("End");
  await page.keyboard.type(" FILES_LIVE_DIRECTORY");
  const liveTurn = await send();
  const read = liveTurn.items.find(
    (item) => item.type === "dynamicToolCall" && item.tool === "fs_read",
  );
  assert.equal(read?.success, true);
  assert.equal(read?.execution.backend, "runtime");
  assert(JSON.stringify(read).includes("AFTER_DIRECTORY_REFERENCE_CURRENT_RUNTIME_BYTES"));
  await shot("files-workspace-folder");
  checks.push(
    "discoverable workspace tree context action inserts a live directory reference and actual Runtime fs_read sees subsequent file changes",
  );
  const payload = {
    type: "directory",
    workspacePath: workspace,
    path: `${workspace}/目录`,
    relativePath: "目录",
    name: "目录",
  };
  const dropReference = async (value) =>
    input().evaluate((element, payload) => {
      const transfer = new DataTransfer();
      transfer.setData("application/x-areal-workspace-file", JSON.stringify(payload));
      transfer.setData("text/plain", "MUST_NOT_FALL_THROUGH");
      element.dispatchEvent(
        new DragEvent("drop", { dataTransfer: transfer, bubbles: true, cancelable: true }),
      );
    }, value);
  await dropReference(payload);
  await page.waitForFunction(() =>
    document.querySelector('[data-testid="chat-input"]')?.textContent.includes("目录"),
  );
  await input().fill("");
  for (const bad of [
    { ...payload, workspacePath: scratch },
    { ...payload, path: `${workspace}/../outside`, relativePath: "../outside", name: "outside" },
    { ...payload, path: `${workspace}/escape`, relativePath: "escape", name: "escape" },
    { ...payload, type: "file" },
    {},
  ]) {
    await dropReference(bad);
    await page
      .getByRole("alert")
      .filter({ hasText: /工作区|引用|变化/ })
      .first()
      .waitFor();
    assert.equal(await input().textContent(), "");
  }
  checks.push(
    "workspace internal drag validates identity, relative path, kind and privileged symlink containment; invalid custom payload never inserts plaintext",
  );

  // CDP 文件拖放提供带原生路径的 File，粘贴场景复用该原生 DataTransfer。
  const cdp = await page.context().newCDPSession(page);
  for (const kind of ["drop", "paste"]) {
    if (kind === "paste") {
      await input().evaluate((element) => {
        element.addEventListener(
          "drop",
          (event) => {
            event.preventDefault();
            event.stopImmediatePropagation();
            element.dispatchEvent(
              new ClipboardEvent("paste", {
                clipboardData: event.dataTransfer,
                bubbles: true,
                cancelable: true,
              }),
            );
          },
          { capture: true, once: true },
        );
      });
    }
    const bounds = await input().boundingBox();
    assert.ok(bounds);
    const position = { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
    const data = { items: [], files: [join(workspace, "目录")], dragOperationsMask: 1 };
    await cdp.send("Input.dispatchDragEvent", { type: "dragEnter", ...position, data });
    await cdp.send("Input.dispatchDragEvent", { type: "drop", ...position, data });
    await page.waitForFunction(() =>
      document.querySelector('[data-testid="chat-input"]')?.textContent.includes("目录"),
    );
    await input().fill("");
  }
  await cdp.detach();
  checks.push(
    "native-path directory drag and synthetic paste of its native DataTransfer resolve a workspace reference through Electron",
  );

  await page.evaluate(() => {
    globalThis.filesHoldList = true;
    globalThis.filesListEntered = false;
    globalThis.filesListCompleted = false;
  });
  await input().fill("FILES_STALE_DRAFT");
  const beforePending = received.length;
  await dropReference(payload);
  await until(
    async () => page.evaluate(() => globalThis.filesListEntered),
    "workspace validation boundary held",
  );
  assert.equal(await button("发送").isDisabled(), true);
  await input().press("Enter");
  assert.equal(received.length, beforePending);
  await createProjectConversation(page, "workspace");
  await selectConversation(page, tid);
  await page.evaluate(() => globalThis.filesReleaseList());
  await until(
    async () => page.evaluate(() => globalThis.filesListCompleted),
    "delayed privileged workspace listing completed",
  );
  await page.getByText("正在确认工作区引用…", { exact: true }).waitFor({ state: "hidden" });
  assert.equal(await input().textContent(), "FILES_STALE_DRAFT");
  await input().fill("");
  checks.push(
    "pending workspace validation disables sending; A-to-B-to-A navigation rejects the old completion",
  );

  const beforeHold = new Set((await readCoreThread(tid)).turns.map((turn) => turn.id));
  await input().fill("FILES_HOLD");
  await button("发送").click();
  let active;
  await until(async () => {
    const thread = await readCoreThread(tid);
    active = thread.turns.find((turn) => !beforeHold.has(turn.id) && turn.status === "inProgress");
    return fixture.held.size && active;
  }, "active fixture stream");
  // 等渲染端完成本轮发送的 pending 投影，避免外部文件投放被 editorDisabled 吞掉。
  await page.locator(`[data-turn-id="${active.id}"][data-turn-status="inProgress"]`).waitFor();
  await page.getByTestId("pending-message").waitFor({ state: "hidden" });
  await until(async () => project(await state()).pending.length === 0, "hold submission settled");
  await injectFile("drop", "queue.json", "application/json", '{"queue":"完整"}\n');
  await button("移除附件 queue.json").waitFor();
  await input().fill("FILES_QUEUED");
  await button("发送").click();
  const pending = async () => {
    const queue = (await readCoreThread(tid)).desktop?.queue;
    assert.ok(queue && Array.isArray(queue.items), "Core queue is present");
    return queue;
  };
  await until(
    async () => (await pending()).items.some((item) => item.status === "pending"),
    "text file enqueued",
  );
  const queued = (await pending()).items.find((item) => item.status === "pending");
  const originalQueueFile = queued.input.find((part) => part.type === "file");
  assert.ok(originalQueueFile?.url, "queued message preserved dropped queue.json attachment");
  const editQueued = async () => {
    await page
      .locator(".composer-queue-row")
      .filter({ hasText: "FILES_QUEUED" })
      .getByRole("button", { name: /更多操作/ })
      .click();
    await page.getByRole("menuitem", { name: "编辑消息", exact: true }).click();
    await page.waitForFunction(
      (key) => JSON.parse(localStorage.getItem(`${key}:queue-edit`) ?? "null")?.phase === "editing",
      `areal-gui:draft:${pid}:${tid}`,
    );
  };
  await input().fill("FILES_NORMAL_DRAFT");
  await editQueued();
  await page.evaluate(() => {
    globalThis.filesHoldList = true;
    globalThis.filesListEntered = false;
    globalThis.filesListCompleted = false;
  });
  await dropReference(payload);
  await until(
    async () => page.evaluate(() => globalThis.filesListEntered),
    "queue reference validation held",
  );
  await button("取消").click();
  await page.waitForFunction(
    (key) => !localStorage.getItem(`${key}:queue-edit`),
    `areal-gui:draft:${pid}:${tid}`,
  );
  await page.evaluate(() => globalThis.filesReleaseList());
  await until(
    async () => page.evaluate(() => globalThis.filesListCompleted),
    "delayed privileged workspace listing completed",
  );
  await page.getByText("正在确认工作区引用…", { exact: true }).waitFor({ state: "hidden" });
  assert.equal(await input().textContent(), "FILES_NORMAL_DRAFT");
  checks.push(
    "canceling queue edit invalidates its pending directory reference and preserves the restored normal draft",
  );
  await editQueued();
  await injectFile("paste", "edit.yaml", "application/yaml", "edited: 完整\n");
  await button("移除附件 edit.yaml").waitFor();
  await input().fill("FILES_QUEUE_EDITED");
  await button("保存").click();
  await until(
    async () =>
      (await pending()).items.some(
        (item) =>
          item.id === queued.id && item.input.some((part) => part.text === "FILES_QUEUE_EDITED"),
      ),
    "queued file edit accepted",
  );
  const edited = (await pending()).items.find((item) => item.id === queued.id);
  assert(edited.input.some((part) => part.type === "file" && part.url === originalQueueFile.url));
  assert(edited.input.some((part) => part.name === "edit.yaml"));
  await page.waitForFunction(
    (key) => !localStorage.getItem(`${key}:queue-edit`),
    `areal-gui:draft:${pid}:${tid}`,
  );
  const savedQueue = await call("queue", { projectId: pid, threadId: tid });
  assert.equal(savedQueue.paused, false, "saving the edit resumes its queue");
  await call("steer", {
    projectId: pid,
    threadId: tid,
    expectedTurnId: active.id,
    text: "FILES_STEER",
    attachments: [{ type: "file", url: file.url, name: file.name, mimeType: "application/pdf" }],
  });
  for (const finish of fixture.held) finish();
  await until(async () => {
    const thread = await readCoreThread(tid);
    const item = thread.desktop?.queue?.items?.find((entry) => entry.id === queued.id);
    const turn = thread.turns.find((entry) => entry.id === item?.turnId);
    return (
      item?.status === "completed" &&
      turn?.status === "completed" &&
      turn.items.some(
        (entry) => entry.type === "userMessage" && textOf(entry).includes("FILES_QUEUE_EDITED"),
      )
    );
  }, "queue activation completed");
  await page.getByTestId("pending-message").waitFor({ state: "hidden" });
  const queuedRequest = received.findLast((body) =>
    users(body).some((text) => text.includes("FILES_QUEUE_EDITED")),
  );
  assert(queuedRequest && JSON.stringify(queuedRequest).includes("edited: 完整"));
  assert(users(queuedRequest).some((text) => text.includes('{"queue":"完整"}')));
  assert(
    received.some((body) =>
      users(body).some((text) => text.includes("FILES_STEER") && text.includes(original)),
    ),
  );
  checks.push(
    "send, steer, queue admission, edit with retained and new files, and activation share text projection and authoritative MIME",
  );

  const source = await readCoreThread(tid);
  const fork = await call("fork", {
    projectId: pid,
    sourceThreadId: tid,
    anchor: { turnId: source.turns.at(-1).id, boundary: "after" },
    workspaceMode: "sharedCurrent",
  });
  await selectConversation(page, fork.threadId);
  await send("FILES_FORK_REPLAY");
  assert(users(received.at(-1)).some((text) => text.includes(original)));
  const forkTurnsBeforeCrossThread = (await readCoreThread(fork.threadId)).turns.length;
  const receivedBeforeCrossThread = received.length;
  const crossThread = await page.evaluate(
    async (params) => {
      const observer = globalThis[Symbol.for("areal.host.read")];
      if (typeof observer?.call === "function") {
        try {
          return { ok: true, value: await observer.call("send", params) };
        } catch (error) {
          return {
            ok: false,
            error: {
              code: error?.code ?? "internalError",
              message: error?.message ?? String(error),
            },
          };
        }
      }
      return window.arealDesktop.command("send", params);
    },
    {
      projectId: pid,
      threadId: fork.threadId,
      text: "FILES_CROSS_THREAD",
      attachments: [{ type: "file", url: file.url, name: file.name, mimeType: "text/plain" }],
    },
  );
  assert.equal(crossThread.ok, false);
  assert.equal(crossThread.error.code, "INVALID_PARAMS", JSON.stringify(crossThread.error));
  assert.equal(
    (await readCoreThread(fork.threadId)).turns.length,
    forkTurnsBeforeCrossThread,
    "cross-thread upload rejection must not create a turn",
  );
  assert.equal(
    received.length,
    receivedBeforeCrossThread,
    "cross-thread upload rejection must not reach the model",
  );
  checks.push(
    "frozen fork replays text File without File capability; submitting another thread's upload still fails",
  );
  await selectConversation(page, tid);
  const providers = await call("manage", { projectId: pid, operation: "providers" });
  const responsesProviderRevision =
    providers.data.find((provider) => provider.id === "files-responses")?.revision ?? 0;
  assert(Number.isSafeInteger(responsesProviderRevision));
  await call("manage", {
    projectId: pid,
    operation: "providerSave",
    expectedRevision: responsesProviderRevision,
    provider: {
      id: "files-responses",
      revision: responsesProviderRevision,
      protocol: "responses",
      endpoint: endpoint.replace("chat/completions", "responses"),
      models: ["files-responses"],
      parameters: {},
    },
  });
  await until(
    (s) => project(s).models.some((model) => model.providerId === "files-responses"),
    "Responses model catalog",
  );
  const configureModel = async (model) => {
    const trigger = page.getByTestId("composer-model-trigger");
    await trigger.click();
    await page.getByRole("tab", { name: model.providerId, exact: true }).click();
    await page
      .getByRole("tabpanel", { name: model.providerId, exact: true })
      .getByRole("radio", { name: model.modelId, exact: true })
      .click();
    await page.keyboard.press("Escape");
    await until(async () => {
      const label = await trigger.innerText();
      return label.includes(model.modelId) && (await trigger.isEnabled());
    }, `Composer applies ${model.modelId}`);
  };
  await configureModel({ providerId: "files-responses", modelId: "files-responses" });
  await page.locator("input[type=file]").setInputFiles({
    name: "response.md",
    mimeType: "text/markdown",
    buffer: Buffer.from("# Responses 中文\nALL_BYTES\n"),
  });
  await send("FILES_RESPONSES");
  const responseRequest = received.at(-1);
  assert(Array.isArray(responseRequest.input));
  assert(users(responseRequest).at(-1).includes("# Responses 中文\nALL_BYTES\n"));
  assert(users(responseRequest).some((text) => text.includes(original)));
  assert.equal(
    responseRequest.input
      .flatMap((message) => message.content ?? [])
      .some((part) => part.type === "input_file"),
    false,
  );
  await configureModel({ providerId: "fixture-provider", modelId: "fixture" });
  await send("FILES_BACK_TO_CHAT");
  assert(users(received.at(-1)).some((text) => text.includes("# Responses 中文\nALL_BYTES\n")));
  checks.push(
    "Responses receives exact input_text with original history retained, and switching back to text-only Chat Completions replays it",
  );
  const { threadId: worktreeThreadId } = await call("create", {
    projectId: pid,
    requestId: randomUUID(),
    worktree: { mode: "worktree", ref: "main" },
    profile: { id: "standard", revision: "v1" },
    options: { permissionPreset: "fullAccess" },
  });
  await selectCreatedConversation(page, pid, worktreeThreadId);
  const worktreeDirectory = (await current()).worktree?.directory;
  assert(
    worktreeDirectory && worktreeDirectory !== workspace,
    "new conversation owns a real separate Git worktree",
  );
  await mkdir(join(workspace, "mention-route-main"));
  await mkdir(join(worktreeDirectory, "mention-route-worktree"));
  await writeFile(join(workspace, "mention-route-main/shared.ts"), "MAIN_TREE_ONLY\n");
  await writeFile(join(worktreeDirectory, "mention-route-worktree/shared.ts"), "WORKTREE_ONLY\n");
  await input().fill("@mention-route-");
  await fileOptions().filter({ hasText: "mention-route-worktree" }).waitFor();
  assert.equal(await fileOptions().filter({ hasText: "mention-route-main" }).count(), 0);
  await shot("files-at-real-worktree");
  await input().press("Enter");
  await assertNoReferenceAttachment();
  await assertInlineFileHover(
    input().locator('[data-mention-category="files"]'),
    join(worktreeDirectory, "mention-route-worktree/shared.ts"),
    "files-inline-worktree-input-path-hover",
  );
  await send(undefined, worktreeDirectory);
  await assertInlineFileHover(
    page
      .locator(".user-message-body .markdown-file-reference")
      .filter({ hasText: "shared.ts" })
      .last(),
    join(worktreeDirectory, "mention-route-worktree/shared.ts"),
    "files-inline-worktree-sent-path-hover",
  );
  assert(users(received.at(-1)).at(-1).includes("[shared.ts](./mention-route-worktree/shared.ts)"));
  await page.evaluate(() => {
    globalThis.filesHoldSearch = "mention-route-";
    globalThis.filesSearchEntered = false;
    globalThis.filesSearchCompleted = false;
  });
  await input().fill("@mention-route-");
  await until(
    async () => page.evaluate(() => globalThis.filesSearchEntered),
    "worktree search held before switching threads",
  );
  await selectConversation(page, tid);
  await input().fill("@mention-route-");
  await fileOptions().filter({ hasText: "mention-route-main" }).waitFor();
  assert.equal(await fileOptions().filter({ hasText: "mention-route-worktree" }).count(), 0);
  await page.evaluate(() => globalThis.filesReleaseSearch());
  await until(
    async () => page.evaluate(() => globalThis.filesSearchCompleted),
    "old worktree search completed after switching",
  );
  assert.equal(await fileOptions().filter({ hasText: "mention-route-worktree" }).count(), 0);
  assert.equal(await fileOptions().count(), 1);
  await input().press("Escape");
  await input().fill("");
  await selectConversation(page, worktreeThreadId);
  await input().fill("");
  await selectConversation(page, tid);
  checks.push(
    "real Git worktree file search uses the active thread root, distinguishes same-name files by parent path, sends the selected relative path, and rejects old-worktree responses after switching",
  );
  await page.evaluate(installHostTransportBarrier);
  await page.evaluate(() => {
    const fixture = (globalThis.composerUploadFixture = {
      uploads: [],
      sends: [],
      rejectSecond: true,
      dropSend: false,
      dropUpload: false,
    });
    const barrier = globalThis.createHostTransportBarrier((frame) => {
      const upload = frame.method === "attachment.upload" && frame.params?.offset === 0;
      const send = frame.method === "session.send" && frame.params?.text?.includes("FILES_UPLOAD_");
      if (!upload && !send) return null;
      const entry = {};
      if (upload) {
        const record = { threadId: frame.params.threadId, id: frame.id };
        fixture.uploads.push(record);
        entry.onResponse = (reply) => {
          if (reply.result?.attachment?.uri) record.uri = reply.result.attachment.uri;
        };
        if (fixture.rejectSecond && fixture.uploads.length === 2) {
          fixture.rejectSecond = false;
          // 此分支在 WebSocket.send 前拒绝；与下方实际已提交、回包丢失的分支分开。
          entry.reject = {
            code: "ATTACHMENT_UNSUPPORTED",
            message: "fixture second upload denied",
            submissionUnknown: false,
          };
          fixture.rejected = entry;
        } else if (fixture.dropUpload) {
          fixture.dropUpload = false;
          entry.response = "replace";
          entry.error = {
            code: "FIXTURE_LOST",
            message: "fixture dropped accepted response",
            submissionUnknown: true,
          };
          fixture.lostUpload = entry;
        }
      }
      if (send) {
        fixture.sends.push({ ...frame.params, requestId: frame.commandId, id: frame.id });
        if (fixture.dropSend) {
          fixture.dropSend = false;
          entry.holdRequest = true;
          entry.response = "replace";
          entry.error = {
            clientCode: "DISCONNECTED",
            message: "fixture dropped accepted response",
            submissionUnknown: true,
          };
          fixture.heldSend = entry;
        }
      }
      return entry;
    });
    fixture.restore = () => barrier.restore();
  });
  try {
    await createProjectConversation(page, "workspace");
    const worktreeToggle = page.getByRole("switch", {
      name: "在新工作树中工作",
      exact: true,
    });
    await page.evaluate(() => {
      const selector = 'button[aria-label="新会话工作区"]';
      const ids = new WeakMap();
      let nextId = 0;
      const id = (element) => {
        if (!element) return null;
        if (!ids.has(element)) ids.set(element, ++nextId);
        return ids.get(element);
      };
      const identify = (element) => {
        if (!(element instanceof Element)) return null;
        if (element.closest(selector)) return "worktree-trigger";
        if (element.closest(".worktree-picker")) return "worktree-picker";
        if (element.closest('[data-testid="composer-model-trigger"]')) return "model-trigger";
        if (element.closest(".composer-model-menu")) return "model-menu";
        if (element.closest('[data-testid="chat-input"]')) return "chat-input";
        return element.tagName;
      };
      const events = [];
      const record = (type, target, extra = {}) => {
        const trigger = document.querySelector(selector);
        if (events.length < 200)
          events.push({
            time: performance.now(),
            type,
            target: identify(target),
            triggerId: id(trigger),
            expanded: trigger?.getAttribute("aria-expanded") ?? null,
            focus: identify(document.activeElement),
            ...extra,
          });
      };
      const listener = (event) => record(event.type, event.target);
      const types = ["focusin", "focusout", "pointerdown", "click", "keydown"];
      for (const type of types) document.addEventListener(type, listener, true);
      const observer = new MutationObserver((mutations) => {
        for (const mutation of mutations) {
          if (mutation.type === "attributes" && mutation.target.matches(selector))
            record("expanded", mutation.target, {
              changedTriggerId: id(mutation.target),
              previousExpanded: mutation.oldValue,
            });
          for (const [kind, nodes] of [
            ["removed", mutation.removedNodes],
            ["added", mutation.addedNodes],
          ])
            for (const node of nodes) {
              if (!(node instanceof Element)) continue;
              const trigger = node.matches(selector) ? node : node.querySelector(selector);
              if (trigger) record(kind, trigger, { changedTriggerId: id(trigger) });
            }
        }
      });
      observer.observe(document.body, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeOldValue: true,
        attributeFilter: ["aria-expanded"],
      });
      record("start", document.activeElement);
      globalThis.worktreePickerDiagnostic = {
        events,
        stop: () => {
          observer.disconnect();
          for (const type of types) document.removeEventListener(type, listener, true);
        },
      };
    });
    try {
      // 执行工作树使用同一启动配置；此前直接写入源 Core 的测试供应商不会随之复制。
      await configureModel({ providerId: "fixture", modelId: "fixture" });
      await button("新会话工作区").click();
      await until(
        async () => !(await worktreeToggle.isDisabled()),
        "upload worktree options ready",
      );
    } catch (error) {
      const events = await page
        .evaluate(() => globalThis.worktreePickerDiagnostic.events)
        .catch(() => null);
      if (events)
        await writeFile(
          join(scratch, "files-worktree-picker-events.json"),
          JSON.stringify(events, null, 2),
        ).catch((cause) => console.error("worktree picker diagnostic write failed", cause));
      throw error;
    } finally {
      await page.evaluate(() => globalThis.worktreePickerDiagnostic.stop()).catch(() => {});
    }
    if ((await worktreeToggle.getAttribute("aria-checked")) !== "true")
      await worktreeToggle.click();
    await page.keyboard.press("Escape");
    await page.locator("input[type=file]").setInputFiles([
      { name: "receipt-first.txt", mimeType: "text/plain", buffer: Buffer.from("FIRST_RECEIPT") },
      { name: "receipt-second.txt", mimeType: "text/plain", buffer: Buffer.from("SECOND_RECEIPT") },
    ]);
    await input().fill("FILES_UPLOAD_TRANSFER");
    await button("发送").click();
    await page.waitForFunction(() => {
      const fixture = globalThis.composerUploadFixture;
      return (
        fixture.rejected?.rejectHit != null && fixture.rejected.rejectHit === fixture.uploads[1]?.id
      );
    });
    await page.locator('[data-upload-state="failed"]').waitFor();
    assert.equal(await page.locator('[data-upload-state="ready"]').count(), 1);
    const uploadThreadId = await activeId();
    const uploadWorkspace = (await current()).worktree?.directory;
    assert(uploadWorkspace !== workspace);
    assert(
      (await current()).worktree?.directory,
      "first send created an actual execution worktree",
    );
    const partial = (await readCoreThread(uploadThreadId, uploadWorkspace)).desktop;
    assert.deepEqual(partial.configuration.model, { providerId: "fixture", modelId: "fixture" });
    const firstUri = await page.evaluate(() => globalThis.composerUploadFixture.uploads[0].uri);
    assert.ok(firstUri, "the first upload has its original Core receipt");
    assert.deepEqual(
      partial.uploads.map((item) => item.uri),
      [firstUri],
    );
    assert.equal((await page.evaluate(() => globalThis.composerUploadFixture.sends)).length, 0);
    await shot("files-upload-partial-failure-worktree");
    await selectConversation(page, tid);
    await selectCreatedConversation(page, pid, uploadThreadId);
    assert.equal(await page.locator('[data-upload-state="ready"]').count(), 1);
    await page.getByRole("button", { name: "重试此附件", exact: true }).click();
    await until(
      async () => (await page.locator('[data-upload-state="ready"]').count()) === 2,
      "only failed attachment retry reaches ready",
    );
    await send(undefined, uploadWorkspace);
    const uploaded = await page.evaluate(() => globalThis.composerUploadFixture.uploads);
    assert.equal(
      await page.evaluate(() => globalThis.composerUploadFixture.rejected.rejectHit),
      uploaded[1].id,
    );
    assert.equal(uploaded.length, 3, "retry and final Send reuse the first worktree receipt");
    assert.equal(uploaded.filter((entry) => entry.uri).length, 2);
    assert(uploaded.every((entry) => entry.threadId === uploadThreadId));
    const sent = await page.evaluate(() => globalThis.composerUploadFixture.sends);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].attachments[0].url, uploaded[0].uri);
    assert.equal(sent[0].attachments[1].url, uploaded[2].uri);
    assert.equal(await page.getByTestId("composer-attachment").count(), 0);
    checks.push(
      "actual Core worktree first-send partial upload failure survives navigation, retries only the failed file and sends once with both original receipts",
    );

    await page.evaluate(
      ({ projectId, threadId }) => {
        const key = `areal-gui:draft:${projectId}:${threadId}`;
        const changes = [];
        const listener = (event) => {
          if (event.detail === key && changes.length < 20)
            changes.push({
              draft: localStorage.getItem(key),
              pending: localStorage.getItem(`${key}:pending`),
            });
        };
        window.addEventListener("areal-draft-change", listener);
        globalThis.__composerRecoveryChanges = changes;
        globalThis.__stopComposerRecoveryChanges = () =>
          window.removeEventListener("areal-draft-change", listener);
      },
      { projectId: pid, threadId: uploadThreadId },
    );
    await page.locator("input[type=file]").setInputFiles({
      name: "unknown.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("UNKNOWN_RECEIPT"),
    });
    await input().fill("FILES_UPLOAD_UNKNOWN");
    await page.evaluate(() => {
      globalThis.composerUploadFixture.dropSend = true;
    });
    await button("发送").click();
    await until(
      () =>
        page.evaluate(() => {
          const fixture = globalThis.composerUploadFixture;
          return fixture.heldSend?.requestHit === fixture.sends.at(-1)?.id &&
            fixture.sends.at(-1)?.requestId
            ? fixture.sends.at(-1)
            : null;
        }),
      "send held before admission to Core",
    );
    const heldSend = await page.evaluate(() => globalThis.composerUploadFixture.sends.at(-1));
    assert.equal(
      (await readCoreThread(uploadThreadId, uploadWorkspace)).turns.at(-1)?.status,
      "completed",
    );
    const heldOutcome = project(await state()).outcomes?.[heldSend.requestId];
    assert.ok(
      heldOutcome === undefined || heldOutcome.admissionState === "notFound",
      `held send must not be admitted before release: ${JSON.stringify(heldOutcome)}`,
    );
    assert.equal(
      (await readCoreThread(uploadThreadId, uploadWorkspace)).turns.some((turn) =>
        turn.items.some(
          (item) => item.type === "userMessage" && textOf(item).includes("FILES_UPLOAD_UNKNOWN"),
        ),
      ),
      false,
      "held send has not reached Core",
    );
    await call("reconcile", { projectId: pid });
    await call("open", { projectId: pid, threadId: uploadThreadId });
    await page.evaluate(() => globalThis.composerUploadFixture.heldSend.releaseRequest());
    try {
      await until(async () => {
        const snapshot = await state();
        const activeThreadId = await activeId();
        const outcome =
          project(snapshot).outcomes?.[heldSend.requestId] ??
          Object.values(project(snapshot).outcomes ?? {}).find(
            (entry) => entry.remote?.commandId === heldSend.requestId,
          );
        const authoritative = await readCoreThread(uploadThreadId, uploadWorkspace);
        return (
          activeThreadId === uploadThreadId &&
          !project(snapshot).pending.length &&
          outcome?.accepted === true &&
          (outcome.threadId === uploadThreadId ||
            outcome.operation?.target?.threadId === uploadThreadId ||
            outcome.remote?.target?.threadId === uploadThreadId) &&
          authoritative.turns.some(
            (turn) =>
              turn.status === "completed" &&
              turn.items.some(
                (item) =>
                  item.type === "userMessage" && textOf(item).includes("FILES_UPLOAD_UNKNOWN"),
              ),
          )
        );
      }, "accepted send restored in the original thread");
      await page.waitForFunction(
        () => !document.querySelector('[data-testid="chat-input"]')?.textContent,
      );
      await page.evaluate(async () => {
        for (let frame = 0; frame < 4; frame++)
          await new Promise((resolve) => requestAnimationFrame(resolve));
      });
      assert.equal(await input().textContent(), "", "settled send leaves the editor empty");
      assert.equal(await page.getByTestId("composer-attachment").count(), 0);
      assert.equal(
        await page.evaluate(
          (key) => localStorage.getItem(key) ?? "",
          `areal-gui:draft:${pid}:${uploadThreadId}`,
        ),
        "",
        "settled send leaves no stored draft text",
      );
      const changes = await page.evaluate(() => globalThis.__composerRecoveryChanges);
      assert.ok(changes.length, "draft consumers publish their change");
      assert.ok(
        changes.every((entry) => entry.draft !== "FILES_UPLOAD_UNKNOWN"),
        "draft change listeners never read the consumed text",
      );
    } catch (error) {
      const changes = await page.evaluate(() => {
        globalThis.__stopComposerRecoveryChanges();
        return globalThis.__composerRecoveryChanges;
      });
      const snapshot = await state();
      const activeThreadId = await activeId();
      const restored = project(snapshot).state.threads[uploadThreadId];
      await writeFile(
        join(scratch, "files-upload-reconcile-timeout.json"),
        JSON.stringify(
          {
            uploadThreadId,
            activeThreadId,
            pending: project(snapshot).pending,
            outcomes: project(snapshot).outcomes,
            core: project(snapshot).core,
            executionCore: restored?.executionCore,
            changes,
            draft: await page.evaluate(
              (prefix) =>
                Object.fromEntries(
                  Object.entries(localStorage).filter(
                    ([key]) => key === prefix || key.startsWith(`${prefix}:`),
                  ),
                ),
              `areal-gui:draft:${pid}:${uploadThreadId}`,
            ),
            thread: restored,
          },
          null,
          2,
        ),
      );
      throw error;
    }
    await page.evaluate(() => globalThis.__stopComposerRecoveryChanges());
    assert.equal(
      await page.evaluate(() => globalThis.composerUploadFixture.heldSend.responseHit),
      heldSend.id,
    );
    const unknownSends = await page.evaluate(() => globalThis.composerUploadFixture.sends);
    assert.equal(
      unknownSends.filter((entry) => entry.text.includes("FILES_UPLOAD_UNKNOWN")).length,
      1,
    );
    assert.equal((await page.evaluate(() => globalThis.composerUploadFixture.uploads)).length, 4);
    assert.equal(
      (await readCoreThread(uploadThreadId, uploadWorkspace)).turns
        .flatMap((turn) => turn.items)
        .filter(
          (item) => item.type === "userMessage" && textOf(item).includes("FILES_UPLOAD_UNKNOWN"),
        ).length,
      1,
    );
    checks.push(
      "lost accepted send response reconciles against the original real Core thread without another upload or message submission",
    );
    await shot("files-upload-reconciled");
    await page.locator("input[type=file]").setInputFiles({
      name: "unknown-upload.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("UNKNOWN_UPLOAD"),
    });
    await input().fill("FILES_UPLOAD_UNKNOWN_MEDIA");
    await page.evaluate(() => {
      globalThis.composerUploadFixture.dropUpload = true;
    });
    await button("发送").click();
    const unknownUpload = page.locator('[data-upload-state="unknown"]');
    await unknownUpload.waitFor();
    assert.equal(
      await unknownUpload.getByRole("button", { name: "重试此附件", exact: true }).count(),
      0,
    );
    await button("发送").click();
    await until(async () => !(await button("发送").isDisabled()), "unknown upload draft unlocked");
    assert.equal(
      await page.evaluate(() => globalThis.composerUploadFixture.lostUpload.responseHit),
      await page.evaluate(() => globalThis.composerUploadFixture.uploads.at(-1).id),
    );
    assert.equal((await page.evaluate(() => globalThis.composerUploadFixture.uploads)).length, 5);
    assert.equal((await page.evaluate(() => globalThis.composerUploadFixture.sends)).length, 2);
    assert.equal(await input().textContent(), "FILES_UPLOAD_UNKNOWN_MEDIA");
    await shot("files-upload-unknown-retained");
    await button("移除附件 unknown-upload.txt").click();
    assert.equal(await input().textContent(), "FILES_UPLOAD_UNKNOWN_MEDIA");
    await input().fill("");
    checks.push(
      "lost actual Core upload response keeps the file and body, removes retry, blocks another upload on Send, and permits explicit file removal",
    );
  } finally {
    await page.evaluate(() => globalThis.composerUploadFixture.restore());
  }
  await shot("files-complete");
}
