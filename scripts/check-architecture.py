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
HOST_PATH = re.compile(r"""host-intents\.json|host\.lock|/host(?:['"`/])|['"`]host/""")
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

    @cache
    def host_path(expr):
        if HOST_PATH.search(JS_ESCAPE.sub(decode_escape, expr)):
            return True
        if "join" not in expr and "resolve" not in expr:
            return False
        # 只在路径函数的参数内识别独立的 host 段，不能跨过右括号匹配外层业务标签。
        stack = []
        previous = ""
        for token, _ in js_tokens(expr):
            if token == "(":
                stack.append(previous)
            elif token == ")" and stack:
                stack.pop()
            elif stack and stack[-1] in ("join", "resolve") and token.startswith(("'", '"', "`")):
                if JS_ESCAPE.sub(decode_escape, token[1:-1]) == "host":
                    return True
            previous = token
        return False

    def protected(expr):
        # 读取路径得到的元数据和 JSON 内容不是路径，不能沿业务投影继续传播。
        if re.match(
            r"(?:await\s+)?(?:[\w$]+\.)*(?:l?stat|readFile|privateJson|json|probeRegularFileNoFollow)(?:Sync)?\s*\(",
            expr,
        ):
            return False
        return host_path(expr) or paths.intersection(re.findall(r"[\w$]+", expr))

    words = [word for word, _ in tokens]
    readonly = {"O_RDONLY"}

    def read_flags(expr):
        if expr.strip() in ('"r"', "'r'"):
            return True
        flags = {
            field.strip().split(".")[-1]
            for field in expr.replace("(", "").replace(")", "").split("|")
        }
        return bool(readonly & flags) and flags <= readonly | {
            "O_CLOEXEC",
            "O_NOFOLLOW",
            "O_NONBLOCK",
            "O_DIRECTORY",
            "O_NOCTTY",
        }

    # 对齐绑定模式和参数列表，跳过 TS 类型而不把 string 等类型名当作路径变量。
    pairs = {}
    stack = []
    for i, word in enumerate(words):
        if word in ("(", "[", "{", "${"):
            stack.append(i)
        elif word in (")", "]", "}") and stack:
            start = stack.pop()
            pairs[start] = i

    def bindings(i):
        if words[i] not in ("[", "{"):
            return {words[i]}, i + 1
        end = pairs.get(i, i)
        names = {
            words[j]
            for j in range(i + 1, end)
            if re.fullmatch(r"[\w$]+", words[j]) and words[j + 1] != ":"
        }
        return names, end + 1

    def after_type(i):
        if words[i] == ":":
            i += 1
            if words[i] == "{" and i in pairs:
                i = pairs[i] + 1
            while words[i] not in ("", "=", ";", "{", "}", ")"):
                i = pairs.get(i, i) + 1
        return i

    declarations = {}
    flag_values = {}
    assigned = []
    for i, word in enumerate(words[:-3]):
        if word in ("const", "let", "var") or (word == "," and words[i + 2] == ":"):
            names, end = bindings(i + 1)
            end = after_type(end)
            if words[end] == "=":
                declarations[end] = names
        if word in ("[", "{") and i in pairs and words[pairs[i] + 1] == "=":
            # 无声明的解构赋值也要跟踪，排除 obj[key] = ... 的属性写入。
            if i == 0 or words[i - 1] in (";", "(", ",", "{", "}"):
                names, end = bindings(i)
                declarations[end] = names
        if (
            word == "="
            and words[i + 1] != "="
            and (i in declarations or words[i - 1] not in ("=", "!", "<", ">"))
        ):
            names = declarations.get(i, {words[i - 1]})
            if not all(re.fullmatch(r"[\w$]+", name) for name in names):
                continue
            expr, _ = expression(i + 1)
            # 过渡：到 0.2.0 删。仅保留原凭据清退的备份和衍生文件路径。
            if (
                retirement
                and names == {"importRoot"}
                and expr.strip() == 'join(this.hostHome, "host", "imports", progress.migrationId)'
            ):
                continue
            assigned.append((names, expr))
            alias = re.fullmatch(r"(?:[\w$]+\.)*([\w$]+)", expr.strip())
            if alias and WRITE_CALL.fullmatch(alias[1]):
                calls.update(dict.fromkeys(names, alias[1]))
            flag_values[i] = names, expr
        if WRITE_CALL.fullmatch(word) and words[i + 1] in ("as", ":"):
            calls[words[i + 2]] = word
        # getter、方法或普通函数可以先于调用方或路径常量定义。
        if (
            re.fullmatch(r"[\w$]+", word)
            and word not in ("if", "for", "while", "switch", "catch")
            and words[i + 1] == "("
            and i + 1 in pairs
        ):
            body = after_type(pairs[i + 1] + 1)
            if words[body] == "{":
                for j in range(body + 1, pairs.get(body, body)):
                    if words[j] == "return":
                        assigned.append(({word}, expression(j + 1)[0]))

    while True:
        before = len(paths)
        for names, expr in assigned:
            if protected(expr):
                paths.update(names)
        if len(paths) == before:
            break

    for i, (word, offset) in enumerate(tokens[:-3]):
        if i in flag_values:
            names, expr = flag_values[i]
            if read_flags(expr):
                readonly.update(names)
            else:
                readonly.difference_update(names)
        following = words[i + 1]
        call = calls.get(word, word)
        if following != "(" or not WRITE_CALL.fullmatch(call):
            continue
        first, end = expression(i + 2)
        second = expression(end + 1)[0] if tokens[end][0] == "," else ""
        if call.startswith("open") and (not second or read_flags(second)):
            continue
        if protected(first) or (
            call.startswith(("rename", "copyFile", "cp", "link", "symlink")) and protected(second)
        ):
            yield source.count("\n", 0, offset) + 1, call


THIN_SHELL_RULE = {
    "id": "desktop-os-events-only",
    "owner": "clients/gui/app",
    "reason": "Main owns one OS event subscription. Host and Renderer own tools and ShellView.",
}


def desktop_streams(source, native_transport):
    forbidden = {
        "desktop.core.callback",
        "core.callback",
        "onCallback",
        "ShellView",
        "shell.subscribe",
        "shell.snapshot",
    }
    subscribed = False
    for token, pos in js_tokens(source):
        name = JS_ESCAPE.sub(decode_escape, token[1:-1]) if token[0] in ("'", '"', "`") else token
        if name == "desktop.core.subscribe" and native_transport and not subscribed:
            subscribed = True
        elif name in forbidden or name == "desktop.core.subscribe":
            yield source.count("\n", 0, pos) + 1, name


def lifecycle_violations(root):
    for directory in (
        "clients/gui/app/src",
        "clients/gui/packages/client/src/node",
        "clients/gui/packages/workbench/node",
    ):
        for path in sorted((root / directory).rglob("*")):
            if (
                path.suffix not in JS_EXTENSIONS
                or ".test." in path.name
                or "generated" in path.parts
            ):
                continue
            retirement = path == root / "clients/gui/packages/client/src/node/gui-source.ts"
            source = path.read_text(errors="replace")
            native = path == root / "clients/gui/app/src/core/native-host-transport.ts"
            for line, name in desktop_streams(source, native):
                yield violation(THIN_SHELL_RULE, path.relative_to(root), line=line, dependency=name)
            for line, call in lifecycle_writes(source, retirement):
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
