import { currentErrorText } from "./errors/currentErrorText.js";
import { UiMessageError } from "./i18n/uiMessage.js";
import { createElement, type ComponentProps } from "react";
import type { ChatPromptEditor } from "./prompt-editor/ChatPromptEditor.js";
import { attachmentDrafts, sending } from "./composerDraftAttachments.js";
import type { Action } from "./services.js";
import { renderToStaticMarkup } from "react-dom/server";
import { IntlProvider } from "react-intl";
import { describe, expect, it, vi } from "vite-plus/test";

const observed = vi.hoisted(() => {
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  const entries = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => entries.get(k) ?? null,
    setItem: (k: string, v: string) => entries.set(k, v),
    removeItem: (k: string) => entries.delete(k),
  });
  return { submit: undefined as ComponentProps<typeof ChatPromptEditor>["onSubmit"] | undefined };
});
vi.mock("./prompt-editor/ChatPromptEditor.js", () => ({
  ChatPromptEditor(props: ComponentProps<typeof ChatPromptEditor>) {
    observed.submit = props.onSubmit;
    return null;
  },
}));

vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot(),
}));

import { catalogs } from "./i18n/messages.js";
import { ComposerPermissionMenu } from "./ComposerPermissionMenu.js";
import { DraftComposer, validateDraftCreation } from "./DraftComposer.js";
import { profileKey } from "./ProfileDetails.js";

describe("ComposerPermissionMenu three-state capabilities", () => {
  const renderMenu = (props: Partial<Parameters<typeof ComposerPermissionMenu>[0]> = {}) =>
    renderToStaticMarkup(
      createElement(
        IntlProvider,
        { locale: "zh-CN", messages: catalogs["zh-CN"] },
        createElement(ComposerPermissionMenu, {
          value: "ask",
          permissionsSupported: false,
          fullAccessAvailable: false,
          onChange: vi.fn(),
          onClose: vi.fn(),
          ...props,
        }),
      ),
    );

  it("displays the saved preference calmly while capabilities are pending and locks fullAccess", () => {
    const triggerHtml = renderMenu({ capabilitiesPending: true, value: "ask" });
    expect(triggerHtml).toContain("请求审批");
    expect(triggerHtml).not.toContain("不受支持");
    expect(triggerHtml).not.toContain("受限");

    const autoReviewHtml = renderMenu({ capabilitiesPending: true, value: "autoReview" });
    expect(autoReviewHtml).toContain("帮我审批");

    const inlineHtml = renderMenu({
      capabilitiesPending: true,
      value: "ask",
      presentation: "inline",
    });
    expect(inlineHtml).toMatch(/<button[^>]*disabled=""[^>]*data-permission-preset="fullAccess"/);
    expect(inlineHtml).not.toMatch(/<button[^>]*disabled=""[^>]*data-permission-preset="ask"/);
    expect(inlineHtml).toContain("项目就绪后确认可用权限");
  });

  it("still marks explicitly unsupported backends when capabilities are known", () => {
    const html = renderMenu({ capabilitiesPending: false, permissionsSupported: false });
    expect(html).toContain("权限模式不受支持");
  });
});

function validationMessage(validate: () => void) {
  try {
    validate();
  } catch (cause) {
    expect(cause).toBeInstanceOf(UiMessageError);
    return currentErrorText(cause);
  }
  throw new Error("Expected draft validation to fail");
}

describe("validateDraftCreation", () => {
  it("rejects creation when online capabilities have not synced yet", () => {
    expect(
      validationMessage(() =>
        validateDraftCreation({ id: "p1", core: {}, profiles: [] }, "", "ask"),
      ),
    ).toMatch(/能力信息尚未同步/);
  });

  it("rejects fullAccess when current generation revoked fullAccess", () => {
    expect(
      validationMessage(() =>
        validateDraftCreation(
          {
            id: "p1",
            core: { features: { permissionPresets: true, permissionFullAccess: false } },
            profiles: [],
          },
          "",
          "fullAccess",
        ),
      ),
    ).toMatch(/未启用完全访问/);
  });

  it("rejects creation instead of silently dropping an explicit missing profile revision", () => {
    expect(
      validationMessage(() =>
        validateDraftCreation(
          {
            id: "p1",
            core: { features: { permissionPresets: true, permissionFullAccess: true } },
            profiles: [{ id: "custom", revision: "rev-2" }],
          },
          profileKey({ id: "custom", revision: "rev-1" }),
          "ask",
        ),
      ),
    ).toMatch(/任务配置尚未加载或已失效/);
  });

  it("allows read-only profiles and verified writable permissions", () => {
    expect(() =>
      validateDraftCreation(
        {
          id: "p1",
          core: { features: { permissionPresets: false, permissionFullAccess: false } },
          profiles: [{ id: "reader", revision: "r1", readOnly: true }],
        },
        profileKey({ id: "reader", revision: "r1" }),
        "fullAccess",
      ),
    ).not.toThrow();

    expect(() =>
      validateDraftCreation(
        {
          id: "p1",
          core: { features: { permissionPresets: true, permissionFullAccess: true } },
          profiles: [{ id: "builder", revision: "r1", readOnly: false }],
        },
        profileKey({ id: "builder", revision: "r1" }),
        "fullAccess",
      ),
    ).not.toThrow();
  });
});

