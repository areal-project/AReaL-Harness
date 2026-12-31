#!/usr/bin/env node

import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire, stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const DEFAULT_MAX_MUTANTS = 12;
const DEFAULT_TIMEOUT_MS = 5000;
const root = process.cwd();

function usage() {
  console.error(
    "usage: node scripts/mutation-gate.mjs (--base <git-ref> | --files <path...>) [--test-cmd <cmd>] [--max-mutants N] [--timeout-ms MS]",
  );
}

function parseArgs(argv) {
  const options = {
    files: [],
    base: undefined,
    testCmd: undefined,
    maxMutants: DEFAULT_MAX_MUTANTS,
    timeoutMs: DEFAULT_TIMEOUT_MS,
  };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--base") options.base = argv[++index];
    else if (arg === "--files") {
      while (index + 1 < argv.length && !argv[index + 1].startsWith("--"))
        options.files.push(argv[++index]);
    } else if (arg === "--test-cmd") options.testCmd = argv[++index];
    else if (arg === "--max-mutants") options.maxMutants = Number(argv[++index]);
    else if (arg === "--timeout-ms") options.timeoutMs = Number(argv[++index]);
    else throw new Error(`unknown option ${arg}`);
  }
  if (!options.base && !options.files.length)
    throw new Error("one of --base or --files is required");
  if (options.base && options.files.length)
    throw new Error("--base and --files are mutually exclusive");
  if (!Number.isInteger(options.maxMutants) || options.maxMutants <= 0)
    throw new Error("--max-mutants must be a positive integer");
  if (!Number.isInteger(options.timeoutMs) || options.timeoutMs <= 0)
    throw new Error("--timeout-ms must be a positive integer");
  return options;
}

function git(args, cwd = root) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function changedLines(file, base) {
  if (!base) return undefined;
  let diff;
  try {
    diff = git(["diff", "--unified=0", base, "--", file]);
  } catch (cause) {
    throw new Error(`cannot read git diff against ${base}: ${cause.message}`);
  }
  const lines = new Set();
  for (const match of diff.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
    const start = Number(match[1]);
    const count = Number(match[2] ?? 1);
    for (let line = start; line < start + count; line++) lines.add(line);
  }
  return lines;
}

function lineNumber(source, offset) {
  return source.slice(0, offset).split("\n").length;
}

function lineIsSelected(source, offset, lines) {
  return !lines || lines.has(lineNumber(source, offset));
}

function findMatching(masked, open, opening = "{", closing = "}") {
  let depth = 0;
  for (let index = open; index < masked.length; index++) {
    const char = masked[index];
    if (char === opening) depth++;
    else if (char === closing && --depth === 0) return index;
  }
  return -1;
}

const REGEX_PRECEDING_KEYWORDS = new Set([
  "return",
  "throw",
  "case",
  "in",
  "of",
  "typeof",
  "void",
  "delete",
  "await",
  "yield",
  "new",
  "else",
  "do",
  "export",
  "default",
]);

const STATEMENT_PAREN_KEYWORDS = new Set(["if", "while", "for", "with"]);

const TYPE_PRECEDING_KEYWORDS = new Set([
  "as",
  "satisfies",
  "extends",
  "implements",
  "new",
  "function",
  "class",
  "interface",
  "type",
]);

function isIdentStart(char) {
  return (
    (char >= "a" && char <= "z") || (char >= "A" && char <= "Z") || char === "_" || char === "$"
  );
}

function isIdentPart(char) {
  return isIdentStart(char) || (char >= "0" && char <= "9");
}

function skipWsAndComments(source, start) {
  let index = start;
  while (index < source.length) {
    const char = source[index];
    const next = source[index + 1];
    if (char === " " || char === "\t" || char === "\r" || char === "\n") {
      index++;
      continue;
    }
    if (char === "/" && next === "/") {
      index += 2;
      while (index < source.length && source[index] !== "\n") index++;
      continue;
    }
    if (char === "/" && next === "*") {
      index += 2;
      while (index + 1 < source.length && !(source[index] === "*" && source[index + 1] === "/"))
        index++;
      index = Math.min(source.length, index + 2);
      continue;
    }
    break;
  }
  return index;
}

function matchBalancedGeneric(source, start, { allowJsxAttr = false } = {}) {
  if (source[start] !== "<" || source[start + 1] === "=" || source[start + 1] === "<") return -1;
  let angleDepth = 0;
  let parenDepth = 0;
  let braceDepth = 0;
  let bracketDepth = 0;
  for (let index = start; index < source.length; index++) {
    const char = source[index];
    const next = source[index + 1];
    if (char === "/" && next === "/") {
      index += 2;
      while (index < source.length && source[index] !== "\n") index++;
      continue;
    }
    if (char === "/" && next === "*") {
      index += 2;
      while (index + 1 < source.length && !(source[index] === "*" && source[index + 1] === "/"))
        index++;
      index++;
      continue;
    }
    if (char === "'" || char === '"' || char === "`") {
      const quote = char;
      index++;
      while (index < source.length) {
        if (source[index] === "\\") index += 2;
        else if (source[index] === quote) break;
        else index++;
      }
      continue;
    }
    if (char === "=" && next === ">") {
      index++;
      continue;
    }
    if (char === "(") {
      parenDepth++;
      continue;
    }
    if (char === ")") {
      if (parenDepth === 0) return -1;
      parenDepth--;
      continue;
    }
    if (char === "{") {
      braceDepth++;
      continue;
    }
    if (char === "}") {
      if (braceDepth === 0) return -1;
      braceDepth--;
      continue;
    }
    if (char === "[") {
      bracketDepth++;
      continue;
    }
    if (char === "]") {
      if (bracketDepth === 0) return -1;
      bracketDepth--;
      continue;
    }
    if (char === "<") {
      if (next === "=" || next === "<") return -1;
      angleDepth++;
      continue;
    }
    if (char === ">") {
      angleDepth--;
      if (angleDepth === 0) {
        if (parenDepth !== 0 || braceDepth !== 0 || bracketDepth !== 0) return -1;
        const afterIndex = skipWsAndComments(source, index + 1);
        const after = source[afterIndex];
        if (
          after === undefined ||
          "(),]};={|&?:>.[".includes(after) ||
          (allowJsxAttr && (after === "/" || isIdentStart(after))) ||
          source.startsWith("extends", afterIndex) ||
          source.startsWith("implements", afterIndex)
        ) {
          return index + 1;
        }
        return -1;
      }
      continue;
    }
    if (braceDepth === 0) {
      if (
        char === ";" ||
        (char === "&" && next === "&") ||
        (char === "|" && next === "|") ||
        (char === "=" && next === "=") ||
        (char === "!" && next === "=") ||
        char === "+" ||
        char === "*" ||
        char === "/" ||
        char === "%"
      ) {
        return -1;
      }
    }
  }
  return -1;
}

function findTypeAliasEnd(source, start) {
  let parenDepth = 0;
  let braceDepth = 0;
  let bracketDepth = 0;
  let angleDepth = 0;
  for (let index = start; index < source.length; index++) {
    const char = source[index];
    const next = source[index + 1];
    if (char === "/" && next === "/") {
      index += 2;
      while (index < source.length && source[index] !== "\n") index++;
      continue;
    }
    if (char === "/" && next === "*") {
      index += 2;
      while (index + 1 < source.length && !(source[index] === "*" && source[index + 1] === "/"))
        index++;
      index++;
      continue;
    }
    if (char === "'" || char === '"' || char === "`") {
      const quote = char;
      index++;
      while (index < source.length) {
        if (source[index] === "\\") index += 2;
        else if (source[index] === quote) break;
        else index++;
      }
      continue;
    }
    if (char === "=" && next === ">") {
      index++;
      continue;
    }
    if (char === "(") parenDepth++;
    else if (char === ")") parenDepth = Math.max(0, parenDepth - 1);
    else if (char === "{") braceDepth++;
    else if (char === "}") braceDepth = Math.max(0, braceDepth - 1);
    else if (char === "[") bracketDepth++;
    else if (char === "]") bracketDepth = Math.max(0, bracketDepth - 1);
    else if (char === "<") angleDepth++;
    else if (char === ">") angleDepth = Math.max(0, angleDepth - 1);
    else if (
      char === ";" &&
      parenDepth === 0 &&
      braceDepth === 0 &&
      bracketDepth === 0 &&
      angleDepth === 0
    ) {
      return index + 1;
    }
  }
  return source.length;
}

