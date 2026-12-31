#!/usr/bin/env python3
"""Verify standalone and desktop Host lifetimes with an embedded Core and real Runtime."""

import argparse
import fcntl
import hashlib
import json
import os
import socket
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import uuid


def require(condition, message):
    if not condition:
        raise AssertionError(message)


def sha256(path):
    with path.open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


def processes():
    result = subprocess.run(
        ["/bin/ps", "-axo", "pid=,ppid=,stat=,args="],
        capture_output=True,
        text=True,
        check=True,
        timeout=10,
    )
    rows = {}
    for line in result.stdout.splitlines():
        fields = line.strip().split(None, 3)
        if len(fields) == 4:
            pid, parent, state, command = fields
            rows[int(pid)] = {
                "pid": int(pid),
                "parent": int(parent),
                "state": state,
                "command": command,
            }
    return rows


def descendants(rows, parent):
    owned = {parent}
    while True:
        found = owned | {pid for pid, row in rows.items() if row["parent"] in owned}
        if found == owned:
            return found
        owned = found


def lock_available(path):
    require(path.is_file(), f"missing lifecycle lock {path}")
    with path.open("r+") as handle:
        try:
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return False
        return True


def wait_for(check, description, timeout=30):
    deadline = time.monotonic() + timeout
    while True:
        if check():
            return
        require(time.monotonic() < deadline, f"timed out waiting for {description}")
        time.sleep(0.1)


