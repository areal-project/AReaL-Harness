import { expect, open, test } from "nsh/test";
import { parseSwarmPlanDisplay } from "../features/swarm/planDisplay";
import { formatSwarmWakeLabel, parseSwarmWakeEvent } from "../features/swarm/wakeMessage";

type Box = { x: number; y: number; width: number; height: number };

function intersects(a: Box, b: Box): boolean {
    return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}

const REAL_MODEL_PLAN_JSON = JSON.stringify({
    goal: {
        title: "Parallel small-repo review",
        line: "Review src/ and tests/ independently, collect Board findings, and summarize them for the user.",
    },
    tasks: {
        "src-review": "Read-only review of src/; post findings to Board",
        "tests-review": "Read-only review of tests/; post findings to Board",
    },
    threads: [
        { id: "src", title: "Implementation", tasks: ["src-review"] },
        { id: "tests", title: "Tests", tasks: ["tests-review"] },
    ],
});

test("parseSwarmPlanDisplay structures exact real-model JSON plan without duplicating mapped tasks", () => {
    const parsed = parseSwarmPlanDisplay(REAL_MODEL_PLAN_JSON);
    expect(parsed.kind).toBe("structured");
    if (parsed.kind !== "structured") return;
    expect(parsed.goal).toEqual({
        title: "Parallel small-repo review",
        summary: "Review src/ and tests/ independently, collect Board findings, and summarize them for the user.",
    });
    expect(parsed.groups).toEqual([
        {
            id: "src",
            title: "Implementation",
            tasks: [{ id: "src-review", text: "Read-only review of src/; post findings to Board" }],
        },
        {
            id: "tests",
            title: "Tests",
            tasks: [{ id: "tests-review", text: "Read-only review of tests/; post findings to Board" }],
        },
    ]);
    expect(parsed.tasks).toEqual([]);
    expect(parsed.details).toEqual([]);
});

test("parseSwarmPlanDisplay handles fenced JSON, standalone tasks, arbitrary objects, malformed JSON, and plain text", () => {
    const fenced = parseSwarmPlanDisplay(
        "```json\n" +
            JSON.stringify({
                goal: "Ship release checklist",
                tasks: [
                    { id: "lint", title: "Lint", description: "Run typecheck and lint" },
                    { id: "verify", description: "Capture visual proof" },
                ],
                owner: "coordinator",
                constraints: { maxWorkers: 2, readOnly: true },
            }) +
            "\n```",
    );
    expect(fenced.kind).toBe("structured");
    if (fenced.kind === "structured") {
        expect(fenced.goal).toEqual({ summary: "Ship release checklist" });
        expect(fenced.tasks.length).toBe(2);
        expect(fenced.tasks[0]).toEqual({
            id: "lint",
            title: "Lint",
            text: "Run typecheck and lint",
        });
        expect(fenced.details).toEqual([
            { label: "Owner", value: "coordinator" },
            { label: "Constraints", value: "Max workers: 2 · Read only: true" },
        ]);
        for (const d of fenced.details) {
            expect(d.value.includes("{") || d.value.includes("}")).toBe(false);
        }
    }

    const arrayPlan = parseSwarmPlanDisplay(JSON.stringify(["Inspect parser", "Add regression tests"]));
    expect(arrayPlan.kind).toBe("structured");
    if (arrayPlan.kind === "structured") {
        expect(arrayPlan.tasks).toEqual([
            { text: "Inspect parser" },
            { text: "Add regression tests" },
        ]);
    }

    const malformed = parseSwarmPlanDisplay('{"goal":{"title":"Broken"');
    expect(malformed).toEqual({ kind: "text", text: '{"goal":{"title":"Broken"' });

    const markdown = parseSwarmPlanDisplay("- Review src/\n- Review tests/");
    expect(markdown).toEqual({ kind: "text", text: "- Review src/\n- Review tests/" });

    expect(parseSwarmPlanDisplay("   ")).toEqual({ kind: "empty" });
    expect(parseSwarmPlanDisplay(undefined)).toEqual({ kind: "empty" });
});