function findBalancedDelimiter(source, start, openChar, closeChar) {
  if (source[start] !== openChar) return -1;
  let depth = 0;
  for (let index = start; index < source.length; index++) {
    const char = source[index];
    const next = source[index + 1];
    if (char === "/" && next === "/") {
      index += 2;
      while (index < source.length && source[index] !== "\n") index++;
      continue;
    }
    if (char === "/" && next === "*") {
      index += 2;
      while (index + 1 < source.length && !(source[index] === "*" && source[index + 1] === "/"))
        index++;
      index++;
      continue;
    }
    if (char === "'" || char === '"' || char === "`") {
      const quote = char;
      index++;
      while (index < source.length) {
        if (source[index] === "\\") index += 2;
        else if (source[index] === quote) break;
        else index++;
      }
      continue;
    }
    if (char === openChar) depth++;
    else if (char === closeChar && --depth === 0) return index;
  }
  return -1;
}

function looksLikeJsxOpeningTag(source, start, prevPunct) {
  if (source[start] !== "<") return null;
  if (source[start + 1] === ">") return { kind: "fragment", end: start + 2 };
  if (!isIdentStart(source[start + 1] ?? "")) return null;

  let nameEnd = start + 2;
  while (
    nameEnd < source.length &&
    (isIdentPart(source[nameEnd]) ||
      source[nameEnd] === "." ||
      source[nameEnd] === ":" ||
      source[nameEnd] === "-")
  ) {
    nameEnd++;
  }
  const tagName = source.slice(start + 1, nameEnd);
  let cursor = skipWsAndComments(source, nameEnd);

  // Exclude TSX generic type parameter lists: <T,>, <T = X>, <T extends X>, <const T,>
  if (source[cursor] === "," || source[cursor] === "=") return null;
  if (tagName === "const" && cursor > nameEnd && isIdentStart(source[cursor] ?? "")) {
    if (matchBalancedGeneric(source, start) > start) return null;
  }
  if (source.startsWith("extends", cursor) && !isIdentPart(source[cursor + 7] ?? "")) {
    if (matchBalancedGeneric(source, start) > start) return null;
  }
  if (source[cursor] === ">" && prevPunct === ":") {
    const afterGt = skipWsAndComments(source, cursor + 1);
    if (source[afterGt] === "(") {
      const closeParen = findBalancedDelimiter(source, afterGt, "(", ")");
      if (closeParen > afterGt) {
        const afterParen = skipWsAndComments(source, closeParen + 1);
        if (source[afterParen] === "=" && source[afterParen + 1] === ">") return null;
      }
    }
  }

  // Optional TSX generic type arguments on a JSX component: <List<Item> ... />
  let afterGeneric = nameEnd;
  if (source[cursor] === "<") {
    const genEnd = matchBalancedGeneric(source, cursor, { allowJsxAttr: true });
    if (genEnd > cursor) {
      afterGeneric = genEnd;
      cursor = skipWsAndComments(source, genEnd);
    }
  }

  // Validate attributes until closing > or />
  while (cursor < source.length) {
    cursor = skipWsAndComments(source, cursor);
    const ch = source[cursor];
    if (ch === ">") return { kind: "tag", afterGeneric };
    if (ch === "/" && source[cursor + 1] === ">") return { kind: "tag", afterGeneric };
    if (ch === "{") {
      const closeBrace = findBalancedDelimiter(source, cursor, "{", "}");
      if (closeBrace < 0) return null;
      cursor = closeBrace + 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      cursor++;
      while (cursor < source.length && source[cursor] !== quote) cursor++;
      if (cursor >= source.length) return null;
      cursor++;
      continue;
    }
    if (isIdentStart(ch ?? "")) {
      cursor++;
      while (
        cursor < source.length &&
        (isIdentPart(source[cursor]) || source[cursor] === "-" || source[cursor] === ":")
      ) {
        cursor++;
      }
      cursor = skipWsAndComments(source, cursor);
      if (source[cursor] === "=") {
        cursor++;
        cursor = skipWsAndComments(source, cursor);
        if (source[cursor] === '"' || source[cursor] === "'") {
          const quote = source[cursor];
          cursor++;
          while (cursor < source.length && source[cursor] !== quote) cursor++;
          if (cursor >= source.length) return null;
          cursor++;
        } else if (source[cursor] === "{") {
          const closeBrace = findBalancedDelimiter(source, cursor, "{", "}");
          if (closeBrace < 0) return null;
          cursor = closeBrace + 1;
        } else {
          return null;
        }
      }
      continue;
    }
    return null;
  }
  return null;
}

