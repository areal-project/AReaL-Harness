import { execFileSync, spawnSync } from "node:child_process";
import { format } from "vite-plus/fmt";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm, writeFile, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { verifyLayoutRoles } from "./ui-guardrails-lint.mjs";
import { uiSources, collectUiAdoption } from "./design-system-maturity.mjs";
import { readTestManifest } from "./test-manifest.mjs";
import { collectDesignRuleMetrics } from "./design-rules.mjs";

// 规模只提示审查；所有权、职责分类、未知值和实际边界违规仍阻断。
const scaleMetrics = new Set([
  "mainSourceLines",
  "mainBusinessLines",
  "appLines",
  "appHooks",
  "rendererCssLines",
  "activeDesignDocBytes",
  "mainCheckedFiles",
  "rendererUnitTestFiles",
]);
const scaleReasons = new Set([
  undefined,
  "baseline exceeds actual Main lines at base",
  "Main source grew against base",
  "baseline relaxed against base",
  "source path cap increased",
  "new production source exceeds 800 lines",
  "baseline source cap relaxed against base",
  "baseline added oversized source against base",
]);
const scaleSignal = (finding) =>
  (scaleMetrics.has(finding.metric) || finding.metric.startsWith("source:")) &&
  scaleReasons.has(finding.reason) &&
  Number.isFinite(finding.current) &&
  Number.isFinite(finding.baseline);

const gui = fileURLToPath(new URL("../", import.meta.url));
const mainLineCounting = "oxfmt-v1";
const mainSource = (path) => path.startsWith("app/src/") && !path.endsWith(".css");
const sourceExtension = /\.(?:cjs|mjs|js|jsx|ts|tsx|css)$/;
const excluded =
  /(?:^|\/)(?:vendor|generated|dist|node_modules|design-system)(?:\/|$)|(?:^|\/)app\/src\/core\/snapshots\/build\/|(?:^|\/)i18n\/messages\/|\.(?:test|spec)\./;
const lines = (source) =>
  (source.match(/\n/g)?.length ?? 0) + (source.length > 0 && !source.endsWith("\n") ? 1 : 0);
const sum = (files) => files.reduce((total, file) => total + file.lines, 0);
const row = (value, direction, owner, evidence) => ({ value, direction, owner, evidence });

const uiOwner = (owner) =>
  owner === "packages/ui/experimental-allowlist.json"
    ? "packages/ui-web/experimental-allowlist.json"
    : owner;

// 只归一化拆包前归档的路径。合并到同一实现的上限取较小值，不因搬迁增加额度。
function uiSourceOwner(path) {
  const prefix = "packages/ui/src/";
  if (path.startsWith(prefix)) {
    const file = path.slice(prefix.length);
    if (file === "theme.ts") return "packages/ui-tokens/src/theme.ts";
    if (file === "lib/keyboard-shortcuts.ts")
      return "packages/ui-contracts/src/keyboard-shortcuts.ts";
    if (file.startsWith("settings/settings-segmented-tabs/"))
      return (
        "packages/ui-web/src/components/segmented-control/segmented-control." +
        file.split(".").at(-1)
      );
    if (file.startsWith("components/settings-disclosure/"))
      return (
        "packages/ui-web/src/components/disclosure/" +
        (file.endsWith(".css") ? "text-action.css" : "disclosure.tsx")
      );
    const domain =
      /^(?:activity-icons\.|compositions\.|components\/(?:code|diff)-viewer\/|(?:conversation|settings|workbench|worktree)[/.]|lib\/(?:code-|conversation-|diffs-|math-))/.test(
        file,
      );
    return (domain ? "packages/harness-ui/src/" : "packages/ui-web/src/") + file;
  }
  if (path === "renderer/src/settings/SettingsDisclosure.tsx")
    return "packages/ui-web/src/components/disclosure/disclosure.tsx";
  if (path === "renderer/src/settings/SettingsSegmentedTabs.tsx")
    return "packages/ui-web/src/components/segmented-control/segmented-control.tsx";
  if (!path.startsWith("renderer/src/components/ui/")) return path;
  const file = path.split("/").at(-1);
  if (file === "code-viewer.tsx") return "renderer/src/features/code/ConfiguredCodeViewer.tsx";
  if (file === "diff-viewer.tsx") return "renderer/src/features/code/ConfiguredDiffViewer.tsx";
  if (file === "toast.tsx") return "renderer/src/state/toastBus.ts";
  const name = file.split(".")[0].replace(/^feedback$/, "feedback-notice");
  return "packages/ui-web/src/components/" + name + "/" + name + "." + file.split(".").at(-1);
}