test("parseSwarmPlanDisplay guards deep nested JSON arrays and objects without RangeError", () => {
    const deepArray = "[".repeat(2000) + "1" + "]".repeat(2000);
    expect(parseSwarmPlanDisplay(deepArray)).toEqual({ kind: "text", text: deepArray });

    const deepArrayInObject =
        '{"goal":{"title":"Nested"},"extra":' + "[".repeat(2000) + "1" + "]".repeat(2000) + "}";
    const parsedNestedObj = parseSwarmPlanDisplay(deepArrayInObject);
    expect(parsedNestedObj.kind).toBe("structured");
    if (parsedNestedObj.kind === "structured") {
        expect(parsedNestedObj.goal).toEqual({ title: "Nested" });
    }

    const alternatingDeep = '{"a":' + '[{"b":'.repeat(500) + "1" + "}]".repeat(500) + "}";
    const parsedAlternating = parseSwarmPlanDisplay(alternatingDeep);
    expect(parsedAlternating.kind).toBe("structured");

    const parserLimitArray = "[".repeat(16000) + "1" + "]".repeat(16000);
    expect(parseSwarmPlanDisplay(parserLimitArray)).toEqual({
        kind: "text",
        text: parserLimitArray,
    });
});

test("parseSwarmWakeEvent classifies all canonical Host wake prompts only in Swarm threads and ignores human messages", () => {
    const reasons = [
        ["all_done", "Swarm update · All members finished · #2"],
        ["any_blocked", "Swarm update · Member needs attention · #2"],
        ["mentions", "Swarm update · New board mention · #2"],
        ["window_ms", "Swarm update · Wait window elapsed · #2"],
        ["timeout", "Swarm update · Wait timed out · #2"],
        ["ask_resolved", "Swarm update · Question resolved · #2"],
    ] as const;

    for (const [reason, expectedLabel] of reasons) {
        const text = `Swarm ${reason}. Read board through sequence 2 and check the team state.`;
        expect(parseSwarmWakeEvent(text)).toBeUndefined();
        expect(parseSwarmWakeEvent(text, { isSwarmThread: false })).toBeUndefined();
        const event = parseSwarmWakeEvent(text, { isSwarmThread: true });
        expect(event).toEqual({ reason, boardSeq: 2 });
        expect(formatSwarmWakeLabel(event!)).toBe(expectedLabel);
    }

    expect(parseSwarmWakeEvent("Read the Swarm board for updates.")).toBeUndefined();
    expect(
        parseSwarmWakeEvent("Read the Swarm board for updates.", { isSwarmThread: false }),
    ).toBeUndefined();
    const manual = parseSwarmWakeEvent("Read the Swarm board for updates.", { isSwarmThread: true });
    expect(manual).toEqual({ reason: "manual_wake" });
    expect(formatSwarmWakeLabel(manual!)).toBe("Swarm update · Check board");

    // Negative cases: human messages MUST never be misclassified as system wake dividers.
    const humanMessages = [
        "Swarm all_done",
        "Swarm all_done.",
        "Can you check Swarm all_done. Read board through sequence 2 and check the team state.",
        "Swarm all_done. Read board through sequence 2 and check the team state.\nAlso explain why.",
        "Swarm unknown_reason. Read board through sequence 2 and check the team state.",
        "Swarm all_done. Read board through sequence two and check the team state.",
        "Please read the Swarm board for updates and tell me what changed.",
    ];
    for (const msg of humanMessages) {
        expect(parseSwarmWakeEvent(msg, { isSwarmThread: true })).toBeUndefined();
    }
    expect(
        parseSwarmWakeEvent(
            "Swarm all_done. Read board through sequence 2 and check the team state.",
            { isSwarmThread: true, hasAttachments: true },
        ),
    ).toBeUndefined();
    expect(
        parseSwarmWakeEvent(
            "Swarm all_done. Read board through sequence 2 and check the team state.",
            { isSwarmThread: true, isOptimistic: true },
        ),
    ).toBeUndefined();
});

