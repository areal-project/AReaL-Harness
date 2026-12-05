"use strict";

function isSelectableModel(item) {
  return (
    !!item &&
    item.availability !== "unavailable" &&
    (item.available !== false || item.availability === "checking")
  );
}

function firstAvailableModel(models) {
  if (!Array.isArray(models) || !models.length) return undefined;
  return (
    models.find(
      (item) =>
        item && item.providerId && item.availability !== "unavailable" && item.available !== false,
    ) ??
    models.find((item) => item && item.availability !== "unavailable" && item.available !== false)
  );
}

function resolveNewConversationModel(models, lastAcceptedModel, catalogReady = models.length > 0) {
  const remembered =
    lastAcceptedModel &&
    models.find(
      (item) =>
        (item.providerId ?? null) === (lastAcceptedModel.model?.providerId ?? null) &&
        item.modelId === lastAcceptedModel.modelId &&
        isSelectableModel(item),
    );
  const pending = !catalogReady;
  if (lastAcceptedModel) {
    if (!remembered && !pending) {
      // 上次使用的模型已不可用时，绝不静默切换为其他模型，交由用户确认或修复。
      return {
        candidate: undefined,
        rememberedEffort: undefined,
        notice: "remembered-unavailable",
      };
    }
    const candidate = remembered ?? {
      providerId: lastAcceptedModel.model?.providerId ?? null,
      modelId: lastAcceptedModel.modelId,
      availability: "checking",
    };
    const effort = lastAcceptedModel.reasoningEffort;
    const supported =
      candidate?.capabilities?.reasoningEffortOptions ??
      (candidate?.reasoningEffortOptions?.length ? candidate.reasoningEffortOptions : undefined);
    const configuredEffort = effort ?? candidate?.parameters?.reasoningEffort;
    const unsupportedEffort =
      configuredEffort != null &&
      configuredEffort !== "default" &&
      (candidate?.capabilities?.reasoning === false ||
        (supported != null && !supported.includes(configuredEffort)));
    return {
      candidate,
      rememberedEffort: unsupportedEffort
        ? resolveModelEffort(candidate, configuredEffort)
        : effort,
      notice: unsupportedEffort ? "effort-unsupported" : undefined,
    };
  }
  // 首次使用且尚无历史受理偏好时，零摩擦预选列表中的第一个可用模型。
  const candidate = firstAvailableModel(models);
  return {
    candidate,
    rememberedEffort: undefined,
    notice: undefined,
  };
}

function resolveModelEffort(model, preferredEffort) {
  if (!model || model.capabilities?.reasoning === false) return undefined;
  const options =
    model.capabilities?.reasoningEffortOptions ??
    (model.reasoningEffortOptions?.length ? model.reasoningEffortOptions : undefined);
  if (options == null) return preferredEffort ?? model.parameters?.reasoningEffort;
  const configured = [preferredEffort, model.parameters?.reasoningEffort];
  const selected = configured.find(
    (effort) => effort != null && (effort === "default" || options.includes(effort)),
  );
  if (selected !== undefined) return selected;
  if (!options.length) return "default";
  if (configured.some((effort) => effort != null))
    return options.includes("medium") ? "medium" : options[0];
  return undefined;
}

module.exports = { resolveNewConversationModel, resolveModelEffort };
