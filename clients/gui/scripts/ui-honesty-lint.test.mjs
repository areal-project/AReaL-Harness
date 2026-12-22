// 防止 Host 通过 wire::error / 结构化 failure helper / CODES 绕过错误码登记，并验证 raw-error-ok 注释规则。
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  collectRawErrorFindings,
  collectUiHonesty,
  compareUiHonesty,
  extractHostErrorCodes,
} from "./ui-honesty-lint.mjs";

const baselinePath = fileURLToPath(
  new URL("../design-system/ui-honesty-baseline.json", import.meta.url),
);

test("extractHostErrorCodes captures wire::error, structured failure helpers, and CODES slices", () => {
  const sample = `
pub(super) const CODES: &[&str] = &[
    "PROVIDER_HTTP_ERROR",
    "PROVIDER_AUTH_FAILED",
];
fn demo() -> anyhow::Result<()> {
    let _ = crate::wire::error("CORE_STOPPED", "项目已停止");
    let _ = wire::error("ENVIRONMENT_PROFILE_REQUIRED", "missing profile");
    let _ = failure("PROVIDER_FAKE_CODE", "请求失败");
    let _ = provider_probe::failure("PROVIDER_CREDENTIAL_UNAVAILABLE", "凭据不可用");
    let _ = route_failure("PROVIDER_TIMEOUT", "超时".into());
    bail!("INVALID_PARAMS");
}
#[cfg(test)]
mod tests {
    fn ignored() {
        let _ = crate::wire::error("TEST_ONLY_CODE", "ignore");
        let _ = failure("TEST_ONLY_HELPER", "ignore");
    }
}
`;
  assert.deepEqual([...extractHostErrorCodes(sample)].sort(), [
    "CORE_STOPPED",
    "ENVIRONMENT_PROFILE_REQUIRED",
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

test("collectRawErrorFindings allows inline or preceding-line raw-error-ok with reason and rejects bare annotations", () => {
  assert.deepEqual(collectRawErrorFindings("setError((cause as Error).message);"), [
    "(cause as Error).message",
  ]);
  const sample = [
    "const a = cause.message;",
    "const b = cause.message; // raw-error-ok",
    "const c = cause.message; // raw-error-ok: 仅匹配已知错误码",
    "// raw-error-ok: 上一行注释写明不直接上屏的原因",
    "const d = error.message;",
  ].join("\n");
  assert.deepEqual(collectRawErrorFindings(sample), ["cause.message", "cause.message"]);
});

test("real repository has no new ui-honesty findings beyond baseline", async () => {
  const baseline = JSON.parse(await readFile(baselinePath, "utf8"));
  const findings = await collectUiHonesty();
  assert.deepEqual(compareUiHonesty(findings, baseline), []);
});
