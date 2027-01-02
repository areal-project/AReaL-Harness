import type { WorkbenchHost } from "../../app-shell/contracts";
import type {
  ShellFrame,
  WorkbenchWriteMethod,
} from "../../features/chat/types";
import type { NativeSettingsProjectItem } from "../../features/settings/settingsController";

export interface SettingsWorkbenchFixtureOptions {
  pendingApply?: boolean;
  readOnly?: boolean;
  zeroThreadProject?: boolean;
  stoppedProject?: boolean;
  userOnly?: boolean;
  subscriptionOwner?: "nativeV1" | "legacy";
  freshSubscription?: boolean;
  subscriptionPendingLogin?: boolean;
  subscriptionAccounts?: Array<{ id: string; email: string; planType?: string }>;
  localSources?: Array<
    { providerId: string; envVar: string } | { providerId: string; source: "server" | "codex-cli" }
  >;
  emptyProviders?: boolean;
  initialProviders?: Array<Record<string, unknown>>;
  importedModels?: Array<{ id: string; enabled: boolean }>;
  failDiscoverForProvider?: string;
  discoveredModels?: string[];
  unknownNextMethod?: string;
  reconcileOutcome?: "accepted" | "rejected" | "stillUnknown";
  nativeDesktop?: boolean;
}

export const WORKBENCH_PROJECTS: NativeSettingsProjectItem[] = [
  {
    projectId: "proj-areal",
    name: "AReaL-Harness",
    serviceGeneration: "svc-s3-1",
    alias: { sourceId: "src-s3", projectId: "proj-areal" },
    threads: [
      { threadId: "thread-s3-main", title: "Slice 3 Native Settings Parity" },
    ],
  },
  {
    projectId: "proj-empty",
    name: "Zero-Thread Sandbox",
    serviceGeneration: "svc-s3-2",
    alias: { sourceId: "src-s3", projectId: "proj-empty" },
    threads: [],
  },
];

