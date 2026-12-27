"use strict";
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { observeAx } = require("../../../packages/browser-automation/dist/modeBAx.cjs");
// Linux 的便携合同运行器预装 Chrome，不依赖 Playwright 的用户缓存。
const executablePath =
  process.platform === "linux" && require("node:fs").existsSync("/usr/bin/google-chrome")
    ? "/usr/bin/google-chrome"
    : undefined;
const query = "AI Agent";
function field(id, name, value = query, role = "textbox") {
  return {
    nodeId: id,
    parentId: "root",
    backendDOMNodeId: Number(id),
    role: { value: role },
    name: { value: name },
    value: { value },
  };
}
function label(id, name, parentId = "root") {
  return {
    nodeId: id,
    parentId,
    backendDOMNodeId: Number(id),
    role: { value: "link" },
    name: { value: name },
  };
}
async function observe(options = {}) {
  const url = options.url ?? "https://search.example/search?q=AI+Agent";
  const intent = {
    pageId: "page",
    kind: "public_search",
    method: "GET",
    query,
    queryName: "q",
    submittedFields: [["q", query]],
    targetOrigin: "https://search.example",
    targetPath: "/search",
    controlEpoch: 2,
    pageGeneration: 1,
    expiresAt: Date.now() + 30000,
    ...options.intent,
  };
  const nodes = options.nodesOverride ?? [
    { nodeId: "root", role: { value: "RootWebArea" }, name: { value: "Search results" } },
    field("1", "Search"),
    label("2", "What Are AI Agents? | IBM"),
    label("3", "What are AI Agents? - AWS"),
    label("4", "AI agent - Wikipedia"),
    label("5", query, "1"),
    ...(options.nodes ?? []),
  ];
  const form = {
    method: "get",
    action: "https://search.example/search",
    target: "",
    acceptCharset: "UTF-8",
    getAttribute: (name) => (name === "role" ? "search" : null),
  };
  const elements = [1, 6].map((id) => ({
    tagName: "INPUT",
    type: "text",
    name: id === 1 ? "q" : "notes",
    id: String(id),
    value: query,
    autocomplete: "",
    form,
    getAttribute: () => null,
    hasAttribute: () => false,
    matches: () => false,
    closest: (selector) => (selector === "form" ? form : null),
  }));
  form.elements = [elements[0]];
  const page = { approvedActionNavigation: options.noIntent ? undefined : intent };
  let classificationCalls = 0,
    interrupted;
  const cdp = {
    async send(method, params) {
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "main", url } } };
      if (method === "Accessibility.getFullAXTree") return { nodes };
      if (method === "Page.createIsolatedWorld") return { executionContextId: 7 };
      if (method === "DOM.resolveNode") {
        assert.equal(params.executionContextId, 7);
        return { object: { objectId: String(params.backendNodeId) } };
      }
      if (method === "Runtime.releaseObject") return {};
      assert.equal(method, "Runtime.callFunctionOn");
      classificationCalls++;
      if (options.classificationFailure) throw Error("native unavailable");
      if (options.classificationRevoke) interrupted = "human_control";
      if (options.classificationNavigate) interrupted = "plan_stale";
      if (options.realClassification) {
        const fn = Function(
          "document",
          "return (" + params.functionDeclaration + ")",
        )({ characterSet: "UTF-8" });
        return {
          result: { value: fn.call(elements.find((e) => e.id === params.objectId)) },
        };
      }
      const {
        pageId: _page,
        pageGeneration: _generation,
        controlEpoch: _epoch,
        expiresAt: _expires,
        ...facts
      } = intent;
      return {
        result: {
          value: params.objectId === "1" ? { ...facts, ...options.semantics } : undefined,
        },
      };
    },
  };
  const { result } = await observeAx(
    cdp,
    { pageId: "page", pageGeneration: 1, controlEpoch: 2 },
    () => {
      if (interrupted) throw Error(interrupted);
    },
    options.budget ?? { nodes: 1000, textBytes: 64000 },
    page.approvedActionNavigation,
  );
  return { result, page, classificationCalls };
}
const title = (r) => r.result.nodes.find((n) => n.name === "What Are AI Agents? | IBM");
const hidden = (r) => assert.equal(title(r), undefined);
test("approved current native GET query does not conceal result titles or their Refs; field values and subtree stay hidden", async () => {
  const r = await observe({ realClassification: true });
  assert.ok(title(r)?.ref);
  assert.ok(r.result.nodes.some((n) => n.name === "What are AI Agents? - AWS" && n.ref));
  assert.ok(r.result.nodes.some((n) => n.name === "AI agent - Wikipedia"));
  assert.equal(r.result.nodes.find((n) => n.name === "Search").value, undefined);
  assert.equal(
    r.result.nodes.some((n) => n.name === query),
    false,
  );
  assert.equal(r.result.url, "https://search.example/search");
  assert.equal(r.page.approvedActionNavigation.expiresAt > Date.now(), true);
});
for (const [name, options] of [
  ["unapproved query", { noIntent: true }],
  ["wrong page", { intent: { pageId: "different" } }],
  ["extra parameter", { url: "https://search.example/search?q=AI+Agent&next=private" }],
  [
    "changed auxiliary field",
    {
      intent: {
        submittedFields: [
          ["q", query],
          ["lang", "en"],
        ],
      },
      url: "https://search.example/search?q=AI+Agent&lang=zh",
    },
  ],
  ["wrong control epoch", { intent: { controlEpoch: 1 } }],
  ["wrong page generation", { intent: { pageGeneration: 2 } }],
  ["expired intent", { intent: { expiresAt: 1 } }],
  ["wrong origin", { url: "https://other.example/search?q=AI+Agent" }],
  ["wrong path", { url: "https://search.example/other?q=AI+Agent" }],
  ["missing query", { url: "https://search.example/search" }],
  ["changed multiplicity", { url: "https://search.example/search?q=AI+Agent&q=AI+Agent" }],
  ["link permit", { intent: { kind: "link_navigation" } }],
  ["failed native classification", { classificationFailure: true }],
  ["POST field", { semantics: { method: "POST" } }],
  ["different native query", { semantics: { query: "other" } }],
  ["different native query name", { semantics: { queryName: "other" } }],
  ["different native destination", { semantics: { targetPath: "/other" } }],
  ["different submitted fields", { semantics: { submittedFields: [["q", "other"]] } }],
  ["unknown Notes same value", { realClassification: true, nodes: [field("6", "Notes")] }],
  ["password same value", { nodes: [field("6", "Password", query, "passwordField")] }],
  ["unclassified OTP same value", { nodes: [field("6", "Verification code")] }],
])
  test(name + " retains echo protection", async () => {
    const r = await observe(options);
    hidden(r);
  });
