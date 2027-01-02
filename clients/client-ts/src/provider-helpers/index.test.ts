import test from "node:test";
import assert from "node:assert/strict";
import { applyScopedBulkToggle, computeFrozenModelOrder, guessProviderFromApiKeyPrefix, needsBaseUrlVersionHint, pickSmartDefaultModels } from "./index.ts";
const rows = ["chat", "text-embedding-3-small", "tts-1", "gpt-4o", "whisper-1"].map((id) => ({ id }));
test("picks bounded text models", () => assert.deepEqual(pickSmartDefaultModels(rows, "openai-api"), ["chat", "gpt-4o"]));
test("recognizes safe key prefixes without returning secrets", () => { assert.equal(guessProviderFromApiKeyPrefix("sk-or-abc"), "openrouter"); assert.equal(guessProviderFromApiKeyPrefix("AIza-secret"), "gemini-openai"); assert.equal(guessProviderFromApiKeyPrefix("sk-0123456789abcdef0123456789abcdef"), "openai-api"); assert.equal(guessProviderFromApiKeyPrefix("secret"), undefined); });
test("detects versionless base URLs", () => { assert.equal(needsBaseUrlVersionHint("https://api.example.com"), true); assert.equal(needsBaseUrlVersionHint("https://api.example.com/v1"), false); });
test("keeps Alma snapshot order then appends new models", () => assert.deepEqual(computeFrozenModelOrder([{ id: "new" }, { id: "b" }, { id: "a" }], ["a", "b"]), ["a", "b", "new"]));
test("bulk toggles only visible models and respects the cap", () => { const result = applyScopedBulkToggle([{ id: "a", enabled: false }, { id: "b", enabled: false }, { id: "c", enabled: false }], ["a", "b", "c"], "selectAll", 2); assert.deepEqual(result.map((m) => m.enabled), [true, true, false]); });
