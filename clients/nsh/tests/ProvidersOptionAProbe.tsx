import { Storage, Text, View, mount, signal } from "nsh";
import { Window } from "nsh/desktop";
import { NativeSettingsView } from "../features/settings";
import type { SettingsPageId } from "../features/settings/copy";
import { WINDOW_BACKDROP } from "../ui-kit/design";
import { createSettingsWorkbenchFixture } from "./visual/settingsWorkbenchFixtures";

async function start() {
  const scene = (await Storage.getItem("providersScene")) || "full";
  const initialPage: SettingsPageId = scene === "chat-defaults" ? "general" : "models";

  const fx = createSettingsWorkbenchFixture({
    emptyProviders: scene === "zero-enabled" || scene === "codex-oauth",
    localSources:
      scene === "codex-oauth"
        ? [{ providerId: "chatgpt-siwc", source: "codex-cli" }]
        : scene === "local-rollback"
          ? [
              { providerId: "ollama", source: "server" },
              { providerId: "deepseek", envVar: "DEEPSEEK_API_KEY" },
            ]
          : scene === "full"
            ? [
                { providerId: "ollama", source: "server" },
                { providerId: "deepseek", envVar: "DEEPSEEK_API_KEY" },
              ]
            : [],
    failDiscoverForProvider: scene === "local-rollback" ? "Ollama" : undefined,
    discoveredModels:
      scene === "full" || scene === "local-rollback"
        ? [
            "deepseek-chat",
            "deepseek-reasoner",
            "deepseek-v4-pro",
            "deepseek-v4-flash",
            "deepseek-coder",
            "deepseek-lite",
            "deepseek-mini",
            "deepseek-embed",
            "qwen-extra-1",
            "qwen-extra-2",
          ]
        : undefined,
    subscriptionAccounts: [
      { id: "acct-pro-1", email: "dev@areal-labs.ai", planType: "Pro" },
      { id: "acct-team-2", email: "team@areal-labs.ai", planType: "Team" },
    ],
  });

  const ops = signal<string[]>([]);
  const baseWrite = fx.host.workbenchWrite!;
  fx.host.workbenchWrite = async (method, params, opts) => {
    ops.set([...ops(), `${method}:${String(params.operation ?? "")}`]);
    return baseWrite(method, params, opts);
  };
  const baseLocal = fx.host.localSettings!;
  fx.host.localSettings = async (method, params, connId) => {
    if (method === "subscription.command") {
      const kind = String((params.action as { kind?: string } | undefined)?.kind ?? "");
      ops.set([...ops(), `sub:${kind}`]);
    }
    return baseLocal(method, params, connId);
  };

  mount(() => (
    <Window
      id="main"
      title="Providers Option A Probe"
      backdrop={WINDOW_BACKDROP}
      defaultSize={{ width: 1180, height: 860 }}
    >
      <View class="flex-1">
        <Text testID="probe.ops">{() => ops().join("|")}</Text>
        <View class="flex-1">
          <NativeSettingsView
            host={fx.host}
            snapshot={{
              projects: fx.projects,
              activeTarget: { projectId: fx.projects[0].projectId, threadId: "thread-s3-main" },
              librarySettings: {},
              sourceId: "src-s3",
              nativeDesktop: true,
            }}
            appearance={{ theme: "light", uiFontSize: 14 }}
            locale="en"
            initialPage={initialPage}
            onAppearanceChange={() => {}}
          />
        </View>
      </View>
    </Window>
  ));
}

void start();