function maskNonMutatableCode(source, { jsx = false } = {}) {
  // Strictly UTF-16 code units so every masked index aligns 1:1 with source offsets,
  // even when comments or strings contain non-BMP surrogate-pair characters (e.g. emoji).
  const out = source.split("");
  const maskRange = (start, end) => {
    const limit = Math.min(end, out.length);
    for (let index = Math.max(0, start); index < limit; index++) {
      if (out[index] !== "\n") out[index] = " ";
    }
  };

  let prevKind = "start";
  let prevWord = "";
  let prevPrevWord = "";
  let prevPunct = "";
  let prevEnd = -1;
  let atStatementStart = true;
  const contextStack = [];
  const parenStack = [];

  const scanTemplateChunk = (startIndex) => {
    let index = startIndex;
    while (index < source.length) {
      const char = source[index];
      const next = source[index + 1];
      if (char === "\\") {
        maskRange(index, Math.min(source.length, index + 2));
        index += 2;
        continue;
      }
      if (char === "$" && next === "{") {
        maskRange(index, index + 2);
        contextStack.push({ kind: "template-expr", braceDepth: 0 });
        prevKind = "punct";
        prevWord = "";
        prevPrevWord = "";
        prevPunct = "{";
        prevEnd = index + 2;
        return index + 2;
      }
      if (char === "`") {
        maskRange(index, index + 1);
        prevKind = "string";
        prevWord = "";
        prevPrevWord = "";
        prevPunct = "";
        prevEnd = index + 1;
        return index + 1;
      }
      maskRange(index, index + 1);
      index++;
    }
    return index;
  };

  let index = 0;
  while (index < source.length) {
    const char = source[index];
    const next = source[index + 1];
    const topContext = contextStack[contextStack.length - 1];

    // Inside JSX opening tag attributes: <Tag attr="str" onClick={expr} />
    if (topContext?.kind === "jsx-tag") {
      if (char === " " || char === "\t" || char === "\r" || char === "\n") {
        index++;
        continue;
      }
      if (char === "/" && next === "/") {
        const start = index;
        index += 2;
        while (index < source.length && source[index] !== "\n") index++;
        maskRange(start, index);
        continue;
      }
      if (char === "/" && next === "*") {
        const start = index;
        index += 2;
        while (index + 1 < source.length && !(source[index] === "*" && source[index + 1] === "/"))
          index++;
        index = Math.min(source.length, index + 2);
        maskRange(start, index);
        continue;
      }
      if (char === "/" && next === ">") {
        maskRange(index, index + 2);
        contextStack.pop();
        index += 2;
        const parentContext = contextStack[contextStack.length - 1];
        if (parentContext?.kind !== "jsx-children") {
          prevKind = "close";
          prevWord = "";
          prevPrevWord = "";
          prevPunct = ">";
          prevEnd = index;
          atStatementStart = false;
        }
        continue;
      }
      if (char === ">") {
        maskRange(index, index + 1);
        topContext.kind = "jsx-children";
        index++;
        continue;
      }
      if (char === "{") {
        maskRange(index, index + 1);
        contextStack.push({ kind: "jsx-expr", braceDepth: 0 });
        index++;
        prevKind = "punct";
        prevWord = "";
        prevPrevWord = "";
        prevPunct = "{";
        prevEnd = index;
        atStatementStart = false;
        continue;
      }
      if (char === "'" || char === '"') {
        const start = index;
        const quote = char;
        index++;
        while (index < source.length && source[index] !== quote) index++;
        if (index < source.length) index++;
        maskRange(start, index);
        continue;
      }
      maskRange(index, index + 1);
      index++;
      continue;
    }

    // Inside JSX element children: <div>Hello {expr} <span>world</span></div>
    if (topContext?.kind === "jsx-children") {
      if (char === "{") {
        maskRange(index, index + 1);
        contextStack.push({ kind: "jsx-expr", braceDepth: 0 });
        index++;
        prevKind = "punct";
        prevWord = "";
        prevPrevWord = "";
        prevPunct = "{";
        prevEnd = index;
        atStatementStart = false;
        continue;
      }
      if (char === "<" && next === "/") {
        const start = index;
        index += 2;
        while (index < source.length && source[index] !== ">") index++;
        if (index < source.length) index++;
        maskRange(start, index);
        contextStack.pop();
        const parentContext = contextStack[contextStack.length - 1];
        if (parentContext?.kind !== "jsx-children") {
          prevKind = "close";
          prevWord = "";
          prevPrevWord = "";
          prevPunct = ">";
          prevEnd = index;
          atStatementStart = false;
        }
        continue;
      }
      if (char === "<") {
        const nestedTag = looksLikeJsxOpeningTag(source, index, "");
        if (nestedTag) {
          if (nestedTag.kind === "fragment") {
            maskRange(index, nestedTag.end);
            contextStack.push({ kind: "jsx-children" });
            index = nestedTag.end;
          } else {
            maskRange(index, nestedTag.afterGeneric);
            contextStack.push({ kind: "jsx-tag" });
            index = nestedTag.afterGeneric;
          }
          continue;
        }
      }
      maskRange(index, index + 1);
      index++;
      continue;
    }

    if (char === " " || char === "\t" || char === "\r" || char === "\n") {
      if (char === "\n" && prevKind !== "punct") atStatementStart = true;
      index++;
      continue;
    }

    // Line comment
    if (char === "/" && next === "/") {
      const start = index;
      index += 2;
      while (index < source.length && source[index] !== "\n") index++;
      maskRange(start, index);
      continue;
    }

    // Block comment
    if (char === "/" && next === "*") {
      const start = index;
      index += 2;
      while (index + 1 < source.length && !(source[index] === "*" && source[index + 1] === "/"))
        index++;
      index = Math.min(source.length, index + 2);
      maskRange(start, index);
      continue;
    }

    // Single or double quoted string
    if (char === "'" || char === '"') {
      const start = index;
      const quote = char;
      index++;
      while (index < source.length) {
        if (source[index] === "\\") index += 2;
        else if (source[index] === quote) {
          index++;
          break;
        } else {
          index++;
        }
      }
      maskRange(start, index);
      prevKind = "string";
      prevWord = "";
      prevPrevWord = "";
      prevPunct = "";
      prevEnd = index;
      atStatementStart = false;
      continue;
    }

    // Template literal
    if (char === "`") {
      maskRange(index, index + 1);
      index = scanTemplateChunk(index + 1);
      atStatementStart = false;
      continue;
    }

    // Template or JSX expression brace tracking
    if (topContext && (topContext.kind === "template-expr" || topContext.kind === "jsx-expr")) {
      if (char === "{") {
        topContext.braceDepth++;
      } else if (char === "}") {
        if (topContext.braceDepth === 0) {
          contextStack.pop();
          maskRange(index, index + 1);
          index++;
          if (topContext.kind === "template-expr") {
            index = scanTemplateChunk(index);
            atStatementStart = false;
          }
          continue;
        }
        topContext.braceDepth--;
      }
    }

    // Regex literal vs division
    if (
      char === "/" &&
      (prevKind === "start" ||
        prevKind === "punct" ||
        prevKind === "stmt-close" ||
        (prevKind === "word" && REGEX_PRECEDING_KEYWORDS.has(prevWord)))
    ) {
      let pos = index + 1;
      let inClass = false;
      let closed = false;
      while (pos < source.length && source[pos] !== "\n") {
        const current = source[pos];
        if (current === "\\") {
          pos += 2;
          continue;
        }
        if (current === "[") inClass = true;
        else if (current === "]") inClass = false;
        else if (current === "/" && !inClass) {
          closed = true;
          pos++;
          while (pos < source.length && /[a-zA-Z]/.test(source[pos])) pos++;
          break;
        }
        pos++;
      }
      if (closed) {
        maskRange(index, pos);
        index = pos;
        prevKind = "string";
        prevWord = "";
        prevPrevWord = "";
        prevPunct = "";
        prevEnd = index;
        atStatementStart = false;
        continue;
      }
    }

    // JSX opening tag or fragment in .jsx / .tsx
    if (jsx && char === "<" && next !== "=" && next !== "<") {
      const canStartJsx =
        prevKind === "start" ||
        prevKind === "punct" ||
        prevKind === "stmt-close" ||
        (prevKind === "word" && REGEX_PRECEDING_KEYWORDS.has(prevWord));
      if (canStartJsx) {
        const jsxTag = looksLikeJsxOpeningTag(source, index, prevPunct);
        if (jsxTag) {
          if (jsxTag.kind === "fragment") {
            maskRange(index, jsxTag.end);
            contextStack.push({ kind: "jsx-children" });
            index = jsxTag.end;
            continue;
          }
          maskRange(index, jsxTag.afterGeneric);
          contextStack.push({ kind: "jsx-tag" });
          index = jsxTag.afterGeneric;
          continue;
        }
      }
    }

    // TypeScript generic <...>
    if (char === "<" && next !== "=" && next !== "<") {
      const attachedWord = (prevKind === "word" || prevKind === "prop") && prevEnd === index;
      const afterTypeContext =
        (prevKind === "word" && TYPE_PRECEDING_KEYWORDS.has(prevWord)) ||
        (prevKind === "punct" &&
          (prevPunct === ":" ||
            prevPunct === "=" ||
            prevPunct === "(" ||
            prevPunct === "," ||
            prevPunct === "=>"));
      if (attachedWord || afterTypeContext) {
        const genericEnd = matchBalancedGeneric(source, index);
        if (genericEnd > index) {
          maskRange(index, genericEnd);
          index = genericEnd;
          prevKind = "close";
          prevWord = "";
          prevPrevWord = "";
          prevPunct = ">";
          prevEnd = index;
          atStatementStart = false;
          continue;
        }
      }
    }

    // Identifiers and keywords (plus TS interface / type declarations)
    if (isIdentStart(char)) {
      const start = index;
      index++;
      while (index < source.length && isIdentPart(source[index])) index++;
      const word = source.slice(start, index);
      const isDeclPrefix =
        atStatementStart ||
        prevKind === "start" ||
        prevPunct === ";" ||
        prevPunct === "{" ||
        prevPunct === "}" ||
        prevWord === "export" ||
        prevWord === "declare";

      if (word === "interface" && isDeclPrefix) {
        const namePos = skipWsAndComments(source, index);
        if (namePos > index && namePos < source.length && isIdentStart(source[namePos])) {
          let cursor = namePos;
          while (cursor < source.length && source[cursor] !== "{") {
            if (source[cursor] === "\n") break;
            cursor++;
          }
          if (source[cursor] === "{") {
            let depth = 0;
            let pos = cursor;
            while (pos < source.length) {
              if (source[pos] === "{") depth++;
              else if (source[pos] === "}" && --depth === 0) {
                pos++;
                break;
              }
              pos++;
            }
            maskRange(start, pos);
            index = pos;
            prevKind = "close";
            prevWord = "";
            prevPrevWord = "";
            prevPunct = "}";
            prevEnd = index;
            atStatementStart = true;
            continue;
          }
        }
      }

      if (word === "type" && isDeclPrefix) {
        const namePos = skipWsAndComments(source, index);
        if (namePos > index && namePos < source.length && isIdentStart(source[namePos])) {
          let cursor = namePos + 1;
          while (cursor < source.length && isIdentPart(source[cursor])) cursor++;
          cursor = skipWsAndComments(source, cursor);
          if (source[cursor] === "<") {
            const genEnd = matchBalancedGeneric(source, cursor);
            if (genEnd > cursor) cursor = skipWsAndComments(source, genEnd);
          }
          if (source[cursor] === "=" && source[cursor + 1] !== "=") {
            const end = findTypeAliasEnd(source, cursor + 1);
            maskRange(start, end);
            index = end;
            prevKind = "punct";
            prevWord = "";
            prevPrevWord = "";
            prevPunct = ";";
            prevEnd = index;
            atStatementStart = true;
            continue;
          }
        }
      }

      if ((word === "import" || word === "export") && isDeclPrefix) {
        const nextPos = skipWsAndComments(source, index);
        if (
          source.startsWith("type", nextPos) &&
          !isIdentPart(source[nextPos + 4] ?? "") &&
          nextPos + 4 < source.length
        ) {
          const afterType = skipWsAndComments(source, nextPos + 4);
          if (
            source[afterType] === "{" ||
            source[afterType] === "*" ||
            isIdentStart(source[afterType] ?? "")
          ) {
            const end = findTypeAliasEnd(source, afterType);
            maskRange(start, end);
            index = end;
            prevKind = "punct";
            prevWord = "";
            prevPrevWord = "";
            prevPunct = ";";
            prevEnd = index;
            atStatementStart = true;
            continue;
          }
        }
      }

      const isProp = prevKind === "punct" && prevPunct === ".";
      prevPrevWord = prevKind === "word" ? prevWord : "";
      prevKind = isProp ? "prop" : "word";
      prevWord = isProp ? "" : word;
      prevPunct = "";
      prevEnd = index;
      atStatementStart = false;
      continue;
    }

    // Numeric literals
    if (char >= "0" && char <= "9") {
      index++;
      while (index < source.length && /[0-9a-fA-FxXoObBn._]/.test(source[index])) {
        if (
          (source[index] === "e" || source[index] === "E") &&
          (source[index + 1] === "+" || source[index + 1] === "-")
        ) {
          index += 2;
          continue;
        }
        index++;
      }
      prevKind = "number";
      prevWord = "";
      prevPrevWord = "";
      prevPunct = "";
      prevEnd = index;
      atStatementStart = false;
      continue;
    }

    // Multi-char punctuation
    if (char === "=" && next === ">") {
      prevKind = "punct";
      prevWord = "";
      prevPrevWord = "";
      prevPunct = "=>";
      index += 2;
      prevEnd = index;
      atStatementStart = false;
      continue;
    }
    if ((char === "+" && next === "+") || (char === "-" && next === "-")) {
      prevKind = "close";
      prevWord = "";
      prevPrevWord = "";
      prevPunct = char + next;
      index += 2;
      prevEnd = index;
      atStatementStart = false;
      continue;
    }

    if (char === "(") {
      const isStmtHeader =
        prevKind === "word" &&
        (STATEMENT_PAREN_KEYWORDS.has(prevWord) ||
          (prevWord === "await" && prevPrevWord === "for"));
      parenStack.push(isStmtHeader);
      prevKind = "punct";
      prevWord = "";
      prevPrevWord = "";
      prevPunct = "(";
      atStatementStart = false;
    } else if (char === ")") {
      const isStmtHeader = parenStack.pop() ?? false;
      prevKind = isStmtHeader ? "stmt-close" : "close";
      prevWord = "";
      prevPrevWord = "";
      prevPunct = ")";
      atStatementStart = isStmtHeader;
    } else if (char === "]" || char === "}") {
      prevKind = "close";
      prevWord = "";
      prevPrevWord = "";
      prevPunct = char;
      atStatementStart = char === "}";
    } else {
      prevKind = "punct";
      prevWord = "";
      prevPrevWord = "";
      prevPunct = char;
      atStatementStart = char === ";" || char === "{";
    }
    index++;
    prevEnd = index;
  }

  const masked = out.join("");
  if (masked.length !== source.length) {
    throw new Error(
      `internal error: masked buffer length (${masked.length}) !== source length (${source.length})`,
    );
  }
  return masked;
}

