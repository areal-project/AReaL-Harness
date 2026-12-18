"""NSH 0.10.0 先构建再执行 describe，以实际生成的缓存回执核对 CLI 首启。"""
import ctypes
import hashlib
import json
import os
from pathlib import Path
import platform
import subprocess as sp
import sys
import tempfile
import time

if platform.system() != "Darwin" or platform.machine() != "arm64":
    raise SystemExit("cold-start requires macOS arm64")

Path(".nsh").mkdir(exist_ok=True)
out = Path(tempfile.mkdtemp(prefix="cold-", dir=".nsh")).resolve()
print(f"cold-start evidence: {out}", flush=True)
workspace = Path(".nsh/rust-describe")
lib = ctypes.CDLL("/usr/lib/libproc.dylib")
children = (ctypes.c_int * 32)()
buffer = ctypes.create_string_buffer(4096)


def observe(cli, record, suffix=b"-describe"):
    # Cargo 落盘后才高频采样，短命进程可能只留下系统日志和 CLI 回执。
    while cli.poll() is None:
        if not record.exists():
            time.sleep(0.01)
            continue
        count = lib.proc_listchildpids(cli.pid, children, ctypes.sizeof(children))
        for pid in children[:max(0, count)]:
            if lib.proc_pidpath(pid, buffer, len(buffer)) > 0 and buffer.value.endswith(suffix):
                return dict(pid=pid, path=os.fsdecode(buffer.value), time=time.time_ns())
        time.sleep(0.001)


def finish(cli, record, suffix=b"-describe"):
    child = observe(cli, record, suffix)
    status = cli.wait()
    print(record.stem, cli.pid, child, status, flush=True)
    if not record.is_file():
        sys.exit(f"missing Cargo record: {record}")
    data = json.loads(record.read_text())
    data.update(cli=cli.pid, child=child, cliStatus=status)
    record.write_text(json.dumps(data, indent=2))
    if status or data["fresh"] or not child or child["path"] != data["final"]["path"]:
        sys.exit(f"failed launch or mismatched artifact: {record}")
    return data


def run(target, label):
    record = out / f"{label}.json"
    cache = workspace / "description.json"
    cache.unlink(missing_ok=True)
    env = dict(os.environ, CARGO_TARGET_DIR=str(target), NSH_BUILD_RECORD=str(record))
    with (out / f"{label}.log").open("w") as log:
        cli = sp.Popen(["scripts/nsh.sh", "-v", "build", ".", "-o", str(target / "app")],
                       env=env, stdout=log, stderr=sp.STDOUT)
        data = finish(cli, record)
    path = Path(data["final"]["path"])
    receipt = json.loads(cache.read_text())
    if ((data["before"] is None) != label.startswith("cold")
            or receipt["stamp"] != data["final"]["stamp"]
            or data["final"]["sha256"] != hashlib.sha256(path.read_bytes()).hexdigest()):
        raise SystemExit(f"stale or mismatched build: {record}")
    direct = sp.Popen([path], stdout=sp.PIPE)
    raw = direct.communicate()[0]
    data.update(direct=direct.pid, status=direct.returncode)
    record.write_text(json.dumps(data, indent=2))
    if direct.returncode:
        raise SystemExit(f"direct execution failed: {record}")
    description = json.loads(raw)
    if (description != json.loads(receipt["description"]) or description["nsh"] != "0.10.0"
            or not description["sets"]):
        raise SystemExit(f"invalid description: {record}")


predicate = ('eventMessage CONTAINS "nsh-app-" OR (process IN {"amfid","syspolicyd",'
             '"taskgated","kernel","runningboardd"} AND (eventMessage CONTAINS[c] "SIGKILL"'
             ' OR eventMessage CONTAINS[c] "memory pressure"))')
with (out / "system.log").open("w") as stream:
    monitor = sp.Popen(["/usr/bin/log", "stream", "--style", "compact", "--level", "debug",
                        "--predicate", predicate], stdout=stream, stderr=sp.STDOUT)
    try:
        time.sleep(0.5)
        if sys.argv[1:] == ["test"]:
            record = out / "test.json"
            with tempfile.TemporaryDirectory() as work:
                env = dict(os.environ, CARGO_TARGET_DIR=str(Path(work).resolve()), NSH_TEST_RECORD=str(record))
                cli = sp.Popen(["scripts/nsh.sh", "test", "."], env=env)
                finish(cli, record, b"-test")
                sys.exit(0)
        for i in range(1, 11):
            with tempfile.TemporaryDirectory() as work:
                target = Path(work).resolve()
                run(target, f"cold-{i}")
                run(target, f"relink-{i}")
                if monitor.poll() is not None:
                    raise SystemExit("system log stream stopped")
    finally:
        monitor.terminate()
        monitor.wait()
