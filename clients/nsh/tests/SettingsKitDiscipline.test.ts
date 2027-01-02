import { readdir, readFile, stat } from "fs/promises";

export const MAX_SETTINGS_KIT_PROPS = 8;

const SCAN_DIRS = [
  "components/settings-kit",
  "features/settings",
  "features/tasks",
] as const;

const UNIFIED_SETTINGS_BUTTON_FILES = new Set([
  "features/settings/NativeSettingsWindow.tsx",
  "features/settings/pages/GeneralAndAppearancePages.tsx",
  "features/settings/pages/UsageAndHooksPages.tsx",
  "features/settings/pages/UsageChart.tsx",
  "features/settings/pages/CloudAndTrajectoryPages.tsx",
  "features/settings/pages/ModelsAndWorktreePages.tsx",
  "features/settings/pages/ModelsWorkbench.tsx",
  "features/settings/pages/ProviderCard.tsx",
  "features/settings/pages/ProviderConnectionEditor.tsx",
  "features/settings/pages/ModelRow.tsx",
  "features/settings/pages/ChatGPTSubscriptionSection.tsx",
  "features/settings/pages/BrowserSessionPluginsPages.tsx",
  "features/settings/pages/DiagnosticsAndSnapshotsPages.tsx",
  "features/settings/pages/MobileAndLabsPages.tsx",
  "features/settings/pages/slice5aSupport.tsx",
]);

const ALLOWED_SETTINGS_BUTTON_VARIANTS = new Set([
  "default",
  "outline",
  "ghost",
  "destructive",
]);

const ALLOWED_SETTINGS_BUTTON_SIZES = new Set(["sm", "md"]);