function findStatementEnd(masked, start, limit) {
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  for (let index = start; index < limit; index++) {
    const char = masked[index];
    if (char === "(") parenDepth++;
    else if (char === ")") parenDepth = Math.max(0, parenDepth - 1);
    else if (char === "[") bracketDepth++;
    else if (char === "]") bracketDepth = Math.max(0, bracketDepth - 1);
    else if (char === "{") braceDepth++;
    else if (char === "}") {
      if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) return index;
      braceDepth = Math.max(0, braceDepth - 1);
    } else if (
      (char === ";" || char === "\n") &&
      parenDepth === 0 &&
      bracketDepth === 0 &&
      braceDepth === 0
    ) {
      return index;
    }
  }
  return limit;
}

function trimmedBounds(source, start, end) {
  let s = start;
  let e = end;
  while (s < e && /\s/.test(source[s])) s++;
  while (e > s && /\s/.test(source[e - 1])) e--;
  return [s, e];
}

function addCandidate(
  candidates,
  source,
  file,
  lines,
  start,
  end,
  replacement,
  operator,
  expectedOriginal,
) {
  if (start < 0 || end <= start || !lineIsSelected(source, start, lines)) return;
  const original = source.slice(start, end);
  if (expectedOriginal !== undefined && original !== expectedOriginal) {
    throw new Error(
      `mutation span mismatch in ${file}:${lineNumber(source, start)} for ${operator}: expected ${JSON.stringify(expectedOriginal)}, got ${JSON.stringify(original)}`,
    );
  }
  if (original === replacement) return;
  candidates.push({
    file,
    start,
    end,
    original,
    replacement,
    operator,
    line: lineNumber(source, start),
    snippet: `${original} -> ${replacement}`,
  });
}

function scanCatchBody(candidates, source, masked, file, lines, open, close, returnOp, throwOp) {
  const maskedBody = masked.slice(open + 1, close);
  const retMatch = /\breturn\b/.exec(maskedBody);
  if (retMatch) {
    const afterReturn = open + 1 + retMatch.index + retMatch[0].length;
    const stmtEnd = findStatementEnd(masked, afterReturn, close);
    const [exprStart, exprEnd] = trimmedBounds(source, afterReturn, stmtEnd);
    if (exprEnd > exprStart) {
      addCandidate(candidates, source, file, lines, exprStart, exprEnd, "undefined", returnOp);
    }
  }
  const throwMatch = /\bthrow\b/.exec(maskedBody);
  if (throwMatch && throwOp) {
    const throwStart = open + 1 + throwMatch.index;
    const stmtEnd = findStatementEnd(masked, throwStart + throwMatch[0].length, close);
    const endWithSemi = masked[stmtEnd] === ";" ? stmtEnd + 1 : stmtEnd;
    addCandidate(
      candidates,
      source,
      file,
      lines,
      throwStart,
      endWithSemi,
      "return undefined;",
      throwOp,
    );
  }
}

