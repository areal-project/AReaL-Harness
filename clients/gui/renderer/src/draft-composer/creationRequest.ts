import { UiMessageError } from "../i18n/uiMessage.js";
import { readSubmissionIdentityJson, safeReadString } from "../resilience/safeStorage.js";
import type { DraftComposerProps } from "../draftComposerTypes.js";
import { resolveDraftProfile } from "../ProfileDetails.js";
import { modelValue } from "../lib/draftModelSelection.js";
import { permissionOptions, planModeOptions, type PermissionPreset } from "../permissions.js";
import { revalidateComposerPlugins, type ComposerPluginSelection } from "../ComposerPlugins.js";
import { draftSkillsAvailable, readComposerSkills, type ComposerSkill } from "../ComposerSkills.js";
import type { Data } from "../services.js";
import type { Translate } from "../i18n/uiMessage.js";

/** 发送或准备浏览器草稿前，按当前服务代际核对权限能力与显式 Profile，避免丢失配置或误发越权预设。 */
export function validateDraftCreation(
  owner: Data,
  profileSelection: string,
  permission: PermissionPreset,
): void {
  const features = owner.core?.features;
  if (!features) {
    throw new UiMessageError({ id: "errors.draftSync" });
  }
  const profile = resolveDraftProfile(owner, profileSelection);
  if (profileSelection && !profile) {
    throw new UiMessageError({ id: "errors.draftProfile" });
  }
  if (profile?.readOnly === true) return;
  if (features.permissionPresets !== true) {
    throw new UiMessageError({ id: "errors.draftPermissionSupport" });
  }
  if (permission === "fullAccess" && features.permissionFullAccess !== true) {
    throw new UiMessageError({ id: "errors.draftFullAccess" });
  }
}

/** 从单一权威记录读取未结算的草稿创建请求 ID（优先 `:pending-create-request`，兼容旧 `:pending-create`）。 */
export function readPendingCreateId(key: string): { requestId: string | null; corrupt: boolean } {
  const loaded = readSubmissionIdentityJson<{ requestId?: unknown }>(
    `${key}:pending-create-request`,
    (value): value is { requestId?: unknown } =>
      value !== null &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      typeof (value as { requestId?: unknown }).requestId === "string" &&
      (value as { requestId: string }).requestId.trim().length > 0,
  );
  if (loaded.status === "ok" && typeof loaded.value.requestId === "string") {
    return { requestId: loaded.value.requestId, corrupt: false };
  }
  // 过渡：到 0.2.0 删 — 读取旧版纯字符串 :pending-create 未结算创建请求键
  const legacy = safeReadString(`${key}:pending-create`);
  if (legacy) return { requestId: legacy, corrupt: false };
  if (loaded.status === "corrupt") return { requestId: null, corrupt: true };
  return { requestId: null, corrupt: false };
}

function resolveCreationModel(
  models: readonly Data[],
  effectiveModel: string,
  currentModel?: Data,
): Data {
  const separator = effectiveModel.indexOf("/");
  return (
    models.find((item) => modelValue(item) === effectiveModel) ??
    currentModel ?? {
      providerId: effectiveModel.slice(0, separator) || null,
      modelId: effectiveModel.slice(separator + 1),
    }
  );
}

export function makeCreationRequest(
  owner: Data,
  selection: DraftComposerProps["worktree"],
  requestId: string,
  {
    profileSelection,
    permission,
    effectiveModel,
    currentModel,
    effort,
    requestedServiceTier,
    plan,
  }: {
    profileSelection: string;
    permission: PermissionPreset;
    effectiveModel: string;
    currentModel?: Data;
    effort?: string;
    requestedServiceTier?: "fast" | "default";
    plan: boolean;
  },
  firstMessage?: { text: string },
) {
  validateDraftCreation(owner, profileSelection, permission);
  const profile = resolveDraftProfile(owner, profileSelection);
  const chosen = resolveCreationModel(owner.models, effectiveModel, currentModel);
  const parameters = { ...chosen.parameters };
  delete parameters.reasoningEffort;
  if (effort) parameters.reasoningEffort = effort;
  if (requestedServiceTier) parameters.serviceTier = requestedServiceTier;
  if (chosen.capabilities?.reasoning === false) delete parameters.reasoningSummary;
  return {
    projectId: owner.id,
    requestId,
    parameters,
    options: planModeOptions(plan, permissionOptions(permission)),
    ...(profileSelection && profile
      ? { profile: { id: profile.id, revision: profile.revision } }
      : {}),
    ...(effectiveModel && chosen.providerId
      ? { model: { providerId: chosen.providerId, modelId: chosen.modelId } }
      : {}),
    ...(selection ? { worktree: { ...selection } } : {}),
    ...(firstMessage ? { firstMessage } : {}),
  };
}

export async function validateDraftReferences(
  readAction: DraftComposerProps["readAction"],
  owner: Data,
  key: string,
  text: string,
  profileSelection: string,
  selection: DraftComposerProps["worktree"],
  t: Translate,
  captured?: { skills: ComposerSkill[]; plugins: ComposerPluginSelection[] },
) {
  const profile = resolveDraftProfile(owner, profileSelection);
  await revalidateComposerPlugins(
    readAction,
    {
      kind: "mainDraft",
      projectId: owner.id,
      coreInstanceId: owner.core?.instanceId,
      connectionGeneration: owner.core?.connectionGeneration,
      ...(profile ? { profile: { id: profile.id, revision: profile.revision } } : {}),
    },
    key,
    text,
    t("chat.composer.pluginReferenceUnavailable"),
    captured?.plugins,
  );
  const selectedSkills = captured?.skills ?? readComposerSkills(key);
  if (
    selectedSkills.length &&
    !(await draftSkillsAvailable(
      readAction,
      owner.id,
      profile,
      selectedSkills,
      !profileSelection && selection?.mode !== "worktree",
    ))
  )
    throw new UiMessageError({ id: "errors.draftSkillVersion" });
}
