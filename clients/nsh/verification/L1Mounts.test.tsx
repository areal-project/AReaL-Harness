import { open, test } from "nsh/test";
test("G4 stream mount work", async () => {
    const app = await open("./L1Stream.tsx", { platform: "macos", width: 1280, height: 860 });
    await app.waitFor("id:composer.interrupt");
    await app.waitFor("id:chat.turn/turn-c-running/a-c-2");
    // 首次布局和初始化回调不计入本次 append。之后等到合并提交和 Markdown 尾帧真正可见。
    await app.wait(32);
    const appended = () => app.texts().some(t => t.endsWith(" tick"));
    if (appended()) throw Error("Unexpected initial suffix");
    const before = app.workCounts();
    await app.press("id:append");
    await app.waitUntil(appended);
    const after = app.workCounts();
    if (after.commits <= before.commits) throw Error("G4 missing stream commit");
    console.log(
        "L1_EVENT " +
            JSON.stringify({
                name: "G4.mounts",
                before,
                after,
                mountItems: after.mountItems - before.mountItems,
            }),
    );
    if (after.mountItems - before.mountItems > 20) {
        const error = "G4 excess mounts " + (after.mountItems - before.mountItems);
        console.log("L1_EVENT " + JSON.stringify({ killer: "G4.mounts", error }));
        throw Error(error);
    }
});

// 原生 AppKit 不提供 workCounts。另用同一 ChatFeature、足够滚动的长会话和真实的增量补丁。
test("G6 reading away from the bottom", async () => {
    const app = await open("./L1Stream.tsx", { platform: "macos", width: 960, height: 720 });
    await app.waitFor("id:chat.turn/turn-c-running/a-c-2");
    await app.scroll("id:chat.list", -2400);
    await app.waitFor("id:chat.jumpToBottom");
    const list = app.layout("id:chat.list")!;
    const first = () => {
        for (let n = 1; n <= 12; n++) {
            const selector = "id:chat.turn/turn-c-" + n + "/a-c-1" + (n === 1 ? "" : "-" + n);
            const f = app.layout(selector);
            if (f && !f.hidden && f.y >= list.y && f.y < list.y + list.height) return selector;
        }
        throw Error("no visible reading anchor");
    };
    const id = first();
    const before = app.layout(id)!;
    await app.press("id:append");
    // 收到增量时同一个回底操作切换为未读提示。等待它出现后再测量，避免在补丁生效前误判。
    const unread = "id:chat.newMessages";
    await app.waitFor(unread);
    const after = app.layout(id);
    if (!after || after.hidden || Math.abs(after.y - before.y) > 2)
        throw Error("G6 anchor moved " + JSON.stringify({ id, before, after }));
    if (app.count(unread) !== 1 || app.count("id:chat.jumpToBottom") !== 0)
        throw Error("G6 expected a single unread action");
    await app.press(unread);
    await app.waitUntil(() => app.texts().some((t) => t.endsWith(" tick")));
    const tail = app.layout("id:chat.turn/turn-c-running/a-c-2");
    if (!tail || tail.hidden || tail.y + tail.height > list.y + list.height + 1 ||
        app.count(unread) || app.count("id:chat.jumpToBottom"))
        throw Error("G6 unread action did not return to the tail");
    console.log("L1_EVENT " + JSON.stringify({ name: "G6.scroll", id, dy: after.y - before.y }));
});
