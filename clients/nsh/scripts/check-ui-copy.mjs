#!/usr/bin/env node
/**
 * Deterministic, zero-compile, zero-dependency Shift-Left static gate for user-facing NSH UI copy (`check-nsh-ui-copy`).
 *
 * Scans user-facing string literals, template literal chunks, and JSX text across:
 *   - clients/nsh/shared/i18n.ts
 *   - clients/nsh/features/**\/*.{ts,tsx}
 *   - clients/nsh/app-shell/**\/*.{ts,tsx}
 *
 * Excludes test files (*.test.*, *.spec.*), comments, code identifiers, imports,
 * type declarations, debug/log calls (console.* / logger.*), wire-error equality/includes
 * comparisons, file-extension classification Sets, regex literals, non-UI JSX attributes
 * (testID/id/key/class/role/data-*), and explicit internal prompt payload framing constants.
 */

import { globSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const nshRoot = resolve(scriptDir, "..");
const repoRoot = resolve(nshRoot, "../..");

/**
 * Single-source denylist of forbidden internal jargon in user-facing UI copy.
 * Append future banned UI strings here in one line (e.g. `Image attachment`, `No open asks`, `Creation notice`).
 */
export const FORBIDDEN_UI_COPY_PATTERNS = Object.freeze([
  {
    id: "host-wire-jargon",
    pattern: /\b(?:session\.control|methodNotFound|desktop\.command|TARGET_CHANGED|CAPABILITY_UNAVAILABLE|queueRemove)\b/,
    reason: "Describe the action or recovery step in user language, without Host method names or error codes.",
  },
  {
    id: "internal-codename-nsh",
    pattern: /\bNSH\b/,
    reason: "Internal codename 'NSH' must not appear in user-facing UI copy; use 'AReaL' or neutral copy.",
  },
  {
    id: "internal-untrusted-element",
    pattern: /\bUntrusted element\b/i,
    reason: "Internal security framing 'Untrusted element' belongs only in model prompt payloads, not UI copy.",
  },
  {
    id: "internal-service-generation",
    pattern: /\bserviceGeneration\b/,
    reason: "Internal Host field 'serviceGeneration' must not appear in user-facing UI copy.",
  },
  {
    id: "internal-generation-mismatch",
    pattern: /\bgeneration mismatch\b/i,
    reason: "Internal Host 'generation mismatch' jargon must not appear in user-facing UI copy.",
  },
  {
    id: "internal-protocol-sqlite",
    pattern: /\bSQLite\b/i,
    reason: "Internal storage engine 'SQLite' must not appear in regular non-diagnostic UI copy.",
  },
  {
    id: "internal-protocol-json-rpc",
    pattern: /\bJSON-RPC\b/i,
    reason: "Internal protocol 'JSON-RPC' must not appear in regular non-diagnostic UI copy.",
  },
  {
    id: "internal-protocol-ipc",
    pattern: /\bIPC\b/,
    reason: "Internal transport 'IPC' must not appear in regular non-diagnostic UI copy.",
  },
  {
    id: "banned-image-attachment",
    pattern: /\bImage attachment\b/,
    reason: "Verbose label 'Image attachment' must not appear in user-facing UI copy; use filename or 'Image'.",
  },
  {
    id: "banned-no-open-asks",
    pattern: /\bNo open asks\b/,
    reason: "Raw protocol jargon 'No open asks' must not appear in user-facing UI copy.",
  },
  {
    id: "banned-creation-notice",
    pattern: /\bCreation notice\b/,
    reason: "Raw internal label 'Creation notice' must not appear in user-facing UI copy.",
  },
]);

const DEFAULT_SCAN_GLOBS = Object.freeze([
  "shared/i18n.ts",
  "features/**/*.{ts,tsx}",
  "app-shell/**/*.{ts,tsx}",
]);

const DEFAULT_EXCLUDE_GLOBS = Object.freeze([
  "**/tests/**",
  "**/*.test.*",
  "**/*.spec.*",
  "**/*.d.ts",
  "**/node_modules/**",
  "**/target/**",
]);

const NON_UI_JSX_ATTRS = new Set([
  "testID",
  "id",
  "key",
  "class",
  "className",
  "role",
  "icon",
  "variant",
  "size",
  "orientation",
  "type",
  "name",
]);

const LOG_RECEIVERS = new Set(["console", "logger", "log"]);
const LOG_METHODS = new Set(["log", "info", "warn", "error", "debug", "trace", "dir", "table"]);
const COMPARISON_OPS = new Set(["==", "===", "!=", "!=="]);
const REGEX_PREV_KEYWORDS = new Set([
  "return",
  "throw",
  "case",
  "typeof",
  "void",
  "delete",
  "in",
  "of",
  "new",
  "yield",
  "await",
  "else",
  "do",
]);
const REGEX_PREV_PUNCTS = new Set([
  "(",
  "[",
  "{",
  ",",
  ";",
  ":",
  "?",
  "=",
  "!",
  "&",
  "|",
  "&&",
  "||",
  "??",
  "==",
  "===",
  "!=",
  "!==",
  "+",
  "-",
  "*",
  "%",
  "=>",
  "<",
  ">",
  "<=",
  ">=",
]);
const JSX_START_PREV_KEYWORDS = new Set(["return", "yield", "await", "case", "else", "do"]);
const JSX_START_PREV_PUNCTS = new Set([
  "(",
  "[",
  "{",
  ",",
  ";",
  ":",
  "?",
  "=",
  "=>",
  "&&",
  "||",
  "??",
  "!",
]);

const INTERNAL_PROMPT_PAYLOAD_ALLOW_MARKER = "ui-copy-allow: internal-prompt-payload";

function normalizeRelPath(filePath) {
  return filePath.replaceAll("\\", "/").replace(/^\.\//, "");
}

export function isExcludedFile(relPath) {
  const norm = normalizeRelPath(relPath);
  return (
    norm.includes("/tests/") ||
    norm.startsWith("tests/") ||
    /\.test\.[^/]+$/i.test(norm) ||
    /\.spec\.[^/]+$/i.test(norm) ||
    /\.d\.ts$/i.test(norm) ||
    norm.includes("/node_modules/") ||
    norm.includes("/target/")
  );
}

function isI18nCatalogFile(relPath) {
  const norm = normalizeRelPath(relPath);
  return norm === "shared/i18n.ts" || norm.endsWith("/shared/i18n.ts") || /(?:^|\/)i18n\.ts$/.test(norm);
}

function isDiagnosticOnlyFile(relPath) {
  const norm = normalizeRelPath(relPath);
  return /(?:^|\/)Diagnostics[^/]*\.tsx?$/.test(norm);
}

function computeLineStarts(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function offsetToLineCol(lineStarts, offset) {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid] <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  const lineIdx = Math.max(0, hi);
  return { line: lineIdx + 1, column: offset - lineStarts[lineIdx] + 1, lineIdx };
}

function isIdentStart(ch) {
  return (
    (ch >= "a" && ch <= "z") ||
    (ch >= "A" && ch <= "Z") ||
    ch === "_" ||
    ch === "$"
  );
}

function isIdentPart(ch) {
  return isIdentStart(ch) || (ch >= "0" && ch <= "9");
}

function readEscapedString(src, start, quote) {
  let i = start + 1;
  let value = "";
  while (i < src.length) {
    const ch = src[i];
    if (ch === "\\") {
      if (i + 1 < src.length) {
        const next = src[i + 1];
        if (next === "n") value += "\n";
        else if (next === "r") value += "\r";
        else if (next === "t") value += "\t";
        else value += next;
        i += 2;
      } else {
        i++;
      }
      continue;
    }
    if (ch === quote) {
      return { value, end: i + 1 };
    }
    value += ch;
    i++;
  }
  return { value, end: i };
}

function readTemplateSegment(src, start) {
  let i = start + 1;
  let value = "";
  while (i < src.length) {
    const ch = src[i];
    if (ch === "\\") {
      if (i + 1 < src.length) {
        const next = src[i + 1];
        if (next === "n") value += "\n";
        else if (next === "r") value += "\r";
        else if (next === "t") value += "\t";
        else value += next;
        i += 2;
      } else {
        i++;
      }
      continue;
    }
    if (ch === "`") {
      return { value, end: i + 1, continues: false };
    }
    if (ch === "$" && src[i + 1] === "{") {
      return { value, end: i + 2, continues: true };
    }
    value += ch;
    i++;
  }
  return { value, end: i, continues: false };
}

function canStartRegex(prev) {
  if (!prev) return true;
  if (prev.kind === "punct") return REGEX_PREV_PUNCTS.has(prev.text);
  if (prev.kind === "ident") return REGEX_PREV_KEYWORDS.has(prev.text);
  return false;
}

function canStartJsx(prev) {
  if (!prev) return true;
  if (prev.kind === "jsx_open_end" || prev.kind === "jsx_text") return true;
  if (prev.kind === "punct") return JSX_START_PREV_PUNCTS.has(prev.text);
  if (prev.kind === "ident") return JSX_START_PREV_KEYWORDS.has(prev.text);
  return false;
}

/**
 * Checks if `<` at `pos` looks like a JSX opening tag or fragment (`<>` or `<Tag ...>`)
 * rather than a TypeScript generic arrow function (`<T,>(` or `<T extends Foo>(`).
 */
function looksLikeJsxOpen(src, pos) {
  if (src[pos] !== "<") return false;
  if (src[pos + 1] === ">") return true;
  if (!isIdentStart(src[pos + 1] ?? "")) return false;
  // Scan tag name (may include dots like Foo.Bar or hyphens in intrinsic tags).
  let i = pos + 1;
  while (i < src.length && (isIdentPart(src[i]) || src[i] === "." || src[i] === "-")) i++;
  // Skip whitespace.
  while (i < src.length && /\s/.test(src[i])) i++;
  const next = src[i];
  // Generic arrow `<T,>(` or `<T extends ...>` -> not JSX.
  if (next === ",") return false;
  if (src.slice(i, i + 7) === "extends" && /\s/.test(src[i + 7] ?? "")) return false;
  if (next === ">" || (next === "/" && src[i + 1] === ">")) return true;
  if (isIdentStart(next ?? "") || next === "{") return true;
  return false;
}

/**
 * Lightweight JS/TS/TSX lexer that accurately skips comments and regex literals,
 * tracks template literal interpolation braces, and emits JSX text tokens in `.tsx` files.
 */
function tokenize(src, isTsx) {
  const tokens = [];
  // Mode stack entries:
  //   { kind: "code", braceDepth: 0 }
  //   { kind: "template", braceDepth: 0 }
  //   { kind: "jsx_tag", braceDepth: 0, closing: boolean }
  //   { kind: "jsx_body" }
  const modes = [{ kind: "code", braceDepth: 0 }];
  let i = 0;

  const top = () => modes[modes.length - 1];
  const prevMeaningful = () => {
    for (let k = tokens.length - 1; k >= 0; k--) {
      if (tokens[k].kind !== "jsx_text" || tokens[k].text.trim()) return tokens[k];
    }
    return undefined;
  };

  while (i < src.length) {
    const mode = top();

    if (mode.kind === "jsx_body") {
      const ch = src[i];
      if (ch === "{") {
        tokens.push({ kind: "punct", text: "{", start: i, end: i + 1 });
        modes.push({ kind: "code", braceDepth: 0 });
        i++;
        continue;
      }
      if (ch === "<") {
        if (src[i + 1] === "/") {
          // Closing JSX tag `</Tag>` or `</>`.
          const start = i;
          i += 2;
          while (i < src.length && src[i] !== ">") i++;
          if (src[i] === ">") i++;
          tokens.push({ kind: "jsx_close", text: src.slice(start, i), start, end: i });
          modes.pop();
          continue;
        }
        if (looksLikeJsxOpen(src, i)) {
          tokens.push({ kind: "jsx_open_start", text: "<", start: i, end: i + 1 });
          modes.push({ kind: "jsx_tag", braceDepth: 0, closing: false });
          i++;
          continue;
        }
      }
      const start = i;
      while (i < src.length && src[i] !== "<" && src[i] !== "{") i++;
      if (i > start) {
        const text = src.slice(start, i);
        if (text.trim()) {
          tokens.push({ kind: "jsx_text", text, start, end: i });
        }
      } else {
        i++;
      }
      continue;
    }

    const ch = src[i];
    // Whitespace
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || ch === "\f" || ch === "\v") {
      i++;
      continue;
    }

    // Comments
    if (ch === "/" && src[i + 1] === "/") {
      i += 2;
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      i += 2;
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) i++;
      if (i < src.length) i += 2;
      continue;
    }

    // JSX tag delimiters when inside `<Tag ...>`
    if (mode.kind === "jsx_tag") {
      if (ch === "/" && src[i + 1] === ">") {
        tokens.push({ kind: "jsx_self_close", text: "/>", start: i, end: i + 2 });
        modes.pop();
        i += 2;
        continue;
      }
      if (ch === ">") {
        tokens.push({ kind: "jsx_open_end", text: ">", start: i, end: i + 1 });
        modes.pop();
        modes.push({ kind: "jsx_body" });
        i++;
        continue;
      }
      if (ch === "{") {
        tokens.push({ kind: "punct", text: "{", start: i, end: i + 1 });
        modes.push({ kind: "code", braceDepth: 0 });
        i++;
        continue;
      }
    }

    // String literals
    if (ch === '"' || ch === "'") {
      const start = i;
      const { value, end } = readEscapedString(src, start, ch);
      tokens.push({
        kind: "string",
        text: value,
        start,
        end,
        inJsxAttr: mode.kind === "jsx_tag",
      });
      i = end;
      continue;
    }

    // Template literals
    if (ch === "`") {
      const start = i;
      const { value, end, continues } = readTemplateSegment(src, start);
      tokens.push({ kind: "string", text: value, start, end, isTemplate: true });
      if (continues) {
        tokens.push({ kind: "punct", text: "${", start: end - 2, end });
        modes.push({ kind: "template", braceDepth: 0 });
      }
      i = end;
      continue;
    }

    // Braces for nested code / template expressions
    if (ch === "{") {
      mode.braceDepth++;
      tokens.push({ kind: "punct", text: "{", start: i, end: i + 1 });
      i++;
      continue;
    }
    if (ch === "}") {
      if (mode.braceDepth === 0 && modes.length > 1) {
        if (mode.kind === "template") {
          modes.pop();
          const start = i;
          const { value, end, continues } = readTemplateSegment(src, start);
          tokens.push({ kind: "punct", text: "}", start, end: start + 1 });
          tokens.push({ kind: "string", text: value, start: start + 1, end, isTemplate: true });
          if (continues) {
            tokens.push({ kind: "punct", text: "${", start: end - 2, end });
            modes.push({ kind: "template", braceDepth: 0 });
          }
          i = end;
          continue;
        }
        if (mode.kind === "code") {
          modes.pop();
          tokens.push({ kind: "punct", text: "}", start: i, end: i + 1 });
          i++;
          continue;
        }
      }
      if (mode.braceDepth > 0) mode.braceDepth--;
      tokens.push({ kind: "punct", text: "}", start: i, end: i + 1 });
      i++;
      continue;
    }

    // JSX opening tag start inside code
    if (isTsx && ch === "<" && canStartJsx(prevMeaningful()) && looksLikeJsxOpen(src, i)) {
      tokens.push({ kind: "jsx_open_start", text: "<", start: i, end: i + 1 });
      modes.push({ kind: "jsx_tag", braceDepth: 0, closing: false });
      i++;
      continue;
    }

    // Regex literal
    if (ch === "/" && canStartRegex(prevMeaningful())) {
      const start = i;
      i++;
      let inClass = false;
      while (i < src.length) {
        const rc = src[i];
        if (rc === "\\") {
          i += 2;
          continue;
        }
        if (rc === "[") inClass = true;
        else if (rc === "]") inClass = false;
        else if (rc === "/" && !inClass) {
          i++;
          while (i < src.length && /[a-z]/i.test(src[i])) i++;
          break;
        } else if (rc === "\n") {
          break;
        }
        i++;
      }
      tokens.push({ kind: "regex", text: src.slice(start, i), start, end: i });
      continue;
    }

    // Identifiers
    if (isIdentStart(ch)) {
      const start = i;
      i++;
      while (i < src.length && isIdentPart(src[i])) i++;
      tokens.push({
        kind: "ident",
        text: src.slice(start, i),
        start,
        end: i,
        inJsxTag: mode.kind === "jsx_tag",
      });
      continue;
    }

    // Numbers
    if (ch >= "0" && ch <= "9") {
      const start = i;
      while (i < src.length && /[0-9a-fA-FxXoObBn._]/.test(src[i])) i++;
      tokens.push({ kind: "number", text: src.slice(start, i), start, end: i });
      continue;
    }

    // Multi-character operators & punctuation
    const three = src.slice(i, i + 3);
    if (three === "===" || three === "!==" || three === "...") {
      tokens.push({ kind: "punct", text: three, start: i, end: i + 3 });
      i += 3;
      continue;
    }
    const two = src.slice(i, i + 2);
    if (
      two === "==" ||
      two === "!=" ||
      two === "&&" ||
      two === "||" ||
      two === "??" ||
      two === "=>" ||
      two === "<=" ||
      two === ">=" ||
      two === "?."
    ) {
      tokens.push({ kind: "punct", text: two, start: i, end: i + 2 });
      i += 2;
      continue;
    }

    tokens.push({ kind: "punct", text: ch, start: i, end: i + 1 });
    i++;
  }

  return tokens;
}

