import type {
  ApprovalSummaryField,
  BotApproval,
  BotMessage,
  CardAction,
  CardTone,
  SurfaceCard,
} from "./botTypes.js";

/**
 * 单调消息合流器：合并 HTTP 拉取结果与内存流式状态，避免迟到响应覆盖较新的
 * 审批/问答卡、回滚已处理状态或丢弃尚未确认的本地消息。
 */
export function mergeMessageSnapshots(
  existing: BotMessage[],
  incoming: BotMessage[],
): BotMessage[] {
  const byId = new Map<string, BotMessage>();
  const clientIdToId = new Map<string, string>();
  const oldestIncomingTs = incoming.length > 0 ? (incoming[0]?.createdAt ?? 0) : 0;

  for (const m of incoming) {
    byId.set(m.id, { ...m, localPending: false });
    if (m.clientMsgId) clientIdToId.set(m.clientMsgId, m.id);
  }

  for (const prev of existing) {
    const matchedId = byId.has(prev.id)
      ? prev.id
      : prev.clientMsgId && clientIdToId.has(prev.clientMsgId)
        ? clientIdToId.get(prev.clientMsgId)!
        : "";
    if (matchedId) {
      const next = byId.get(matchedId)!;
      if (
        prev.approval &&
        prev.approval.status !== "pending" &&
        next.approval?.status === "pending"
      ) {
        next.approval = prev.approval;
      }
      if (prev.prompt && prev.prompt.status !== "pending" && next.prompt?.status === "pending") {
        next.prompt = prev.prompt;
      }
      continue;
    }
    if (prev.localPending || (oldestIncomingTs > 0 && prev.createdAt >= oldestIncomingTs)) {
      byId.set(prev.id, prev);
    }
  }

  return Array.from(byId.values()).sort((a, b) => a.createdAt - b.createdAt);
}

/** 仅前台对话结束消息才会清空当前流式草稿与活动状态；后台进度与简报不得打断前台轮次。 */
export function isForegroundCompletionMessage(msg: BotMessage): boolean {
  return msg.role !== "system" && msg.kind !== "progress" && msg.kind !== "bg_report";
}

export function isForegroundStreamEvent(eventType: string): boolean {
  return (
    eventType === "bot.activity" || eventType === "message.delta" || eventType === "message.step"
  );
}

export function shouldShowTimeDivider(
  prevMs: number | undefined,
  curMs: number | undefined,
): boolean {
  if (!curMs) return false;
  if (!prevMs) return true;
  if (Math.abs(curMs - prevMs) >= 5 * 60_000) return true;
  const a = new Date(prevMs);
  const b = new Date(curMs);
  return (
    a.getFullYear() !== b.getFullYear() ||
    a.getMonth() !== b.getMonth() ||
    a.getDate() !== b.getDate()
  );
}

export interface ApprovalCardClassification {
  kind: "connector" | "device" | "general" | "danger";
  providerKey: string;
  providerLabel: string;
  icon: "send" | "shield" | "terminal";
  tone: CardTone;
  tagLabel: string;
  sectionLabel: string;
  summaryText: string;
  contextText: string;
  hasExtraDetails: boolean;
  summaryFields: ApprovalSummaryField[];
  warnings: string[];
  isHighRisk: boolean;
}

function normalizeApprovalTone(raw?: string, riskLevel?: string): CardTone {
  switch (raw) {
    case "info":
    case "success":
    case "warning":
    case "danger":
    case "neutral":
      return raw;
    default:
      return riskLevel === "high" ? "danger" : "warning";
  }
}

function normalizeApprovalIcon(raw?: string): "send" | "shield" | "terminal" {
  switch (raw) {
    case "send":
    case "shield":
    case "terminal":
      return raw;
    default:
      return "shield";
  }
}

export function extractApprovalContext(detail?: string): string {
  const s = (detail ?? "").trim();
  if (!s) return "";
  for (const prefix of ["（参考上下文：", "（发前核实："]) {
    const idx = s.indexOf(prefix);
    if (idx >= 0) {
      const rest = s.slice(idx + prefix.length);
      return rest.endsWith("）") ? rest.slice(0, -1).trim() : rest.trim();
    }
  }
  return "";
}

