import { mount, Storage, signal, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import { AppShell } from "../app-shell/AppShell";
import { NativeTrajectoryWorkspace } from "../features/trajectory/NativeTrajectoryWorkspace";
import { createMockWorkbenchHost } from "./NativeSettingsTasksProbe";
import { uiLocale } from "../shared/i18n";
import type { WorkbenchManagedExecutionTraceResult } from "../../client-ts/generated/host-protocol";

const start = 1798617600000;
const uri = "areal://blob/" + "b".repeat(64);
const usage = { inputTokens: 1240, outputTokens: 287 };
function turn(
    id: string,
    at: number,
    question: string,
    answer: string,
    tool: string,
    result: string,
    failed = false,
) {
    const ms = start + at;
    const meta = {
        id,
        status: failed ? "failed" : "completed",
        durationMs: 19000,
        usage,
        configuration: { model: { modelId: "gpt-5.4" } },
        trace: {
            queuedAtMs: ms - 200,
            queueDurationMs: 200,
            startedAtMs: ms,
            completedAtMs: ms + 19000,
            activities: [
                {
                    kind: "model",
                    id: "model",
                    label: "gpt-5.4",
                    status: "completed",
                    afterItemId: "u",
                    startedAtMs: ms + 100,
                    durationMs: 6000,
                    firstContentMs: 1500,
                    completedAtMs: ms + 6100,
                    usage,
                },
            ],
        },
        ...(failed ? { error: { message: "The build could not find the release manifest." } } : {}),
    };
    return [
        {
            id: "u",
            type: "userMessage",
            createdAtMs: ms,
            content: [{ type: "text", text: question }],
        },
        {
            id: "think",
            type: "reasoning",
            content: ["Check the current revision before making changes."],
        },
        {
            id: "a",
            type: "agentMessage",
            text: answer,
            createdAtMs: ms + 100,
            completedAtMs: ms + 6100,
        },
        {
            id: "tool",
            type: "dynamicToolCall",
            tool,
            callId: id + "-call",
            arguments:
                tool === "spawn_agent"
                    ? { executionId: "review", task: "Review runtime changes" }
                    : { command: "git diff --stat", cwd: "/workspace" },
            execution: {
                startedAtMs: ms + 6200,
                durationMs: 12500,
                completedAtMs: ms + 18700,
                outcome: failed ? "failed" : "succeeded",
                resultSnapshot: { uri },
            },
            contentItems: [{ type: "text", text: result }],
            status: failed ? "failed" : "completed",
            success: !failed,
        },
    ].map((item) => ({ sourceTurnId: id, sourceItemId: item.id, item, turn: meta }));
}
const main = [
    ...turn(
        "one",
        0,
        "What changed in the last revision?",
        "I’ll check the **working tree** first.",
        "shell",
        "3 files changed, 48 insertions",
    ),
    ...turn(
        "two",
        21000,
        "Can you check the runtime changes?",
        "I’ll ask for an independent review.",
        "spawn_agent",
        "Review started",
    ),
    ...turn(
        "three",
        43000,
        "Build a release candidate.",
        "The review passed. I’ll start the build.",
        "build",
        "Manifest missing",
        true,
    ),
];
const child = turn(
    "review",
    28000,
    "Review the runtime patch.",
    "The new check preserves the original state.",
    "read_file",
    "No blocking findings",
);
const scene = Storage.getItem("scene");
const mode = signal<string | null>(null),
    reads = signal(0),
    originals = signal(0),
    closed = signal(false);
const host = createMockWorkbenchHost();
host.httpOrigin = () => null;
host.readExecutionTrace = async (params) => {
    const nested = !!params.executionId;
    if (!nested) reads.update((v) => v + 1);
    const scenario = await scene;
    if (scenario === "loading") await new Promise((resolve) => setTimeout(resolve, 350));
    if (scenario === "error" || (scenario === "poll" && reads() === 2))
        throw Error("History read failed");
    if (nested && scenario === "partial") throw Error("Worker history unavailable");
    const data = scenario === "loading" ? [] : nested ? child : main;
    const pageData = scenario === "live" && !nested
        ? data.map((entry) => {
              if (entry.sourceTurnId !== "one" || entry.item.type !== "dynamicToolCall") return entry;
              const args = { options: { env: { mode: "live-value" } } };
              return { ...entry, item: { ...entry.item, arguments: args } };
          })
        : data;
    return {
        title: "Release readiness",
        threadId: nested ? "worker" : params.threadId,
        readAtMs: start + 63000,
        stateConfirmed: scenario !== "poll" || reads() !== 1,
        page: { data: pageData, complete: true, nextCursor: null, snapshotId: null },
        activeTurn: null,
        parentThreadId: null,
        queue:
            scenario === "partial" || (scenario === "live" && !nested)
                ? {
                      items: [
                          {
                              id: "follow-up",
                              status: "pending",
                              queuedAtMs: Date.now() - 5100,
                              input: [{ type: "text", text: "Verify artifacts" }],
                          },
                      ],
                  }
                : null,
        legacySources: [],
        sources: [],
        executions: {
            data:
                nested || !data.length
                    ? []
                    : [
                          {
                              title: "Runtime review",
                              executionId: "review",
                              threadId: "worker",
                              requestId: "two-call",
                              owner: { turnId: "two" },
                              settled: true,
                              status: "completed",
                              durationMs: 13200,
                              startedAtMs: start + 27500,
                          },
                      ],
            nextOffset: null,
        },
    } as unknown as WorkbenchManagedExecutionTraceResult;
};
host.readExecutions = async () => ({ data: [], nextOffset: null });
host.readMedia = async (p) => {
    if (p.threadId !== "main" || p.uri !== uri || p.operation !== "read")
        throw Error("Wrong main target");
    originals.update((v) => v + 1);
    return { bytes: new TextEncoder().encode("Main original\nsecond line") };
};
host.readExecutionTraceResult = async (p) => {
    if (
        p.threadId !== "main" ||
        p.executionId !== "review" ||
        p.workerThreadId !== "worker" ||
        p.uri !== uri
    )
        throw Error("Wrong worker target");
    originals.update((v) => v + 1);
    return { bytes: Array.from(new TextEncoder().encode("Worker original\n独立检查")) };
};
void scene.then((v) => {
    uiLocale.set(v === "zh" ? "zh-CN" : "en");
    mode.set(v ?? "default");
});
mount(() => (
    <Window id="main" title="Trajectory" defaultSize={{ width: 1250, height: 785 }}>
        <View class="flex-1 bg-background">
            <If when={mode()}>
                {() =>
                    mode() === "shell" ? (
                        <AppShell adapter={host} demo={false} />
                    ) : (
                        <If when={!closed()} else={<Text>Closed</Text>}>
                            <NativeTrajectoryWorkspace
                                projectId="project"
                                threadId="main"
                                host={host}
                                onClose={() => closed.set(true)}
                            />
                        </If>
                    )
                }
            </If>
            <If when={mode() === "poll" || mode() === "original" || mode() === "live"}>
                <Text>{"Reads " + reads() + " · Results " + originals()}</Text>
            </If>
        </View>
    </Window>
));
