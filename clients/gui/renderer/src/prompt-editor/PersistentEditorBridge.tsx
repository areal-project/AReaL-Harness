import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  type ComponentProps,
  type RefObject,
} from "react";
import { ChatPromptEditor } from "./ChatPromptEditor.js";
import type { LexicalChatInputHandle } from "../LexicalChatInput.js";

export type PersistentChatPromptEditorProps = ComponentProps<typeof ChatPromptEditor>;

export interface PersistentEditorBridge {
  readonly apiRef: RefObject<LexicalChatInputHandle | null>;
  publish: (props: PersistentChatPromptEditorProps | null) => void;
  notifyIfDirty: () => void;
  beginParentRender: () => void;
  endParentRender: () => void;
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => number;
  getProps: () => PersistentChatPromptEditorProps | null;
}

/**
 * 跨 Draft -> Active Thread 交接复用同一挂载的 ChatPromptEditor / LexicalChatInput 实例。
 * 控制器在父组件同一次渲染中同步 publish 最新 props，零额外帧延迟、零卸载重挂载、零失焦。
 */
export function usePersistentEditorBridge(): PersistentEditorBridge {
  const apiRef = useRef<LexicalChatInputHandle | null>(null);
  return useMemo(() => {
    let currentProps: PersistentChatPromptEditorProps | null = null;
    let version = 0;
    let dirty = false;
    let inParentRender = false;
    const listeners = new Set<() => void>();
    const emit = () => {
      version += 1;
      dirty = false;
      listeners.forEach((listener) => listener());
    };
    return {
      apiRef,
      publish(props) {
        currentProps = props;
        if (!inParentRender) {
          dirty = true;
        }
      },
      notifyIfDirty() {
        if (dirty) emit();
      },
      beginParentRender() {
        inParentRender = true;
      },
      endParentRender() {
        inParentRender = false;
      },
      subscribe(listener) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      getSnapshot() {
        return version;
      },
      getProps() {
        return currentProps;
      },
    };
  }, []);
}

export function PersistentChatPromptEditor({ bridge }: { bridge: PersistentEditorBridge }) {
  useSyncExternalStore(bridge.subscribe, bridge.getSnapshot, bridge.getSnapshot);
  const props = bridge.getProps();
  bridge.endParentRender();
  if (!props) return null;
  return (
    <div className="composer-input-stack">
      <ChatPromptEditor {...props} inputApiRef={bridge.apiRef} />
    </div>
  );
}

/**
 * 在控制器内部使用：把本次渲染的 ChatPromptEditor props 同步写入常驻槽，
 * 并在独立重渲染（父组件未重渲染）时于绘制前通过 useLayoutEffect 触发常驻槽同步更新。
 */
export function usePublishPersistentEditor(
  bridge: PersistentEditorBridge | undefined,
  props: PersistentChatPromptEditorProps | null,
) {
  if (bridge) {
    bridge.publish(props);
  }
  useLayoutEffect(() => {
    bridge?.notifyIfDirty();
  });
  useEffect(
    () => () => {
      // 卸载控制器时不清空 bridge，由同一次提交中挂载的新控制器立即接管；
      // 仅当整个父级卸载时 PersistentChatPromptEditor 才会随父级卸载。
    },
    [],
  );
}
