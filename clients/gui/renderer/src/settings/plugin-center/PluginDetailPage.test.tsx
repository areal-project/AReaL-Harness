import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { ApplicationIntlProvider } from "../../i18n/IntlProvider.js";
import { PluginDetailPage } from "./PluginDetailPage.js";
import { pluginDetailPresentation } from "./pluginDetailPresentation.js";

const clicks = vi.hoisted(() => new Map<string, () => void>());
const disclosure = vi.hoisted(() => ({
  open: false,
  querySelector: vi.fn(),
  scrollIntoView: vi.fn(),
}));
vi.mock("@areal/ui-web", async (importOriginal) => {
  const ui = await importOriginal<typeof import("@areal/ui-web")>();
  return {
    ...ui,
    Button: (props: ComponentProps<typeof ui.Button>) => {
      const { children, onClick, disabled } = props;
      if (onClick && !disabled) {
        const text =
          typeof children === "string"
            ? children
            : Array.isArray(children)
              ? children[0]?.props?.children
              : null;
        if (typeof text === "string") clicks.set(text, onClick as () => void);
      }
      return createElement(ui.Button, props);
    },
  };
});
vi.mock("../SettingsDisclosure.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../SettingsDisclosure.js")>();
  return {
    SettingsDisclosure: (props: ComponentProps<typeof original.SettingsDisclosure>) => {
      if (props.title === "逐项声明与兼容性" && props.ref && typeof props.ref === "object")
        Object.assign(props.ref, { current: disclosure });
      return createElement(original.SettingsDisclosure, props);
    },
  };
});

type Props = ComponentProps<typeof PluginDetailPage>;
function render(
  mode:
    | "partial"
    | "healthy"
    | "unknown"
    | "pending"
    | "config"
    | "blocked"
    | "review"
    | "disabled"
    | "offline"
    | "changed"
    | "uninstalled",
) {
  const installed = !["review", "uninstalled"].includes(mode);
  const report = {
    digest: "installed-digest",
    compatibility: { state: mode === "blocked" ? "blocked" : "allowed", reasonCodes: [] },
    components:
      mode === "healthy"
        ? []
        : [
            {
              kind: "commands",
              sourceField: "installed-field",
              status: "unsupported",
              activationRequirements: [],
              reasonCodes: [],
            },
          ],
  };
  const detail = {
    id: "sample",
    name: "Sample",
    source: "/sample",
    revision: 3,
    sourceDigest: mode === "changed" ? "candidate-digest" : "installed-digest",
    installed,
    enabled: installed && mode !== "disabled",
    installedDigest: installed ? report.digest : null,
    installedVersion: "1.0",
    installedOnboardingSkill: "setup",
    installedMetadata: {
      displayName: "Sample",
      components: [],
      interface: { defaultPrompt: ["Review my changes"] },
    },
    interface: { defaultPrompt: ["Candidate only"] },
    components: [],
    skills: [],
    diagnostics: [],
    installedComponentSupport: report,
    componentSupport: {
      ...report,
      digest: "candidate-digest",
      components: [{ ...report.components[0], sourceField: "candidate-field" }],
    },
    userConfiguration:
      mode === "config"
        ? {
            missingRequired: ["TOKEN"],
            fields: { TOKEN: { definition: { type: "string", required: true, sensitive: true } } },
          }
        : undefined,
  };
  const session = {
    host: { projectId: "project", project: { id: "project" }, connected: mode !== "offline" },
    navigation: { route: { kind: "plugin" }, selected: detail.id },
    controls: {
      connections: [],
      installReview: mode === "review",
      preview: mode === "review" ? detail : null,
    },
    reads: {
      detail,
      readiness: { pluginId: detail.id, installedDigest: detail.installedDigest, available: true },
    },
    writes: {},
    operationState: {
      scope: "user",
      setupThreadId: "setup-thread",
      disabled: mode === "unknown" || mode === "pending",
    },
  } as unknown as Props["session"];
  const mutate = vi.fn(),
    recoverSubmission = vi.fn(),
    startPluginDraft = vi.fn(),
    onOpenThread = vi.fn();
  const operations = {
    mutate,
    recoverSubmission,
    projectPendingEntries: [],
    previewCurrent: mode === "review",
    pendingKind: mode === "unknown" ? "unknown" : mode === "pending" ? "active" : "none",
    recoverable:
      mode === "unknown"
        ? {
            projectId: "project",
            pluginId: "sample",
            mutation: "pluginSetup",
            requestId: "original-request",
          }
        : null,
  } as unknown as Props["operations"];
  const presentation = pluginDetailPresentation({ session, operations, surface: "workspace" });
  const props = {
    session,
    operations,
    presentation,
    options: { active: true, onOpenThread, thread: { id: "current" } },
    drafts: { startPluginDraft },
    catalogView: { marketFor: () => undefined, catalogRevision: () => 3 },
    isDetail: true,
    openSkill: vi.fn(),
  } as unknown as Props;
  const html = renderToStaticMarkup(
    <ApplicationIntlProvider>
      <PluginDetailPage {...props} />
    </ApplicationIntlProvider>,
  );
  const primary = [...html.matchAll(/<button[^>]*data-variant="default"[^>]*>([^<]*)/g)].map(
    (m) => m[1],
  );
  return { html, primary, mutate, recoverSubmission, startPluginDraft, onOpenThread, detail };
}

