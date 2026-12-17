import { build } from "vite";
import tailwind from "@tailwindcss/vite";
import { transform } from "lightningcss";
import { writeFile } from "node:fs/promises";
import { verifyStandaloneCss } from "./verify-standalone-css.mts";
const result = await build({
  configFile: false,
  plugins: [tailwind()],
  build: {
    write: false,
    minify: false,
    cssMinify: false,
    rolldownOptions: { input: "src/styles.css" },
  },
});
const output = [result]
  .flat()
  .flatMap((bundle) => bundle.output)
  .find((file) => file.fileName.endsWith(".css"));
const css = String(output.source)
  .replace(
    "*, :before, :after, ::backdrop",
    ":where([data-aui-slot], .aui-root), [data-aui-slot]::before, [data-aui-slot]::after",
  )
  .replaceAll(/\.group\\\/([\w-]+)/g, '[data-aui-group="$1"]')
  .replaceAll("--animate-pulse, pulse", "--aui-animate-pulse, aui-pulse")
  .replaceAll("--tw-", "--aui-tw-")
  .replaceAll(/(@keyframes\s+|animation(?:-name)?:\s*)(?!aui-)([\w-]+)/g, (full, start, name) =>
    start.endsWith(" ") && /^(pulse|spin|ping|bounce|areal-.*)$/.test(name)
      ? start + "aui-" + name
      : full,
  );
verifyStandaloneCss(css);
const { code } = transform({ filename: "styles.css", code: Buffer.from(css), minify: true });
verifyStandaloneCss(code.toString());
await writeFile("dist/styles.css", code);