test("ordinary private field unrelated value still conceals echoed label", async () => {
  const r = await observe({
    nodes: [field("6", "Notes", "alpha-private"), label("7", "Link containing alpha-private")],
  });
  assert.equal(
    r.result.nodes.some((n) => n.name.includes("alpha-private")),
    false,
  );
  assert.ok(title(r));
});
test("native classification canceled by takeover cannot publish", async () => {
  await assert.rejects(observe({ classificationRevoke: true }), /human_control/);
});
test("native classification canceled by navigation cannot publish", async () => {
  await assert.rejects(observe({ classificationNavigate: true }), /plan_stale/);
});

test("sensitive field subtree stays concealed independently of allowed query", async () => {
  const r = await observe({
    nodes: [field("6", "Password", "private"), label("7", "AI Agent protected", "6")],
  });
  assert.equal(
    r.result.nodes.some((n) => n.name === "AI Agent protected"),
    false,
  );
  assert.ok(title(r));
});

test("AX child reading order exposes early query under budget despite late native array position", async () => {
  const root = {
    nodeId: "root",
    role: { value: "RootWebArea" },
    name: { value: "Page" },
    childIds: ["header", "footer"],
  };
  const header = {
    nodeId: "header",
    parentId: "root",
    role: { value: "generic" },
    name: { value: "" },
    description: { value: "Header container" },
    childIds: ["1"],
  };
  const queryField = { ...field("1", "Search privately", ""), parentId: "header" };
  const footer = { ...label("8", "Footer"), childIds: ["9"] };
  const footerText = {
    nodeId: "9",
    parentId: "8",
    role: { value: "StaticText" },
    name: { value: "Footer text" },
  };
  const r = await observe({
    noIntent: true,
    nodesOverride: [root, footer, footerText, header, queryField],
    budget: { nodes: 3, textBytes: 64000 },
  });
  const q = r.result.nodes.find((n) => n.name === "Search privately");
  assert.ok(q?.ref);
  assert.equal(q.parent, r.result.nodes.find((n) => n.role === "generic").id);
  assert.equal(r.result.truncated, true);
});

