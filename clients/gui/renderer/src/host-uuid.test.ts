import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vite-plus/test";
import { isHostUuid } from "../../packages/client/src/host-uuid.ts";

interface UuidVector {
  name: string;
  input: string;
  valid: boolean;
}

const vectorsPath = fileURLToPath(
  new URL("../../../../schemas/host-uuid-contract-vectors.json", import.meta.url),
);
const { vectors } = JSON.parse(readFileSync(vectorsPath, "utf8")) as { vectors: UuidVector[] };

describe("isHostUuid matches shared Rust uuid::Uuid::parse_str contract vectors", () => {
  test("vector list is non-empty", () => {
    expect(vectors.length).toBeGreaterThan(0);
  });

  test.each(vectors)("$name ($input) => $valid", ({ input, valid }) => {
    expect(isHostUuid(input)).toBe(valid);
  });
});
