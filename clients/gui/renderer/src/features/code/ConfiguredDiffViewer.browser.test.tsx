import { createRoot } from "react-dom/client";
import { expect, onTestFinished, test, vi } from "vite-plus/test";
import { ApplicationIntlProvider } from "../../i18n/IntlProvider.js";
import { DiffViewer } from "./ConfiguredDiffViewer.js";

test("the deferred diff renderer paints both sides on first use", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  onTestFinished(() => {
    root.unmount();
    host.remove();
  });
  let painted!: () => void;
  const ready = new Promise<void>((resolve) => {
    painted = resolve;
  });
  root.render(
    <ApplicationIntlProvider>
      <DiffViewer
        options={{
          onPostRender: (_node, _instance, phase) => {
            if (phase !== "unmount") painted();
          },
        }}
        oldFile={{ name: "file.txt", contents: "before\n" }}
        newFile={{ name: "file.txt", contents: "after\n" }}
      />
    </ApplicationIntlProvider>,
  );
  await ready;
  await vi.waitFor(() => {
    const text = host.querySelector("[data-diff-viewer] diffs-container")?.shadowRoot?.textContent;
    expect(text).toContain("before");
    expect(text).toContain("after");
  });
});
