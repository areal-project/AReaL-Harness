import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { launchTestChromium } from "./support/test-browser-launch.mjs";

const gui = fileURLToPath(new URL("../", import.meta.url));
const dir = await mkdtemp(join(tmpdir(), "areal-ui-consumers-"));
const pnpm = (cwd, ...args) =>
  execFileSync("pnpm", args, { cwd, stdio: "inherit", env: { ...process.env, NODE_PATH: "" } });
const read = (file) => readFile(file, "utf8");
const browser = await launchTestChromium();
try {
  assert(!dir.startsWith(resolve(gui, "../..") + "/"));
  const deps = {
    "@types/react": "19.3.0",
    "@types/react-dom": "19.3.0",
    typescript: "7.0.2",
    react: "19.2.8",
    "react-dom": "19.2.8",
    vite: "npm:@voidzero-dev/vite-plus-core@8.4.5000",
  };
  for (const name of ["ui-contracts", "ui-tokens", "ui-web"]) {
    pnpm(
      join(gui, name === "ui-tokens" ? "../../packages" : "packages", name),
      "pack",
      "--pack-destination",
      dir,
    );
    const pack = (await readdir(dir)).find(
      (file) => file.startsWith("areal-" + name + "-") && file.endsWith(".tgz"),
    );
    assert(pack);
    deps["@areal/" + name] = "file:" + pack;
  }
  await writeFile(
    join(dir, "package.json"),
    JSON.stringify({ private: true, type: "module", dependencies: deps }),
  );
  await writeFile(
    join(dir, "pnpm-workspace.yaml"),
    "overrides:\n  '@areal/ui-tokens': '" +
      deps["@areal/ui-tokens"] +
      "'\n  '@areal/ui-contracts': '" +
      deps["@areal/ui-contracts"] +
      "'\n",
  );
  pnpm(dir, "install", "--no-frozen-lockfile", "--prefer-offline", "--ignore-scripts");
  const lock = await read(join(dir, "pnpm-lock.yaml"));
  assert.doesNotMatch(lock, /tailwindcss@|@pierre\/diffs@|shiki@|streamdown@/);
  await writeFile(
    join(dir, "consumer.tsx"),
    `import { Button, UiProvider } from "@areal/ui-web";
import { Command } from "@areal/ui-web/command";
import { defaultLabels } from "@areal/ui-contracts";
export const app = <UiProvider labels={defaultLabels} theme="dark"><Button variant="secondary"/><Command/></UiProvider>;`,
  );
  pnpm(
    dir,
    "exec",
    "tsc",
    "--noEmit",
    "--strict",
    "--module",
    "NodeNext",
    "--target",
    "ES2023",
    "--jsx",
    "react-jsx",
    "consumer.tsx",
  );
  await writeFile(
    join(dir, "probe.mjs"),
    `import {createElement as h, useEffect} from "react";
import {UiProvider,Button} from "@areal/ui-web";
export function Probe(){
  useEffect(()=>{ window.hydrated = true }, []);
  return h(UiProvider,{theme:"light"},h(Button,null,"Hydrate"));
}`,
  );
  pnpm(
    dir,
    "exec",
    "node",
    "--input-type=module",
    "-e",
    `import {writeFileSync} from "node:fs";
import {createElement} from "react";
import {renderToString} from "react-dom/server";
import {Probe} from "./probe.mjs";
writeFileSync("probe.html", renderToString(createElement(Probe)));`,
  );
  const markup = await read(join(dir, "probe.html"));
  assert.match(markup, /data-aui-portal/);
  await writeFile(
    join(dir, "index.html"),
    '<div id="host"></div><button data-slot="foreign">Foreign</button><script type="module" src="/main.jsx"></script>',
  );
  await writeFile(
    join(dir, "main.jsx"),
    `import React from "react";
import {hydrateRoot} from "react-dom/client";
import {Probe} from "./probe.mjs";
import {UiProvider,Button,Dialog,DialogContent,DialogTitle,Select,SelectTrigger,SelectContent,SelectItem,Popover,PopoverContent,PopoverTrigger} from "@areal/ui-web";
import "@areal/ui-web/styles.css";
const root=hydrateRoot(document.querySelector("#host"),<Probe/>,{onRecoverableError(error){throw error}});
function Buttons(){return <>{["default","secondary","destructive"].map(variant=><Button key={variant} variant={variant}>{variant}</Button>)}<Button className="override">Override</Button></>}
window.show=(theme,popup,wide=false)=>{
document.documentElement.className=theme;
root.render(<><div id="global"><Buttons/></div>
<UiProvider theme={theme==="light"?"dark":"light"} fontSize={18}><div id="scoped"><Buttons/></div>
{popup==="dialog" && <Dialog open><DialogContent className={wide?"max-w-2xl gap-3":undefined}><DialogTitle>Title</DialogTitle><input/></DialogContent></Dialog>}
{popup==="select" && <Select open><SelectTrigger>Pick</SelectTrigger><SelectContent><SelectItem value="a">A</SelectItem></SelectContent></Select>}
{popup==="popover" && <Popover open><PopoverTrigger>Open</PopoverTrigger><PopoverContent>Body</PopoverContent></Popover>}
</UiProvider></>);
};
`,
  );
  pnpm(
    dir,
    "exec",
    "node",
    "--input-type=module",
    "-e",
    "import {build} from 'vite'; await build()",
  );
  const dist = join(dir, "dist/assets");
  const files = await readdir(dist);
  const js = await read(
    join(
      dist,
      files.find((f) => f.endsWith(".js")),
    ),
  );
  const standalone = await read(
    join(
      dist,
      files.find((f) => f.endsWith(".css")),
    ),
  );
  const assets = join(gui, "renderer/dist/assets");
  const css = (
    await Promise.all(
      (await readdir(assets)).filter((f) => f.endsWith(".css")).map((f) => read(join(assets, f))),
    )
  ).find((css) => css.includes(".aui-dialog-default"));
  assert(css);
  assert.doesNotMatch(await read(join(gui, "renderer/src/styles.css")), /@source[^;]*ui-web/);
  const host =
    "button{background:transparent;color:inherit} .override{padding:12px} body{color:rgb(23,44,61)}";
  for (const [mode, styles] of [
    ["standalone", standalone],
    ["renderer", css],
  ]) {
    const page = await browser.newPage({
      viewport: { width: 1280, height: 800 },
      reducedMotion: "reduce",
    });
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.setContent(
      `<div id="host">${markup}</div><button data-slot="foreign">Foreign</button>`,
    );
    const serverButton = await page.locator("#host button").elementHandle();
    const foreign = () =>
      page.locator('[data-slot="foreign"]').evaluate((el) => {
        const s = getComputedStyle(el);
        return [s.backgroundColor, s.color, s.borderWidth, s.padding, s.fontSize];
      });
    await page.addStyleTag({ content: host });
    const before = await foreign();
    await page.addStyleTag({ content: styles });
    if (mode === "standalone") {
      await page.addStyleTag({ content: host });
      assert.deepEqual(await foreign(), before);
      assert.doesNotMatch(styles, /--tw-|@(?:apply|source|theme|reference)\b/);
    }
    await page.addScriptTag({ type: "module", content: js });
    await page.waitForFunction(() => window.hydrated);
    assert(await serverButton.evaluate((el) => el.isConnected));
    const show = async (theme, popup, wide = false) => {
      await page.evaluate((args) => window.show(...args), [theme, popup, wide]);
      await page.locator(".aui-root." + (theme === "light" ? "dark" : "light")).waitFor();
      if (popup) await page.locator('[data-aui-slot="' + popup + '-content"]').waitFor();
    };
    if (mode === "standalone") {
      for (const theme of ["light", "dark"]) {
        await show(theme);
        await page.evaluate(() =>
          Promise.all(
            document
              .getAnimations()
              .filter((a) => a instanceof CSSTransition)
              .map((a) => a.finished),
          ),
        );
        for (const id of ["global", "scoped"]) {
          const samples = await page.locator("#" + id + " button").evaluateAll((buttons) =>
            buttons.map((el) => {
              const style = getComputedStyle(el);
              const canvas = document.createElement("canvas").getContext("2d");
              function luminance(color) {
                canvas.clearRect(0, 0, 1, 1);
                canvas.fillStyle = color;
                canvas.fillRect(0, 0, 1, 1);
                const rgb = [...canvas.getImageData(0, 0, 1, 1).data];
                if (rgb.pop() !== 255) throw Error("Transparent: " + color);
                return rgb
                  .map((v) => v / 255)
                  .map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
                  .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
              }
              const bg = luminance(style.backgroundColor),
                fg = luminance(style.color);
              return {
                bg: style.backgroundColor,
                fg: style.color,
                padding: style.padding,
                ratio: (Math.max(bg, fg) + 0.05) / (Math.min(bg, fg) + 0.05),
              };
            }),
          );
          assert.equal(samples.length, 4);
          assert.equal(samples[3].padding, "12px");
          console.log(theme, id, samples.slice(0, 3));
          for (const sample of samples) assert(sample.ratio >= 4.5, JSON.stringify(sample));
          assert.equal(
            samples[0].bg,
            (id === "global") === (theme === "light") ? "rgb(26, 28, 31)" : "rgb(255, 255, 255)",
          );
        }
      }
      for (const popup of ["dialog", "select", "popover"]) {
        await show("light", popup);
        const panel = page.locator('[data-aui-slot="' + popup + '-content"]');
        const node = await panel.elementHandle();
        await panel.evaluate((el) => {
          const input = el.querySelector("input");
          if (input) {
            input.focus();
            input.value = "persist";
          }
        });
        for (const [theme, scheme] of [
          ["light", "dark"],
          ["dark", "light"],
        ]) {
          await show(theme, popup);
          assert.deepEqual(
            await node.evaluate((el) => [
              el.isConnected,
              getComputedStyle(el).colorScheme,
              getComputedStyle(el).getPropertyValue("--ui-font-size").trim(),
              !!el.closest("[data-aui-portal]"),
            ]),
            [true, scheme, "18px", true],
          );
        }
        if (popup === "dialog")
          assert(
            await node.evaluate(
              (el) =>
                el.querySelector("input").value === "persist" &&
                el.querySelector("input") === document.activeElement,
            ),
          );
      }
    } else {
      const props = [...css.matchAll(/@property\s+(--[\w-]+)/g)].map((m) => m[1]);
      assert(
        props.some((key) => key.startsWith("--aui-tw-")) &&
          props.some((key) => key.startsWith("--tw-")),
      );
      assert.equal(new Set(props).size, props.length);
      await show("dark", "dialog");
      const panel = page.locator('[data-aui-slot="dialog-content"]');
      assert.equal(await panel.evaluate((el) => el.offsetWidth), 512);
      await show("dark", "dialog", true);
      await page.waitForFunction(
        () => document.querySelector(".aui-dialog-default.max-w-2xl")?.offsetWidth === 672,
      );
      assert.equal(await panel.evaluate((el) => getComputedStyle(el).gap), "12px");
      assert.equal(
        await page.evaluate(() => {
          const table = document.createElement("table");
          table.className = "[&_th]:sticky";
          table.innerHTML = "<thead><tr><th>Column</th></tr></thead>";
          document.body.append(table);
          return getComputedStyle(table.querySelector("th")).position;
        }),
        "sticky",
      );
    }
    assert.deepEqual(errors, []);
    await page.close();
    console.log(mode + " PASS");
  }
} finally {
  await browser.close();
  await rm(dir, { recursive: true, force: true });
}
