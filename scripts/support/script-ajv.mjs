// Client-only CI installs the invoking client's locked dependencies. Root tools
// (including NSH packaging) always resolve the root install, independent of cwd.
import { existsSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { relative, resolve, sep } from "node:path";

const clients = resolve(import.meta.dirname, "../../clients");
const entry = process.argv[1];
const [client, folder] =
  entry && existsSync(entry) ? relative(clients, realpathSync(entry)).split(sep) : [];
const require = createRequire(
  client && client !== ".." && folder === "scripts"
    ? resolve(clients, client, "package.json")
    : import.meta.url,
);

export const { Ajv } = require("ajv");
export const { Ajv2020 } = require("ajv/dist/2020.js");
