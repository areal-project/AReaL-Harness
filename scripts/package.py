#!/usr/bin/env python3
"""Build a relocatable Harness bundle with an integrity manifest."""

import argparse
import base64
import hashlib
import ipaddress
import json
import mmap
import os
import platform
import re
import shutil
import subprocess
import sys
from pathlib import Path
from urllib.parse import urlsplit

UNKNOWN_NOGIT_HASH = "unknown-nogit"
_HEX64_RE = re.compile(r"^[0-9a-f]{64}$")
_ZERO64 = "0" * 64
_SPKI_PREFIX = bytes.fromhex("302a300506032b6570032100")
_PIN_RE = re.compile(r"^MCowBQYDK2VwAyEA[A-Za-z0-9+/]{43}=:[0-9a-f]{64}$")
_HOST_LABEL_RE = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$")
_BRACKET_NETLOC_RE = re.compile(r"^\[([^\[\]]+)\](?::([0-9]+))?$")
_IPV4_LAST_LABEL_RE = re.compile(r"^(?:[0-9]+|0x[0-9a-f]+)$")
_CORE_RUNTIME_EXTENSIONS = (".py", ".js", ".md", ".txt", ".json", ".sql")
_EXACT_SOURCE_INPUTS = frozenset(
    {
        "rust-toolchain.toml",
        "Makefile",
        ".cargo/config",
        ".cargo/config.toml",
        "scripts/install.py",
        "scripts/prepare-runtime-shell.py",
        "scripts/verification.py",
        "scripts/core-cache.py",
        "core/host/src/schedule_store/schema.sql",
        "skills/native-swarm/SKILL.md",
    }
)


def is_source_input_path(path: str) -> bool:
    """判断相对仓库根的路径是否属于 Core/CLI/Runtime/Server 编译期输入。

    与 core/server/build.rs 中的 is_source_input_path 保持严格一致。
    """
    if not path:
        return False
    if (
        path.endswith((".rs", "Cargo.toml", "Cargo.lock"))
        or path in _EXACT_SOURCE_INPUTS
        or (path.startswith("schemas/") and path.endswith(".json"))
        or (path.startswith("upstream/schemas/") and path.endswith(".json"))
        or path.startswith(
            ("clients/cli/", "clients/tui/", "clients/client-core/", "clients/client-transport/")
        )
        or path.startswith("clients/gui/packages/workbench/assets/")
        or path.startswith("core/host/assets/")
    ):
        return True
    if (
        path.startswith(("core/", "runtime/"))
        and not (path == "AGENTS.md" or path.endswith("/AGENTS.md"))
        and path.endswith(_CORE_RUNTIME_EXTENSIONS)
    ):
        return True
    return False


def _gitless_input_hash() -> str:
    candidate = os.environ.get("AREAL_SOURCE_INPUT_HASH", "")
    if _HEX64_RE.fullmatch(candidate):
        return candidate
    return UNKNOWN_NOGIT_HASH


def bundle_info(root):
    # 复用生成协议与 Store 版本常量，不能让包清单独立漂移。
    schema = json.loads((root / "schemas/areal-core-v1.json").read_text())
    versions = re.findall(
        r"^pub\(crate\) const STATE_VERSION: u32 = (\d+);$",
        (root / "core/engine/src/store.rs").read_text(),
        re.MULTILINE,
    )
    if len(versions) != 1 or not isinstance(schema.get("apiVersion"), str):
        raise ValueError("Core package metadata source is missing or ambiguous")
    return {"apiVersion": schema["apiVersion"], "stateVersion": int(versions[0])}


def source_input_paths(root):
    root = Path(root)
    raw = subprocess.check_output(
        ["git", "ls-files", "--cached", "--others", "--exclude-standard", "-z"],
        cwd=root,
        text=True,
    )
    paths = [path for path in raw.split("\0") if path]
    return sorted(
        {path for path in paths if is_source_input_path(path) and (root / path).is_file()}
    )


def source_input_hash(root):
    root = Path(root)
    try:
        selected = source_input_paths(root)
    except (subprocess.CalledProcessError, FileNotFoundError):
        return _gitless_input_hash()
    value = hashlib.sha256()
    for path in selected:
        value.update(path.encode())
        value.update(b"\0")
        value.update((root / path).read_bytes())
        value.update(b"\0")
    return value.hexdigest()


