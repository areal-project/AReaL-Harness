import "@areal/harness-ui/conversation.css";
export { CollapsibleText } from "@areal/harness-ui/compositions";

/**
 * 聊天时间线内手动收起长正文时，在绘制前同步通过当前滚动容器保持预览区可达；
 * 处于嵌入自然流（无内部纵向滚动）时退回 scrollIntoView，避免无协调的 rAF 与阅读宿主争抢滚动权。
 */
export function revealCollapsedInChat(element: HTMLElement) {
  const scroller = element.closest<HTMLElement>(".messages");
  if (!scroller || scroller.scrollHeight <= scroller.clientHeight + 1) {
    element.scrollIntoView({ block: "nearest" });
    return;
  }
  const elementRect = element.getBoundingClientRect();
  const scrollerRect = scroller.getBoundingClientRect();
  if (elementRect.top < scrollerRect.top) {
    scroller.scrollTop += elementRect.top - scrollerRect.top;
  } else if (elementRect.bottom > scrollerRect.bottom) {
    scroller.scrollTop += elementRect.bottom - scrollerRect.bottom;
  }
}
