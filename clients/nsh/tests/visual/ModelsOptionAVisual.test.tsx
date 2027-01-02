import { expect, open, test } from "nsh/test";

for (const colorScheme of ["light", "dark"] as const) for (const width of [780, 1080]) {
  test(`2-column Providers page fits ${width} ${colorScheme} with zero overflow`, async () => {
    const app = await open("./ProdSettingsModelsApp.tsx", { width, height: 900, colorScheme });
    const id = (part: string) => "id:settings.models." + part;
    await app.waitFor(id("leftRail"));
    await app.waitFor(id("detailPane"));
    await app.waitFor(id("provider.openai"));
    const workbench = app.layout(id("workbench"))!;
    expect(workbench.x + workbench.width <= width).toBe(true);
    const path = `.nsh/visual/providers-${width}-${colorScheme}`;
    await app.screenshot(path + "-ready.png");

    await app.waitFor(id("modelRow.gpt-5.4"));
    const inside = (part: string) => {
      const box = app.layout(id(part))!;
      expect(box.x >= workbench.x - 1 && box.x + box.width <= workbench.x + workbench.width + 2).toBe(true);
    };
    for (const part of [
      "leftRail",
      "detailPane",
      "detailHeader",
      "connectionCard",
      "discover",
      "probe",
      "modelRow.gpt-5.4",
      "modelToggle.gpt-5.4",
      "modelEdit.gpt-5.4",
    ]) {
      inside(part);
    }

    await app.press(id("advancedToggle"));
    await app.waitFor(id("advancedSection"));
    for (const part of ["editor.name", "editor.baseUrl", "editor.revealKey"]) {
      inside(part);
    }
    await app.screenshot(path + "-advanced.png");

    await app.press(id("addProvider"));
    await app.waitFor(id("addCustomDialog"));
    await app.screenshot(path + "-add-custom.png");
    await app.press(id("addCustom.cancel"));
  });
}

for (const colorScheme of ["dark", "light"] as const) {
  test("Chinese settings keep readable provider rows · " + colorScheme, async () => {
    const app = await open("../ModelsChinese.tsx", { width: 1080, height: 900, colorScheme });
    await app.waitFor("id:settings.models.provider.openai");
    await app.press("id:settings.models.provider.openai");
    await app.waitFor("id:settings.models.modelRow.gpt-5.4");
    await app.screenshot(".nsh/visual/settings-cjk-" + colorScheme + ".png");
  });
}
