import { createRequire } from "node:module";
import { Ajv2020 } from "ajv/dist/2020.js";

const require = createRequire(import.meta.url);
const host = require("../../../../schemas/areal-host-protocol-v1.json");
const core = require("../../../../schemas/areal-core-v1.json");
const { addHostProtocolSchemas } = require("../../scripts/host-protocol-schema-registry.cjs");
const ajv = new Ajv2020({
  strict: false,
  formats: {
    uint: true,
    int32: true,
    double: true,
    uri: true,
    uint64: true,
    int64: true,
    uint8: true,
    uint16: true,
    uint32: true,
  },
});
const uuid = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
ajv.addFormat("uuid", new RegExp(`^(?:[0-9a-f]{32}|${uuid}|urn:uuid:${uuid}|\\{${uuid}\\})$`, "i"));
ajv.addKeyword({
  keyword: "x-maxUtf8Bytes",
  type: "string",
  schemaType: "number",
  validate: (limit: number, value: string) => Buffer.byteLength(value, "utf8") <= limit,
});
// Ajv 首次解析片段时会先编译根 schema。这里只按方法校验，保留全部定义及引用作用域，
// 避免为第一个 mock 编译根 anyOf 中所有无关的 Host 请求。
const { $schema, $id, $defs } = host;
addHostProtocolSchemas(ajv, { $schema, $id, $defs }, core);

// 本地 Host mock 只提供参数和结果，补齐固定信封后按当前方法的两个引用分别校验。
export function assertHostProtocolFrame(method: string, params: unknown, result: unknown) {
  const methods = host["x-current"].local.methods;
  if (!Object.hasOwn(methods, method)) throw new Error(`Unknown local Host method: ${method}`);
  const request = { version: 1, id: "fixture", method, params };
  for (const part of ["request", "result"] as const) {
    const validate = ajv.getSchema(host.$id + methods[method][part]);
    if (!validate) throw new Error(`Missing schema for ${method} ${part}`);
    if (!validate(part === "request" ? request : result)) {
      throw new Error(`${method} ${part}: ${ajv.errorsText(validate.errors, { separator: "\n" })}`);
    }
  }
}