export function classifyApprovalCard(approval: BotApproval): ApprovalCardClassification {
  const title = (approval.actionTitle ?? "").trim();
  const impact = (approval.impact ?? "").trim();
  const summaryText = (
    approval.proposedAction?.trim() ||
    approval.actionDetail?.trim() ||
    impact ||
    ""
  )
    .replace(/\s+/g, " ")
    .trim();
  const hasExtraDetails =
    Boolean(approval.actionDetail && approval.proposedAction) ||
    Boolean(approval.impact) ||
    summaryText.length > 68;
  const contextText = extractApprovalContext(approval.actionDetail);

  // 第一优先级：消费服务端下发的结构化 presentation 契约，避免前端按关键字硬编码猜测。
  const pres = approval.presentation;
  if (pres) {
    const tone = normalizeApprovalTone(pres.tone, pres.riskLevel);
    const icon = normalizeApprovalIcon(pres.icon);
    const summaryFields = Array.isArray(pres.summaryFields)
      ? pres.summaryFields.filter((f) => Boolean(f?.label && f?.value))
      : [];
    const warnings = Array.isArray(pres.warnings)
      ? pres.warnings.map((w) => w.trim()).filter(Boolean)
      : [];
    const isHighRisk = pres.riskLevel === "high" || tone === "danger";
    const providerKey = (pres.provider ?? "").trim().toLowerCase() || "general";
    const tagLabel =
      pres.tagLabel?.trim() ||
      pres.providerLabel?.trim() ||
      (isHighRisk ? "高危操作确认" : "操作确认");
    const providerLabel = pres.providerLabel?.trim() || tagLabel;
    const kind: ApprovalCardClassification["kind"] = isHighRisk
      ? "danger"
      : providerKey === "device"
        ? "device"
        : providerKey !== "general"
          ? "connector"
          : "general";
    return {
      kind,
      providerKey,
      providerLabel,
      icon,
      tone,
      tagLabel,
      sectionLabel: pres.sectionLabel?.trim() || "执行参数",
      summaryText,
      contextText,
      hasExtraDetails:
        hasExtraDetails || Boolean(approval.proposedAction) || summaryFields.length > 0,
      summaryFields,
      warnings,
      isHighRisk,
    };
  }

  // 无 presentation 时的最小兜底：仅识别本机设备操作，其余归为通用操作确认。
  const isLocalDevice =
    title.startsWith("本机 Codex") ||
    title.startsWith("你的电脑") ||
    (impact.includes("设备：") && impact.includes("项目："));

  if (isLocalDevice) {
    return {
      kind: "device",
      providerKey: "device",
      providerLabel: "本机执行",
      icon: "terminal",
      tone: "success",
      tagLabel: "本机操作确认",
      sectionLabel: "待执行内容",
      summaryText,
      contextText,
      hasExtraDetails,
      summaryFields: [],
      warnings: [],
      isHighRisk: false,
    };
  }
  return {
    kind: "general",
    providerKey: "general",
    providerLabel: "通用确认",
    icon: "shield",
    tone: "warning",
    tagLabel: "操作确认",
    sectionLabel: "已准备好的方案",
    summaryText,
    contextText,
    hasExtraDetails,
    summaryFields: [],
    warnings: [],
    isHighRisk: false,
  };
}

export function formatSubmittedCardFields(
  card: SurfaceCard,
  action: CardAction,
  values: Record<string, string>,
): string {
  const lines: string[] = [];
  if (action.promptText) {
    lines.push(action.promptText);
  } else {
    lines.push(`已提交“${card.title}”：${action.label}`);
  }
  for (const blk of card.blocks) {
    if (blk.type !== "editable_fields" || !blk.fields) continue;
    for (const f of blk.fields) {
      const val = (values[f.key] ?? f.value ?? "").trim();
      if (val) {
        lines.push(`- ${f.label}：${val}`);
      }
    }
  }
  return lines.join("\n");
}

export function stripMarkdown(raw: string): string {
  return raw
    .replace(/```[\s\S]*?```/g, (block) => block.replace(/^```[^\n]*\n?|\n?```$/g, ""))
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/(\*\*|__)(.*?)\1/g, "$2")
    .replace(/(\*|_)(.*?)\1/g, "$2")
    .replace(/^>\s?/gm, "")
    .trim();
}

export function foldMessageText(
  text: string,
  maxChars = 1400,
  maxLines = 24,
): { folded: boolean; preview: string } {
  const lines = text.split("\n");
  if (text.length <= maxChars && lines.length <= maxLines) {
    return { folded: false, preview: text };
  }
  let cut = lines.slice(0, maxLines).join("\n");
  if (cut.length > maxChars) {
    cut = cut.slice(0, maxChars);
  }
  // 如果截断落在未闭合的代码块内，自动补齐围栏避免破坏 Markdown 渲染。
  const fenceMatches = cut.match(/^```/gm);
  if (fenceMatches && fenceMatches.length % 2 === 1) {
    cut = `${cut}\n\`\`\``;
  }
  return { folded: true, preview: `${cut}\n…` };
}
