type Node = {
  nodeId: string;
  childIds?: string[];
  backendDOMNodeId?: number;
  frameId?: string;
  role?: { value?: unknown };
  ignored?: boolean;
};
export function buttonOrder(nodes: Node[], main: string, links = false) {
  const byId = new Map(nodes.map((n) => [n.nodeId, n]));
  const root = nodes.find((n) => n.role?.value === "RootWebArea" && n.frameId === main);
  const seen = new Set<string>();
  const stack = root ? [root] : [];
  const buttons: number[] = [];
  while (stack.length && buttons.length < 128) {
    const node = stack.pop()!;
    if (seen.has(node.nodeId) || (node.frameId && node.frameId !== main)) continue;
    seen.add(node.nodeId);
    const role = node.role?.value;
    if (
      ["textbox", "searchbox", "combobox", "spinbutton", "passwordField", "Iframe"].includes(
        String(role),
      )
    )
      continue;
    if ((role === "button" || (links && role === "link")) && !node.ignored && node.backendDOMNodeId)
      buttons.push(node.backendDOMNodeId);
    for (const id of [...(node.childIds ?? [])].reverse()) {
      const child = byId.get(id);
      if (child) stack.push(child);
    }
  }
  return buttons;
}
import { isDeepStrictEqual } from "node:util";
import type { CDPSession } from "playwright-core";

type Search = {
  kind: "public_search";
  method: "GET";
  targetOrigin: string;
  targetPath: string;
  query: string;
  queryName: string;
  submittedFields: string[][];
};
type Identity = { pageId: string; pageGeneration: number; controlEpoch: number };
export type Approval = Search & Identity & { expiresAt: number };
const sensitive =
  /password|passcode|one.time|otp|verification.code|secret|token|credit.card|cvv|credential|authorization/i;

// 在隔离世界重读原生表单。拒绝脚本控制、自定义提交器、密码和不确定的控件。
function nativeSearch(this: HTMLInputElement) {
  const form = this.form;
  if (
    this.tagName !== "INPUT" ||
    !form ||
    !this.name ||
    !this.value ||
    !["search", "text"].includes(this.type) ||
    this.disabled ||
    this.matches(":disabled") ||
    (this.type !== "search" && form.getAttribute("role") !== "search") ||
    form.method.toLowerCase() !== "get" ||
    !["", "_self"].includes(form.target) ||
    document.characterSet !== "UTF-8" ||
    (form.acceptCharset && form.acceptCharset.toUpperCase() !== "UTF-8")
  )
    return;
  const destination = new URL(form.action);
  if (
    !["https:", "http:"].includes(destination.protocol) ||
    destination.username ||
    destination.password
  )
    return;
  const fields: string[][] = [];
  for (const e of Array.from(form.elements) as HTMLInputElement[]) {
    if (e.disabled || e.matches(":disabled")) continue;
    if (
      e.hasAttribute("formaction") ||
      e.hasAttribute("formmethod") ||
      e.hasAttribute("formtarget")
    )
      return;
    if (e.type === "submit" && !e.name) continue;
    if (
      !e.name ||
      e.tagName !== "INPUT" ||
      (e !== this && e.type !== "hidden") ||
      /password|passcode|otp|one.time|cc-|card|cvc|secret|token|verification|credential/i.test(
        [e.name, e.id, e.autocomplete, e.placeholder, e.getAttribute("aria-label")].join(" "),
      )
    )
      return;
    fields.push([e.name, e.value]);
  }
  if (fields.filter(([key]) => key === this.name).length !== 1) return;
  return {
    kind: "public_search",
    method: "GET",
    targetOrigin: destination.origin,
    targetPath: destination.pathname,
    queryName: this.name,
    query: this.value,
    submittedFields: fields,
  };
}

export async function classifySearch(cdp: CDPSession, frameId: string, backendNodeId: number) {
  const { executionContextId } = await cdp.send("Page.createIsolatedWorld", {
    frameId,
    worldName: "areal-search",
  });
  const { object } = await cdp.send("DOM.resolveNode", { backendNodeId, executionContextId });
  const objectId = object.objectId;
  if (!objectId) return;
  try {
    const { result, exceptionDetails } = await cdp.send("Runtime.callFunctionOn", {
      objectId,
      functionDeclaration: nativeSearch.toString(),
      returnByValue: true,
      silent: true,
    });
    if (!exceptionDetails) return result.value as Search | undefined;
  } finally {
    await cdp.send("Runtime.releaseObject", { objectId }).catch(() => {});
  }
}

