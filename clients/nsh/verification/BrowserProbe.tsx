import { SessionBridge } from "areal-nsh-native";
import { mount, signal, Text } from "nsh";
import { Window } from "nsh/desktop";
import { createOrdinaryHostWsAdapter } from "../transports/localHostTransport";
import { point, type Viewport } from "../features/browser/viewport";

async function check(stage: (s: string) => void) {
  const bridge = new SessionBridge();
  const ticket = JSON.parse(bridge.readLocalHostTicket());
  const adapter = createOrdinaryHostWsAdapter(() => JSON.parse(bridge.readLocalHostTicket()));
  try {
    await adapter.subscribeShell(() => {});
    const { projectId: project, threadId: thread } = ticket;
    stage("thread");
    await adapter.openThread(project, thread);
    let b = adapter.browser(project, thread);
    if (!b) throw Error("Browser not negotiated");
    stage("open");
    await b.open(ticket.fixture);
    await frames(b, 3);
    const before = b.view.state!.fence;
    const offline = new Promise<void>((resolve) => adapter.onDisconnect!(() => resolve()));
    stage("Revoke pixels");
    await offline;
    if (b.view.picture || b.view.state) throw Error("Stale pixels after revocation");
    stage("Pixels cleared");
    const deadline = Date.now() + 8000;
    while (JSON.parse(bridge.readLocalHostTicket()).ticket === ticket.ticket) {
      if (Date.now() > deadline) throw Error("Grant not restored");
      await new Promise((done) => setTimeout(done, 20));
    }
    await adapter.subscribeShell(() => {});
    await adapter.openThread(project, thread);
    b = adapter.browser(project, thread);
    if (!b) throw Error("Missing recovered browser");
    await b.show();
    await frames(b, 2);
    stage("take");
    const take = await b.command("browser.control.take", { userIntent: true });
    if (take.state.fence.page.pageId !== before.page.pageId) throw Error("Wrong page");
    stage("freeze");
    await b.command("browser.capture", { mode: "viewport" });
    const pic = b.view.picture;
    if (!pic?.captureId) throw Error("Missing PNG");
    const p = point({ width: 400, height: 400 }, pic, 200, 200);
    if (!p || Math.abs(p.x - 400) > 2 || Math.abs(p.y - 300) > 2) throw Error("Wrong coordinates");
    stage("pick");
    const selection = await b.command("browser.select", {
      op: "pick",
      captureId: pic.captureId,
      point: p,
    });
    if (
      !selection.rect ||
      Math.abs(selection.rect.x - 350) > 2 ||
      Math.abs(selection.rect.y - 275) > 2
    )
      throw Error("Wrong selection rectangle");
    stage("end");
    await b.command("browser.annotation.command", {
      op: "endRegion",
      captureId: pic.captureId,
    });
    if (b.view.picture?.captureId) throw Error("Retained capture");
    stage("return");
    const release = await b.command("browser.control.release", { userIntent: true });
    if (
      release.state.fence.page.pageId !== before.page.pageId ||
      release.state.fence.controlEpoch <= take.state.fence.controlEpoch
    )
      throw Error("Wrong return epoch");
    await frames(b, 1);
    await b.hide();
    if (b.view.picture) throw Error("Hidden pixels");
    await b.show(10);
    await frames(b, 6);
    stage("close");
    await b.command("browser.close", { scope: "page", userIntent: true });
  } finally {
    adapter.close();
  }
}

async function frames(browser: Viewport, count: number) {
  let previous = "",
    n = 0;
  const start = Date.now();
  while (n < count) {
    if (Date.now() - start > 6000) throw Error("No frames");
    const src = browser.view.picture?.src;
    if (src && src !== previous) {
      n++;
      previous = src;
    }
    await new Promise((r) => setTimeout(r, 15));
  }
  console.log("Browser frames", n, Date.now() - start);
}
function Probe() {
  const result = signal("connect");
  void check((s) => result.set(s)).then(
    () => result.set("Browser verified"),
    (e) => result.set("Browser failed " + result() + " " + String(e)),
  );
  return <Text>{result()}</Text>;
}
mount(() => <Window id="main">{Probe}</Window>);
