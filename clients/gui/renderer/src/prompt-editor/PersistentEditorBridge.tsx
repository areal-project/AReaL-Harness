import {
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
  publish: (
    props: PersistentChatPromptEditorProps | null,
    ownerKey?: string | null,
    token?: symbol | null,
  ) => void;
  clearIfToken: (token: symbol) => void;
  isOwnedBy: (ownerKey: string) => boolean;
  getOwnerKey: () => string | null;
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
    let currentOwnerKey: string | null = null;
    let currentToken: symbol | null = null;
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
      publish(props, ownerKey = null, token = null) {
        currentProps = props;
        currentOwnerKey = props ? ownerKey : null;
        currentToken = props ? token : null;
        if (!inParentRender) {
          dirty = true;
        }
      },
      clearIfToken(token) {
        if (currentToken !== token) return;
        currentProps = null;
        currentOwnerKey = null;
        currentToken = null;
        emit();
      },
      isOwnedBy(ownerKey) {
        return currentProps !== null && currentOwnerKey === ownerKey;
      },
      getOwnerKey() {
        return currentProps !== null ? currentOwnerKey : null;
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
 * 卸载时若无新控制器接管，立即清空常驻槽，防止旧会话表单/onSubmit 泄漏到非输入分支。
 */
export function usePublishPersistentEditor(
  bridge: PersistentEditorBridge | undefined,
  props: PersistentChatPromptEditorProps | null,
  ownerKey?: string | null,
) {
  const tokenRef = useRef<symbol | null>(null);
  if (!tokenRef.current) tokenRef.current = Symbol("persistent-editor-owner");
  if (bridge) {
    bridge.publish(props, ownerKey ?? null, tokenRef.current);
  }
  useLayoutEffect(() => {
    bridge?.notifyIfDirty();
  });
  useLayoutEffect(() => {
    const token = tokenRef.current!;
    return () => {
      bridge?.clearIfToken(token);
    };
  }, [bridge]);
}
