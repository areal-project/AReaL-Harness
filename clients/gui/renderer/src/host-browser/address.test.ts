import { expect, test } from "vite-plus/test";
import { browserAddress, displayHost } from "./address.js";

test.each([
  [" example.org ", "https://example.org/"],
  ["localhost:5173/dev", "http://localhost:5173/dev"],
  ["127.0.0.1:3000", "http://127.0.0.1:3000/"],
  ["[::1]:9090", "http://[::1]:9090/"],
  ["http://local.test/path?q=x", "http://local.test/path?q=x"],
])("normalizes %s", (input, expected) => expect(browserAddress(input)).toBe(expected));
test.each(["", "file:///path", "javascript:alert(1)", "https://a:b@example.org/"])(
  "rejects %s",
  (value) => expect(() => browserAddress(value)).toThrow(),
);
test("blur and launch hints never show queries", () => {
  expect(displayHost("https://www.example.org/report?q=private")).toBe("example.org");
  expect(displayHost("about:blank")).toBe("");
});

test("same-host tab titles support title, host and path searches without queries", async () => {
  const { browserTabTitle } = await import("./address.js");
  const labels = [
    ["行程详情", "safe"],
    ["Public", "publicA"],
  ].map(([title, path]) =>
    browserTabTitle({ title, url: "http://127.0.0.1:62794/" + path + "?secret#token" }),
  );
  expect(labels).toEqual(["行程详情 · 127.0.0.1:62794/safe", "Public · 127.0.0.1:62794/publicA"]);
  for (const query of ["行程", "Public", "/safe", "/publicA"])
    expect(labels.filter((title) => title.includes(query))).toHaveLength(1);
});