function isWireErrorTargetAt(tokens, idx) {
  const tok = tokens[idx];
  if (!tok || tok.kind !== "ident") return false;
  if (/^(?:err|error|code|msg|message|reason|value)$/i.test(tok.text)) return true;
  // Also allow `error.message`, `err.code`, etc.
  if (tokens[idx + 1]?.text === "." && tokens[idx + 2]?.kind === "ident") {
    return /^(?:message|code|reason|error)$/i.test(tokens[idx + 2].text);
  }
  return false;
}

function hasAllowPromptMarker(source, lineStarts, lineIdx) {
  const prevStart = lineIdx > 0 ? lineStarts[lineIdx - 1] : lineStarts[lineIdx];
  const nextStart = lineStarts[lineIdx + 1] ?? source.length;
  return source.slice(prevStart, nextStart).includes(INTERNAL_PROMPT_PAYLOAD_ALLOW_MARKER);
}

/**
 * Scans a single TypeScript / TSX source string for forbidden user-facing UI copy.
 */
export function scanUiCopySource(
  relPath,
  source,
  patterns = FORBIDDEN_UI_COPY_PATTERNS,
) {
  if (isExcludedFile(relPath)) return [];
  const norm = normalizeRelPath(relPath);
  const isTsx = norm.endsWith(".tsx");
  const i18nFile = isI18nCatalogFile(norm);
  const diagnosticFile = isDiagnosticOnlyFile(norm);
  const tokens = tokenize(source, isTsx);
  const lineStarts = computeLineStarts(source);
  const findings = [];

  // Track active paren/bracket/brace contexts cleanly in one linear pass.
  const callStack = []; // { kind: "debugLog" | "createFeatureI18n" | "wireIncludes" | "extSet" | "import" | "other", depth: number }
  let inTypeDecl = false;
  let typeDeclBraceDepth = 0;
  let inJsxNonUiAttr = false;
  let jsxAttrBraceDepth = 0;
  let currentConstName = null;

const TS_UTILITY_TYPE_NAMES = new Set([
  "Pick",
  "Omit",
  "Record",
  "Extract",
  "Exclude",
  "Partial",
  "Required",
  "Readonly",
]);

  // Precompute array-literal ranges that belong to `[...].includes(error.message)` or `EXTS = new Set([...])`,
  // and TypeScript utility-type generic argument ranges like `Pick<Owner, "serviceGeneration">`.
  const ignoredArrayRanges = [];
  for (let idx = 0; idx < tokens.length; idx++) {
    if (
      tokens[idx].kind === "ident" &&
      TS_UTILITY_TYPE_NAMES.has(tokens[idx].text) &&
      tokens[idx + 1]?.kind === "punct" &&
      tokens[idx + 1].text === "<"
    ) {
      let depth = 1;
      let endIdx = idx + 2;
      while (endIdx < tokens.length && depth > 0) {
        if (tokens[endIdx].kind === "punct") {
          if (tokens[endIdx].text === "<") depth++;
          else if (tokens[endIdx].text === ">") depth--;
        }
        endIdx++;
      }
      if (depth === 0) ignoredArrayRanges.push([idx + 1, endIdx - 1]);
      continue;
    }
    if (tokens[idx].kind !== "punct" || tokens[idx].text !== "[") continue;
    let depth = 1;
    let endIdx = idx + 1;
    while (endIdx < tokens.length && depth > 0) {
      if (tokens[endIdx].kind === "punct") {
        if (tokens[endIdx].text === "[") depth++;
        else if (tokens[endIdx].text === "]") depth--;
      }
      endIdx++;
    }
    const closeIdx = endIdx - 1;
    if (depth !== 0) continue;
    // Pattern 1: `[...].includes(error.message)`
    if (
      tokens[closeIdx + 1]?.text === "." &&
      tokens[closeIdx + 2]?.text === "includes" &&
      tokens[closeIdx + 3]?.text === "(" &&
      isWireErrorTargetAt(tokens, closeIdx + 4)
    ) {
      ignoredArrayRanges.push([idx, closeIdx]);
      continue;
    }
    // Pattern 2: `const FOO_EXTS = new Set([...])` or `const FOO_EXTS = [...]`
    if (
      tokens[idx - 1]?.text === "(" &&
      tokens[idx - 2]?.text === "Set" &&
      tokens[idx - 3]?.text === "new" &&
      tokens[idx - 4]?.text === "=" &&
      tokens[idx - 5]?.kind === "ident" &&
      /(?:^|_)EXTS?$|EXTENSIONS?$/i.test(tokens[idx - 5].text)
    ) {
      ignoredArrayRanges.push([idx, closeIdx]);
      continue;
    }
    if (
      tokens[idx - 1]?.text === "=" &&
      tokens[idx - 2]?.kind === "ident" &&
      /(?:^|_)EXTS?$|EXTENSIONS?$/i.test(tokens[idx - 2].text)
    ) {
      ignoredArrayRanges.push([idx, closeIdx]);
    }
  }

  function isInsideIgnoredArray(idx) {
    for (const [start, end] of ignoredArrayRanges) {
      if (idx > start && idx < end) return true;
    }
    return false;
  }

  const jsxTags = [];
  function recordMatches(token, text) {
    if (!text || !text.trim()) return;
    const { line, column, lineIdx } = offsetToLineCol(lineStarts, token.start);
    if (hasAllowPromptMarker(source, lineStarts, lineIdx)) return;
    for (const rule of patterns) {
      // Protocol constants also occur in dispatch tables, outside user-facing text.
      if (rule.id === "host-wire-jargon" && !i18nFile && token.kind !== "jsx_text" &&
          !jsxTags.some(name => name === "Text" || name === "AlertDescription") &&
          !callStack.some(c => c.kind === "tr" || c.kind === "createFeatureI18n")) continue;
      if (
        diagnosticFile &&
        (rule.id === "internal-protocol-sqlite" ||
          rule.id === "internal-protocol-json-rpc" ||
          rule.id === "internal-protocol-ipc")
      ) {
        continue;
      }
      const match = rule.pattern.exec(text);
      if (match) {
        findings.push({
          file: norm,
          line,
          column,
          ruleId: rule.id,
          match: match[0],
          excerpt: text.trim().slice(0, 120),
          reason: rule.reason,
        });
      }
    }
  }

  for (let idx = 0; idx < tokens.length; idx++) {
    const tok = tokens[idx];
    const prev = tokens[idx - 1];
    const next = tokens[idx + 1];
    if (tok.kind === "jsx_open_start") jsxTags.push(next?.text);
    if (tok.kind === "jsx_close" || tok.kind === "jsx_self_close") jsxTags.pop();

    // Track `type Foo = ...;` and `interface Foo { ... }` declarations
    if (
      !inTypeDecl &&
      tok.kind === "ident" &&
      (tok.text === "type" || tok.text === "interface") &&
      next?.kind === "ident" &&
      (!prev || prev.text === "export" || prev.text === ";" || prev.text === "}" || prev.text === "{")
    ) {
      // Avoid `import type` / `export type {`
      if (prev?.text !== "import" && tokens[idx + 1]?.text !== "{") {
        inTypeDecl = true;
        typeDeclBraceDepth = 0;
      }
    } else if (inTypeDecl) {
      if (tok.kind === "punct") {
        if (tok.text === "{") typeDeclBraceDepth++;
        else if (tok.text === "}") {
          if (typeDeclBraceDepth > 0) typeDeclBraceDepth--;
          if (typeDeclBraceDepth === 0 && next?.text !== ";" && next?.text !== "|" && next?.text !== "&") {
            inTypeDecl = false;
          }
        } else if (tok.text === ";" && typeDeclBraceDepth === 0) {
          inTypeDecl = false;
        }
      }
      continue;
    }

    // Track `const FooCitationPrefix = ...`
    if (
      tok.kind === "ident" &&
      (tok.text === "const" || tok.text === "let") &&
      next?.kind === "ident"
    ) {
      currentConstName = next.text;
    } else if (tok.kind === "punct" && tok.text === ";") {
      currentConstName = null;
    }

    // Track non-UI JSX attribute values like `testID={...}` or `data-foo={...}`
    if (
      tok.kind === "ident" &&
      tok.inJsxTag &&
      (NON_UI_JSX_ATTRS.has(tok.text) || tok.text.startsWith("data-")) &&
      next?.text === "="
    ) {
      const valTok = tokens[idx + 2];
      if (valTok?.text === "{") {
        inJsxNonUiAttr = true;
        jsxAttrBraceDepth = 0;
      }
    }
    if (inJsxNonUiAttr && tok.kind === "punct") {
      if (tok.text === "{") jsxAttrBraceDepth++;
      else if (tok.text === "}") {
        jsxAttrBraceDepth--;
        if (jsxAttrBraceDepth <= 0) inJsxNonUiAttr = false;
      }
    }

    // Track call expressions
    if (tok.kind === "punct" && tok.text === "(") {
      let kind = "other";
      if (prev?.kind === "ident") {
        const dot = tokens[idx - 2];
        const recv = tokens[idx - 3];
        if (
          dot?.text === "." &&
          recv?.kind === "ident" &&
          LOG_RECEIVERS.has(recv.text) &&
          LOG_METHODS.has(prev.text)
        ) {
          kind = "debugLog";
        } else if (prev.text === "debugLog" || prev.text === "traceLog") {
          kind = "debugLog";
        } else if (prev.text === "tr") {
          kind = "tr";
        } else if (prev.text === "createFeatureI18n") {
          kind = "createFeatureI18n";
        } else if (prev.text === "require" || prev.text === "import") {
          kind = "import";
        } else if (
          dot?.text === "." &&
          (prev.text === "includes" || prev.text === "startsWith" || prev.text === "endsWith") &&
          recv?.kind === "ident" &&
          /^(?:err|error|code|msg|message|reason|value)$/i.test(recv.text)
        ) {
          kind = "wireIncludes";
        }
      }
      callStack.push({ kind });
      continue;
    }
    if (tok.kind === "punct" && tok.text === ")" && callStack.length > 0) {
      callStack.pop();
      continue;
    }

    if (tok.kind === "jsx_text") {
      recordMatches(tok, tok.text);
      continue;
    }

    if (tok.kind !== "string") continue;

    // 1. Exclude import / export module specifiers
    if (prev?.kind === "ident" && (prev.text === "from" || prev.text === "import")) continue;
    if (callStack.some((c) => c.kind === "import")) continue;

    // 2. Exclude debug / log calls
    if (callStack.some((c) => c.kind === "debugLog")) continue;

    // 3. Exclude wire-error comparisons (`===`, `!==`, `case`, `error.includes(...)`, `[...].includes(error.message)`)
    if (
      (prev?.kind === "punct" && COMPARISON_OPS.has(prev.text)) ||
      (next?.kind === "punct" && COMPARISON_OPS.has(next.text)) ||
      (prev?.kind === "ident" && prev.text === "case") ||
      callStack.some((c) => c.kind === "wireIncludes") ||
      isInsideIgnoredArray(idx)
    ) {
      continue;
    }

    // 4. Exclude non-UI JSX attributes (`testID="..."`, `data-x="..."`, `class="..."`, etc.)
    if (inJsxNonUiAttr) continue;
    if (
      tok.inJsxAttr &&
      prev?.text === "=" &&
      tokens[idx - 2]?.kind === "ident" &&
      (NON_UI_JSX_ATTRS.has(tokens[idx - 2].text) || tokens[idx - 2].text.startsWith("data-"))
    ) {
      continue;
    }
    // Also handle hyphenated JSX attrs like `data-source="IPC"`
    if (
      tok.inJsxAttr &&
      prev?.text === "=" &&
      tokens[idx - 3]?.text === "-" &&
      tokens[idx - 4]?.text === "data"
    ) {
      continue;
    }

    // 5. Exclude non-UI object property keys & bracket indexing (`obj["key"]`),
    //    EXCEPT inside i18n catalogs where keys ARE English user-facing strings!
    const inFeatureI18n = callStack.some((c) => c.kind === "createFeatureI18n");
    if (prev?.text === "[" && next?.text === "]") continue;
    if (next?.text === ":" && !i18nFile && !inFeatureI18n) {
      // Distinguish object property key `{"key": val}` from ternary `cond ? "a" : "b"`.
      if (prev?.text === "{" || prev?.text === ",") continue;
    }

    // 6. Exclude internal prompt payload framing constants (`*CitationPrefix`, `*PromptPrefix`)
    if (
      currentConstName &&
      /(?:Prompt|Citation)Prefix$/i.test(currentConstName) &&
      prev?.text === "="
    ) {
      continue;
    }

    recordMatches(tok, tok.text);
  }

  return findings;
}

