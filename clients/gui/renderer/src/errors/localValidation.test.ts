import { expect, it, vi } from "vite-plus/test";
import { captureReviewComment, readReviewComments } from "../reviewComments.js";
import { composerSkillContent, readComposerSkills } from "../ComposerSkills.js";
import { UiMessageError } from "../i18n/uiMessage.js";
import { currentErrorText, currentTranslate, currentPresentedError } from "./currentErrorText.js";
import { recoveryMessage } from "../recoveryPresentation.js";

const storage = vi.hoisted(() => ({ getItem: vi.fn() }));
vi.mock("../composerDraftStorage.js", () => ({ composerDraftStorage: storage }));
const version = { root: "", scope: "", ref: "", token: "", head: "", base: "" };
it.each([
  [() => captureReviewComment("x", "", { start: 0, end: 1 }, version), "请选择 1–1000 行代码。"],
  [
    () =>
      captureReviewComment(
        "x",
        "",
        { start: 1, end: 2, side: "additions", endSide: "deletions" },
        version,
      ),
    "请在同一版本中选择评论行。",
  ],
  [() => readReviewComments("test"), "评论草稿无法读取，原记录已保留。"],
  [() => readComposerSkills("test"), "Skills 草稿无法读取，请移除后重新附加。"],
] as const)(
  "preserves explicit validation without trusting a matching IPC error %#",
  (validate, expected) => {
    storage.getItem.mockReturnValue("{}");
    const failure = vi.fn(() => validate());
    expect(failure).toThrow(UiMessageError);
    const cause = failure.mock.results[0].value;
    expect(currentErrorText(cause)).toBe(expected);
    expect(recoveryMessage(cause)).toBe(expected);
    expect(currentErrorText(new Error(expected))).toBe(currentTranslate("errors.generic"));
    expect(currentErrorText(new Error("Error invoking remote method: private"))).toBe(
      currentTranslate("errors.generic"),
    );
  },
);

it.each([readReviewComments, readComposerSkills])(
  "distinguishes malformed draft JSON from storage failures %#",
  (read) => {
    storage.getItem.mockReturnValueOnce("{");
    expect(() => read("test")).toThrow(UiMessageError);
    storage.getItem.mockImplementationOnce(() => {
      throw new Error("private storage failure");
    });
    const failed = vi.fn(() => read("test"));
    expect(failed).toThrow("private storage failure");
    expect(currentErrorText(failed.mock.results[0].value)).toBe(currentTranslate("errors.generic"));
  },
);

it("keeps the skill failure detail available without relaying the backend error", async () => {
  const read = vi.fn().mockRejectedValue(new Error("private storage failure"));
  const cause = await composerSkillContent(read, "project", "thread", [
    { name: "private filename", id: "id", source: "test", revision: "1", description: "" },
  ]).catch((e: unknown) => e);
  expect(cause).toBeInstanceOf(UiMessageError);
  expect(currentPresentedError(cause).detail).toBe(
    "无法读取 Skills：" + currentTranslate("errors.generic"),
  );
  expect(currentErrorText(cause)).toContain("草稿已保留");
  expect(read).toHaveBeenCalledTimes(1);
});
it("does not elevate an unknown IPC error when no translator was provided", () => {
  expect(recoveryMessage(new Error("private storage failure"))).toBe(
    currentTranslate("errors.generic"),
  );
});
