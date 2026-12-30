import { resolveDraftModel } from "../features/chat/composer/catalog";
import { creationParams } from "../features/chat/composer/draft";
import { coldConfiguration } from "../features/chat/composer/coldConfiguration";
import { makeComposerCatalog } from "./visual/composerFixtures";
import { expect, open, test } from "nsh/test";

const desktop = { platform: "macos" as const, width: 1120, height: 900 };
const notice = "Select an available model before sending.";

test("draft refresh preserves the explicit provider and requires a new choice", async () => {
  const app = await open("./DraftGenerationProbe.tsx", desktop);
  await app.type("id:draft.composer.input", "preserve this");
  await app.press("id:composer.modelMenu");
  await app.press("id:composer.modelOption.openai.gpt-5.4-mini");
  await app.waitFor("GPT-5.4 Mini");
  await app.press("id:removeModel");
  expect(app.accessibility("id:draft.composer.send")?.disabled).toBe(true);
  expect(app.texts()).toContain(notice);
  expect(app.texts()).toContain("gpt-5.4-mini");
  expect(app.value("id:draft.composer.input")).toBe("preserve this");
  await app.type("id:draft.composer.input", "!");
  await app.keyboard.press("enter");
  expect(app.texts()).toContain("sent:");
  await app.press("id:composer.modelMenu");
  await app.press("id:composer.modelOption.other.gpt-5.4-mini");
  expect(app.accessibility("id:draft.composer.send")?.disabled).toBe(false);
  expect(app.texts()).not.toContain(notice);
});

test("projectless remount shows a removed explicit choice and blocks send", async () => {
  const app = await open("./ParityLoop2Probe.tsx", {
    ...desktop, storage: { scene: "empty", scenario: "removedAfterPick" },
  });
  await app.press("id:projectless.modelLabel");
  await app.press("id:projectless.model.anthropic.claude-opus-4-6");
  await app.type("id:projectless.composer.input", "preserve this");
  await app.press("id:surface.tasks");
  await app.waitFor("id:native.tasks.root");
  await app.press("id:sidebar.nav.back");
  await app.waitFor("id:projectless.modelLabel");
  expect(app.accessibility("id:projectless.composer.send")?.disabled).toBe(true);
  expect(app.texts()).toContain("claude-opus-4-6");
  expect(app.texts()).toContain(notice);
});

test("projectless missing remembered provider blocks preparation until reselected", async () => {
  const app = await open("./ParityLoop2Probe.tsx", {
    ...desktop, storage: { scene: "empty", scenario: "missingModel" },
  });
  await app.waitFor("id:projectless.modelLabel");
  await app.type("id:projectless.composer.input", "preserve this");
  expect(app.accessibility("id:projectless.composer.send")?.disabled).toBe(true);
  expect(app.texts()).toContain(notice);
  await app.keyboard.press("enter");
  expect(app.accessibility("id:probe.calls")?.name ?? "").not.toContain("prepare:");
  await app.press("id:projectless.modelLabel");
  await app.press("id:projectless.model.openai.gpt-5.4");
  expect(app.accessibility("id:projectless.composer.send")?.disabled).toBe(false);
  expect(app.texts()).not.toContain(notice);
  expect(app.value("id:projectless.composer.input")).toBe("preserve this");
});

test("loading keeps the selection pending, a settled empty catalog requires re-selection", () => {
  const draft = { model: { providerId: "a", modelId: "same" } };
  const pending = resolveDraftModel(null, draft);
  expect(pending.model).toEqual(draft.model);
  expect(pending.reselect).toBe(false);
  expect(pending.sendable).toBe(undefined);
  const empty = resolveDraftModel({ models: [] }, draft);
  expect(empty.model).toEqual(draft.model);
  expect(empty.reselect).toBe(true);
  expect(empty.sendable).toBe(undefined);
});

test("NSH skips unsendable first-use rows but never substitutes a preferred model", () => {
  const valid = { providerId: "b", modelId: "same", available: true };
  for (const row of [
    { ...valid, providerId: "" },
    { ...valid, providerId: "a", availability: "checking" as const, available: false },
    { ...valid, providerId: "a", unavailableReason: "offline" },
  ]) {
    const models = [row, valid];
    expect(resolveDraftModel({ models }, {}).sendable?.providerId).toBe("b");
    const model = { providerId: row.providerId, modelId: row.modelId };
    const lastAcceptedModel = { modelId: row.modelId, model };
    for (const draft of [{ model }, {}]) {
      const result = resolveDraftModel({ models, lastAcceptedModel }, draft);
      expect(result.model).toEqual(model);
      expect(result.sendable).toBe(undefined);
      expect(result.reselect).toBe(true);
    }
  }
});

test("draft effort uses NSH options, keeps explicit values and omits the service default", () => {
  const model = { providerId: "a", modelId: "same" };
  const row = { ...model, available: true, reasoningEffortOptions: ["unknown", "low", "high"],
    capabilities: { reasoning: true, tools: true, vision: true, reasoningEffortOptions: ["medium"] } };
  const lastAcceptedModel = { modelId: model.modelId, model, reasoningEffort: "high", acceptedAt: 1 };
  const catalog = { ...makeComposerCatalog(), models: [row], lastAcceptedModel };
  expect(resolveDraftModel(catalog, {}).effort).toBe("high");
  expect(resolveDraftModel(catalog, { model, effort: "low" }).effort).toBe("low");
  expect(resolveDraftModel(catalog, { model }).effort).toBe(undefined);
  lastAcceptedModel.reasoningEffort = "medium";
  expect(resolveDraftModel(catalog, {}).effort).toBe(undefined);
  lastAcceptedModel.reasoningEffort = "unknown";
  expect(resolveDraftModel(catalog, {}).effort).toBe(undefined);
  lastAcceptedModel.reasoningEffort = "default";
  const selection = resolveDraftModel(catalog, {});
  const params = creationParams({ text: "go", permission: "ask", model: selection.sendable,
    effort: selection.effort }, catalog);
  expect(JSON.stringify(params.parameters)).toBe("{}");
});

test("cold thread display follows delta, base, remembered and default without editing the delta", () => {
  const snapshot = { threadId: "t", turns: [], freshness: "idle" as const, canSend: true, pendingUnknownCount: 0 };
  const catalog = makeComposerCatalog();
  catalog.models[1].isDefault = true;
  const model = (modelId: string) => ({ providerId: "a", modelId });
  const delta = {};
  const base = { revision: 1, model: model("base") };
  const read = () => coldConfiguration(undefined, snapshot, undefined, true, delta, catalog);
  expect(read().model?.modelId).toBe(catalog.models[1].modelId);
  catalog.lastAcceptedModel = { model: model("last"), modelId: "last", reasoningEffort: "high", acceptedAt: 1 };
  expect(read().model?.modelId).toBe("last");
  expect(coldConfiguration(undefined, snapshot, base, true, delta, catalog).model).toEqual(base.model);
  expect(coldConfiguration(undefined, snapshot, base, true, { model: model("edit") }, catalog).model).toEqual(model("edit"));
  expect(delta).toEqual({});
});
