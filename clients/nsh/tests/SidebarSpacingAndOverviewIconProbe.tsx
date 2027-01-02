import { mount } from "nsh";
import { Window } from "nsh/desktop";
import { AppShell } from "../app-shell/AppShell";
import type { ShellFrame } from "../features/chat/types";
import { createMockWorkbenchHost, SAMPLE_SCHEDULE_RECORDS } from "./NativeSettingsTasksProbe";

const base = createMockWorkbenchHost();
const baseSubscribeShell = base.subscribeShell.bind(base);

const projects = [
  {
    projectId: "proj-areal",
    name: "AReaL-Harness",
    serviceGeneration: "svc-1",
    summaries: {
      items: [
        { id: "t-1", name: "澄清数字1的含义", updatedAt: 6000 },
        { id: "t-2", name: "澄清数字回复的意图", updatedAt: 5900 },
        { id: "t-3", name: "调研当前项目的测试架构", updatedAt: 5800 },
        { id: "t-4", name: "单字符回复测试", updatedAt: 5700 },
        { id: "t-5", name: "确认单字符回复需求", updatedAt: 5600 },
        { id: "t-6", name: "排查启动缓存命中率", updatedAt: 5500 },
      ],
    },
  },
  {
    projectId: "proj-demo",
    name: "harness-demo",
    serviceGeneration: "svc-2",
    summaries: {
      items: [
        { id: "d-1", name: "确认数字输入的含义", updatedAt: 5000 },
        { id: "d-2", name: "3", updatedAt: 4900 },
        { id: "d-3", name: "Go 中继与桌面、Web 实时转发端到端验证", updatedAt: 4800 },
        { id: "d-4", name: "确认简短回复的具体意图", updatedAt: 4700 },
        { id: "d-5", name: "创建50个subagents，每个sub agent执行检查", updatedAt: 4600 },
        { id: "d-6", name: "历史会话滚动锚点回归", updatedAt: 4500 },
      ],
    },
  },
  {
    projectId: "proj-arca",
    name: "arca-kit",
    serviceGeneration: "svc-3",
    summaries: {
      items: [
        { id: "a-1", name: "选择第一个选项", updatedAt: 4000 },
        { id: "a-2", name: "澄清数字选项的含义", updatedAt: 3900 },
        { id: "a-3", name: "澄清数字所指的任务", updatedAt: 3800 },
        { id: "a-4", name: "单字符数字回复", updatedAt: 3700 },
        { id: "a-5", name: "确认数字1的含义", updatedAt: 3600 },
      ],
    },
  },
];

base.subscribeShell = async (listener: (frame: ShellFrame) => void) =>
  baseSubscribeShell((frame) => {
    listener({
      ...frame,
      snapshot: {
        ...frame.snapshot,
        projects,
      },
    });
  });

const attentionSchedule = {
  ...SAMPLE_SCHEDULE_RECORDS[0],
  taskId: "task-attention-1",
  healthState: "degraded" as const,
  healthReason: "last_run_failed",
  latestRunStatus: "failed" as const,
};

const baseAuthority = base.authority?.bind(base);
base.authority = () => {
  const owner = baseAuthority?.();
  return {
    hostId: owner?.hostId ?? "host-spacing-probe",
    principal: owner?.principal ?? "local-desktop",
    capabilities: {
      ...(owner?.capabilities ?? {}),
      canSend: true,
      canLoadHistory: true,
      canCheckReceipt: true,
      canCreate: true,
      canManage: true,
      canReadNativeTasks: true,
      writeMethods: [
        ...(owner?.capabilities.writeMethods ?? []),
        "schedules.list",
        "schedules.subscribe",
        "schedules.unsubscribe",
      ],
    },
  };
};

base.schedules = {
  async call(method: string) {
    if (method === "schedules.list") {
      return {
        tasks: [attentionSchedule],
        warnings: [],
        subscriptionId: "",
        viewEpoch: "ep-1",
        streamSeq: 0,
      } as never;
    }
    if (method === "schedules.subscribe") {
      return {
        tasks: [attentionSchedule],
        warnings: [],
        subscriptionId: "sub-spacing-1",
        viewEpoch: "ep-1",
        streamSeq: 0,
      } as never;
    }
    if (method === "schedules.unsubscribe") {
      return { closed: true } as never;
    }
    return {} as never;
  },
  listen() {
    return () => {};
  },
};

mount(() => (
  <Window id="main" title="AReaL Harness" defaultSize={{ width: 1280, height: 820 }}>
    <AppShell adapter={base} demo={false} />
  </Window>
));