describe("first draft dispatch identity", () => {
  it.each(["create", "create-missing-turn", "upload", "goal", "send"] as const)(
    "recovers only the original %s operation at its dispatch boundary",
    async (boundary) => {
      const pid = crypto.randomUUID(),
        tid = crypto.randomUUID();
      const key = `areal-gui:draft:${pid}:new`,
        target = `areal-gui:draft:${pid}:${tid}`;
      const text = "original draft";
      localStorage.setItem(key, text);
      localStorage.setItem(`${key}:model`, "fixture/model");
      if (boundary === "goal") localStorage.setItem(`${key}:goal`, "true");
      if (boundary === "upload") attachmentDrafts.set(key, [new File(["data"], "attachment.txt")]);
      // 1-RTT 普通文本直发无二次 send 边界；用 pasted-text 显式覆盖 2-step send 派发边界。
      if (boundary === "send")
        attachmentDrafts.set(key, [{ kind: "pasted-text", text: "clipboard" }]);
      const project = {
        id: pid,
        root: "/workspace",
        pending: [],
        state: { connected: true },
        core: { features: { permissionPresets: true } },
        profiles: [],
        models: [{ providerId: "fixture", modelId: "model", enabled: true }],
      };
      const readAction = vi.fn<Action>(),
        action = vi.fn<Action>();
      const lost = Object.assign(new Error("response lost"), { submissionUnknown: true });
      if (boundary === "create") readAction.mockRejectedValueOnce(lost);
      else readAction.mockResolvedValueOnce({ threadId: tid });
      if (boundary === "upload") readAction.mockResolvedValueOnce({ projects: [project] });
      if (boundary === "goal") action.mockResolvedValueOnce({ revision: 4 });
      let duringDispatch: string | null = null;
      action.mockImplementationOnce(async () => {
        duringDispatch = localStorage.getItem(`${target}:pending`);
        throw boundary === "upload"
          ? Object.assign(new Error("upload lost"), {
              submissionUnknown: true,
              requestId: "attachment-request",
            })
          : lost;
      });
      observed.submit = undefined;
      renderToStaticMarkup(
        createElement(
          IntlProvider,
          { locale: "zh-CN", messages: catalogs["zh-CN"] },
          createElement(DraftComposer, {
            project,
            backendReady: true,
            readAction: readAction as Action,
            action: action as Action,
            onOpen: async () => {},
            onPanel: () => {},
          }),
        ),
      );
      expect(observed.submit).toBeTypeOf("function");
      observed.submit!(text);
      await vi.waitFor(() => expect(readAction).toHaveBeenCalled());
      await vi.waitFor(() => expect(sending.has(key)).toBe(false));
      const creation = readAction.mock.calls[0];
      expect(creation[0]).toBe("create");
      const id = (creation[1] as { requestId: string }).requestId;
      if (boundary === "create" || boundary === "create-missing-turn") {
        expect(action).not.toHaveBeenCalled();
        expect(JSON.parse(localStorage.getItem(`${key}:pending-create-request`)!)).toMatchObject({
          requestId: id,
          firstMessage: { text },
        });
        expect(localStorage.getItem(`${key}:pending-create`)).toBe(id);
      } else {
        expect(localStorage.getItem(`${key}:pending-create-request`)).toBeNull();
        expect(localStorage.getItem(`${key}:pending-create`)).toBeNull();
        if (boundary === "upload") {
          expect(action.mock.calls.map(([name]) => name)).toEqual(["media"]);
          expect(duringDispatch).toBeNull();
          expect(localStorage.getItem(`${target}:pending`)).toBeNull();
          expect(attachmentDrafts.get(target)).toHaveLength(1);
          expect(localStorage.getItem(target)).toBe(text);
        } else {
          const call = action.mock.calls.at(-1)!;
          expect(call[0]).toBe(boundary === "goal" ? "manage" : "send");
          const original = (call[1] as { requestId: string }).requestId;
          expect(original).toBeTypeOf("string");
          expect(original).not.toBe(id);
          expect(duringDispatch).toBe(original);
          expect(localStorage.getItem(`${target}:pending`)).toBe(original);
          expect(localStorage.getItem(`${target}:pending-goal`)).toBe(
            boundary === "goal" ? original : null,
          );
        }
      }
      attachmentDrafts.delete(key);
      attachmentDrafts.delete(target);
    },
  );
});
