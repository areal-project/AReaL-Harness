import { Text, View, mount, signal } from "nsh";
import { Window } from "nsh/desktop";
import { Button, ScrollArea } from "nsh-longbridge";
import type { WorkbenchReadMethod } from "../../features/chat/types";
import { DraftComposerView } from "../../features/chat/DraftComposerView";
import { settingsCopy } from "../../features/settings/copy";
import { PluginsMcpPage } from "../../features/settings/pages/PluginsMcpWorkbench";
import type { SharedSettingsPageContext } from "../../features/settings/pages/GeneralAndAppearancePages";
import {
  resolveNativeSettingsCapabilities,
  type SkillDraftBinding,
} from "../../features/settings/settingsController";
import { onExternalUrlAttempt } from "../../features/surfaces/launch";
import { WINDOW_BACKDROP } from "../../ui-kit/design";
import { createSettingsWorkbenchFixture } from "./settingsWorkbenchFixtures";

/**
 * Slice 3 R1 回归探针（Plugins 凭据/OAuth + Skills 切项目代际 + 跨页多字节 + Try in Draft）：
 * - [P1-1] 双服务器切换 & 提交失败后换目标立刻清空遮罩输入框并禁用提交；
 * - [P1-3] 插件 OAuth failed/pending 分态、安全外跳确认与取消、Status / Cancel 按钮；
 * - [P1-4] Project A 慢回 vs Project B 快回同 ID 技能隔离（零串写、零旧行污染）；
 * - [P2-1] Try in new conversation 挂载真实 DraftComposerView 展示结构化芯片且 0 自动发送；
 * - [P2-2] 跨页截断多字节 UTF-8（中文🚀）无损合并 + 原生 Markdown 预览 vs 源码切换。
 */
const fx = createSettingsWorkbenchFixture();

const externalCount = signal(0);
const lastExternalUrl = signal("");
const lastToggleLog = signal("");
const lastAuthOps = signal("");
const sendTurnCount = signal(0);
const commandSendCount = signal(0);
const composerSendCount = signal(0);
const draftBinding = signal<SkillDraftBinding | null>(null);
const handoffCount = signal(0);

let failNextCred = false;
let oauthStartMode: "failed" | "pending" = "failed";
let holdProjASkills = false;
let resolveProjASkills: (() => void) | null = null;
let holdToggle = false;
let resolveHoldToggle: (() => void) | null = null;
let holdPluginReadiness = false;
let resolvePluginReadiness: (() => void) | null = null;

onExternalUrlAttempt((url) => {
  externalCount.set(externalCount() + 1);
  lastExternalUrl.set(url);
});

// 构造包含 3 字节汉字与 4 字节 emoji 的多字节正文，刻意在第 1 页把 “中” 的 UTF-8 字节截成两半！
const multibyteText = "# 多字节标题\n\n第一段测试中文🚀与分页拼接完整性。\n\n- 列表项 A\n- 列表项 B";
const multibyteBytes = new TextEncoder().encode(multibyteText);
const splitIdx = multibyteBytes.indexOf(0xe4); // “多”的首字节，向后偏 1 字节正好把 3 字节汉字切开！
const splitOffset = splitIdx >= 0 ? splitIdx + 1 : 12;

const baseDesktop = fx.host.settingsDesktop!.bind(fx.host);
const baseRead = fx.host.workbenchRead!.bind(fx.host);