type Entry = {
  id: string;
  role: string;
  name: string;
  parent?: string;
  ref?: string;
  frameId: string;
};
export async function observeAx(
  cdp: CDPSession,
  identity: Identity,
  check: () => void,
  budget: { nodes?: number; textBytes?: number } = {},
  approval?: Approval,
) {
  check();
  const {
    frameTree: { frame },
  } = await cdp.send("Page.getFrameTree");
  const url = new URL(frame.url);
  const { nodes } = await cdp.send("Accessibility.getFullAXTree", { frameId: frame.id });
  const byId = new Map(nodes.map((n) => [n.nodeId, n]));
  const children = new Map<string, string[]>();
  const secrets = new Set<string>();
  for (const [key, value] of url.searchParams)
    if (value && (value.length >= 4 || sensitive.test(key))) secrets.add(value);
  let allowHeading = false;
  const fields = new Set<string>();
  const privateNodes = new Set<string>();
  const matches = [];
  for (const n of nodes) {
    if (n.parentId) {
      if (!children.has(n.parentId)) children.set(n.parentId, []);
      children.get(n.parentId)!.push(n.nodeId);
    }
    const role = String(n.role?.value ?? "");
    if (
      sensitive.test(String(n.name?.value)) ||
      /passwordField/i.test(role) ||
      n.properties?.some(
        (p) =>
          !(role === "RootWebArea" && p.name === "url") &&
          sensitive.test(p.name + " " + String(p.value.value)),
      )
    )
      privateNodes.add(n.nodeId);
    if (!/^(textField|passwordField|textbox|searchbox|comboBox|spinbutton)$/i.test(role)) continue;
    fields.add(n.nodeId);
    const value = String(n.value?.value ?? "");
    if (value) secrets.add(value);
    if (approval && value === approval.query) matches.push(n);
  }
  // 仅同一已批准目标和唯一同值字段允许结果标题回显。所有字段子树始终隐藏。
  if (
    approval &&
    matches.length === 1 &&
    approval.query &&
    approval.kind === "public_search" &&
    approval.method === "GET" &&
    approval.expiresAt > Date.now() &&
    approval.pageId === identity.pageId &&
    approval.pageGeneration === identity.pageGeneration &&
    approval.controlEpoch === identity.controlEpoch &&
    url.origin === approval.targetOrigin &&
    url.pathname === approval.targetPath &&
    isDeepStrictEqual([...url.searchParams], approval.submittedFields) &&
    isDeepStrictEqual(url.searchParams.getAll(approval.queryName), [approval.query])
  ) {
    const field = matches[0];
    if (
      field.backendDOMNodeId &&
      !privateNodes.has(field.nodeId) &&
      (!field.frameId || field.frameId === frame.id)
    ) {
      const facts = await classifySearch(cdp, frame.id, field.backendDOMNodeId).catch(
        () => undefined,
      );
      if (
        facts &&
        approval.expiresAt > Date.now() &&
        isDeepStrictEqual({ ...facts, ...identity, expiresAt: approval.expiresAt }, approval)
      )
        allowHeading = true;
    }
  }
  check();
  const current = (await cdp.send("Page.getFrameTree")).frameTree.frame;
  if (current.id !== frame.id || current.loaderId !== frame.loaderId || current.url !== frame.url)
    throw Error("plan_stale");
  check();
  if (approval && approval.expiresAt <= Date.now()) allowHeading = false;
  const refs = new Map<string, number>(),
    result: Entry[] = [];
  const seen = new Set<string>();
  const root = nodes.find(
    (n) => n.role?.value === "RootWebArea" && (!n.frameId || n.frameId === frame.id),
  );
  if (!root) throw Error("ax_target_invalid");
  const stack: { id: string; parent?: Entry; frameId: string }[] = [
    { id: root.nodeId, frameId: frame.id },
  ];
  let bytes = 0,
    truncated = false;
  while (stack.length) {
    const item = stack.pop()!,
      n = byId.get(item.id);
    if (!n || seen.has(item.id)) {
      truncated = true;
      continue;
    }
    seen.add(item.id);
    const role = String(n.role?.value ?? ""),
      name = String(n.name?.value ?? "");
    const frameId = n.frameId ?? item.frameId;
    let parent = item.parent;
    if (privateNodes.has(item.id)) continue;
    const concealed = [...secrets].some(
      (value) =>
        name.toLowerCase().includes(value.toLowerCase()) &&
        !(
          allowHeading &&
          value === approval?.query &&
          frameId === frame.id &&
          (role === "link" || role === "heading") &&
          name !== value
        ),
    );
    const empty =
      role === "generic" &&
      !name &&
      !n.frameId &&
      !n.properties?.length &&
      !n.description?.value &&
      !n.value?.value;
    const duplicate = ["InlineTextBox", "StaticText"].includes(role) && parent?.name === name;
    if (!n.ignored && !concealed && !empty && !duplicate) {
      bytes += Buffer.byteLength(name);
      if (
        result.length >= Math.min(1000, budget.nodes ?? 200) ||
        bytes > Math.min(64000, budget.textBytes ?? 32768)
      ) {
        truncated = true;
        break;
      }
      const entry: Entry = { id: n.nodeId, role, name, frameId, parent: parent?.id };
      if (
        n.backendDOMNodeId &&
        frameId === frame.id &&
        /^(button|link|heading|textbox|searchbox|combobox|checkbox|spinbutton)$/i.test(role)
      ) {
        entry.ref = "r" + (refs.size + 1);
        refs.set(entry.ref, n.backendDOMNodeId);
      }
      result.push(entry);
      parent = entry;
    }
    if (fields.has(item.id)) continue;
    for (const id of [...(n.childIds ?? children.get(item.id) ?? [])].reverse()) {
      if (byId.get(id)?.parentId === item.id) stack.push({ id, parent, frameId });
      else truncated = true;
    }
  }
  url.search = url.hash = url.username = url.password = "";
  return { result: { nodes: result, url: url.href, truncated }, refs };
}
