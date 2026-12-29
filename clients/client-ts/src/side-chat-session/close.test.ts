import { settleSideClose } from "./index.ts";

const currentRecord = {
  requestId: "original",
  method: "areal/side/close",
  sourceThreadId: "parent",
  threadId: "child",
};
const input = {
  originalRequest: "original",
  parentTarget: "parent",
  childTarget: "child",
  currentRecord,
  definiteRejection: false,
};

test("only explicit cleanup permits removal and definite rejection wins over cleanup", () => {
  strictEqual(settleSideClose(input), "keep");
  strictEqual(settleSideClose({ ...input, cleanupConfirmed: false }), "keep");
  strictEqual(settleSideClose({ ...input, cleanupConfirmed: true }), "remove");
  for (const cleanupConfirmed of [undefined, false, true]) {
    strictEqual(settleSideClose({ ...input, definiteRejection: true, cleanupConfirmed }), "fail");
  }
});

test("a stale close cannot settle a missing, replaced, unrelated or send record", () => {
  for (const record of [
    undefined,
    { ...currentRecord, requestId: "replacement" },
    { ...currentRecord, sourceThreadId: "other" },
    { ...currentRecord, threadId: "other" },
    { ...currentRecord, method: "areal/turn/start" },
  ]) {
    for (const definiteRejection of [true, false]) {
      strictEqual(
        settleSideClose({
          ...input,
          currentRecord: record,
          definiteRejection,
          cleanupConfirmed: true,
        }),
        "keep",
      );
    }
  }
});

test("a conflicting receipt cannot settle the original close", () => {
  for (const receipt of [
    { commandId: "wrong" },
    { requestId: "wrong" },
    { threadId: "other" },
    { sourceThreadId: "other" },
  ]) {
    strictEqual(settleSideClose({ ...input, receipt, cleanupConfirmed: true }), "keep");
    strictEqual(settleSideClose({ ...input, receipt, definiteRejection: true }), "keep");
  }
});

function strictEqual(actual: string, expected: string) {
  if (actual !== expected) throw Error("Expected " + expected + ", got " + actual);
}

function test(name: string, run: () => void) {
  try {
    run();
  } catch (cause) {
    throw Error(name, { cause });
  }
}
