import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vite-plus/test";
import { buildStandaloneSurfaceUrl, parseStandaloneSurface } from "./standaloneSurfaceRoute.ts";

describe("standaloneSurfaceRoute", () => {
  test("returns null for default workbench URLs and unknown surfaces", () => {
    expect(parseStandaloneSurface("")).toBeNull();
    expect(parseStandaloneSurface("?foo=bar")).toBeNull();
    expect(parseStandaloneSurface("?surface=settings")).toBeNull();
  });

  test("parses standalone bots surface route", () => {
    expect(parseStandaloneSurface("?surface=bots")).toEqual({ kind: "bots" });
    expect(parseStandaloneSurface("?surface=%20bots%20")).toEqual({ kind: "bots" });
  });

  test("parses standalone trajectory surface route with project and thread ids", () => {
    expect(parseStandaloneSurface("?surface=trajectory&projectId=proj-1&threadId=thr-9")).toEqual({
      kind: "trajectory",
      projectId: "proj-1",
      threadId: "thr-9",
    });
    expect(parseStandaloneSurface("?surface=trajectory")).toEqual({
      kind: "trajectory",
      projectId: "",
      threadId: "",
    });
  });

  test("builds canonical standalone surface URLs without leaking stale query params", () => {
    expect(
      buildStandaloneSurfaceUrl({ kind: "bots" }, "http://127.0.0.1:5173/?projectId=old"),
    ).toBe("http://127.0.0.1:5173/?surface=bots");
    expect(
      buildStandaloneSurfaceUrl(
        { kind: "trajectory", projectId: "p1", threadId: "t2" },
        "http://127.0.0.1:5173/",
      ),
    ).toBe("http://127.0.0.1:5173/?surface=trajectory&projectId=p1&threadId=t2");
  });

  test("main App shell does not eagerly preload Bots workspace on startup", () => {
    const appPath = fileURLToPath(new URL("./App.tsx", import.meta.url));
    const source = readFileSync(appPath, "utf8");
    expect(source).not.toContain("preloadBotsWorkspace");
  });
});
