import {
  $getRoot,
  $getSelection,
  $isRangeSelection,
  $setSelection,
  type LexicalEditor,
  type EditorState,
} from "lexical";
import { useCallback, useEffect, useRef } from "react";

export function useComposerFocus(editor: LexicalEditor) {
  const saved = useRef<EditorState | null>(null);
  const focus = useCallback(() => {
    const root = editor.getRootElement();
    if (!root || root.closest("[inert]") || editor.isComposing()) return;
    const previous = saved.current;
    // 弹层拿走焦点时 Lexical 会清掉选区。只恢复同一棵未编辑的文档，不能覆盖插入引用后的新光标。
    if (previous && editor.isEditable() && !editor.getEditorState().read($getSelection)) {
      const selection = previous.read($getSelection);
      if (
        $isRangeSelection(selection) &&
        previous.read($getRoot) === editor.getEditorState().read($getRoot)
      ) {
        editor.update(() => $setSelection(selection.clone()), { discrete: true });
        return;
      }
    }
    editor.focus();
  }, [editor]);

  useEffect(() => {
    const root = editor.getRootElement();
    const band = root?.closest<HTMLElement>(".composer-editor");
    if (!root || !band) return;
    const controller = new AbortController();
    const options = { signal: controller.signal, capture: true };
    let composing = false;
    let start: MouseEvent | null = null;
    const blocked = () =>
      !editor.isEditable() || root.closest("[inert]") || band.closest("[data-dragging]");
    root.addEventListener(
      "blur",
      () => {
        saved.current = editor.getEditorState();
      },
      options,
    );
    root.addEventListener(
      "compositionstart",
      () => {
        composing = true;
        start = null;
      },
      options,
    );
    root.addEventListener(
      "compositionend",
      () => {
        composing = false;
      },
      options,
    );

    // 只接管上下留白。行内、左右内边距和文本拖选全部使用浏览器的原生定位。
    const vertical = (event: MouseEvent) => {
      if (event.target === band) {
        const rect = band.getBoundingClientRect();
        return (
          event.clientY < rect.top &&
          event.clientX >= rect.left &&
          event.clientX < rect.left + band.clientWidth &&
          rect.top - event.clientY <=
            parseFloat(getComputedStyle(band.parentElement!).paddingTop) + 1
        );
      }
      return (
        event.target === root &&
        event.clientY >= (root.lastElementChild?.getBoundingClientRect().bottom ?? Infinity)
      );
    };
    band.addEventListener(
      "mousedown",
      (event) => {
        start = null;
        if (event.button !== 0 || event.ctrlKey || event.defaultPrevented || blocked()) return;
        if (composing || editor.isComposing()) {
          if (event.target === root || vertical(event)) event.preventDefault();
          return;
        }
        if (!vertical(event) || event.detail !== 1 || event.shiftKey) return;
        event.preventDefault();
        start = event;
      },
      options,
    );
    const moved = (event: MouseEvent) =>
      start && Math.hypot(event.clientX - start.clientX, event.clientY - start.clientY) > 4;
    band.addEventListener(
      "mousemove",
      (event) => {
        if (moved(event)) start = null;
      },
      options,
    );
    band.addEventListener(
      "mouseleave",
      () => {
        start = null;
      },
      options,
    );
    band.addEventListener(
      "mouseup",
      (event) => {
        const click = start && !moved(event) && event.target === start.target;
        start = null;
        if (click && event.button === 0 && !composing && !blocked() && vertical(event)) focus();
      },
      options,
    );
    return () => controller.abort();
  }, [editor, focus]);
  return focus;
}
