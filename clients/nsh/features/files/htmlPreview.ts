// 仅重建静态排版标签，原文的属性、URL、命名空间和未知标签都不能进入 WebView。
const layout = new Set((
  "article section header footer main aside nav div span p br hr h1 h2 h3 h4 h5 h6 " +
  "strong em b i u s small sub sup mark pre code kbd blockquote ul ol li dl dt dd " +
  "figure figcaption table caption thead tbody tfoot tr th td details summary"
).split(" "));
const policy = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; frame-src 'none'; connect-src 'none'; form-action 'none'; base-uri 'none'";

export function buildHtmlPreview(source: string) {
  const output = ['<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="',
    policy, '"><meta charset="utf-8"></head><body>'];
  for (const part of source.match(/<[^<>]*>|[^<]+|</g) ?? []) {
    if (part.startsWith("<") && part.endsWith(">")) {
      const tag = /^<(\/?)([a-z0-9]+)(?:[\s/>])/i.exec(part);
      const name = tag?.[2].toLowerCase();
      if (tag && name && layout.has(name)) output.push("<" + tag[1] + name + ">");
    } else {
      output.push(part.replace(/</g, "&lt;"));
    }
  }
  output.push("</body></html>");
  return output.join("");
}
