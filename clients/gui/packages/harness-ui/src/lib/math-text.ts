/* Adapted from ZCode packages/ui/src/components/ai-elements/message.tsx.
 * Retains the existing currency/code exclusions; see clients/gui/renderer/ZCODE-LICENSE. */
const markdownFencePattern = /^(?: {0,3})(`{3,}|~{3,})/;
const likelyMathSyntaxPattern = /[\\{}^_=+\-*/<>|()[\]∇∂∫∑√∞≈≠≤≥±×÷πΠα-ωΑ-Ω]/u;
const texCommandPattern = /\\[A-Za-z]+/;
const simpleMathIdentifierPattern = /^(?:[A-Za-z]|[a-z][A-Za-z0-9]{1,2}|\d+(?:\.\d+)?)$/;
const compactCurrencyRangePrefixPattern = /^(?:\d[\d,]*(?:\.\d+)?|\.\d+)[+\-*/]$/;
const compactCurrencyAmountStartPattern = /^(?:\d|\.\d)/;
const shellVariablePrefixPattern =
  /^(?:[A-Za-z_][A-Za-z0-9_]*|\{[A-Za-z_][A-Za-z0-9_]*\})[^$\s]*[/_+\-=:.]$/;
const shellVariableStartPattern = /^(?:[A-Za-z_][A-Za-z0-9_]*|\{[A-Za-z_][A-Za-z0-9_]*\})/;

function getMarkdownFence(line: string): { marker: string; length: number } | null {
  const match = markdownFencePattern.exec(line);

  if (!match) {
    return null;
  }

  const sequence = match[1] ?? "";
  return {
    marker: sequence[0] ?? "",
    length: sequence.length,
  };
}

function isEscapedMarkdownCharacter(text: string, index: number): boolean {
  let slashCount = 0;

  for (let cursor = index - 1; cursor >= 0 && text[cursor] === "\\"; cursor--) {
    slashCount++;
  }

  return slashCount % 2 === 1;
}

function isSingleDollarDelimiter(text: string, index: number): boolean {
  return (
    text[index] === "$" &&
    text[index - 1] !== "$" &&
    text[index + 1] !== "$" &&
    !isEscapedMarkdownCharacter(text, index)
  );
}

function findClosingSingleDollarDelimiter(text: string, startIndex: number): number {
  for (let index = startIndex; index < text.length; index++) {
    if (isSingleDollarDelimiter(text, index)) {
      return index;
    }
  }

  return -1;
}

function isLikelySingleDollarMath(content: string): boolean {
  if (!content || content !== content.trim() || /[\r\n]/.test(content)) {
    return false;
  }

  if (texCommandPattern.test(content) || likelyMathSyntaxPattern.test(content)) {
    return true;
  }

  if (!/\s/.test(content) && simpleMathIdentifierPattern.test(content)) {
    return true;
  }

  return false;
}

function isLikelyCompactCurrencyRangeText(
  text: string,
  closingIndex: number,
  content: string,
): boolean {
  if (!compactCurrencyRangePrefixPattern.test(content)) {
    return false;
  }

  return compactCurrencyAmountStartPattern.test(text.slice(closingIndex + 1));
}

function isLikelyShellVariableSequence(
  text: string,
  closingIndex: number,
  content: string,
): boolean {
  if (!shellVariablePrefixPattern.test(content)) {
    return false;
  }

  return shellVariableStartPattern.test(text.slice(closingIndex + 1));
}

function normalizeSingleDollarMathInText(text: string): string {
  const firstDollar = text.indexOf("$");
  if (firstDollar === -1) {
    return text;
  }

  let output = "";
  let chunkStart = 0;

  for (let index = firstDollar; index < text.length; index++) {
    if (text.charCodeAt(index) !== 36 || !isSingleDollarDelimiter(text, index)) {
      continue;
    }

    const closingIndex = findClosingSingleDollarDelimiter(text, index + 1);

    if (closingIndex === -1) {
      // 不完整公式留作文字，避免跨后续代码片段配对。
      output += text.slice(chunkStart, index) + "\\$";
      chunkStart = index + 1;
      continue;
    }

    const content = text.slice(index + 1, closingIndex);

    if (isLikelyCompactCurrencyRangeText(text, closingIndex, content)) {
      // `$5-$10` 这类紧凑价格区间的第二个 `$` 会被误当成公式闭合符。
      // 只转义当前 `$`，让整段继续按普通文本渲染并保留美元符号。
      output += text.slice(chunkStart, index) + "\\$";
      chunkStart = index + 1;
      continue;
    }

    if (isLikelyShellVariableSequence(text, closingIndex, content)) {
      // `$BASE/$name`、`${DIR}/${FILE}` 这类连续 shell 变量会被误当成公式。
      // 只转义当前 `$`，让后续变量继续按普通文本扫描。
      output += text.slice(chunkStart, index) + "\\$";
      chunkStart = index + 1;
      continue;
    }

    if (isLikelySingleDollarMath(content)) {
      index = closingIndex;
      continue;
    }

    // 开启 singleDollarTextMath 后，`$5 ... $10` / `$HOME ... $PATH`
    // 这类普通文本会被误当成公式。只转义当前 `$`，让后续 `$` 继续按原文本扫描。
    output += text.slice(chunkStart, index) + "\\$";
    chunkStart = index + 1;
  }

  if (chunkStart === 0) return text;
  return output + text.slice(chunkStart);
}

function normalizeSingleDollarMathOutsideInlineCode(line: string): string {
  if (!line.includes("$")) return line;
  if (!line.includes("`")) return normalizeSingleDollarMathInText(line);

  let output = "";
  let cursor = 0;
  let changed = false;

  while (cursor < line.length) {
    const codeStart = line.indexOf("`", cursor);

    if (codeStart === -1) {
      const seg = line.slice(cursor);
      const norm = normalizeSingleDollarMathInText(seg);
      if (norm !== seg) changed = true;
      output += norm;
      break;
    }

    const seg = line.slice(cursor, codeStart);
    const norm = normalizeSingleDollarMathInText(seg);
    if (norm !== seg) changed = true;
    output += norm;

    let codeFenceEnd = codeStart + 1;
    while (line[codeFenceEnd] === "`") {
      codeFenceEnd++;
    }

    const codeMarker = line.slice(codeStart, codeFenceEnd);
    const codeEnd = line.indexOf(codeMarker, codeFenceEnd);

    if (codeEnd === -1) {
      const tail = line.slice(codeStart);
      const normTail = normalizeSingleDollarMathInText(tail);
      if (normTail !== tail) changed = true;
      output += normTail;
      break;
    }

    output += line.slice(codeStart, codeEnd + codeMarker.length);
    cursor = codeEnd + codeMarker.length;
  }

  return changed ? output : line;
}

