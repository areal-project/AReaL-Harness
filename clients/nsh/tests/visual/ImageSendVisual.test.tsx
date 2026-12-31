import { open, test } from "nsh/test";
import { imageJourney } from "../imageJourney";

for (const colorScheme of ["dark", "light"] as const) {
  test("inline image and composer thumbnail (" + colorScheme + ")", async () => {
    const app = await open("../ImageSendProbe.tsx", { width: 960, height: 800, colorScheme });
    await imageJourney(app, ".nsh/visual/item382-image-" + colorScheme + ".png");
  });
}
