import { describe, expect, it } from "vite-plus/test";
import {
  officialMarket,
  pluginInterface,
  previewFromResult,
  reviewDigest,
} from "./pluginMetadata.js";

const resolved = { id: "demo", source: "local", sourceDigest: "source", revision: 0 };

describe("reviewing a resolved package", () => {
  it("uses the admission digest when supplied, otherwise the source digest", () => {
    const preview = previewFromResult({ ...resolved, admissionDigest: "reviewed" });
    expect(preview).toMatchObject({ ...resolved, admissionDigest: "reviewed" });
    expect(reviewDigest(preview!)).toBe("reviewed");
    expect(reviewDigest(resolved)).toBe("source");
  });
  it.each([
    { id: " " },
    { sourceDigest: "" },
    { admissionDigest: " " },
    { revision: -1 },
    { revision: 1.5 },
  ])("rejects an incomplete preview %j", (invalid) => {
    expect(previewFromResult({ ...resolved, ...invalid })).toBeNull();
  });
});

it("classifies only the known official marketplace repositories as public", () => {
  expect(officialMarket("https://github.com/OpenAI/plugins")).toBe(true);
  expect(officialMarket("https://github.com/Sailfishc/areal-plugin.git/")).toBe(true);
  expect(officialMarket("https://github.com/openai/plugins-fork")).toBe(false);
  expect(officialMarket(null)).toBe(false);
});

it("uses only correctly typed interface fields from plugin metadata", () => {
  expect(
    pluginInterface({ category: 42, defaultPrompt: ["try", false], capabilities: "publish" }),
  ).toMatchObject({ category: undefined, defaultPrompt: ["try"], capabilities: [] });
});

it("accepts a catalog brand color only as a hex color", () => {
  expect(pluginInterface({ brandColor: "#0aBC34", shortDescription: "Preview" })).toMatchObject({
    brandColor: "#0aBC34",
    shortDescription: "Preview",
  });
  expect(pluginInterface({ brandColor: "url(./logo.png)" }).brandColor).toBeUndefined();
});