export function normalizeUiCaps(caps) {
  const result = {};
  for (const [path, cap] of Object.entries(caps)) {
    const owner = uiSourceOwner(path);
    result[owner] = Math.min(result[owner] ?? cap, cap);
  }
  return result;
}

async function filesAt(root, dir) {
  const entries = await readdir(resolve(root, dir), { recursive: true });
  return entries
    .filter((file) => sourceExtension.test(file) && !excluded.test(`${dir}/${file}`))
    .filter(
      (file) =>
        dir !== "packages" ||
        /^[^/]+\/(?:src|client)\//.test(file) ||
        (/^[^/]+\/[^/]+$/.test(file) &&
          !/(?:^|\/)(?:build\.[^/]+|[^/]+\.config\.[^/]+|[^/]+\.d\.[cm]?ts)$/.test(file)),
    )
    .sort()
    .map((file) => `${dir}/${file}`);
}

// 基点从 Git 树取清单，工作区从索引取清单；归档中的临时目录没有 .git。
function productionCjsCount(guiRoot, base) {
  const cwd = resolve(guiRoot, "../..");
  const args = base
    ? ["ls-tree", "-r", "--name-only", base]
    : ["ls-files", "--cached", "--deduplicate"];
  const paths = execFileSync(
    "git",
    [
      ...args,
      "-z",
      "--",
      "clients/gui/app/src",
      "clients/gui/packages",
      "packages/ui-tokens",
      "packages/browser-automation",
      "schemas",
    ],
    { cwd, encoding: "utf8" },
  );
  return paths
    .split("\0")
    .filter(
      (path) =>
        path.endsWith(".cjs") &&
        !/\.(?:test|spec)\.cjs$/.test(path) &&
        !/(?:^|\/)(?:acceptance|generated|dist|vendor|node_modules|build)\//.test(path) &&
        (base || existsSync(resolve(cwd, path))),
    ).length;
}

