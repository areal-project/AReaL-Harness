import { createContext, useContext, useLayoutEffect, useMemo, useSyncExternalStore } from "react";
import {
  UI_FONTS,
  CODE_FONTS,
  normalizeApplicationSettings,
  paletteVariables,
  type ApplicationSettings,
} from "./applicationSettings.js";
const key = "areal-gui:application-preferences";
let value: ApplicationSettings;
try {
  value = normalizeApplicationSettings(JSON.parse(localStorage.getItem(key) ?? "{}"));
} catch {
  value = normalizeApplicationSettings(null);
}
const listeners = new Set<() => void>();
if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.key !== key && event.key !== null) return;
    try {
      value = normalizeApplicationSettings(JSON.parse(event.newValue ?? "{}"));
    } catch {
      value = normalizeApplicationSettings(null);
    }
    listeners.forEach((listener) => listener());
  });
}
export function setApplicationPreferences(patch: Partial<ApplicationSettings>) {
  const next = normalizeApplicationSettings({ ...value, ...patch });
  if (typeof localStorage !== "undefined") {
    localStorage.setItem(key, JSON.stringify(next));
  }
  value = next;
  listeners.forEach((listener) => listener());
}
export function getApplicationPreferences(): ApplicationSettings {
  return value;
}
export function subscribeApplicationPreferences(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
export const FollowUpContext = createContext<unknown>(undefined);
export function followUpPreference(busyEnter: unknown, fallback: ApplicationSettings["followUp"]) {
  return busyEnter === "queue" || busyEnter === "steer" ? busyEnter : fallback;
}
export function useApplicationPreferences() {
  const busyEnter = useContext(FollowUpContext);
  const preferences = useSyncExternalStore(
    subscribeApplicationPreferences,
    getApplicationPreferences,
    getApplicationPreferences,
  );
  const followUp = followUpPreference(busyEnter, preferences.followUp);
  return useMemo(
    () => (followUp === preferences.followUp ? preferences : { ...preferences, followUp }),
    [preferences, followUp],
  );
}
// One effective motion preference serves CSS and Web Animations/scrolling.
const motionQuery =
  typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia("(prefers-reduced-motion: reduce)")
    : null;
const subscribeMotion = (listener: () => void) => {
  motionQuery?.addEventListener("change", listener);
  return () => motionQuery?.removeEventListener("change", listener);
};
export function useReducedMotion() {
  const { reducedMotion } = useApplicationPreferences();
  const system = useSyncExternalStore(
    subscribeMotion,
    () => motionQuery?.matches ?? false,
    () => false,
  );
  return reducedMotion === "on" || (reducedMotion === "system" && system);
}
export function useAppearance(dark: boolean) {
  const prefs = useApplicationPreferences();
  const reducedMotion = useReducedMotion();
  useLayoutEffect(() => {
    document.documentElement.dataset.reducedMotion = String(reducedMotion);
    const palette = prefs[dark ? "dark" : "light"],
      fonts = palette.fonts;
    const vars = {
      "--interactive-cursor": prefs.pointerCursor ? "pointer" : "default",
      "-webkit-font-smoothing": prefs.fontSmoothing ? "antialiased" : "auto",
      ...paletteVariables(palette, dark),
      "--font-sans": UI_FONTS[fonts.uiFont],
      "--font-content":
        UI_FONTS[fonts.contentFont === "inherit" ? fonts.uiFont : fonts.contentFont],
      "--font-mono": CODE_FONTS[fonts.codeFont],
      "--content-font-size": `${prefs.contentSize}px`,
    };
    for (const [name, value] of Object.entries(vars))
      document.documentElement.style.setProperty(name, value);
  }, [prefs, dark, reducedMotion]);
}