export function createSettingsWorkbenchFixture(
  options: SettingsWorkbenchFixtureOptions = {},
) {
  const readOnly = options.readOnly === true;
  const projects: NativeSettingsProjectItem[] = options.userOnly
    ? []
    : options.stoppedProject
      ? [
          {
            ...WORKBENCH_PROJECTS[0],
            state: "stopped",
            serviceGeneration: undefined,
          },
        ]
      : options.zeroThreadProject
        ? [WORKBENCH_PROJECTS[1]]
        : WORKBENCH_PROJECTS;

  const calls: Array<{
    channel: "read" | "write" | "local" | "desktop";
    method: string;
    params: Record<string, unknown>;
    commandId?: string;
  }> = [];

  let providerRevNum = 12;
  let defaultModel: { providerId: string; modelId: string } | null = options.emptyProviders
    ? null
    : {
        providerId: "openai",
        modelId: "gpt-5.4",
      };
  let providers: Array<Record<string, unknown>> = options.initialProviders
    ? options.initialProviders.map((p) => JSON.parse(JSON.stringify(p)) as Record<string, unknown>)
    : options.emptyProviders
      ? []
      : [
    {
      id: "openai",
      name: "OpenAI",
      endpoint: "https://api.openai.com/v1",
      baseUrl: "https://api.openai.com/v1",
      protocol: "responses",
      enabled: true,
      parameters: {},
      connection: {
        definitionId: "openai",
        connectionId: "conn-openai",
        billing: "api",
        authentication: "apiKey",
        credentialSource: "stored",
        region: null,
        discovery: { strategy: "modelsEndpoint", path: "/models", shape: "openai" },
        capabilityDefaults: { stream: true, tools: true, usage: true },
      },
      models: [
        {
          id: "gpt-5.4",
          displayName: "GPT-5.4 Flagship",
          enabled: true,
          parameters: {
            contextWindowTokens: 1000000,
            maxOutputTokens: 32768,
            reasoningEffort: "high",
          },
          capabilities: {
            tools: true,
            vision: true,
            reasoning: true,
            reasoningEffortOptions: ["none", "minimal", "low", "medium", "high", "xhigh", "max"],
          },
        },
        {
          id: "gpt-5.4-mini",
          displayName: "gpt-5.4-mini",
          enabled: true,
          parameters: {
            contextWindowTokens: 400000,
            maxOutputTokens: 16384,
            reasoningEffort: "medium",
          },
          capabilities: {
            tools: true,
            vision: true,
            reasoning: true,
            reasoningEffortOptions: ["low", "medium", "high"],
          },
        },
        {
          id: "gpt-4.1-mini",
          displayName: "GPT-4.1 Mini",
          enabled: false,
          parameters: { contextWindowTokens: 128000, maxOutputTokens: 16384 },
          capabilities: { tools: true, vision: true, reasoning: false },
        },
      ],
    },
    {
      id: "anthropic",
      name: "Anthropic",
      endpoint: "https://api.anthropic.com/v1",
      baseUrl: "https://api.anthropic.com/v1",
      protocol: "responses",
      enabled: true,
      parameters: {},
      connection: {
        definitionId: "anthropic",
        connectionId: "conn-anthropic",
        billing: "api",
        authentication: "apiKey",
        credentialSource: "stored",
        region: null,
        discovery: { strategy: "modelsEndpoint", path: "/models", shape: "anthropic" },
        capabilityDefaults: { stream: true, tools: true, usage: true },
      },
      models: [
        {
          id: "claude-sonnet-4",
          displayName: "Claude Sonnet 4",
          enabled: true,
          parameters: {
            contextWindowTokens: 200000,
            maxOutputTokens: 16384,
            reasoningEffort: "medium",
          },
          capabilities: {
            tools: true,
            vision: true,
            reasoning: true,
            reasoningEffortOptions: ["low", "medium", "high", "max"],
          },
        },
      ],
    },
    {
      id: "local-ollama",
      name: "Local Ollama",
      endpoint: "http://127.0.0.1:11434/v1",
      baseUrl: "http://127.0.0.1:11434/v1",
      protocol: "chatCompletions",
      enabled: false,
      parameters: {},
      connection: {
        definitionId: "custom-compatible",
        connectionId: "conn-ollama",
        billing: "selfHosted",
        authentication: "none",
        credentialSource: "none",
        region: null,
        discovery: { strategy: "modelsEndpoint", path: "/models", shape: "openai" },
        capabilityDefaults: { stream: true, tools: true, usage: null },
      },
      models: [
        {
          id: "qwen3-coder",
          displayName: "Qwen3 Coder Local",
          enabled: true,
          parameters: { contextWindowTokens: 65536, maxOutputTokens: 8192 },
          capabilities: { tools: true, vision: false, reasoning: false },
        },
      ],
    },
    {
      id: "staging-azure",
      name: "Staging Gateway",
      endpoint: "https://staging.example.internal/v1",
      baseUrl: "https://staging.example.internal/v1",
      protocol: "responses",
      enabled: false,
      parameters: {},
      connection: {
        definitionId: "custom-compatible",
        connectionId: "conn-staging",
        billing: "api",
        authentication: "apiKey",
        credentialSource: "stored",
        region: null,
        discovery: { strategy: "none", path: "", shape: "none" },
        capabilityDefaults: { stream: true, tools: true, usage: null },
      },
      models: [
        {
          id: "staging-default",
          enabled: true,
          parameters: { contextWindowTokens: 128000, maxOutputTokens: 8192 },
          capabilities: { tools: true, vision: false, reasoning: false },
        },
      ],
    },
  ];

  let credentialErrors: Record<string, string> = options.emptyProviders
    ? {}
    : {
        "staging-azure": "storageLocked",
      };

  let subscriptionOwner: "nativeV1" | "legacy" = options.subscriptionOwner ?? "nativeV1";
  let subscriptionPendingLogin = options.subscriptionPendingLogin === true;
  let subscriptionAuthed =
    subscriptionOwner === "nativeV1" && !subscriptionPendingLogin && !options.emptyProviders;
  const subscriptionAccounts = options.subscriptionAccounts ?? [
    { id: "acct-pro-1", email: "dev@areal-labs.ai", planType: "Pro" },
  ];
  let activeSubAccountId = subscriptionAccounts[0]?.id ?? "acct-pro-1";
  let accountEpoch = 4;
  let accountRevision = 6;
  let transportRevision = 3;

  let pluginRev = 9;
  let marketplaces: Array<{ name: string; root: string; sourceUrl?: string }> = [
    {
      name: "areal-official",
      root: "/workspace/marketplaces/areal-official",
      sourceUrl: "https://github.com/sailfishc/areal-plugin",
    },
    {
      name: "team-local",
      root: "/workspace/marketplaces/team-local",
    },
  ];

  let plugins: Array<Record<string, unknown>> = [
    {
      id: "github-review@areal-official",
      name: "github-review",
      displayName: "GitHub PR & Issue Suite",
      description: options.userOnly ? "" : "Automated pull request triage, code review rules, and GitHub MCP integration.",
      installed: true,
      enabled: true,
      version: "2.4.0",
      installedVersion: "2.4.0",
      revision: pluginRev,
      source: "/workspace/marketplaces/areal-official/github-review",
      sourceDigest: "sha256:gh-240",
      installedDigest: "sha256:gh-240",
      components: ["skills", options.userOnly ? "mcp" : "mcpServers", "hooks"],
      diagnostics: [],
      installedSkills: [
        {
          id: "pr-checklist",
          name: "PR Review Checklist",
          description: "Review pull requests for protocol safety and test coverage.",
          revision: "1",
          root: "/workspace/marketplaces/areal-official/github-review/skills/pr-checklist",
          packageRoot: "/workspace/marketplaces/areal-official/github-review",
          pluginId: "github-review@areal-official",
          allowImplicitInvocation: true,
          onboarding: false,
        },
      ],
      skills: [
        {
          id: "pr-checklist",
          name: "PR Review Checklist",
          description: "Review pull requests for protocol safety and test coverage.",
          revision: "1",
          root: "/workspace/marketplaces/areal-official/github-review/skills/pr-checklist",
          packageRoot: "/workspace/marketplaces/areal-official/github-review",
          pluginId: "github-review@areal-official",
          allowImplicitInvocation: true,
          onboarding: false,
        },
      ],
      setupRequired: true,
      userConfiguration: {
        revision: pluginRev,
        missingRequired: [],
        fields: {
          orgSlug: {
            definition: {
              type: "string",
              title: "GitHub Organization",
              description: "Default organization namespace for PR queries",
              required: true,
              sensitive: false,
            },
            configured: true,
            value: "areal-labs",
          },
          maxFiles: {
            definition: {
              type: "number",
              title: "Max Diff Files",
              description: "Upper bound on files analyzed per review pass",
              required: false,
              sensitive: false,
              default: 40,
            },
            configured: true,
            value: 50,
          },
          autoComment: {
            definition: {
              type: "boolean",
              title: "Draft Inline Comments",
              description: "Prepare suggested comments without publishing automatically",
              required: false,
              sensitive: false,
              default: true,
            },
            configured: true,
            value: true,
          },
          webhookSecret: {
            definition: {
              type: "string",
              title: "Webhook Signing Secret",
              description: "Stored in Host credential storage, never persisted in UI state",
              required: false,
              sensitive: true,
            },
            configured: true,
          },
        },
      },
    },
    {
      id: "linear-triage@areal-official",
      name: "linear-triage",
      displayName: "",
      description: "Synchronize backlog issues and sprint priorities from Linear workspaces.",
      installed: false,
      enabled: false,
      version: "1.3.1",
      revision: pluginRev,
      source: "/workspace/marketplaces/areal-official/linear-triage",
      sourceDigest: "sha256:lin-131",
      admissionDigest: "sha256:lin-131",
      components: ["skills"],
      diagnostics: [],
      skills: [],
    },
    {
      id: "legacy-sync@team-local",
      name: "legacy-sync",
      displayName: "Legacy Telemetry Sync",
      description: "Internal sync plugin requiring host contract v2.",
      installed: true,
      enabled: false,
      version: "0.8.0",
      installedVersion: "0.8.0",
      revision: pluginRev,
      source: "/workspace/marketplaces/team-local/legacy-sync",
      sourceDigest: "sha256:leg-080",
      installedDigest: "sha256:leg-080",
      components: ["hooks"],
      diagnostics: [],
      skills: [],
      installedComponentSupport: {
        digest: "sha256:leg-080",
        manifestFormat: "portable1",
        components: [],
        compatibility: {
          state: "blocked",
          reasonCodes: ["host_protocol_too_old", "missing_sandbox_capability", "requiredKindMissing:skills", "future_reason"],
        },
        validation: {
          scope: "user",
          provider: "local",
          platform: "macos",
          distribution: "desktop",
        },
      },
    },
  ];

  let pluginComponents: Record<string, Array<{ id: string; kind: "skill" | "mcpServer"; name: string; enabled: boolean }>> = {
    "github-review@areal-official": [
      { id: "pr-checklist", kind: "skill", name: "PR Review Checklist", enabled: true },
      { id: "github-api", kind: "mcpServer", name: "GitHub API MCP", enabled: true },
      { id: "github-actions", kind: "mcpServer", name: "GitHub Actions MCP", enabled: false },
    ],
  };

  let pluginConnections = [
    {
      pluginId: "github-review@areal-official",
      installedDigest: "sha256:gh-240",
      state: "partial",
      trusted: true,
      authenticationTiming: "ON_USE",
      connectors: [],
      diagnostics: [{ serverId: "github-actions", class: "authentication" }],
      servers: [
        {
          serverId: "github-api",
          state: "connected",
          authentication: "optional",
          authenticationTiming: "ON_USE",
          projectEnabled: true,
          config: {
            authentication: true,
            authenticationRequirements: null,
            authenticationSupported: true,
            callTimeoutMs: 30000,
            disabledTools: [],
            enabled: true,
            enabledTools: null,
            startupTimeoutMs: 10000,
            transport: "streamable-http",
          },
          policy: {
            enabled: true,
            required: false,
            disabled_tools: [],
            tools: {},
          },
        },
        {
          serverId: "github-actions",
          state: "authRequired",
          authentication: "required",
          authenticationTiming: "ON_USE",
          projectEnabled: true,
          config: {
            authentication: true,
            authenticationRequirements: null,
            authenticationSupported: true,
            callTimeoutMs: 30000,
            disabledTools: [],
            enabled: true,
            enabledTools: null,
            startupTimeoutMs: 10000,
            transport: "streamable-http",
          },
          policy: {
            enabled: true,
            required: false,
            disabled_tools: [],
            tools: {},
          },
        },
      ],
    },
  ];

  let pluginHooks = [
    {
      pluginId: "github-review@areal-official",
      displayName: "Pre-merge Policy Hook",
      installedDigest: "sha256:gh-240",
      definitionDigest: "sha256:hook-def-1",
      enabled: true,
      trusted: true,
      diagnostics: [],
      definitions: [
        {
          definition: {
            id: "pre-merge-lint",
            event: "PreToolUse",
            async: false,
            digest: "sha256:hook-1",
            handler: { type: "command", command: "areal-policy-lint" },
            origin: "plugin",
            timeout_secs: 15,
          },
          trusted: true,
          readOnlyCommandTrusted: true,
        },
      ],
    },
  ];

  let directMcp: Array<{ id: string; name: string; server: Record<string, unknown> }> = [
    {
      id: "filesystem@local-mcp",
      name: "filesystem",
      server: {
        command: "/usr/local/bin/npx",
        args: ["--token", "argv-private-marker"],
        startup_timeout_ms: 8000,
        tool_timeout_sec: 45,
      },
    },
    {
      id: "private-url@local-mcp",
      name: "private-url",
      server: { url: "https://user:url-private-marker@example.org/private?secret=private-marker" },
    },
    {
      id: "docs-search@local-mcp",
      name: "docs-search",
      server: {
        url: "https://mcp.areal.internal/docs?key=private-marker",
        headers: { Authorization: "private-marker" }, env: { TOKEN: "private-marker" }, enabled_tools: ["lookup"],
        bearer_token_env_var: "DOCS_MCP_TOKEN",
        tool_timeout_sec: 30,
      },
    },
  ];

  let userSkillsRev = 3;
  let projectSkillsRev = 4;
  let userSkills: Array<Record<string, unknown>> = [
    {
      scope: "user",
      id: "tdd-guard",
      managed: false,
      name: "TDD Red-Green Guard",
      description: "Require failing tests before production edits.",
      enabled: true,
      overridden: true,
      revision: "u-rev-1",
      root: "/home/user/.areal/skills/tdd-guard",
    },
    {
      scope: "user",
      id: "release-notes",
      managed: false,
      name: "Release Notes Drafter",
      description: options.userOnly ? "" : "Generate structured release summaries from commit ranges.",
      enabled: true,
      overridden: false,
      revision: "u-rev-2",
      root: "/home/user/.areal/skills/release-notes",
    },
  ];

  let projectSkills: Array<Record<string, unknown>> = [
    {
      scope: "project",
      id: "tdd-guard",
      managed: false,
      name: "TDD Red-Green Guard (Project)",
      description: "Project-specific strict TDD workflow overriding user default.",
      enabled: true,
      overridden: false,
      revision: "p-rev-4",
      root: "/workspace/areal/.agents/skills/tdd-guard",
    },
    {
      scope: "project",
      id: "broken-link",
      managed: false,
      name: "Broken Skill Manifest",
      enabled: false,
      overridden: false,
      root: "/workspace/areal/.agents/skills/broken-link",
      error: "Skill path escapes trusted directory",
    },
  ];

  let armedUnknownMethod = options.unknownNextMethod ?? "";
  const maybeArmUnknown = (method: string, commandId: string) => {
    if (armedUnknownMethod && armedUnknownMethod === method) {
      armedUnknownMethod = "";
      throw Object.assign(new Error("socket_eof_after_admission"), {
        submissionUnknown: true,
        commandId,
        method,
      });
    }
  };

  const makeProviderStatus = () => {
    const rev = `prov-rev-${providerRevNum}`;
    return {
      path: "/workspace/.areal/providers.json",
      revision: rev,
      defaultModel,
      credentialStates: Object.fromEntries(
        providers.map((p) => [
          String(p.id),
          (p.connection as { authentication?: string })?.authentication === "none"
            ? "none"
            : "available",
        ]),
      ),
      credentialSources: Object.fromEntries(
        providers.map((p) => [
          String(p.id),
          (p.connection as { credentialSource?: string })?.credentialSource ?? "stored",
        ]),
      ),
      credentialErrors,
      effective: {
        sources: {
          "model.default": { kind: "env" },
        },
      },
      data: providers,
      projects: [
        {
          projectId: "proj-areal",
          root: "/workspace/areal",
          connected: true,
          applied: !options.pendingApply,
          error: null,
          application: options.pendingApply ? { kind: "deferred", reason: "busy", revision: rev } : { kind: "applied", revision: rev },
        },
      ],
      pendingApply: options.pendingApply ?? false,
      application: { kind: "applied", revision: rev },
      definitions: [
        {
          id: "openai",
          name: "OpenAI",
          kind: "api",
          protocol: "responses",
          baseUrl: "https://api.openai.com/v1",
          billing: "api",
          icon: "model-provider-openai.png",
          iconId: "openai-api",
          subtitle: "GPT and o-series models",
          getKeyUrl: "https://platform.openai.com/api-keys",
          protocols: ["responses", "chatCompletions"],
          authMethods: ["apiKey"],
          models: [{ id: "gpt-5.4", enabled: true }],
          configurationSchema: {},
          discovery: { strategy: "modelsEndpoint", path: "/models", shape: "openai" },
          capabilityDefaults: { stream: true, tools: true, usage: true },
          regions: [],
        },
        {
          id: "anthropic",
          name: "Anthropic",
          kind: "api",
          protocol: "responses",
          baseUrl: "https://api.anthropic.com/v1",
          billing: "api",
          icon: "anthropic",
          protocols: ["responses"],
          authMethods: ["apiKey"],
          models: [{ id: "claude-sonnet-4", enabled: true }],
          configurationSchema: {},
          discovery: { strategy: "modelsEndpoint", path: "/models", shape: "anthropic" },
          capabilityDefaults: { stream: true, tools: true, usage: true },
          regions: [],
        },
        {
          id: "moonshot",
          name: "Moonshot (Kimi)",
          kind: "api",
          protocol: "chatCompletions",
          baseUrl: "https://api.moonshot.cn/v1",
          billing: "api",
          icon: null,
          iconId: "moonshot",
          subtitle: "Moonshot AI",
          getKeyUrl: "https://platform.moonshot.cn/console/api-keys",
          protocols: ["chatCompletions"],
          authMethods: ["apiKey"],
          models: [{ id: "kimi-k3", enabled: true }],
          configurationSchema: {},
          discovery: { strategy: "models", path: "/models", shape: "data" },
          capabilityDefaults: { stream: true, tools: true, usage: true },
          regions: [
            { id: "cn", name: "CN", baseUrl: "https://api.moonshot.cn/v1" },
            { id: "global", name: "Global", baseUrl: "https://api.moonshot.ai/v1" },
          ],
        },
        {
          id: "azure-openai",
          name: "Azure OpenAI",
          kind: "api",
          protocol: "chatCompletions",
          baseUrl: "",
          billing: "api",
          icon: null,
          iconId: "azure-openai",
          subtitle: "Use your resource URL and deployment name",
          getKeyUrl: "https://portal.azure.com/",
          apiKeyHeader: "api-key",
          apiVersion: "2024-08-01-preview",
          protocols: ["chatCompletions", "responses"],
          authMethods: ["apiKey"],
          models: [{ id: "gpt-4o-mini", enabled: true }],
          configurationSchema: {},
          discovery: { strategy: "models", path: "/models", shape: "data" },
          capabilityDefaults: { stream: true, tools: true, usage: true },
          regions: [],
        },
        {
          id: "openrouter",
          name: "OpenRouter",
          kind: "api",
          protocol: "chatCompletions",
          baseUrl: "https://openrouter.ai/api/v1",
          billing: "api",
          icon: null,
          iconId: "openrouter",
          subtitle: "Multi-provider gateway",
          getKeyUrl: "https://openrouter.ai/keys",
          protocols: ["chatCompletions"],
          authMethods: ["apiKey"],
          models: [{ id: "openai/gpt-4o-mini", enabled: true }],
          configurationSchema: {},
          discovery: { strategy: "models", path: "/models", shape: "data" },
          capabilityDefaults: { stream: true, tools: true, usage: true },
          regions: [],
        },
        {
          id: "deepseek",
          name: "DeepSeek",
          kind: "api",
          protocol: "chatCompletions",
          baseUrl: "https://api.deepseek.com",
          billing: "api",
          icon: null,
          iconId: "deepseek",
          subtitle: "DeepSeek API",
          getKeyUrl: "https://platform.deepseek.com/api_keys",
          protocols: ["chatCompletions"],
          authMethods: ["apiKey"],
          models: [{ id: "deepseek-v4-pro", enabled: true }],
          configurationSchema: {},
          discovery: { strategy: "models", path: "/models", shape: "data" },
          capabilityDefaults: { stream: true, tools: true, usage: true },
          regions: [],
        },
        {
          id: "ollama",
          name: "Ollama",
          kind: "api",
          protocol: "chatCompletions",
          baseUrl: "http://localhost:11434/v1",
          billing: "local",
          icon: null,
          iconId: "ollama",
          subtitle: "Discover installed models",
          keyless: true,
          protocols: ["chatCompletions"],
          authMethods: ["none"],
          models: [],
          configurationSchema: {},
          discovery: { strategy: "models", path: "/models", shape: "data" },
          capabilityDefaults: { stream: true, tools: true, usage: true },
          regions: [],
        },
        {
          id: "custom-compatible",
          name: "自定义供应商",
          kind: "api",
          protocol: "chatCompletions",
          baseUrl: "https://api.custom.example/v1",
          billing: "api",
          icon: null,
          protocols: ["chatCompletions", "responses"],
          authMethods: ["apiKey", "none"],
          models: [],
          configurationSchema: {},
          discovery: { strategy: "modelsEndpoint", path: "/models", shape: "openai" },
          capabilityDefaults: { stream: true, tools: true, usage: null },
          regions: [],
        },
        {
          id: "chatgpt-siwc",
          name: "ChatGPT",
          kind: "subscription",
          protocol: "responses",
          baseUrl: "https://chatgpt.com/backend-api",
          billing: "subscription",
          icon: "openai",
          protocols: ["responses"],
          authMethods: ["oauth"],
          models: [],
          configurationSchema: {},
          discovery: { strategy: "none", path: "", shape: "none" },
          capabilityDefaults: { stream: true, tools: true, usage: true },
          regions: [],
        },
      ],
      ...(options.localSources ? { localSources: options.localSources } : {}),
    };
  };

  const makeSubscriptionSnapshot = () => {
    const activeAcc =
      subscriptionAccounts.find((a) => a.id === activeSubAccountId) ?? subscriptionAccounts[0];
    return {
      sourceId: "src-s3",
      generation: "gen-s3",
      owner: subscriptionOwner,
      accountRevision: options.freshSubscription ? 0 : accountRevision,
      transportRevision: options.freshSubscription && !subscriptionPendingLogin ? 0 : transportRevision,
      accountEpoch: options.freshSubscription ? 0 : accountEpoch,
      authenticated: subscriptionAuthed,
      state: subscriptionAuthed
        ? "ready"
        : subscriptionPendingLogin
          ? "pending"
          : "signed_out",
      email: subscriptionAuthed ? (activeAcc?.email ?? "dev@areal-labs.ai") : null,
      planType: subscriptionAuthed ? (activeAcc?.planType ?? "Pro") : null,
      activeAccountId: subscriptionAuthed ? (activeAcc?.id ?? "acct-pro-1") : null,
      accounts: subscriptionAuthed ? subscriptionAccounts : [],
      models: subscriptionAuthed
        ? [
            { id: "gpt-5.4", name: "GPT-5.4 (Subscription)" },
            { id: "gpt-5.4-mini", name: "GPT-5.4 Mini (Subscription)" },
            { id: "o4-mini", name: "o4-mini (Subscription)" },
          ]
        : [],
      login: subscriptionPendingLogin
        ? {
            loginId: "login-chatgpt-42",
            authUrl: "https://auth.openai.com/oauth/authorize?state=fixture",
          }
        : null,
    };
  };

  const host: WorkbenchHost & { calls: typeof calls } = {
    calls,
    authority: () => ({
      hostId: "host-s3-fixture",
      principal: "local-desktop",
      capabilities: {
        canOpen: true,
        canCreate: !readOnly,
        canSend: !readOnly,
        canInterrupt: !readOnly,
        canApprove: !readOnly,
        canLoadHistory: true,
        canCheckReceipt: true,
        canManage: !readOnly,
        canManageSurface: !readOnly,
        canReadOnlySettings: readOnly,
        canChooseProjectlessDirectory: !readOnly,
        canTerminal: true,
        hostRestartRequired: false,
        writeMethods: [
          "library.command",
          "worktree.read",
          "worktree.command",
          "providers.read",
          "providers.command",
          "plugins.read",
          "plugins.command",
          "manage.read",
          "manage.command",
          "tasks.read",
          "desktop.command",
          "session.control",
          "project.models",
          "command.read",
        ],
      },
    }),
    httpOrigin: () => "http://127.0.0.1:41909",
    connectionIdentity: () => ({ connectionId: "conn-s3", generation: "gen-s3" }),
    liveServiceGeneration: (projectId) =>
      projects.find((p) => p.projectId === projectId)?.serviceGeneration ?? "svc-s3-1",
    async subscribeShell(listener: (frame: ShellFrame) => void) {
      await Promise.resolve();
      listener({
        connectionId: "conn-s3",
        gatewayGeneration: "gen-s3",
        subscriptionId: "shell-s3",
        sequence: 1,
        snapshot: {
          projects: projects.map((p) => ({
            projectId: p.projectId,
            name: p.name,
            serviceGeneration: p.serviceGeneration ?? "svc-s3-1",
            summaries: {
              items: p.threads.map((t) => ({
                id: t.threadId,
                name: t.title ?? t.threadId,
                updatedAt: 5000,
              })),
            },
          })),
          navigation: [{ sourceId: "src-s3", state: "available", settings: {} }],
        },
      });
    },
    async openThread(projectId, threadId) {
      return {
        identity: {
          connectionId: "conn-s3",
          gatewayGeneration: "gen-s3",
          subscriptionId: `sub-${threadId}`,
          projectId,
          serviceGeneration: "svc-s3-1",
          threadId,
          sequence: 1,
        },
        writable: !readOnly,
        access: { kind: "live" },
        snapshot: {
          thread: { id: threadId, updatedAt: 5000, turns: [] },
          history: { view: "own", complete: true },
        },
      };
    },
    async sendTurn() {
      return { outcome: "accepted", turnId: "turn-s3" };
    },
    async checkCommandReceipt() {
      return { outcome: "accepted", turnId: "turn-s3" };
    },
    async readWorkbenchCommandReceipt(commandId, method) {
      calls.push({ channel: "read", method: "command.read", params: { commandId, method } });
      return { status: options.reconcileOutcome ?? "accepted" };
    },
    async localSettings<T>(method: string, params: Record<string, unknown>): Promise<T> {
      calls.push({ channel: "local", method, params });
      if (method === "providers.revealKey") {
        return { apiKey: "fixture-revealed-key-value" } as T;
      }
      if (method === "subscription.read") {
        return makeSubscriptionSnapshot() as T;
      }
      if (method === "subscription.handoff") {
        const reqId = String(params.requestId ?? "req-h");
        maybeArmUnknown("subscription.handoff", reqId);
        subscriptionOwner = "nativeV1";
        accountRevision += 1;
        transportRevision += 1;
        return {
          method: "subscription.handoff",
          requestId: reqId,
          state: "completed",
          result: makeSubscriptionSnapshot(),
        } as T;
      }
      if (method === "subscription.command") {
        const reqId = String(params.requestId ?? "req-s");
        const action = (params.action ?? {}) as { kind?: string; accountId?: string; target?: { kind?: string } };
        maybeArmUnknown("subscription.command", reqId);
        if (action.kind === "begin") {
          subscriptionOwner = "nativeV1";
          subscriptionPendingLogin = true;
          if (action.target?.kind !== "newAccount") {
            subscriptionAuthed = false;
          }
        } else if (action.kind === "cancel") {
          subscriptionPendingLogin = false;
        } else if (action.kind === "select" && action.accountId) {
          activeSubAccountId = action.accountId;
          accountEpoch += 1;
        } else if (action.kind === "probe") {
          return {
            method: "subscription.command",
            requestId: reqId,
            state: "completed",
            result: { state: "connected" },
          } as T;
        } else if (action.kind === "logout") {
          subscriptionAuthed = false;
          subscriptionPendingLogin = false;
          accountEpoch += 1;
        } else if (action.kind === "refreshCatalog") {
          accountRevision += 1;
        }
        return {
          method: "subscription.command",
          requestId: reqId,
          state: "completed",
          result: makeSubscriptionSnapshot(),
        } as T;
      }
      throw new Error(`Unsupported localSettings method: ${method}`);
    },
    async settingsDesktop(
      sourceId: string,
      command: "manage" | "resources",
      request: Record<string, unknown>,
      connectionId: string,
    ): Promise<unknown> {
      calls.push({
        channel: "desktop",
        method: `desktop.command:${command}`,
        params: { sourceId, command, request, connectionId },
      });
      const op = String(request.operation ?? "");
      if (command === "manage") {
        if (op === "pluginConnection") {
          const conn = pluginConnections.find((c) => c.pluginId === request.id);
          if (conn) {
            const nextState = request.connect ? "connected" : "disconnected";
            conn.state = nextState;
            conn.diagnostics = [];
            conn.servers = conn.servers.map((s) => ({ ...s, state: nextState }));
          }
          return { data: pluginConnections };
        }
        if (op === "pluginComponentConfigure") {
          const list = pluginComponents[String(request.id)] ?? [];
          const comp = request.component as { id: string };
          const found = list.find((c) => c.id === comp.id);
          if (found) found.enabled = Boolean(request.enabled);
          return { ok: true };
        }
        if (op === "pluginSetup") {
          return {
            requestId: String(request.requestId ?? "req-setup"),
            thread: { id: "thread-setup-1" },
            turn: { id: "turn-setup-1" },
          };
        }
        if (op === "pluginAuth") {
          return { status: "pending", authorizationUrl: "https://github.com/login/oauth/authorize" };
        }
        return { ok: true };
      }
      if (op === "skills") {
        const scope = String(request.scope ?? "user");
        return {
          revision: scope === "project" ? projectSkillsRev : userSkillsRev,
          data: scope === "project" ? projectSkills : userSkills,
          customDeployment: false,
        };
      }
      if (op === "skillRead") {
        const id = String(request.id ?? "");
        return {
          content: `# ${id}\n\n## Purpose\nEnforce disciplined red-green verification for every native settings workflow.\n\n## Rules\n1. Never persist API keys or transient secrets.\n2. Always verify Host receipt before retrying UNKNOWN mutations.`,
          truncated: false,
        };
      }
      if (op === "skillToggle") {
        const id = String(request.id ?? "");
        const scope = String(request.scope ?? "user");
        const enabled = Boolean(request.enabled);
        const expected = Number(request.expectedRevision ?? 0);
        const target = scope === "project" ? projectSkills : userSkills;
        const found = target.find((s) => s.id === id);
        if (found) found.enabled = enabled;
        const nextRev = expected + 1;
        if (scope === "project") projectSkillsRev = nextRev;
        else userSkillsRev = nextRev;
        return { revision: nextRev, warning: null };
      }
      if (op === "skillSave") {
        const id = String(request.id ?? "");
        const scope = String(request.scope ?? "user");
        const expected = Number(request.expectedRevision ?? 0);
        const entry = {
          scope,
          id,
          managed: false,
          name: String(request.name ?? id),
          description: String(request.description ?? ""),
          enabled: true,
          overridden: false,
          revision: "new-rev-1",
          root: `/${scope}/skills/${id}`,
        };
        const nextRev = expected + 1;
        if (scope === "project") {
          projectSkills = [...projectSkills, entry];
          projectSkillsRev = nextRev;
        } else {
          userSkills = [...userSkills, entry];
          userSkillsRev = nextRev;
        }
        return { revision: nextRev, warning: null };
      }
      return {};
    },
    async workbenchRead<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
      calls.push({ channel: "read", method, params });
      if (method === "providers.read") {
        return makeProviderStatus() as T;
      }
      if (method === "project.models") {
        return { data: [] } as T;
      }
      if (method === "plugins.read") {
        const op = String(params.operation ?? "");
        if (op === "plugins") {
          return {
            revision: pluginRev,
            marketplaces,
            errors: [],
            data: plugins,
          } as T;
        }
        if (op === "plugin") {
          const found = plugins.find((p) => p.id === params.id);
          if (!found) throw new Error(`Plugin not found: ${String(params.id)}`);
          return found as T;
        }
        if (op === "mcp") {
          return {
            revision: pluginRev,
            data: directMcp,
          } as T;
        }
      }
      if (method === "manage.read") {
        const op = String(params.operation ?? "");
        if (op === "pluginMcp") return { data: [...pluginConnections, ...directMcp.map(({ id }, i) => ({
          pluginId: id, installedDigest: "direct", servers: [], diagnostics: [],
          state: i ? "failed" : "pendingApply",
        }))] } as T;
        if (op === "pluginHooks") return { data: pluginHooks } as T;
        if (op === "pluginComponents") {
          const id = String(params.id ?? "");
          return { data: pluginComponents[id] ?? [] } as T;
        }
        if (op === "skills") {
          return {
            loaded: null,
            data: [
              {
                id: "nightly-triage",
                name: "Nightly Benchmark Triage",
                description: "Summarize failed nightly runs and highlight regressions.",
                revision: "t-rev-1",
                available: true,
                resourceRoot: null,
                resources: null,
              },
            ],
          } as T;
        }
        if (op === "skill") {
          const sk = (params.skill ?? {}) as { id?: string; revision?: string };
          const resource = String(params.resource ?? "SKILL.md");
          const offset = Number(params.offset ?? 0);
          const fullText =
            resource === "SKILL.md"
              ? `# ${sk.id ?? "skill"}\n\n## Managed Skill Instructions\nValidate every change against Host schema and capture Light/Dark screenshots.\n\n## Extended Reference (Page 2)\n- Confirm 2x Retina contrast.\n- Ensure zero leaked subprocesses on exit.`
              : `# Resource: ${resource}\n\nChecklist step 1: Verify contract schema.`;
          const allBytes = new TextEncoder().encode(fullText);
          const pageLen = resource === "SKILL.md" && offset === 0 ? Math.min(140, allBytes.length) : allBytes.length - offset;
          const slice = allBytes.slice(offset, offset + pageLen);
          let bin = "";
          for (let i = 0; i < slice.length; i++) bin += String.fromCharCode(slice[i]);
          const dataBase64 = btoa(bin);
          const nextOffset = offset + slice.length;
          return {
            id: sk.id ?? "skill",
            revision: sk.revision ?? "1",
            resource,
            sizeBytes: allBytes.length,
            nextOffset,
            eof: nextOffset === allBytes.length,
            dataBase64,
            text: null,
          } as T;
        }
      }
      return {} as T;
    },
    async workbenchWrite<T>(
      method: WorkbenchWriteMethod,
      params: Record<string, unknown>,
      opts: { commandId: string },
    ) {
      calls.push({ channel: "write", method, params, commandId: opts.commandId });
      maybeArmUnknown(method, opts.commandId);

      if (method === "providers.command") {
        const op = String(params.operation ?? "");
        if (op === "probe") {
          return {
            commandId: opts.commandId,
            method,
            admissionState: "accepted",
            submissionUnknown: false,
            receipt: ({ state: "connected", networkRoute: "direct", latencyMs: 42 } as unknown) as T,
          };
        }
        if (op === "discover") {
          const targetId = String(params.id ?? "");
          const conn = params.connection as { baseUrl?: string } | undefined;
          const connBaseUrl = String(conn?.baseUrl ?? "");
          const statusDefs = (makeProviderStatus().definitions ?? []) as Array<{
            id?: string;
            name?: string;
            baseUrl?: string;
          }>;
          const matchedDef = connBaseUrl
            ? statusDefs.find((d) => d.baseUrl === connBaseUrl)
            : undefined;
          if (
            options.failDiscoverForProvider &&
            (targetId === options.failDiscoverForProvider ||
              providers.find((p) => p.id === targetId)?.name === options.failDiscoverForProvider ||
              matchedDef?.id === options.failDiscoverForProvider ||
              matchedDef?.name === options.failDiscoverForProvider)
          ) {
            throw Object.assign(new Error("PROVIDER_CONNECTION_FAILED"), {
              commandId: opts.commandId,
              submissionUnknown: false,
            });
          }
          return {
            commandId: opts.commandId,
            method,
            admissionState: "accepted",
            submissionUnknown: false,
            receipt: ({
              models: options.discoveredModels ?? ["gpt-5.4-pro", "gpt-5.4-nano"],
              modelParameters: {
                "gpt-5.4-pro": { contextWindowTokens: 1000000, maxOutputTokens: 32768 },
              },
            } as unknown) as T,
          };
        }
        if (op === "importLocalSource") {
          if (params.expectedRevision !== makeProviderStatus().revision) throw Error("TARGET_CHANGED");
          const src = String(params.localSource ?? "");
          const map: Record<string, { id: string; name: string; baseUrl: string; protocol: string }> = {
            "codex-cli": { id: "openai-api", name: "OpenAI", baseUrl: "https://api.openai.com/v1", protocol: "responses" },
            OPENAI_API_KEY: { id: "openai-api", name: "OpenAI", baseUrl: "https://api.openai.com/v1", protocol: "responses" },
            DEEPSEEK_API_KEY: { id: "deepseek", name: "DeepSeek", baseUrl: "https://api.deepseek.com", protocol: "chatCompletions" },
            OPENROUTER_API_KEY: { id: "openrouter", name: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1", protocol: "chatCompletions" },
          };
          const preset = map[src];
          if (!preset) throw Error("INVALID_PARAMS");
          const id = `app_${src.toLowerCase().replace(/[^a-z0-9]+/g, "_")}_${providerRevNum + 1}`;
          providerRevNum += 1;
          providers = [
            ...providers,
            {
              id,
              name: preset.name,
              endpoint: preset.baseUrl,
              baseUrl: preset.baseUrl,
              protocol: preset.protocol,
              enabled: true,
              parameters: {},
              models: options.importedModels ?? [],
              connection: {
                definitionId: preset.id,
                connectionId: `conn-${id}`,
                billing: "api",
                authentication: "apiKey",
                credentialSource: "stored",
                region: null,
                discovery: { strategy: "models", path: "/models", shape: "data" },
                capabilityDefaults: { stream: true, tools: true, usage: true },
              },
            },
          ];
          return {
            commandId: opts.commandId,
            method,
            admissionState: "accepted",
            submissionUnknown: false,
            receipt: (makeProviderStatus() as unknown) as T,
          };
        }
        if (op === "resetStorage") {
          providerRevNum += 1;
          credentialErrors = {};
          return {
            commandId: opts.commandId,
            method,
            admissionState: "accepted",
            submissionUnknown: false,
            receipt: ({ storageReset: true } as unknown) as T,
          };
        }
        if (op === "authorizeStorage") {
          credentialErrors = {};
        } else if (op === "default" || op === "defaultAndApply") {
          if (params.expectedRevision !== makeProviderStatus().revision) throw Error("TARGET_CHANGED");
          providerRevNum += 1;
          defaultModel = (params.model as { providerId: string; modelId: string } | null) ?? null;
        } else if (op === "save" || op === "saveAndApply") {
          if (params.expectedRevision !== makeProviderStatus().revision) {
            throw Object.assign(new Error("TARGET_CHANGED"), {
              commandId: opts.commandId,
              submissionUnknown: false,
            });
          }
          const draft = params.provider as Record<string, unknown>;
          const id = String(draft.id ?? String(draft.name ?? "custom").toLowerCase().replace(/[^a-z0-9]+/g, "-"));
          const existing = providers.find((p) => p.id === id);
          const existingDefId = (existing?.connection as { definitionId?: string } | undefined)?.definitionId;
          const next = {
            ...draft,
            id,
            endpoint: String(draft.baseUrl ?? ""),
            parameters: (draft.parameters as Record<string, unknown> | undefined) ?? {},
            enabled: draft.enabled !== false,
            connection: {
              definitionId: existingDefId ?? id,
              connectionId: `conn-${id}`,
              billing: "api",
              authentication: params.authentication === "none" ? "none" : "apiKey",
              credentialSource: params.authentication === "none" ? "none" : "stored",
              region: null,
              discovery: { strategy: "modelsEndpoint", path: "/models", shape: "openai" },
              capabilityDefaults: { stream: true, tools: true, usage: true },
            },
          };
          const idx = providers.findIndex((p) => p.id === id);
          // 对齐 Host 的新供应商发现条件和 core/config 的 64 模型总容量与默认模型引用校验。
          const models = draft.models as Array<{ id: string; enabled?: boolean }>;
          if (models.length > 64) {
            throw Error("invalid provider name or model capacity");
          }
          if (next.enabled && idx < 0 && !models.length && (op === "saveAndApply" || params.discoverModels))
            throw Error("Unexpected discovery on empty provider");
          if (defaultModel && defaultModel.providerId !== "areal_openai" && defaultModel.providerId === id &&
              (!next.enabled || !models.some(m => m.enabled !== false && m.id === defaultModel?.modelId)))
            throw Error("INVALID_PARAMS");
          providerRevNum += 1;
          if (idx >= 0) providers[idx] = next;
          else providers = [...providers, next];
        } else if (op === "remove" || op === "removeAndApply") {
          if (params.expectedRevision !== makeProviderStatus().revision) throw Error("TARGET_CHANGED");
          providerRevNum += 1;
          providers = providers.filter((p) => p.id !== params.id);
        }
        return {
          commandId: opts.commandId,
          method,
          admissionState: "accepted",
          submissionUnknown: false,
          receipt: (makeProviderStatus() as unknown) as T,
        };
      }

      if (method === "plugins.command") {
        const op = String(params.operation ?? "");
        pluginRev += 1;
        if (op === "pluginResolve") {
          const found = plugins.find((p) => p.id === params.id)!;
          return {
            commandId: opts.commandId,
            method,
            admissionState: "accepted",
            submissionUnknown: false,
            receipt: ({ ...found, revision: pluginRev } as unknown) as T,
          };
        }
        if (op === "pluginInstall") {
          const found = plugins.find((p) => p.id === params.id)!;
          found.installed = true;
          found.enabled = true;
          found.installedVersion = found.version;
          found.installedDigest = found.sourceDigest;
          found.revision = pluginRev;
          return {
            commandId: opts.commandId,
            method,
            admissionState: "accepted",
            submissionUnknown: false,
            receipt: (found as unknown) as T,
          };
        }
        if (op === "pluginConfigure") {
          const found = plugins.find((p) => p.id === params.id)!;
          found.enabled = Boolean(params.enabled);
          found.revision = pluginRev;
          return {
            commandId: opts.commandId,
            method,
            admissionState: "accepted",
            submissionUnknown: false,
            receipt: (found as unknown) as T,
          };
        }
        if (op === "pluginUninstall") {
          const found = plugins.find((p) => p.id === params.id);
          if (found) {
            found.installed = false;
            found.enabled = false;
          }
        } else if (op === "mcpSave") {
          const name = String(params.name);
          const id = `${name}@local-mcp`;
          const entry = { id, name, server: params.server as Record<string, unknown> };
          const idx = directMcp.findIndex((m) => m.name === name);
          if (idx >= 0) directMcp[idx] = entry;
          else directMcp = [...directMcp, entry];
          return {
            commandId: opts.commandId,
            method,
            admissionState: "accepted",
            submissionUnknown: false,
            receipt: ({ id, revision: pluginRev } as unknown) as T,
          };
        } else if (op === "mcpRemove") {
          directMcp = directMcp.filter((m) => m.name !== params.name);
        } else if (op === "marketplaceAdd") {
          const root = String(params.root);
          const name = root.split("/").filter(Boolean).pop() ?? "custom-local";
          marketplaces = [...marketplaces, { name, root }];
        } else if (op === "marketplaceAddGit") {
          const url = String(params.url);
          const name = url.split("/").filter(Boolean).pop()?.replace(/\.git$/, "") ?? "custom-git";
          marketplaces = [...marketplaces, { name, root: `/workspace/marketplaces/${name}`, sourceUrl: url }];
        } else if (op === "marketplaceRemove") {
          marketplaces = marketplaces.filter((m) => m.root !== params.root);
        }
        return {
          commandId: opts.commandId,
          method,
          admissionState: "accepted",
          submissionUnknown: false,
          receipt: ({ revision: pluginRev, marketplaces, errors: [], data: plugins } as unknown) as T,
        };
      }

      if (method === "manage.command") {
        const op = String(params.operation ?? "");
        if (op === "pluginConnection") {
          const conn = pluginConnections.find((c) => c.pluginId === params.id);
          if (conn) {
            const nextState = params.connect ? "connected" : "disconnected";
            conn.state = nextState;
            conn.servers = conn.servers.map((s) => ({ ...s, state: nextState }));
          }
          return {
            commandId: opts.commandId,
            method,
            admissionState: "accepted",
            submissionUnknown: false,
            receipt: ({ pluginId: params.id, state: params.connect ? "connected" : "disconnected" } as unknown) as T,
          };
        }
        if (op === "pluginComponentConfigure") {
          const list = pluginComponents[String(params.id)] ?? [];
          const comp = params.component as { id: string };
          const found = list.find((c) => c.id === comp.id);
          if (found) found.enabled = Boolean(params.enabled);
          return {
            commandId: opts.commandId,
            method,
            admissionState: "accepted",
            submissionUnknown: false,
            receipt: ({ ok: true } as unknown) as T,
          };
        }
        if (op === "pluginSetup") {
          return {
            commandId: opts.commandId,
            method,
            admissionState: "accepted",
            submissionUnknown: false,
            receipt: ({
              requestId: opts.commandId,
              thread: { id: "thread-setup-1" },
              turn: { id: "turn-setup-1" },
            } as unknown) as T,
          };
        }
        return {
          commandId: opts.commandId,
          method,
          admissionState: "accepted",
          submissionUnknown: false,
          receipt: ({ ok: true } as unknown) as T,
        };
      }

      return {
        commandId: opts.commandId,
        method,
        admissionState: "accepted",
        submissionUnknown: false,
        receipt: ({} as unknown) as T,
      };
    },
    async composerModels(projectId: string, serviceGeneration: string) {
      return {
        projectId,
        serviceGeneration,
        gatewayGeneration: "gw-s3-1",
        grantRevision: 1,
        models: [],
        profiles: [{ id: "areal-standard", revision: "rev-1" }],
      } as never;
    },
    async command<T>(): Promise<T> {
      return {} as T;
    },
    onSessionEvent: () => () => {},
    close: () => {},
  };

  return {
    host,
    projects,
    calls,
    nativeDesktop: options.nativeDesktop ?? true,
    armUnknown(method: string) {
      armedUnknownMethod = method;
    },
    getProviders() {
      return providers;
    },
    bumpRevisionExternally(mutate?: (list: Array<Record<string, unknown>>) => void) {
      providerRevNum += 1;
      mutate?.(providers);
    },
  };
}
