import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";
import { IntlProvider } from "react-intl";
import { catalogs } from "./i18n/messages.js";
import { ComposerPermissionMenu } from "./ComposerPermissionMenu.js";
import { permissionMode, planModeOptions } from "./permissions.js";

function renderPermissionMenu(
  locale: "zh-CN" | "en",
  props: Partial<Parameters<typeof ComposerPermissionMenu>[0]> & {
    value: Parameters<typeof ComposerPermissionMenu>[0]["value"];
  },
) {
  return renderToStaticMarkup(
    createElement(
      IntlProvider,
      { locale, messages: catalogs[locale] },
      createElement(ComposerPermissionMenu, {
        permissionsSupported: true,
        fullAccessAvailable: true,
        onChange() {},
        onClose() {},
        ...props,
      }),
    ),
  );
}

describe("permissionMode and ComposerPermissionMenu bypassPermissions label", () => {
  it("recognizes explicit bypassPermissions and CLI unrestricted empty-approval configs as bypassPermissions", () => {
    expect(permissionMode({ permissionMode: "bypassPermissions" })).toBe("bypassPermissions");
    expect(permissionMode({ options: { permissionMode: "bypassPermissions" } })).toBe(
      "bypassPermissions",
    );
    expect(permissionMode({ options: { permissionPreset: "bypassPermissions" } })).toBe(
      "bypassPermissions",
    );
    expect(
      permissionMode({
        readOnly: false,
        options: {
          approvalTools: [],
          preapprovedTools: [],
          readOnly: false,
        },
      }),
    ).toBe("bypassPermissions");
  });

  it("renders 完全访问 (zh-CN) and Full access (en) for bypassPermissions instead of 自动执行", () => {
    const cliBypassConfig = {
      readOnly: false,
      options: {
        approvalTools: [],
        preapprovedTools: [],
        readOnly: false,
      },
    };
    const mode = permissionMode(cliBypassConfig);

    const zhHtml = renderPermissionMenu("zh-CN", {
      value: mode,
      configuration: cliBypassConfig,
      fullAccessAvailable: false,
    });
    expect(zhHtml).toContain("完全访问");
    expect(zhHtml).not.toContain("自动执行");
    expect(zhHtml).not.toContain("权限受限");

    const enHtml = renderPermissionMenu("en", {
      value: "bypassPermissions",
      configuration: cliBypassConfig,
      fullAccessAvailable: false,
    });
    expect(enHtml).toContain("Full access");
    expect(enHtml).not.toContain("Automatic execution");
  });

  it("keeps auto, plan, ask, and autoReview labels distinct from bypassPermissions", () => {
    expect(renderPermissionMenu("zh-CN", { value: "auto" })).toContain("自动执行");
    expect(renderPermissionMenu("en", { value: "auto" })).toContain("Automatic execution");
    expect(
      permissionMode({
        readOnly: true,
        options: planModeOptions(true),
      }),
    ).toBe("plan");
    expect(renderPermissionMenu("zh-CN", { value: "plan" })).toContain("计划");
    expect(renderPermissionMenu("en", { value: "plan" })).toContain("Plan");
    expect(renderPermissionMenu("zh-CN", { value: "ask" })).toContain("请求审批");
    expect(renderPermissionMenu("en", { value: "ask" })).toContain("Ask for approval");
    expect(renderPermissionMenu("zh-CN", { value: "autoReview" })).toContain("帮我审批");
    expect(renderPermissionMenu("en", { value: "autoReview" })).toContain("Review for me");
  });
});
