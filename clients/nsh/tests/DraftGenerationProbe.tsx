import { mount, signal, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import { Button } from "nsh-longbridge";
import { DraftComposerView } from "../features/chat/DraftComposerView";
import { UserFeedbackBar } from "../features/chat/UserFeedbackBar";
import type { AdvancedSnapshot } from "../features/chat/advancedController";
import { COMPOSER_PROJECT, createDraftWorktreeFixture, makeComposerCatalog } from "./visual/composerFixtures";

const { host } = createDraftWorktreeFixture({ createMode: "unknown" });
const project = { ...COMPOSER_PROJECT };
const generation = signal(project.serviceGeneration);
const revision = signal(0);
const read = signal("");
const sent = signal("");
host.liveServiceGeneration = () => generation();
host.composerModels = async (id, serviceGeneration) => {
  if (id !== project.projectId || serviceGeneration !== generation()) throw Error("Catalog changed");
  read.set(generation());
  const catalog = makeComposerCatalog();
  if (revision()) {
    const [first, chosen] = catalog.models;
    catalog.models = [first, { ...chosen, providerId: "other" }];
    catalog.lastAcceptedModel = { model: { providerId: "openai", modelId: first.modelId },
      modelId: first.modelId, acceptedAt: 1, reasoningEffort: null };
  }
  return { ...catalog, serviceGeneration: generation() };
};
const command = host.command!;
host.command = (method, params) => {
  sent.set(String(params?.serviceGeneration));
  return command(method, params);
};
mount(() => (
  <Window id="main" title="Draft">
    <View style={{ flex: 1 }}>
      <Button testID="removeModel" onPress={() => revision.set(1)}>Remove model</Button>
      <Button testID="rotate" onPress={() => generation.set(generation() + "-next")}>Rotate</Button>
      <Text>{() => "read:" + read()}</Text>
      <Text>{() => "sent:" + sent()}</Text>
      <View testID="feedback.bounds" style={{ width: 180, flexDirection: "row" }}>
        <UserFeedbackBar target={{ turnId: "t", itemId: "narrow" }}
          snapshot={() => ({ feedback: [], operations: [], reads: { availability: "failed" } } as unknown as AdvancedSnapshot)}
          onRate={() => {}} onReasonChange={() => {}} onSubmit={() => {}} onCheckStatus={() => {}}
          onRetryAvailability={() => {}} />
      </View>
      <DraftComposerView host={host} project={project} projectName="Draft" sourceRoot="/workspace"
        modelsCatalogRevision={revision} currentGeneration={generation} onCreated={() => false} />
    </View>
  </Window>
));