export async function collectHealth({
  root = gui,
  nativeSources,
  productionCjsFiles = productionCjsCount(root),
} = {}) {
  const paths = (
    await Promise.all(["app/src", "renderer/src", "packages"].map((dir) => filesAt(root, dir)))
  ).flat();
  for (const dir of ["../../packages/ui-tokens/src", "../../packages/browser-automation/src"]) {
    if (existsSync(resolve(root, dir))) paths.push(...(await filesAt(root, dir)));
  }
  const files = await Promise.all(
    paths.map(async (path) => {
      const source = await readFile(resolve(root, path), "utf8");
      // 两侧使用同一格式化口径，压行、空行和仓外配置不改变职责预算。
      let measured = source;
      if (mainSource(path)) {
        const formatted = await format(path, source, { printWidth: 100, tabWidth: 2 });
        if (formatted.errors.length)
          throw new Error(
            `Cannot measure Main source ${path}: ${formatted.errors.map((error) => error.message).join("; ")}`,
          );
        measured = formatted.code;
      }
      // 共享包保留原预算键，以便和迁移前的归档直接比较。
      return {
        path: path.startsWith("../../packages/")
          ? relative(resolve(root, "../.."), resolve(root, path)).replaceAll("\\", "/")
          : path,
        source,
        lines: lines(measured),
      };
    }),
  );
  const main = files.filter(
    (file) => file.path.startsWith("app/src/") && !file.path.endsWith(".css"),
  );
  const storedBaseline = JSON.parse(
    await readFile(resolve(root, "health-baseline.json"), "utf8").catch((error) => {
      if (error.code === "ENOENT") return "{}";
      throw error;
    }),
  );
  const mainNativeSources = nativeSources ?? storedBaseline.$mainNativeSources ?? {};
  validateNativeSources(mainNativeSources);
  const mainBusinessSources = Object.fromEntries(
    main.filter((file) => !(file.path in mainNativeSources)).map((file) => [file.path, file.lines]),
  );
  const renderer = files.filter((file) => file.path.startsWith("renderer/src/"));
  const app = renderer.find((file) => file.path === "renderer/src/App.tsx");
  const workbenchCss = renderer.find((file) => file.path === "renderer/src/workbench.css");
  const allScripts = (await readdir(resolve(root, "scripts"), { recursive: true })).filter((file) =>
    sourceExtension.test(file),
  );
  const scriptSources = await Promise.all(
    allScripts.map((file) => readFile(resolve(root, "scripts", file), "utf8")),
  );
  const literal = JSON.parse(
    await readFile(resolve(root, "design-system/literal-baseline.json"), "utf8"),
  );
  const literalTotal = Object.values(literal.total);
  if (!literalTotal.every((value) => Number.isFinite(value) && value >= 0))
    throw new Error("Invalid literal-baseline totals");
  const manifestSource = await readFile(resolve(root, "scripts/test-manifest.json"), "utf8").catch(
    (error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    },
  );
  const manifest = manifestSource === null ? null : await readTestManifest(root);
  const packageScripts = Object.keys(
    JSON.parse(await readFile(resolve(root, "package.json"), "utf8")).scripts ?? {},
  ).filter((script) => script.startsWith("test:"));
  const adoption = await collectUiAdoption({ root });
  const documentMetrics = await collectDesignRuleMetrics({ root: resolve(root, "../..") });
  const experimentalSource = await readFile(
    resolve(root, uiSources(root)[0], "../experimental-allowlist.json"),
    "utf8",
  ).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  const experimental = experimentalSource === null ? null : JSON.parse(experimentalSource);
  if (experimental !== null && !Array.isArray(experimental))
    throw new Error("Invalid experimental import allowance");
  const accessibilitySource = await readFile(
    resolve(root, "design-system/accessibility-baseline.json"),
    "utf8",
  ).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  const accessibility = accessibilitySource === null ? null : JSON.parse(accessibilitySource);
  const lintSources = [...files.map((file) => file.source), ...scriptSources];
  const checkedMainFiles = main.filter(
    (file) => /@ts-check\b/.test(file.source) || /\.tsx?$/.test(file.path),
  ).length;
  const mainSourceLines = sum(main);
  const metrics = {
    productionCjsFiles: row(
      productionCjsFiles,
      "down",
      "app/src packages ../../schemas",
      "Tracked handwritten production CommonJS files",
    ),
    mainSourceLines: row(
      mainSourceLines,
      "down",
      "app/src",
      "Canonical formatted lines of all owned Main source, including native shell; same scope as counts.mainSourceLines",
    ),
    mainBusinessLines: row(
      Object.values(mainBusinessSources).reduce((total, count) => total + count, 0),
      "down",
      "app/src",
      "Canonical formatted lines of Host/workbench/Core business and mixed Main modules; exact native-shell exemptions in $mainNativeSources; new paths count by default",
    ),
    mainCheckedFiles: row(
      checkedMainFiles,
      "up",
      "app/src",
      "Main files with @ts-check or a TypeScript extension",
    ),
    mainTypeCoverage: row(
      main.length ? checkedMainFiles / main.length : null,
      "up",
      "app/src",
      "Checked Main files / all Main source files; native typecheck separately validates the program",
    ),
    appLines: row(
      app ? app.lines : null,
      "down",
      "renderer/src/App.tsx",
      "Physical lines; missing owner is unknown",
    ),
    appHooks: row(
      app
        ? [
            ...app.source.matchAll(
              /\buse(?:State|Ref|Effect|Callback|Memo|Reducer|LayoutEffect|Context)\b/g,
            ),
          ].length
        : null,
      "down",
      "renderer/src/App.tsx",
      "Lexical hook references, including imports, matching G0 reproduction",
    ),
    uiAdoptionRatio: row(
      adoption.files ? adoption.consumers / adoption.files : null,
      "up",
      "scripts/design-system-maturity.mjs",
      "Production TSX consumers / production TSX files; follows local re-exports",
    ),
    wipFiles: row(
      renderer.filter((file) => /["']@areal\/(?:ui-web|harness-ui|ui)\/wip["']/.test(file.source))
        .length,
      "down",
      "renderer/src",
      "Production files importing or re-exporting the wip entry",
    ),
    experimentalImports: row(
      experimental?.length ?? null,
      "down",
      "packages/ui-web/experimental-allowlist.json",
      "File/symbol allowances; verify:design separately proves exact correspondence to imports",
    ),
    tsIgnores: row(
      files.reduce(
        (total, file) =>
          total +
          [...file.source.matchAll(/(?:\/\/[^\n]*|\/\*[\s\S]*?\*\/)/g)].reduce(
            (count, comment) => count + [...comment[0].matchAll(/@ts-ignore\b/g)].length,
            0,
          ),
        0,
      ),
      "down",
      "app/src renderer/src packages",
      "Production type-ignore directives, excluding tests/generated/vendor",
    ),
    tsExpectErrors: row(
      files.reduce(
        (total, file) =>
          total +
          [...file.source.matchAll(/(?:\/\/[^\n]*|\/\*[\s\S]*?\*\/)/g)].reduce(
            (count, comment) => count + [...comment[0].matchAll(/@ts-expect-error\b/g)].length,
            0,
          ),
        0,
      ),
      "down",
      "app/src renderer/src packages",
      "Production expected-error directives, excluding tests/generated/vendor",
    ),
    rendererCssLines: row(
      sum(renderer.filter((file) => file.path.endsWith(".css"))),
      "down",
      "renderer/src",
      "Physical CSS lines excluding design previews",
    ),
    workbenchCssLines: row(
      workbenchCss ? workbenchCss.lines : 0,
      "down",
      "renderer/src/workbench.css",
      "Frozen legacy global stylesheet physical lines; delete-only blocking ratchet",
    ),
    nonLayoutCssFiles: row(
      renderer.filter((file) => file.path.endsWith(".css") && !file.path.endsWith(".layout.css"))
        .length,
      "down",
      "renderer/src",
      "Production CSS files other than explicitly owned layout styles",
    ),
    literalDebt: row(
      literalTotal.reduce((total, value) => total + value, 0),
      "down",
      "design-system/literal-baseline.json",
      "Existing literal audit baseline total; run its audit separately for current-source validation",
    ),
    privateTmpHardcodes: row(
      // 这里匹配待审计的源码文本，不是供文件系统访问的临时路径。
      scriptSources.filter((source) => /\/private\/tmp/.test(source)).length,
      "down",
      "scripts",
      "Number of script source files containing the macOS private temporary-directory literal, including tests",
    ),
    activeDesignDocBytes: row(
      documentMetrics.activeDesignDocBytes,
      "down",
      "design/ clients/gui/design-system",
      "Actual active Markdown bytes excluding archive; identical original D5 scope",
    ),
    a11yModerateIssues: row(
      accessibility?.moderateIssues ?? null,
      "down",
      "design-system/accessibility-baseline.json",
      "Reviewed moderate issue budget; test:design validates actual mounted preview findings",
    ),
    contrastExceptions: row(
      accessibility?.contrastExceptions.length ?? null,
      "down",
      "design-system/accessibility-baseline.json",
      "Registered default-theme contrast exceptions; custom diagnostics do not count as exceptions",
    ),
    lintDisables: row(
      lintSources.reduce(
        (total, source) =>
          total +
          [...source.matchAll(/(?:\/\/[^\n]*|\/\*[\s\S]*?\*\/)/g)].reduce(
            (count, match) =>
              count +
              [...match[0].matchAll(/\b(?:eslint|oxlint)-disable(?:-next-line|-line)?\b/g)].length,
            0,
          ),
        0,
      ),
      "down",
      "app/src renderer/src packages scripts",
      "Disable directives inside line/block comments",
    ),
    unregisteredTests: row(
      manifest === null
        ? null
        : packageScripts.filter((script) => !manifest.some((entry) => entry.script === script))
            .length,
      "down",
      "scripts/test-manifest.json",
      "GUI root package.json test:* without a registration; null before E5",
    ),
    rendererUnitTestFiles: row(
      (await readdir(resolve(root, "renderer/src"), { recursive: true })).filter(
        (file) =>
          /\.test\.[cm]?[jt]sx?$/.test(file) && !excluded.test(file.replace(/\.test\./, ".")),
      ).length,
      "up",
      "renderer/src",
      "Renderer test source files, excluding preview/generated/vendor",
    ),
    flakyTests: row(
      manifest === null ? null : manifest.filter((entry) => entry.flaky === true).length,
      "down",
      "scripts/test-manifest.json",
      "Explicit flaky registrations; unmeasured tests are not declared non-flaky",
    ),
  };
  const gitRoot = execFileSyncResult(["rev-parse", "--show-toplevel"], root);
  return {
    schemaVersion: 1,
    revision: gitRoot ? execFileSyncResult(["rev-parse", "HEAD"], root) : null,
    sourceDigest: createHash("sha256")
      .update(files.map((file) => `${file.path}\0${file.source}\0`).join(""))
      .digest("hex"),
    scope:
      "GUI production app/src, renderer/src, packages/*/{src,client}, and package-root implementations; excludes package build/config/declaration tooling, vendor/generated/design previews/i18n messages/tests; manifest covers GUI root package only",
    metrics,
    mainBusinessSources,
    mainNativeSources,
    counts: {
      mainSourceLines,
      uiCssLines: sum(
        files.filter(
          (file) =>
            uiSources(root).some((dir) => file.path.startsWith(dir + "/")) &&
            file.path.endsWith(".css"),
        ),
      ),
      mainSourceFiles: main.length,
      productionSourceFiles: files.length,
      productionTsxFiles: adoption.files,
      uiConsumerFiles: adoption.consumers,
      testScripts: packageScripts.length,
      scriptSourceFiles: allScripts.length,
      userEntryDocBytes: documentMetrics.userEntryDocBytes,
    },
    literals: literal.total,
    largeFiles: Object.fromEntries(
      files.filter((file) => file.lines > 1000).map((file) => [file.path, file.lines]),
    ),
    sourceLines: Object.fromEntries(files.map((file) => [file.path, file.lines])),
  };
}

function execFileSyncResult(args, root) {
  const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim() : null;
}

// 继承问题单独归因，但仍按已审核基准判定失败，不能借比较基点自动豁免。
async function baseHealth(base, root, nativeSources) {
  const gitRoot = execFileSyncResult(["rev-parse", "--show-toplevel"], root);
  if (!gitRoot) throw new Error(`Unavailable baseline base ${base}`);
  const gui = relative(gitRoot, root).replaceAll("\\", "/");
  const design = relative(gitRoot, resolve(root, "../../design")).replaceAll("\\", "/");
  const directory = await mkdtemp(join(tmpdir(), "areal-health-base-"));
  try {
    const paths = [gui, design];
    for (const path of ["packages/ui-tokens", "packages/browser-automation"]) {
      if (execFileSyncResult(["ls-tree", "--name-only", base, path], gitRoot)) paths.push(path);
    }
    const archive = execFileSync("git", ["archive", "--format=tar", base, "--", ...paths], {
      cwd: gitRoot,
      maxBuffer: 1 << 30,
    });
    execFileSync("tar", ["-x", "-C", directory], { input: archive });
    return await collectHealth({
      root: join(directory, gui),
      productionCjsFiles: productionCjsCount(root, base),
      nativeSources,
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function inheritedFrom(failure, before) {
  const old = failure.metric.startsWith("source:")
    ? before.sourceLines[failure.metric.slice("source:".length)]
    : before.metrics[failure.metric]?.value;
  if (!Number.isFinite(old)) return false;
  return failure.direction === "up" ? failure.current >= old : failure.current <= old;
}

function validateNativeSources(sources) {
  if (
    !sources ||
    typeof sources !== "object" ||
    Array.isArray(sources) ||
    !Object.entries(sources).every(
      ([path, reason]) =>
        path.startsWith("app/src/") &&
        sourceExtension.test(path) &&
        !path.endsWith(".css") &&
        !path.split("/").some((part) => part === ".." || part === ".") &&
        typeof reason === "string" &&
        reason.trim().length > 0,
    )
  )
    throw new Error("Invalid Main native source classification");
}

function validateBaseline(baseline) {
  if (
    baseline.$schemaVersion !== 1 ||
    !baseline.$sourceCaps ||
    typeof baseline.$sourceCaps !== "object"
  )
    throw new Error("Invalid health baseline schema");
  for (const [name, item] of Object.entries(baseline).filter(([name]) => !name.startsWith("$"))) {
    if (
      !item ||
      !["up", "down"].includes(item.direction) ||
      typeof item.owner !== "string" ||
      (item.value !== null && !Number.isFinite(item.value))
    )
      throw new Error(`Invalid health baseline metric ${name}`);
  }
  if (!Object.values(baseline.$sourceCaps).every((value) => Number.isFinite(value) && value >= 0))
    throw new Error("Invalid source path caps");
  if (
    baseline.$rebaseline &&
    !(/^[0-9a-f]{40}$/.test(baseline.$rebaseline.base) && baseline.$rebaseline.reason)
  )
    throw new Error("Invalid rebaseline record: needs a full base commit and a reason");
  if (baseline.mainBusinessLines) validateNativeSources(baseline.$mainNativeSources);
  return baseline;
}

function compare(report, baseline) {
  const failures = [];
  for (const [name, metric] of Object.entries(report.metrics)) {
    const before = baseline[name];
    if (!before) {
      failures.push({ metric: name, reason: "missing baseline metric" });
      continue;
    }
    if (metric.direction !== before.direction || metric.owner !== uiOwner(before.owner))
      failures.push({ metric: name, reason: "baseline owner or direction changed" });
    if (metric.value === null || before.value === null) {
      failures.push({
        metric: name,
        baseline: before.value,
        current: metric.value,
        direction: metric.direction,
        reason: "unknown metric",
      });
      continue;
    }
    if (metric.direction === "down" ? metric.value > before.value : metric.value < before.value)
      failures.push({
        metric: name,
        baseline: before.value,
        current: metric.value,
        direction: metric.direction,
      });
  }
  for (const [path, current] of Object.entries(report.sourceLines)) {
    const cap = baseline.$sourceCaps[path];
    if (current > (cap === undefined ? 800 : Math.max(800, cap)))
      failures.push({
        metric: `source:${path}`,
        baseline: cap ?? 800,
        current,
        direction: "down",
        reason:
          cap === undefined
            ? "new production source exceeds 800 lines"
            : "source path cap increased",
      });
  }
  return failures;
}

function baselineFrom(report, previous) {
  return {
    $schemaVersion: 1,
    $mainLineCounting: mainLineCounting,
    $revision: report.revision,
    $mainNativeSources: report.mainNativeSources,
    ...Object.fromEntries(
      Object.entries(report.metrics).map(([name, metric]) => [
        name,
        { value: metric.value, direction: metric.direction, owner: metric.owner },
      ]),
    ),
    $sourceCaps: Object.fromEntries(
      [
        ...new Set([
          ...Object.keys(previous?.$sourceCaps ?? {}),
          ...Object.keys(report.sourceLines),
        ]),
      ]
        .sort()
        .map((path) => [path, report.sourceLines[path] ?? 0]),
    ),
  };
}

async function main() {
  const args = process.argv.slice(2);
  const value = (name) => args.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1);
  const rootIndex = args.indexOf("--root");
  const root = await realpath(
    resolve(value("--root") ?? (rootIndex >= 0 ? args[rootIndex + 1] : gui)),
  );
  const report = await collectHealth({ root });
  const write = args.includes("--write");
  const metric = value("--metric");
  if (metric && (!(metric in report.metrics) || write))
    throw new Error("--metric requires a known metric and cannot write a partial baseline");
  if (!write && !args.includes("--check")) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  const path = resolve(root, "health-baseline.json");
  const stored = await readFile(path, "utf8").catch((error) => {
    if (error.code === "ENOENT" && write) return null;
    throw error;
  });
  const baseline = stored === null ? null : validateBaseline(JSON.parse(stored));
  const allowed = new Set(
    args
      .filter((arg) => arg.startsWith("--allow-regression="))
      .map((arg) => arg.slice("--allow-regression=".length)),
  );
  const names = new Set([
    ...Object.keys(report.metrics),
    ...Object.keys(report.sourceLines).map((path) => `source:${path}`),
  ]);
  for (const name of allowed)
    if (!names.has(name)) throw new Error(`Unknown regression exception ${name}`);
  if ([...allowed].some((name) => scaleMetrics.has(name) || name.startsWith("source:")))
    throw new Error("Scale changes are signals; integrity failures cannot be waived");
  const failures = baseline ? compare(report, baseline) : [];
  const baseIndex = args.indexOf("--base");
  if (baseIndex >= 0 && !args[baseIndex + 1]) throw new Error("--base requires a revision");
  const base =
    value("--base") ?? (baseIndex >= 0 ? args[baseIndex + 1] : process.env.AREAL_DESIGN_BASE);
  await verifyLayoutRoles(root, base);
  let measuredBase;
  // 架构迁移一次性换基线：只对登记的那一个基点提交免去“相对基点只降不升”，合入后的下一次比较自动恢复。
  const rebaselined =
    base && baseline?.$rebaseline
      ? execFileSyncResult(["rev-parse", "--verify", `${base}^{commit}`], root) ===
        baseline.$rebaseline.base
      : false;
  if (base && baseline && !rebaselined) {
    const gitRoot = execFileSyncResult(["rev-parse", "--show-toplevel"], root);
    if (!gitRoot) throw new Error(`Unavailable baseline base ${base}`);
    const before = JSON.parse(
      execFileSync("git", ["show", `${base}:${relative(gitRoot, path).replaceAll("\\", "/")}`], {
        cwd: root,
        encoding: "utf8",
      }),
    );
    validateBaseline(before);
    const split = before.experimentalImports?.owner === "packages/ui/experimental-allowlist.json";
    if (split) before.$sourceCaps = normalizeUiCaps(before.$sourceCaps);
    // 首次引入也从基点源码实测，不能靠新指标缺席或当前文件改名获得余量。
    measuredBase = await baseHealth(
      base,
      root,
      before.$mainNativeSources ?? report.mainNativeSources,
    );
    if (split) measuredBase.sourceLines = normalizeUiCaps(measuredBase.sourceLines);
    if (report.metrics.productionCjsFiles.value > measuredBase.metrics.productionCjsFiles.value)
      failures.push({
        metric: "productionCjsFiles",
        current: report.metrics.productionCjsFiles.value,
        baseline: measuredBase.metrics.productionCjsFiles.value,
        direction: "down",
        reason: "production CommonJS count grew against base",
      });
    if (report.metrics.workbenchCssLines.value > measuredBase.metrics.workbenchCssLines.value)
      failures.push({
        metric: "workbenchCssLines",
        current: report.metrics.workbenchCssLines.value,
        baseline: measuredBase.metrics.workbenchCssLines.value,
        direction: "down",
        reason: "frozen workbench.css grew against base",
      });
    const workbenchCssRel = relative(
      gitRoot,
      resolve(root, "renderer/src/workbench.css"),
    ).replaceAll("\\", "/");
    const workbenchCssDiff = execFileSyncResult(
      ["diff", "--numstat", base, "--", workbenchCssRel],
      gitRoot,
    );
    const workbenchCssAdded = workbenchCssDiff ? Number(workbenchCssDiff.split("\t")[0] || 0) : 0;
    if (Number.isFinite(workbenchCssAdded) && workbenchCssAdded > 0)
      failures.push({
        metric: "workbenchCssLines",
        current: report.metrics.workbenchCssLines.value,
        baseline: measuredBase.metrics.workbenchCssLines.value,
        added: workbenchCssAdded,
        direction: "down",
        reason: "frozen workbench.css added lines against base",
      });
    for (const name of ["mainSourceLines", "mainBusinessLines"]) {
      const measured = measuredBase.metrics[name].value;
      if (!before[name] && baseline[name]?.value !== report.metrics[name].value)
        failures.push({ metric: name, reason: "initial baseline must equal actual Main lines" });
      if (baseline[name]?.value > measured)
        failures.push({
          metric: name,
          baseline: measured,
          current: baseline[name].value,
          direction: "down",
          reason: "baseline exceeds actual Main lines at base",
        });
      if (report.metrics[name].value > measured)
        failures.push({
          metric: name,
          baseline: measured,
          current: report.metrics[name].value,
          direction: "down",
          reason: "Main source grew against base",
        });
    }
    if (before.mainBusinessLines)
      for (const path of Object.keys(report.mainNativeSources))
        if (!(path in before.$mainNativeSources))
          failures.push({
            metric: "mainBusinessLines",
            path,
            reason: "native exemption added against base",
          });
    for (const [name, current] of Object.entries(baseline).filter(
      ([name]) => !name.startsWith("$"),
    )) {
      const old =
        before.$mainLineCounting !== mainLineCounting &&
        ["mainSourceLines", "mainBusinessLines"].includes(name)
          ? measuredBase.metrics[name]
          : before[name];
      if (
        old &&
        (old.direction !== current.direction ||
          uiOwner(old.owner) !== current.owner ||
          current.value === null ||
          (old.direction === "down" ? current.value > old.value : current.value < old.value))
      ) {
        failures.push({
          metric: name,
          baseline: old.value,
          current: current.value,
          direction: old.direction,
          reason:
            old.direction !== current.direction || uiOwner(old.owner) !== current.owner
              ? "baseline owner or direction changed"
              : current.value === null
                ? "unknown metric"
                : "baseline relaxed against base",
        });
      }
    }
    if (split) {
      for (const [path, cap] of Object.entries(before.$sourceCaps))
        if (path.startsWith("packages/ui-") || path.startsWith("packages/harness-ui/"))
          if (!(path in baseline.$sourceCaps) || baseline.$sourceCaps[path] > cap)
            failures.push({
              metric: "source:" + path,
              reason: "baseline source cap relaxed in UI migration",
            });
    }
    for (const [path, storedCap] of Object.entries(before.$sourceCaps)) {
      const cap =
        before.$mainLineCounting !== mainLineCounting && mainSource(path)
          ? (measuredBase.sourceLines[path] ?? 0)
          : storedCap;
      // 已退役且上限归零的路径可移出清单，恢复时仍受默认的 800 行上限约束。
      if (
        storedCap === 0 &&
        !(path in measuredBase.sourceLines) &&
        !(path in report.sourceLines) &&
        !(path in baseline.$sourceCaps)
      )
        continue;
      if (
        !(path in baseline.$sourceCaps) ||
        Math.max(800, baseline.$sourceCaps[path]) > Math.max(800, cap)
      )
        failures.push({
          metric: `source:${path}`,
          baseline: Math.max(800, cap),
          current: baseline.$sourceCaps[path],
          reason: "baseline source cap relaxed against base",
        });
    }
    for (const [path, cap] of Object.entries(baseline.$sourceCaps))
      if (!(path in before.$sourceCaps) && cap > 800)
        failures.push({
          metric: `source:${path}`,
          baseline: 800,
          current: cap,
          reason: "baseline added oversized source against base",
        });
  }
  const regressions = failures.filter(
    (failure) =>
      (!metric || failure.metric === metric) &&
      !failure.reason?.includes("relaxed") &&
      Number.isFinite(failure.current),
  );
  const before = !write && base && baseline && regressions.length ? measuredBase : null;
  const inherited = before ? regressions.filter((failure) => inheritedFrom(failure, before)) : [];
  inherited.forEach((failure) =>
    console.warn(
      JSON.stringify({
        ...failure,
        inherited: `base ${base} already exceeds the reviewed baseline`,
      }),
    ),
  );
  const signals = failures.filter(
    (failure) => (!metric || failure.metric === metric) && scaleSignal(failure),
  );
  signals.forEach((finding) => console.warn(JSON.stringify({ ...finding, severity: "signal" })));
  const rejected = failures.filter(
    (failure) =>
      (!metric || failure.metric === metric) &&
      !scaleSignal(failure) &&
      !allowed.has(failure.metric),
  );
  if (rejected.length) {
    rejected.forEach((failure) => console.error(JSON.stringify(failure)));
    process.exitCode = 1;
    return;
  }
  if (write) {
    const next = baselineFrom(report, baseline);
    await writeFile(path, JSON.stringify(next, null, 2) + "\n");
  }
  console.log(
    JSON.stringify({
      passed: true,
      written: write,
      signals,
      rebaselinedFrom: rebaselined ? baseline.$rebaseline : null,
      allowedRegressions: failures.filter((failure) => allowed.has(failure.metric)),
      inheritedRegressions: inherited,
      metrics: metric ? { [metric]: report.metrics[metric] } : report.metrics,
      mainBusinessSources: report.mainBusinessSources,
      mainNativeSources: report.mainNativeSources,
    }),
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
