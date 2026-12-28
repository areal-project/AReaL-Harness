import { expect, open, test } from "nsh/test";

for (const colorScheme of ["light", "dark"] as const) for (const width of [800, 1180]) {
  test(`provider detail and inline presets fit ${width} ${colorScheme}`, async () => {
    const app = await open("./ProdSettingsModelsApp.tsx", { width, height: 900, colorScheme });
    const id = (part: string) => "id:settings.models." + part;
    await app.waitFor(id("modelRow.gpt-5.4"));
    const rail = app.layout(id("leftRail"))!;
    const detail = app.layout(id("detailPane"))!;
    expect(rail.x + rail.width).toBeLessThan(detail.x);
    expect(detail.x + detail.width <= width).toBe(true);
    const inside = (part: string) => {
      const box = app.layout(id(part))!;
      expect(box.x >= detail.x && box.x + box.width <= detail.x + detail.width + 1).toBe(true);
    };
    for (const part of ["editor.authMode", "editor.revealKey", "saveApplyProvider", "modelDelete.gpt-5.4"]) inside(part);
    const path = `.nsh/visual/providers-${width}-${colorScheme}`;
    await app.screenshot(path + "-editor.png");
    await app.scroll(id("workbench"), rail.y - 80);
    await app.screenshot(path + "-models.png");
    await app.press(id("addProvider"));
    await app.waitFor(id("templatePicker"));
    for (const part of ["templatePicker", "template.custom-compatible", "template.openai"]) inside(part);
    await app.screenshot(path + "-picker.png");
  });
}
