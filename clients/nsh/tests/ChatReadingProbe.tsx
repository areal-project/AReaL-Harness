import { Clipboard, mount, signal, View } from "nsh";
import { Window } from "nsh/desktop";
import { Button } from "nsh-longbridge";
import { Transcript } from "../features/chat/Transcript";
import type { ReadingSnapshot } from "../features/chat/types";
import { ExistingThreadWorkflow } from "../features/chat/workflows";
import { createRichChatFixture } from "./visual/chatStreamFixtures";

mount(() => {
  const { adapter } = createRichChatFixture();
  const snapshot = signal<ReadingSnapshot>({
    threadId: "thread", freshness: "fresh", pendingUnknownCount: 0, canSend: true,
    turns: Array.from({ length: 18 }, (_, i) => ({
      id: String(i), status: i === 17 ? "inProgress" : "completed",
      items: [{ id: "local", type: "agentMessage", text: "Reading " + i }],
    })),
  });
  function update(action: string) {
    const s = snapshot();
    const turns = s.turns.slice();
    const turn = turns.at(-1)!;
    const suffix = action === "burst" ? "\n\nStreaming a long line of Markdown".repeat(15) + "\n\nBurst complete" : " hello";
    if (action === "thinking") {
      turns[turns.length - 1] = { ...turn, items: [
        { id: "question", type: "userMessage", text: "Check the guide" },
        { id: "local", type: "agentMessage", text: "Checking the guide." },
        { id: "thought", type: "reasoning", text: "", summary: ["Reviewing files", "Reading the guide"] },
        { id: "read", type: "dynamicToolCall", tool: "fs_read", text: "", status: "inProgress" },
      ] };
    } else if (action === "append" && turn.items.at(-1)?.id === "read") {
      turns[turns.length - 1] = { ...turn, items: [
        ...turn.items.slice(0, -1), { ...turn.items.at(-1)!, status: "completed", success: true },
        { id: "host", type: "agentMessage", text: "   " },
      ] };
    } else if (action === "append" && turn.items.at(-2)?.id === "read") {
      turns[turns.length - 1] = { ...turn, items: [
        ...turn.items.slice(0, -1), { id: "host", type: "agentMessage", text: "Found it." },
      ] };
    } else if (action === "retry") {
      turns[turns.length - 1] = { ...turn, modelRetry: { retry: 2, delayMs: 500 } };
    } else if (action === "attachment") {
      turns.push({ id: "20", status: "completed", items: [{ id: "u", type: "userMessage", text: "",
        content: [{ type: "file", name: "outline.pdf" }] }] });
    } else if (action === "review") {
      const content = [{ type: "text", text: "", contextParts: [{ type: "reviewComment", comment: {
        id: "c", path: "hello.ts", side: "additions", start: 7, end: 8, body: "Check the greeting suffix",
        root: "root", scope: "unstaged", ref: "", token: "patch", head: "", base: "", snippet: "hello",
      } }] }];
      turns.push({ id: "19", status: "completed", items: [{ id: "u", type: "userMessage", text: "", content }] });
    } else if (action === "send") turns.push({ id: "18", status: "inProgress", items: [{ id: "u", type: "userMessage", text: "Next **literal** prompt" }] });
    else turns[turns.length - 1] = { ...turn, items: [{ ...turn.items[0], id: "host", text: turn.items[0].text + suffix }] };
    snapshot.set({ ...s, threadId: action === "switch" ? "other" : s.threadId, turns });
  }
  return (
    <Window id="main" title="Reading">
      <View style={{ flex: 1 }}>
        <View style={{ flexDirection: "row" }}>
          {["append", "burst", "send", "switch", "review", "attachment", "thinking", "retry"].map(action => <Button testID={action} onPress={() => update(action)}>{action}</Button>)}
        </View>
        <Transcript snapshot={snapshot} publish={snapshot.set} fail={(s) => { throw Error(s); }}
          workflow={new ExistingThreadWorkflow(adapter, "p", "thread")}
          chat={{ get findOpen() { return snapshot().turns.at(-1)?.id === "20"; }, adapter, projectId: "p", threadId: "thread",
            // 无头剪贴板只返回 requested，断言仍读取实际写入的内容。
            clipboardWriter: async text => {
              const result = await Clipboard.writeText(text);
              return result === "requested" ? "written" : result;
            },
            capabilities: {
            canSend: true, canInterrupt: true, canApprove: true, canCheckReceipt: true, canLoadHistory: false,
          } }} />
      </View>
    </Window>
  );
});
