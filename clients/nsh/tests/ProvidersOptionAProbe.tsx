import { Storage, Text, View, mount, signal } from "nsh";
import { Window } from "nsh/desktop";
import { Button } from "nsh-longbridge";
import { NativeSettingsView } from "../features/settings";
import type { SettingsPageId } from "../features/settings/copy";
import { WINDOW_BACKDROP } from "../ui-kit/design";
import { createSettingsWorkbenchFixture } from "./visual/settingsWorkbenchFixtures";

function makeModels(prefix: string, count: number): string[] {
  return Array.from({ length: count }, (_, idx) => `${prefix}-${String(idx + 1).padStart(3, "0")}`);
}

async function start() {
  const scene = (await Storage.getItem("providersScene")) || "full";
  const seed = await Storage.getItem("modelSeed");
  const initialPage: SettingsPageId = scene === "chat-defaults" ? "general" : "models";

  const discoveredModels =
    scene === "discover-64"
      ? makeModels("cap64", 64)
      : scene === "discover-65"
        ? makeModels("cap65", 65)
        : scene === "discover-512"
          ? makeModels("or512", 530)
          : scene === "full" || scene === "local-rollback" || scene === "import-rollback"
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
            : undefined;

  const initialProviders =
    scene === "keyless-quickpaste"
      ? [
          {
            id: "openrouter",
            name: "OpenRouter",
            endpoint: "https://openrouter.ai/api/v1",
            baseUrl: "https://openrouter.ai/api/v1",
            protocol: "chatCompletions",
            enabled: false,
            parameters: {},
            connection: {
              definitionId: "openrouter",
              connectionId: "conn-openrouter",
              billing: "api",
              authentication: "none",
              credentialSource: "none",
              region: null,
              discovery: { strategy: "modelsEndpoint", path: "/models", shape: "openai" },
              capabilityDefaults: { stream: true, tools: true, usage: true },
            },
            models: [{ id: "openai/gpt-4o-mini", enabled: true, parameters: {} }],
          },
        ]
      : scene === "discover-64" || scene === "discover-65"
        ? [
            {
              id: "openrouter",
              name: "OpenRouter",
              endpoint: "https://openrouter.ai/api/v1",
              baseUrl: "https://openrouter.ai/api/v1",
              protocol: "chatCompletions",
              enabled: true,
              parameters: {},
              connection: {
                definitionId: "openrouter",
                connectionId: "conn-openrouter",
                billing: "api",
                authentication: "apiKey",
                credentialSource: "stored",
                region: null,
                discovery: { strategy: "modelsEndpoint", path: "/models", shape: "openai" },
                capabilityDefaults: { stream: true, tools: true, usage: true },
              },
              models: seed === "overrides"
                ? [
                    { id: "cap64-001", enabled: true, parameters: { maxOutputTokens: 1234 } },
                    { id: "cap64-002", enabled: true, parameters: {} },
                  ]
                : [],
            },
          ]
        : undefined;

  const fx = createSettingsWorkbenchFixture({
    emptyProviders: scene === "zero-enabled" || scene === "codex-oauth" || scene === "keyless-quickpaste",
    initialProviders,
    importedModels: seed === "preset"
      ? [
          { id: "deepseek-v4-pro", enabled: true },
          { id: "deepseek-v4-flash", enabled: true },
        ]
      : undefined,
    localSources:
      scene === "codex-oauth"
        ? [{ providerId: "chatgpt-siwc", source: "codex-cli" }]
        : scene === "local-rollback" ||
            scene === "import-rollback" ||
            scene === "full" ||
            scene === "discover-64" ||
            scene === "discover-65"
          ? [
              { providerId: "ollama", source: "server" },
              { providerId: "deepseek", envVar: "DEEPSEEK_API_KEY" },
            ]
          : [],
    failDiscoverForProvider:
      scene === "local-rollback"
        ? "Ollama"
        : scene === "import-rollback"
          ? "DeepSeek"
          : undefined,
    discoveredModels,
    subscriptionAccounts: [
      { id: "acct-pro-1", email: "dev@areal-labs.ai", planType: "Pro" },
      { id: "acct-team-2", email: "team@areal-labs.ai", planType: "Team" },
    ],
  });

  const ops = signal<string[]>([]);
  const lastSave = signal("");
  const maxSavedModels = signal(0);
  const providerSummary = signal("");
  const settingsMounted = signal(true);
  const gateSave = scene === "keyless-quickpaste";
  const commandHeld = signal(false);
  let holdCommand = false;
  let releaseCommand: (() => void) | undefined;

  const syncProviderSummary = () => {
    const summary = fx
      .getProviders()
      .map((p) => {
        const models = Array.isArray(p.models) ? p.models : [];
        const summary = `${String(p.id)}:${models.length}:${String(p.enabled !== false)}`;
        if (!seed) return summary;
        const row = models.find((m) => m.id === (seed === "preset" ? "deepseek-v4-flash" : "cap64-001"));
        return row ? `${summary}:${row.id}=${row.enabled}:${row.parameters?.maxOutputTokens ?? ""}` : summary;
      })
      .join(",");
    providerSummary.set(summary);
  };
  syncProviderSummary();

  const baseWrite = fx.host.workbenchWrite!;
  fx.host.workbenchWrite = async <T,>(
    method: Parameters<typeof baseWrite>[0],
    params: Parameters<typeof baseWrite>[1],
    opts: Parameters<typeof baseWrite>[2],
  ) => {
    const op = String(params.operation ?? "");
    ops.set([...ops(), `${method}:${op}`]);
    if (method === "providers.command" && op === (gateSave ? "save" : "discover") && holdCommand) {
      holdCommand = false;
      commandHeld.set(true);
      await new Promise<void>((resolve) => {
        releaseCommand = resolve;
      });
      commandHeld.set(false);
    }
    if (method === "providers.command" && (op === "save" || op === "saveAndApply")) {
      const provider = params.provider as {
        enabled?: boolean;
        models?: unknown[];
        name?: string;
        baseUrl?: string;
      };
      const count = Array.isArray(provider?.models) ? provider.models.length : 0;
      if (count > maxSavedModels()) maxSavedModels.set(count);
      lastSave.set(
        `enabled=${String(provider?.enabled !== false)}|auth=${String(params.authentication ?? "")}|key=${String(params.apiKey ?? "")}|models=${count}|maxModels=${Math.max(maxSavedModels(), count)}`,
      );
    }
    try {
      const res = await baseWrite<T>(method, params, opts);
      syncProviderSummary();
      return res;
    } catch (err) {
      syncProviderSummary();
      throw err;
    }
  };
  const baseLocal = fx.host.localSettings!;
  fx.host.localSettings = async (method, params, connId) => {
    if (method === "subscription.command") {
      const kind = String((params.action as { kind?: string } | undefined)?.kind ?? "");
      ops.set([...ops(), `sub:${kind}`]);
    }
    return baseLocal(method, params, connId);
  };

  const showControls =
    scene === "full" ||
    scene === "import-rollback" ||
    scene === "discover-64" ||
    scene === "discover-65" ||
    scene === "discover-512" ||
    scene === "keyless-quickpaste";

  mount(() => (
    <Window
      id="main"
      title="Providers Option A Probe"
      backdrop={WINDOW_BACKDROP}
      defaultSize={{ width: 1180, height: 860 }}
    >
      <View class="flex-1">
        <View class="flex-row flex-wrap items-center gap-1">
          <Text testID="probe.ops">{() => ops().join("|")}</Text>
          <Text testID="probe.lastSave">{() => lastSave()}</Text>
          <Text testID="probe.providers">{() => providerSummary()}</Text>
          <Text testID={gateSave ? "probe.saveHeld" : "probe.discoverHeld"}>
            {() => (commandHeld() ? (gateSave ? "save-held" : "discover-held") : "")}
          </Text>
          {showControls ? (
            <View class="flex-row gap-1">
              <Button
                size="sm"
                variant="ghost"
                testID={gateSave ? "probe.holdSave" : "probe.holdDiscover"}
                onPress={() => {
                  holdCommand = true;
                }}
              >
                {gateSave ? "Hold Save" : "Hold Discover"}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                testID={gateSave ? "probe.releaseSave" : "probe.releaseDiscover"}
                onPress={() => releaseCommand?.()}
              >
                {gateSave ? "Release Save" : "Release Discover"}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                testID="probe.bumpRevUnrelated"
                onPress={() => {
                  fx.bumpRevisionExternally();
                  syncProviderSummary();
                }}
              >
                Bump Unrelated
              </Button>
              <Button
                size="sm"
                variant="ghost"
                testID="probe.bumpRevModifyImported"
                onPress={() => {
                  fx.bumpRevisionExternally((list) => {
                    const imported = list.find((p) => String(p.id).includes("deepseek"));
                    if (seed === "preset" && Array.isArray(imported?.models)) {
                      const flash = imported.models.find((m) => m.id === "deepseek-v4-flash");
                      if (flash) flash.enabled = false;
                    } else if (imported) {
                      imported.models = [{ id: "concurrent-added", enabled: true, parameters: {} }];
                    }
                  });
                  syncProviderSummary();
                }}
              >
                Bump Modify Imported
              </Button>
              <Button
                size="sm"
                variant="ghost"
                testID="probe.unmountSettings"
                onPress={() => settingsMounted.set(false)}
              >
                Unmount Settings
              </Button>
            </View>
          ) : null}
        </View>
        <View class="flex-1">
          {() =>
            settingsMounted() ? (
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
            ) : (
              <Text testID="probe.unmounted">settings-unmounted</Text>
            )
          }
        </View>
      </View>
    </Window>
  ));
}

void start();
