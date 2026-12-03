import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const credential = vi.hoisted(() => ({ state: "unavailable", selected: false }));

vi.mock("react", async (importOriginal) => {
  const react = await importOriginal<typeof import("react")>();
  return {
    ...react,
    useState: (initial: unknown) => {
      if (initial === null && !credential.selected) {
        credential.selected = true;
        return react.useState("provider");
      }
      return react.useState(initial);
    },
  };
});
vi.mock("../i18n/IntlProvider.js", () => ({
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
        revision: 1,
        data: [
          {
            id: "provider",
            name: "Provider",
            enabled: true,
            apiKeyEnv: "API_KEY",
            models: [],
            parameters: {},
            protocol: "responses",
            baseUrl: "https://example.com",
          },
        ],
        credentialStates: { provider: credential.state },
        credentialErrors: { provider: "storageLocked" },
      },
      loading: false,
      refresh: vi.fn(),
      accept: vi.fn(),
    }),
  };
});
import { ModelSettings } from "./ModelSettings.js";
import { ModelEditor } from "./ModelEditor.js";
import { presentDiscoveryFailure } from "./useProviderDiscovery.js";
import { catalogs } from "../i18n/messages.js";

beforeEach(() => {
  credential.selected = false;
});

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
      /<input[^>]*checked=""[^>]*\/><span>settings\.modelEditor\.effort([A-Za-z]+)<\/span>/g,
    ),
  ].map((match) => match[1]);
  expect(checked.sort()).toEqual(["ExtraHigh", "High", "Low", "Medium", "None"]);
  expect(markup).toMatch(
    /<[^>]*aria-label="settings\.modelEditor\.visionInput"[^>]*aria-checked="true"|<[^>]*aria-checked="true"[^>]*aria-label="settings\.modelEditor\.visionInput"/,
  );
});

describe("locked provider credential", () => {
  it("shows the recovery status in the provider and API key area", () => {
    const markup = renderToStaticMarkup(createElement(ModelSettings, { action: vi.fn() }));
    expect(markup.match(/settings\.modelSettings\.keychainLocked/g)).toHaveLength(2);
    expect(markup).not.toContain("settings.modelSettings.missingCredentials");
  });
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
