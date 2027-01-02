import { tr } from "../../../shared/i18n";
import type { ShellHostAdapter } from "../../chat/types";
import type {
  WorkbenchProviderStatus as Status,
  WorkbenchProviderDraft as Draft,
  WorkbenchProviderDefinition as Definition,
  WorkbenchProviderCommandParams as Command,
  WorkbenchProviderValue as Value,
  NativeRevealParams,
  LocalSubscriptionHandoffParams,
  LocalSubscriptionCommandParams,
  SubscriptionSnapshot,
  SubscriptionAction,
  SubscriptionNetwork,
  MutationReceipt,
} from "../../../../client-ts/generated/host-protocol";
import {
  CrudSession,
  endpoint,
  subscriptionResult,
  subscriptionUnknown,
  record,
  requireValue,
  safeObject,
  text,
  revision,
  type SettingsTarget,
} from "./session";

export const reasoningLevels = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;
export type EditableModel = Draft["models"][number];
export const credentialProblems: Record<NonNullable<Status["credentialErrors"]>[string], string> = {
  storageLocked: "Unlock the system credential store and retry.",
  storageMissing: "Credential storage is missing. Restore it or review reset options.",
  storageAuthorizationRequired: "Authorize credential storage access.",
  credentialHostRestartRequired: "Restart the Host to reconnect credential storage.",
  storageTimeout: "Credential storage timed out. Check access and retry.",
  envelopeCorrupted: "Saved credentials are damaged. Restore or reset storage.",
  checkUnavailable: "Credential checks are unavailable. Retry the check.",
  migrationPending: "Finish credential migration before editing.",
};
export function providerApplyNotice(result: Pick<Status, "projects" | "revision" | "pendingApply">, projectId?: string) {
  if (!projectId && !result.pendingApply && !result.projects?.length) return { tone: "success" as const, message: tr("Provider saved.") };
  const row = projectId ? result.projects?.find(item => item.projectId === projectId) : undefined;
  const application = row?.application;
  const warning = (message: string) => ({ message, tone: "warning" as const });
  if (application && application.revision === result.revision) {
    if (row?.applied && application.kind === "applied") return { message: tr("Provider saved and applied."), tone: "success" as const };
    if (application.kind === "failed") return warning(tr("Provider saved. Could not apply it to this project."));
    if (application.kind === "saved") return warning(tr("Provider saved. It has not been applied to this project."));
    if (application.kind === "deferred") return warning(tr("Provider saved. Application to this project is pending."));
  }
  if (!row && result.pendingApply) return warning(tr("Provider saved. Application is pending."));
  return warning(tr("Provider saved. Application to this project is unconfirmed."));
}

export function providerGroups(status: Status, query = "") {
  const matches = status.data.filter((p) =>
    [p.id, p.name, p.baseUrl, ...p.models.map((m) => m.id)]
      .join(" ")
      .toLowerCase()
      .includes(query.trim().toLowerCase()),
  );
  const sources = status.effective?.sources;
  return {
    enabled: matches.filter((p) => p.enabled),
    disabled: matches.filter((p) => !p.enabled),
    templates: status.definitions.filter(
      (d) =>
        (d.kind === "api" || d.id === "custom-compatible" || d.id === "chatgpt-siwc") &&
        [d.id, d.name].join(" ").toLowerCase().includes(query.trim().toLowerCase()),
    ),
    overrides: record(sources)
      ? Object.entries(sources)
          .filter(
            ([k, v]) =>
              k.startsWith("model.") && record(v) && ["env", "cli"].includes(String(v.kind)),
          )
          .map(([field, v]) => ({ field, source: (v as { kind: string }).kind }))
      : [],
    diagnostics: Object.entries(status.credentialErrors ?? {}).map(([id, code]) => ({
      id,
      message: Object.hasOwn(credentialProblems, code)
        ? credentialProblems[code]
        : credentialProblems.checkUnavailable,
    })),
  };
}
export function isKeylessDefinition(item: Pick<Definition, "keyless" | "authMethods">): boolean {
  return (
    item.keyless === true ||
    (Array.isArray(item.authMethods) &&
      item.authMethods.length > 0 &&
      item.authMethods.every((m) => m === "none"))
  );
}

export function providerDraft(item: Definition | Status["data"][number]): Draft {
  const { name, baseUrl, protocol, models } = item;
  requireValue(item.id !== "chatgpt-siwc" || "connection" in item, "Use subscription login");
  requireValue(
    protocol === "chatCompletions" || protocol === "responses",
    "Unsupported provider protocol",
  );
  return {
    name,
    baseUrl,
    protocol,
    models: models.map((m) => ({ ...m })),
    ...(item.apiKeyHeader ? { apiKeyHeader: item.apiKeyHeader } : {}),
    ...(item.apiVersion ? { apiVersion: item.apiVersion } : {}),
    ...("connection" in item
      ? { id: item.id, enabled: item.enabled, parameters: item.parameters }
      : { enabled: true }),
  };
}

