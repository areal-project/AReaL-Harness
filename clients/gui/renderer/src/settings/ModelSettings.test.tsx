import { createElement, type ReactNode, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const credential = vi.hoisted(() => ({
  state: "unavailable",
  selected: false,
  application: "applied",
  refresh: vi.fn(),
  probe: undefined as (() => void) | undefined,
}));
vi.mock("../components/ui/button.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../components/ui/button.js")>();
  return {
    ...original,
    Button: (props: ComponentProps<typeof original.Button>) => {
      if (props.children === "settings.modelSettings.testConnection" && !props.disabled)
        credential.probe = props.onClick as (() => void) | undefined;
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
            models: [{ id: "model", enabled: true }],
            parameters: {},
            protocol: "responses",
            baseUrl: "https://example.com",
          },
        ],
        credentialStates: { provider: credential.state },
        application: { kind: credential.application, message: "old application failure" },
        credentialErrors: { provider: "storageLocked" },
      },
      loading: false,
      refresh: credential.refresh,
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
  credential.state = "unavailable";
  credential.application = "applied";
  credential.probe = undefined;
  credential.refresh.mockReset();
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
    expect(markup.match(/settings\.modelSettings\.keychainLocked/g)).toHaveLength(3);
    expect(markup).not.toContain("settings.modelSettings.connectionConfigured");
    expect(markup).toMatch(
      /<button[^>]*disabled[^>]*>settings\.modelSettings\.testConnection<\/button>/,
    );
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
