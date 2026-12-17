import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, writeFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { makeTempDir } from "./support/temp.mjs";
import { collectUiAdoption } from "./design-system-maturity.mjs";

test("UI adoption follows actual quoted, aliased and multiline pure reexports only", async () => {
  const root = await makeTempDir("areal-ui-adoption-");
  const put = async (file, source) => {
    await mkdir(dirname(join(root, file)), { recursive: true });
    await writeFile(join(root, file), source);
  };
  try {
    for (const name of ["Button", "Dialog"])
      await put(
        `packages/ui-web/src/${name}.md`,
        `---\nid: ${name}\nlayer: core\nstatus: stable\nexports: ["${name}"]\n---\n`,
      );
    await put("renderer/src/shared/button.tsx", 'export { Button } from "@areal/ui-web";');
    await put(
      "renderer/src/shared/dialog.tsx",
      'export {\n Dialog,\n DialogTitle,\n DialogContent,\n} from "@areal/ui-web/experimental";',
    );
    await put(
      "renderer/src/shared/business.tsx",
      'export { Dialog } from "@areal/ui-web/experimental";\nexport function Localized() { return null; }',
    );
    await put(
      "renderer/src/Direct.tsx",
      'import { Button } from "@areal/ui-web";\nexport const view = <Button/>;',
    );
    await put(
      "renderer/src/Quoted.tsx",
      "import { Button } from './shared/button.js';\nexport const view = <Button/>;",
    );
    await put(
      "renderer/src/Alias.tsx",
      'import { Button } from "@/shared/button.js";\nexport const view = <Button/>;',
    );
    await put(
      "renderer/src/Multiline.tsx",
      'import { Dialog } from "./shared/dialog.js";\nexport const view = <Dialog/>;',
    );
    await put(
      "renderer/src/Business.tsx",
      'import { Dialog } from "./shared/business.js";\nexport const view = <Dialog/>;',
    );
    await put(
      "renderer/src/Unknown.tsx",
      'import { Unknown } from "@areal/ui-web";\nexport const view = <Unknown/>;',
    );
    await put(
      "packages/harness-ui/src/Row.md",
      '---\nid: Row\nlayer: settings\nstatus: stable\nexports: ["Row"]\n---\n',
    );
    await put(
      "renderer/src/Domain.tsx",
      'import { Row } from "@areal/harness-ui/compositions";\nexport const row=<Row/>;',
    );
    assert.deepEqual(await collectUiAdoption({ root }), { files: 10, consumers: 5 });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