const HEX_COLOR_RE = /#[0-9a-fA-F]{3,8}\b/g;
const FUNC_COLOR_RE = /\b(?:rgba?|hsla?)\s*\(/g;

// 必须全部来自钉定版 nsh-longbridge 的官方原子交互控件清单。
const OFFICIAL_ATOMIC_CONTROLS = new Set([
  "Alert",
  "AlertAction",
  "AlertDescription",
  "AlertDialog",
  "AlertDialogAction",
  "AlertDialogCancel",
  "AlertDialogContent",
  "AlertDialogDescription",
  "AlertDialogFooter",
  "AlertDialogHeader",
  "AlertDialogTitle",
  "AlertTitle",
  "Badge",
  "Button",
  "Card",
  "CardContent",
  "Checkbox",
  "Combobox",
  "DescriptionDetails",
  "DescriptionItem",
  "DescriptionList",
  "DescriptionTerm",
  "Dialog",
  "DialogContent",
  "DialogDescription",
  "DialogFooter",
  "DialogHeader",
  "DialogTitle",
  "DropdownMenu",
  "Empty",
  "EmptyContent",
  "EmptyDescription",
  "EmptyHeader",
  "EmptyMedia",
  "EmptyTitle",
  "Field",
  "FieldDescription",
  "FieldLabel",
  "Input",
  "Item",
  "RadioGroup",
  "ScrollArea",
  "Select",
  "Separator",
  "Sheet",
  "SheetContent",
  "SheetDescription",
  "SheetFooter",
  "SheetHeader",
  "SheetTitle",
  "Slider",
  "Spinner",
  "Switch",
  "Tabs",
  "TabsContent",
  "TabsList",
  "TabsTrigger",
  "Textarea",
  "Toaster",
  "ToggleGroup",
  "ToggleGroupItem",
  "Tooltip",
]);

interface TsNode {
  kind: number;
  text?: string;
  parent?: TsNode;
  modifiers?: readonly TsNode[];
  name?: TsNode;
  tagName?: TsNode;
  expression?: TsNode;
  attributes?: { properties?: readonly TsNode[] };
  parameters?: readonly TsNode[];
  declarationList?: { declarations: readonly TsNode[] };
  initializer?: TsNode;
  moduleSpecifier?: TsNode;
  propertyName?: TsNode;
  importClause?: {
    isTypeOnly?: boolean;
    name?: TsNode;
    namedBindings?: {
      kind: number;
      elements?: readonly TsImportSpecifier[];
      name?: TsNode;
    };
  };
  exportClause?: {
    elements?: readonly TsImportSpecifier[];
  };
  isTypeOnly?: boolean;
  type?: TsNode;
  getText?: (sf?: TsSourceFile) => string;
  getSourceFile?: () => TsSourceFile;
}

interface TsImportSpecifier extends TsNode {
  isTypeOnly?: boolean;
  name: TsNode;
  propertyName?: TsNode;
}

interface TsSourceFile extends TsNode {
  fileName: string;
  statements: readonly TsNode[];
}

interface TsSymbol {
  name: string;
  flags: number;
  declarations?: readonly TsNode[];
  valueDeclaration?: TsNode;
}

interface TsType {
  getProperties(): readonly TsSymbol[];
}

interface TsTypeChecker {
  getSymbolAtLocation(node: TsNode): TsSymbol | undefined;
  getAliasedSymbol(symbol: TsSymbol): TsSymbol;
  getTypeAtLocation(node: TsNode): TsType;
  getTypeFromTypeNode(node: TsNode): TsType;
  getPropertiesOfType(type: TsType): readonly TsSymbol[];
}

interface TsCompilerHost {
  fileExists(fileName: string): boolean;
  readFile(fileName: string): string | undefined;
  getSourceFile(fileName: string, languageVersion: number): TsSourceFile | undefined;
  getDefaultLibFileName(options: Record<string, unknown>): string;
  writeFile(): void;
  getCurrentDirectory(): string;
  getCanonicalFileName(fileName: string): string;
  useCaseSensitiveFileNames(): boolean;
  getNewLine(): string;
  directoryExists?(directoryName: string): boolean;
  getDirectories?(path: string): string[];
}

interface TsProgram {
  getSourceFile(fileName: string): TsSourceFile | undefined;
  getTypeChecker(): TsTypeChecker;
}

interface TsApi {
  version: string;
  ScriptTarget: { Latest: number; ES2023: number };
  ScriptKind: { TS: number; TSX: number };
  ModuleKind: { ESNext: number };
  ModuleResolutionKind: { Bundler: number };
  JsxEmit: { Preserve: number };
  SymbolFlags: { Alias: number };
  SyntaxKind: Record<string, number>;
  createSourceFile(
    fileName: string,
    sourceText: string,
    languageVersion: number,
    setParentNodes?: boolean,
    scriptKind?: number,
  ): TsSourceFile;
  createCompilerHost(options: Record<string, unknown>): TsCompilerHost;
  createProgram(
    rootNames: readonly string[],
    options: Record<string, unknown>,
    host?: TsCompilerHost,
  ): TsProgram;
  forEachChild<T>(node: TsNode, cbNode: (node: TsNode) => T | undefined): T | undefined;
}

let cachedTs: TsApi | null = null;

async function pathExists(target: string): Promise<boolean> {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

async function loadTypeScriptApi(): Promise<TsApi> {
  if (cachedTs) return cachedTs;
  const moduleSpecifier = ["node", "module"].join(":");
  const nodeMod = (await import(moduleSpecifier)) as {
    createRequire: (filename: string) => (id: string) => unknown;
  };
  const pathSpecifier = ["node", "path"].join(":");
  const nodePath = (await import(pathSpecifier)) as {
    resolve: (...parts: string[]) => string;
  };
  const loaded = nodeMod.createRequire(nodePath.resolve("package.json"))("typescript") as TsApi;
  if (typeof loaded.createSourceFile === "function" && typeof loaded.createProgram === "function") {
    cachedTs = loaded;
    return loaded;
  }
  throw new Error(
    "Unable to load TypeScript compiler API for AST/TypeChecker discipline checks.",
  );
}

function hasExportModifier(ts: TsApi, node: TsNode): boolean {
  return Boolean(
    node.modifiers?.some((mod) => mod.kind === ts.SyntaxKind.ExportKeyword),
  );
}

function nodeText(sf: TsSourceFile, node: TsNode | undefined): string {
  if (!node) return "";
  if (typeof node.text === "string") return node.text;
  if (typeof node.getText === "function") return node.getText(sf);
  return "";
}

function walkAst(ts: TsApi, root: TsNode, visit: (node: TsNode) => void): void {
  const step = (node: TsNode) => {
    visit(node);
    ts.forEachChild(node, step);
  };
  step(root);
}

function createProgramWithFiles(
  ts: TsApi,
  rootFiles: readonly string[],
  virtualFiles?: ReadonlyMap<string, string>,
  baseDir?: string,
): TsProgram {
  const compilerOptions: Record<string, unknown> = {
    target: ts.ScriptTarget.ES2023,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    jsx: ts.JsxEmit.Preserve,
    strict: true,
    noEmit: true,
    allowImportingTsExtensions: true,
    skipLibCheck: true,
    ...(baseDir
      ? {
          baseUrl: baseDir,
          paths: {
            nsh: [`${baseDir}/.nsh/types/nsh/index.d.ts`],
            "nsh/*": [`${baseDir}/.nsh/types/nsh/*.d.ts`],
            "*": [`${baseDir}/.nsh/types/*.d.ts`],
          },
        }
      : {}),
  };

  const baseHost = ts.createCompilerHost(compilerOptions);
  if (!virtualFiles || virtualFiles.size === 0) {
    return ts.createProgram(rootFiles, compilerOptions, baseHost);
  }

  const virtualSourceCache = new Map<string, TsSourceFile>();
  const virtualDirs = new Set<string>();
  for (const fileName of virtualFiles.keys()) {
    let idx = fileName.lastIndexOf("/");
    while (idx > 0) {
      virtualDirs.add(fileName.slice(0, idx));
      idx = fileName.lastIndexOf("/", idx - 1);
    }
    if (fileName.startsWith("/")) virtualDirs.add("/");
  }
  const customHost: TsCompilerHost = {
    ...baseHost,
    directoryExists(dirName: string): boolean {
      const normalized = dirName.endsWith("/") && dirName.length > 1 ? dirName.slice(0, -1) : dirName;
      return virtualDirs.has(normalized) || (baseHost.directoryExists?.(dirName) ?? false);
    },
    fileExists(fileName: string): boolean {
      return virtualFiles.has(fileName) || baseHost.fileExists(fileName);
    },
    readFile(fileName: string): string | undefined {
      return virtualFiles.has(fileName) ? virtualFiles.get(fileName) : baseHost.readFile(fileName);
    },
    getSourceFile(fileName: string, languageVersion: number): TsSourceFile | undefined {
      if (virtualFiles.has(fileName)) {
        const cached = virtualSourceCache.get(fileName);
        if (cached) return cached;
        const kind = fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
        const sf = ts.createSourceFile(fileName, virtualFiles.get(fileName)!, languageVersion, true, kind);
        virtualSourceCache.set(fileName, sf);
        return sf;
      }
      return baseHost.getSourceFile(fileName, languageVersion);
    },
  };
  return ts.createProgram(rootFiles, compilerOptions, customHost);
}

/**
 * 解析任意 JSX 标签符号的真实来源模块与原始导出名（支持 `import { View as Box } from "nsh"` 与 `import * as N from "nsh"; <N.View />`）。
 */
function resolveTagImportOrigin(
  ts: TsApi,
  checker: TsTypeChecker,
  sf: TsSourceFile,
  tagName: TsNode,
): { originalName: string; moduleSpecifier: string | null } {
  const sk = ts.SyntaxKind;

  // 处理命名空间属性访问，例如 `<Nsh.View />`
  if (tagName.kind === sk.PropertyAccessExpression && tagName.expression && tagName.name) {
    const memberName = nodeText(sf, tagName.name);
    const leftSym = checker.getSymbolAtLocation(tagName.expression);
    for (const decl of leftSym?.declarations ?? []) {
      if (decl.kind === sk.NamespaceImport) {
        const importDecl = decl.parent?.parent;
        if (importDecl?.kind === sk.ImportDeclaration) {
          return {
            originalName: memberName,
            moduleSpecifier: nodeText(importDecl.getSourceFile?.() ?? sf, importDecl.moduleSpecifier),
          };
        }
      }
    }
    return { originalName: memberName, moduleSpecifier: null };
  }

  const rawName = nodeText(sf, tagName);
  const sym = checker.getSymbolAtLocation(tagName);
  if (!sym) return { originalName: rawName, moduleSpecifier: null };

  for (const decl of sym.declarations ?? []) {
    if (decl.kind === sk.ImportSpecifier) {
      const importDecl = decl.parent?.parent?.parent;
      const specSf = decl.getSourceFile?.() ?? sf;
      const originalName = nodeText(specSf, decl.propertyName ?? decl.name);
      const moduleSpecifier =
        importDecl?.kind === sk.ImportDeclaration
          ? nodeText(importDecl.getSourceFile?.() ?? sf, importDecl.moduleSpecifier)
          : null;
      return { originalName, moduleSpecifier };
    }
    if (decl.kind === sk.ImportClause) {
      const importDecl = decl.parent;
      const moduleSpecifier =
        importDecl?.kind === sk.ImportDeclaration
          ? nodeText(importDecl.getSourceFile?.() ?? sf, importDecl.moduleSpecifier)
          : null;
      return { originalName: rawName, moduleSpecifier };
    }
  }

  // 追随别名符号至目标声明文件
  if ((sym.flags & ts.SymbolFlags.Alias) !== 0) {
    try {
      const target = checker.getAliasedSymbol(sym);
      const declSf = target.declarations?.[0]?.getSourceFile?.();
      return {
        originalName: target.name || rawName,
        moduleSpecifier: declSf?.fileName ?? null,
      };
    } catch {
      // 未解析到声明文件时保留原名
    }
  }
  return { originalName: sym.name || rawName, moduleSpecifier: null };
}

/**
 * AST 检查 1：扫描所有字符串与模板字面量节点（自动忽略注释），零容忍硬编码颜色字面量。
 */
export function checkNoLiteralColorsInSourceFile(ts: TsApi, sf: TsSourceFile, label: string): string[] {
  const violations: string[] = [];
  const sk = ts.SyntaxKind;
  const literalKinds = new Set([
    sk.StringLiteral,
    sk.NoSubstitutionTemplateLiteral,
    sk.TemplateHead,
    sk.TemplateMiddle,
    sk.TemplateTail,
  ]);
  walkAst(ts, sf, (node) => {
    if (!literalKinds.has(node.kind)) return;
    const text = typeof node.text === "string" ? node.text : "";
    if (!text) return;
    const hex = text.match(HEX_COLOR_RE);
    if (hex) {
      violations.push(`${label}: hex color literal ${hex.join(", ")}`);
    }
    const func = text.match(FUNC_COLOR_RE);
    if (func) {
      violations.push(`${label}: functional color literal ${func.join(", ")}`);
    }
  });
  return violations;
}

/**
 * AST + TypeChecker 检查 2：通过符号解析识别 `View`（含别名导入 `View as Box` / 命名空间 `Nsh.View`），
 * 同时检查直接 JSX 属性与 spread 属性（`<View {...{ onPress }} />` / `<View {...handlers} />`），严禁伪交互控件。
 */
export function checkClickableViewsWithChecker(
  ts: TsApi,
  checker: TsTypeChecker,
  sf: TsSourceFile,
  label: string,
): string[] {
  const violations: string[] = [];
  const sk = ts.SyntaxKind;
  walkAst(ts, sf, (node) => {
    if (node.kind !== sk.JsxOpeningElement && node.kind !== sk.JsxSelfClosingElement) return;
    if (!node.tagName) return;
    const origin = resolveTagImportOrigin(ts, checker, sf, node.tagName);
    const isNshView =
      origin.originalName === "View" &&
      (origin.moduleSpecifier === null ||
        origin.moduleSpecifier === "nsh" ||
        origin.moduleSpecifier.endsWith("/nsh/index.d.ts"));
    if (!isNshView) return;

    const tagDisplay = nodeText(sf, node.tagName);
    const attrs = node.attributes?.properties ?? [];
    for (const attr of attrs) {
      if (attr.kind === sk.JsxAttribute) {
        const attrName = nodeText(sf, attr.name);
        if (attrName === "onPress" || attrName === "onClick") {
          violations.push(
            `${label}: hand-rolled clickable <${tagDisplay} ${attrName}=...> (resolved to nsh View)`,
          );
        }
      } else if (attr.kind === sk.JsxSpreadAttribute && attr.expression) {
        const spreadType = checker.getTypeAtLocation(attr.expression);
        const spreadProps = checker.getPropertiesOfType(spreadType);
        const forbidden = spreadProps
          .map((prop) => prop.name)
          .filter((name) => name === "onPress" || name === "onClick");
        if (forbidden.length > 0) {
          violations.push(
            `${label}: hand-rolled clickable <${tagDisplay} {...}> spreads forbidden handler(s): ${forbidden.join(", ")}`,
          );
        }
      }
    }
  });
  return violations;
}

/**
 * AST + TypeChecker 检查 3：验证所有交互原子 UI 控件必须来自钉定版 nsh-longbridge，
 * 拦截具名/别名/命名空间导入，并严格核对本地钉定 `.nsh/types/nsh-longbridge.d.ts` 导出集。
 */
export function checkAtomicControlImportsWithChecker(
  ts: TsApi,
  checker: TsTypeChecker,
  sf: TsSourceFile,
  label: string,
  longbridgeExports: ReadonlySet<string>,
): string[] {
  const violations: string[] = [];
  const sk = ts.SyntaxKind;

  for (const stmt of sf.statements) {
    if (stmt.kind !== sk.ImportDeclaration) continue;
    const specifier = nodeText(sf, stmt.moduleSpecifier);
    const clause = stmt.importClause;
    if (!clause || clause.isTypeOnly) continue;

    const named = clause.namedBindings?.elements ?? [];
    for (const el of named) {
      if (el.isTypeOnly) continue;
      const importedName = nodeText(sf, el.propertyName ?? el.name);
      const localName = nodeText(sf, el.name);
      if (specifier === "nsh-longbridge") {
        if (!longbridgeExports.has(importedName)) {
          violations.push(
            `${label}: symbol "${importedName}" imported from nsh-longbridge is missing in pinned .nsh/types/nsh-longbridge.d.ts`,
          );
        }
        continue;
      }
      if (OFFICIAL_ATOMIC_CONTROLS.has(importedName) || OFFICIAL_ATOMIC_CONTROLS.has(localName)) {
        violations.push(
          `${label}: atomic UI control "${importedName}" (as "${localName}") must be imported from "nsh-longbridge", not "${specifier}"`,
        );
      }
    }
    if (clause.name) {
      const defName = nodeText(sf, clause.name);
      if (specifier !== "nsh-longbridge" && OFFICIAL_ATOMIC_CONTROLS.has(defName)) {
        violations.push(
          `${label}: atomic UI control "${defName}" must be imported from "nsh-longbridge", not "${specifier}"`,
        );
      }
    }
  }

  // 同时校验命名空间导入的 JSX 标签（例如 `import * as Base from "nsh/base"; <Base.Button />`）。
  walkAst(ts, sf, (node) => {
    if (node.kind !== sk.JsxOpeningElement && node.kind !== sk.JsxSelfClosingElement) return;
    if (!node.tagName || node.tagName.kind !== sk.PropertyAccessExpression) return;
    const origin = resolveTagImportOrigin(ts, checker, sf, node.tagName);
    if (
      origin.moduleSpecifier &&
      origin.moduleSpecifier !== "nsh-longbridge" &&
      OFFICIAL_ATOMIC_CONTROLS.has(origin.originalName)
    ) {
      violations.push(
        `${label}: namespace JSX control <${nodeText(sf, node.tagName)}> must come from "nsh-longbridge", not "${origin.moduleSpecifier}"`,
      );
    }
  });

  return violations;
}

function extractSpecSections(specContent: string): Map<string, string> {
  const sections = new Map<string, string>();
  const lines = specContent.split(/\r?\n/);
  let current: string | null = null;
  let buffer: string[] = [];
  for (const line of lines) {
    const heading = /^##\s+([A-Z][A-Za-z0-9_]*)\s*$/.exec(line);
    if (heading) {
      if (current) sections.set(current, buffer.join("\n"));
      current = heading[1];
      buffer = [];
    } else if (current) {
      buffer.push(line);
    }
  }
  if (current) sections.set(current, buffer.join("\n"));
  return sections;
}

/**
 * 从 SPEC.md 对应组件章节的 Markdown 表格中提取全部声明的 prop 名称（用于双向对齐校验）。
 */
function extractSpecTableProps(sectionBody: string): Set<string> {
  const props = new Set<string>();
  for (const line of sectionBody.split(/\r?\n/)) {
    const match = /^\|\s*`([A-Za-z_$][\w$]*)`\s*\|/.exec(line.trim());
    if (match) props.add(match[1]);
  }
  return props;
}

function getResolvedPropNames(
  checker: TsTypeChecker,
  typeOrDeclNode: TsNode | undefined,
  isTypeNode: boolean,
): Set<string> {
  const names = new Set<string>();
  if (!typeOrDeclNode) return names;
  const resolvedType = isTypeNode
    ? checker.getTypeFromTypeNode(typeOrDeclNode)
    : checker.getTypeAtLocation(typeOrDeclNode);
  for (const prop of checker.getPropertiesOfType(resolvedType)) {
    names.add(prop.name);
  }
  return names;
}

/**
 * AST + TypeChecker 检查 4：
 * - 用 `checker.getPropertiesOfType(...)` 真正解析跨文件 `import { Base as B } ... extends B`、交叉类型、别名与泛型 Props，强制 `<= 8` props；
 * - 与 SPEC.md 章节及表格字段执行双向 1:1 校验（缺文档失败、残留废弃 prop 亦失败）；
 * - 与 barrel `index.ts` 执行双向 1:1 导出校验。
 */
export function checkSettingsKitWithChecker(
  ts: TsApi,
  program: TsProgram,
  kitFiles: ReadonlyArray<{ absPath: string; label: string }>,
  specContent: string,
  barrelAbsPath?: string,
): { exportedComponents: string[]; violations: string[] } {
  const checker = program.getTypeChecker();
  const specSections = extractSpecSections(specContent);
  const sk = ts.SyntaxKind;

  const exportedComponents: string[] = [];
  const violations: string[] = [];

  for (const { absPath, label } of kitFiles) {
    const sf = program.getSourceFile(absPath);
    if (!sf) {
      violations.push(`${label}: failed to load source file into TypeScript Program`);
      continue;
    }

    // 1. 校验所有以 Props 结尾的 interface / type 声明（通过 TypeChecker 解析完整继承与交叉属性）。
    for (const stmt of sf.statements) {
      if (stmt.kind === sk.InterfaceDeclaration && stmt.name) {
        const name = nodeText(sf, stmt.name);
        if (!name.endsWith("Props")) continue;
        const propNames = getResolvedPropNames(checker, stmt, false);
        if (propNames.size > MAX_SETTINGS_KIT_PROPS) {
          violations.push(
            `${label}: ${name} resolves to ${propNames.size} props (${Array.from(propNames).join(", ")}; max ${MAX_SETTINGS_KIT_PROPS})`,
          );
        }
      } else if (stmt.kind === sk.TypeAliasDeclaration && stmt.name && stmt.type) {
        const name = nodeText(sf, stmt.name);
        if (!name.endsWith("Props")) continue;
        const propNames = getResolvedPropNames(checker, stmt.type, true);
        if (propNames.size > MAX_SETTINGS_KIT_PROPS) {
          violations.push(
            `${label}: ${name} resolves to ${propNames.size} props (${Array.from(propNames).join(", ")}; max ${MAX_SETTINGS_KIT_PROPS})`,
          );
        }
      }
    }

    // 2. 校验每个导出组件的真实参数 Props 类型与 SPEC.md 双向一致性。
    for (const stmt of sf.statements) {
      if (!hasExportModifier(ts, stmt)) continue;

      const checkComponent = (compName: string, firstParam: TsNode | undefined) => {
        if (!/^[A-Z][A-Za-z0-9_]*$/.test(compName)) return;
        exportedComponents.push(compName);
        const propNames = firstParam?.type
          ? getResolvedPropNames(checker, firstParam.type, true)
          : firstParam
            ? getResolvedPropNames(checker, firstParam, false)
            : new Set<string>();
        if (propNames.size > MAX_SETTINGS_KIT_PROPS) {
          violations.push(
            `${label}: component ${compName} accepts ${propNames.size} props (${Array.from(propNames).join(", ")}; max ${MAX_SETTINGS_KIT_PROPS})`,
          );
        }
        const specBody = specSections.get(compName);
        if (specBody === undefined) {
          violations.push(`${label}: missing "## ${compName}" section in SPEC.md`);
        } else {
          const specProps = extractSpecTableProps(specBody);
          for (const propName of propNames) {
            if (!specProps.has(propName)) {
              violations.push(
                `${label}: SPEC.md "## ${compName}" table is missing prop \`${propName}\``,
              );
            }
          }
          for (const docProp of specProps) {
            if (!propNames.has(docProp)) {
              violations.push(
                `SPEC.md "## ${compName}": stale/extra prop \`${docProp}\` does not exist on component ${compName}`,
              );
            }
          }
        }
      };

      if (stmt.kind === sk.FunctionDeclaration && stmt.name) {
        checkComponent(nodeText(sf, stmt.name), stmt.parameters?.[0]);
      } else if (stmt.kind === sk.VariableStatement && stmt.declarationList) {
        for (const decl of stmt.declarationList.declarations) {
          const init = decl.initializer;
          if (init && (init.kind === sk.ArrowFunction || init.kind === sk.FunctionExpression)) {
            checkComponent(nodeText(sf, decl.name), init.parameters?.[0]);
          }
        }
      }
    }
  }

  // 3. 核对 SPEC.md 不含已删除/不存在的幽灵组件章节。
  const exportedSet = new Set(exportedComponents);
  for (const specComp of specSections.keys()) {
    if (!exportedSet.has(specComp)) {
      violations.push(`SPEC.md: section "## ${specComp}" has no matching exported component`);
    }
  }

  // 4. 双向校验 barrel index.ts 与导出组件集合 1:1 匹配。
  if (barrelAbsPath) {
    const barrelSf = program.getSourceFile(barrelAbsPath);
    if (!barrelSf) {
      violations.push("components/settings-kit/index.ts: failed to load barrel into Program");
    } else {
      const barrelExports = new Set<string>();
      for (const stmt of barrelSf.statements) {
        if (stmt.kind !== sk.ExportDeclaration || stmt.isTypeOnly) continue;
        for (const el of stmt.exportClause?.elements ?? []) {
          if (el.isTypeOnly) continue;
          const exportedName = nodeText(barrelSf, el.name);
          if (/^[A-Z]/.test(exportedName)) barrelExports.add(exportedName);
        }
      }
      for (const comp of exportedComponents) {
        if (!barrelExports.has(comp)) {
          violations.push(`components/settings-kit/index.ts: missing barrel export for ${comp}`);
        }
      }
      for (const extra of barrelExports) {
        if (!exportedSet.has(extra)) {
          violations.push(`components/settings-kit/index.ts: unexpected component barrel export ${extra}`);
        }
      }
    }
  }

  return { exportedComponents, violations };
}

/**
 * 诚实加载钉定 `.nsh/types/nsh-longbridge.d.ts` 导出集：缺失时直接失败，绝不跳过并谎称已验证。
 */
export async function loadPinnedLongbridgeExportsOrThrow(
  ts: TsApi,
  dtsPath = ".nsh/types/nsh-longbridge.d.ts",
): Promise<Set<string>> {
  if (!(await pathExists(dtsPath))) {
    throw new Error(
      `Missing pinned declaration file "${dtsPath}" — cannot verify nsh-longbridge exports (run "scripts/nsh.sh check ." first).`,
    );
  }
  const content = await readFile(dtsPath, "utf8");
  const sf = ts.createSourceFile(dtsPath, content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const exports = new Set<string>();
  const sk = ts.SyntaxKind;
  for (const stmt of sf.statements) {
    if (!hasExportModifier(ts, stmt)) continue;
    if (
      (stmt.kind === sk.FunctionDeclaration ||
        stmt.kind === sk.ClassDeclaration ||
        stmt.kind === sk.InterfaceDeclaration ||
        stmt.kind === sk.TypeAliasDeclaration) &&
      stmt.name
    ) {
      exports.add(nodeText(sf, stmt.name));
    } else if (stmt.kind === sk.VariableStatement && stmt.declarationList) {
      for (const decl of stmt.declarationList.declarations) {
        const name = nodeText(sf, decl.name);
        if (name) exports.add(name);
      }
    }
  }
  if (exports.size === 0) {
    throw new Error(`Pinned declaration file "${dtsPath}" yielded 0 exports.`);
  }
  return exports;
}

async function collectTsFiles(dir: string): Promise<string[]> {
  if (!(await pathExists(dir))) return [];
  const entries = await readdir(dir, { withFileTypes: true });
  const results: string[] = [];
  for (const entry of entries) {
    const full = `${dir}/${entry.name}`;
    if (entry.isDirectory()) {
      results.push(...(await collectTsFiles(full)));
    } else if (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) {
      results.push(full);
    }
  }
  return results.sort();
}

/**
 * 反向 TypeChecker 自检：验证所有绕过形态（别名导入 View、JSX spread onPress、跨文件别名继承 > 8 props、
 * SPEC 残留旧 prop、缺失 d.ts、别名原子控件导入与辅助模块字面量色值）均会被可靠拦截。
 */
export async function runNegativeTypeCheckerSelfTests(ts: TsApi): Promise<void> {
  const assertRejectsWith = (label: string, violations: string[], expected: RegExp) => {
    if (violations.length === 0) {
      throw new Error(`Negative TypeChecker self-test failed (expected violation): ${label}`);
    }
    if (!violations.some((msg) => expected.test(msg))) {
      throw new Error(
        `Negative TypeChecker self-test failed (${label}): expected diagnostic matching ${expected}, got: ${violations.join(" | ")}`,
      );
    }
  };
  const assertAllows = (label: string, violations: string[]) => {
    if (violations.length > 0) {
      throw new Error(
        `Negative TypeChecker self-test false positive (${label}): ${violations.join("; ")}`,
      );
    }
  };

  const vDir = "/__virtual_discipline__";
  const nshStub = `${vDir}/nsh.d.ts`;
  const virtualBase = new Map<string, string>([
    [
      nshStub,
      `declare module "nsh" { export function View(props: Record<string, unknown>): unknown; }
declare module "nsh/base" { export function Button(props: Record<string, unknown>): unknown; }
declare module "nsh-longbridge" { export function Button(props: Record<string, unknown>): unknown; }`,
    ],
  ]);

  const runVirtual = (files: Record<string, string>) => {
    const map = new Map(virtualBase);
    const roots: string[] = [nshStub];
    for (const [rel, src] of Object.entries(files)) {
      const abs = `${vDir}/${rel}`;
      map.set(abs, src);
      roots.push(abs);
    }
    const program = createProgramWithFiles(ts, roots, map);
    return { program, checker: program.getTypeChecker(), pathOf: (rel: string) => `${vDir}/${rel}` };
  };

  // 1. 绕过向量 A：import { View as Box } from "nsh" 后使用 <Box onPress={fn} /> 必须被拦！
  {
    const { program, checker, pathOf } = runVirtual({
      "AliasedView.tsx": `
        import { View as Box } from "nsh";
        export const Bad = () => <Box onPress={() => {}} />;
      `,
    });
    const sf = program.getSourceFile(pathOf("AliasedView.tsx"))!;
    assertRejectsWith(
      "aliased View as Box onPress",
      checkClickableViewsWithChecker(ts, checker, sf, "AliasedView.tsx"),
      /<Box onPress=\.\.\.> \(resolved to nsh View\)/,
    );
  }

  // 2. 绕过向量 B：JSX spread props 含 onPress（内联对象与变量引用均须拦截）！
  {
    const { program, checker, pathOf } = runVirtual({
      "SpreadInline.tsx": `
        import { View } from "nsh";
        export const BadInline = () => <View {...{ onPress: () => {} }} />;
      `,
      "SpreadVar.tsx": `
        import { View } from "nsh";
        const handlers = { onPress: () => {} };
        export const BadVar = () => <View {...handlers} />;
      `,
      "CleanView.tsx": `
        import { View } from "nsh";
        import { Button } from "nsh-longbridge";
        const styleProps = { testID: "ok" };
        export const Ok = () => <View {...styleProps}><Button onPress={() => {}}>Go</Button></View>;
      `,
    });
    assertRejectsWith(
      "inline JSX spread onPress",
      checkClickableViewsWithChecker(
        ts,
        checker,
        program.getSourceFile(pathOf("SpreadInline.tsx"))!,
        "SpreadInline.tsx",
      ),
      /spreads forbidden handler\(s\): onPress/,
    );
    assertRejectsWith(
      "variable JSX spread onPress",
      checkClickableViewsWithChecker(
        ts,
        checker,
        program.getSourceFile(pathOf("SpreadVar.tsx"))!,
        "SpreadVar.tsx",
      ),
      /spreads forbidden handler\(s\): onPress/,
    );
    assertAllows(
      "clean View + nsh-longbridge Button",
      checkClickableViewsWithChecker(
        ts,
        checker,
        program.getSourceFile(pathOf("CleanView.tsx"))!,
        "CleanView.tsx",
      ),
    );
  }

  // 3. 绕过向量 C：跨文件以别名导入 8 字段 Base（import { EightBase as B }）再 extends B 增 1 字段 -> 精确断言 9 props 超限（且无无关报错），
  //    并配对 7 + 1 = 8 字段导入基类合法对照！
  {
    const { program, pathOf } = runVirtual({
      "Base.ts": `
        export interface EightBase {
          p1: string; p2: string; p3: string; p4: string;
          p5: string; p6: string; p7: string; p8: string;
        }
        export interface SevenBase {
          p1: string; p2: string; p3: string; p4: string;
          p5: string; p6: string; p7: string;
        }
      `,
      "AliasedExtends.tsx": `
        import type { EightBase as B } from "./Base";
        export interface AliasedExtendsProps extends B { extra: string; }
        export function AliasedExtends(props: AliasedExtendsProps) { return null; }
      `,
      "AliasedExtendsOk.tsx": `
        import type { SevenBase as S } from "./Base";
        export interface AliasedExtendsOkProps extends S { own: string; }
        export function AliasedExtendsOk(props: AliasedExtendsOkProps) { return null; }
      `,
    });
    const badRes = checkSettingsKitWithChecker(
      ts,
      program,
      [{ absPath: pathOf("AliasedExtends.tsx"), label: "AliasedExtends.tsx" }],
      "## AliasedExtends\n| `p1` | s |\n| `p2` | s |\n| `p3` | s |\n| `p4` | s |\n| `p5` | s |\n| `p6` | s |\n| `p7` | s |\n| `p8` | s |\n| `extra` | s |\n",
    );
    assertRejectsWith(
      "aliased imported Base extends 9 props (interface)",
      badRes.violations,
      /AliasedExtendsProps resolves to 9 props \(.*; max 8\)/,
    );
    assertRejectsWith(
      "aliased imported Base extends 9 props (component)",
      badRes.violations,
      /component AliasedExtends accepts 9 props \(.*; max 8\)/,
    );
    if (badRes.violations.some((msg) => /stale\/extra prop/.test(msg))) {
      throw new Error(
        `AliasedExtends failed due to unresolved base instead of 9-prop overflow: ${badRes.violations.join(" | ")}`,
      );
    }

    const okRes = checkSettingsKitWithChecker(
      ts,
      program,
      [{ absPath: pathOf("AliasedExtendsOk.tsx"), label: "AliasedExtendsOk.tsx" }],
      "## AliasedExtendsOk\n| `p1` | s |\n| `p2` | s |\n| `p3` | s |\n| `p4` | s |\n| `p5` | s |\n| `p6` | s |\n| `p7` | s |\n| `own` | s |\n",
    );
    assertAllows("imported SevenBase + 1 own = 8 props passes cleanly", okRes.violations);
  }

  // 4. 绕过向量 D：SPEC.md 双向精确诊断（残留旧 prop 仅报 stale/extra，缺少 title 仅报 missing prop `title`）。
  {
    const { program, pathOf } = runVirtual({
      "Bidirectional.tsx": `
        export interface BidirectionalProps { title: string; }
        export function Bidirectional(props: BidirectionalProps) { return null; }
      `,
    });
    const staleSpec = checkSettingsKitWithChecker(
      ts,
      program,
      [{ absPath: pathOf("Bidirectional.tsx"), label: "Bidirectional.tsx" }],
      "## Bidirectional\n| `title` | string |\n| `staleRemovedProp` | boolean |\n",
    );
    if (staleSpec.violations.length !== 1) {
      throw new Error(`Expected exactly 1 stale-prop violation, got: ${staleSpec.violations.join(" | ")}`);
    }
    assertRejectsWith(
      "stale extra prop in SPEC.md table",
      staleSpec.violations,
      /stale\/extra prop `staleRemovedProp`/,
    );

    const missingSpec = checkSettingsKitWithChecker(
      ts,
      program,
      [{ absPath: pathOf("Bidirectional.tsx"), label: "Bidirectional.tsx" }],
      "## Bidirectional\n| Prop | 类型 |\n| --- | --- |\n",
    );
    if (missingSpec.violations.length !== 1) {
      throw new Error(`Expected exactly 1 missing-prop violation, got: ${missingSpec.violations.join(" | ")}`);
    }
    assertRejectsWith(
      "missing prop title in SPEC.md table",
      missingSpec.violations,
      /table is missing prop `title`/,
    );

    const exactSpec = checkSettingsKitWithChecker(
      ts,
      program,
      [{ absPath: pathOf("Bidirectional.tsx"), label: "Bidirectional.tsx" }],
      "## Bidirectional\n| `title` | string |\n",
    );
    assertAllows("exact bidirectional SPEC match", exactSpec.violations);
  }

  // 5. 交叉类型 > 8 props、别名原子控件导入与颜色字面量辅助模块。
  {
    const { program, checker, pathOf } = runVirtual({
      "InterBad.tsx": `
        type A = { a: string; b: string; c: string; d: string; e: string };
        type B = { f: string; g: string; h: string };
        export type InterBadProps = A & B & { i: string };
        export const InterBad = (props: InterBadProps) => null;
      `,
      "BadAtomic.tsx": `
        import { Button as Btn } from "nsh/base";
        export const X = () => <Btn />;
      `,
      "ColorHelper.ts": `
        export const HEX = "#ff00aa";
        export const RGB = \`rgba(1, 2, 3, 0.4)\`;
      `,
    });
    const inter = checkSettingsKitWithChecker(
      ts,
      program,
      [{ absPath: pathOf("InterBad.tsx"), label: "InterBad.tsx" }],
      "## InterBad\n| `a` | s |\n| `b` | s |\n| `c` | s |\n| `d` | s |\n| `e` | s |\n| `f` | s |\n| `g` | s |\n| `h` | s |\n| `i` | s |\n",
    );
    assertRejectsWith("intersection type > 8 props", inter.violations, /InterBadProps resolves to 9 props/);
    assertRejectsWith(
      "aliased Button from nsh/base",
      checkAtomicControlImportsWithChecker(
        ts,
        checker,
        program.getSourceFile(pathOf("BadAtomic.tsx"))!,
        "BadAtomic.tsx",
        new Set(["Button"]),
      ),
      /atomic UI control "Button" \(as "Btn"\) must be imported from "nsh-longbridge"/,
    );
    assertRejectsWith(
      "color literals in helper module (hex)",
      checkNoLiteralColorsInSourceFile(
        ts,
        program.getSourceFile(pathOf("ColorHelper.ts"))!,
        "ColorHelper.ts",
      ),
      /hex color literal #ff00aa/,
    );
    assertRejectsWith(
      "color literals in helper module (rgba)",
      checkNoLiteralColorsInSourceFile(
        ts,
        program.getSourceFile(pathOf("ColorHelper.ts"))!,
        "ColorHelper.ts",
      ),
      /functional color literal rgba\(/,
    );
  }

  // 6. 缺失本地 nsh-longbridge.d.ts 时必须显式失败，绝不能静默跳过。
  let missingDtsRejected = false;
  try {
    await loadPinnedLongbridgeExportsOrThrow(ts, ".nsh/types/__nonexistent_longbridge__.d.ts");
  } catch {
    missingDtsRejected = true;
  }
  if (!missingDtsRejected) {
    throw new Error("Negative self-test failed: missing nsh-longbridge.d.ts was not rejected");
  }

  // 7. 统一设置页按钮纪律自检：拦截 SurfaceButton、size="xs" 与非 4-variant（如 secondary），放行 outline/sm。
  {
    const { program, checker, pathOf } = runVirtual({
      "BadButtons.tsx": `
        import { Button } from "nsh-longbridge";
        declare function SurfaceButton(props: Record<string, unknown>): unknown;
        export const Bad = () => (
          <>
            <SurfaceButton>Legacy</SurfaceButton>
            <Button variant="outline" size="xs">Too Small</Button>
            <Button variant="secondary" size="sm">Non-4-Variant</Button>
            <Button variant="outline" size="sm">Allowed</Button>
          </>
        );
      `,
      "GoodButtons.tsx": `
        import { Button } from "nsh-longbridge";
        export const Good = () => (
          <>
            <Button variant="default" size="sm">Primary</Button>
            <Button variant="outline" size="sm">Secondary</Button>
            <Button variant="ghost" size="sm">Quiet</Button>
            <Button variant="destructive" size="sm">Danger</Button>
          </>
        );
      `,
    });
    const badViolations = checkUnifiedSettingsButtonsWithChecker(
      ts,
      checker,
      program.getSourceFile(pathOf("BadButtons.tsx"))!,
      "BadButtons.tsx",
    );
    assertRejectsWith("raw SurfaceButton", badViolations, /raw <SurfaceButton>/);
    assertRejectsWith("size=xs Button", badViolations, /<Button size="xs">/);
    assertRejectsWith("variant=secondary Button", badViolations, /<Button variant="secondary">/);
    assertAllows(
      "clean 4-variant sm Buttons",
      checkUnifiedSettingsButtonsWithChecker(
        ts,
        checker,
        program.getSourceFile(pathOf("GoodButtons.tsx"))!,
        "GoodButtons.tsx",
      ),
    );
  }
}

function jsxStringAttributeValue(ts: TsApi, attr: TsNode): string | null {
  const init = (attr as TsNode & { initializer?: TsNode }).initializer;
  if (!init) return null;
  if (init.kind === ts.SyntaxKind.StringLiteral && typeof init.text === "string") {
    return init.text;
  }
  if (init.kind === ts.SyntaxKind.JsxExpression && init.expression) {
    if (
      (init.expression.kind === ts.SyntaxKind.StringLiteral ||
        init.expression.kind === ts.SyntaxKind.NoSubstitutionTemplateLiteral) &&
      typeof init.expression.text === "string"
    ) {
      return init.expression.text;
    }
  }
  return null;
}

/**
 * AST + TypeChecker 检查 5：统一设置页 4-variant `sm` Button 纪律。
 * - 禁止残留裸 `<SurfaceButton>`；
 * - `<Button>` 禁止使用 `size="xs"`（允许 `size="sm"` 及整行折叠头的 `size="md"`）；
 * - `<Button>` 仅允许 4-variant 语法（`default` / `outline` / `ghost` / `destructive`）；
 * - Models 页内联 `settings.models.saveProvider` 固定 `variant="outline"`（保持页面唯一主 CTA）。
 */
export function checkUnifiedSettingsButtonsWithChecker(
  ts: TsApi,
  checker: TsTypeChecker,
  sf: TsSourceFile,
  label: string,
): string[] {
  const violations: string[] = [];
  const sk = ts.SyntaxKind;
  walkAst(ts, sf, (node) => {
    if (node.kind !== sk.JsxOpeningElement && node.kind !== sk.JsxSelfClosingElement) return;
    if (!node.tagName) return;
    const origin = resolveTagImportOrigin(ts, checker, sf, node.tagName);
    const tagDisplay = nodeText(sf, node.tagName);
    if (origin.originalName === "SurfaceButton" || tagDisplay === "SurfaceButton") {
      violations.push(
        `${label}: raw <SurfaceButton> is forbidden in unified Settings pages; use 4-variant nsh-longbridge <Button size="sm">`,
      );
      return;
    }
    const isLongbridgeButton =
      origin.originalName === "Button" &&
      (origin.moduleSpecifier === "nsh-longbridge" ||
        origin.moduleSpecifier === null ||
        origin.moduleSpecifier.endsWith("nsh-longbridge.d.ts"));
    if (!isLongbridgeButton) return;

    const attrs = node.attributes?.properties ?? [];
    let variantValue: string | null = null;
    let sizeValue: string | null = null;
    let testIdValue: string | null = null;
    let hasDynamicVariant = false;
    for (const attr of attrs) {
      if (attr.kind !== sk.JsxAttribute) continue;
      const name = nodeText(sf, attr.name);
      if (name === "variant") {
        variantValue = jsxStringAttributeValue(ts, attr);
        if (variantValue === null) hasDynamicVariant = true;
      } else if (name === "size") {
        sizeValue = jsxStringAttributeValue(ts, attr);
      } else if (name === "testID") {
        testIdValue = jsxStringAttributeValue(ts, attr);
      }
    }
    if (sizeValue && !ALLOWED_SETTINGS_BUTTON_SIZES.has(sizeValue)) {
      violations.push(
        `${label}: <Button size="${sizeValue}"> is forbidden in unified Settings pages (use size="sm")`,
      );
    }
    if (variantValue && !ALLOWED_SETTINGS_BUTTON_VARIANTS.has(variantValue)) {
      violations.push(
        `${label}: <Button variant="${variantValue}"> violates 4-variant Settings grammar (allowed: default, outline, ghost, destructive)`,
      );
    }
    if (testIdValue === "settings.models.saveProvider" && (variantValue !== "outline" || hasDynamicVariant)) {
      violations.push(
        `${label}: settings.models.saveProvider must use variant="outline" so Models keeps strictly 1 primary CTA`,
      );
    }
  });
  return violations;
}

/**
 * 守卫零 Card-in-Card 嵌套：禁止在 `<SettingsGroup>` 或 `<Card>` 内再次嵌套 `<Card>`。
 */
function checkNoNestedCardsInSourceFile(
  ts: TsApi,
  sf: TsSourceFile,
  fileLabel: string,
): string[] {
  const violations: string[] = [];
  const visit = (node: TsNode, insideCardContainer: string | null) => {
    let nextContainer = insideCardContainer;
    if (node.kind === ts.SyntaxKind.JsxElement) {
      const opening = (node as TsNode & { openingElement?: { tagName?: TsNode } }).openingElement;
      const tag = opening?.tagName?.getText?.(sf) ?? "";
      if (tag === "Card" && insideCardContainer) {
        violations.push(`${fileLabel}: nested <Card> inside <${insideCardContainer}> (Card-in-Card forbidden)`);
      }
      if (tag === "SettingsGroup" || tag === "Card") {
        nextContainer = tag;
      }
    } else if (node.kind === ts.SyntaxKind.JsxSelfClosingElement && node.tagName) {
      const tag = node.tagName.getText?.(sf) ?? "";
      if (tag === "Card" && insideCardContainer) {
        violations.push(`${fileLabel}: nested <Card> inside <${insideCardContainer}> (Card-in-Card forbidden)`);
      }
    }
    ts.forEachChild(node, (child: TsNode) => visit(child, nextContainer));
  };
  visit(sf, null);
  return violations;
}

export async function runSettingsKitDisciplineChecks(): Promise<{
  scannedFiles: number;
  exportedComponents: string[];
  tsVersion: string;
  verifiedLongbridgeExports: number;
}> {
  const ts = await loadTypeScriptApi();
  await runNegativeTypeCheckerSelfTests(ts);

  const specPath = "components/settings-kit/SPEC.md";
  if (!(await pathExists(specPath))) {
    throw new Error(`Missing required spec file: ${specPath}`);
  }
  const specContent = await readFile(specPath, "utf8");
  const longbridgeExports = await loadPinnedLongbridgeExportsOrThrow(ts);

  const pathSpecifier = ["node", "path"].join(":");
  const nodePath = (await import(pathSpecifier)) as {
    resolve: (...parts: string[]) => string;
  };
  const baseDir = nodePath.resolve(".");

  const collected: Array<{ dir: string; rel: string; abs: string }> = [];
  for (const dir of SCAN_DIRS) {
    const files = await collectTsFiles(dir);
    for (const rel of files) {
      collected.push({ dir, rel, abs: nodePath.resolve(rel) });
    }
  }

  const program = createProgramWithFiles(
    ts,
    collected.map((entry) => entry.abs),
    undefined,
    baseDir,
  );
  const checker = program.getTypeChecker();

  const colorViolations: string[] = [];
  const viewViolations: string[] = [];
  const importViolations: string[] = [];
  const nestedCardViolations: string[] = [];
  const buttonGrammarViolations: string[] = [];
  const kitFiles: Array<{ absPath: string; label: string }> = [];
  let barrelAbsPath: string | undefined;

  for (const entry of collected) {
    const sf = program.getSourceFile(entry.abs);
    if (!sf) {
      importViolations.push(`${entry.rel}: failed to load into TypeScript Program`);
      continue;
    }
    colorViolations.push(...checkNoLiteralColorsInSourceFile(ts, sf, entry.rel));
    viewViolations.push(...checkClickableViewsWithChecker(ts, checker, sf, entry.rel));
    importViolations.push(
      ...checkAtomicControlImportsWithChecker(ts, checker, sf, entry.rel, longbridgeExports),
    );
    nestedCardViolations.push(...checkNoNestedCardsInSourceFile(ts, sf, entry.rel));
    if (UNIFIED_SETTINGS_BUTTON_FILES.has(entry.rel)) {
      buttonGrammarViolations.push(
        ...checkUnifiedSettingsButtonsWithChecker(ts, checker, sf, entry.rel),
      );
    }
    if (entry.dir === "components/settings-kit") {
      if (entry.rel === "components/settings-kit/index.ts") {
        barrelAbsPath = entry.abs;
      } else {
        kitFiles.push({ absPath: entry.abs, label: entry.rel });
      }
    }
  }

  const kitResult = checkSettingsKitWithChecker(ts, program, kitFiles, specContent, barrelAbsPath);
  if (kitResult.exportedComponents.length < 8) {
    kitResult.violations.push(
      `Expected >= 8 exported settings-kit components, found ${kitResult.exportedComponents.length}`,
    );
  }

  // 5. Alma + Cuvii 回归防线：640px 阅读栏宽、SettingsGroup L2 卡片描边、已保存供应商禁复用 templateIcon、禁暴露 Native V1。
  const designGuardViolations: string[] = [];
  const designSource = await readFile("ui-kit/design.ts", "utf8");
  const maxWidthMatch = /export\s+const\s+SETTINGS_CONTENT_MAX_WIDTH\s*=\s*(\d+)\s*;/.exec(
    designSource,
  );
  if (!maxWidthMatch || Number(maxWidthMatch[1]) !== 640) {
    designGuardViolations.push(
      `ui-kit/design.ts: SETTINGS_CONTENT_MAX_WIDTH must be locked to 640 (found ${maxWidthMatch?.[1] ?? "missing"})`,
    );
  }
  const settingsGroupSource = await readFile("components/settings-kit/SettingsGroup.tsx", "utf8");
  if (!settingsGroupSource.includes("l2CardStyle")) {
    designGuardViolations.push(
      "components/settings-kit/SettingsGroup.tsx: must restore Alma inset-grouped card chrome via l2CardStyle",
    );
  }
  if (/borderWidth\s*:\s*0\b/.test(settingsGroupSource) || /boxShadow\s*:\s*\[\s*\]/.test(settingsGroupSource)) {
    designGuardViolations.push(
      "components/settings-kit/SettingsGroup.tsx: must not strip elevated card borderWidth or boxShadow",
    );
  }
  const providerCardSource = await readFile("features/settings/pages/ProviderCard.tsx", "utf8");
  if (/\btemplateIcon\b/.test(providerCardSource)) {
    designGuardViolations.push(
      "features/settings/pages/ProviderCard.tsx: saved provider rows must use providerBadgeIcon/providerMonogram, never templateIcon (Plus)",
    );
  }
  const chatgptSectionSource = await readFile(
    "features/settings/pages/ChatGPTSubscriptionSection.tsx",
    "utf8",
  );
  if (chatgptSectionSource.includes("Native V1")) {
    designGuardViolations.push(
      'features/settings/pages/ChatGPTSubscriptionSection.tsx: user-facing copy must not contain internal jargon "Native V1"',
    );
  }
  const providerIconsSource = await readFile(
    "features/settings/pages/providerIcons.ts",
    "utf8",
  );
  for (const [label, src] of [
    ["features/settings/pages/ChatGPTSubscriptionSection.tsx", chatgptSectionSource],
    ["features/settings/pages/ProviderCard.tsx", providerCardSource],
    ["features/settings/pages/providerIcons.ts", providerIconsSource],
  ] as const) {
    if (src.includes("data:image/png")) {
      designGuardViolations.push(
        `${label}: must use monochrome currentColor SVG icons, never base64 PNGs`,
      );
    }
  }

  const allViolations = [
    ...colorViolations,
    ...viewViolations,
    ...importViolations,
    ...nestedCardViolations,
    ...buttonGrammarViolations,
    ...kitResult.violations,
    ...designGuardViolations,
  ];
  if (allViolations.length > 0) {
    throw new Error(
      `4-Rule NSH Component Discipline (TypeScript ${ts.version} Program/TypeChecker) failed:\n- ${allViolations.join("\n- ")}`,
    );
  }
  return {
    scannedFiles: collected.length,
    exportedComponents: kitResult.exportedComponents,
    tsVersion: ts.version,
    verifiedLongbridgeExports: longbridgeExports.size,
  };
}

const runtimeProcess =
  typeof process !== "undefined"
    ? (process as unknown as { argv?: unknown; exit?: (code: number) => void })
    : undefined;
const argv1 = Array.isArray(runtimeProcess?.argv) ? String(runtimeProcess.argv[1] ?? "") : "";

if (argv1.endsWith("SettingsKitDiscipline.test.ts")) {
  runSettingsKitDisciplineChecks()
    .then(({ scannedFiles, exportedComponents, tsVersion, verifiedLongbridgeExports }) => {
      console.log(
        `✓ SettingsKitDiscipline.test.ts passed (TypeScript ${tsVersion} TypeChecker, ${scannedFiles} files scanned, ${exportedComponents.length} settings-kit components bidirectionally verified 1:1 against SPEC.md, ${verifiedLongbridgeExports} pinned nsh-longbridge exports verified, 0 color literals, 0 clickable Views, <= ${MAX_SETTINGS_KIT_PROPS} props, negative TypeChecker self-tests OK)`,
      );
    })
    .catch((error) => {
      console.error(error instanceof Error ? error.message : String(error));
      runtimeProcess?.exit?.(1);
    });
}
