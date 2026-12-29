import { expect, open, test } from "nsh/test";

for (const colorScheme of ["light", "dark"] as const) {
  test(`FilesPane Option A horizontal geometry inside 620x820 right workbench (1440x900) · ${colorScheme}`, async () => {
    const app = await open("../FilesExplorerProbe.tsx", {
      platform: "macos",
      width: 1440,
      height: 900,
      colorScheme,
    });

    await app.waitFor("src");
    await app.waitFor("id:files.emptyPreview");

    const workbench = app.layout("id:probe.rightWorkbench")!;
    const explorer = app.layout("id:files.explorerPanel")!;
    const tree = app.layout("id:files.tree")!;
    const preview = app.layout("id:files.previewPanel")!;
    const emptyState = app.layout("id:files.emptyPreview")!;

    // 校验 Option A 620x820 右栏容器中的水平分栏几何：左树 200-280px，右预览 >= 320px，零重叠、同 Y 带。
    expect(workbench.width).toBeGreaterThanOrEqual(618);
    expect(explorer.width >= 200 && explorer.width <= 280).toBe(true);
    expect(tree.width >= 200 && tree.width <= 280).toBe(true);
    expect(preview.width >= 320).toBe(true);
    expect(preview.x >= explorer.x + explorer.width).toBe(true);
    expect(preview.x >= tree.x + tree.width).toBe(true);
    expect(Math.abs(preview.y - explorer.y) <= 2).toBe(true);
    expect(Math.abs(preview.height - explorer.height) <= 2).toBe(true);
    expect(emptyState.x >= preview.x && emptyState.x + emptyState.width <= preview.x + preview.width + 1).toBe(true);

    // 校验左侧工具栏控件无水平裁剪。
    for (const id of [
      "id:files.search",
      "id:files.filter.changed",
      "id:files.filter.hidden",
      "id:files.collapseAll",
      "id:files.refresh",
    ]) {
      const box = app.layout(id)!;
      expect(box.width > 0 && box.height > 0).toBe(true);
      expect(box.x >= explorer.x && box.x + box.width <= explorer.x + explorer.width + 1).toBe(true);
    }

    await app.screenshot(`.nsh/visual/files-explorer-option-a-${colorScheme}-empty.png`);

    // 展开文件夹并选中 src/app.ts，校验编辑器与预览头部动作按钮无裁剪、零重叠。
    await app.press("src");
    await app.waitFor("app.ts");
    await app.press("app.ts");
    await app.waitFor("id:files.editor");

    const editor = app.layout("id:files.editor")!;
    expect(editor.width >= 320).toBe(true);
    expect(editor.x >= tree.x + tree.width).toBe(true);
    expect(editor.x + editor.width <= workbench.x + workbench.width + 1).toBe(true);

    for (const id of [
      "id:files.currentPath",
      "id:files.copy",
      "id:files.reveal",
      "id:files.openExternal",
    ]) {
      const box = app.layout(id)!;
      expect(box.width > 0 && box.height > 0).toBe(true);
      expect(box.x >= preview.x && box.x + box.width <= preview.x + preview.width + 1).toBe(true);
    }

    await app.screenshot(`.nsh/visual/files-explorer-option-a-${colorScheme}.png`);
    await app.drag("label:Resize file explorer", { x: 250 });
    const resized = app.layout("id:files.explorerPanel")!;
    const resizedPreview = app.layout("id:files.previewPanel")!;
    expect(resized.width).toBeGreaterThan(explorer.width);
    expect(resized.width <= 280).toBe(true);
    expect(resizedPreview.width).toBeGreaterThanOrEqual(320);
    expect(app.layout("id:files.editor")!.width).toBeGreaterThanOrEqual(320);
    expect(resizedPreview.x + resizedPreview.width <= workbench.x + workbench.width).toBe(true);
  });
}