def validate_build_info(info, revision, fingerprint, metadata, reuse_core=False):
    if (
        not isinstance(info, dict)
        or fingerprint == UNKNOWN_NOGIT_HASH
        or info.get("inputHash") == UNKNOWN_NOGIT_HASH
        or (not reuse_core and info.get("sourceRevision") != revision)
        or info.get("inputHash") != fingerprint
        or any(info.get(key) != value for key, value in metadata.items())
    ):
        raise ValueError(
            "input Core binary does not match checkout inputs; rebuild before packaging"
        )
    if info.get("workingTree") not in ("true", "false"):
        raise ValueError("input Core build identity is unknown")
    return info


def private_shell_info(root, source):
    directory = source / "shells"
    info = json.loads((directory / "build.json").read_text())
    lock = root / "runtime/host-tools/bash.lock.json"
    expected = {
        "lockSha256": hashlib.sha256(lock.read_bytes()).hexdigest(),
        "builderSha256": hashlib.sha256(
            (root / "scripts/prepare-runtime-shell.py").read_bytes()
        ).hexdigest(),
        "version": json.loads(lock.read_text())["version"],
        "minimumMacOSVersion": json.loads(lock.read_text())["minimumMacOSVersion"],
        "license": "GPL-3.0-or-later",
    }
    if any(info.get(key) != value for key, value in expected.items()):
        raise ValueError("private shell build inputs changed; run make build/release first")
    for name, key in [
        ("bash", "binarySha256"),
        ("sh", "binarySha256"),
        ("corresponding-source.tar.gz", "sourceSha256"),
    ]:
        if hashlib.sha256((directory / name).read_bytes()).hexdigest() != info.get(key):
            raise ValueError(f"private shell artifact checksum mismatch: {name}")
    if not (directory / "COPYING").is_file():
        raise ValueError("private shell license is missing")
    return info


def browser_runtime_pin(directory, public_key):
    """输出构建 areal 前要设置的 AREAL_BROWSER_RUNTIME_PIN。信任根不从可写安装目录读取。"""
    raw = (Path(directory) / "areal-browser-runtime-v1.json").read_bytes()
    descriptor = json.loads(raw)
    pem = Path(public_key).read_text().strip().splitlines()
    if pem[:1] != ["-----BEGIN PUBLIC KEY-----"] or pem[-1:] != ["-----END PUBLIC KEY-----"]:
        raise ValueError("Expected an Ed25519 public key")
    der = base64.b64decode("".join(pem[1:-1]), validate=True)
    if (
        len(der) != 44
        or not der.startswith(bytes.fromhex("302a300506032b6570032100"))
        or descriptor["signature"]["keyId"] != hashlib.sha256(der).hexdigest()
        or descriptor["signature"]["algorithm"] != "ed25519"
        or descriptor["schemaVersion"] != 1
        or descriptor["platform"] != "darwin"
        or descriptor["arch"] != "arm64"
        or descriptor["runtimeAbi"] != 1
        or descriptor["securityEpoch"] != 1
        or descriptor["archive"]["sha256"] == "0" * 64
        or json.dumps(
            descriptor, ensure_ascii=False, sort_keys=True, separators=(",", ":")
        ).encode()
        != raw
    ):
        raise ValueError("Incompatible browser runtime contract")
    return base64.b64encode(der).decode() + ":" + hashlib.sha256(raw).hexdigest()


def _hex64(v) -> bool:
    return isinstance(v, str) and bool(_HEX64_RE.fullmatch(v)) and v != _ZERO64


def _validate_pin(pin) -> str:
    bad = ValueError("Missing or invalid browser runtime pin")
    if not isinstance(pin, str) or not _PIN_RE.fullmatch(pin):
        raise bad
    k, d = pin.split(":", 1)
    der = base64.b64decode(k, validate=True)
    if len(der) != 44 or not der.startswith(_SPKI_PREFIX) or not _hex64(d):
        raise bad
    if base64.b64encode(der).decode() != k:
        raise bad
    return pin


