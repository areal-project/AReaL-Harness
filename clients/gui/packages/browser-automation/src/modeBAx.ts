// 候选只需要主文档按钮的结构身份。按 childIds 而非接收顺序遍历，
// 不投影名称、描述、表单值或用户查询，即使 URL 含有相同的 GET 参数。
type Node = {
  nodeId: string;
  childIds?: string[];
  backendDOMNodeId?: number;
  frameId?: string;
  role?: { value?: unknown };
  ignored?: boolean;
};
export function buttonOrder(nodes: Node[], main: string) {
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
    if (role === "button" && !node.ignored && node.backendDOMNodeId)
      buttons.push(node.backendDOMNodeId);
    for (const id of [...(node.childIds ?? [])].reverse()) {
      const child = byId.get(id);
      if (child) stack.push(child);
    }
  }
  return buttons;
}