function scanMutants(file, source, lines) {
  const isJsx = /\.(?:jsx|tsx)$/i.test(file);
  const masked = maskNonMutatableCode(source, { jsx: isJsx });
  const candidates = [];
  const operators = [
    [/===/g, "!==", "predicate === to !=="],
    [/!==/g, "===", "predicate !== to ==="],
    [/&&/g, "||", "guard && to ||"],
    [/\|\|/g, "&&", "guard || to &&"],
    [/(?<![<])<(?![=<>/])/g, "<=", "boundary < to <="],
    [/(?<![<])<=/g, "<", "boundary <= to <"],
  ];
  for (const [pattern, replacement, operator] of operators) {
    for (const match of masked.matchAll(pattern))
      addCandidate(
        candidates,
        source,
        file,
        lines,
        match.index,
        match.index + match[0].length,
        replacement,
        operator,
        match[0],
      );
  }
  for (const match of masked.matchAll(/(?<!\+)(?<![\d_][eE])\+\s*1(?![\w.$])/g))
    addCandidate(
      candidates,
      source,
      file,
      lines,
      match.index,
      match.index + match[0].length,
      "+ 0",
      "boundary +1 to +0",
      match[0],
    );
  for (const match of masked.matchAll(/(?<!\+)(?<![\d_][eE])\+\s*0(?![\w.$])/g))
    addCandidate(
      candidates,
      source,
      file,
      lines,
      match.index,
      match.index + match[0].length,
      "+ 1",
      "boundary +0 to +1",
      match[0],
    );
  for (const match of masked.matchAll(/\breturn\s+(true|false)\b/g)) {
    addCandidate(
      candidates,
      source,
      file,
      lines,
      match.index + match[0].lastIndexOf(match[1]),
      match.index + match[0].length,
      match[1] === "true" ? "false" : "true",
      "boolean return flip",
      match[1],
    );
  }

  for (const match of masked.matchAll(/\bcatch\s*(?:\([^)]*\)\s*)?\{/g)) {
    const open = masked.indexOf("{", match.index);
    const close = findMatching(masked, open, "{", "}");
    if (close < 0) continue;
    scanCatchBody(
      candidates,
      source,
      masked,
      file,
      lines,
      open,
      close,
      "catch error branch to silent undefined",
      "catch throw to silent return",
    );
  }
  for (const match of masked.matchAll(
    /\.catch\s*\(\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/g,
  )) {
    const openParen = masked.indexOf("(", match.index);
    const closeParen = findMatching(masked, openParen, "(", ")");
    if (closeParen < 0) continue;
    const bodyStart = skipWsAndComments(source, match.index + match[0].length);
    if (bodyStart >= closeParen) continue;
    if (source[bodyStart] === "{") {
      const closeBrace = findMatching(masked, bodyStart, "{", "}");
      if (closeBrace < 0 || closeBrace > closeParen) continue;
      scanCatchBody(
        candidates,
        source,
        masked,
        file,
        lines,
        bodyStart,
        closeBrace,
        "promise catch to silent undefined",
        "catch throw to silent return",
      );
    } else {
      const [exprStart, exprEnd] = trimmedBounds(source, bodyStart, closeParen);
      if (exprEnd > exprStart) {
        addCandidate(
          candidates,
          source,
          file,
          lines,
          exprStart,
          exprEnd,
          "undefined",
          "promise catch to silent undefined",
        );
      }
    }
  }
  return candidates;
}

function interleaveByOperator(candidates) {
  const buckets = new Map();
  for (const candidate of candidates) {
    let list = buckets.get(candidate.operator);
    if (!list) {
      list = [];
      buckets.set(candidate.operator, list);
    }
    list.push(candidate);
  }
  const ordered = [];
  let remaining = true;
  while (remaining) {
    remaining = false;
    for (const list of buckets.values()) {
      if (list.length > 0) {
        ordered.push(list.shift());
        if (list.length > 0) remaining = true;
      }
    }
  }
  return ordered;
}

const SKIP_COPY_ENTRIES = new Set([".git", ".venv", ".ruff_cache", "target"]);

function copyIsolated(source, target) {
  // Prefer copy-on-write clones, then fall back to ordinary copies. Both are
  // isolated inodes. Hard links are intentionally avoided because a test that
  // writes an unrelated file could otherwise dirty the live checkout.
  for (const args of [
    ["-ac", source, target],
    ["-a", "--reflink=auto", source, target],
    ["-a", source, target],
  ]) {
    try {
      execFileSync("cp", args, { stdio: "ignore" });
      return;
    } catch {
      rmSync(target, { recursive: true, force: true });
    }
  }
  throw new Error(`failed to copy ${source} into isolated mutation sandbox`);
}

function selfContainedPackageRoot(file) {
  let current = dirname(resolve(root, file));
  while (current !== root && current.startsWith(`${root}/`)) {
    const manifestPath = join(current, "package.json");
    if (existsSync(manifestPath)) {
      try {
        const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
        const hasDeps = [
          "dependencies",
          "devDependencies",
          "peerDependencies",
          "optionalDependencies",
        ].some((field) => manifest[field] && Object.keys(manifest[field]).length > 0);
        return hasDeps ? null : relative(root, current);
      } catch {
        return null;
      }
    }
    current = dirname(current);
  }
  return null;
}

function copyRepository(destination, extraFiles) {
  const packageRoots = extraFiles.map((file) => selfContainedPackageRoot(file));
  if (packageRoots.length > 0 && packageRoots.every(Boolean)) {
    for (const pkgRel of new Set(packageRoots)) {
      const target = join(destination, pkgRel);
      mkdirSync(dirname(target), { recursive: true });
      copyIsolated(join(root, pkgRel), target);
    }
    for (const entry of readdirSync(root)) {
      if (SKIP_COPY_ENTRIES.has(entry)) continue;
      const source = join(root, entry);
      if (statSync(source).isFile()) copyIsolated(source, join(destination, entry));
    }
    return;
  }
  for (const entry of readdirSync(root)) {
    if (SKIP_COPY_ENTRIES.has(entry)) continue;
    copyIsolated(join(root, entry), join(destination, entry));
  }
}

const SIGNAL_NUMBERS = { SIGINT: 2, SIGTERM: 15 };
let activeChildPid = null;
let activeBaseDir = null;
let activeCheckFile = null;
let shuttingDown = false;
let syntaxCheckSeq = 0;

function killProcessGroup(pid, signal) {
  if (!pid) return;
  try {
    process.kill(-pid, signal);
  } catch (err) {
    if (err?.code !== "ESRCH") {
      try {
        process.kill(pid, signal);
      } catch {
        // already exited
      }
    }
  }
}

function isProcessGroupAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    return err?.code !== "ESRCH";
  }
}

function delayMs(ms) {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}

async function terminateProcessGroup(pid, graceMs = 200) {
  if (!pid) return;
  killProcessGroup(pid, "SIGTERM");
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline && isProcessGroupAlive(pid)) {
    await delayMs(20);
  }
  if (isProcessGroupAlive(pid)) {
    killProcessGroup(pid, "SIGKILL");
    const killDeadline = Date.now() + 100;
    while (Date.now() < killDeadline && isProcessGroupAlive(pid)) {
      await delayMs(10);
    }
  }
}

function runCommand(cwd, command, timeoutMs) {
  return new Promise((resolveRun) => {
    const child = spawn("/bin/sh", ["-c", command], {
      cwd,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    activeChildPid = child.pid ?? null;
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let spawnError = null;
    let killTimer = null;
    let settled = false;

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk) => {
      stdout = (stdout + chunk).slice(-3000);
    });
    child.stderr?.on("data", (chunk) => {
      stderr = (stderr + chunk).slice(-3000);
    });

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      if (child.pid) {
        killProcessGroup(child.pid, "SIGTERM");
        killTimer = setTimeout(() => {
          killProcessGroup(child.pid, "SIGKILL");
        }, 200);
      }
    }, timeoutMs);

    const finish = (status, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      const pid = child.pid;
      if (activeChildPid === pid) activeChildPid = null;
      if (timedOut && pid) killProcessGroup(pid, "SIGKILL");
      resolveRun({
        passed: status === 0 && !timedOut && !spawnError && !signal,
        timedOut,
        status,
        signal,
        stdout,
        stderr,
        output: `${stdout}${stderr}`.slice(-3000),
      });
    };

    child.on("error", (err) => {
      spawnError = err;
      finish(null, null);
    });
    child.on("close", (code, signal) => {
      finish(code, signal);
    });
  });
}

let cachedJsxValidator = undefined;
const scriptDir = dirname(fileURLToPath(import.meta.url));

function parseJsxTagName(source, start) {
  if (!isIdentStart(source[start] ?? "")) return null;
  let cursor = start + 1;
  while (cursor < source.length && (isIdentPart(source[cursor]) || source[cursor] === "-")) {
    cursor++;
  }
  if (source[cursor] === ":") {
    const nsStart = cursor + 1;
    if (!isIdentStart(source[nsStart] ?? "")) return null;
    cursor = nsStart + 1;
    while (cursor < source.length && (isIdentPart(source[cursor]) || source[cursor] === "-")) {
      cursor++;
    }
    if (source[cursor] === ":" || source[cursor] === ".") return null;
    return {
      name: source.slice(start, cursor),
      end: cursor,
      isNamespaced: true,
      isMember: false,
    };
  }
  let isMember = false;
  if (source[cursor] === ".") {
    if (source.slice(start, cursor).includes("-")) return null;
    isMember = true;
    while (source[cursor] === ".") {
      const segStart = cursor + 1;
      if (!isIdentStart(source[segStart] ?? "")) return null;
      cursor = segStart + 1;
      while (cursor < source.length && isIdentPart(source[cursor])) cursor++;
    }
    if (source[cursor] === ":" || source[cursor] === "-") return null;
  }
  return {
    name: source.slice(start, cursor),
    end: cursor,
    isNamespaced: false,
    isMember,
  };
}

function matchTsxGenericParamList(source, start, prevPunct) {
  if (source[start] !== "<" || source[start + 1] === ">") return -1;
  if (!isIdentStart(source[start + 1] ?? "")) return -1;
  let nameEnd = start + 2;
  while (nameEnd < source.length && isIdentPart(source[nameEnd])) nameEnd++;
  const tagName = source.slice(start + 1, nameEnd);
  const cursor = skipWsAndComments(source, nameEnd);
  if (source[cursor] === "," || source[cursor] === "=") {
    return matchBalancedGeneric(source, start);
  }
  if (tagName === "const" && cursor > nameEnd && isIdentStart(source[cursor] ?? "")) {
    return matchBalancedGeneric(source, start);
  }
  if (source.startsWith("extends", cursor) && !isIdentPart(source[cursor + 7] ?? "")) {
    return matchBalancedGeneric(source, start);
  }
  if (
    source[cursor] === ">" &&
    (prevPunct === ":" ||
      prevPunct === "=" ||
      prevPunct === "(" ||
      prevPunct === "," ||
      prevPunct === "|" ||
      prevPunct === "&")
  ) {
    const afterGt = skipWsAndComments(source, cursor + 1);
    if (source[afterGt] === "(") {
      const closeParen = findBalancedDelimiter(source, afterGt, "(", ")");
      if (closeParen > afterGt) {
        const afterParen = skipWsAndComments(source, closeParen + 1);
        if (
          (source[afterParen] === "=" && source[afterParen + 1] === ">") ||
          source[afterParen] === ":"
        ) {
          return cursor + 1;
        }
      }
    }
  }
  return -1;
}

