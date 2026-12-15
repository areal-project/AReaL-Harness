export function browserAddress(input: string) {
  const value = input.trim();
  if (!value || /\s/.test(value.split("/")[0])) throw Error("INVALID_PARAMS");
  const local = /^(?:localhost|127(?:\.\d+){3}|\[::1\]|0\.0\.0\.0)(?:[:/?#]|$)/i.test(value);
  const url = new URL(
    /^https?:\/\//i.test(value) ? value : (local ? "http://" : "https://") + value,
  );
  if (url.username || url.password || /^(?!https?:)[a-z][\w+.-]*:(?!\d+(?:[/?#]|$))/i.test(value))
    throw Error("INVALID_PARAMS");
  return url.href;
}

export function displayHost(url?: string) {
  if (!url || url === "about:blank") return "";
  try {
    return new URL(url).host.replace(/^www\./, "");
  } catch {
    return "";
  }
}

export function browserTabTitle(page?: { title: string; url: string }) {
  if (!page) return "";
  const host = displayHost(page.url);
  const path = host && new URL(page.url).pathname;
  const title = page.title !== page.url && page.title !== "about:blank" ? page.title : "";
  return [title, host + (path === "/" ? "" : path)].filter(Boolean).join(" · ");
}
