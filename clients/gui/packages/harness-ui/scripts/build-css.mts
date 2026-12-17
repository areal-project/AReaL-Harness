import { cp } from "node:fs/promises";
await cp("src", "dist", {
  recursive: true,
  filter: (path) => !path.includes(".") || path.endsWith(".css"),
});
