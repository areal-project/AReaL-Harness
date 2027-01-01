import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { prepareIsolatedActiveAppCopy } from "./update-smoke-copy.mjs";

async function createAppCopy(t, files = {}) {
  const root = await mkdtemp(join(tmpdir(), "areal-update-smoke-copy-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const copy = join(root, "active.app");
  const resources = join(copy, "Contents/Resources");
  await mkdir(resources, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    await writeFile(join(resources, name), content);
  }
  return { copy, resources };
}

test("ad-hoc release candidate with app-update.yml and missing areal-update.json fails closed before signing", async (t) => {
  const { copy, resources } = await createAppCopy(t, {
    "app-update.yml": "provider: generic\nurl: https://example.invalid/releases/\n",
  });
  let quarantineCleared = 0;
  let verified = 0;
  let signed = 0;

  await assert.rejects(
    () =>
      prepareIsolatedActiveAppCopy(copy, {
        env: {},
        feedUrl: "https://example.invalid/releases/",
        inspectSignature: () => ({ status: 0, stdout: "", stderr: "Signature=adhoc\n" }),
        clearQuarantine: () => {
          quarantineCleared++;
          return { status: 0 };
        },
        verifySignature: () => {
          verified++;
          return { status: 0 };
        },
        signApp: async () => {
          signed++;
        },
      }),
    /Release bundle is missing Contents\/Resources\/areal-update\.json/,
  );

  assert.equal(existsSync(join(resources, "areal-update.json")), false);
  assert.equal(quarantineCleared, 0);
  assert.equal(verified, 0);
  assert.equal(signed, 0);
});

test("AREAL_GUI_RELEASE=1 ad-hoc copy missing areal-update.json fails closed even without app-update.yml", async (t) => {
  const { copy, resources } = await createAppCopy(t);
  let signed = 0;

  await assert.rejects(
    () =>
      prepareIsolatedActiveAppCopy(copy, {
        env: { AREAL_GUI_RELEASE: "1" },
        feedUrl: "https://example.invalid/releases/",
        inspectSignature: () => ({ status: 0, stdout: "", stderr: "Signature=adhoc\n" }),
        clearQuarantine: () => ({ status: 0 }),
        verifySignature: () => ({ status: 0 }),
        signApp: async () => {
          signed++;
        },
      }),
    /Release bundle is missing Contents\/Resources\/areal-update\.json/,
  );

  assert.equal(existsSync(join(resources, "areal-update.json")), false);
  assert.equal(signed, 0);
});

test("non-adhoc release candidate missing areal-update.json also fails closed", async (t) => {
  const { copy, resources } = await createAppCopy(t, {
    "app-update.yml": "provider: generic\nurl: https://example.invalid/releases/\n",
  });
  let signed = 0;

  await assert.rejects(
    () =>
      prepareIsolatedActiveAppCopy(copy, {
        env: {},
        inspectSignature: () => ({
          status: 0,
          stdout: "",
          stderr: "Authority=Developer ID Application: Example\n",
        }),
        signApp: async () => {
          signed++;
        },
      }),
    /Release bundle is missing Contents\/Resources\/areal-update\.json/,
  );

  assert.equal(existsSync(join(resources, "areal-update.json")), false);
  assert.equal(signed, 0);
});

test("confirmed local non-release ad-hoc copy injects isolated areal-update.json and re-signs", async (t) => {
  const { copy, resources } = await createAppCopy(t);
  let quarantineCleared = 0;
  let verified = 0;
  let signed = 0;
  const feedUrl = "https://github.com/areal-project/AReaL-Harness/releases/latest/download/";

  const result = await prepareIsolatedActiveAppCopy(copy, {
    env: {},
    feedUrl,
    inspectSignature: () => ({ status: 0, stdout: "", stderr: "Signature=adhoc\n" }),
    clearQuarantine: () => {
      quarantineCleared++;
      return { status: 0 };
    },
    verifySignature: () => {
      verified++;
      return { status: 0 };
    },
    signApp: async () => {
      signed++;
    },
  });

  assert.deepEqual(result, { isAdhoc: true, injectedConfig: true, resigned: true });
  assert.equal(quarantineCleared, 1);
  assert.equal(verified, 0);
  assert.equal(signed, 1);
  const injected = JSON.parse(await readFile(join(resources, "areal-update.json"), "utf8"));
  assert.deepEqual(injected, { engine: "electron", feedUrl });
});

test("valid ad-hoc release candidate preserves shipped areal-update.json and skips re-signing when verified", async (t) => {
  const shipped = JSON.stringify({ engine: "electron", feedUrl: "https://shipped.invalid/" });
  const { copy, resources } = await createAppCopy(t, {
    "app-update.yml": "provider: generic\nurl: https://shipped.invalid/\n",
    "areal-update.json": shipped,
  });
  let verified = 0;
  let signed = 0;

  const result = await prepareIsolatedActiveAppCopy(copy, {
    env: { AREAL_GUI_RELEASE: "1" },
    inspectSignature: () => ({ status: 0, stdout: "", stderr: "Signature=adhoc\n" }),
    clearQuarantine: () => ({ status: 0 }),
    verifySignature: () => {
      verified++;
      return { status: 0 };
    },
    signApp: async () => {
      signed++;
    },
  });

  assert.deepEqual(result, { isAdhoc: true, injectedConfig: false, resigned: false });
  assert.equal(verified, 1);
  assert.equal(signed, 0);
  assert.equal(await readFile(join(resources, "areal-update.json"), "utf8"), shipped);
});

test("Developer ID release bundle with areal-update.json is not mutated or re-signed", async (t) => {
  const shipped = JSON.stringify({ engine: "electron", feedUrl: "https://shipped.invalid/" });
  const { copy } = await createAppCopy(t, {
    "app-update.yml": "provider: generic\nurl: https://shipped.invalid/\n",
    "areal-update.json": shipped,
  });
  let quarantineCleared = 0;
  let signed = 0;

  const result = await prepareIsolatedActiveAppCopy(copy, {
    env: { AREAL_GUI_RELEASE: "1" },
    inspectSignature: () => ({
      status: 0,
      stdout: "",
      stderr: "Authority=Developer ID Application: Example\n",
    }),
    clearQuarantine: () => {
      quarantineCleared++;
      return { status: 0 };
    },
    signApp: async () => {
      signed++;
    },
  });

  assert.deepEqual(result, { isAdhoc: false, injectedConfig: false, resigned: false });
  assert.equal(quarantineCleared, 0);
  assert.equal(signed, 0);
});
