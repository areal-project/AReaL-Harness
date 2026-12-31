import { open, test } from "nsh/test";
import { imageJourney } from "./imageJourney";

test("idle image send reserves the same bubble through acknowledgement, loading and decode", async () => {
  await imageJourney(await open("./ImageSendProbe.tsx", { platform: "macos", width: 960, height: 800 }));
});