const wrappedHost = Object.assign(Object.create(fx.host), {
  async workbenchWrite(...args: Parameters<NonNullable<typeof fx.host.workbenchWrite>>) {
    if (holdToggle && args[0] === "plugins.command") {
      holdToggle = false;
      await new Promise<void>(resolve => { resolveHoldToggle = resolve; });
    }
    return fx.host.workbenchWrite!(...args);
  },
  async sendTurn(...args: unknown[]) {
    sendTurnCount.set(sendTurnCount() + 1);
    return (fx.host.sendTurn as (...a: unknown[]) => Promise<unknown>)(...args);
  },
  async command<T>(method: string, params?: Record<string, unknown>): Promise<T> {
    if (method === "session.create" || method === "session.send") {
      commandSendCount.set(commandSendCount() + 1);
    }
    return (await fx.host.command?.<T>(method, params)) as T;
  },
  async composerSend(..._args: unknown[]) {
    composerSendCount.set(composerSendCount() + 1);
    return { admissionState: "accepted", submissionUnknown: false, receipt: {} };
  },
  async settingsDesktop(
    sourceId: string,
    command: "manage" | "resources",
    request: Record<string, unknown>,
    connectionId: string,
  ) {
    const op = String(request.operation ?? "");
    if (command === "manage" && op === "pluginAuthCredential") {
      if (failNextCred) {
        failNextCred = false;
        throw Object.assign(new Error("Credential validation rejected by server"), {
          rpcError: true,
          submissionUnknown: false,
          commandId: String(request.requestId ?? ""),
        });
      }
      return { pluginId: request.id, serverId: request.server, state: "configured" };
    }
    if (command === "manage" && op === "pluginAuth") {
      const authOp = String(request.authOperation ?? "");
      lastAuthOps.set(
        lastAuthOps() ? `${lastAuthOps()},${authOp}:${request.server}` : `${authOp}:${request.server}`,
      );
      if (authOp === "start") {
        if (oauthStartMode === "failed") {
          return { status: "failed", error: "OAuth provider rejected client metadata" };
        }
        return {
          status: "pending",
          authorizationUrl: "https://github.com/login/oauth/authorize?client=r1-test",
        };
      }
      if (authOp === "status") {
        return { status: "ready" };
      }
      if (authOp === "cancel") {
        return { status: "cancelled" };
      }
    }
    if (command === "manage" && op === "pluginReadiness") {
      if (holdPluginReadiness) {
        holdPluginReadiness = false;
        await new Promise<void>((resolve) => {
          resolvePluginReadiness = resolve;
        });
      }
      return { available: true };
    }
    if (command === "resources" && op === "skills" && request.scope === "project") {
      const pid = String(request.projectId ?? "");
      if (pid === "proj-areal" && holdProjASkills) {
        await new Promise<void>((resolve) => {
          resolveProjASkills = resolve;
        });
        return {
          revision: 10,
          data: [
            {
              scope: "project",
              id: "tdd-guard",
              managed: false,
              name: "Alpha Skill A",
              description: "Project A skill",
              enabled: true,
              overridden: false,
              revision: "rev-a-10",
              root: "/workspace/a/.agents/skills/tdd-guard",
            },
          ],
        };
      }
      if (pid === "proj-empty") {
        return {
          revision: 20,
          data: [
            {
              scope: "project",
              id: "tdd-guard",
              managed: false,
              name: "Beta Skill B",
              description: "Project B skill",
              enabled: true,
              overridden: false,
              revision: "rev-b-20",
              root: "/workspace/b/.agents/skills/tdd-guard",
            },
          ],
        };
      }
    }
    if (command === "resources" && op === "skillRead") {
      // 同项目内切换到另一条技能并读取其正文时，自动释放先前在途的 pluginReadiness，模拟慢回包在查看新详情时到达
      if (resolvePluginReadiness) {
        const fn = resolvePluginReadiness;
        resolvePluginReadiness = null;
        queueMicrotask(fn);
      }
    }
    if (command === "resources" && op === "skillToggle") {
      if (holdToggle) {
        holdToggle = false;
        await new Promise<void>((resolve) => {
          resolveHoldToggle = resolve;
        });
      }
      lastToggleLog.set(
        `scope=${request.scope} project=${request.projectId ?? ""} id=${request.id} rev=${request.expectedRevision} enabled=${request.enabled}`,
      );
      return { revision: Number(request.expectedRevision) + 1, warning: null };
    }
    return baseDesktop(sourceId, command, request, connectionId);
  },
  async workbenchRead<T>(
    method: WorkbenchReadMethod,
    params: Record<string, unknown> = {},
  ): Promise<T> {
    if (method === "manage.read" && params.operation === "plugin") {
      return baseRead("plugins.read", { operation: "plugin", id: params.id });
    }
    if (method === "manage.read" && params.operation === "skills") {
      return {
        loaded: null,
        data: [
          {
            id: "multibyte-skill",
            name: "Multibyte UTF-8 Skill",
            description: "Tests split UTF-8 byte boundary merging and Markdown preview.",
            revision: "mb-rev-1",
            available: true,
            resourceRoot: null,
            resources: null,
          },
        ],
      } as T;
    }
    if (method === "manage.read" && params.operation === "skill") {
      const sk = (params.skill ?? {}) as { id?: string; revision?: string };
      if (sk.id === "multibyte-skill") {
        const offset = Number(params.offset ?? 0);
        const end = offset === 0 ? splitOffset : multibyteBytes.length;
        const slice = multibyteBytes.slice(offset, end);
        let bin = "";
        for (let i = 0; i < slice.length; i++) bin += String.fromCharCode(slice[i]);
        return {
          id: "multibyte-skill",
          revision: sk.revision ?? "mb-rev-1",
          resource: "SKILL.md",
          sizeBytes: multibyteBytes.length,
          nextOffset: end,
          eof: end === multibyteBytes.length,
          dataBase64: btoa(bin),
          text: null,
        } as T;
      }
    }
    return baseRead(method, params);
  },
});