test("non-Swarm thread keeps 'Read the Swarm board for updates.' as a normal user bubble with Edit and Copy controls", async () => {
    const app = await open("./visual/SwarmApp.tsx", {
        platform: "macos",
        width: 1440,
        height: 900,
        storage: { scene: "non-swarm-wake" },
    });
    await app.waitFor("id:chat.user.bubble.u-human-wake-text");

    expect(app.count("id:chat.swarmWakeNotice.u-human-wake-text")).toBe(0);
    expect(app.texts("id:chat.user.bubble.u-human-wake-text").join(" ")).toContain(
        "Read the Swarm board for updates.",
    );
    expect(app.count("id:chat.user.actions.u-human-wake-text")).toBe(1);
    expect(app.count("id:chat.edit.trigger.u-human-wake-text")).toBe(1);
    expect(app.count("id:copy.chat.turn/turn-non-swarm-1/u-human-wake-text")).toBe(1);
});

for (const closeVia of ["swarm.collapse", "workbench.close"] as const) {
    for (const draft of [false, true] as const) {
        test(
            `/swarm auto-opens Swarm tab once from ${draft ? "draft" : "active chat"} and stays collapsed after ${closeVia}`,
            async () => {
                const app = await open("./visual/SwarmApp.tsx", {
                    platform: "macos",
                    width: 1440,
                    height: 900,
                    storage: { scene: "command" },
                });
                await app.waitFor("id:composer.input");
                if (draft) await app.press("id:sidebar.newConversation");
                const input = draft ? "id:draft.composer.input" : "id:composer.input";
                const send = draft ? "id:draft.composer.send" : "id:composer.send";
                await app.waitFor(input);

                // Workbench starts closed.
                expect(app.count("id:swarm.sidecar")).toBe(0);

                await app.type(input, "/swarm Check both routes");
                await app.waitUntil(() => app.accessibility(send)?.disabled === false);
                await app.press(send);

                // Auto-opens right-pane Workbench to Swarm tab once.
                await app.waitFor("id:swarm.overview");
                expect(app.count("id:swarm.sidecar")).toBe(1);
                expect(app.accessibility("id:workbench.tab.swarm")?.selected).toBe(true);
                expect(app.count("id:swarm.entry")).toBe(0);

                // User explicitly collapses/closes Workbench.
                await app.press("id:" + closeVia);
                await app.waitFor("id:swarm.entry");
                expect(app.count("id:swarm.sidecar")).toBe(0);

                // Subsequent swarm snapshot, member state, and board updates MUST NEVER reopen Workbench.
                await app.type("id:composer.input", "Trigger swarm updates");
                await app.press("id:composer.send");
                await app.waitUntil(() => app.texts("id:swarm.entry").join(" ").includes("Swarm · Ready"));
                expect(app.count("id:swarm.sidecar")).toBe(0);
                expect(app.count("id:swarm.overview")).toBe(0);
                expect(app.count("id:swarm.entry")).toBe(1);
            },
        );
    }
}