function desugarJsxElement(source, start, { tsx }) {
  if (source[start] !== "<") return null;
  let cursor = start + 1;
  let tagName = "";
  let tagExpr = "null";
  const propEntries = [];

  if (source[cursor] === ">") {
    // Fragment: <>...</>
    cursor++;
  } else {
    const parsedTag = parseJsxTagName(source, cursor);
    if (!parsedTag) return null;
    tagName = parsedTag.name;
    cursor = parsedTag.end;
    const isIntrinsic =
      !parsedTag.isMember &&
      (parsedTag.isNamespaced || tagName.includes("-") || (tagName[0] >= "a" && tagName[0] <= "z"));
    tagExpr = isIntrinsic ? JSON.stringify(tagName) : tagName;

    // Optional TSX generic type arguments on a component tag: <List<Item> ... />
    if (tsx) {
      const afterName = skipWsAndComments(source, cursor);
      if (source[afterName] === "<") {
        const genEnd = matchBalancedGeneric(source, afterName, { allowJsxAttr: true });
        if (genEnd > afterName) {
          if (!isIntrinsic) tagExpr = `${tagExpr}${source.slice(afterName, genEnd)}`;
          cursor = genEnd;
        }
      }
    }

    // Parse opening tag attributes until `>` or `/>`
    while (cursor < source.length) {
      cursor = skipWsAndComments(source, cursor);
      if (cursor >= source.length) return null;
      const ch = source[cursor];
      if (ch === "/" && source[cursor + 1] === ">") {
        const propsExpr = propEntries.length ? `{ ${propEntries.join(", ")} }` : "null";
        return { code: `(__jsx(${tagExpr}, ${propsExpr}))`, nextIndex: cursor + 2 };
      }
      if (ch === ">") {
        cursor++;
        break;
      }
      if (ch === "{") {
        const innerStart = skipWsAndComments(source, cursor + 1);
        if (!source.startsWith("...", innerStart)) return null;
        const spreadExpr = desugarCode(source, innerStart + 3, source.length, {
          tsx,
          stopAtBrace: true,
        });
        if (!spreadExpr || source[spreadExpr.nextIndex] !== "}") return null;
        if (skipWsAndComments(spreadExpr.code, 0) >= spreadExpr.code.length) return null;
        propEntries.push(`...(${spreadExpr.code})`);
        cursor = spreadExpr.nextIndex + 1;
        continue;
      }
      if (isIdentStart(ch)) {
        const attrStart = cursor;
        cursor++;
        while (
          cursor < source.length &&
          (isIdentPart(source[cursor]) || source[cursor] === "-" || source[cursor] === ":")
        ) {
          cursor++;
        }
        const attrName = source.slice(attrStart, cursor);
        cursor = skipWsAndComments(source, cursor);
        if (source[cursor] === "=") {
          cursor = skipWsAndComments(source, cursor + 1);
          const valChar = source[cursor];
          if (valChar === '"' || valChar === "'") {
            const valStart = cursor + 1;
            cursor = valStart;
            while (cursor < source.length && source[cursor] !== valChar) cursor++;
            if (cursor >= source.length) return null;
            const rawVal = source.slice(valStart, cursor);
            cursor++;
            propEntries.push(`${JSON.stringify(attrName)}: ${JSON.stringify(rawVal)}`);
          } else if (valChar === "{") {
            const attrExpr = desugarCode(source, cursor + 1, source.length, {
              tsx,
              stopAtBrace: true,
            });
            if (!attrExpr || source[attrExpr.nextIndex] !== "}") return null;
            if (skipWsAndComments(attrExpr.code, 0) >= attrExpr.code.length) return null;
            propEntries.push(`${JSON.stringify(attrName)}: (${attrExpr.code})`);
            cursor = attrExpr.nextIndex + 1;
          } else if (valChar === "<") {
            const nestedAttr = desugarJsxElement(source, cursor, { tsx });
            if (!nestedAttr) return null;
            propEntries.push(`${JSON.stringify(attrName)}: ${nestedAttr.code}`);
            cursor = nestedAttr.nextIndex;
          } else {
            return null;
          }
        } else {
          propEntries.push(`${JSON.stringify(attrName)}: true`);
        }
        continue;
      }
      return null;
    }
  }

  // Parse children until matching closing tag (`</TagName>` or `</>`)
  const propsExpr = propEntries.length ? `{ ${propEntries.join(", ")} }` : "null";
  const childExprs = [];
  let textStart = cursor;

  while (cursor < source.length) {
    const ch = source[cursor];
    if (ch === "}" || ch === ">") return null;
    if (ch === "{") {
      if (cursor > textStart) childExprs.push(JSON.stringify(source.slice(textStart, cursor)));
      const childExpr = desugarCode(source, cursor + 1, source.length, {
        tsx,
        stopAtBrace: true,
      });
      if (!childExpr || source[childExpr.nextIndex] !== "}") return null;
      if (skipWsAndComments(childExpr.code, 0) < childExpr.code.length) {
        childExprs.push(`(${childExpr.code})`);
      }
      cursor = childExpr.nextIndex + 1;
      textStart = cursor;
      continue;
    }
    if (ch === "<" && source[cursor + 1] === "/") {
      if (cursor > textStart) childExprs.push(JSON.stringify(source.slice(textStart, cursor)));
      let closePos = skipWsAndComments(source, cursor + 2);
      if (tagName === "") {
        if (source[closePos] !== ">") return null;
        const args = [tagExpr, propsExpr, ...childExprs].join(", ");
        return { code: `(__jsx(${args}))`, nextIndex: closePos + 1 };
      }
      const closeTag = parseJsxTagName(source, closePos);
      if (!closeTag || closeTag.name !== tagName) return null;
      closePos = skipWsAndComments(source, closeTag.end);
      if (source[closePos] !== ">") return null;
      const args = [tagExpr, propsExpr, ...childExprs].join(", ");
      return { code: `(__jsx(${args}))`, nextIndex: closePos + 1 };
    }
    if (ch === "<") {
      if (cursor > textStart) childExprs.push(JSON.stringify(source.slice(textStart, cursor)));
      const nestedChild = desugarJsxElement(source, cursor, { tsx });
      if (!nestedChild) return null;
      childExprs.push(nestedChild.code);
      cursor = nestedChild.nextIndex;
      textStart = cursor;
      continue;
    }
    cursor++;
  }
  return null;
}