export function isTargetUiCopyFile(relPath) {
  const norm = normalizeRelPath(relPath);
  if (!norm || norm.startsWith("..") || isAbsolute(norm) || isExcludedFile(norm)) {
    return false;
  }
  if (norm === "shared/i18n.ts") return true;
  return (
    (norm.startsWith("features/") || norm.startsWith("app-shell/")) &&
    /\.(?:ts|tsx)$/i.test(norm)
  );
}

export function resolveScopedUiCopyFiles(rawFiles, rootDir = nshRoot) {
  const resolvedRoot = resolve(rootDir);
  const realRoot = realpathSync(resolvedRoot);
  const selected = new Set();
  for (const raw of rawFiles) {
    if (typeof raw !== "string" || !raw.trim()) {
      throw Error("Invalid empty path in --files");
    }
    const normRaw = raw.trim().replaceAll("\\", "/");
    let abs;
    if (isAbsolute(normRaw)) {
      abs = resolve(normRaw);
    } else {
      const withoutDotSlash = normRaw.replace(/^(?:\.\/)+/, "");
      const candidate = withoutDotSlash.startsWith("clients/nsh/")
        ? withoutDotSlash.slice("clients/nsh/".length)
        : withoutDotSlash;
      abs = resolve(resolvedRoot, candidate);
    }
    const rel = normalizeRelPath(relative(resolvedRoot, abs));
    if (!rel || rel === "." || rel === ".." || rel.startsWith("../") || isAbsolute(rel)) {
      throw Error(`Scoped file escapes root (${resolvedRoot}): ${raw}`);
    }
    const stat = lstatSync(abs, { throwIfNoEntry: false });
    if (!stat) {
      throw Error(`Scoped file does not exist: ${raw}`);
    }
    if (!stat.isFile()) {
      throw Error(`Scoped path is not a regular file: ${raw}`);
    }
    const realAbs = realpathSync(abs);
    const realRel = normalizeRelPath(relative(realRoot, realAbs));
    if (
      !realRel ||
      realRel === "." ||
      realRel === ".." ||
      realRel.startsWith("../") ||
      isAbsolute(realRel)
    ) {
      throw Error(`Scoped file escapes root via symlink (${realRoot}): ${raw}`);
    }
    if (!isTargetUiCopyFile(rel)) continue;
    selected.add(rel);
  }
  return [...selected].sort();
}

