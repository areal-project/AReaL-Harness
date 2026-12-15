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
