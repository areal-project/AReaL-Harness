const properties = new Set([
  "text",
  "color",
  "background-color",
  "font-size",
  "font-weight",
  "font-family",
  "letter-spacing",
  "line-height",
  "margin",
  "margin-top",
  "margin-right",
  "margin-bottom",
  "margin-left",
  "padding",
  "padding-top",
  "padding-right",
  "padding-bottom",
  "padding-left",
  "width",
  "height",
]);
const color = /^(?:#[0-9a-fA-F]{3,8}|(?:rgb|rgba|hsl|hsla)\([0-9.,%\s]+\))$/;
const length =
  /^(?:0|(?:0|[1-9]\d{0,3})(?:\.\d{1,2})?(?:px|rem|em|%|vh|vw))(?:\s+(?:0|(?:0|[1-9]\d{0,3})(?:\.\d{1,2})?(?:px|rem|em|%|vh|vw))){0,3}$/;
export function validateEdit(property: string, value: unknown) {
  if (!properties.has(property) || typeof value !== "string" || value.length > 500)
    throw new Error("不支持此页面试改");
  if (property === "text") {
    if (
      value.length > 500 ||
      Array.from(value).some(
        (character) =>
          character.charCodeAt(0) < 32 && ![9, 10, 13].includes(character.charCodeAt(0)),
      )
    )
      throw new Error("无效文本");
  } else if (property === "color" || property === "background-color") {
    if (!color.test(value)) throw new Error("无效颜色");
  } else if (property === "font-family") {
    if (!/^[a-zA-Z][a-zA-Z\d -]{0,79}$/.test(value)) throw new Error("无效字体");
  } else if (property === "font-weight") {
    if (!/^(?:normal|bold|[1-9]00)$/.test(value)) throw new Error("无效字重");
  } else if (property === "line-height") {
    if (!length.test(value) && !/^(?:normal|[1-9](?:\.\d{1,2})?)$/.test(value))
      throw new Error("无效行高");
  } else if (!length.test(value)) throw new Error("无效尺寸或间距");
  // 文本只写入现有文本节点，不交给 CSS 或 HTML 解析器。
  if (
    property !== "text" &&
    /(?:url\s*\(|@import|expression\s*\(|javascript:|[;{}\\])/i.test(value)
  )
    throw new Error("页面试改不能包含脚本或外部资源");
}
