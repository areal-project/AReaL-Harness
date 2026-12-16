import { expect, test } from "vite-plus/test";
import { HostBrowser, viewportPoint } from "@areal/client";
import type {
  BrowserAnnotationCommandParams,
  BrowserAnnotationQueryParams,
} from "@areal/client/protocol";
import { candidatePreview } from "../host-browser-preview.js";
import { annotation } from "./annotation.js";

const target = { projectId: "project", threadId: "thread", serviceGeneration: "service" };
const page = {
  target,
  sessionId: crypto.randomUUID(),
  pageId: crypto.randomUUID(),
  providerGeneration: crypto.randomUUID(),
};
const fence = { page, pageGeneration: 1, documentGeneration: 1, controlEpoch: 2 };
const owner = { ...target, pageId: page.pageId };
const captureId = crypto.randomUUID(),
  elementId = crypto.randomUUID(),
  trialId = crypto.randomUUID();
const begin = { ...owner, operation: "beginStyleTrial" as const, captureId, elementId };
const mediaRef = "areal://blob/" + "a".repeat(64);
const command = "browser.annotation.command",
  query = "browser.annotation.query";

function fixture(
  options: { revoked?: boolean; invalid?: boolean; disabled?: boolean; interactive?: boolean } = {},
) {
  const writes: BrowserAnnotationCommandParams[] = [];
  const intents: string[] = [];
  const browser = new HostBrowser({
    target,
    intent: async (method) => {
      intents.push(method);
    },
  });
  browser.connect(
    {
      close() {},
      async request(method, params, ...rest) {
        expect(rest).toHaveLength(1);
        expect(method).toBe(query);
        return {
          ...(params as BrowserAnnotationQueryParams),
          steps: options.invalid ? 21 : 1,
          cursor: 1,
          canUndo: true,
          canRedo: false,
          stale: false,
          revision: 2,
        };
      },
      async write(method, params, _context, commandId) {
        if (method === "command.read") throw Error("FORBIDDEN");
        expect(method).toBe(command);
        expect(commandId).toBeTruthy();
        const p = params as BrowserAnnotationCommandParams;
        writes.push(p);
        if (p.op === "captureStyleTrialAfter" && options.revoked)
          return { admissionState: "pending" };
        return {
          commandId,
          method,
          op: p.op,
          admissionState: "accepted",
          submissionUnknown: false,
          state: {
            fence,
            revision: writes.length,
            owner: "human",
            phase: "ready",
            cleanupConfirmed: false,
          },
          ...(p.op === "captureStyleTrialAfter"
            ? {
                mediaRef,
                mime: "image/png",
                width: 800,
                height: 600,
                captureId: crypto.randomUUID(),
              }
            : p.op === "clearStyleTrial" || p.op === "endRegion"
              ? {}
              : { trialId, revision: "revision" in p ? p.revision + 1 : 1 }),
        };
      },
    },
    new Set(options.disabled ? [] : [command, query]),
    options.interactive,
  );
  return { browser, writes, intents };
}

test.each([true, false])(
  "style capture forwards explicit intent only on interactive desktop (%s)",
  async (interactive) => {
    const { browser, writes } = fixture({ interactive });
    await annotation.run(browser, fence, begin);
    const after = { ...owner, operation: "captureStyleTrialAfter" as const, trialId };
    await annotation.run(browser, fence, after);
    await annotation.run(browser, fence, { ...after, userIntent: true });
    const strict = { op: after.operation, fence, trialId, revision: 1 };
    expect(writes.slice(1)).toEqual([
      strict,
      interactive ? { ...strict, userIntent: true } : strict,
    ]);
  },
);