test("Overview renders structured JSON plan without raw braces, preserves Edit plan, renders calm wake divider, and avoids toast/workbench overlap", async () => {
    const app = await open("./visual/SwarmApp.tsx", {
        platform: "macos",
        width: 1440,
        height: 900,
        storage: { scene: "polish" },
    });
    await app.waitFor("id:workbench.toggle");

    // 1. Before attaching a Swarm, even canonical wake text stays a normal user bubble.
    await app.waitFor("id:chat.user.bubble.u-swarm-wake");
    expect(app.count("id:chat.swarmWakeNotice.u-swarm-wake")).toBe(0);

    // 2. Open Swarm tab and attach Swarm -> Overview renders structured JSON plan with zero raw JSON syntax,
    // and canonical Host wake prompt now renders as a calm system divider (NOT blue human bubble),
    // while normal human messages (including typing "Swarm all_done") stay blue user bubbles.
    await app.press("id:workbench.toggle");
    await app.waitFor("id:workbench.tab.swarm");
    await app.press("id:workbench.tab.swarm");
    await app.press("id:swarm.start");
    await app.waitFor("id:swarm.plan.structured");
    await app.waitFor("id:chat.swarmWakeNotice.u-swarm-wake");
    expect(app.count("id:chat.user.bubble.u-swarm-wake")).toBe(0);
    expect(app.count("id:chat.user.actions.u-swarm-wake")).toBe(0);
    expect(app.accessibility("id:chat.swarmWakeNotice.u-swarm-wake")?.label).toBe(
        "Swarm update · All members finished · #2",
    );
    expect(app.count("id:chat.user.bubble.u-swarm-brief")).toBe(1);
    expect(app.count("id:chat.user.bubble.u-swarm-human-mention")).toBe(1);
    expect(app.count("id:chat.user.actions.u-swarm-human-mention")).toBe(1);

    const planText = app.texts("id:swarm.plan.structured").join(" ");
    expect(planText).toContain("Parallel small-repo review");
    expect(planText).toContain("Implementation");
    expect(planText).toContain("Tests");
    expect(planText).toContain("Read-only review of src/; post findings to Board");
    expect(planText).toContain("Read-only review of tests/; post findings to Board");
    expect(planText.includes("{") || planText.includes("}") || planText.includes('"goal"')).toBe(false);

    // 3. Floating toast has ZERO bounding-box overlap with open Workbench right pane header/tabs/body.
    await app.waitFor("id:shell.notice");

    const toastBox = app.layout("id:shell.notice")!;
    const workbenchBox = app.layout("id:workbench.container")!;
    const tabBarBox = app.layout("id:workbench.tabbar")!;
    const swarmHeaderBox = app.layout("id:swarm.sidecar")!;
    const membersTabBox = app.layout("id:swarm.tab.Members")!;
    const graphTabBox = app.layout("id:swarm.tab.Graph")!;
    const sidebarBox = app.layout("id:sidebar.root")!;

    expect(toastBox.width).toBeGreaterThan(0);
    expect(toastBox.height).toBeGreaterThan(0);
    expect(toastBox.x + toastBox.width).toBeLessThanOrEqual(workbenchBox.x);
    expect(toastBox.x).toBeGreaterThanOrEqual(sidebarBox.x + sidebarBox.width);
    for (const targetBox of [workbenchBox, tabBarBox, swarmHeaderBox, membersTabBox, graphTabBox]) {
        expect(intersects(toastBox, targetBox)).toBe(false);
    }

    // Switching to wider Explorer tab (620pt) keeps toast clear of Workbench.
    await app.press("id:workbench.tab.files");
    const toastWithFiles = app.layout("id:shell.notice")!;
    const filesWorkbench = app.layout("id:workbench.container")!;
    expect(intersects(toastWithFiles, filesWorkbench)).toBe(false);
    expect(toastWithFiles.x + toastWithFiles.width).toBeLessThanOrEqual(filesWorkbench.x);

    // Return to Swarm tab and verify Edit plan renders a multiline Textarea and roundtrips raw JSON cleanly.
    await app.press("id:workbench.tab.swarm");
    await app.waitFor("id:swarm.plan.structured");
    await app.press("text:Edit plan");
    await app.waitFor("id:swarm.plan.editor");
    expect(app.layout("id:swarm.plan.editor")!.height).toBeGreaterThanOrEqual(100);
    expect(app.value("label:Plan")).toBe(REAL_MODEL_PLAN_JSON);
    await app.press("text:Cancel");
    await app.waitFor("id:swarm.plan.structured");
    await app.press("text:Edit plan");
    await app.waitFor("id:swarm.plan.editor");
    await app.press("text:Save");
    await app.waitFor("id:swarm.plan.structured");
    expect(app.count("id:swarm.plan.editor")).toBe(0);
    await app.press("text:Edit plan");
    await app.waitFor("id:swarm.plan.editor");
    expect(app.value("label:Plan")).toBe(REAL_MODEL_PLAN_JSON);
    await app.press("text:Cancel");
    await app.waitFor("id:swarm.plan.structured");
});

