import { isNotDispatchedError, requireLowerUuid, requireNonEmptyId, declaredCommandIds } from "../index.ts";

const id = "01234567-89ab-cdef-0123-456789abcdef";
if (requireLowerUuid(id, "commandId") !== id || requireNonEmptyId(" abc ", "project") !== " abc ")
  throw Error("identity changed");
function refuses(validate: () => string) {
  try {
    validate();
    throw Error("accepted invalid ID");
  } catch (error) {
    if (!isNotDispatchedError(error)) throw error;
  }
}
for (const bad of [id.toUpperCase(), id.replaceAll("-", ""), " " + id, "", null, 42])
  refuses(() => requireLowerUuid(bad, "requestId"));
refuses(() => requireNonEmptyId("  ", "project"));
const ids = declaredCommandIds({ commandId: id }, { requestId: "other", commandId: null });
if (ids.length !== 3 || ids[0] !== id || ids[1] !== null || ids[2] !== "other")
  throw Error("conflicting or malformed IDs must survive correlation");
if (declaredCommandIds({}).length) throw Error("invented command identity");
