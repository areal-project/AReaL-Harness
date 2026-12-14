require("node:child_process").execFileSync(
  process.execPath,
  [
    "--test",
    "--test-name-pattern=^recovery$",
    require("node:path").join(__dirname, "page-actions.test.cjs"),
  ],
  { stdio: "inherit" },
);
