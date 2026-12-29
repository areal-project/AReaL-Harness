import { expect, test } from "nsh/test";
import { buildHtmlPreview } from "../features/files/htmlPreview";

test("HTML preview rebuilds static content under a trusted CSP before any file input", () => {
  const markup = '<meta http-equiv="refresh" content="0;url=https://sink.invalid">' +
    '<h1 onclick="alert(1)">Title</h1><script>window.marker=1</script>' +
    '<form action="https://sink.invalid"><iframe srcdoc="<script>alert(1)</script>"></iframe>' +
    '<svg onload="alert(1)"><image href="https://sink.invalid" /></svg>' +
    '<img src="https://sink.invalid"><link rel="stylesheet" href="https://sink.invalid">' +
    '<p style="background:url(https://sink.invalid)">text</p>';
  const html = buildHtmlPreview(markup);
  expect(html.startsWith('<!doctype html><html><head><meta http-equiv="Content-Security-Policy"')).toBe(true);
  for (const directive of ["default-src 'none'", "style-src 'unsafe-inline'", "img-src data:", "frame-src 'none'", "connect-src 'none'", "form-action 'none'"]) {
    expect(html).toContain(directive);
  }
  expect(html).toContain("<h1>Title</h1>");
  expect(html).toContain("<p>text</p>");
  expect(/<(script|form|svg|iframe|link|img)|onclick|onload|sink.invalid|refresh/i.test(html)).toBe(false);
});
