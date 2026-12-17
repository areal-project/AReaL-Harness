import { SidePaneFrame } from "@areal/harness-ui/compositions";
import {
  ConfirmDialog,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Input,
} from "@areal/ui-web";
import type { AddressDraft } from "./useBrowserLaunch.js";
import { useLayoutEffect, useState, type RefObject } from "react";
import {
  ChevronLeft,
  ChevronRight,
  CodeXml,
  Ellipsis,
  ExternalLink,
  Globe,
  LockKeyhole,
  PanelsTopLeft,
  Paperclip,
  RotateCw,
  Trash2,
  Wrench,
} from "lucide-react";
import { useI18n } from "../i18n/IntlProvider.js";
import type { Data } from "../services.js";
import { displayHost } from "./address.js";

function SquareMousePointer() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M5 3a2 2 0 0 0-2 2M19 3a2 2 0 0 1 2 2M5 21a2 2 0 0 1-2-2M9 3h1M14 3h1M3 9v1M3 14v1M21 9v1M9 21h1M12 12l 4.1 10 1.7-4.2L22 16.1 12 12Z" />
    </svg>
  );
}
export type BrowserAction =
  | "back"
  | "forward"
  | "reload"
  | "pick"
  | "attach"
  | "external"
  | "standalone"
  | "devtools"
  | "cache"
  | "resources"
  | "navigate"
  | "pause";
export function BrowserToolbar({
  snapshot,
  busy,
  picking,
  address,
  run,
  fullAddress,
  draft,
  onCancelDraft,
  addressFailed,
  starting,
  canClear,
  canOpen,
}: {
  snapshot?: Data;
  busy: boolean;
  picking: boolean;
  address: RefObject<HTMLInputElement | null>;
  run: (action: BrowserAction, value?: string) => void;
  fullAddress?: boolean;
  draft?: AddressDraft;
  onCancelDraft?: () => void;
  addressFailed?: boolean;
  starting?: boolean;
  canClear: boolean;
  canOpen: boolean;
}) {
  const { t } = useI18n();
  const [confirm, setConfirm] = useState(false);
  const [editing, setEditing] = useState(false);
  const page = snapshot?.browser;
  const url = snapshot?.url === "about:blank" ? "" : (snapshot?.url ?? "");
  const disabled = busy || !page || snapshot?.phase !== "ready";
  const focus = draft?.focused ?? snapshot?.focusAddress;
  useLayoutEffect(() => {
    if (!focus || address.current?.disabled) return;
    if (
      document.activeElement?.closest(
        'input, textarea, select, [contenteditable], [role="textbox"], [role="dialog"], dialog',
      ) ||
      document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]')
    )
      return;
    address.current?.focus();
    if (draft?.selection) address.current?.setSelectionRange(...draft.selection);
  }, [address, focus, draft]);
  const label = (name: Exclude<BrowserAction, "navigate"> | "more" | "address") =>
    t(`browser.chrome.${name}` as const);
  const icon = (action: Exclude<BrowserAction, "navigate">, blocked = false) => ({
    type: "button" as const,
    title: label(action),
    "aria-label": label(action),
    disabled: disabled || blocked,
    onClick: () => run(action),
  });
  const blurred = fullAddress ? url : displayHost(url);
  return (
    <div className="browser-nav">
      <SidePaneFrame.BrowserButton {...icon("back", !page?.canGoBack)}>
        <ChevronLeft />
      </SidePaneFrame.BrowserButton>
      <SidePaneFrame.BrowserButton {...icon("forward", !page?.canGoForward)}>
        <ChevronRight />
      </SidePaneFrame.BrowserButton>
      <SidePaneFrame.BrowserButton {...icon("reload", !(page?.canReload ?? url))}>
        <RotateCw />
      </SidePaneFrame.BrowserButton>
      <span className="browser-separator" />
      <SidePaneFrame.BrowserButton {...icon("pick", !url)} aria-pressed={picking}>
        <SquareMousePointer />
      </SidePaneFrame.BrowserButton>
      <form
        className="browser-location"
        onSubmit={(event) => {
          event.preventDefault();
          const input = address.current!;
          if (!input.value.trim()) return;
          run("navigate", input.value);
          if (!starting) input.blur();
        }}
      >
        {!starting && !editing && draft?.value === undefined && url.startsWith("https://") ? (
          <LockKeyhole />
        ) : (
          <Globe />
        )}
        <Input
          variant="bare"
          size="sm"
          key={draft ? "draft" : url}
          ref={address}
          name="url"
          defaultValue={draft?.value ?? blurred}
          onChange={(event) => {
            if (draft) draft.value = event.currentTarget.value;
            else setEditing(true);
          }}
          onSelect={(event) => {
            const { selectionStart, selectionEnd } = event.currentTarget;
            if (draft && selectionStart !== null && selectionEnd !== null)
              draft.selection = [selectionStart, selectionEnd];
          }}
          spellCheck={false}
          autoComplete="off"
          aria-label={label("address")}
          placeholder={label("address")}
          disabled={addressFailed || (!starting && disabled && !(draft && !snapshot))}
          onFocus={(e) => {
            if (draft) draft.focused = true;
            if (draft?.value !== undefined) return;
            e.currentTarget.value = url;
            e.currentTarget.select();
          }}
          onBlur={(e) => {
            setEditing(false);
            if (draft) draft.focused = false;
            if (draft?.value !== undefined) return;
            e.currentTarget.value = blurred;
          }}
          onKeyDown={(e) => {
            if (e.key !== "Escape") return;
            if (draft) {
              draft.value = undefined;
              draft.selection = undefined;
              onCancelDraft?.();
            }
            e.currentTarget.blur();
          }}
        />
      </form>
      <SidePaneFrame.BrowserButton {...icon("attach", !url)}>
        <Paperclip />
      </SidePaneFrame.BrowserButton>
      <SidePaneFrame.BrowserButton {...icon("external", !canOpen || !url)}>
        <ExternalLink />
      </SidePaneFrame.BrowserButton>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <SidePaneFrame.BrowserButton
              disabled={!page}
              title={label("more")}
              aria-label={label("more")}
            >
              <Ellipsis />
            </SidePaneFrame.BrowserButton>
          }
        />
        <DropdownMenuContent align="end">
          <DropdownMenuItem disabled={disabled} onClick={() => run("standalone")}>
            <PanelsTopLeft />
            {label("standalone")}
          </DropdownMenuItem>
          <DropdownMenuItem disabled={disabled} onClick={() => run("devtools")}>
            <CodeXml />
            {label("devtools")}
          </DropdownMenuItem>
          <DropdownMenuItem disabled={disabled} onClick={() => run("resources")}>
            <Wrench />
            {label("resources")}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem disabled={busy || !canClear} onClick={() => setConfirm(true)}>
            <Trash2 />
            {label("cache")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <ConfirmDialog
        open={confirm}
        onOpenChange={setConfirm}
        title={label("cache")}
        description={t("browser.chrome.cacheImpact")}
        confirmLabel={t("browser.chrome.confirm")}
        cancelLabel={t("browser.chrome.keep")}
        onConfirm={() => {
          setConfirm(false);
          run("cache");
        }}
      />
    </div>
  );
}
