import { resolveModelEffort, resolveNewConversationModel } from "../index.ts";

const model = { modelId: "same", providerId: "a", reasoningEffortOptions: ["low", "medium"] };
const other = { ...model, providerId: "b" };
const last = { modelId: "same", model: { providerId: "a" }, reasoningEffort: "high" };
const pending = resolveNewConversationModel([other], last, false);
if (pending.candidate?.providerId !== "a" || pending.candidate.availability !== "checking")
  throw Error("lost pending choice");
const missing = resolveNewConversationModel([other, { ...model, available: false }], last);
if (missing.candidate || missing.notice !== "remembered-unavailable")
  throw Error("silently switched providers");
const selected = resolveNewConversationModel([other, model], last);
if (
  selected.candidate !== model ||
  selected.rememberedEffort !== "medium" ||
  selected.notice !== "effort-unsupported"
)
  throw Error("unsupported effort fallback");
if (resolveNewConversationModel([{ ...other, available: false }, model]).candidate !== model)
  throw Error("first available choice");
if (resolveModelEffort({ ...model, capabilities: { reasoning: false } }, "low") !== undefined)
  throw Error("reasoning disabled");
if (resolveModelEffort(model, "default") !== "default") throw Error("lost explicit default");

const loading = resolveNewConversationModel([], last, false);
const empty = resolveNewConversationModel([], last, true);
if (loading.candidate?.availability !== "checking" || empty.candidate || empty.notice)
  throw Error("ready empty catalog must clear the pending candidate");
for (const providerId of ["", null]) {
  const unresolved = resolveNewConversationModel([model], { ...last, model: { providerId } }, true);
  if (unresolved.candidate || unresolved.notice !== "remembered-unavailable")
    throw Error("provider-less preference matched a named provider");
}
// 共享层允许展示检查中的候选，首次自动选择仍跳过它。发送资格由客户端判定。
const checking = { ...model, availability: "checking", available: false };
if (resolveNewConversationModel([checking, other], last, true).candidate !== checking ||
    resolveNewConversationModel([checking, other], null, true).candidate !== other)
  throw Error("checking model display and first-use selection diverged");