test("anonymous structure and duplicate inline text do not consume semantic node budget", async () => {
  const nodes = [
    {
      nodeId: "root",
      role: { value: "RootWebArea" },
      name: { value: "Results" },
      childIds: ["g0"],
    },
  ];
  for (let i = 0; i < 100; i++)
    nodes.push({
      nodeId: "g" + i,
      parentId: i ? "g" + (i - 1) : "root",
      role: { value: "generic" },
      name: { value: "" },
      childIds: i < 99 ? ["g" + (i + 1)] : ["a1", "a2", "a3", "orphan"],
    });
  for (let i = 1; i <= 3; i++)
    nodes.push(
      {
        nodeId: "a" + i,
        parentId: "g99",
        role: { value: "article" },
        name: { value: "" },
        childIds: ["h" + i],
      },
      {
        nodeId: "h" + i,
        parentId: "a" + i,
        role: { value: "heading" },
        name: { value: "Result " + i },
        childIds: ["t" + i],
      },
      {
        nodeId: "t" + i,
        parentId: "h" + i,
        role: { value: "StaticText" },
        name: { value: "Result " + i },
        childIds: ["i" + i],
      },
      {
        nodeId: "i" + i,
        parentId: "t" + i,
        role: { value: "InlineTextBox" },
        name: { value: "Result " + i },
      },
    );
  nodes.push({
    nodeId: "orphan",
    parentId: "g99",
    role: { value: "InlineTextBox" },
    name: { value: "Unique inline text" },
  });
  const r = await observe({
    noIntent: true,
    nodesOverride: nodes,
    budget: { nodes: 13, textBytes: 64000 },
  });
  assert.equal(
    r.result.nodes.some((n) => n.role === "generic"),
    false,
  );
  for (let i = 1; i <= 3; i++) {
    const h = r.result.nodes.find((n) => n.role === "heading" && n.name === "Result " + i);
    assert.ok(h);
    assert.equal(r.result.nodes.find((n) => n.id === h.parent).role, "article");
  }
  assert.equal(r.result.nodes.filter((n) => n.role === "InlineTextBox").length, 1);
  assert.ok(r.result.nodes.some((n) => n.name === "Unique inline text"));
  assert.equal(r.result.truncated, false);
});
test("projection keeps generic metadata, distinct inline text, and frame identity", async () => {
  const nodes = [
    { nodeId: "root", role: { value: "RootWebArea" }, name: { value: "Page" } },
    { nodeId: "1", parentId: "root", role: { value: "generic" }, name: { value: "Named" } },
    {
      nodeId: "2",
      parentId: "root",
      role: { value: "generic" },
      name: { value: "" },
      properties: [{ name: "disabled", value: { value: true } }],
    },
    {
      nodeId: "3",
      parentId: "root",
      role: { value: "generic" },
      name: { value: "" },
      frameId: "child",
    },
    {
      nodeId: "4",
      parentId: "root",
      role: { value: "StaticText" },
      name: { value: "Full text" },
    },
    {
      nodeId: "5",
      parentId: "4",
      role: { value: "InlineTextBox" },
      name: { value: "Different text" },
    },
  ];
  const r = await observe({ noIntent: true, nodesOverride: nodes });
  assert.equal(r.result.nodes.length, 6);
  assert.ok(r.result.nodes.some((n) => n.frameId === "child"));
  assert.ok(r.result.nodes.some((n) => n.name === "Different text"));
});
test("omitted anonymous parents do not remove private field echo taint", async () => {
  const r = await observe({
    realClassification: true,
    nodes: [
      {
        nodeId: "wrapper",
        parentId: "root",
        role: { value: "generic" },
        name: { value: "" },
      },
      { ...field("6", "Notes"), parentId: "wrapper" },
    ],
  });
  hidden(r);
  assert.equal(
    r.result.nodes.some((n) => n.name === query),
    false,
  );
});

