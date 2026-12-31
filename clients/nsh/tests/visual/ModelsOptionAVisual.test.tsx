import { expect, open, test } from "nsh/test";

for (const colorScheme of ["light", "dark"] as const) for (const width of [780, 1080]) {
  test(`single-column Models page fits ${width} ${colorScheme} with zero overflow`, async () => {
    const app = await open("./ProdSettingsModelsApp.tsx", { width, height: 900, colorScheme });
    const id = (part: string) => "id:settings.models." + part;
    await app.waitFor(id("provider.openai"));
    expect(app.count(id("leftRail"))).toBe(0);
    expect(app.count(id("connectionSummary"))).toBe(0);
    const workbench = app.layout(id("workbench"))!;
    expect(workbench.x + workbench.width <= width).toBe(true);
    const path = `.nsh/visual/providers-${width}-${colorScheme}`;
    await app.screenshot(path + "-collapsed.png");

    await app.press(id("provider.openai"));
    await app.waitFor(id("modelRow.gpt-5.4"));
    const inside = (part: string) => {
      const box = app.layout(id(part))!;
      expect(box.x >= workbench.x - 1 && box.x + box.width <= workbench.x + workbench.width + 2).toBe(true);
    };
    for (const part of [
      "subscriptionsGroup",
      "providersGroup",
      "connectionSummary",
      "configure",
      "discover",
      "probe",
      "modelRow.gpt-5.4",
      "modelToggle.gpt-5.4",
      "modelEdit.gpt-5.4",
    ]) {
      inside(part);
    }
    await app.screenshot(path + "-ready.png");

    await app.press(id("configure"));
    await app.waitFor(id("providerEditorCard"));
    for (const part of ["editor.name", "editor.baseUrl", "editor.revealKey", "saveProvider"]) {
      inside(part);
    }
    await app.screenshot(path + "-configure.png");

    await app.press(id("addProvider"));
    await app.waitFor(id("templatePicker"));
    await app.screenshot(path + "-picker.png");
    await app.press(id("templatePicker.cancel"));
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
