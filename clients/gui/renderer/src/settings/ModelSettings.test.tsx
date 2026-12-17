import { createElement, type ReactNode, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const credential = vi.hoisted(() => ({
  state: "unavailable",
  error: "storageLocked" as string,
  selected: false,
  application: "applied",
  revision: "revision-A",
  refresh: vi.fn(),
  accept: vi.fn(),
  probe: undefined as (() => void) | undefined,
  recheck: undefined as (() => void) | undefined,
  reset: undefined as (() => void) | undefined,
  confirmReset: undefined as (() => void) | undefined,
  resumeReset: undefined as (() => void) | undefined,
  dialogStates: undefined as Map<number, boolean> | undefined,
  booleanHook: 0,
  authorize: undefined as (() => void) | undefined,
  save: undefined as (() => void) | undefined,
  recentSave: null as { revision: string; providerId: string } | null,
  dirtyDraft: false,
  draftInjected: false,
}));
vi.mock("../lib/useTransientFlag.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/useTransientFlag.js")>()),
  useTransientValue: () => ({
    value: credential.recentSave,
    trigger: (value: typeof credential.recentSave) => {
      credential.recentSave = value;
    },
    clear: () => {
      credential.recentSave = null;
    },
  }),
}));
vi.mock("@areal/ui-web", async (importOriginal) => {
  const original = await importOriginal<typeof import("@areal/ui-web")>();
  return {
    ...original,
    Button: (props: ComponentProps<typeof original.Button>) => {
      if (props.children === "settings.modelSettings.save" && !props.disabled)
        credential.save = props.onClick as () => void;
      if (props.children === "settings.modelSettings.testConnection" && !props.disabled)
        credential.probe = props.onClick as (() => void) | undefined;
      if (
        (props.children === "settings.modelSettings.authorizeKeychain" ||
          props.children === "settings.modelSettings.unlockKeychain") &&
        !props.disabled
      )
        credential.authorize = props.onClick as (() => void) | undefined;
      if (props.children === "settings.modelSettings.resetCredentialStorage")
        credential.reset = props.onClick as () => void;
      if (props.children === "settings.modelSettings.confirmResetStorage")
        credential.confirmReset = props.onClick as () => void;
      if (props.children === "settings.modelSettings.resumeResetStorage" && !props.disabled)
        credential.resumeReset = props.onClick as () => void;
      if (props.children === "settings.modelSettings.retryCredentialCheck")
        credential.recheck = props.onClick as (() => void) | undefined;
      return createElement(original.Button, props);
    },
  };
});

vi.mock("react", async (importOriginal) => {
  const react = await importOriginal<typeof import("react")>();
  return {
    ...react,
    useState: (initial: unknown) => {
      if (initial === null && !credential.selected) {
        credential.selected = true;
        return react.useState("provider");
      }
      if (initial === null && credential.dirtyDraft && !credential.draftInjected) {
        credential.draftInjected = true;
        return react.useState({
          id: "provider",
          name: "Provider Edited",
          enabled: true,
          apiKeyEnv: "API_KEY",
          models: [{ id: "model", enabled: true }],
          parameters: {},
          protocol: "responses",
          baseUrl: "https://example.com",
        });
      }
      const state = react.useState(initial);
      if (credential.dialogStates && typeof initial === "boolean") {
        const states = credential.dialogStates;
        const index = credential.booleanHook++;
        return [states.get(index) ?? initial, (next: boolean) => states.set(index, next)];
      }
      return state;
    },
  };
});
vi.mock("../i18n/IntlProvider.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../i18n/IntlProvider.js")>()),
  formatUiMessage: (t: (id: string) => string, message: string | { id: string }) =>
    typeof message === "string" ? message : t(message.id),
  useI18n: () => ({ t: (id: string) => id, locale: "zh-CN" }),
  useZCodeIntl: () => ({
    t: (id: string) => id,
    intl: { formatMessage: ({ id }: { id: string }) => id },
  }),
  UiMessageError: Error,
}));
vi.mock("./model-provider-section/ProviderApiFormatSelect.js", () => ({
  ProviderApiFormatSelect: () => null,
}));
vi.mock("./UnsavedChanges.js", () => ({
  useGuardedNavigation: () => vi.fn(),
  useDraftBlocker: vi.fn(),
}));
vi.mock("./common.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("./common.js")>();
  return {
    ...original,
    SettingsDialog: ({ children }: { children: ReactNode }) => children,
    useResource: () => ({
      value: {
        revision: credential.revision,
        data: [
          {
            id: "provider",
            name: "Provider",
            enabled: true,
            apiKeyEnv: "API_KEY",
            models: [{ id: "model", enabled: true }],
            parameters: {},
            protocol: "responses",
            baseUrl: "https://example.com",
          },
        ],
        credentialStates: { provider: credential.state },
        application: { kind: credential.application, message: "old application failure" },
        credentialErrors: { provider: credential.error },
      },
      loading: false,
      refresh: credential.refresh,
      refreshWith: (loader: () => Promise<unknown>) => loader(),
      accept: credential.accept,
    }),
  };
});
import { ModelSettings } from "./ModelSettings.js";
import { ModelEditor } from "./ModelEditor.js";
import { presentDiscoveryFailure } from "./useProviderDiscovery.js";
import { catalogs } from "../i18n/messages.js";