class LifetimeFixture:
    def __init__(self, binary, root, kind, evidence):
        self.binary = binary
        self.root = root / kind
        self.root.mkdir()
        self.workspace = self.root / "w"
        self.home = self.root / "h"
        self.data = self.root / "d"
        self.profile = self.root / "p"
        for path in [self.workspace, self.home, self.profile]:
            path.mkdir()
        self.config = self.root / "config.toml"
        self.config.write_text(
            'schema_version = 1\n[model]\nname = "fixture"\n'
            '[model.providers.default]\nprotocol = "chat-completions"\n'
            'endpoint = "http://127.0.0.1:9"\n'
        )
        self.env = {
            key: os.environ[key]
            for key in ["PATH", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE", "TZ"]
            if key in os.environ
        }
        self.env.update(
            HOME=str(self.root / "user"),
            AREAL_HARNESS_HOME=str(self.home),
            OTEL_SDK_DISABLED="true",
            NO_PROXY="127.0.0.1,localhost",
            no_proxy="127.0.0.1,localhost",
        )
        self.env.update(
            AREAL_HARNESS_SERVICE_HOME=str(self.home),
            AREAL_CORE_HOME=str(self.root / "core"),
            AREAL_GUI_USER_DATA=str(self.profile),
        )
        self.desktop = kind == "gui"
        self.evidence = evidence
        evidence.update(kind=kind, root=str(self.root), configSha256=sha256(self.config), checks=[])

    def cli(self, *args):
        return json.loads(
            subprocess.check_output(
                [self.binary, *args, "--json"],
                cwd=self.workspace,
                env=self.env,
                timeout=80,
            )
        )

    def ensure(self):
        return self.cli(
            "service",
            "ensure",
            "--workspace",
            self.workspace,
            "--data-dir",
            self.data,
            "--config",
            self.config,
        )

    def probe(self, service):
        client = (Path(__file__).parent / "core-ws-client.mjs").resolve().as_uri()
        subprocess.run(
            [
                "node",
                "--input-type=module",
                "-e",
                """
const {connectProject} = await import(process.argv[1]);
const service = JSON.parse(process.argv[2]);
const client = await connectProject(process.env.AREAL_HARNESS_SERVICE_HOME, {service});
try {
  const status = await client.call("areal/server/status");
  if (status.runtime.state !== "dormant") throw Error("unexpected eager runtime");
  const {thread} = await client.call("areal/thread/start", {requestId:crypto.randomUUID(),cwd:service.workspace});
  const {turn} = await client.call("areal/turn/start", {threadId:thread.id,requestId:crypto.randomUUID(),input:[{type:"text",text:"fixture"}]});
  while ((await client.call("areal/server/status")).runtime.state === "dormant") {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  await client.call("turn/interrupt", {threadId:thread.id,turnId:turn.id});
  await client.waitEvent("turn/completed", p => p.threadId === thread.id);
  if ((await client.call("areal/server/status")).runtime.state === "dormant") throw Error("missing demand launch");
} finally {await client.close();}
""",
                client,
                json.dumps(service),
            ],
            env=self.env,
            cwd=self.workspace,
            check=True,
            timeout=60,
        )

    def run(self):
        (self.workspace / "AGENTS.md").write_text("Use the isolated fixture.\n")
        args = [self.binary, "host", "run"]
        reader, writer = os.pipe()
        generation = str(uuid.uuid4())
        if self.desktop:
            args.extend(["--desktop-owner", str(uuid.uuid4()), "--desktop-generation", generation])
        # The desktop protocol reserves fd 3. Pass it only to this child.
        proc = subprocess.Popen(
            args,
            env=self.env,
            cwd=self.workspace,
            pass_fds=(reader,),
            preexec_fn=lambda: os.dup2(reader, 3, inheritable=True),
        )
        os.close(reader)
        try:
            binding = self.home / "host/auth-binding.json"
            wait_for(lambda: binding.is_file() or proc.poll() is not None, "Host readiness")
            identity = json.loads(binding.read_text())["identity"]
            require(identity["pid"] == proc.pid, "different Host discovered")
            if self.desktop:
                require(identity["generation"] == generation, "desktop owner generation changed")
            service = self.ensure()
            self.evidence["service"] = service
            require(service["corePid"] == service["hostPid"] == proc.pid, "project is not embedded")
            require(service["dataDir"] == str(self.data), "service used another data directory")
            require(
                service["owner"]
                == {
                    "kind": "host",
                    "hostId": identity["hostId"],
                    "generation": identity["generation"],
                },
                "wrong owner",
            )
            require(self.ensure() == service, "same owner must reuse the ready generation")
            self.probe(service)
            rows = processes()
            owned = descendants(rows, proc.pid)
            runtime = [
                pid
                for pid in owned
                if Path(rows[pid]["command"].split()[0]).name == "areal-runtime"
            ]
            require(
                len(runtime) == 1 and rows[runtime[0]]["parent"] == proc.pid,
                "Runtime not directly owned by Host",
            )
            self.evidence["processes"] = list(owned)
            for name in ["owner.lock", "service.lock"]:
                require(not lock_available(self.data / name), f"live project lost {name}")
            self.evidence["checks"].append("project stream closed while original Host stays ready")
            rejected = subprocess.run(
                [self.binary, "host", "stop", "--expected-generation", str(uuid.uuid4()), "--json"],
                env=self.env,
                cwd=self.workspace,
                capture_output=True,
                timeout=30,
            )
            require(
                rejected.returncode != 0 and self.ensure() == service,
                "foreign generation displaced owner",
            )
            os.close(writer)
            writer = None
            if not self.desktop:
                require(self.ensure() == service, "ordinary client exit stopped the Host")
                result = self.cli(
                    "host", "stop", "--expected-generation", identity["generation"], "--cancel"
                )
                require(result["state"] == "completed", "Host stop incomplete")
            require(proc.wait(timeout=30) == 0, "Host failed to exit")
            wait_for(lambda: not owned.intersection(processes()), "Host and Runtime exit")
            require(
                all(lock_available(self.data / name) for name in ["owner.lock", "service.lock"]),
                "project locks retained",
            )
            self.evidence["checks"].append(
                "owner exit released both locks and all recorded processes"
            )
        finally:
            if writer is not None:
                os.close(writer)
            if proc.poll() is None:
                proc.terminate()
                proc.wait(timeout=30)


def deleted_project_quit(binary, root):
    for name in ["profile", "core", "old", "healthy", "deleted"]:
        (root / name).mkdir(mode=0o700)
    env = {
        "PATH": os.environ["PATH"],
        "HOME": str(root),
        "AREAL_HARNESS_HOME": str(root / "old"),
        "OTEL_SDK_DISABLED": "true",
    }

    def cli(*args):
        run = subprocess.run(
            [str(binary), *map(str, args)],
            env=env,
            cwd=root,
            capture_output=True,
            text=True,
            timeout=90,
        )
        require(run.returncode == 0, f"{args[:2]} failed: {run.stderr}")
        return json.loads(run.stdout)

    home = root / "old"
    env.update(AREAL_HARNESS_HOME=str(home), AREAL_HARNESS_SERVICE_HOME=str(home))
    config = root / "healthy.toml"
    config.write_text(
        'schema_version = 1\n[model]\nname = "fixture"\n'
        '[model.providers.default]\nprotocol = "chat-completions"\nendpoint = "http://127.0.0.1:9"\n'
    )
    log = root / "deleted-project-host.log"
    with log.open("wb") as output:
        host = subprocess.Popen(
            [str(binary), "host", "run"],
            env=env,
            cwd=root,
            stdout=output,
            stderr=output,
            start_new_session=True,
        )
    try:
        binding = home / "host/auth-binding.json"
        wait_for(lambda: binding.is_file() or host.poll() is not None, "isolated Host")
        published = json.loads(binding.read_text())["identity"]
        # 等首次握手完成再注入旧代，避免发布过程覆盖夹具。P0.1b 后可移除双写还原。
        require(cli("host", "status", "--json")["generation"] == published["generation"], "startup")
        legacy = home / "host/host.json"
        legacy.write_text(json.dumps(dict(published, generation=str(uuid.uuid4()))))
        try:
            identity = json.loads(binding.read_text())["identity"]
            status = cli("host", "status", "--json")
            require(
                identity["generation"] == status["generation"] == published["generation"],
                "discovery selected a stale Host generation",
            )
        finally:
            legacy.write_text(json.dumps(published))
        require(identity["pid"] == host.pid, "foreign Host")
        generation = identity["generation"]

        def call(method, **params):
            with socket.socket(socket.AF_UNIX) as client:
                client.settimeout(60)
                client.connect(identity["socketPath"])
                with client.makefile("rb") as reader:

                    def send(name, args):
                        frame = {
                            "version": 1,
                            "id": str(uuid.uuid4()),
                            "method": name,
                            "params": args,
                        }
                        client.sendall(json.dumps(frame).encode() + b"\n")
                        return json.loads(reader.readline())

                    hello = send(
                        "hello",
                        {
                            "protocolVersions": [1],
                            "capabilities": ["projects", "stopOperations"],
                            "authToken": json.loads((home / "host/auth.json").read_text()),
                        },
                    )
                    require(hello["result"]["generation"] == generation, "Host generation changed")
                    require(not hello["result"].get("appRunId"), "unexpected Desktop owner")
                    return send(method, dict(params, expectedGeneration=generation))

        deleted = root / "deleted"
        registration = {
            "projectId": "deleted",
            "workspace": str(deleted),
            "dataDir": str(root / "bad-data"),
            "source": {"kind": "cli"},
            "defaultBinding": False,
        }
        require(
            "result"
            in call("projects.register", requestId=str(uuid.uuid4()), registration=registration),
            "registration failed",
        )
        deleted.rmdir()
        request = str(uuid.uuid4())
        for _ in range(2):
            failure = call("project.ensure", requestId=request, projectId="deleted")
            require(failure["error"]["code"] == "workspaceMissing", "missing pre-dispatch error")
        original = cli("host", "operation", request, "--json")["operation"]
        require(original["state"] == "blocked", "pre-dispatch error did not settle")

        data = root / "healthy-data"
        ready = cli(
            "host",
            "ensure",
            "--json",
            "--project-id",
            "healthy",
            "--workspace",
            root / "healthy",
            "--data-dir",
            data,
            "--config",
            config,
        )
        for maintenance, paused in [(True, False), (False, True), (True, True)]:
            service = ready["service"]
            receipt = cli(
                "service",
                "stop",
                "--json",
                "--instance",
                service["serviceId"],
                "--expected-generation",
                service["generation"],
                "--request-id",
                str(uuid.uuid4()),
                *(["--maintenance"] if maintenance else []),
            )
            require(receipt["state"] == "completed", "service did not stop")
            ready = call("project.ensure", projectId="healthy", requestId=str(uuid.uuid4()))[
                "result"
            ]
            require(
                ready["project"]["scheduleActivationSuppressed"] == paused,
                "maintenance or ordinary reconnect changed user intent",
            )
        resumed = call(
            "project.ensure",
            projectId="healthy",
            requestId=str(uuid.uuid4()),
            resumeScheduling=True,
        )["result"]
        require(not resumed["project"]["scheduleActivationSuppressed"], "explicit resume failed")
        require(not lock_available(data / "owner.lock"), "healthy Core must own its store")
        quit_id = str(uuid.uuid4())
        stopped = cli(
            "host", "stop", "--json", "--expected-generation", generation, "--request-id", quit_id
        )
        require(
            stopped["requestId"] == quit_id
            and stopped["state"] == "completed"
            and stopped["strategy"] == "ifIdle",
            "global quit did not complete",
        )
        require(
            [target["projectId"] for target in stopped["projects"]] == ["healthy"]
            and stopped["projects"][0]["serviceGeneration"] == resumed["service"]["generation"]
            and stopped["projects"][0]["receipt"]["state"] == "completed",
            "wrong quit targets",
        )
        require(
            host.wait(timeout=30) == 0
            and lock_available(home / "host.lock")
            and lock_available(data / "service.lock")
            and lock_available(data / "owner.lock"),
            "Host or project still owns a lock",
        )
        proof = cli(
            "host", "wait-released", "--generation", generation, "--host-id", identity["hostId"]
        )
        require(proof == {"released": True, "generation": generation}, "missing exit proof")
        return {
            "generation": generation,
            "deleted": request,
            "quit": quit_id,
            "released": True,
            "detached": True,
            "exitProof": proof,
        }
    finally:
        if host.poll() is None:
            host.terminate()
            host.wait(timeout=30)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--evidence", type=Path, default=os.environ.get("AREAL_TEST_EVIDENCE"))
    args = parser.parse_args()
    repo = Path(__file__).resolve().parent.parent
    binary = Path(
        os.environ.get("AREAL_TEST_BIN")
        or str(Path(os.environ.get("AREAL_TEST_BIN_DIR", repo / ".local/dev-bin")) / "areal")
    )
    binary = binary.absolute()
    root = Path(tempfile.mkdtemp(prefix="ahl-", dir="/tmp")).resolve()
    evidence_path = args.evidence or root / "result.json"
    evidence = {"root": str(root), "binary": str(binary), "passed": False, "fixtures": []}
    try:
        binaries = [binary, binary.parent / "areal-runtime", binary.parent / "areal-runtime-fs"]
        for path in binaries:
            require(path.is_file() and not path.is_symlink(), f"missing real binary {path}")
        hashes = {str(path): sha256(path) for path in binaries}
        evidence["binarySha256"] = hashes
        build = subprocess.run(
            [str(binary), "build-info"], capture_output=True, text=True, check=True, timeout=20
        )
        evidence["buildInfo"] = json.loads(build.stdout)
        receipt = binary.parent / "verification-build.json"
        if receipt.is_file():
            evidence["deployment"] = json.loads(receipt.read_text())
        evidence["sourceRevision"] = subprocess.run(
            ["git", "rev-parse", "HEAD"],
            cwd=repo,
            capture_output=True,
            text=True,
            check=True,
            timeout=10,
        ).stdout.strip()
        evidence["sourceDiff"] = subprocess.run(
            ["git", "diff", "--stat"],
            cwd=repo,
            capture_output=True,
            text=True,
            check=True,
            timeout=10,
        ).stdout
        processes()
        evidence["deletedProjectQuit"] = deleted_project_quit(binary, root)
        for kind in ["host", "gui"]:
            fixture = {}
            evidence["fixtures"].append(fixture)
            LifetimeFixture(binary, root, kind, fixture).run()
        require(
            hashes == {str(path): sha256(path) for path in binaries},
            "tested artifacts changed during smoke",
        )
        evidence["passed"] = True
    except Exception as error:
        evidence["error"] = str(error)
        raise
    finally:
        evidence_path = evidence_path.absolute()
        evidence_path.parent.mkdir(parents=True, exist_ok=True)
        evidence_path.write_text(json.dumps(evidence, indent=2) + "\n")
        print(f"Host lifetime evidence: {evidence_path}", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