def _https_url(url, name: str) -> str:
    # 报错仅输出字段名，严禁回显可能含票据或凭据的原始 URL。
    bad = ValueError(f"{name} must be a direct HTTPS URL")
    if (
        not isinstance(url, str)
        or not url
        or any(c in "?#\\" or c.isspace() or ord(c) < 0x20 or ord(c) == 0x7F for c in url)
    ):
        raise bad
    try:
        u = urlsplit(url)
        scheme = u.scheme
        netloc = u.netloc
        host = u.hostname
        port = u.port
        username = u.username
        password = u.password
        if (
            scheme != "https"
            or not netloc
            or not host
            or username is not None
            or password is not None
            or "@" in netloc
            or netloc.endswith(":")
            or (port is not None and not 1 <= port <= 65535)
        ):
            raise bad
        if "[" in netloc or "]" in netloc:
            m = _BRACKET_NETLOC_RE.fullmatch(netloc)
            if not m or "%" in m.group(1):
                raise bad
            ipaddress.IPv6Address(m.group(1))
        else:
            if ":" in netloc:
                if netloc.count(":") != 1:
                    raise bad
                raw_host, raw_port = netloc.split(":", 1)
                if not raw_port.isascii() or not raw_port.isdigit():
                    raise bad
            else:
                raw_host = netloc
            if (
                not raw_host
                or not raw_host.isascii()
                or not host.isascii()
                or len(host) > 253
                or any(c.isspace() or ord(c) < 0x20 or ord(c) >= 0x7F for c in raw_host)
            ):
                raise bad
            labels = host.split(".")
            if any(not _HOST_LABEL_RE.fullmatch(label) for label in labels):
                raise bad
            if _IPV4_LAST_LABEL_RE.fullmatch(labels[-1]):
                ipaddress.IPv4Address(host)
    except ValueError:
        raise bad from None
    return url


def load_browser_runtime_config(root=None, config_path=None):
    base = Path(root) if root else Path(__file__).resolve().parents[1]
    path = Path(config_path) if config_path else base / "schemas/browser-runtime-pin.json"
    if not path.is_file():
        return None
    c = json.loads(path.read_text(encoding="utf-8"))
    sv = c.get("schemaVersion") if isinstance(c, dict) else None
    if type(sv) is not int or (sv, c.get("platform"), c.get("arch")) != (1, "darwin", "arm64"):
        raise ValueError("Invalid browser runtime pin config")
    pin = _validate_pin(c.get("pin"))
    d, a = c.get("descriptorSha256"), c.get("archiveSha256")
    if not (_hex64(d) and _hex64(a)) or pin.split(":")[1] != d:
        raise ValueError("Invalid browser runtime pin config")
    _https_url(c.get("descriptorUrl"), "descriptorUrl")
    _https_url(c.get("archiveUrl"), "archiveUrl")
    return c


def resolve_browser_runtime_env(root=None, env=None, config_path=None, require_urls=True):
    g = (os.environ if env is None else env).get
    cfg = load_browser_runtime_config(root=root, config_path=config_path)
    p = "AREAL_BROWSER_RUNTIME_"
    rdir, pkey, epin = g(p + "DIR"), g("AREAL_BROWSER_PUBLIC_KEY_FILE"), g(p + "PIN")
    if bool(rdir) ^ bool(pkey):
        raise ValueError("AREAL_BROWSER_RUNTIME_DIR and AREAL_BROWSER_PUBLIC_KEY_FILE required")
    if rdir and pkey:
        try:
            pin = browser_runtime_pin(rdir, pkey)
        except OSError as err:
            raise ValueError("Missing browser runtime media") from err
        if epin is not None and epin != pin:
            raise ValueError("AREAL_BROWSER_RUNTIME_PIN mismatch")
        if cfg and pin == cfg["pin"]:
            d = json.loads((Path(rdir) / "areal-browser-runtime-v1.json").read_text())
            if d["archive"]["sha256"] != cfg["archiveSha256"]:
                raise ValueError("Config archiveSha256 mismatch")
    else:
        pin = epin if epin is not None else (cfg["pin"] if cfg else None)
    pin = _validate_pin(pin)
    m, d, a = g(p + "MIRROR"), g(p + "DESCRIPTOR_URL"), g(p + "ARCHIVE_URL")
    out = {p + "PIN": pin}
    if m:
        if d or a:
            raise ValueError("Choose either mirror or descriptor/archive URLs")
        out[p + "MIRROR"] = _https_url(m, p + "MIRROR")
    elif d or a:
        if not (d and a):
            raise ValueError("Both descriptor and archive URLs are required")
        out[p + "DESCRIPTOR_URL"] = _https_url(d, p + "DESCRIPTOR_URL")
        out[p + "ARCHIVE_URL"] = _https_url(a, p + "ARCHIVE_URL")
    elif cfg and pin == cfg["pin"]:
        out[p + "DESCRIPTOR_URL"], out[p + "ARCHIVE_URL"] = cfg["descriptorUrl"], cfg["archiveUrl"]
    elif require_urls:
        raise ValueError("Browser runtime download URLs required for this pin")
    return out


