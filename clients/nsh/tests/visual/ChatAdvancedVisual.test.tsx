import { open, test } from "nsh/test";
import { CHAT_ADVANCED_SCENES } from "./chatAdvancedScenes";

const ready = {
  "chat-advanced-edit-fork": ["chat.edit.checkStatus", "chat.fork.trigger.turn"],
  "chat-advanced-usage-feedback-rail": [
    "chat.usage.popover.turn",
    "chat.feedback.panel.answer",
    "chat.rail.item.turn",
  ],
  "chat-advanced-trajectory-quote": ["chat.quote.references", "chat.trajectory.steps"],
};

for (const theme of ["light", "dark"] as const) {
  for (const { id } of CHAT_ADVANCED_SCENES) {
    test(`Slice 5B 2x Retina capture: ${id} (${theme})`, async () => {
      const app = await open("./chatAdvancedScenes.tsx", {
        platform: "macos",
        width: 1120,
        height: 860,
        colorScheme: theme,
        host: { params: { scene: id } },
      });
      for (const target of ready[id]) await app.waitFor(`id:${target}`);
      await app.screenshot(`.nsh/visual/item204-s5b-capture/${id}-${theme}.png`);
    });
  }
}