test("seven fenced writes and one read-only query use confirmed trial revisions", async () => {
  const { browser, writes, intents } = fixture();
  const { preview } = candidatePreview(browser);
  browser.onState?.({
    fence,
    revision: 1,
    owner: "human",
    phase: "ready",
    cleanupConfirmed: false,
  });
  expect(annotation.enabled).toBe(true);
  await preview({
    ...owner,
    operation: "endRegion",
    captureId: crypto.randomUUID(),
  });
  await preview(begin);
  expect(writes[1]).toEqual({ op: "beginStyleTrial", fence, selectionId: elementId, captureId });
  await preview({
    ...owner,
    operation: "applyStyleTrial",
    trialId,
    property: "color",
    value: "#fff",
  });
  expect(await preview({ ...owner, operation: "styleTrialState", trialId })).toMatchObject({
    steps: 1,
    cursor: 1,
  });
  for (const operation of [
    "undoStyleTrial",
    "redoStyleTrial",
    "captureStyleTrialAfter",
    "clearStyleTrial",
  ] as const) {
    const reply = await preview({ ...owner, operation, trialId });
    if (operation === "captureStyleTrialAfter") expect(reply.mediaRef).toBe(mediaRef);
  }
  await expect(preview({ ...owner, operation: "undoStyleTrial", trialId })).rejects.toThrow();
  expect(writes.flatMap((p) => ("revision" in p ? [p.revision] : []))).toEqual([1, 2, 3, 4, 4]);
  expect(intents).toEqual(Array(7).fill(command));
});

test("unnegotiated methods, wrong owner, stale revision and unsafe edits do not dispatch", async () => {
  const disabled = fixture({ disabled: true });
  await expect(annotation.run(disabled.browser, fence, begin)).rejects.toThrow(
    "CAPABILITY_UNAVAILABLE",
  );
  expect(disabled.intents).toHaveLength(0);
  const { browser, intents } = fixture();
  await expect(annotation.run(browser, fence, { ...begin, threadId: "other" })).rejects.toThrow();
  await annotation.run(browser, fence, begin);
  for (const [property, value] of [
    ["color", "url(http://invalid)"],
    ["background", "red"],
    ["width", "expression(1)"],
  ])
    await expect(
      annotation.run(browser, fence, {
        ...owner,
        operation: "applyStyleTrial",
        trialId,
        property,
        value,
      }),
    ).rejects.toThrow();
  await expect(
    annotation.run(browser, fence, { ...owner, operation: "redoStyleTrial", trialId, revision: 2 }),
  ).rejects.toThrow();
  expect(intents).toHaveLength(1);
});

test("invalid state and revoked capture on pending command.read fail closed", async () => {
  const { browser, writes } = fixture({ invalid: true, revoked: true });
  await annotation.run(browser, fence, begin);
  await expect(
    annotation.run(browser, fence, { ...owner, operation: "styleTrialState", trialId }),
  ).rejects.toThrow("Invalid trial state");
  await expect(
    annotation.run(browser, fence, { ...owner, operation: "captureStyleTrialAfter", trialId }),
  ).rejects.toThrow("FORBIDDEN");
  expect(writes).toHaveLength(2);
});

test("16 displays map 112 letterboxed, scrolled and nested frame points within two CSS pixels", () => {
  let max = 0,
    count = 0;
  for (const dpr of [1, 2])
    for (const zoom of [0.8, 1, 1.25, 1.5])
      for (const narrow of [true, false]) {
        const css = { width: narrow ? 360 : 1280, height: 720 };
        const frame = { width: css.width * dpr * zoom, height: css.height * dpr * zoom };
        const box = { left: 19, top: 31, width: narrow ? 300 : 830, height: 510 };
        const scale = Math.min(box.width / css.width, box.height / css.height);
        const left = box.left + (box.width - css.width * scale) / 2,
          top = box.top + (box.height - css.height * scale) / 2;
        const map = (x: number, y: number) => viewportPoint(box, frame, css, x, y);
        expect(map(left - 0.1, top)).toBeUndefined();
        expect(map(left, top + css.height * scale + 0.1)).toBeUndefined();
        const scroll = { x: 33, y: 401 },
          nested = { x: 101, y: 502 };
        for (const [x, y] of [
          [0, 0],
          [css.width - 1, 0],
          [0, 719],
          [css.width - 1, 719],
          [css.width / 2, 360],
          [167 - scroll.x, 711 - scroll.y],
          [nested.x + 31 - scroll.x, nested.y + 47 - scroll.y],
        ]) {
          const point = map(left + (x + 0.5) * scale, top + (y + 0.5) * scale)!;
          max = Math.max(max, Math.abs(x - point.x), Math.abs(y - point.y));
          count++;
        }
      }
  expect(count).toBe(112);
  expect(max).toBeLessThanOrEqual(2);
  console.log("annotation matrix", count, "max CSS px", max);
});
