import { expandInherited, inheritedRead } from "./inherited.ts";

function equal(actual: unknown, expected: unknown) {
  if (!Object.is(actual, expected)) throw Error(String(actual) + " != " + String(expected));
}

equal(expandInherited(0), true);
equal(expandInherited(1), false);
const read = inheritedRead<string>();
equal(read.begin("seed", false), undefined);
const first = read.begin("seed", true)!;
equal(read.status(), "loading");
equal(read.begin("seed", true), undefined);
read.settle(first, false);
equal(read.status(), undefined);
const retry = read.begin("seed", true)!;
read.settle(first, true, "stale");
equal(read.status(), "loading");
read.settle(retry, true);
equal(read.status(), "failed");
equal(read.begin("seed", true), undefined);
const manual = read.begin("seed", true, true)!;
read.settle(manual, true, "ok");
equal(read.result()?.value, "ok");
equal(read.begin("seed", true), undefined);
const old = read.begin("next", true)!;
equal(read.result(), undefined);
read.begin("next", false);
equal(read.status(), undefined);
const successor = read.begin("next", true)!;
read.settle(old, true, "old");
equal(read.result(), undefined);
read.settle(successor, true, "new");
equal(read.result()?.value, "new");
