import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { BrowserHostAuthGate } from "./BrowserHostAuthStatus.js";
import { getBrowserHostAuthStatus } from "./browser-host-bootstrap.js";
import { useStartupPresentation } from "./state/useStartupPresentation.js";

const effects = vi.hoisted(() => [] as Array<() => void | (() => void)>);
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useEffect: (effect: () => void | (() => void)) => {
    effects.push(effect);
  },
}));
vi.mock("./state/startupTiming.js", () => ({ markRendererStartup: vi.fn() }));
import { markRendererStartup } from "./state/startupTiming.js";
import type { PlatformServices } from "./services.js";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
vi.mock("./browser-host-bootstrap.js", () => ({
  getBrowserHostAuthStatus: vi.fn(),
  subscribeBrowserHostAuth: vi.fn(),
  resumeBrowserHostAuth: vi.fn(),
}));
vi.mock("./i18n/IntlProvider.js", () => ({
  useI18n: () => ({
    t: (id: string, values?: Record<string, string>) =>
      values ? Object.values(values).join(" ") : id,
  }),
}));

function Startup() {
  useStartupPresentation(
    {} as PlatformServices,
    {
      themeReady: false,
      startupReady: false,
      restorationFailed: false,
      projectFailureReady: false,
    },
    undefined,
    { projectId: "", threadId: "", connectionGeneration: 0 },
  );
  return <output>Loading</output>;
}
function render(status: ReturnType<typeof getBrowserHostAuthStatus>) {
  vi.mocked(getBrowserHostAuthStatus).mockReturnValue(status);
  const html = renderToStaticMarkup(
    <BrowserHostAuthGate>
      <Startup />
    </BrowserHostAuthGate>,
  );
  const cleanup = effects.splice(0).map((effect) => effect());
  vi.advanceTimersByTime(15001);
  for (const dispose of cleanup) dispose?.();
  return html;
}
it("isolates the workbench and pauses startup until approval, including after expiry", () => {
  vi.useFakeTimers();
  vi.stubGlobal("window", globalThis);
  const pairing = render({
    state: "pairing",
    requestId: "fixture",
    fingerprint: "abcdefgh",
    expiresAt: 1000,
  });
  expect(pairing).toContain('inert="" aria-hidden="true"><output>Loading');
  expect(pairing).toContain("--scope observe,submit,approve,manage");
  expect(render({ state: "error", reason: "expired" })).toContain(
    'inert="" aria-hidden="true"><output>Loading',
  );
  expect(markRendererStartup).not.toHaveBeenCalledWith("startup_delayed");
  const approved = render({ state: "authenticated" });
  expect(markRendererStartup).toHaveBeenCalledWith("startup_delayed");
  expect(approved).not.toContain("inert");
  expect(approved).not.toContain("browser-host-auth-status");
});
