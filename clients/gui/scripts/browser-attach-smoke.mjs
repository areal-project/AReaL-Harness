import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { withBrowserCandidate } from "../../../scripts/shared-host-schedule-smoke.mjs";

const sentinel = "NATIVE_BROWSER_OBSERVATION_SENTINEL";
const secret = "SYNTHETIC_BROWSER_QUERY_SECRET";
let loads = 0,
  last;
const attach = {
  url: "/?token=" + secret,
  site(req, res) {
    if (req.url === "/report") {
      let raw = "";
      req.on("data", (part) => (raw += part));
      req.on("end", () => {
        last = JSON.parse(raw);
        res.end();
      });
      return;
    }
    if (req.url !== this.url) {
      res.writeHead(404);
      return res.end();
    }
    loads++;
    res.setHeader("Content-Type", "text/html");
    res.end(`<!doctype html><title>Browser fixture</title>
    <h1 style="position:fixed;top:0;left:0">${sentinel}</h1>
    <button style="position:fixed;top:80px;left:0;width:100px;height:30px" id="start" aria-label="Count"></button>
    <div style="height:2400px"></div>
    <script>
    const marker=crypto.randomUUID();
    let seq=0,clicks=0;start.addEventListener("click",event=>{if(event.isTrusted&&event.detail===1)clicks++;});
    start.onfocus=()=>{
      if(document.getElementById('draft'))return;
      const input=document.createElement('input');
      input.id='draft'; input.setAttribute('aria-label','Unsaved draft');
      input.style='position:fixed;top:120px;left:10px';
      document.body.append(input);
      input.focus();
      setInterval(()=>fetch('/report',{method:'POST',body:JSON.stringify({
        marker,clicks,sequence:++seq,scrollY,draft:input.value,visible:input.checkVisibility()&&input.getBoundingClientRect().top===120
      })}),100);
    };
    </script>`);
  },
};
function input(pid, action) {
  if (process.platform === "linux") {
    const window = execFileSync("xdotool", ["search", "--onlyvisible", "--pid", String(pid)], {
      encoding: "utf8",
    })
      .trim()
      .split("\n")[0];
    assert.match(window, /^\d+$/);
    execFileSync(
      "xdotool",
      action === "scroll"
        ? ["key", "--window", window, "Page_Down"]
        : ["key", "--window", window, action === "focus" ? "Tab" : "x"],
    );
    return;
  }
  assert.equal(process.platform, "darwin");
  const front = execFileSync(
    "/usr/bin/osascript",
    [
      "-l",
      "JavaScript",
      "-e",
      'ObjC.import("AppKit");$.NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier',
    ],
    { encoding: "utf8" },
  );
  assert.equal(Number(front), pid);
  execFileSync("/usr/bin/python3", [
    "-c",
    `import ctypes as c,sys
cg=c.CDLL('/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics')
assert cg.CGPreflightPostEventAccess()
pid=int(sys.argv[1])
def post(event):
    assert event
    cg.CGEventSetFlags(c.c_void_p(event),c.c_uint64(0))
    cg.CGEventPostToPid(pid,c.c_void_p(event))
if sys.argv[2]=="scroll":
    cg.CGEventCreateKeyboardEvent.restype=c.c_void_p
    for down in [True,False]:
        post(cg.CGEventCreateKeyboardEvent(None,121,down))
else:
    cg.CGEventCreateKeyboardEvent.restype=c.c_void_p
    for down in [True,False]:
        event=cg.CGEventCreateKeyboardEvent(None,48 if sys.argv[2]=="focus" else 7,down)
        if sys.argv[2]=="type":
            cg.CGEventKeyboardSetUnicodeString(c.c_void_p(event),1,c.byref(c.c_uint16(ord("x"))))
        post(event)
`,
    String(pid),
    action,
  ]);
}

await withBrowserCandidate({
  audit: true,
  headed: true,
  attach,
  async run({ observer, threadId, inspect, until, events, write, fence, pid }) {
    const read = async () =>
      (await observer.call("thread/read", { threadId, includeTurns: true })).thread.turns;
    const before = await until(async () => {
      const [first] = await read();
      return first?.status === "completed" && first;
    }, "first Core turn");
    const take = await write("browser.control.take", { fence, userIntent: true });
    assert.equal(take.state.owner, "human");
    input(pid, "focus");
    await until(() => last?.visible, "visible draft input", 5000);
    input(pid, "type");
    await until(() => last?.draft === "x", "real keyboard input", 5000);
    input(pid, "scroll");
    await until(() => last?.scrollY > 0, "real page down", 4000);
    const seq = last.sequence;
    await until(() => last.sequence >= seq + 6, "scroll settled", 3000);
    const original = last;
    const released = await write("browser.control.release", {
      fence: take.state.fence,
      userIntent: true,
    });
    assert.equal(released.state.owner, "agent");
    assert.deepEqual(released.state.fence.page, fence.page);
    await inspect();
    const answered = new Set();
    const after = await until(
      async () => {
        const { data } = await observer.call("areal/interaction/list", { threadId });
        for (const approval of data.filter(
          (a) => a.status === "pending" && a.kind === "approval" && !answered.has(a.requestId),
        )) {
          answered.add(approval.requestId);
          await observer.call("areal/interaction/respond", {
            threadId,
            turnId: approval.turnId,
            requestId: approval.requestId,
            decision: "allowOnce",
            argumentsDigest: approval.argumentsDigest,
          });
        }
        const turns = await read();
        assert(turns.length <= 2);
        assert.notEqual(turns[1]?.status, "failed");
        return turns[1]?.status === "completed" && turns;
      },
      "describe and observe existing page",
      20000,
    );
    assert.deepEqual(after[0], before);
    assert.equal(answered.size, 3);
    const tools = after[1].items.filter(
      (i) => i.type === "dynamicToolCall" && i.tool === "browser_v1",
    );
    assert.deepEqual(
      tools.map((i) => i.arguments.operation),
      ["describe", "observe", "act"],
    );
    for (const call of tools) assert.equal(call.execution?.outcome, "succeeded");
    const description = JSON.parse(tools[0].contentItems[0].text);
    assert.equal(description.pageId, fence.page.pageId);
    assert.equal(description.threadId, threadId);
    assert(JSON.stringify(tools[1].contentItems).includes(sentinel));
    assert(!JSON.stringify(after[1]).includes(secret));
    await until(
      () => last.sequence > original.sequence && last.clicks === 1,
      "trusted pointer click",
      4000,
    );
    assert.equal(original.clicks, 0);
    assert.deepEqual({ ...last, sequence: 0 }, { ...original, clicks: 1, sequence: 0 });
    assert.equal(loads, 1);
    assert(events.some((e) => e.params.state?.owner === "human"));
    assert(
      events.some(
        (e) =>
          e.params.state?.owner === "agent" &&
          e.params.state.fence.controlEpoch === released.state.fence.controlEpoch,
      ),
    );
    const closed = await write("browser.close", {
      fence: released.state.fence,
      userIntent: true,
      scope: "session",
    });
    assert.equal(closed.state.cleanupConfirmed, true);
    return { loads, original, last, threadId, pageId: description.pageId };
  },
});