beforeEach(() => {
  credential.selected = false;
  credential.state = "unavailable";
  credential.error = "storageLocked";
  credential.application = "applied";
  credential.probe = undefined;
  credential.authorize = undefined;
  credential.recheck = undefined;
  credential.dialogStates = undefined;
  credential.reset = undefined;
  credential.confirmReset = undefined;
  credential.resumeReset = undefined;
  credential.revision = "revision-A";
  credential.save = undefined;
  credential.recentSave = null;
  credential.dirtyDraft = false;
  credential.draftInjected = false;
  credential.refresh.mockReset();
});
afterEach(() => vi.unstubAllGlobals());

it("defaults a new model to five thinking levels and enables vision input", () => {
  const markup = renderToStaticMarkup(
    createElement(ModelEditor, {
      model: {},
      editing: false,
      ids: [],
      onSave: vi.fn(),
      onClose: vi.fn(),
    }),
  );
  const checked = [
    ...markup.matchAll(
      /<button(?=[^>]*role="checkbox")(?=[^>]*aria-checked="true")[^>]*>settings\.modelEditor\.effort([A-Za-z]+)<\/button><input[^>]*checked=""[^>]*\/>/g,
    ),
  ].map((match) => match[1]);
  expect(checked.sort()).toEqual(["ExtraHigh", "High", "Low", "Medium", "None"]);
  expect(markup).toMatch(
    /<[^>]*aria-label="settings\.modelEditor\.visionInput"[^>]*aria-checked="true"|<[^>]*aria-checked="true"[^>]*aria-label="settings\.modelEditor\.visionInput"/,
  );
});

