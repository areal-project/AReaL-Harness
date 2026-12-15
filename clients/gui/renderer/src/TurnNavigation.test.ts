import { createIntl } from "react-intl";
import { expect, it } from "vite-plus/test";
import { turnPrompts } from "./TurnNavigation.js";
import { catalogs } from "./i18n/messages.js";

it.each(["zh-CN", "en"] as const)(
  "uses the referenced user question for continuations in %s",
  (locale) => {
    const intl = createIntl({ locale, messages: catalogs[locale] });
    const question = (id: string, text: string, continuedFromTurnId?: string) => ({
      id,
      continuedFromTurnId,
      items: [{ type: "userMessage", content: [{ type: "text", text }] }],
    });
    const prompts = turnPrompts(
      [
        question("a", "first"),
        question("b", "read\n  books"),
        question("c", "another request"),
        question("d", "internal instruction", "b"),
        question("e", "internal instruction", "d"),
        question("f", "internal instruction", "unloaded"),
      ],
      (id, values) => intl.formatMessage({ id }, values),
    );
    expect(prompts.slice(0, 3)).toEqual(["first", "read\n  books", "another request"]);
    expect(prompts.slice(3)).toEqual(
      locale === "zh-CN"
        ? ["继续第 2 轮 · read books", "继续第 4 轮 · read books", "继续之前的任务"]
        : [
            "Continue turn 2 · read books",
            "Continue turn 4 · read books",
            "Continue previous work",
          ],
    );
  },
);
