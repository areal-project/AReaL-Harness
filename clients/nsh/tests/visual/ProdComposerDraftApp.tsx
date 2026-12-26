import { mount } from "nsh";
import { Window } from "nsh/desktop";
import { DraftComposerView } from "../../features/chat/DraftComposerView";
import { WINDOW_BACKDROP } from "../../ui-kit/design";
import {
  COMPOSER_PROJECT,
  createDraftWorktreeFixture,
  makeComposerCatalog,
} from "./composerFixtures";

const { host } = createDraftWorktreeFixture({
  createMode: "hold",
  worktreeRecordState: "settingUp",
});

mount(() => (
  <Window
    id="main"
    title="AReaL Harness · Draft Composer & Worktree"
    backdrop={WINDOW_BACKDROP}
    defaultSize={{ width: 1120, height: 860 }}
  >
    <DraftComposerView
      host={host}
      project={COMPOSER_PROJECT}
      projectName="AReaL-Harness"
      sourceRoot="/workspace/AReaL-Harness"
      initialWorktreeOpen={true}
      projectThreads={[{ threadId: "thread-1", title: "Previous Session" }]}
      observer={{
        onControllerReady: (ctrl, refresh) => {
          // 预加载选项并进入真实 creating 阶段（展示禁用发送外观、分支/Environment 选择与实时 Setting up 进度条）。
          void ctrl.tree.load().then(async () => {
            ctrl.tree.choose("feat/nsh-v1-replacement", "env-mac", "");
            ctrl.change({
              text: "Implement Slice 2 native Composer controls and verify Light/Dark Retina parity.",
              model: { providerId: "openai", modelId: "gpt-5.4" },
            });
            void ctrl.submit(makeComposerCatalog({ fullAccessAvailable: true, goals: true }));
            await ctrl.tree.progress();
            refresh();
          });
        },
      }}
      onCreated={() => {}}
      onOpenModelsSettings={() => {}}
      onOpenWorktreeSettings={() => {}}
    />
  </Window>
));
