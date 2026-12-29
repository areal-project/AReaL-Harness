import assert from "node:assert/strict";
import Ajv from "ajv/dist/2020.js";
import schema from "../../../schemas/areal-host-protocol-v1.json" with { type: "json" };

const { methods, events } = schema["x-current"].loopback;
const ajv = new Ajv({ strict: false, logger: false });
ajv.addSchema(schema);
function validate(ref, frame) {
  const check = ajv.getSchema(schema.$id + ref);
  assert(check, ref);
  assert(check(frame), ref + " " + ajv.errorsText(check.errors));
}
export function checkSwarmFrame(frame, method) {
  if (method) {
    validate("#/$defs/LoopbackResponse",frame);
    assert.equal(frame.version, 1);
    assert.equal(typeof frame.id, "string");
    validate(methods[method].result, frame.result);
  } else validate(methods[frame.method]?.request ?? events[frame.method], frame);
}