function desugarCode(source, start, end, { tsx = false, stopAtBrace = false } = {}) {
  const out = [];
  let prevKind = "start";
  let prevWord = "";
  let prevPrevWord = "";
  let prevPunct = "";
  const parenStack = [];
  let braceDepth = 0;

  let index = start;
  while (index < end) {
    const char = source[index];
    const next = source[index + 1];

    if (char === " " || char === "\t" || char === "\r" || char === "\n") {
      out.push(char);
      index++;
      continue;
    }

    // Line comment
    if (char === "/" && next === "/") {
      const commentStart = index;
      index += 2;
      while (index < end && source[index] !== "\n") index++;
      out.push(source.slice(commentStart, index));
      continue;
    }

    // Block comment
    if (char === "/" && next === "*") {
      const commentStart = index;
      index += 2;
      let closed = false;
      while (index + 1 < end) {
        if (source[index] === "*" && source[index + 1] === "/") {
          index += 2;
          closed = true;
          break;
        }
        index++;
      }
      if (!closed) return null;
      out.push(source.slice(commentStart, index));
      continue;
    }

    // Single or double quoted string
    if (char === "'" || char === '"') {
      const strStart = index;
      const quote = char;
      index++;
      while (index < end) {
        if (source[index] === "\\") index += 2;
        else if (source[index] === quote) {
          index++;
          break;
        } else {
          index++;
        }
      }
      out.push(source.slice(strStart, Math.min(index, end)));
      prevKind = "string";
      prevWord = "";
      prevPrevWord = "";
      prevPunct = "";
      continue;
    }

    // Template literal (recursively desugars JSX inside ${...})
    if (char === "`") {
      out.push("`");
      index++;
      while (index < end) {
        const tChar = source[index];
        const tNext = source[index + 1];
        if (tChar === "\\") {
          out.push(source.slice(index, Math.min(end, index + 2)));
          index += 2;
          continue;
        }
        if (tChar === "$" && tNext === "{") {
          out.push("${");
          const expr = desugarCode(source, index + 2, end, { tsx, stopAtBrace: true });
          if (!expr || source[expr.nextIndex] !== "}") return null;
          out.push(expr.code, "}");
          index = expr.nextIndex + 1;
          continue;
        }
        out.push(tChar);
        index++;
        if (tChar === "`") break;
      }
      prevKind = "string";
      prevWord = "";
      prevPrevWord = "";
      prevPunct = "";
      continue;
    }

    // Braces
    if (char === "{") {
      braceDepth++;
      out.push("{");
      prevKind = "punct";
      prevWord = "";
      prevPrevWord = "";
      prevPunct = "{";
      index++;
      continue;
    }
    if (char === "}") {
      if (stopAtBrace && braceDepth === 0) {
        return { code: out.join(""), nextIndex: index };
      }
      braceDepth = Math.max(0, braceDepth - 1);
      out.push("}");
      prevKind = "close";
      prevWord = "";
      prevPrevWord = "";
      prevPunct = "}";
      index++;
      continue;
    }

    // Regex literal vs division
    if (
      char === "/" &&
      (prevKind === "start" ||
        prevKind === "punct" ||
        prevKind === "stmt-close" ||
        (prevKind === "word" && REGEX_PRECEDING_KEYWORDS.has(prevWord)))
    ) {
      let pos = index + 1;
      let inClass = false;
      let closed = false;
      while (pos < end && source[pos] !== "\n") {
        const current = source[pos];
        if (current === "\\") {
          pos += 2;
          continue;
        }
        if (current === "[") inClass = true;
        else if (current === "]") inClass = false;
        else if (current === "/" && !inClass) {
          closed = true;
          pos++;
          while (pos < end && /[a-zA-Z]/.test(source[pos])) pos++;
          break;
        }
        pos++;
      }
      if (closed) {
        out.push(source.slice(index, pos));
        index = pos;
        prevKind = "string";
        prevWord = "";
        prevPrevWord = "";
        prevPunct = "";
        continue;
      }
    }

    // JSX opening tag or fragment vs TSX generic parameter list
    if (char === "<" && next !== "=" && next !== "<") {
      const canStartJsx =
        prevKind === "start" ||
        prevKind === "punct" ||
        prevKind === "stmt-close" ||
        (prevKind === "word" && REGEX_PRECEDING_KEYWORDS.has(prevWord));
      if (canStartJsx && (next === ">" || isIdentStart(next ?? ""))) {
        if (tsx) {
          const genericEnd = matchTsxGenericParamList(source, index, prevPunct);
          if (genericEnd > index) {
            out.push(source.slice(index, genericEnd));
            index = genericEnd;
            prevKind = "close";
            prevWord = "";
            prevPrevWord = "";
            prevPunct = ">";
            continue;
          }
        }
        const jsxEl = desugarJsxElement(source, index, { tsx });
        if (!jsxEl) return null;
        out.push(jsxEl.code);
        index = jsxEl.nextIndex;
        prevKind = "close";
        prevWord = "";
        prevPrevWord = "";
        prevPunct = ")";
        continue;
      }
    }

    // Identifiers and keywords
    if (isIdentStart(char)) {
      const wordStart = index;
      index++;
      while (index < end && isIdentPart(source[index])) index++;
      const word = source.slice(wordStart, index);
      out.push(word);
      const isProp = prevKind === "punct" && prevPunct === ".";
      prevPrevWord = prevKind === "word" ? prevWord : "";
      prevKind = isProp ? "prop" : "word";
      prevWord = isProp ? "" : word;
      prevPunct = "";
      continue;
    }

    // Numeric literals
    if (char >= "0" && char <= "9") {
      const numStart = index;
      index++;
      while (index < end && /[0-9a-fA-FxXoObBn._]/.test(source[index])) {
        if (
          (source[index] === "e" || source[index] === "E") &&
          (source[index + 1] === "+" || source[index + 1] === "-")
        ) {
          index += 2;
          continue;
        }
        index++;
      }
      out.push(source.slice(numStart, index));
      prevKind = "number";
      prevWord = "";
      prevPrevWord = "";
      prevPunct = "";
      continue;
    }

    // Multi-char punctuation
    if (char === "=" && next === ">") {
      out.push("=>");
      prevKind = "punct";
      prevWord = "";
      prevPrevWord = "";
      prevPunct = "=>";
      index += 2;
      continue;
    }
    if ((char === "+" && next === "+") || (char === "-" && next === "-")) {
      out.push(char + next);
      prevKind = "close";
      prevWord = "";
      prevPrevWord = "";
      prevPunct = char + next;
      index += 2;
      continue;
    }

    if (char === "(") {
      const isStmtHeader =
        prevKind === "word" &&
        (STATEMENT_PAREN_KEYWORDS.has(prevWord) ||
          (prevWord === "await" && prevPrevWord === "for"));
      parenStack.push(isStmtHeader);
      out.push("(");
      prevKind = "punct";
      prevWord = "";
      prevPrevWord = "";
      prevPunct = "(";
    } else if (char === ")") {
      const isStmtHeader = parenStack.pop() ?? false;
      out.push(")");
      prevKind = isStmtHeader ? "stmt-close" : "close";
      prevWord = "";
      prevPrevWord = "";
      prevPunct = ")";
    } else if (char === "]") {
      out.push("]");
      prevKind = "close";
      prevWord = "";
      prevPrevWord = "";
      prevPunct = "]";
    } else {
      out.push(char);
      prevKind = "punct";
      prevWord = "";
      prevPrevWord = "";
      prevPunct = char;
    }
    index++;
  }

  return { code: out.join(""), nextIndex: index };
}

export function desugarJsx(source, { tsx = false } = {}) {
  const result = desugarCode(source, 0, source.length, { tsx, stopAtBrace: false });
  if (!result || result.nextIndex !== source.length) return null;
  return result.code;
}

export async function validateJsxSyntaxWithNode(
  source,
  { tsx = false, cwd = root, filePath = tsx ? "module.tsx" : "module.jsx" } = {},
) {
  const desugared = desugarJsx(source, { tsx });
  if (desugared === null) return false;
  let js = desugared;
  if (tsx) {
    try {
      js = stripTypeScriptTypes(desugared, { mode: "transform" });
    } catch {
      return false;
    }
  }
  try {
    new vm.Script(js, { filename: filePath });
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const isEsmOnlyError =
      /Cannot use import statement outside a module|Unexpected token ['"]export['"]|Cannot use ['"]import\.meta['"] outside a module|await is only valid in async functions|export declarations may only appear at top level/.test(
        msg,
      );
    if (!isEsmOnlyError) return false;
  }
  const checkFile = join(
    tmpdir(),
    `areal-mutation-jsx-check-${process.pid}-${Date.now()}-${++syntaxCheckSeq}.mjs`,
  );
  activeCheckFile = checkFile;
  try {
    writeFileSync(checkFile, js);
    return await runSpawnSyntaxCheck(cwd, process.execPath, ["--check", checkFile]);
  } finally {
    if (activeCheckFile === checkFile) activeCheckFile = null;
    rmSync(checkFile, { force: true });
  }
}

function resolveOptionalModule(name, searchDirs) {
  for (const dir of searchDirs) {
    try {
      const req = createRequire(join(dir, "package.json"));
      return req(name);
    } catch {
      // try next search dir
    }
  }
  return null;
}

function getJsxValidator(cwd) {
  if (cachedJsxValidator !== undefined) return cachedJsxValidator;
  const searchDirs = Array.from(new Set([cwd, root, scriptDir, dirname(scriptDir)]));
  const ts = resolveOptionalModule("typescript", searchDirs);
  if (ts?.transpileModule) {
    cachedJsxValidator = { kind: "typescript", ts };
    return cachedJsxValidator;
  }
  const esbuild = resolveOptionalModule("esbuild", searchDirs);
  if (esbuild?.transformSync) {
    cachedJsxValidator = { kind: "esbuild", esbuild };
    return cachedJsxValidator;
  }
  try {
    execFileSync("bun", ["--version"], { stdio: "ignore" });
    cachedJsxValidator = { kind: "bun" };
    return cachedJsxValidator;
  } catch {
    cachedJsxValidator = { kind: "node-desugar" };
    return cachedJsxValidator;
  }
}