export function parseUiCopyCliArgs(argv) {
  let rootDir = nshRoot;
  let files = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--root") {
      const value = argv[++i];
      if (!value) throw Error("Missing value for --root");
      rootDir = resolve(value);
    } else if (arg === "--files") {
      const collected = [];
      while (i + 1 < argv.length && !argv[i + 1].startsWith("--")) {
        collected.push(argv[++i]);
      }
      if (collected.length === 0) throw Error("Missing value for --files");
      files = files ? [...files, ...collected] : collected;
    } else {
      throw Error("Unknown argument: " + arg);
    }
  }
  return { rootDir, files };
}

/**
 * Discovers and scans target files under `rootDir` (defaults to `clients/nsh`).
 * When `options.files` is provided, restricts scanning to those existing target files.
 */
export function scanUiCopyTree(options = {}) {
  const rootDir = resolve(options.rootDir ?? nshRoot);
  const patterns = options.patterns ?? FORBIDDEN_UI_COPY_PATTERNS;
  let files;
  if (Array.isArray(options.files)) {
    files = resolveScopedUiCopyFiles(options.files, rootDir);
  } else {
    const discovered = new Set();
    for (const globPattern of DEFAULT_SCAN_GLOBS) {
      for (const file of globSync(globPattern, {
        cwd: rootDir,
        exclude: DEFAULT_EXCLUDE_GLOBS,
      })) {
        discovered.add(normalizeRelPath(file));
      }
    }
    files = [...discovered].sort();
  }
  const findings = [];
  for (const rel of files) {
    const abs = join(rootDir, rel);
    const source = readFileSync(abs, "utf8");
    findings.push(...scanUiCopySource(rel, source, patterns));
  }
  return { files, findings };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const startedAt = performance.now();
  const { rootDir, files: scopedFiles } = parseUiCopyCliArgs(process.argv.slice(2));
  const { files, findings } = scanUiCopyTree({
    rootDir,
    ...(scopedFiles !== null ? { files: scopedFiles } : {}),
  });
  const elapsedMs = Math.round(performance.now() - startedAt);
  if (findings.length > 0) {
    for (const item of findings) {
      const displayPath = relative(repoRoot, join(rootDir, item.file)) || item.file;
      console.error(
        `${displayPath}:${item.line}:${item.column} [${item.ruleId}] ${item.reason} (matched "${item.match}" in "${item.excerpt}")`,
      );
    }
    console.error(
      `check-nsh-ui-copy: FAILED with ${findings.length} violation(s) across ${files.length} files (${elapsedMs}ms)`,
    );
    process.exitCode = 1;
  } else {
    console.log(
      `check-nsh-ui-copy: OK (${files.length} files, ${FORBIDDEN_UI_COPY_PATTERNS.length} rules, ${elapsedMs}ms)`,
    );
  }
}