// 单槽流式前缀缓存：纯文本流式追加时复用已闭合完整行（且不在未闭合代码围栏内）的规范化结果，
// 将逐帧 O(N) 全文重扫降为 O(deltaLine)。
let lastMathSafePrefixLen = 0;
let lastMathSafePrefixRaw = "";
let lastMathSafePrefixOut = "";

export function normalizeMessageSingleDollarMath(markdown: string): string {
  if (!markdown.includes("$")) {
    return markdown;
  }

  let cursor = 0;
  let outputPrefix = "";
  let changed = false;
  if (
    lastMathSafePrefixLen > 0 &&
    markdown.length >= lastMathSafePrefixLen &&
    markdown.charCodeAt(lastMathSafePrefixLen - 1) === 10 &&
    markdown.startsWith(lastMathSafePrefixRaw)
  ) {
    cursor = lastMathSafePrefixLen;
    outputPrefix = lastMathSafePrefixOut;
    if (lastMathSafePrefixOut !== lastMathSafePrefixRaw) changed = true;
  }

  const parts: string[] = outputPrefix ? [outputPrefix] : [];
  let unchangedStart = cursor;
  let activeFence: { marker: string; length: number } | null = null;
  let safePrefixEnd = cursor;
  let safePrefixPartsLen = parts.length;
  let safePrefixUnchangedStart = unchangedStart;

  while (cursor < markdown.length) {
    const newlineIndex = markdown.indexOf("\n", cursor);
    const lineEnd = newlineIndex === -1 ? markdown.length : newlineIndex;
    const line = markdown.slice(cursor, lineEnd);
    const nextCursor = newlineIndex === -1 ? markdown.length : newlineIndex + 1;
    const fence = getMarkdownFence(line);

    if (activeFence) {
      if (fence && fence.marker === activeFence.marker && fence.length >= activeFence.length) {
        activeFence = null;
      }
    } else {
      const normalized = normalizeSingleDollarMathOutsideInlineCode(line);
      if (normalized !== line) {
        if (cursor > unchangedStart) parts.push(markdown.slice(unchangedStart, cursor));
        parts.push(normalized);
        if (newlineIndex !== -1) parts.push("\n");
        unchangedStart = nextCursor;
        changed = true;
      }

      if (fence) {
        activeFence = fence;
      }
    }

    cursor = nextCursor;
    if (!activeFence && newlineIndex !== -1) {
      safePrefixEnd = cursor;
      safePrefixPartsLen = parts.length;
      safePrefixUnchangedStart = unchangedStart;
    }
  }

  // 按 512 字节步长推进稳定前缀快照，避免每增加一行就整篇复制前缀字符串。
  if (
    safePrefixEnd >= 256 &&
    (outputPrefix.length === 0 || safePrefixEnd - lastMathSafePrefixLen >= 512)
  ) {
    lastMathSafePrefixLen = safePrefixEnd;
    lastMathSafePrefixRaw = markdown.slice(0, safePrefixEnd);
    if (!changed) {
      lastMathSafePrefixOut = lastMathSafePrefixRaw;
    } else {
      const prefixParts = parts.slice(0, safePrefixPartsLen);
      if (safePrefixEnd > safePrefixUnchangedStart) {
        prefixParts.push(markdown.slice(safePrefixUnchangedStart, safePrefixEnd));
      }
      lastMathSafePrefixOut = prefixParts.join("");
    }
  }

  if (!changed) return markdown;
  if (markdown.length > unchangedStart) parts.push(markdown.slice(unchangedStart));
  return parts.join("");
}
