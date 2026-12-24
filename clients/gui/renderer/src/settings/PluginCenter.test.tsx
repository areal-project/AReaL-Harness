import { renderToStaticMarkup } from "react-dom/server";
import { IntlProvider } from "react-intl";
import { expect, it, vi } from "vite-plus/test";
import { catalogs } from "../i18n/messages.js";
import { PluginCenter } from "./PluginCenter.js";
import { UnsavedChangesProvider } from "./UnsavedChanges.js";

const requestId = "239dbf85-fe65-4816-85bf-2a2cb5711a43";

it.each([
  ["zh-CN", { projectless: true, root: "/tasks/" + requestId }, "不在项目中工作"],
  ["en", { projectless: true, root: "/tasks/" + requestId }, "Work outside a project"],
  ["en", { root: "/projects/sample" }, "sample"],
  ["zh-CN", { root: "/projects/sample", name: "Example" }, "Example"],
] as const)("shows the plugin management context in %s for %o", (locale, details, label) => {
  const project = { id: "owner", ...details };
  const markup = renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalogs[locale]}>
      <UnsavedChangesProvider>
        <PluginCenter
          active
          surface="workspace"
          project={project}
          projects={[project]}
          action={vi.fn()}
          marketRequest={0}
          onSettings={vi.fn()}
          onMarket={vi.fn()}
          onChooseProject={vi.fn()}
          onSelectProject={vi.fn()}
          onStartDraft={vi.fn()}
        />
      </UnsavedChangesProvider>
    </IntlProvider>,
  );
  const context = markup.match(/<span[^>]*class="plugin-management-context"[^>]*>.*?<\/span>/)?.[0];
  expect(context).toContain(">" + label + "</span>");
  expect(context).toContain(
    'aria-description="' + ("projectless" in details ? label : details.root) + '"',
  );
  expect(context).not.toContain(requestId);
});
