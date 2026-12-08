import { goalContinuationLabel } from "../conversationPresentation.js";

type PromptHistoryTurn = Parameters<typeof goalContinuationLabel>[0] & {
  continuedFromTurnId?: string;
  items?: readonly {
    type: string;
    id: string;
    content?: readonly { type: string; text?: string }[];
  }[];
};

export function composerPromptHistory(turns: readonly PromptHistoryTurn[]): string[] {
  return turns.flatMap((turn) => {
    if (turn.continuedFromTurnId) return [];
    const messages = (turn.items ?? []).filter((item) => item.type === "userMessage");
    return messages
      .filter((message) => !(goalContinuationLabel(turn) && message.id === messages[0]?.id))
      .map((message) =>
        (message.content ?? [])
          .filter((part) => part.type === "text")
          .map((part) => part.text)
          .join("\n"),
      );
  });
}
