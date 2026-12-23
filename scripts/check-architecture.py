"""Validate the machine-readable ownership and dependency boundaries."""

import argparse
import json
from functools import cache
from pathlib import Path
import re
import subprocess

ROOT = Path(__file__).resolve().parents[1]
MANIFEST = ROOT / "schemas/architecture-manifest.json"


def load_manifest(path=MANIFEST):
    value = json.loads(path.read_text())
    if value.get("schemaVersion") != 1 or not isinstance(value.get("rules"), list):
        raise ValueError("architecture manifest must use schemaVersion 1 and contain rules")
    seen = set()
    for rule in value["rules"]:
        for key in ("id", "owner", "appliesTo", "forbiddenImportSubstrings", "reason"):
            if key not in rule:
                raise ValueError(f"architecture rule missing {key}: {rule!r}")
        if rule["id"] in seen:
            raise ValueError(f"duplicate architecture rule: {rule['id']}")
        seen.add(rule["id"])
        if not rule["appliesTo"] or not rule["forbiddenImportSubstrings"]:
            raise ValueError(f"architecture rule is empty: {rule['id']}")
    return value


JS_EXTENSIONS = {".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts"}
JS_TOKEN = re.compile(
    r"""\s+|//[^\n]*|/\*[\s\S]*?(?:\*/|\Z)|"(?:\\[\s\S]|[^"\\\n])*"|"""
    r"'(?:\\[\s\S]|[^'\\\n])*'|[\w$]+|=>|."
)
TEMPLATE_PART = re.compile(r"(?:\\[\s\S]|[^`\\$]|\$(?!\{))*(?:`|\$\{|\Z)")
JS_ESCAPE = re.compile(
    r"\\(?:u\{([0-9a-fA-F]{1,6})\}|u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|(\r\n|[\s\S]))"
)
JS_REGEXP = re.compile(r"/(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\[\n])+/[a-z]*")


def js_tokens(source):
    position = 0
    previous = ""
    interpolation = []
    while position < len(source):
        start = position
        match = JS_TOKEN.match(source, start)
        token = match[0]
        position = match.end()
        if token.isspace() or token.startswith(("//", "/*")):
            continue
        if token == "/" and previous in ("", "=", "(", ":", ",", "return", "[", "!", ";", "=>"):
            regexp = JS_REGEXP.match(source, start)
            if regexp:
                position = regexp.end()
                token = "<regexp>"
        # 模板正文不是代码，${...} 内仍可出现真实导入。
        if token == "`" or (token == "}" and interpolation and interpolation[-1] == 0):
            if token == "}":
                interpolation.pop()
            part = TEMPLATE_PART.match(source, position)
            position = part.end()
            if part[0].endswith("${"):
                interpolation.append(0)
                token = "${"
            elif token == "`":
                token = source[start:position]
        elif interpolation:
            interpolation[-1] += (token == "{") - (token == "}")
        yield token, start
        previous = token


def decode_escape(match):
    digits = next((value for value in match.groups()[:3] if value), None)
    if digits:
        return chr(int(digits, 16))
    character = match[4]
    if character in ("\n", "\r", "\r\n"):
        return ""
    return {"n": "\n", "r": "\r", "t": "\t", "f": "\f", "v": "\v", "b": "\b", "0": "\0"}.get(
        character, character
    )


def js_imports(source):
    tokens = list(js_tokens(source)) + [("", len(source))] * 3
    for i, (keyword, _) in enumerate(tokens):
        if keyword not in ("import", "export", "require") or tokens[i - 1][0] == ".":
            continue
        j = i + 1
        call = tokens[j][0] == "("
        if call:
            if keyword == "export" or tokens[j + 2][0] not in (",", ")"):
                continue
            j += 1
        elif keyword == "require":
            continue
        elif keyword == "export" or not tokens[j][0].startswith(('"', "'")):
            # import [type] Default, { … } / * as ns；export [type] { … } / * [as ns]。
            if tokens[j][0] == "type" and tokens[j + 1][0] not in (",", "from"):
                j += 1
            if keyword == "import" and re.fullmatch(r"[\w$]+", tokens[j][0]):
                j += 1
                if tokens[j][0] == ",":
                    j += 1
            if tokens[j][0] == "{":
                j += 1
                while tokens[j][0] not in ("", "}", ";", "{"):
                    j += 1
                if tokens[j][0] != "}":
                    continue
                j += 1
            elif tokens[j][0] == "*":
                j += 1
                if tokens[j][0] == "as":
                    j += 2
            if tokens[j][0] != "from":
                continue
            j += 1
        literal, offset = tokens[j]
        if len(literal) >= 2 and literal[0] in ('"', "'", "`") and literal[-1] == literal[0]:
            yield source.count("\n", 0, offset) + 1, JS_ESCAPE.sub(decode_escape, literal[1:-1])


