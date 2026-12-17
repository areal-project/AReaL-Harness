import { useMemo } from "react";
import { createAvatar } from "@dicebear/core";
import * as bottts from "@dicebear/bottts";
import type { Data } from "./services.js";
import "./AgentResources.layout.css";
import "@areal/harness-ui/resources.css";

export type ChildAgentRowStatus = "inProgress" | "completed" | "failed" | "interrupted";

// 身份来自 Core Thread，不将示例人名或图片 API 引入真实会话。
export const agentName = (id: string) => `Agent · ${id.slice(0, 8)}`;
export const agentStatus = (status?: string) =>
  ({ inProgress: "执行中", completed: "已完成", interrupted: "已中断", failed: "失败" })[
    status ?? ""
  ] ?? "状态待确认";

/** 仅读取子对话自身权威状态，不从父回合完成或空闲态猜测子任务已成功。 */
export function childThreadStatus(ownedChild?: Data): ChildAgentRowStatus | undefined {
  const lastTurn = ownedChild?.turns?.at(-1)?.status;
  if (
    lastTurn === "inProgress" ||
    lastTurn === "completed" ||
    lastTurn === "failed" ||
    lastTurn === "interrupted"
  )
    return lastTurn;
  const threadStatus =
    typeof ownedChild?.status === "string" ? ownedChild.status : ownedChild?.status?.type;
  if (threadStatus === "active") return "inProgress";
  if (threadStatus === "systemError") return "failed";
  return undefined;
}
export function AgentAvatar({ id, size = 18 }: { id: string; size?: number }) {
  const src = useMemo(() => createAvatar(bottts, { seed: id, size: 64 }).toDataUri(), [id]);
  return (
    <img
      data-layout-role="clipped-media"
      className="agent-avatar"
      data-agent-avatar={id}
      src={src}
      width={size}
      height={size}
      alt=""
      aria-hidden="true"
    />
  );
}
export function spawnedAgent(item: Data): string | undefined {
  if (
    !["agent_spawn", "agent_spawn_configured"].includes(item.tool) ||
    item.status !== "completed" ||
    item.success !== true
  )
    return;
  for (const part of item.contentItems ?? []) {
    if (!["inputText", "text"].includes(part.type)) continue;
    try {
      const value = JSON.parse(part.text);
      if (
        typeof value.threadId === "string" &&
        value.threadId &&
        !value.threadId.startsWith("workgroup:")
      )
        return value.threadId;
    } catch {
      /* 非标准结果继续使用原工具记录。 */
    }
  }
}

/** Both supported delegation inputs describe the assignment; neither proves a
 * child's current execution status. Long prompts stay in the child conversation. */
export function agentTask(item: Data): string | undefined {
  const prompt = item.arguments?.prompt;
  if (typeof prompt === "string" && prompt.trim()) return prompt.trim();
  const input = Array.isArray(item.arguments?.input) ? item.arguments.input : [];
  const text = input
    .filter((part: Data) => part.type === "text")
    .map((part: Data) => part.text)
    .join("\n")
    .trim();
  return text || undefined;
}

/** 摘要使用真实委派输入；长指令留在子对话中，不猜测系统前缀边界。 */
export function agentAssignment(thread: Data, id: string): string | undefined {
  const item = (thread.turns ?? [])
    .flatMap((turn: Data) => turn.items ?? [])
    .find((item: Data) => spawnedAgent(item) === id);
  return item ? agentTask(item) : undefined;
}
