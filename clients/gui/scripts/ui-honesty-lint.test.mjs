// 防止 Host 通过结构化错误构造器（如 provider_probe::failure / CODES）新增错误码时绕过 ui-honesty-lint。
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { collectUiHonesty, compareUiHonesty, extractHostErrorCodes } from "./ui-honesty-lint.mjs";

const baselinePath = fileURLToPath(
  new URL("../design-system/ui-honesty-baseline.json", import.meta.url),
);

test("extractHostErrorCodes captures structured failure helpers and CODES slices", () => {
  const sample = `
pub(super) const CODES: &[&str] = &[
    "PROVIDER_HTTP_ERROR",
    "PROVIDER_AUTH_FAILED",
];
fn demo() -> anyhow::Result<()> {
    let _ = failure("PROVIDER_FAKE_CODE", "请求失败");
    let _ = provider_probe::failure("PROVIDER_CREDENTIAL_UNAVAILABLE", "凭据不可用");
    let _ = route_failure("PROVIDER_TIMEOUT", "超时".into());
    bail!("INVALID_PARAMS");
}
#[cfg(test)]
mod tests {
    fn ignored() {
        let _ = failure("TEST_ONLY_CODE", "ignore");
    }
}
`;
  assert.deepEqual([...extractHostErrorCodes(sample)].sort(), [
    "INVALID_PARAMS",
    "PROVIDER_AUTH_FAILED",
    "PROVIDER_CREDENTIAL_UNAVAILABLE",
    "PROVIDER_FAKE_CODE",
    "PROVIDER_HTTP_ERROR",
    "PROVIDER_TIMEOUT",
  ]);
});

test("extractHostErrorCodes ignores localized messages and lowercase internal states", () => {
  const sample = `
fn demo() {
    let _ = failure("模型服务返回了无效响应。");
    let _ = Failure::new("network_error", "transport");
}
`;
  assert.deepEqual([...extractHostErrorCodes(sample)], []);
});

test("real repository has no new ui-honesty findings beyond baseline", async () => {
  const baseline = JSON.parse(await readFile(baselinePath, "utf8"));
  const findings = await collectUiHonesty();
  assert.deepEqual(compareUiHonesty(findings, baseline), []);
});
