import { parseMarkdownIntoBlocks } from "streamdown";

const FOOTNOTE_PATTERN = /\[\^[\w-]{1,200}\](?!:)|\[\^[\w-]{1,200}\]:/;
const HTML_BLOCK_OPEN = /^\s*<([A-Za-z][\w:-]*)[\s>/]/;
const MIN_PREFIX_BLOCKS = 3;
// 保留末尾 2 个块重切，确保列表续行、Setext 标题、引用块或紧邻表格边界的流式追加与全量切块完全一致。
const TAIL_SAFETY_BLOCKS = 2;

function hasUnbalancedDollarBlock(text: string): boolean {
  let count = 0;
  for (let i = 0; i < text.length - 1; i += 1) {
    if (text.charCodeAt(i) === 36 && text.charCodeAt(i + 1) === 36) {
      count += 1;
      i += 1;
    }
  }
  return count % 2 === 1;
}

/**
 * 为 Streamdown 流式模式提供增量分块器：
 * 纯后缀流式追加时冻结已稳定的前缀块并复用其字符串引用，仅对末尾活跃窗口调用 marked.Lexer，
 * 把长回复流式分块从 O(N²) 降到 O(tail)，同时让 Streamdown 的 Block memo 命中全部已完成块。
 */
export function createIncrementalMarkdownBlockParser(): (markdown: string) => string[] {
  let cachedPrefix = "";
  let cachedPrefixBlocks: string[] = [];
  let lastInput = "";
  let lastBlocks: string[] = [];
  let sawFootnote = false;

  return (markdown: string): string[] => {
    if (markdown === lastInput && lastBlocks.length > 0) {
      return lastBlocks;
    }
    // 脚注需要全篇单块解析（与 Streamdown 默认规则一致）。
    if (sawFootnote || FOOTNOTE_PATTERN.test(markdown)) {
      if (FOOTNOTE_PATTERN.test(markdown)) {
        sawFootnote = true;
        cachedPrefix = "";
        cachedPrefixBlocks = [];
        lastInput = markdown;
        lastBlocks = parseMarkdownIntoBlocks(markdown);
        return lastBlocks;
      }
      sawFootnote = false;
    }

    let blocks: string[];
    if (
      cachedPrefix.length > 0 &&
      markdown.length >= cachedPrefix.length &&
      markdown.startsWith(cachedPrefix)
    ) {
      const tail = markdown.slice(cachedPrefix.length);
      const tailBlocks = parseMarkdownIntoBlocks(tail);
      blocks = cachedPrefixBlocks.concat(tailBlocks);
    } else {
      blocks = parseMarkdownIntoBlocks(markdown);
      cachedPrefix = "";
      cachedPrefixBlocks = [];
    }

    // 尝试向前推进已稳定前缀边界：仅增量校验新增候选块，零 .join("") 字符串分配。
    const freezeCount = blocks.length - TAIL_SAFETY_BLOCKS;
    if (blocks.length > MIN_PREFIX_BLOCKS && freezeCount > cachedPrefixBlocks.length) {
      let offset = cachedPrefix.length;
      let safe = true;
      for (let i = cachedPrefixBlocks.length; i < freezeCount; i += 1) {
        const block = blocks[i];
        if (
          HTML_BLOCK_OPEN.test(block) ||
          hasUnbalancedDollarBlock(block) ||
          !markdown.startsWith(block, offset)
        ) {
          safe = false;
          break;
        }
        offset += block.length;
      }
      if (safe && offset > cachedPrefix.length && offset < markdown.length) {
        cachedPrefixBlocks = blocks.slice(0, freezeCount);
        cachedPrefix = markdown.slice(0, offset);
      }
    }

    lastInput = markdown;
    lastBlocks = blocks;
    return blocks;
  };
}
