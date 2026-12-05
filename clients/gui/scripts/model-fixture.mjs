import assert from "node:assert/strict";

function respondToAuxiliary(body, response, prefix, answer) {
  const messages = body.messages ?? body.input;
  if (
    !Array.isArray(messages) ||
    !messages.some((message) => {
      if (message.role !== "system") return false;
      const text =
        typeof message.content === "string"
          ? message.content
          : Array.isArray(message.content)
            ? message.content.map((part) => part.text ?? "").join("\n")
            : "";
      return text.startsWith(prefix);
    })
  )
    return false;
  assert.ok(!body.tools?.length, "auxiliary requests must not receive conversation tools");
  response.writeHead(200, { "Content-Type": "text/event-stream" });
  if (Array.isArray(body.input)) {
    response.end(
      `data: ${JSON.stringify({ type: "response.completed", response: { status: "completed", output: answer ? [{ type: "message", role: "assistant", content: [{ type: "output_text", text: answer }] }] : [], usage: { input_tokens: 1, output_tokens: answer ? 1 : 0 } } })}\n\n`,
    );
  } else {
    response.end(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: answer }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
    );
  }
  return true;
}

export function respondToSessionName(body, response) {
  return respondToAuxiliary(
    body,
    response,
    "Generate a concise semantic session title",
    "Fixture session",
  );
}

export function respondToPromptPrediction(body, response) {
  return respondToAuxiliary(
    body,
    response,
    "Predict the next user prompt from the conversation data.",
    "",
  );
}
