import type { PermissionPreset } from "./permissions.js";
import { useEffect, useState, useRef, type RefObject } from "react";
import { composerDraftStorage, flushComposerDrafts } from "./composerDraftStorage.js";
import { sending, attachmentDrafts } from "./Composer.js";
import { getPendingMessage } from "./pendingMessage.js";
import type { LexicalChatInputHandle } from "./LexicalChatInput.js";
import type { PersistentEditorBridge } from "./prompt-editor/PersistentEditorBridge.js";
import type { ComposerDraftAttachment } from "./ComposerAttachments.js";
import {
  safeReadPreferenceJson,
  safeReadString,
  safeWritePreference,
} from "./resilience/safeStorage.js";

const MODEL_EFFORTS_STORAGE_KEY = "areal-gui:model-efforts";
const MAX_SAVED_MODEL_EFFORTS = 64;

function isEffortMap(value: unknown): value is Record<string, string> {
  return (
    !!value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.values(value).every((item) => typeof item === "string")
  );
}

function readSavedModelEfforts(): Record<string, string> {
  return safeReadPreferenceJson<Record<string, string>>(MODEL_EFFORTS_STORAGE_KEY, {}, isEffortMap);
}

export function visibleDraftError(message: string, banner?: string) {
  return message === banner ? "" : message;
}

export function useDraftComposerState(
  key: string,
  api: RefObject<LexicalChatInputHandle | null>,
  defaultPermission: PermissionPreset,
  connected = false,
  restorationBanner?: string,
  persistentEditor?: PersistentEditorBridge,
  resolveTextKey?: () => string,
) {
  const resolveTextKeyRef = useRef(resolveTextKey);
  resolveTextKeyRef.current = resolveTextKey;
  const [profileSelection, setProfileSelection] = useState(
    () => safeReadString(`${key}:profile`) ?? "",
  );
  useEffect(() => flushComposerDrafts, [key]);
  const [text, setText] = useState(
    () => composerDraftStorage.getItem(resolveTextKey ? resolveTextKey() : key) ?? "",
  );
  const [draftError, setDraftError] = useState("");
  const wasConnected = useRef(connected);
  useEffect(() => {
    // 顶部已经接管的错误不能在重试撤下横幅后重新出现。
    if ((connected && !wasConnected.current) || (draftError && draftError === restorationBanner))
      setDraftError("");
    wasConnected.current = connected;
  }, [connected, draftError, restorationBanner]);
  useEffect(() => {
    const refreshDraft = (event: Event) => {
      if ((event as CustomEvent<string>).detail !== key) return;
      const pending = getPendingMessage(key);
      if (sending.has(key) && !pending?.firstTurn) return;
      const draftKeyForText = pending?.firstTurn
        ? pending.firstTurn.nextKey
        : (resolveTextKeyRef.current?.() ?? key);
      const draft = composerDraftStorage.getItem(draftKeyForText) ?? "";
      if (!pending?.firstTurn) {
        setProfileSelection(safeReadString(`${key}:profile`) ?? "");
      }
      setText(draft);
      setFiles(attachmentDrafts.get(key) ?? []);
      if (mounted.current && (!persistentEditor || persistentEditor.isOwnedBy(key))) {
        if (api.current && api.current.getMarkdown() !== draft)
          api.current.setText(draft, !api.current.isFocused());
        if (!sending.has(key) && api.current?.isFocused()) api.current.focus();
      }
    };
    window.addEventListener("areal-draft-change", refreshDraft);
    return () => window.removeEventListener("areal-draft-change", refreshDraft);
  }, [key, persistentEditor]);
  const [files, setFiles] = useState<ComposerDraftAttachment[]>(
    () => attachmentDrafts.get(key) ?? [],
  );
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const [efforts, setEfforts] = useState<Record<string, string>>(() =>
    safeReadString(`${key}:model`) !== null
      ? safeReadPreferenceJson<Record<string, string>>(`${key}:efforts`, {}, isEffortMap)
      : {},
  );
  const [savedModelEfforts, setSavedModelEfforts] = useState<Record<string, string>>(() =>
    readSavedModelEfforts(),
  );
  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.key === MODEL_EFFORTS_STORAGE_KEY || event.key === null)
        setSavedModelEfforts(readSavedModelEfforts());
    };
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, []);
  const rememberModelEffort = (modelKey: string, effortValue: string) => {
    if (!modelKey) return;
    const next = readSavedModelEfforts();
    delete next[modelKey];
    next[modelKey] = effortValue;
    const entries = Object.entries(next);
    const bounded =
      entries.length > MAX_SAVED_MODEL_EFFORTS
        ? Object.fromEntries(entries.slice(entries.length - MAX_SAVED_MODEL_EFFORTS))
        : next;
    safeWritePreference(MODEL_EFFORTS_STORAGE_KEY, JSON.stringify(bounded));
    setSavedModelEfforts(bounded);
  };
  const [requestedServiceTier, setRequestedServiceTier] = useState<"fast" | "default" | undefined>(
    () => {
      const saved = safeReadString(`${key}:service-tier`);
      return saved === "fast" || saved === "default" ? saved : undefined;
    },
  );
  const [permission, setPermission] = useState<PermissionPreset>(() => {
    const saved = safeReadString(`${key}:permission`);
    return saved === "ask" || saved === "autoReview" || saved === "fullAccess"
      ? saved
      : defaultPermission;
  });
  const [plan, setPlan] = useState(() => safeReadString(`${key}:plan`) === "true");
  const [goalMode, setGoalMode] = useState(() => safeReadString(`${key}:goal`) === "true");
  const changeGoalMode = (enabled: boolean, focus = true) => {
    setGoalMode(enabled);
    safeWritePreference(`${key}:goal`, String(enabled));
    if (focus) api.current?.focus();
  };
  return {
    text,
    setText,
    draftError,
    setDraftError,
    files,
    setFiles,
    profileSelection,
    setProfileSelection,
    efforts,
    setEfforts,
    savedModelEfforts,
    rememberModelEffort,
    requestedServiceTier,
    setRequestedServiceTier,
    mounted,
    permission,
    setPermission,
    plan,
    setPlan,
    goalMode,
    changeGoalMode,
  };
}
