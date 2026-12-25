import assert from "node:assert/strict";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { withBrowserCandidate } from "../../../scripts/shared-host-schedule-smoke.mjs";

export async function loadingJourney(navigation) {
  const hits = [];
  let resource;
  await withBrowserCandidate({
    capabilities: ["browserPageV1", "browserAnnotationV1"],
    fixture(req, res) {
      if (!req.url.startsWith("/load/")) return false;
      const route = req.url.slice(6);
      hits.push(route);
      if (route === "never") return true;
      if (route === "image") {
        resource = res;
        return true;
      }
      if (route === "redirect") {
        res.writeHead(302, { location: "/load/committed" }).end();
        return true;
      }
      res.setHeader("content-type", "text/html");
      res.end(
        `<style>body{margin:0}button{width:120px;height:60px}</style><button>Ready</button><img src="/load/image">`,
      );
      return true;
    },
    async run({ human, origin, write, until, request, context }) {
      let { fence } = human;
      const page = async (op, relative) => {
        const result = await write("browser.page.command", {
          fence,
          op,
          ...(relative ? { url: origin + "/load/" + relative } : {}),
        });
        assert.equal(result.admissionState, "accepted", JSON.stringify(result.error));
        fence = result.state.fence;
      };
      await page("navigate", navigation ? "redirect" : "committed");
      await until(() => resource, "image requested");
      assert.equal(resource.writableEnded, false);
      assert.deepEqual(hits, [...(navigation ? ["redirect"] : []), "committed", "image"]);
      const snapshot = async () => write("browser.capture", { mode: "viewport", fence });
      const initial = await snapshot();
      assert.match(initial.mediaRef, /^areal:\/\/blob\//);
      const point = { x: 30, y: 20 };
      const pick = await write("browser.select", {
        op: "pick",
        fence,
        point,
        captureId: initial.captureId,
      });
      assert(pick.selectionId);
      const { result } = await request(
        "browser.check",
        { fence, selectionId: pick.selectionId },
        context,
      );
      assert.deepEqual(result.rect, { x: 0, y: 0, width: 120, height: 60 });
      assert.equal(resource.writableEnded, false);
      const end = () =>
        write("browser.annotation.command", {
          op: "endRegion",
          fence,
          captureId: initial.captureId,
        });
      assert.equal((await end()).admissionState, "accepted");
      resource.end();
      assert((await snapshot()).captureId);
      assert((await end()).error);
      const original = fence;
      if (navigation) {
        const failed = await write("browser.page.command", {
          fence,
          op: "navigate",
          url: origin + "/load/never",
        });
        assert.notEqual(failed.admissionState, "accepted");
        assert.equal(hits.filter((item) => item === "never").length, 1);
        assert((await snapshot()).captureId);
      }
      await page("stop");
      const released = await write("browser.control.release", { fence, userIntent: true });
      assert.equal(released.state.owner, "agent");
      assert(
        (
          await request(
            "browser.capture",
            { fence: original, mode: "viewport" },
            context,
            crypto.randomUUID(),
          )
        ).error,
      );
      assert.equal(
        (
          await write("browser.close", {
            fence: released.state.fence,
            userIntent: true,
            scope: "session",
          })
        ).state.cleanupConfirmed,
        true,
      );
      console.log("Host loading, annotation, stale cleanup and resume passed", hits);
    },
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await loadingJourney(process.argv.includes("navigation"));
}
