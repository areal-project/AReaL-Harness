import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { exportNshTokens } from "@areal/ui-tokens/nsh-export";

const { tokensTs, themeJson } = exportNshTokens();
for (const [file, content] of [
  ["ui-kit/tokens.ts", tokensTs],
  ["theme.json", themeJson],
]) {
  const url = new URL("../../nsh/" + file, import.meta.url);
  if (process.argv.includes("--check"))
    assert((await readFile(url)).equals(Buffer.from(content)), "Regenerate " + file);
  else await writeFile(url, content);
}