function runSpawnSyntaxCheck(cwd, command, args) {
  return new Promise((resolveCheck) => {
    const child = spawn(command, args, {
      cwd,
      detached: true,
      stdio: ["ignore", "ignore", "pipe"],
    });
    activeChildPid = child.pid ?? null;
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      if (activeChildPid === child.pid) activeChildPid = null;
      resolveCheck(ok);
    };
    child.on("error", () => finish(false));
    child.on("close", (code) => finish(code === 0));
  });
}

function checkFileSyntax(cwd, filePath) {
  const fullPath = join(cwd, filePath);
  if (/\.(?:[cm]?js|[cm]?ts)$/.test(filePath)) {
    return runSpawnSyntaxCheck(cwd, process.execPath, ["--check", fullPath]);
  }
  if (/\.(?:jsx|tsx)$/.test(filePath)) {
    const validator = getJsxValidator(cwd);
    const isTsx = filePath.endsWith(".tsx");
    if (validator.kind === "typescript") {
      try {
        const source = readFileSync(fullPath, "utf8");
        const { ts } = validator;
        const result = ts.transpileModule(source, {
          fileName: fullPath,
          reportDiagnostics: true,
          compilerOptions: {
            jsx: ts.JsxEmit.Preserve,
            target: ts.ScriptTarget.ESNext,
            module: ts.ModuleKind.ESNext,
            allowJs: true,
          },
        });
        const hasError = (result.diagnostics ?? []).some(
          (diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error,
        );
        return Promise.resolve(!hasError);
      } catch {
        return Promise.resolve(false);
      }
    }
    if (validator.kind === "esbuild") {
      try {
        const source = readFileSync(fullPath, "utf8");
        validator.esbuild.transformSync(source, {
          loader: isTsx ? "tsx" : "jsx",
          sourcefile: fullPath,
        });
        return Promise.resolve(true);
      } catch {
        return Promise.resolve(false);
      }
    }
    if (validator.kind === "bun") {
      return runSpawnSyntaxCheck(cwd, "bun", [
        "-e",
        'import { readFileSync } from "node:fs"; new Bun.Transpiler({ loader: process.argv[1] }).transformSync(readFileSync(process.argv[2], "utf8"));',
        isTsx ? "tsx" : "jsx",
        fullPath,
      ]);
    }
    try {
      const source = readFileSync(fullPath, "utf8");
      return validateJsxSyntaxWithNode(source, { tsx: isTsx, cwd, filePath: fullPath });
    } catch {
      return Promise.resolve(false);
    }
  }
  // Fail closed on any extension without a syntax validator.
  return Promise.resolve(false);
}

function isSyntaxErrorOutput(stderr) {
  return /\bSyntaxError\b|ERR_INVALID_TYPESCRIPT_SYNTAX|ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX|\bBuildMessage\b|Expected JSX |Transform failed with \d+ error/.test(
    stderr ?? "",
  );
}

function applyMutation(shadow, mutation) {
  const path = join(shadow, mutation.file);
  const source = readFileSync(path, "utf8");
  const actual = source.slice(mutation.start, mutation.end);
  if (actual !== mutation.original) {
    throw new Error(
      `mutation target mismatch in ${mutation.file}:${mutation.line}: expected ${JSON.stringify(mutation.original)}, found ${JSON.stringify(actual)}`,
    );
  }
  // Unlink before writing so a killed/interrupted run can never modify a shared inode.
  rmSync(path);
  writeFileSync(
    path,
    source.slice(0, mutation.start) + mutation.replacement + source.slice(mutation.end),
  );
  return source;
}

function defaultTestCommand(files) {
  return files.length > 0 && files.every((file) => file.startsWith("clients/client-ts/"))
    ? "npm --prefix clients/client-ts test"
    : "npm test";
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const files = options.files.length
    ? options.files.map((file) => relative(root, resolve(root, file)))
    : git(["diff", "--name-only", options.base, "--"]).split("\n").filter(Boolean);
  const testCommand = options.testCmd ?? defaultTestCommand(files);
  const candidates = [];
  for (const file of files) {
    if (/\.test\.[^.]+$/.test(file)) continue;
    if (!/\.(?:[cm]?js|ts|tsx|jsx)$/.test(file)) continue;
    const path = join(root, file);
    let source;
    try {
      source = readFileSync(path, "utf8");
    } catch {
      continue;
    }
    for (const mutation of scanMutants(file, source, changedLines(file, options.base)))
      candidates.push(mutation);
  }
  const orderedCandidates = interleaveByOperator(candidates);
  const baseDir = mkdtempSync(join(tmpdir(), "areal-mutation-baseline-"));
  activeBaseDir = baseDir;

  const handleSignal = (signalName) => {
    if (shuttingDown) return;
    shuttingDown = true;
    const signum = SIGNAL_NUMBERS[signalName] ?? 15;
    const pid = activeChildPid;
    const dir = activeBaseDir;
    const checkFile = activeCheckFile;
    activeBaseDir = null;
    activeCheckFile = null;
    void (async () => {
      if (pid) await terminateProcessGroup(pid, 200);
      if (checkFile) rmSync(checkFile, { force: true });
      if (dir) rmSync(dir, { recursive: true, force: true });
      process.exit(128 + signum);
    })();
  };
  const onSigInt = () => handleSignal("SIGINT");
  const onSigTerm = () => handleSignal("SIGTERM");
  process.on("SIGINT", onSigInt);
  process.on("SIGTERM", onSigTerm);

  let evaluated = 0;
  let killed = 0;
  let baselineFailed = false;
  let baselineError = undefined;
  const survivors = [];
  try {
    copyRepository(baseDir, files);
    const baseline = await runCommand(baseDir, testCommand, options.timeoutMs);
    if (shuttingDown) return;
    if (!baseline.passed) {
      baselineFailed = true;
      baselineError = `baseline failed (status=${baseline.status ?? "signal"})`;
      console.error(
        `mutation gate baseline failed before mutants (status=${baseline.status ?? "signal"})`,
      );
      console.error(baseline.output);
    } else {
      const shadow = baseDir;
      for (const mutant of orderedCandidates) {
        if (shuttingDown || evaluated >= options.maxMutants) break;
        const original = applyMutation(shadow, mutant);
        const validSyntax = await checkFileSyntax(shadow, mutant.file);
        if (shuttingDown) {
          writeFileSync(join(shadow, mutant.file), original);
          break;
        }
        if (!validSyntax) {
          writeFileSync(join(shadow, mutant.file), original);
          continue;
        }
        const result = await runCommand(shadow, testCommand, options.timeoutMs);
        writeFileSync(join(shadow, mutant.file), original);
        if (shuttingDown) break;
        if (!result.passed && !result.timedOut && isSyntaxErrorOutput(result.stderr)) {
          continue;
        }
        evaluated++;
        if (result.passed) survivors.push({ ...mutant, id: evaluated, result });
        else killed++;
      }
    }
  } finally {
    process.off("SIGINT", onSigInt);
    process.off("SIGTERM", onSigTerm);
    if (activeCheckFile) {
      rmSync(activeCheckFile, { force: true });
      activeCheckFile = null;
    }
    if (activeBaseDir) {
      rmSync(activeBaseDir, { recursive: true, force: true });
      activeBaseDir = null;
    }
  }
  if (shuttingDown) return;
  if (baselineFailed) {
    console.log(
      JSON.stringify({
        total: 0,
        killed: 0,
        survived: 0,
        killRate: 0,
        maxMutants: options.maxMutants,
        testCommand,
        baselineFailed: true,
        error: baselineError,
      }),
    );
    process.exitCode = 1;
    return;
  }
  for (const mutant of survivors) {
    console.error(`SURVIVED ${mutant.file}:${mutant.line} operator=${mutant.operator}`);
    console.error(`  diff: ${mutant.snippet}`);
  }
  const summary = {
    total: evaluated,
    killed,
    survived: survivors.length,
    killRate: evaluated ? killed / evaluated : 1,
    maxMutants: options.maxMutants,
    testCommand,
  };
  console.log(JSON.stringify(summary));
  if (survivors.length || !evaluated) process.exitCode = 1;
}

const isDirectRun = (() => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
})();

if (isDirectRun) {
  main().catch((cause) => {
    usage();
    const message = cause instanceof Error ? cause.message : String(cause);
    console.error(message);
    if (!shuttingDown) {
      console.log(
        JSON.stringify({
          total: 0,
          killed: 0,
          survived: 0,
          killRate: 0,
          error: message,
        }),
      );
    }
    process.exitCode = 1;
  });
}