for (const scene of ["planning", "idle"]) {
    test("empty Swarm plan reflects coordinator state: " + scene, async () => {
        const app = await open("./visual/SwarmApp.tsx", {
            platform: "macos", width: 1440, height: 900, storage: { scene },
        });
        await app.press("id:workbench.toggle");
        await app.press("id:workbench.tab.swarm");
        await app.press("id:swarm.start");
        await app.waitFor("id:swarm.plan.empty");
        expect(app.texts("id:swarm.plan.empty")).toEqual([scene === "planning" ? "Planning…" : "No plan yet"]);
    });
}

const openStream = () => open("./visual/SwarmApp.tsx", {
    platform: "macos", width: 1280, height: 1050, storage: { scene: "stream" },
});

test("Swarm badge survives history and copy keeps only the brief", async () => {
    const app = await openStream();
    await app.waitFor("id:chat.user.bubble.u-completed");
    expect(app.count("id:chat.swarmBadge.u-completed")).toBe(1);
    expect(app.texts("id:chat.user.bubble.u-completed >> id:chat.user.text")).toEqual(["调研一下目前的测试架构。"]);
    await app.press("id:copy.chat.turn/completed/u-completed");
    expect(app.clipboard()).toBe("调研一下目前的测试架构。");
});

test("assistant footer follows tools only on the final completed answer", async () => {
    const app = await openStream();
    await app.waitFor("id:chat.assistantFooter.chat.turn/completed/answer");
    expect(app.texts().filter(t => t.includes("Explored 2 items")).length).toBe(2);
    for (const status of ["completed", "inProgress"]) {
        const key = "chat.turn/" + status + "/intro-" + status;
        expect(app.count("id:" + key)).toBe(1);
        expect(app.count("id:chat.assistantFooter." + key)).toBe(0);
        expect(app.count("id:copy." + key)).toBe(0);
        expect(app.count("id:chat.feedback.up.intro-" + status)).toBe(0);
        expect(app.count("id:chat.turn/" + status + "/shell2")).toBe(0);
    }
    expect(app.count("id:copy.chat.turn/completed/answer")).toBe(1);
    expect(app.count("id:chat.feedback.up.answer")).toBe(1);
    expect(app.texts("id:chat.assistantFooter.chat.turn/completed/answer").join("")).toContain("2.4s");
});

test("Swarm entry reserves header space above the first user bubble on both coordinator and member", async () => {
    const app = await open("./visual/SwarmApp.tsx", {
        platform: "macos", width: 1440, height: 900, storage: { scene: "geometry" },
    });
    await app.waitFor("id:workbench.toggle");
    await app.press("id:workbench.toggle");
    await app.press("id:workbench.tab.swarm");
    await app.press("id:swarm.start");
    await app.waitFor("id:swarm.overview");
    for (const thread of ["thread-chrome", "thread-review"]) {
        if (thread === "thread-review") {
            await app.press("id:swarm.tab.Members");
            await app.press("id:swarm.open.reader");
            await app.waitFor("id:swarm.breadcrumb");
        }
        expect(app.count("id:swarm.entry")).toBe(0);
        await app.press("id:workbench.tab.files");
        await app.waitFor("id:swarm.entry");
        const first = "id:chat.user.bubble." + thread;
        await app.waitFor(first);
        for (const width of [1440, 900]) {
            await app.setViewport(width, 900);
            const pill = app.layout("id:swarm.entry")!, bubble = app.layout(first)!;
            expect(pill.height > 0 && bubble.height > 0).toBe(true);
            expect(pill.y + pill.height).toBeLessThanOrEqual(bubble.y);
            expect(pill.y + pill.height).toBeLessThanOrEqual(app.layout("id:chat.list")!.y);
            if (thread === "thread-review") {
                const crumb = app.layout("id:swarm.breadcrumb")!;
                expect(crumb.y < pill.y + pill.height && crumb.y + crumb.height > pill.y).toBe(true);
            }
        }
        await app.setViewport(1440, 900);
        await app.press("id:swarm.entry");
        await app.waitFor("id:swarm.sidecar");
    }
});
