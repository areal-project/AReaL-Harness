import { expect, it, vi } from "vite-plus/test";
import { scheduleComposerSkillsRead } from "./ComposerSkills.js";

it("coalesces configuration churn and lets a new owner or explicit refresh read immediately", () => {
  vi.useFakeTimers();
  try {
    const previous = { owner: "", revision: 0, started: 0 };
    const read = vi.fn();
    let cancel = scheduleComposerSkillsRead(previous, "owner", 0, () => read(0));
    for (let configuration = 1; configuration <= 20; configuration++) {
      vi.advanceTimersByTime(20);
      cancel();
      cancel = scheduleComposerSkillsRead(previous, "owner", 0, () => read(configuration));
    }
    expect(read.mock.calls).toEqual([[0]]);
    vi.advanceTimersByTime(600);
    expect(read.mock.calls).toEqual([[0], [20]]);
    scheduleComposerSkillsRead(previous, "owner", 1, () => read("retry"));
    scheduleComposerSkillsRead(previous, "next owner", 1, () => read("switched"));
    expect(read.mock.calls.slice(2)).toEqual([["retry"], ["switched"]]);
  } finally {
    vi.useRealTimers();
  }
});
