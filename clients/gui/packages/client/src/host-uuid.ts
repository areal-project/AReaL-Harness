// 与 Rust `uuid::Uuid::parse_str`（uuid 1.x）完全对齐的 Host UUID 校验。
// 跨语言契约向量见 `schemas/host-uuid-contract-vectors.json`。

const HYPHENATED = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const SIMPLE = /^[0-9a-fA-F]{32}$/;
const BRACED = /^\{[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\}$/;
// Rust uuid crate 仅接受小写 `urn:uuid:` 前缀（拒绝大写 `URN:UUID:`）。
const URN =
  /^urn:uuid:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

export function isHostUuid(value: unknown): value is string {
  if (typeof value !== "string") return false;
  return HYPHENATED.test(value) || SIMPLE.test(value) || BRACED.test(value) || URN.test(value);
}