RUST_USE = re.compile(r"\b(?:use\s+|extern\s+crate\s+)([\w\s:{},*]+);")
RUST_NONCODE = re.compile(r'//[^\n]*|/\*[\s\S]*?\*/|\br(#*)"[\s\S]*?"\1|"(?:\\.|[^"\\])*"')


def rust_imports(source, patterns):
    std_modules = {p.removeprefix("std::") for p in patterns if p.startswith("std::")}
    if not std_modules and not any(part in source for part in patterns):
        return
    code = RUST_NONCODE.sub(lambda m: " " + "\n" * m[0].count("\n"), source)
    for match in RUST_USE.finditer(code):
        if any(p in match[1] for p in patterns if not p.startswith("std::")):
            yield code.count("\n", 0, match.start()) + 1, match[1]
    # std 模块不会出现在 cargo metadata，另外检查限定路径、分组 use 与 std 别名链。
    if std_modules:
        std_roots = {"std"}
        while True:
            root_alt = "|".join(re.escape(name) for name in sorted(std_roots))
            alias_re = re.compile(
                rf"\b(?:use\s+(?:::)?(?:{root_alt})\s+as\s+(\w+)"
                rf"|extern\s+crate\s+(?:{root_alt})\s+as\s+(\w+)"
                rf"|(?:{root_alt})\s*::\s*\{{[^;]*\bself\s+as\s+(\w+))"
            )
            discovered = {
                group
                for m in alias_re.finditer(code)
                for group in m.groups()
                if group and group not in std_roots
            }
            if not discovered:
                break
            std_roots.update(discovered)
        root_alt = "|".join(re.escape(name) for name in sorted(std_roots))
        std_path = re.compile(rf"\b(?:{root_alt})\s*::\s*(?:(\w+)|{{([^;]+)}})")
        for match in std_path.finditer(code):
            modules = [match[1]] if match[1] else re.findall(r"\b\w+", match[2])
            for module in sorted(std_modules.intersection(modules)):
                yield code.count("\n", 0, match.start()) + 1, f"std::{module}"


def violation(rule, path, **detail):
    return {
        "rule": rule["id"],
        "owner": rule["owner"],
        "path": str(path),
        **detail,
        "reason": rule["reason"],
    }


LIFECYCLE_RULE = {
    "id": "host-lifecycle-writer",
    "owner": "core/host",
    "reason": "Desktop delegates Host lifecycle writes to areal host",
}
HOST_PATH = re.compile(r"""host-intents\.json|host\.lock|(?:['"`/])host(?:['"`/])""")
WRITE_CALL = re.compile(
    r"(?:writeFile|appendFile|createWriteStream|open|rename|unlink|truncate|rm|rmdir|mkdir|"
    r"copyFile|cp|link|symlink|chmod|chown|writeJson|atomicWrite)(?:Sync)?$"
)


def lifecycle_writes(source, retirement=False):
    # 只跟踪路径表达式和文件操作的局部别名。读取发现文件和项目 journal 均不授予写权限。
    if "host" not in source and "\\x" not in source and "\\u" not in source:
        return
    tokens = list(js_tokens(source)) + [("", len(source))] * 3
    paths = set()
    calls = {}

    def expression(start):
        depth = 0
        for j in range(start, len(tokens)):
            word = tokens[j][0]
            if depth == 0 and word in ("", ",", ";", ")", "}", "]"):
                return source[tokens[start][1] : tokens[j][1]], j
            if word == "${" and source[tokens[j][1]] == "}":
                continue
            depth += (word in ("(", "{", "[", "${")) - (word in (")", "}", "]"))
        return "", len(tokens) - 1

    def protected(expr):
        return HOST_PATH.search(JS_ESCAPE.sub(decode_escape, expr)) or paths.intersection(
            re.findall(r"[\w$]+", expr)
        )

    # 旧账本通过 this.path getter 加随机后缀后写临时文件，再 rename 回原路径。
    for i, (word, _) in enumerate(tokens[:-3]):
        if word == "get" and [t for t, _ in tokens[i + 2 : i + 6]] == ["(", ")", "{", "return"]:
            body, _ = expression(i + 6)
            if protected(body):
                paths.add(tokens[i + 1][0])
    for i, (word, offset) in enumerate(tokens[:-3]):
        following = tokens[i + 1][0]
        if following == "=" and tokens[i + 2][0] not in ("=", ">"):
            expr, _ = expression(i + 2)
            # 过渡：到 0.2.0 删。仅保留原凭据清退的备份和衍生文件路径。
            if (
                retirement
                and word == "importRoot"
                and expr.strip() == 'join(this.hostHome, "host", "imports", progress.migrationId)'
            ):
                continue
            if protected(expr):
                paths.add(word)
            alias = re.fullmatch(r"(?:[\w$]+\.)*([\w$]+)", expr.strip())
            if alias and WRITE_CALL.fullmatch(alias[1]):
                calls[word] = alias[1]
        if WRITE_CALL.fullmatch(word) and following in ("as", ":"):
            calls[tokens[i + 2][0]] = word
        call = calls.get(word, word)
        if following != "(" or not WRITE_CALL.fullmatch(call):
            continue
        first, end = expression(i + 2)
        second = expression(end + 1)[0] if tokens[end][0] == "," else ""
        if call.startswith("open") and (
            not second
            or second.strip() in ('"r"', "'r'")
            or (
                "O_RDONLY" in second
                and not re.search("O_CREAT|O_TRUNC|O_APPEND|O_RDWR|O_WRONLY", second)
            )
        ):
            continue
        if protected(first) or (
            call.startswith(("rename", "copyFile", "cp", "link", "symlink")) and protected(second)
        ):
            yield source.count("\n", 0, offset) + 1, call


