"""Exercise script isolation checks without executing any fixture."""

import importlib.util
import json
from pathlib import Path
import tempfile
import unittest


SCRIPT = Path(__file__).resolve().parents[1] / "check-fault-isolation-gates.py"
spec = importlib.util.spec_from_file_location("fault_isolation", SCRIPT)
gates = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gates)


class ScriptIsolationTests(unittest.TestCase):
    def check(self, suffix, source, rule=None):
        with self.subTest(source=source), tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            folder = "clients/gui/scripts/support" if suffix == "mjs" else "scripts/tests"
            path = root / folder / f"sample-smoke.{suffix}"
            path.parent.mkdir(parents=True)
            path.write_text(source, encoding="utf-8")
            found = gates.run_checks(root)
            if rule:
                self.assertEqual(len(found), 1, found)
                self.assertTrue(
                    found[0].startswith(f"[{rule}] {path.relative_to(root).as_posix()}:"), found
                )
            else:
                self.assertEqual(found, [])

    def test_process_cleanup(self):
        for suffix, source in [
            ("sh", "if true; then /usr/bin/pkill -f app; fi"),
            ("sh", "ps aux | grep app | awk '{print $2}' | xargs kill -9"),
            ("py", 'subprocess.run(["killall", "app"])'),
            ("py", 'from subprocess import run\nrun(["pkill", "app"])'),
            ("py", 'subprocess.run("ps -ef | grep gui | kill", shell=True)'),
            ("mjs", 'spawn("killall app", { shell: true })'),
            ("py", 'os.system("ps -ef | grep app | kill")'),
            ("mjs", 'spawnSync(\n  "/usr/bin/pkill", ["-f", "app"])'),
            ("mjs", 'execFile("bash", ["-lc", "killall app"])'),
            ("mjs", "execSync(`ps aux | grep app | kill`)"),
        ]:
            self.check(suffix, source, "owned-pid-only")

    def test_isolation(self):
        for suffix, source in [
            ("py", 'open("~/.areal/config", "wb")'),
            ("py", 'os.open(Path.home() / ".areal" / "config", os.O_CREAT | os.O_WRONLY)'),
            ("mjs", 'fs.rmSync(process.env.HOME + "/.areal/config")'),
            ("py", 'shutil.rmtree(Path.home() / ".areal")'),
            ("py", 'real = Path.home() / ".areal"\n(real / "config").write_text("x")'),
            ("py", 'Path("scratch/link").symlink_to(Path.home() / ".areal")'),
            ("py", 'os.symlink("~/Library/Application Support/AReaL Harness GUI", link)'),
            ("mjs", 'fs.writeFileSync(join(os.homedir(), ".areal", "config"), data)'),
            ("mjs", 'const live = join(userInfo().homedir, ".areal"); await rm(live);'),
            ("mjs", "mkdir(`${process.env.HOME}/Library/Application Support/AReaL Harness GUI`)"),
            (
                "mjs",
                'await symlink(join(homedir(), "Library", "Application Support", "AReaL Harness GUI"), link)',
            ),
            ("mjs", 'cp(scratch, "~/.areal")'),
            ("sh", 'ln -s "$HOME/.areal" "$tmp/link"'),
            ("sh", 'echo x > "$HOME/Library/Application Support/AReaL Harness GUI/config"'),
            ("sh", "rm -rf ~/.areal"),
        ]:
            self.check(suffix, source, "isolated-data-dir")

    def test_inert_text_and_safe_operations(self):
        for suffix, source in [
            ("sh", "# pkill app\necho 'ps aux | grep app | kill'\nkill $pid"),
            ("sh", "cat <<'EOF'\nkillall app\nrm ~/.areal/config\nEOF"),
            ("sh", 'cp -R "$HOME/.areal" "$scratch"'),
            (
                "py",
                """# os.system('pkill app')
assert text.replace("~/.areal", "isolated")
fixture = 'subprocess.run(["killall", "app"])'
shutil.copytree(Path.home() / ".areal", scratch)
open("~/.areal/config", "r")
Path("scratch").write_text("~/.areal")
""",
            ),
            (
                "mjs",
                """// spawn("pkill")
/* execSync("killall app") */
/pattern/.exec("pkill app");
const fixture = `await rm("~/.areal")`;
assert(!inside(join(homedir(), ".areal"), destination));
await cp(join(homedir(), ".areal"), scratch);
await mkdir(join(scratch, ".areal"));
await writeFile(scratch, "~/.areal");
spawn("echo", ["pkill"]);
""",
            ),
        ]:
            self.check(suffix, source)

    def test_verify_scripts_directory_is_scanned(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            bad = root / "scripts/verify/probe.mjs"
            bad.parent.mkdir(parents=True)
            bad.write_text(
                'spawnSync("killall", ["areal"]);\nrmSync(process.env.HOME + "/.areal/state");\n',
                encoding="utf-8",
            )
            found = gates.run_checks(root)
            self.assertEqual(len(found), 2, found)
            self.assertTrue(
                any(v.startswith("[owned-pid-only] scripts/verify/probe.mjs:") for v in found)
            )
            self.assertTrue(
                any(v.startswith("[isolated-data-dir] scripts/verify/probe.mjs:") for v in found)
            )

    def test_all_repository_gates(self):
        baseline = json.loads(gates.BASELINE_PATH.read_text())["rendererRawLocalStorage"]
        self.assertEqual(gates.run_checks(gates.ROOT, baseline), [])

    def test_each_violation_is_detected(self):
        gates.self_test()