describe("locked provider credential", () => {
  it("shows the recovery status and unlock action in the provider and API key area", async () => {
    const action = vi.fn().mockResolvedValue({ revision: 2, data: [] });
    const markup = renderToStaticMarkup(createElement(ModelSettings, { action }));
    expect(markup.match(/settings\.modelSettings\.keychainLocked/g)).toHaveLength(3);
    expect(markup).toContain("settings.modelSettings.unlockKeychain");
    expect(markup).not.toContain("settings.modelSettings.connectionConfigured");
    expect(markup).toMatch(
      /<button[^>]*disabled[^>]*>settings\.modelSettings\.testConnection<\/button>/,
    );
    credential.authorize!();
    await vi.waitFor(() =>
      expect(action).toHaveBeenCalledWith("providers", { operation: "authorizeStorage" }),
    );
  });

  it.each(["success", "success without catalog", "rejection", "success after reconnect"])(
    "resumes the stored reset after remount until %s",
    async (outcome) => {
      credential.error = "storageMissing";
      credential.dialogStates = new Map();
      const key = "areal-gui:pending-reset-storage";
      const storage = new Map<string, string>();
      vi.stubGlobal("localStorage", {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => storage.set(key, value),
        removeItem: (key: string) => storage.delete(key),
      });
      let savedBeforeDispatch: unknown;
      const action = vi.fn().mockImplementationOnce(async () => {
        savedBeforeDispatch = JSON.parse(storage.get(key) ?? "null");
        throw Object.assign(new Error("unknown"), { submissionUnknown: true });
      });
      if (outcome === "success after reconnect")
        action.mockRejectedValueOnce(
          Object.assign(new Error("unavailable"), {
            code: "CAPABILITY_UNAVAILABLE",
            submissionUnknown: false,
          }),
        );
      if (outcome === "rejection")
        action.mockRejectedValueOnce(
          Object.assign(new Error("changed"), { code: "TARGET_CHANGED" }),
        );
      else
        action.mockResolvedValueOnce(
          outcome === "success without catalog" ? { storageReset: true } : { data: [] },
        );
      const render = () => {
        credential.booleanHook = 0;
        credential.selected = false;
        return renderToStaticMarkup(createElement(ModelSettings, { action }));
      };
      render();
      credential.reset!();
      expect(render()).toContain("settings.modelSettings.confirmResetStorage");
      credential.confirmReset!();
      await vi.waitFor(() => expect(credential.refresh).toHaveBeenCalledOnce());
      const identity = { expectedRevision: "revision-A", commandId: expect.any(String) };
      expect(savedBeforeDispatch).toEqual(identity);
      const stored = JSON.parse(storage.get(key)!);
      expect(stored).toEqual(savedBeforeDispatch);
      credential.revision = "revision-B";
      credential.error = "";
      const recovered = render();
      expect(recovered).not.toContain("settings.modelSettings.confirmResetStorage");
      expect(recovered).toContain("settings.modelSettings.pendingResetStorage");
      expect(recovered).toContain("settings.modelSettings.resumeResetStorage");
      expect(action.mock.calls).toEqual([["providers", { operation: "resetStorage", ...stored }]]);
      credential.resumeReset!();
      if (outcome === "success after reconnect") {
        await vi.waitFor(() => {
          credential.resumeReset = undefined;
          render();
          expect(credential.resumeReset).toBeDefined();
        });
        expect(JSON.parse(storage.get(key)!)).toEqual(stored);
        credential.resumeReset!();
        expect(action.mock.calls[2]).toEqual(action.mock.calls[0]);
      }
      await vi.waitFor(() => expect(storage.has(key)).toBe(false));
      expect(action.mock.calls[1]).toEqual(action.mock.calls[0]);
      expect(render()).not.toContain("settings.modelSettings.resumeResetStorage");
      if (outcome === "success without catalog")
        expect(credential.accept).toHaveBeenCalledWith(undefined);
    },
  );

  it("requests a fresh credential check when the user retries a timeout", () => {
    credential.error = "storageTimeout";
    const action = vi.fn().mockResolvedValue({ data: [] });
    renderToStaticMarkup(createElement(ModelSettings, { action }));
    credential.recheck!();
    expect(action).toHaveBeenCalledWith("providers", { operation: "list", recheck: true });
  });

  it("shows targeted recovery actions for authorization, restart, and corrupted storage errors", () => {
    for (const [code, label, button] of [
      [
        "storageAuthorizationRequired",
        "settings.modelSettings.keychainAuthorizationRequired",
        "settings.modelSettings.authorizeKeychain",
      ],
      [
        "credentialHostRestartRequired",
        "settings.modelSettings.credentialHostRestartRequired",
        "settings.modelSettings.retryCredentialCheck",
      ],
      [
        "envelopeCorrupted",
        "settings.modelSettings.envelopeCorrupted",
        "settings.modelSettings.resetCredentialStorage",
      ],
      [
        "storageMissing",
        "settings.modelSettings.storedCredentialMissing",
        "settings.modelSettings.resetCredentialStorage",
      ],
      [
        "storageTimeout",
        "settings.modelSettings.storageTimeout",
        "settings.modelSettings.retryCredentialCheck",
      ],
    ] as const) {
      credential.selected = false;
      credential.error = code;
      const markup = renderToStaticMarkup(createElement(ModelSettings, { action: vi.fn() }));
      expect(markup).toContain(label);
      expect(markup).toContain(button);
    }
  });
});

it("refreshes application status after a successful provider probe", async () => {
  credential.state = "available";
  credential.application = "failed";
  credential.refresh.mockImplementation(async () => {
    credential.application = "applied";
  });
  const action = vi.fn().mockResolvedValue({ networkRoute: "direct" });
  const render = () => {
    credential.selected = false;
    return renderToStaticMarkup(createElement(ModelSettings, { action }));
  };
  expect(render()).toContain("settings.modelSettings.retryApply");
  credential.probe!();
  await vi.waitFor(() => expect(credential.refresh).toHaveBeenCalledOnce());
  expect(action).toHaveBeenCalledWith("providers", {
    operation: "probe",
    id: "provider",
    model: "model",
  });
  const recovered = render();
  expect(recovered).toContain("settings.modelSettings.available");
  expect(recovered).not.toContain("settings.modelSettings.retryApply");
  expect(recovered).not.toContain("old application failure");
  expect(recovered).not.toContain("settings.modelSettings.keychainLocked");
});