test("real Chromium AX requires exact native GET fields and never grants pixels", async () => {
  const { ModeBSidecar } = require("../../../packages/browser-automation/dist/index.cjs");
  const side = await ModeBSidecar.launch({ headless: true, executablePath });
  try {
    const { page, input } = side;
    const url = "https://search.example/search?q=AI+Agent&lang=en";
    await page.route("**/*", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: '<meta charset=utf-8><form method=get role=search action="/search"><input aria-label="Search" type=search name=q value="AI Agent"><input type=hidden name=lang value=en></form><h1>What Are AI Agents? | IBM</h1>',
      }),
    );
    await page.goto(url);
    const identity = { pageId: "page", pageGeneration: 1, controlEpoch: 2 };
    const intent = {
      ...identity,
      kind: "public_search",
      method: "GET",
      query,
      queryName: "q",
      targetOrigin: "https://search.example",
      targetPath: "/search",
      submittedFields: [
        ["q", query],
        ["lang", "en"],
      ],
      expiresAt: Date.now() + 30000,
    };
    const read = () => observeAx(input, identity, () => {}, undefined, intent);
    const result = await read();
    assert.ok(result.refs.has(title(result)?.ref));
    assert.equal(result.result.url, "https://search.example/search");
    assert.equal((await side.captureFrame("png")).code, "capture_blocked");
    for (const change of [
      () => (document.querySelector("form").method = "post"),
      () => (document.querySelector("input").autocomplete = "one-time-code"),
      () => (document.querySelector("[name=lang]").value = "de"),
      () =>
        document.body.append(Object.assign(document.createElement("input"), { value: "AI Agent" })),
    ]) {
      await page.reload();
      await page.evaluate(change);
      hidden(await read());
    }
  } finally {
    await side.closePage();
  }
});

test("approved Ref Enter binds one native GET navigation and clears on the next navigation", async () => {
  const { ModeBSidecar } = require("../../../packages/browser-automation/dist/index.cjs");
  const { BrowserTools } = require("../../../packages/browser-automation/dist/modeBTools.cjs");
  const side = await ModeBSidecar.launch({ headless: true, executablePath });
  try {
    const { page } = side;
    await page.route("**/*", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: '<meta charset=utf-8><form action="/search" role=search method=get><input type=search name=q aria-label=Search value="AI Agent"></form><h1>What Are AI Agents? | IBM</h1>',
      }),
    );
    await page.goto("https://search.example/");
    const tools = new BrowserTools(side);
    const pageId = crypto.randomUUID();
    const fence = {
      page: { pageId, target: { threadId: "thread" } },
      controlEpoch: 1,
      pageGeneration: 1,
      documentGeneration: 1,
    };
    const execute = async (operation, params = {}) => {
      const args = { operation, parameters: { pageId, ...params } };
      const send = (method, approval) =>
        tools.dispatch(
          method,
          { arguments: args, browserApproval: approval },
          { ...fence },
          () => true,
          async (_url, _create, submitted) => {
            assert.equal(submitted, true);
            fence.documentGeneration++;
          },
        );
      const plan = await send("areal/browser/prepare");
      assert(!JSON.stringify(plan).includes(query));
      const response = await send("item/tool/call", { plan });
      if (operation === "capture") return response;
      assert(response.success);
      return JSON.parse(response.contentItems[0].text);
    };
    const first = await execute("observe");
    hidden({ result: first });
    const ref = first.nodes.find((n) => n.role === "searchbox").ref;
    await execute("act", {
      snapshotId: first.observationId,
      action: { kind: "press", ref, key: "Enter" },
    });
    const after = await execute("observe");
    assert(title({ result: after })?.ref);
    assert.equal(after.url, "https://search.example/search");
    assert.equal((await side.captureFrame("png")).code, "capture_blocked");
    const blocked = await execute("capture", { scope: "viewport" });
    assert.equal(blocked.structuredContent.code, "capture_blocked");
    assert.equal(blocked.bytes, undefined);
    assert.equal(blocked.mediaRef, undefined);
    for (const key of ["interactiveCapture", "userIntent", "humanPick", "userConsent"])
      await assert.rejects(execute("capture", { scope: "viewport", [key]: true }), /plan_stale/);
    await page.reload();
    hidden({ result: await execute("observe") });
  } finally {
    await side.closePage();
  }
});
