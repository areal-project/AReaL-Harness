import {
  applyScopedBulkToggle,
  computeFrozenModelOrder,
  guessProviderFromApiKeyPrefix,
  needsBaseUrlVersionHint,
  pickSmartDefaultModels,
} from "./index.ts";
function equal(actual: unknown, expected: unknown) {
  if (JSON.stringify(actual) !== JSON.stringify(expected))
    throw Error("Unexpected result: " + JSON.stringify(actual));
}
const excluded = [
  "embed",
  "tts",
  "whisper",
  "image",
  "audio",
  "moderation",
  "realtime",
  "rerank",
].map((id) => "gpt-" + id);
equal(
  pickSmartDefaultModels(
    [...excluded, "other", { id: "gpt-x", enabled: false }, "gpt-x", "  "],
    "openai-api",
    1,
  ),
  ["gpt-x"],
);
equal(pickSmartDefaultModels(["a", "b", "c", "d", "e", "f", "g"], "custom-compatible"), [
  "a",
  "b",
  "c",
  "d",
  "e",
  "f",
]);
equal(pickSmartDefaultModels(["a"], "unknown", 0), []);
for (const [prefix, provider] of [
  ["sk-or-", "openrouter"],
  ["AIza", "gemini-openai"],
  ["sk-proj-", "openai-api"],
  ["sk-svcacct-", "openai-api"],
  ["sk-" + "a".repeat(32), "deepseek"],
  ["sk-short", undefined],
] as const)
  equal(guessProviderFromApiKeyPrefix(prefix), provider);
equal(needsBaseUrlVersionHint("http://localhost:1234/"), true);
for (const url of [
  "https://api.deepseek.com",
  "https://example.org/openai/v1/",
  "https://example.org/v1beta/openai",
  "invalid",
])
  equal(needsBaseUrlVersionHint(url), false);
const rows = [
  { id: "new", enabled: false },
  { id: "b", enabled: true },
  { id: "a", enabled: true },
];
equal(computeFrozenModelOrder(rows, ["a", "gone", "b"]), ["a", "b", "new"]);
const invert = applyScopedBulkToggle(rows, ["new", "b"], "invert", 2);
equal(
  invert.map((m) => m.enabled),
  [true, false, true],
);
equal(computeFrozenModelOrder(invert, ["a", "b", "new"]), ["a", "b", "new"]);
equal(applyScopedBulkToggle(rows, ["new"], "selectAll", 2), rows);
const many = Array.from({ length: 70 }, (_, i) => ({ id: String(i), enabled: i === 69 }));
const result = applyScopedBulkToggle(
  many,
  many.slice(0, -1).map((m) => m.id),
  "selectAll",
);
equal(result.filter((m) => m.enabled).length, 64);
equal(result[69], many[69]);
equal(many.filter((m) => m.enabled).length, 1);
