import { useState } from "react";
import { MessageResponse } from "../components/ai-elements/message.js";
import { BotApprovalCard, BotPromptCardView } from "../bots/BotCards.js";
import type { BotApproval, BotPromptCard } from "../bots/botTypes.js";

const initialGreetingPrompt: BotPromptCard = {
  id: "preview-prompt-greeting",
  botId: "preview-bot",
  question: "你想先从哪件事开始？",
  options: [
    { key: "research", label: "现在先帮我做一次快速调研或推荐" },
    { key: "prefs", label: "先聊聊我的偏好和关注重点" },
    { key: "routine", label: "帮我设定一个定期持续跟进任务" },
    { key: "other", label: "我有其他具体想法" },
  ],
  allowCustom: true,
  dismissible: true,
  status: "pending",
  createdAt: 1700000001000,
};

const initialHintPrompt: BotPromptCard = {
  id: "preview-prompt-schedule",
  botId: "preview-bot",
  question: "希望每天几点汇总项目动态？",
  options: [
    { key: "morning", label: "早上 9:00 晨间汇总", hint: "汇总昨夜未读进展与今日待办" },
    { key: "evening", label: "晚上 18:30 晚间复盘", hint: "整理当天完成项与遗留阻塞" },
  ],
  allowCustom: true,
  dismissible: true,
  status: "pending",
  createdAt: 1700000002000,
};

const settledPrompt: BotPromptCard = {
  id: "preview-prompt-settled",
  botId: "preview-bot",
  question: "本周的周报模板希望按哪种结构输出？",
  options: [{ key: "compact", label: "三段式精简摘要" }],
  status: "answered",
  selectedKey: "compact",
  selectedLabel: "三段式精简摘要",
  createdAt: 1700000000000,
};

const previewApproval: BotApproval = {
  id: "preview-approval-send",
  botId: "preview-bot",
  actionTitle: "发送消息给项目群",
  actionDetail: "同步今日灰度状态与观察指标",
  proposedAction: "大家好，今日灰度已完成 20% 流量切换，目前各项指标稳定。",
  editableDraft: true,
  impact: "向项目群发送一条可见消息",
  status: "pending",
  createdAt: 1700000003000,
};

export function BotsCardsPreview() {
  const [greetingPrompt, setGreetingPrompt] = useState<BotPromptCard>(initialGreetingPrompt);
  const [hintPrompt, setHintPrompt] = useState<BotPromptCard>(initialHintPrompt);

  return (
    <section className="design-preview-panel" aria-label="Bot 对话卡片预览">
      <h2>Bot 对话卡片 · 待你选择与审批收敛预览</h2>
      <div className="bot-messages-column">
        <div className="bot-msg-row is-assistant">
          <div className="bot-assistant-bubble">
            <div className="bot-assistant-prose-wrap">
              <div className="bot-assistant-prose">
                <MessageResponse>
                  {
                    "你好！我是「每日问好」，可以陪你开启新的一天，用一声问候帮你整理心情、聚焦重点。\n\n1. **每日暖心问候**：收到一句简短的鼓励。\n2. **晨间计划**：一起确定今天最重要的三件事。\n3. **状态签到**：聊聊你现在的心情和精力。\n4. **定制问候风格**：告诉我你喜欢幽默、温柔还是干练的问候。"
                  }
                </MessageResponse>
              </div>
            </div>
          </div>
          <BotPromptCardView
            prompt={greetingPrompt}
            answering={false}
            onAnswer={(opts) =>
              setGreetingPrompt((prev) => ({
                ...prev,
                status: opts.status ?? "answered",
                selectedKey: opts.selectedKey,
                selectedLabel: opts.selectedLabel,
                customText: opts.customText,
              }))
            }
          />
        </div>

        <div className="bot-msg-row is-assistant">
          <BotPromptCardView
            prompt={hintPrompt}
            answering={false}
            onAnswer={(opts) =>
              setHintPrompt((prev) => ({
                ...prev,
                status: opts.status ?? "answered",
                selectedKey: opts.selectedKey,
                selectedLabel: opts.selectedLabel,
                customText: opts.customText,
              }))
            }
          />
        </div>

        <div className="bot-msg-row is-assistant">
          <BotPromptCardView prompt={settledPrompt} answering={false} onAnswer={() => {}} />
        </div>

        <div className="bot-msg-row is-assistant">
          <BotApprovalCard approval={previewApproval} resolving={false} onResolve={() => {}} />
        </div>
      </div>
    </section>
  );
}
