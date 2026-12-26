import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "react-intl";
import { expect, onTestFinished, test, vi } from "vite-plus/test";
import { catalogs } from "../i18n/messages.js";
import type { Action, Data } from "../services.js";
import { PluginSkillsPage } from "./PluginSkillsPage.js";

function mount(failureCode = "CAPACITY_EXCEEDED") {
  const host = document.createElement("main");
  document.body.append(host);
  const root = createRoot(host);
  onTestFinished(() => {
    root.unmount();
    host.remove();
  });
  const projects = Array.from({ length: 26 }, (_, index) => ({
    id: String(index),
    root: index < 2 ? "/parent-" + index + "/sp2" : "/project-" + index,
  }));
  const failures = new Set<string>();
  const availability = new Map<string, boolean>();
  const requests: string[] = [];
  let running = 0,
    peak = 0;
  const action = vi.fn(async (method: string, params: Data) => {
    if (method !== "resources" || params.operation !== "skills")
      throw new Error("Unexpected request");
    const id = params.projectId ?? params.scope;
    requests.push(id);
    peak = Math.max(peak, ++running);
    await Promise.resolve();
    running--;
    if (failures.has(id))
      throw Object.assign(new Error("Host command failed"), { code: failureCode });
    return { revision: 1, data: [{ id, name: "skill-" + id, enabled: true }] };
  });
  const render = (connected = true, compact = false, active = true, index = 25) => {
    const project = { ...projects[index], state: { connected } };
    flushSync(() =>
      root.render(
        <IntlProvider locale="en" messages={catalogs.en}>
          <PluginSkillsPage
            active={active}
            action={action as unknown as Action}
            projects={projects.map((item, i) => ({
              ...(i === index ? project : item),
              workspaceAvailable: availability.get(item.id),
            }))}
            project={project}
            packageSkills={[]}
            selected={null}
            compact={compact}
            createBusy={false}
            onOpen={vi.fn()}
            onManagePlugin={vi.fn()}
            onStartDraft={vi.fn()}
            onCreate={vi.fn()}
            onBrowseMarket={vi.fn()}
          />
        </IntlProvider>,
      ),
    );
  };
  const count = () => host.querySelector("h2 small")?.textContent;
  return { host, render, failures, availability, requests, count, peak: () => peak };
}

test("bounds overlapping Skills refreshes and requests personal and active scopes first", async () => {
  const page = mount();
  page.render();
  await Promise.resolve();
  window.dispatchEvent(new Event("areal-plugins-changed"));
  await vi.waitFor(() => expect(page.count()).toBe("27"));
  expect.soft(page.peak()).toBeLessThanOrEqual(4);
  expect(page.requests.slice(0, 2)).toEqual(["user", "25"]);
  expect(page.host.textContent).toContain("sp2 · parent-0");
  expect(page.host.textContent).toContain("sp2 · parent-1");
});

test("keeps known counts, separates active and background failures and retries from the notice", async () => {
  const page = mount();
  page.render();
  await vi.waitFor(() => expect(page.count()).toBe("27"));
  for (let i = 0; i < 15; i++) page.failures.add(String(i));
  page.failures.add("25");
  window.dispatchEvent(new Event("areal-plugins-changed"));
  const notice = () => page.host.querySelector('[data-testid="feedback-notice"]');
  await vi.waitFor(() => expect(notice()).toBeTruthy());
  expect.soft(page.count()).toBe("27");
  expect.soft(notice()?.textContent).not.toContain("Host command failed");
  const details = notice()?.querySelector("details");
  expect(details?.open).toBe(false);
  expect(notice()?.querySelector('[role="status"]')?.textContent).toContain("project-25");
  details!.querySelector("summary")!.click();
  expect(details?.querySelectorAll("li")).toHaveLength(15);
  expect(details?.textContent).toContain("sp2 · parent-0");
  expect(details?.textContent).toContain("Too much is running at once");
  page.failures.clear();
  const retry = Array.from(notice()!.querySelectorAll("button")).find((button) =>
    button.textContent?.includes("Retry"),
  );
  expect(retry).toBeTruthy();
  retry!.click();
  await vi.waitFor(() => expect(notice()).toBeNull());
  expect(page.requests.filter((id) => id === "25")).toHaveLength(3);
});

test("retries an unavailable active project once when it connects in settings", async () => {
  const page = mount();
  page.failures.add("25");
  page.render(false, true);
  await vi.waitFor(() => expect(page.count()).toBe("26"));
  page.failures.clear();
  page.render(true, true);
  await vi.waitFor(() => expect(page.count()).toBe("27"));
  page.render(true, true);
  expect(page.requests.filter((id) => id === "25")).toHaveLength(2);
  expect(page.host.textContent).toContain("skill-25");
});

test("recovers a failed ready project on reconnect even if the first retry also failed", async () => {
  const page = mount();
  page.failures.add("25");
  page.render(false);
  await vi.waitFor(() => expect(page.count()).toBe("26"));
  page.render(true);
  await vi.waitFor(() => expect(page.requests.filter((id) => id === "25")).toHaveLength(2));
  page.render(false);
  page.failures.clear();
  page.render(true);
  await vi.waitFor(() => expect(page.count()).toBe("27"));
  expect(page.requests.filter((id) => id === "25")).toHaveLength(3);
  expect(page.requests.filter((id) => id === "user")).toHaveLength(1);
});

test("stops hidden sweeps and refreshes the latest project on return", async () => {
  const page = mount();
  page.render();
  await Promise.resolve();
  page.render(true, false, false);
  const started = page.requests.length;
  page.render(true, false, false, 23);
  window.dispatchEvent(new Event("areal-plugins-changed"));
  await new Promise((resolve) => requestAnimationFrame(resolve));
  expect(page.requests).toHaveLength(started);
  page.render(true, false, true, 23);
  await vi.waitFor(() => expect(page.count()).toBe("27"));
  expect(page.requests.slice(started, started + 2)).toEqual(["user", "23"]);
  expect(page.requests).toHaveLength(started + 27);
});

test("skips missing workspaces, keeps real failures and reads restored sources", async () => {
  const page = mount("CORE_UNAVAILABLE");
  for (let i = 0; i < 8; i++) {
    page.availability.set(String(i), false);
    page.failures.add(String(i));
  }
  page.availability.set("25", true);
  page.failures.add("25");
  page.render();
  const notice = () => page.host.querySelector('[data-testid="feedback-notice"]');
  await vi.waitFor(() => expect(notice()?.textContent).toContain("project-25"));
  expect(notice()?.textContent).toContain(catalogs.en["errors.CORE_UNAVAILABLE"]);
  expect(page.requests).toHaveLength(19);
  expect(page.requests.filter((id) => page.availability.get(id) === false)).toEqual([]);
  expect(notice()?.querySelector("details")).toBeNull();
  expect(page.host.textContent).not.toContain("parent-0");

  page.failures.delete("25");
  page.failures.delete("0");
  page.availability.set("0", true);
  page.render();
  await vi.waitFor(() => expect(page.count()).toBe("20"));
  expect(notice()).toBeNull();
  expect(page.requests.filter((id) => id === "0")).toHaveLength(1);
  expect(page.host.textContent).toContain("skill-0");
});