def check_browser_runtime_pin(binary, pin):
    _validate_pin(pin)
    # 不能对已验收二进制追加信任数据。缓存命中时同样要求实际 Host 含有本次固定值。
    with binary.open("rb") as file, mmap.mmap(file.fileno(), 0, access=mmap.ACCESS_READ) as image:
        if image.find(pin.encode()) < 0:
            raise ValueError(
                "Rebuild Host with AREAL_BROWSER_RUNTIME_PIN=$(python3 scripts/package.py --browser-runtime-pin)"
            )
    return pin.split(":")[1]


def check_browser_runtime(binary, directory, public_key):
    return check_browser_runtime_pin(binary, browser_runtime_pin(directory, public_key))


def codesign(*args: str) -> None:
    try:
        subprocess.run(["/usr/bin/codesign", *args], check=True, capture_output=True)
    except subprocess.CalledProcessError as error:
        for output in (error.stdout, error.stderr):
            if output:
                print(output.decode(errors="replace").rstrip(), file=sys.stderr)
        raise


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--profile", choices=("debug", "release", "release-local"), default="release"
    )
    parser.add_argument(
        "--target-dir",
        type=Path,
        help="Cargo target directory containing <profile>/ binaries (defaults to <repo>/target)",
    )
    parser.add_argument("--output", type=Path)
    parser.add_argument("--check-inputs", action="store_true")
    parser.add_argument(
        "--browser-runtime-pin",
        action="store_true",
        help="Print AREAL_BROWSER_RUNTIME_PIN for the CLI and desktop Host build",
    )
    parser.add_argument("--browser-runtime-env", action="store_true")
    parser.add_argument("--reuse-core", action="store_true")
    parser.add_argument(
        "--unsigned-local",
        action="store_true",
        help="preserve input bytes without creating signatures; local validation only",
    )
    args = parser.parse_args()
    root = Path(__file__).resolve().parents[1]
    runtime_dir = os.environ.get("AREAL_BROWSER_RUNTIME_DIR")
    public_key = os.environ.get("AREAL_BROWSER_PUBLIC_KEY_FILE")
    if args.browser_runtime_pin or args.browser_runtime_env:
        try:
            res = resolve_browser_runtime_env(root=root, require_urls=args.browser_runtime_env)
        except ValueError as err:
            parser.error(str(err))
        out = (
            res["AREAL_BROWSER_RUNTIME_PIN"]
            if args.browser_runtime_pin
            else "\n".join(f"{k}={v}" for k, v in res.items())
        )
        print(out)
        return
    if not args.check_inputs and not args.output:
        parser.error("--output is required")
    destination = args.output.resolve() if args.output else None
    metadata = bundle_info(root)
    if destination and destination.exists():
        parser.error("output must not exist")
    targets = {("Darwin", "arm64"): "darwin/arm64", ("Linux", "x86_64"): "linux/x86_64"}
    target_platform = targets.get((platform.system(), platform.machine()))
    if target_platform is None:
        parser.error("package targets are macOS arm64 and Linux x86_64")
    names = ["areal", "areal-runtime", "areal-runtime-fs"]
    if platform.system() == "Linux":
        names.append("areal-runtime-reaper")
    target_root = (
        (args.target_dir if args.target_dir.is_absolute() else root / args.target_dir).resolve()
        if args.target_dir is not None
        else (root / "target")
    )
    source = target_root / args.profile
    for name in names:
        if not (source / name).is_file():
            parser.error(f"missing {name}; build the selected Cargo profile first")
    if runtime_dir and (public_key or args.profile in ("release", "release-local")):
        if not public_key or target_platform != "darwin/arm64":
            parser.error("Browser runtime requires a pinned darwin/arm64 Host and public key")
    if args.check_inputs:
        runtime_digest = None
        if runtime_dir and (public_key or args.profile in ("release", "release-local")):
            runtime_digest = check_browser_runtime(source / "areal", runtime_dir, public_key)
        elif (
            not runtime_dir
            and args.profile in ("release", "release-local")
            and target_platform == "darwin/arm64"
            and os.environ.get("AREAL_BROWSER_RUNTIME_PIN")
        ):
            runtime_digest = check_browser_runtime_pin(
                source / "areal", os.environ["AREAL_BROWSER_RUNTIME_PIN"]
            )
        if platform.system() == "Darwin":
            private_shell_info(root, source)
        revision = subprocess.check_output(
            ["git", "rev-parse", "HEAD"], cwd=root, text=True
        ).strip()
        identity = validate_build_info(
            json.loads(subprocess.check_output([str(source / "areal"), "build-info"], text=True)),
            revision,
            source_input_hash(root),
            metadata,
            reuse_core=args.reuse_core,
        )
        if args.reuse_core:
            # 复用原构建回执验证全部二进制，保留原提交身份，不把旧构建标成新提交。
            from verification import check_files, RECEIPT

            receipt = json.loads((source / RECEIPT).read_text())
            if receipt["inputHash"] != identity["inputHash"]:
                raise ValueError("Core receipt inputs differ from binary")
            check_files(source, receipt)
        print(json.dumps(identity))
        return

    shell_extra = (
        ["shells/COPYING", "shells/corresponding-source.tar.gz", "shells/build.json"]
        if platform.system() == "Darwin"
        else []
    )
    if platform.system() == "Darwin":
        names.extend(["shells/bash", "shells/sh"])
    copy_items = [*names, *shell_extra]
    signer = (
        os.environ.get("CSC_NAME", "").strip()
        if platform.system() == "Darwin" and not args.unsigned_local
        else ""
    )

    def _file_sha(path: Path) -> str:
        return hashlib.sha256(path.read_bytes()).hexdigest()

    def _staged_rel(name: str) -> Path:
        return Path("bin" if name == "areal" else "libexec/areal") / name

    # Only the producer that claims the output may remove it on failure.
    destination.parent.mkdir(parents=True, exist_ok=True)
    try:
        destination.mkdir(exist_ok=False)
    except FileExistsError:
        parser.error("output must not exist")

    # Snapshot-first: copy binaries and private shells into the private destination directory BEFORE
    # running build-info, browser pin, or receipt validations so concurrent writers to a shared
    # CARGO_TARGET_DIR cannot switch generations between validation and copy.
    try:
        (destination / "bin").mkdir()
        shutil.copy2(root / "LICENSE", destination / "LICENSE")
        files = {"LICENSE": _file_sha(destination / "LICENSE")}
        pre_hashes = {name: _file_sha(source / name) for name in copy_items}
        receipt_bytes = None
        if args.reuse_core:
            from verification import RECEIPT, artifact_files, components

            receipt_bytes = (source / RECEIPT).read_bytes()
        copied_hashes = {}
        for name in copy_items:
            target = destination / _staged_rel(name)
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(source / name, target)
            copied_hashes[name] = _file_sha(target)
        post_hashes = {name: _file_sha(source / name) for name in copy_items}
        for name in copy_items:
            if pre_hashes[name] != copied_hashes[name] or post_hashes[name] != copied_hashes[name]:
                raise ValueError(f"source artifact changed during packaging copy: {name}")
        if args.reuse_core and (source / RECEIPT).read_bytes() != receipt_bytes:
            raise ValueError("source artifact changed during packaging copy: receipt")

        staged_areal = destination / "bin/areal"
        runtime_digest = None
        if runtime_dir and (public_key or args.profile in ("release", "release-local")):
            runtime_digest = check_browser_runtime(staged_areal, runtime_dir, public_key)
        elif (
            not runtime_dir
            and args.profile in ("release", "release-local")
            and target_platform == "darwin/arm64"
            and os.environ.get("AREAL_BROWSER_RUNTIME_PIN")
        ):
            runtime_digest = check_browser_runtime_pin(
                staged_areal, os.environ["AREAL_BROWSER_RUNTIME_PIN"]
            )
        shell = (
            private_shell_info(root, destination / "libexec/areal")
            if platform.system() == "Darwin"
            else None
        )
        revision = subprocess.check_output(
            ["git", "rev-parse", "HEAD"], cwd=root, text=True
        ).strip()
        identity = validate_build_info(
            json.loads(subprocess.check_output([str(staged_areal), "build-info"], text=True)),
            revision,
            source_input_hash(root),
            metadata,
            reuse_core=args.reuse_core,
        )
        if args.reuse_core:
            # Verify all private staged binaries and shells against the snapshotted build receipt.
            receipt = json.loads(receipt_bytes.decode("utf-8"))
            if receipt["inputHash"] != identity["inputHash"]:
                raise ValueError("Core receipt inputs differ from binary")
            exec_names = set(components()) | {"shells/bash", "shells/sh"}
            for name in artifact_files():
                staged_path = destination / _staged_rel(name)
                if (
                    staged_path.is_symlink()
                    or not staged_path.is_file()
                    or (name in exec_names and not os.access(staged_path, os.X_OK))
                ):
                    raise ValueError(f"missing real artifact: {staged_path}")
                if _file_sha(staged_path) != receipt["files"].get(name):
                    raise ValueError(f"artifact changed since build/deployment: {staged_path}")
        version = subprocess.check_output([str(staged_areal), "--version"], text=True).strip()

        for name in names:
            relative = _staged_rel(name)
            target = destination / relative
            if platform.system() == "Darwin" and not args.unsigned_local:
                # 先验证输入，不能用发行签名掩盖无效构建。
                codesign("--verify", "--strict", str(target))
                if signer and name == "areal":
                    identifier = "org.areal.harness.core"
                    codesign(
                        "--force",
                        "--sign",
                        signer,
                        "--identifier",
                        identifier,
                        "--options",
                        "runtime",
                        "--timestamp",
                        str(target),
                    )
                    codesign(
                        "--verify",
                        "--strict",
                        "-R",
                        f'=identifier "{identifier}" and anchor apple generic '
                        "and certificate leaf[field.1.2.840.113635.100.6.1.13] exists",
                        str(target),
                    )
            files[str(relative)] = _file_sha(target)
            if args.unsigned_local and files[str(relative)] != copied_hashes[name]:
                raise ValueError(f"unsigned local copy changed input bytes: {name}")
        for name in shell_extra:
            relative = _staged_rel(name)
            files[str(relative)] = copied_hashes[name]
        manifest = {
            "manifestVersion": 2,
            **({"browserRuntimeDescriptorSha256": runtime_digest} if runtime_digest else {}),
            "productVersion": version,
            "sourceRevision": identity["sourceRevision"],
            "workingTree": identity["workingTree"] == "true",
            "coreBuild": identity,
            "profile": args.profile,
            **metadata,
            "platform": target_platform,
            "files": files,
            "thirdPartyComponents": [
                {
                    "name": "Bash",
                    "version": shell["version"],
                    "license": shell["license"],
                    "licenseFile": "libexec/areal/shells/COPYING",
                    "correspondingSource": "libexec/areal/shells/corresponding-source.tar.gz",
                }
            ]
            if shell
            else [],
            "prerequisites": [
                *(
                    [
                        {"path": "/usr/bin/sandbox-exec"},
                        {
                            "path": "/usr/bin/python3",
                            "requiredFor": "macOS Runtime and trusted helper launch; executable interpreter required",
                        },
                    ]
                    if platform.system() == "Darwin"
                    else [
                        {"glibc": ">=2.35", "verifiedVersion": platform.libc_ver()[1]},
                        {
                            "path": "/usr/bin/bwrap",
                            "requiredFor": "restricted scopes; usable user namespaces required",
                        },
                    ]
                ),
            ],
            "optionalRuntimes": "Node/Python for configured tool hosts; explicitly supplied by deployment",
            "signing": "no new signatures; input signatures preserved; local validation only"
            if args.unsigned_local
            else "Developer ID Application signed and verified bin/areal; no notarization"
            if signer
            else "input signatures preserved and verified; distribution signing and notarization handled separately"
            if platform.system() == "Darwin"
            else "unsigned; verify release SHA256SUMS",
        }
        (destination / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
    except BaseException:
        shutil.rmtree(destination, ignore_errors=True)
        raise
    print(json.dumps({"bundle": str(destination), "manifest": "manifest.json"}))


if __name__ == "__main__":
    main()
