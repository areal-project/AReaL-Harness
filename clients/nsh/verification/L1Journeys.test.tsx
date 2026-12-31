import { open, test, type LayoutTreeNode } from "nsh/test";
import { surfacePalette, contrastRatio } from "../ui-kit/desktopTokens";
function flat(nodes: LayoutTreeNode[]): LayoutTreeNode[] {
    return nodes.flatMap((n) => [n, ...flat(n.children)]);
}
type Config = { wrapper: string; cold: string; thread: string; out: string; plugin: string };

const emit = (data: object) => console.log("L1_EVENT " + JSON.stringify(data));
function check(ok: unknown, msg: string): asserts ok {
    if (!ok) throw Error(msg);
}
const desktop = {
    network: "live" as const,
    platform: "macos" as const,
    width: 1280,
    height: 860,
    colorScheme: "dark" as const,
};

const fail = (killer: string, error: unknown) => {
    emit({ killer, error: String(error).slice(0, 260) });
    throw error;
};

export function journeys(cfg: Config) {
    test("L1 real Host desktop", async () => {
        const app = await open("./Connected.tsx", desktop);
        const count = (id: string) => app.count("id:" + id);
        const frame = (id: string) => {
            const f = app.layout("id:" + id);
            check(f, id + " missing");
            return f;
        };
        const press = async (id: string) => {
            await app.waitUntil(() => count(id) === 1 && app.enabled("id:" + id));
            await app.press("id:" + id);
        };
        const shown = (id: string) => app.waitFor("id:" + id);
        const gone = (id: string) => app.waitFor("id:" + id, { state: "gone" });
        const text = (s: string) => app.waitUntil(() => app.texts().join(" ").includes(s));
        const ids = (prefix: string) =>
            flat(app.layoutTree())
                .map((n) => n.testID ?? "")
                .filter((id) => id.startsWith(prefix));
        const send = async (prefix: string, value: string) => {
            await shown(prefix + ".input");
            await app.type("id:" + prefix + ".input", value);
            await press(prefix + ".send");
        };
        const ctl = async (name: string) => {
            await app.screenshot(cfg.wrapper + "/" + name + ".png");
            if (name === "restart-host") await shown("workspace.offline");
            await app.waitUntil(() => Boolean(app.storage()["l1." + name]), { timeout: 12000 });
            return JSON.parse(app.storage()["l1." + name]);
        };
        const paintTrigger = async (id: string) => {
            const selector = "id:" + id;
            await app.waitUntil(() => app.count(selector) === 1 && app.enabled(selector));
            // layout 可早于 AppKit 的窗口提交。截图等待当前帧绘制，并保留实际点击前的窗口。
            await app.hover(selector);
            const target = frame(id);
            const window = id.startsWith("settings.") ? app.window("native-settings") : app;
            await window.screenshot(cfg.out + "/" + stage + "-" + id + ".png");
            await app.waitUntil(() => {
                const f = app.layout(selector);
                return (
                    f !== null && !f.hidden && !f.clipped && app.enabled(selector) &&
                    f.x === target.x && f.y === target.y &&
                    f.width === target.width && f.height === target.height
                );
            });
            return target;
        };
        const openMenu = async (menu: string) => {
            const id = menu === "context" ? "composer.contextMeter" : "composer." + menu + "Menu";
            // Escape 会把焦点还给输入框。先点短会话的空白区域，避免按钮按下时才因失焦重绘。
            // 列表没有 onPress，零位移拖动在列表中点发送原生按下和松开。
            await app.drag("id:chat.list", { x: 0, y: 0 });
            await app.waitUntil(() => app.viewStyle("id:composer.card")?.borderWidths?.[0] === 0.5);
            await paintTrigger(id);
            // 原生 press 同一次主队列回调中连发按下和松开。用无位移手势将两者分开发送一次。
            await app.drag("id:" + id, { x: 0, y: 0 });
            await shown("composer." + menu + "Popover");
        };
        const cold =
            "sidebar.thread/" + encodeURIComponent(cfg.cold) + "/" + encodeURIComponent(cfg.thread);
        let stage = "J1.open",
            last = Date.now(),
            counts = 0;
        const mark = async (name: string) => {
            check(
                !count("composer.unknownAlert") &&
                    !count("chat.error") &&
                    !ids("settings.").some((id) => /\.ctrl\.(error|check)$/.test(id)),
                name + " unresolved error or receipt",
            );
            const next = flat(app.layoutTree()).length,
                delta = next - counts;

            emit({ name, ms: Date.now() - last, delta, texts: app.texts() });
            counts = next;
            last = Date.now();
            if (name.startsWith("J4"))
                await app.window("native-settings").screenshot(cfg.out + "/" + name + ".png");
            else await app.screenshot(cfg.out + "/" + name + ".png");
        };
        function geometry(width = 1280, height = 860) {
            const panels = [
                "sidebar.root",
                "workspace.titlebar",
                "chat.list",
                "side.pane",
                "composer.card",
            ].filter((id) => count(id));
            for (const [i, id] of panels.entries()) {
                const a = frame(id);
                for (const other of panels.slice(i + 1)) {
                    const b = frame(other);
                    check(
                        a.x + a.width <= b.x ||
                            b.x + b.width <= a.x ||
                            a.y + a.height <= b.y ||
                            b.y + b.height <= a.y,
                        id + " overlaps " + other,
                    );
                }
            }
            const vp = { width, height };
            for (const id of [
                "composer.send",
                "composer.input",
                "composer.modelMenu",
                "composer.permissionMenu",
                "composer.modeMenu",
                "sidebar.footer",
            ]) {
                const f = frame(id);
                check(
                    !f.clipped &&
                        !f.hidden &&
                        f.x >= 0 &&
                        f.y >= 0 &&
                        f.x + f.width <= vp.width &&
                        f.y + f.height <= vp.height,
                    id + " clipped " + JSON.stringify(f),
                );
            }
            check(frame("workspace.titlebar").height === 46, "titlebar height");
        }
        const positions = () =>
            [
                "composer.send",
                "composer.modelMenu",
                "composer.effortMenu",
                "composer.contextRing",
                "composer.card",
                "composer.trailingCluster",
            ].map(frame);
        try {
            await shown(cold);

            await press("surface.tasks");
            await shown("tasks.empty");
            emit({ name: "J4.aggregate", pausedBanners: count("tasks.projectPaused." + cfg.cold) });
            await press("tasks.backToChat");
            stage = "J2.history";
            await press(cold);
            await text("Reply seed");
            await ctl("info");
            stage = "J2.modeMenu";
            await openMenu("mode");
            await press("composer.mode.planToggle");
            stage = "J2.wake";
            await shown("composer.mode.planExit");
            await ctl("wake");
            await press("composer.mode.planExit");
            await gone("composer.mode.planExit");
            stage = "J2.permission";
            await press("sidebar.newConversation");
            await shown("draft.composer.input");
            await press(cold);
            await text("Reply seed");
            // 历史文本先于实时模型目录到达。等待依赖目录的控件可用后再打开权限菜单。
            await shown("composer.contextRing");
            await app.waitUntil(
                () =>
                    app.enabled("id:composer.effortMenu") &&
                    app.enabled("id:composer.permissionMenu"),
            );
            await openMenu("permission");
            await press("composer.permission.autoReview");
            await gone("composer.permissionPopover");
            await text("Auto review");
            stage = "J2.persisted";
            await press("sidebar.newConversation");
            await shown("draft.composer.input");
            await press(cold);
            await text("Auto review");
            await text("Reply seed");
            // 先在空闲的订阅上测菜单，避免发送回执和浮层同时改动焦点。
            stage = "G5.popovers";
            await shown("composer.contextRing");
            // 下一步要点击模式按钮切换 Goal。将模式测量排在首位，避免 AppKit 合并同点连击。
            for (const menu of ["mode", "model", "effort", "permission", "context"]) {
                const f = frame("chat.list");
                await openMenu(menu);
                const g = frame("chat.list");
                emit({
                    name: "G5." + menu,
                    before: f.height,
                    after: g.height,
                    dy: g.y - f.y,
                    dh: g.height - f.height,
                });
                check(g.height === f.height && g.y === f.y, "G5 list moved for " + menu);
                await app.screenshot(cfg.out + "/G5-" + menu + ".png");
                await app.keyboard.press("Escape");
                await gone("composer." + menu + "Popover");
                // 浮层移除与工具栏重新布局是两次更新。等到列表复位后再测下一项。
                await app.waitUntil(() => app.layout("id:chat.list")?.height === f.height);
            }
            stage = "J2.goal";
            await openMenu("mode");
            await press("composer.mode.goalToggle");
            await shown("composer.mode.goalExit");
            await press("composer.mode.goalExit");
            await gone("composer.mode.goalExit");
            stage = "J2.followup";
            await send("composer", "[followup] J2 live");
            await text("Reply followup");
            await gone("composer.interrupt");
            await mark("J2");
            stage = "J1.new";
            await press("sidebar.newConversation");
            await send("draft.composer", "[slow-stream] J1 first");
            await text("tick2");
            stage = "G4.interrupt";
            await shown("composer.send");

            const streaming = positions();
            const buttons = () => {
                for (const id of ["composer.interrupt", "composer.send"]) {
                    const f = frame(id);
                    check(
                        count(id) === 1 &&
                            f.width === 28 &&
                            f.height === 28 &&
                            Number(app.viewStyle("id:" + id)?.effectiveOpacity) > 0,
                        id + " invalid",
                    );
                }
            };
            buttons();

            const streamAnchor = ids("chat.turn/")[0];
            const anchorY = frame(streamAnchor).y;
            const tick = app
                .texts()
                .join(" ")
                .match(/tick\d+/g)
                ?.at(-1);
            check(tick, "no incremental text");
            await text("tick" + (Number(tick.slice(4)) + 1));
            await mark("J1-stream");
            check(Math.abs(frame(streamAnchor).y - anchorY) <= 2, "G6 streaming anchor");
            buttons();
            stage = "J1.queue";
            // 运行时行为由设置决定。验证实际发送按钮的语义和下方的队列回执。
            await text("tick11");
            check(app.accessibility("id:composer.send")?.name === "Queue message", "initial Queue state missing");
            await send("composer", "[queued-followup]");
            await shown("composer.queueBar");
            await press("composer.interrupt");
            await text("Interrupted");
            await shown("composer.queueBar");
            check(count("composer.queue.pauseToggle") === 0, "queue pause toggle should stay removed");
            await gone("composer.interrupt");

            await send("composer", "[fast-retry] J1 retry");
            await text("Reply queued-followup");
            await text("Reply fast-retry");
            await gone("composer.interrupt");
            stage = "G3.shift";
            const idle = positions();
            const turn = frame(ids("chat.turn/")[0]);
            emit({ name: "G3.alignment", turn, card: idle[4] });
            check(
                Math.abs(turn.x - idle[4].x) <= 2 && Math.abs(turn.width - idle[4].width) <= 2,
                "G3 transcript alignment",
            );
            const shift = idle.map((f, i) => ({
                dx: streaming[i].x - f.x,
                dy: streaming[i].y - f.y,
            }));
            check(
                shift.every((v) => Math.abs(v.dy) <= 1) &&
                    Math.abs(shift[0].dx) <= 1 &&
                    Math.abs(shift[4].dx) <= 1,
                "G3 stable controls " + JSON.stringify(shift),
            );
            emit({ name: stage, shift });
            check(shift.every(s => s.dx === 0), "G3 toolbar shift " + JSON.stringify(shift));
            stage = "G1.geometry";
            geometry();
            await mark("J1");
            await press("sidebar.collapse");
            await shown("sidebar.expand");
            check(frame("sidebar.expand").x >= 88, "G2 titlebar");
            await press("sidebar.expand");
            await shown("sidebar.root");
            await app.setViewport(960, 720);
            await app.setColorScheme("light");
            geometry(960, 720);
            await mark("G1-narrow");
            await app.setViewport(1280, 860);
            await app.setColorScheme("dark");
            await press(cold);
            await text("Reply followup");
            stage = "J3.side";
            const turns = ids("chat.turn/");
            check(turns.length, "no main turns");
            const anchor = frame(turns[0]);
            await press("workbench.toggle");
            await press("workbench.tab.side");
            await shown("side.pane");
            geometry();
            await send("side.composer", "[side-stream] J3 inspect");
            await text("Reply side-stream");
            await shown("side.transcript");
            await mark("J3");
            await text("tick7");
            await press("side.close");
            await gone("side.pane");
            check(
                !count("side.recovery.banner") &&
                    !count("side.error") &&
                    ids("chat.turn/").join() === turns.join(),
                "side altered main",
            );
            check(Math.abs(frame(turns[0]).y - anchor.y) <= 2, "G6 reading anchor");
            stage = "J4.settings";
            await ctl("idle");
            await press("surface.settings");
            await shown("native.settings.shell");
            // 先在静止的项目上选择模型。会话保存会刷新订阅并销毁已打开的原生菜单。
            stage = "J4.models";
            await press("settings.nav.models");
            const select = "settings.models.default.select";
            await app.waitUntil(
                () =>
                    app.texts().includes("fixture / fixture") &&
                    app.texts().includes("fixture-alt") &&
                    app.enabled("id:" + select),
            );
            // Select 的 testID 在外层。点击下拉箭头，避开随编辑器数据刷新重建的文本。
            const trigger = await paintTrigger(select);
            await app.press("id:" + select, {
                position: { x: trigger.width - 14, y: trigger.height / 2 },
            });
            await app.waitFor("text:fixture / fixture-alt");
            await app.press("text:fixture / fixture-alt");
            await press("settings.models.setDefault");
            await app.waitUntil(
                () =>
                    app.enabled("id:" + select) &&
                    !app.enabled("id:settings.models.setDefault") &&
                    app.texts().includes("fixture / fixture-alt"),
            );
            stage = "J4.settings";
            for (const page of ["diagnostics", "browser", "plugins", "session"]) {
                await press("settings.nav." + page);
                await shown("settings.page." + page);
                if (page === "session") {
                    stage = "J4.session";
                    await shown("settings.session.maxRounds.input");
                }
                check(!count("settings." + page + ".ctrl.error"), page);
            }
            const input = "settings.session.maxRounds.input";
            const feedback = "settings.trajectory.feedback.switch";
            const checked = (id: string) => app.accessibility("id:" + id)?.checked;
            const titleSafe = () => {
                for (const id of ["settings.shell.header", "settings.nav.search"])
                    check(frame(id).y >= 46, "G2 " + id);
            };
            titleSafe();
            await app.clear("id:" + input);
            await app.type("id:" + input, "8");
            await press("settings.session.save");
            await gone("settings.session.localDraft");
            check(app.value("id:" + input) === "8", "rounds write failed");
            await shown("settings.session.ctrl.notice");
            stage = "J4.plugins";
            await press("settings.nav.plugins");
            await press("settings.plugins.open." + cfg.plugin);
            const toggle = "settings.plugins.detail.enableSwitch";
            await shown(toggle);
            check(checked(toggle) === "false", "plugin must start disabled");
            await press(toggle);
            await app.waitUntil(() => checked(toggle) === "true");
            stage = "J4.feedback";
            if (app.count("id:settings.nav.trajectory") === 0) await press("settings.nav.more");
            await press("settings.nav.trajectory");
            await shown(feedback);
            try {
                await app.waitUntil(() => checked(feedback) === "true");
            } catch {
                throw Error(feedback + " unchecked despite opted_in=true");
            }
            stage = "G7.switch";
            for (const scheme of ["dark", "light"] as const) {
                await app.setColorScheme(scheme);
                const palette = surfacePalette(scheme);
                stage = "G7.childTheme";
                check(
                    app.viewStyle("id:native.settings.shell")?.backgroundColor?.slice(0, 7) === palette.bg,
                    "Settings child did not resolve the application background",
                );
                stage = "G7.switch";
                const ratio = contrastRatio(palette.accentText, palette.accent);
                check(ratio >= 4.5, "G7 token contrast");
                for (const id of [feedback, "settings.trajectory.enabled.switch"]) {
                    const style = app.viewStyle("id:" + id);
                    check(style && style.effectiveOpacity > 0, "G7 hidden switch");
                    emit({
                        name: "G7." + scheme + "." + id,
                        checked: checked(id),
                        ratio,
                        style,
                        frame: frame(id),
                    });
                }
                await app
                    .window("native-settings")
                    .screenshot(cfg.out + "/switch-" + scheme + ".png");
            }
            await press(feedback);
            await app.waitUntil(() => checked(feedback) === "false");
            check(checked("settings.trajectory.enabled.switch") === "false", "trajectory changed");
            await mark("J4");
            const closeSettings = async () => {
                await app.window("native-settings").pressClose();
                await gone("native.settings.shell");
            };
            await closeSettings();
            stage = "J4.tasks";
            await press("surface.tasks");
            await press("tasks.empty.new");
            await shown("tasks.editor.dialog");
            await app.type("id:tasks.editor.objective", "L1 review");
            await press("tasks.editor.submit");
            await gone("tasks.editor.dialog");
            await app.waitUntil(
                () => ids("tasks.row.").filter((x) => x.split(".").length === 3).length === 1,
            );
            const row = ids("tasks.row.")[0];
            await press("tasks.backToChat");
            await ctl("writes");
            stage = "J5.reconnect";
            await ctl("restart-host");
            await shown(cold);
            // 侧栏先到，默认线程的订阅随后才落地。在首个会话恢复前发起导航会与恢复争用。
            const restored = (reply: string) => app.texts().includes("Reply " + reply);
            await app.waitUntil(() => restored("followup") || restored("fast-retry"));
            if (!restored("followup")) await press(cold);
            await text("Reply followup");
            // 恢复历史不代表新一代的模型目录和输入权限已经到达。只在实时控件就绪后发一次。
            await shown("composer.contextRing");
            await app.waitUntil(() => app.enabled("id:composer.effortMenu") &&
                app.enabled("id:composer.permissionMenu") && app.texts().includes("Auto review"));
            stage = "J5.send";
            await send("composer", "[post-restart] J5 alive");
            await text("Reply post-restart");
            await gone("composer.interrupt");
            await mark("J5");
            stage = "J4.persistence";
            await press("surface.tasks");
            await shown(row);
            await press("tasks.backToChat");
            await press("surface.settings");
            await shown("native.settings.shell");
            await press("settings.nav.session");
            await shown(input);
            check(app.value("id:" + input) === "8", "lost rounds");
            await press("settings.nav.models");
            await text("fixture / fixture-alt");
            await press("settings.nav.plugins");
            await press("settings.plugins.open." + cfg.plugin);
            await app.waitUntil(() => checked(toggle) === "true");
            if (app.count("id:settings.nav.trajectory") === 0) await press("settings.nav.more");
            await press("settings.nav.trajectory");
            await shown(feedback);
            await text("Disabled");
            check(checked(feedback) === "false", "lost feedback");
            await mark("J4-reopened");
            await closeSettings();
        } catch (error) {
            emit({ killer: stage, error: String(error).slice(0, 400) });
            await app.screenshot(cfg.out + "/failure.png");
            throw error;
        }
    }, 110000);

    // 用真实页面和确定的边界输入覆盖离线环境中无法产生的远端配对与上传记录。
    test("J4 per-project paused catalog", async () => {
        const app = await open("../../../verification/L1Paused.tsx", desktop);
        await app.waitFor("id:tasks.empty");
        const banner = "id:tasks.projectPaused.proj-core";
        emit({ id: "M7", killer: "J4.emptyPaused", detected: app.count(banner) === 1, banner });
        await app.screenshot(cfg.out + "/paused.png");
    });
    test("J4 stopped session activation", async () => {
        const app = await open("../../../tests/LazySettingsProbe.tsx", desktop);
        await app.press("id:settings.nav.session");
        await app.waitUntil(
            () =>
                app.texts().join(" ").includes("inspect") ||
                app.count("id:settings.session.ctrl.error") > 0,
        );
        if (!app.texts().join(" ").includes("activate:project|inspect"))
            fail("J4.session", Error("missing activate:project before inspect"));
        emit({ name: "J4.session" });
    });
    test("J4 trajectory row labels", async () => {
        const app = await open("../../../tests/LazySettingsProbe.tsx", desktop);
        await app.press("id:settings.nav.more");
        await app.press("id:settings.nav.trajectory");
        await app.waitFor("id:settings.trajectory.row.aabbccdd22334455");
        const labels = app.texts();
        if (!labels.includes("01234567") || !labels.includes("aabbccdd"))
            fail(
                "J4.trajectory",
                Error(
                    "distinct short trajectory labels missing: " +
                        labels.filter((t) => t === "…").length +
                        " scrubbed",
                ),
            );
        emit({ name: "J4.trajectory" });
    });
    test("J4 remote peer approval", async () => {
        const app = await open(
            "../../../tests/visual/ProdSettingsSlice5AMobileDiagApp.tsx",
            desktop,
        );
        const id = "id:settings.mobile.approve.req-ipad-1";
        await app.waitFor(id);
        await app.press(id);
        try {
            await app.waitFor(id, { state: "gone" });
        } catch (e) {
            fail("J4.mobile", e);
        }
        emit({ name: "J4.mobile" });
    });
}