export function duplicateProviderDraft(
  provider: Status["data"][number],
  existingNames: readonly string[],
): Draft {
  const baseName = provider.name.trim() || provider.id;
  const taken = new Set(existingNames.map((n) => n.trim().toLowerCase()));
  let suffix = 2;
  let candidate = `${baseName} (${suffix})`;
  while (taken.has(candidate.toLowerCase())) {
    suffix += 1;
    candidate = `${baseName} (${suffix})`;
  }
  const protocol =
    provider.protocol === "responses" ? "responses" : "chatCompletions";
  return {
    name: candidate,
    baseUrl: provider.baseUrl,
    protocol,
    enabled: true,
    models: provider.models.map((m) => ({
      ...m,
      parameters: m.parameters ? { ...m.parameters } : undefined,
      capabilities: m.capabilities ? { ...m.capabilities } : undefined,
    })),
    ...(provider.parameters ? { parameters: { ...provider.parameters } } : {}),
    ...(provider.apiKeyHeader ? { apiKeyHeader: provider.apiKeyHeader } : {}),
    ...(provider.apiVersion ? { apiVersion: provider.apiVersion } : {}),
  };
}
function limits(params: Draft["parameters"]) {
  requireValue(
    params?.contextWindowTokens == null || params.contextWindowTokens <= 2_000_000,
    "Context window exceeds 2,000,000 tokens",
  );
  for (const n of [params?.contextWindowTokens, params?.maxOutputTokens])
    if (n != null)
      requireValue(Number.isSafeInteger(n) && n > 0, "Expected a positive token limit");
}
export function editModel(
  model: EditableModel,
  others: EditableModel[] = [],
  previousId = model.id,
): EditableModel {
  safeObject(model);
  text(model.id);
  const id = model.id.trim();
  requireValue(!others.some((m) => m.id.trim() === id), "Duplicate model ID");
  if (model.displayName !== undefined)
    requireValue(typeof model.displayName === "string" && !model.displayName.includes("\0"));
  const next = {
    ...model,
    id,
    displayName: model.displayName?.trim(),
    parameters: { ...model.parameters },
  };
  if (previousId !== id) delete next.reportedContextWindowTokens;
  limits(next.parameters);
  if (model.enabled !== undefined) requireValue(typeof model.enabled === "boolean");
  const c = model.capabilities;
  if (c) {
    requireValue([c.tools, c.vision, c.reasoning].every((v) => typeof v === "boolean"));
    const options = c.reasoningEffortOptions;
    if (options)
      requireValue(
        Array.isArray(options) && options.every((x) => reasoningLevels.some((v) => v === x)),
        "Invalid reasoning level",
      );
    next.capabilities = { ...c };
    if (!c.reasoning) {
      delete next.parameters.reasoningEffort;
      delete next.parameters.reasoningSummary;
      delete next.capabilities.reasoningEffortOptions;
    } else if (options)
      next.capabilities.reasoningEffortOptions = reasoningLevels.filter((x) => options.includes(x));
  }
  return next;
}
export class ProviderEditor {
  private baseline: string;
  draft: Draft;
  credentialsChanged = false;
  authentication: "apiKey" | "none";
  constructor(
    draft: Draft,
    readonly expectedRevision: string,
    private readonly initialAuthentication: "apiKey" | "none" = "apiKey",
  ) {
    this.authentication = initialAuthentication;
    text(expectedRevision);
    this.baseline = JSON.stringify(draft);
    this.draft = JSON.parse(this.baseline);
  }
  get dirty() {
    return this.credentialsChanged || this.authentication !== this.initialAuthentication ||
      JSON.stringify(this.draft) !== this.baseline;
  }
  discard() {
    this.draft = JSON.parse(this.baseline);
    this.credentialsChanged = false;
    this.authentication = this.initialAuthentication;
  }
  search(query: string) {
    return this.draft.models.filter((m) =>
      [m.id, m.displayName].join(" ").toLowerCase().includes(query.toLowerCase()),
    );
  }
  put(model: EditableModel, previousId?: string) {
    const rows = this.draft.models;
    const index =
      previousId === undefined ? rows.length : rows.findIndex((m) => m.id === previousId);
    requireValue(index >= 0);
    if (previousId === undefined) {
      requireValue(rows.length < 64, "A provider can save at most 64 models");
    }
    rows[index] = editModel(
      model,
      rows.filter((_, i) => i !== index),
      previousId,
    );
  }
  changeModel(id: string, action: "up" | "down" | "toggle" | "remove") {
    const rows = this.draft.models,
      i = rows.findIndex((m) => m.id === id);
    requireValue(i >= 0);
    if (action === "remove") rows.splice(i, 1);
    else if (action === "toggle") rows[i] = { ...rows[i], enabled: rows[i].enabled === false };
    else {
      const j = i + (action === "up" ? -1 : 1);
      requireValue(j >= 0 && j < rows.length);
      [rows[i], rows[j]] = [rows[j], rows[i]];
    }
  }
  addDiscovered(result: Extract<Value, { models: string[] }>, ids: string[]) {
    requireValue(this.draft.enabled !== false);
    for (const id of new Set(ids)) {
      requireValue(result.models.includes(id));
      if (!this.draft.models.some((m) => m.id === id))
        this.put({
          id,
          enabled: true,
          parameters:
            result.modelParameters && Object.hasOwn(result.modelParameters, id)
              ? result.modelParameters[id]
              : {},
        });
    }
  }
}
function status(v: unknown) {
  return (
    record(v) &&
    typeof v.revision === "string" &&
    Array.isArray(v.data) &&
    Array.isArray(v.definitions)
  );
}
export class ModelsController extends CrudSession {
  constructor(host: ShellHostAdapter, target: SettingsTarget) {
    super(host, target, "providers");
  }
  async list(recheck = false) {
    const result = await this.read<Status>("providers.read", { operation: "list", recheck });
    requireValue(status(result));
    return result;
  }
  async detectLocal() {
    const result = await this.read<Status>("providers.read", { operation: "detectLocal" });
    requireValue(status(result));
    return result;
  }
  command<C extends Command>(input: C) {
    safeObject(input);
    const op = input.operation;
    if (op !== "probe" && op !== "discover" && op !== "authorizeStorage")
      text(input.expectedRevision);
    if (op === "importLocalSource") text(input.localSource);
    if (op === "remove" || op === "removeAndApply" || op === "probe") text(input.id);
    if (op === "save" || op === "saveAndApply") {
      const p = input.provider;
      safeObject(p);
      text(p.name);
      endpoint(p.baseUrl);
      limits(p.parameters);
      if (p.id !== undefined) text(p.id);
      if (input.apiKey !== undefined) text(input.apiKey);
      requireValue(
        /^https?:\/\/[^\s/?#@]+(?:\/[^\s?#]*)?$/i.test(p.baseUrl) &&
          ["chatCompletions", "responses"].includes(p.protocol),
        "Invalid provider endpoint",
      );
      requireValue(p.models.length <= 64, "A provider can save at most 64 models");
      requireValue(!(input.authentication === "none" && input.apiKey !== undefined));
      input = {
        ...input,
        provider: { ...p, models: p.models.map((m, i) => editModel(m, p.models.slice(0, i))) },
      };
    }
    if ("id" in input) text(input.id);
    if (op === "probe") text("model" in input ? input.model : input.modelId);
    if ((op === "default" || op === "defaultAndApply") && input.model) {
      text(input.model.providerId);
      text(input.model.modelId);
    }
    if (op === "discover" && "connection" in input) {
      endpoint(input.connection.baseUrl);
      if (input.connection.credential.kind === "saved") {
        text(input.connection.credential.expectedRevision);
        text(input.connection.credential.providerId);
      }
      if (input.connection.credential.kind === "draft") text(input.connection.credential.value);
    }
    return this.write<
      C["operation"] extends "probe"
        ? Extract<Value, { state: string }>
        : C["operation"] extends "discover"
          ? Extract<Value, { models: string[] }>
          : C["operation"] extends "resetStorage"
            ? Extract<Value, { storageReset: true }>
            : Status
    >(
      "providers.command",
      input,
      (v) =>
        record(v) &&
        (op === "probe"
          ? v.state === "connected"
          : op === "discover"
            ? Array.isArray(v.models) && v.models.every((x) => typeof x === "string")
            : op === "resetStorage"
              ? v.storageReset === true
              : status(v)),
    );
  }
  private revealEpoch = 0;
  hide() {
    this.revealEpoch++;
  }
  async reveal(
    id: string,
    expectedRevision: string,
    display: (value: string) => void,
  ) {
    text(id);
    requireValue(new TextEncoder().encode(id).length <= 128);
    text(expectedRevision);
    const epoch = ++this.revealEpoch,
      c = this.connection();
    const params: Omit<NativeRevealParams,"ownerNonce"> = {
      id,
      expectedRevision,
      expectedGeneration: c.generation,
    };
    const result = await this.host.localSettings!("providers.revealKey", params, c.connectionId);
    if (epoch !== this.revealEpoch || this.connection().connectionId !== c.connectionId) return;
    requireValue(record(result));
    text(result.apiKey);
    display(result.apiKey);
  }
}
class SubscriptionMutation extends CrudSession {
  protected mutate(
    snapshot: SubscriptionSnapshot,
    method: "subscription.command" | "subscription.handoff",
    body:
      | Omit<LocalSubscriptionCommandParams, "requestId" | "sourceId" | "expectedGeneration">
      | Omit<LocalSubscriptionHandoffParams, "requestId" | "sourceId" | "expectedGeneration">,
  ) {
    safeObject(body);
    const { sourceId, generation } = snapshot;
    requireValue(sourceId === this.target.sourceId && generation === this.connection().generation);
    const operation = "action" in body ? body.action.kind : "handoff";
    const connection = this.connection();
    return this.guarded(
      method,
      operation,
      async (requestId) => {
        const r = await this.host.localSettings!(
          method,
          { ...body, sourceId, expectedGeneration: generation, requestId },
          connection.connectionId,
        );
        requireValue(
          record(r) &&
            r.method === method &&
            r.requestId === requestId &&
            (r.state === "acceptedPending" || r.state === "outcomeUnknown" ||
              (r.state === "completed" && subscriptionResult(r.result, operation, sourceId)) ||
              (r.state === "blocked" && record(r.error))),
          "Check subscription receipt",
        );
        const receipt = r as MutationReceipt;
        return r.state === "blocked" && subscriptionUnknown(r.error)
          ? { ...receipt, state: "outcomeUnknown" }
          : receipt;
      },
      undefined,
      (r) =>
        r.state === "acceptedPending" || r.state === "outcomeUnknown" ||
        (r.state === "blocked" && r.error?.code !== "subscriptionUnavailable"),
    );
  }
}
// begin 的终态要等登录回调，取消有独立的 requestId 和回执。
class LoginCancellation extends SubscriptionMutation {
  cancel(snapshot: SubscriptionSnapshot) {
    const loginId = snapshot.login?.loginId;
    text(loginId);
    revision(snapshot.accountEpoch);
    requireValue(snapshot.owner === "nativeV1");
    return this.mutate(snapshot, "subscription.command", {
      action: { kind: "cancel", loginId },
      expectedAccountEpoch: snapshot.accountEpoch,
    });
  }
}
export function isFirstSignIn(snapshot: SubscriptionSnapshot) {
  // 过渡：到 0.2.0 删。无 owner 的空来源也沿用旧枚举，只有首次登录可触发 Host 初始化。
  return snapshot.owner === "legacy" && snapshot.state === "signed_out" &&
    snapshot.accountRevision === 0 && snapshot.transportRevision === 0 &&
    snapshot.accountEpoch === 0 && snapshot.authenticated === false && !snapshot.login;
}

export class SubscriptionController extends SubscriptionMutation {
  readonly cancellation: LoginCancellation;
  constructor(host: ShellHostAdapter, target: SettingsTarget) {
    super(host, target, "subscription");
    this.cancellation = new LoginCancellation(host, target, "cancelLogin");
  }
  async readAccount() {
    const c = this.connection(),
      r = await this.host.localSettings!(
        "subscription.read",
        { sourceId: this.target.sourceId },
        c.connectionId,
      );
    requireValue(
      record(r) &&
        r.sourceId === this.target.sourceId &&
        r.generation === c.generation &&
        c.connectionId === this.connection().connectionId &&
        // 过渡：到 0.2.0 删。跟随订阅迁移移除旧所有权。
        ["nativeV1", "legacy"].includes(String(r.owner)),
    );
    revision(r.accountRevision);
    revision(r.transportRevision);
    return r as SubscriptionSnapshot;
  }
  handoff(snapshot: SubscriptionSnapshot, migrationId: string, network: SubscriptionNetwork) {
    // 过渡：到 0.2.0 删。跟随订阅迁移移除旧所有权。
    requireValue(snapshot.owner === "legacy" && !isFirstSignIn(snapshot));
    text(migrationId);
    revision(snapshot.accountRevision);
    revision(snapshot.transportRevision);
    return this.mutate(snapshot, "subscription.handoff", {
      migrationId,
      network,
      expectedAccountRevision: snapshot.accountRevision,
      expectedTransportRevision: snapshot.transportRevision,
    });
  }
  action(snapshot: SubscriptionSnapshot, action: SubscriptionAction) {
    requireValue(snapshot.owner === "nativeV1" || (action.kind === "begin" && isFirstSignIn(snapshot)));
    revision(snapshot.accountEpoch);
    if (action.kind === "cancel") {
      text(action.loginId);
      requireValue(action.loginId === snapshot.login?.loginId);
      return this.cancellation.cancel(snapshot);
    }
    if (action.kind === "select") text(action.accountId);
    if (action.kind === "probe") text(action.model);
    if (action.kind === "configureNetwork")
      requireValue(
        action.network && action.expectedTransportRevision === snapshot.transportRevision,
      );
    requireValue(!this.cancellation.pending);
    return this.mutate(snapshot, "subscription.command", {
      action,
      expectedAccountEpoch: snapshot.accountEpoch,
    });
  }
}