describe("PluginDetailPage", () => {
  beforeEach(() => {
    clicks.clear();
    disclosure.open = false;
    vi.clearAllMocks();
  });
  it.each([
    ["healthy", "试用"],
    ["partial", "试用"],
    ["uninstalled", "安装"],
    ["disabled", "在当前项目启用"],
    ["offline", "连接项目后台"],
    ["blocked", "查看兼容性"],
    ["config", "填写配置"],
    ["unknown", "查看插件提交"],
    ["review", "安装到用户"],
  ] as const)("keeps the sole primary action in %s", (mode, label) => {
    expect(render(mode).primary).toEqual([label]);
  });
  it("uses installed examples to start a draft and keeps setup navigation independent", () => {
    const { html, mutate, startPluginDraft, onOpenThread, detail } = render("healthy");
    expect(html).not.toContain("Candidate only");
    expect(html).toMatch(/data-variant="outline"[^>]*>运行设置/);
    expect(html).toMatch(/data-variant="link"[^>]*>打开设置对话/);
    clicks.get("Review my changes")!();
    expect(startPluginDraft).toHaveBeenCalledWith(detail, "Review my changes");
    clicks.get("打开设置对话")!();
    expect(onOpenThread).toHaveBeenCalledWith("project", "setup-thread");
    expect(mutate).not.toHaveBeenCalled();
    clicks.get("运行设置")!();
    expect(mutate).toHaveBeenCalledExactlyOnceWith({
      operation: "pluginSetup",
      id: "sample",
      threadId: "current",
    });
  });
  it("opens one disclosure with separate installed and candidate reports", () => {
    const { html } = render("changed");
    expect(html.match(/查看声明/g)).toHaveLength(1);
    expect(html).toMatch(
      /逐项声明与兼容性.*已安装组件支持.*installed-field.*目录组件支持.*candidate-field/s,
    );
    clicks.get("查看声明")!();
    expect(disclosure.open).toBe(true);
    expect(disclosure.scrollIntoView).toHaveBeenCalledWith({ block: "start" });
  });
  it("keeps required fields visible before examples", () => {
    const { html } = render("config");
    expect(html).toMatch(/需要配置 TOKEN.*plugin-config-TOKEN.*Review my changes/s);
    expect(html).not.toContain("暂不支持");
  });
  it("waits for pending work and checks an unknown result without submitting again", () => {
    expect(render("pending").primary).toEqual([]);
    const { html, mutate, recoverSubmission } = render("unknown");
    expect(html).toContain("结果待确认");
    clicks.get("查看插件提交")!();
    expect(recoverSubmission).toHaveBeenCalledOnce();
    expect(mutate).not.toHaveBeenCalled();
    expect(clicks.has("运行设置")).toBe(false);
  });
});
