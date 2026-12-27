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
