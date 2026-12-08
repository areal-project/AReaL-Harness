import type { TimelineTurn } from "./types";

export type BenchmarkMetrics = {
  turnCount: number;
  installMs?: number;
  streamSteps?: number;
  streamTotalSteps?: number;
  streamMs?: number;
  streamWireBytes?: number;
  streamChars?: number;
  streaming: boolean;
};

/**
 * 构造 1,500 轮中英混合 Markdown / 代码块 / 表格压测历史，
 * 与 Electron 1,500 轮实测基线保持同量级结构以便真机横向对比。
 */
export function buildSyntheticTurns(count = 1500): TimelineTurn[] {
  const turns: TimelineTurn[] = [];
  for (let index = 0; index < count; index += 1) {
    const turnId = `bench-turn-${index}`;
    const isCodeTurn = index % 5 === 0;
    const isTableTurn = index % 7 === 0 && !isCodeTurn;
    const assistantMarkdown = isCodeTurn
      ? [
          `### Turn ${index + 1} · Rust 原地补丁合并`,
          "",
          `验证第 **${index + 1}** 轮长历史在原生虚拟化列表下的滚动与回收表现：`,
          "",
          "```rust",
          `pub fn apply_step_${index}(buf: &mut String, delta: &str) -> usize {`,
          "    buf.push_str(delta);",
          "    buf.len()",
          "}",
          "```",
        ].join("\n")
      : isTableTurn
        ? [
            `#### Turn ${index + 1} · 性能对账样本`,
            "",
            "| 指标 | Electron 实测 | NSH 目标 |",
            "| --- | --- | --- |",
            "| 1,500 轮冷开 | P50 67.3 ms | < 40 ms |",
            "| 64 KiB 流式推送 | 214.7 KB WS | 同协议增量 |",
            "| 渲染进程内存 | 401–508 MiB | < 180 MiB |",
          ].join("\n")
        : `**Turn ${index + 1}**：历史轮次摘要——用于验证 1,500 轮长对话在 macOS 120Hz 滚动、分栏拖拽与系统中文输入法并发下的流畅度（\`turn-${index}\`）。`;

    turns.push({
      id: turnId,
      status: "completed",
      items: [
        {
          id: `bench-user-${index}`,
          type: "userMessage",
          text: `第 ${index + 1} 轮测试问题：核对流式增量与虚拟化列表滚动表现。`,
        },
        {
          id: `bench-agent-${index}`,
          type: "agentMessage",
          text: assistantMarkdown,
        },
      ],
    });
  }
  return turns;
}

/**
 * 构造 200 步、总计 > 64 KiB UTF-8 的 Markdown + 代码 + 中文流式增量片段。
 */
export function buildStreamingChunks64KiB(steps = 200): string[] {
  const chunks: string[] = [];
  for (let step = 1; step <= steps; step += 1) {
    if (step === 1) {
      chunks.push(
        "### 64 KiB 实时流式增量压测（`conversationTextAppendV1`）\n\n以下内容逐帧通过纯 Rust `SessionBridge.applyEvent` 原地追加，用于观察原生 `TextView` 增量重排与滚动锚点：\n\n```ts\n",
      );
      continue;
    }
    if (step === 40) {
      chunks.push("```\n\n#### 中文流式段落与要点\n\n");
      continue;
    }
    if (step < 40) {
      chunks.push(
        `export const streamFrame_${step} = { step: ${step}, bytes: 332, mode: "textAppend", note: "Rust zero-clone append 校验样本 ${step}" }; // padding-${"x".repeat(180)}\n`,
      );
      continue;
    }
    chunks.push(
      `- 第 ${step} 步增量：在 120Hz 屏幕下边流式输出边滚动或切系统拼音输入法，观察丢帧率与物理内存占用（payload ${"a".repeat(170)}）。\n`,
    );
  }
  return chunks;
}