describe("unchecked provider credential", () => {
  it("keeps configuration usable while showing checking instead of an old lock error", () => {
    credential.state = "checking";
    try {
      const markup = renderToStaticMarkup(createElement(ModelSettings, { action: vi.fn() }));
      expect(markup).toContain("settings.modelSettings.checkingCredentials");
      expect(markup).not.toContain("settings.modelSettings.keychainLocked");
      expect(markup).toContain("settings.modelSettings.addProvider");
    } finally {
      credential.state = "unavailable";
    }
  });
});

describe("provider discovery error presentation", () => {
  it("localizes HTTP 502 errors in English and keeps the backend diagnostic only in details", () => {
    const previousDocument = globalThis.document;
    globalThis.document = { documentElement: { lang: "en" } } as Document;
    try {
      const failed = presentDiscoveryFailure(
        Object.assign(new Error("请求路径：代理。模型服务返回 HTTP 502 错误，请检查服务状态。"), {
          code: "PROVIDER_HTTP_ERROR",
        }),
      );
      expect(failed.kind).toBe("failed");
      expect(failed.message).toBe(catalogs.en["errors.PROVIDER_HTTP_ERROR"]);
      expect(failed.message).not.toContain("请求路径");
      expect(failed.detail).toBe(
        "PROVIDER_HTTP_ERROR: 请求路径：代理。模型服务返回 HTTP 502 错误，请检查服务状态。",
      );
    } finally {
      globalThis.document = previousDocument;
    }
  });
});

describe("provider delete isolation", () => {
  it("isolates provider deletion in header overflow menu instead of beside provider-name input", () => {
    const markup = renderToStaticMarkup(createElement(ModelSettings, { action: vi.fn() }));
    expect(markup).toContain("settings.modelSettings.moreProviderActions");
    const nameIdx = markup.indexOf('id="provider-name"');
    expect(nameIdx).toBeGreaterThan(-1);
    const nameFieldSlice = markup.slice(nameIdx, nameIdx + 400);
    expect(nameFieldSlice).not.toContain("settings.modelSettings.removeValue");
  });
});

describe("provider save footer usability", () => {
  it("does not report a save on initial load or after another revision replaces it", () => {
    for (const application of ["applied", "saved"]) {
      credential.application = application;
      for (const recentSave of [
        null,
        { providerId: "provider", revision: "old" },
        { providerId: "other", revision: credential.revision },
      ]) {
        credential.recentSave = recentSave;
        credential.selected = false;
        const markup = renderToStaticMarkup(createElement(ModelSettings, { action: vi.fn() }));
        expect(markup).not.toContain("settings.modelSettings.savedAndApplied");
        expect(markup).not.toContain(">settings.modelSettings.saved<");
      }
    }
  });

  it("keeps status inside the pinned footer and hides cancelChanges when clean", async () => {
    const action = vi.fn().mockResolvedValue({
      revision: "revision-B",
      data: [{ id: "provider" }],
      application: { kind: "applied" },
    });
    credential.dirtyDraft = true;
    renderToStaticMarkup(createElement(ModelSettings, { action }));
    credential.save!();
    await vi.waitFor(() =>
      expect(credential.recentSave).toEqual({ providerId: "provider", revision: "revision-B" }),
    );
    expect(action).toHaveBeenCalledWith(
      "providers",
      expect.objectContaining({ operation: "save", expectedRevision: "revision-A" }),
    );
    credential.selected = false;
    credential.revision = "revision-B";
    credential.dirtyDraft = false;
    const markup = renderToStaticMarkup(createElement(ModelSettings, { action }));
    expect(markup).not.toContain('class="provider-file-status"');
    expect(markup).toContain('class="provider-save-actions" data-dirty="false"');
    expect(markup).toContain("settings.modelSettings.savedAndApplied");
    expect(markup).not.toContain("settings.modelSettings.cancelChanges");
    expect(markup).toMatch(
      /<button[^>]*\sdisabled=""[^>]*>settings\.modelSettings\.save<\/button>/,
    );
  });

  it("reveals cancelChanges and enables save with dirty indicator when modified", () => {
    credential.dirtyDraft = true;
    const markup = renderToStaticMarkup(createElement(ModelSettings, { action: vi.fn() }));
    expect(markup).toContain('class="provider-save-actions" data-dirty="true"');
    expect(markup).toContain('class="provider-dirty-dot"');
    expect(markup).toContain("settings.modelSettings.unsavedChanges");
    expect(markup).toContain("settings.modelSettings.cancelChanges");
    expect(markup).not.toMatch(
      /<button[^>]*\sdisabled=""[^>]*>settings\.modelSettings\.save<\/button>/,
    );
  });
});