def lifecycle_violations(root):
    for directory in ("clients/gui/app/src", "clients/gui/packages/client/src/node"):
        for path in sorted((root / directory).rglob("*")):
            if (
                path.suffix not in JS_EXTENSIONS
                or ".test." in path.name
                or "generated" in path.parts
            ):
                continue
            retirement = path == root / "clients/gui/packages/client/src/node/gui-source.ts"
            for line, call in lifecycle_writes(path.read_text(errors="replace"), retirement):
                yield violation(LIFECYCLE_RULE, path.relative_to(root), line=line, dependency=call)


def check_sources(root, rules):
    @cache
    def read_js(path):
        return list(js_imports(path.read_text(errors="replace")))

    violations = list(lifecycle_violations(root))
    for rule in rules:
        patterns = rule["forbiddenImportSubstrings"]
        for pattern in rule["appliesTo"]:
            for path in sorted(root.glob(pattern)):
                if path.suffix not in JS_EXTENSIONS | {".rs"} or not path.is_file():
                    continue
                relative = str(path.relative_to(root))
                if relative in rule.get("excludedPaths", []) or relative.startswith(
                    tuple(rule.get("excludedPrefixes", []))
                ):
                    continue
                imports = (
                    rust_imports(path.read_text(errors="replace"), patterns)
                    if path.suffix == ".rs"
                    else read_js(path)
                )
                for line, specifier in imports:
                    if any(part in specifier for part in patterns):
                        violations.append(
                            violation(rule, relative, line=line, dependency=specifier.strip())
                        )
    return violations


def check_crates(root, rules):
    rules = [r for r in rules if "allowedRustCrateDeps" in r or "forbiddenRustCratePaths" in r]
    if not rules:
        return []
    metadata = subprocess.check_output(
        ["cargo", "metadata", "--no-deps", "--format-version", "1", "--offline"],
        cwd=root,
        text=True,
    )
    packages = json.loads(metadata)["packages"]
    members = {p["name"]: Path(p["manifest_path"]).parent for p in packages}
    violations = []
    for rule in rules:
        owner = root / rule["owner"]
        forbidden = [root / p for p in rule.get("forbiddenRustCratePaths", [])]
        for package in packages:
            path = Path(package["manifest_path"])
            if not path.is_relative_to(owner):
                continue
            for dep in package["dependencies"]:
                dependency_path = Path(dep["path"]) if "path" in dep else members.get(dep["name"])
                if (
                    "allowedRustCrateDeps" in rule
                    and dep["name"] not in rule["allowedRustCrateDeps"]
                ) or (
                    dependency_path and any(dependency_path.is_relative_to(p) for p in forbidden)
                ):
                    violations.append(
                        violation(rule, path.relative_to(root), dependency=dep["name"])
                    )
    return violations


def check(root=ROOT, manifest=None):
    rules = (manifest if manifest is not None else load_manifest())["rules"]
    return check_sources(root, rules) + check_crates(root.resolve(), rules)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=ROOT)
    args = parser.parse_args(argv)
    manifest = load_manifest()
    violations = check(args.root, manifest)
    if violations:
        print(
            json.dumps({"status": "failed", "violations": violations}, ensure_ascii=False, indent=2)
        )
        return 1
    print(json.dumps({"status": "passed", "rules": len(manifest["rules"]) + 1}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