const ctx: SharedSettingsPageContext = {
  host: wrappedHost,
  caps: () =>
    resolveNativeSettingsCapabilities({
      capabilities: wrappedHost.authority?.()?.capabilities,
      readOnly: false,
    }),
  copy: () => settingsCopy("en"),
  locale: () => "en",
  pendingUnknowns: () => ({}),
  isLocked: () => false,
  recordUnknown: () => {},
  reconcileControl: async () => {},
  reconcileMessage: () => null,
  sourceId: () => "src-s3",
  externalOpener: async () => ({ opened: true }),
  onTrySkillInDraft: (binding) => {
    handoffCount.set(handoffCount() + 1);
    draftBinding.set(binding);
  },
};

mount(() => (
  <Window
    id="main"
    title="Slice 3 R1 Plugins & Skills Probe"
    backdrop={WINDOW_BACKDROP}
    defaultSize={{ width: 1180, height: 1500 }}
  >
    <View style={{ flex: 1, gap: 6, padding: 8 }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, alignItems: "center" }}>
        <Button
          size="xs"
          variant="outline"
          testID="probe.armFailCred"
          onPress={() => {
            failNextCred = true;
          }}
        >
          Arm Fail Cred
        </Button>
        <Button
          size="xs"
          variant="outline"
          testID="probe.oauthPending"
          onPress={() => {
            oauthStartMode = "pending";
          }}
        >
          OAuth Pending
        </Button>
        <Button
          size="xs"
          variant="outline"
          testID="probe.armSlowProjA"
          onPress={() => {
            holdProjASkills = true;
          }}
        >
          Arm Slow ProjA
        </Button>
        <Button
          size="xs"
          variant="outline"
          testID="probe.resolveSlowProjA"
          onPress={() => {
            holdProjASkills = false;
            const fn = resolveProjASkills;
            resolveProjASkills = null;
            fn?.();
          }}
        >
          Resolve Slow ProjA
        </Button>
        <Button
          size="xs"
          variant="outline"
          testID="probe.armSlowToggle"
          onPress={() => {
            holdToggle = true;
          }}
        >
          Arm Slow Toggle
        </Button>
        <Button
          size="xs"
          variant="outline"
          testID="probe.resolveSlowToggle"
          onPress={() => {
            const fn = resolveHoldToggle;
            resolveHoldToggle = null;
            fn?.();
          }}
        >
          Resolve Slow Toggle
        </Button>
        <Button
          size="xs"
          variant="outline"
          testID="probe.armSlowBinding"
          onPress={() => {
            holdPluginReadiness = true;
          }}
        >
          Arm Slow Binding
        </Button>
        <Button
          size="xs"
          variant="outline"
          testID="probe.resolveSlowBinding"
          onPress={() => {
            const fn = resolvePluginReadiness;
            resolvePluginReadiness = null;
            fn?.();
          }}
        >
          Resolve Slow Binding
        </Button>
        {() => (
          <Text testID="probe.pluginsMeta">
            {`opens=${externalCount()} url=${lastExternalUrl()} authOps=${lastAuthOps()} toggle=[${lastToggleLog()}] handoffs=${handoffCount()} sends=${sendTurnCount()} cmdSends=${commandSendCount()} composerSends=${composerSendCount()}`}
          </Text>
        )}
      </View>

      {() => {
        const bound = draftBinding();
        if (bound) {
          const proj =
            fx.projects.find((p) => p.projectId === bound.targetProjectId) ?? fx.projects[0];
          return (
            <View testID="probe.draftComposerHost" style={{ flex: 1 }}>
              <DraftComposerView
                host={wrappedHost}
                project={{
                  projectId: proj.projectId,
                  serviceGeneration: proj.serviceGeneration ?? "svc-s3-1",
                }}
                projectName={proj.name}
                sourceRoot="/workspace/areal"
                initialSkillBinding={bound}
                onCreated={() => true}
              />
            </View>
          );
        }
        return (
          <ScrollArea style={{ flex: 1 }}>
            <PluginsMcpPage
              ctx={ctx}
              projects={() => fx.projects}
              activeTarget={() => ({
                projectId: fx.projects[0].projectId,
                threadId: fx.projects[0].threads[0].threadId,
              })}
            />
          </ScrollArea>
        );
      }}
    </View>
  </Window>
));
