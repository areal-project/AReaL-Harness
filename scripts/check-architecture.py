"""Validate the machine-readable ownership and dependency boundaries."""

import argparse
import json
from functools import cache
import os
from pathlib import Path
import posixpath
import re
import subprocess

ROOT = Path(__file__).resolve().parents[1]
MANIFEST = ROOT / "schemas/architecture-manifest.json"
SKIP_DIR_NAMES = frozenset({".git", ".nsh", "node_modules", "target"})
FORBIDDEN_NSH_ALLOWLIST_EXACT = frozenset(
    {
        "clients/nsh/package.json",
        "clients/nsh/nsh.json",
        "clients/nsh/App.tsx",
        "clients/nsh/tsconfig.json",
        "clients/nsh/tsconfig.typecheck.json",
    }
)
FORBIDDEN_NSH_ALLOWLIST_PREFIXES = (
    "clients/nsh/app-shell/",
    "clients/nsh/components/",
    "clients/nsh/features/",
    "clients/nsh/shared/",
    "clients/nsh/transports/",
    "clients/nsh/ui-kit/",
    "clients/nsh/ext/",
    "clients/nsh/scripts/",
)


def _validate_nsh_allowlist_path(rule_id, rel_path):
    if rel_path in FORBIDDEN_NSH_ALLOWLIST_EXACT or rel_path.startswith(
        FORBIDDEN_NSH_ALLOWLIST_PREFIXES
    ):
        raise ValueError(
            f"architecture rule {rule_id} cannot allowlist NSH app/build/config path: {rel_path}"
        )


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
        if "allowedNonJsPaths" in rule:
            allowed = rule["allowedNonJsPaths"]
            if not isinstance(allowed, dict) or any(
                not isinstance(k, str) or not isinstance(v, str) or not v.strip()
                for k, v in allowed.items()
            ):
                raise ValueError(
                    f"architecture rule {rule['id']} allowedNonJsPaths must map paths to non-empty reasons"
                )
        if rule["owner"] == "clients/nsh":
            for rel_path in rule.get("excludedPaths", ()):
                _validate_nsh_allowlist_path(rule["id"], rel_path)
            for rel_path in rule.get("allowedResolvedImports", ()):
                _validate_nsh_allowlist_path(rule["id"], rel_path)
            for rel_path in rule.get("allowedNonJsPaths", ()):
                _validate_nsh_allowlist_path(rule["id"], rel_path)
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


def js_literal(token):
    if len(token) >= 2 and token[0] in ('"', "'", "`") and token[-1] == token[0]:
        return JS_ESCAPE.sub(decode_escape, token[1:-1])
    return None


def _balanced_pairs(words):
    pairs, stack = {}, []
    for i, word in enumerate(words):
        if word in ("(", "[", "{"):
            stack.append(i)
        elif word in (")", "]", "}") and stack:
            pairs[stack.pop()] = i
    return pairs


def _split_top_level(seq, sep):
    parts, cur, depth = [], [], 0
    for tok in seq:
        if depth == 0 and tok == sep:
            parts.append(cur)
            cur = []
            continue
        depth += (tok in ("(", "[", "{")) - (tok in (")", "]", "}"))
        cur.append(tok)
    parts.append(cur)
    return parts


def eval_static_js_str(seq, bindings):
    # 归约常见静态路径表达式：括号、字符串拼接、数组 join、new URL(..., import.meta.url) 与 path join/resolve。
    while seq and seq[0] == "await":
        seq = seq[1:]
    while len(seq) >= 2 and seq[0] == "(" and seq[-1] == ")":
        if _balanced_pairs(seq).get(0) == len(seq) - 1:
            seq = seq[1:-1]
        else:
            break
    if not seq:
        return None
    if seq == ["import", ".", "meta", ".", "url"]:
        return "."
    plus_parts = _split_top_level(seq, "+")
    if len(plus_parts) > 1:
        vals = [eval_static_js_str(part, bindings) for part in plus_parts]
        return "".join(vals) if all(v is not None for v in vals) else None
    if len(seq) == 1:
        lit = js_literal(seq[0])
        return lit if lit is not None else bindings.get(seq[0])
    pairs = _balanced_pairs(seq)
    if (
        seq[0] == "["
        and 0 in pairs
        and seq[pairs[0] + 1 : pairs[0] + 4] == [".", "join", "("]
        and pairs.get(pairs[0] + 3) == len(seq) - 1
    ):
        items = [
            eval_static_js_str(p, bindings) for p in _split_top_level(seq[1 : pairs[0]], ",") if p
        ]
        sep = eval_static_js_str(seq[pairs[0] + 4 : -1], bindings)
        if sep is not None and all(item is not None for item in items):
            return sep.join(items)
        return None
    if seq[:3] == ["new", "URL", "("] and pairs.get(2) == len(seq) - 1:
        args = [a for a in _split_top_level(seq[3:-1], ",") if a]
        if len(args) == 2 and args[1] == ["import", ".", "meta", ".", "url"]:
            return eval_static_js_str(args[0], bindings)
        return None
    call_idx = next((idx for idx, tok in enumerate(seq) if tok == "("), None)
    if call_idx and pairs.get(call_idx) == len(seq) - 1:
        fn = seq[call_idx - 1]
        prefix = seq[: call_idx - 1]
        if not prefix or (len(prefix) == 2 and prefix[1] == "."):
            args = [a for a in _split_top_level(seq[call_idx + 1 : -1], ",") if a]
            if fn in ("fileURLToPath", "pathToFileURL", "realpath") and len(args) == 1:
                return eval_static_js_str(args[0], bindings)
            if fn in ("join", "resolve") and args:
                vals = [eval_static_js_str(a, bindings) for a in args]
                if all(v is not None for v in vals):
                    return posixpath.join(*vals)
    return None


CONTROL_KEYWORDS = frozenset({"if", "for", "while", "switch", "with"})


def _after_param_list(words, pairs, close_idx):
    k = close_idx + 1
    if k < len(words) and words[k] == ":":
        k += 1
        while k < len(words) and words[k] not in ("{", "=>", ";", ""):
            k = pairs.get(k, k) + 1
    return words[k] if k < len(words) else ""


def _decl_initializer(words, pairs, decl_idx):
    j = decl_idx + 2
    if j < len(words) and words[j] == ":":
        j += 1
        while j < len(words) and words[j] not in ("=", ";", "", "\n"):
            j = pairs.get(j, j) + 1
    if j >= len(words) or words[j] != "=":
        return None, None
    start, k, depth = j + 1, j + 1, 0
    while k < len(words) and words[k]:
        if depth == 0 and words[k] in (",", ";", ")", "}"):
            break
        depth += (words[k] in ("(", "[", "{")) - (words[k] in (")", "]", "}"))
        k += 1
    return j, words[start:k]


def _identifier_initializers(source, name):
    words = [tok for tok, _ in js_tokens(source)] + [""] * 4
    pairs = _balanced_pairs(words)
    values = []
    for i, word in enumerate(words[:-3]):
        if word in ("const", "let", "var") and words[i + 1] == name:
            _, expr = _decl_initializer(words, pairs, i)
            values.append(eval_static_js_str(expr, {}) if expr is not None else None)
    return values


def _collect_static_bindings(words, pairs):
    # 仅折叠全文件唯一声明、不可变且未被同名参数（含方法与箭头函数）或赋值覆盖的 const 绑定。
    const_decls, disqualified = {}, set()
    for i, word in enumerate(words[:-3]):
        if word in ("const", "let", "var"):
            nxt = words[i + 1]
            if nxt in ("{", "[") and i + 1 in pairs:
                disqualified.update(
                    t for t in words[i + 2 : pairs[i + 1]] if re.fullmatch(r"[\w$]+", t)
                )
                continue
            if not re.fullmatch(r"[\w$]+", nxt):
                continue
            if word != "const" or nxt in const_decls:
                disqualified.add(nxt)
                continue
            eq_idx, expr = _decl_initializer(words, pairs, i)
            if eq_idx is None:
                disqualified.add(nxt)
                continue
            const_decls[nxt] = (eq_idx, expr)
        elif word == "(" and i in pairs:
            following = _after_param_list(words, pairs, pairs[i])
            if following == "=>" or (
                following == "{"
                and i > 0
                and re.fullmatch(r"[\w$]+", words[i - 1])
                and words[i - 1] not in CONTROL_KEYWORDS
            ):
                disqualified.update(
                    t for t in words[i + 1 : pairs[i]] if re.fullmatch(r"[\w$]+", t)
                )
        elif word == "=>" and i > 0 and re.fullmatch(r"[\w$]+", words[i - 1]):
            disqualified.add(words[i - 1])
    for i, word in enumerate(words[:-2]):
        if (
            word == "="
            and words[i + 1] != "="
            and (i == 0 or words[i - 1] not in ("=", "!", "<", ">"))
        ):
            target = words[i - 1]
            if target in ("+", "-", "*", "/", "%", "&", "|", "^") and i >= 2:
                target = words[i - 2]
            if re.fullmatch(r"[\w$]+", target) and const_decls.get(target, (-1,))[0] != i:
                disqualified.add(target)
    decls = [(n, expr) for n, (_, expr) in const_decls.items() if n not in disqualified]
    bindings = {}
    for _ in range(3):
        changed = False
        for name, expr in decls:
            if name not in bindings:
                val = eval_static_js_str(expr, bindings)
                if val is not None:
                    bindings[name] = val
                    changed = True
        if not changed:
            break
    return bindings


def js_import_entries(source):
    tokens = list(js_tokens(source)) + [("", len(source))] * 4
    words = [tok for tok, _ in tokens]
    pairs = _balanced_pairs(words)
    bindings = None
    for i, (keyword, kw_offset) in enumerate(tokens[:-4]):
        if keyword not in ("import", "export", "require", "createRequire"):
            continue
        prev = words[i - 1] if i > 0 else ""
        if (prev == "." and keyword != "createRequire") or prev == "function":
            continue
        j = i + 1
        call = words[j] == "("
        type_only = False
        if call:
            if keyword == "export" or j not in pairs:
                continue
            if bindings is None:
                bindings = _collect_static_bindings(words, pairs)
            first_arg = _split_top_level(words[j + 1 : pairs[j]], ",")[0]
            evaluated = eval_static_js_str(first_arg, bindings)
            line = source.count("\n", 0, tokens[j + 1][1] if j + 1 < len(tokens) else kw_offset) + 1
            yield (
                line,
                evaluated
                if evaluated is not None
                else f"<unresolved:{keyword}({''.join(first_arg)})>",
                False,
            )
            if keyword == "createRequire":
                end = pairs[j]
                c = end + 3 if words[end + 1 : end + 3] == ["?", "."] else end + 1
                if c < len(words) and words[c] == "(" and c in pairs:
                    chain_arg = _split_top_level(words[c + 1 : pairs[c]], ",")[0]
                    chain_val = eval_static_js_str(chain_arg, bindings)
                    if chain_val is not None:
                        if chain_val.startswith(".") and evaluated and evaluated != ".":
                            chain_val = posixpath.join(
                                posixpath.dirname(evaluated) or ".", chain_val
                            )
                        yield line, chain_val, False
                    else:
                        yield line, f"<unresolved:createRequire({''.join(chain_arg)})>", False
            continue
        if keyword in ("require", "createRequire"):
            continue
        if keyword == "export" or not words[j].startswith(('"', "'")):
            # import [type] Default, { … } / * as ns；export [type] { … } / * [as ns]。
            if words[j] == "type" and words[j + 1] not in (",", "from"):
                type_only = True
                j += 1
            has_default = False
            if keyword == "import" and re.fullmatch(r"[\w$]+", words[j]):
                has_default = True
                j += 1
                if words[j] == ",":
                    j += 1
            if words[j] == "{":
                j += 1
                inner = []
                while words[j] not in ("", "}", ";", "{"):
                    inner.append(words[j])
                    j += 1
                if words[j] != "}":
                    continue
                if not type_only and not has_default and inner:
                    parts = [p for p in " ".join(inner).split(",") if p.strip()]
                    type_only = bool(parts) and all(p.strip().startswith("type ") for p in parts)
                j += 1
            elif words[j] == "*":
                j += 1
                if words[j] == "as":
                    j += 2
            if words[j] != "from":
                continue
            j += 1
        literal, offset = tokens[j]
        decoded = js_literal(literal)
        if decoded is not None:
            yield source.count("\n", 0, offset) + 1, decoded, type_only


def js_imports(source):
    for line, specifier, _ in js_import_entries(source):
        if not specifier.startswith("<unresolved:"):
            yield line, specifier


RUST_USE = re.compile(r"\b(?:use\s+|extern\s+crate\s+)([\w\s:{},*]+);")
RUST_NONCODE = re.compile(r'//[^\n]*|/\*[\s\S]*?\*/|\br(#*)"[\s\S]*?"\1|"(?:\\.|[^"\\])*"')
RUST_COMMENTS_KEEP_STRINGS = re.compile(
    r'(\br(#*)"[\s\S]*?"\2|"(?:\\.|[^"\\])*")|//[^\n]*|/\*[\s\S]*?\*/'
)


def _compile_non_js_ref_pattern(patterns):
    parts = []
    for raw in patterns:
        if raw == "../gui":
            parts.append(r"(?:\.\./)+gui(?:/|$|(?![A-Za-z0-9_-]))")
        else:
            parts.append(re.escape(raw) + r"(?:/|$|(?![A-Za-z0-9_-]))")
    return re.compile(r"(?:^|(?<![A-Za-z0-9_.-]))(?:" + "|".join(parts) + r")")


def _strip_hash_comment(line, allow_shell_len=False):
    in_single = False
    in_double = False
    escaped = False
    for idx, ch in enumerate(line):
        if escaped:
            escaped = False
            continue
        if ch == "\\" and not in_single:
            escaped = True
            continue
        if ch == "'" and not in_double:
            in_single = not in_single
        elif ch == '"' and not in_single:
            in_double = not in_double
        elif ch == "#" and not in_single and not in_double:
            if allow_shell_len and idx > 0 and line[idx - 1] in ("$", "{"):
                continue
            return line[:idx]
    return line


def _walk_json_strings(value):
    if isinstance(value, str):
        yield value
    elif isinstance(value, list):
        for item in value:
            yield from _walk_json_strings(item)
    elif isinstance(value, dict):
        for key, item in value.items():
            if isinstance(key, str):
                yield key
            yield from _walk_json_strings(item)


def non_js_gui_refs(path, source, patterns):
    regex = _compile_non_js_ref_pattern(patterns)
    suffix = path.suffix.lower()
    if suffix == ".json":
        try:
            parsed = json.loads(source)
        except ValueError:
            parsed = None
        if parsed is not None:
            lines = source.splitlines()
            seen = set()
            for text in _walk_json_strings(parsed):
                for match in regex.finditer(text):
                    token = match.group(0).rstrip("/")
                    line_no = next(
                        (i for i, ln in enumerate(lines, 1) if token in ln),
                        1,
                    )
                    key = (line_no, token)
                    if key not in seen:
                        seen.add(key)
                        yield line_no, token
            return
        for i, line in enumerate(source.splitlines(), 1):
            for match in regex.finditer(line):
                yield i, match.group(0).rstrip("/")
        return
    if suffix == ".rs":
        stripped = RUST_COMMENTS_KEEP_STRINGS.sub(
            lambda m: m.group(1) if m.group(1) is not None else " " + "\n" * m.group(0).count("\n"),
            source,
        )
        for i, line in enumerate(stripped.splitlines(), 1):
            for match in regex.finditer(line):
                yield i, match.group(0).rstrip("/")
        return
    if suffix in (".toml", ".sh"):
        allow_shell_len = suffix == ".sh"
        for i, line in enumerate(source.splitlines(), 1):
            code_line = _strip_hash_comment(line, allow_shell_len=allow_shell_len)
            for match in regex.finditer(code_line):
                yield i, match.group(0).rstrip("/")


def iter_rule_files(root, pattern):
    if pattern.endswith("/**/*"):
        base = root / pattern.removesuffix("/**/*")
        if not base.is_dir():
            return
        for dirpath, dirnames, filenames in os.walk(base):
            dirnames[:] = sorted(d for d in dirnames if d not in SKIP_DIR_NAMES)
            current = Path(dirpath)
            for name in sorted(filenames):
                path = current / name
                if path.is_file():
                    yield path
        return
    for path in sorted(root.glob(pattern)):
        if not path.is_file():
            continue
        if any(part in SKIP_DIR_NAMES for part in path.relative_to(root).parts):
            continue
        yield path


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


def lifecycle_writes(source):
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
            source = path.read_text(errors="replace")
            native = path == root / "clients/gui/app/src/core/native-host-transport.ts"
            for line, name in desktop_streams(source, native):
                yield violation(THIN_SHELL_RULE, path.relative_to(root), line=line, dependency=name)
            for line, call in lifecycle_writes(source):
                yield violation(LIFECYCLE_RULE, path.relative_to(root), line=line, dependency=call)


LOCAL_JS_EXTS = ("", ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs")
JS_TO_TS_EXTS = {".js": (".ts", ".tsx"), ".mjs": (".mts",), ".cjs": (".cts",), ".jsx": (".tsx",)}
# Node 24 完整内置模块根名（涵盖裸名与子路径，如 crypto、fs/promises、stream/web）。
NODE_BUILTINS = frozenset(
    {
        "_http_agent",
        "_http_client",
        "_http_common",
        "_http_incoming",
        "_http_outgoing",
        "_http_server",
        "_stream_duplex",
        "_stream_passthrough",
        "_stream_readable",
        "_stream_transform",
        "_stream_wrap",
        "_stream_writable",
        "_tls_common",
        "_tls_wrap",
        "assert",
        "async_hooks",
        "buffer",
        "child_process",
        "cluster",
        "console",
        "constants",
        "crypto",
        "dgram",
        "diagnostics_channel",
        "dns",
        "domain",
        "events",
        "fs",
        "http",
        "http2",
        "https",
        "inspector",
        "module",
        "net",
        "os",
        "path",
        "perf_hooks",
        "process",
        "punycode",
        "querystring",
        "readline",
        "repl",
        "sea",
        "sqlite",
        "stream",
        "string_decoder",
        "sys",
        "test",
        "timers",
        "tls",
        "trace_events",
        "tty",
        "url",
        "util",
        "v8",
        "vm",
        "wasi",
        "worker_threads",
        "zlib",
    }
)


def resolve_js_rel(root_resolved, path, specifier):
    if not specifier.startswith("."):
        return None
    # 使用词法归约避免跟随 node_modules/.pnpm 符号链接，确保本机与无安装 CI 路径一致。
    rel_dir = path.resolve().relative_to(root_resolved).parent.as_posix()
    norm = posixpath.normpath(posixpath.join(rel_dir, specifier))
    if norm == "." or norm.startswith("../") or norm == "..":
        return None
    return norm


def resolve_local_js_file(root_resolved, path, specifier):
    rel = resolve_js_rel(root_resolved, path, specifier)
    if not rel:
        return None
    base = root_resolved / rel
    ts_subs = tuple(base.with_suffix(ext) for ext in JS_TO_TS_EXTS.get(base.suffix, ()))
    for candidate in (
        base,
        *ts_subs,
        *(base.with_name(base.name + ext) for ext in LOCAL_JS_EXTS[1:]),
        *(base / ("index" + ext) for ext in LOCAL_JS_EXTS[1:]),
    ):
        if candidate.is_file() and candidate.resolve().is_relative_to(root_resolved):
            return candidate.resolve()
    return None


def is_node_builtin(specifier):
    bare = specifier.removeprefix("node:")
    return bare.split("/", 1)[0] in NODE_BUILTINS


def package_matches(specifier, packages):
    return any(
        specifier == pkg
        or specifier.startswith(pkg + "/")
        or (pkg in ("react", "electron", "nsh") and specifier.startswith(pkg + "-"))
        or (pkg == "nsh" and specifier == "areal-nsh-native")
        for pkg in packages
    )


def js_forbidden_globals(source, forbidden):
    if not forbidden:
        return
    tokens = list(js_tokens(source)) + [("", len(source))] * 4
    words = [tok for tok, _ in tokens]
    pairs = _balanced_pairs(words)
    bindings = None
    for i, (token, pos) in enumerate(tokens[:-4]):
        if token == "globalThis":
            k = i + 3 if words[i + 1 : i + 3] == ["?", "."] else i + 1
            if k < len(words) and words[k] == "[" and k in pairs:
                if bindings is None:
                    bindings = _collect_static_bindings(words, pairs)
                bracket = words[k + 1 : pairs[k]]
                key = eval_static_js_str(bracket, bindings)
                if key in forbidden:
                    yield source.count("\n", 0, pos) + 1, key
                elif key is None and not (set(bracket) & forbidden):
                    yield source.count("\n", 0, pos) + 1, "globalThis[<dynamic>]"
            continue
        if token not in forbidden:
            continue
        prev = words[i - 1] if i > 0 else ""
        prev2 = words[i - 2] if i > 1 else ""
        receiver = words[i - 3] if prev == "." and prev2 == "?" and i >= 3 else prev2
        if (
            (prev == "." and receiver != "globalThis")
            or (words[i + 1] == ":" and prev in ("{", ",", ";"))
            or prev in ("type", "interface", "class", "function", "import", "as")
        ):
            continue
        yield source.count("\n", 0, pos) + 1, token


def check_sources(root, rules):
    root_resolved = root.resolve()

    @cache
    def read_text(path):
        return path.read_text(errors="replace")

    @cache
    def read_js(path):
        return list(js_import_entries(read_text(path)))

    def js_rule_hits(rule, relative, path, forbidden_globals):
        unresolved_seen = {}
        allowed_unresolved = rule.get("allowedUnresolvedRuntimeLoads", {}).get(relative, {})
        for line, specifier, type_only in read_js(path):
            if specifier.startswith("<unresolved:"):
                if rule.get("forbidUnresolvedRuntimeLoads"):
                    unresolved_seen[specifier] = unresolved_seen.get(specifier, 0) + 1
                    cfg = allowed_unresolved.get(specifier, 0)
                    max_count = cfg if isinstance(cfg, int) else cfg.get("maxCount", 0)
                    pinned_ok = True
                    if isinstance(cfg, dict):
                        match = re.fullmatch(r"<unresolved:\w+\(([\w$]+)\)>", specifier)
                        vals = _identifier_initializers(read_text(path), match[1]) if match else []
                        if "requireAllInitializers" in cfg:
                            pinned_ok = bool(vals) and all(
                                v in cfg["requireAllInitializers"] for v in vals
                            )
                        if pinned_ok and "allowedStaticInitializers" in cfg:
                            static_vals = [v for v in vals if v is not None]
                            pinned_ok = bool(static_vals) and all(
                                v in cfg["allowedStaticInitializers"] for v in static_vals
                            )
                    if not pinned_ok or unresolved_seen[specifier] > max_count:
                        yield line, specifier
                continue
            if rule.get("runtimeOnly") and type_only:
                continue
            if specifier in rule.get("allowedImports", {}).get(relative, ()):
                continue
            resolved = resolve_js_rel(root_resolved, path, specifier)
            if resolved and (
                resolved in rule.get("allowedResolvedImports", {}).get(relative, ())
                or resolved.startswith(tuple(rule.get("allowedResolvedImportPrefixes", ())))
                or (
                    type_only
                    and resolved.startswith(
                        tuple(rule.get("allowedTypeOnlyResolvedImportPrefixes", ()))
                    )
                )
            ):
                continue
            cands = (specifier, resolved) if resolved else (specifier,)
            if (
                any(p in c for c in cands for p in rule["forbiddenImportSubstrings"])
                or package_matches(specifier, rule.get("forbiddenPackages", ()))
                or (rule.get("forbidNodeBuiltins") and is_node_builtin(specifier))
                or (
                    rule.get("forbidExternalPackages")
                    and not specifier.startswith(".")
                    and specifier not in rule.get("allowedExternalPackages", ())
                )
            ):
                yield line, specifier.strip()
        yield from js_forbidden_globals(read_text(path), forbidden_globals)

    violations = list(lifecycle_violations(root))
    for rule in rules:
        patterns = rule["forbiddenImportSubstrings"]
        forbidden_globals = set(rule.get("forbiddenGlobals", ()))
        scan_extensions = set(rule.get("scanExtensions", ()))
        allowed_non_js = rule.get("allowedNonJsPaths", {})
        owner_root = (root_resolved / rule["owner"]).resolve()
        for pattern in rule["appliesTo"]:
            for path in iter_rule_files(root, pattern):
                relative = path.relative_to(root).as_posix()
                if relative in rule.get("excludedPaths", []) or relative.startswith(
                    tuple(rule.get("excludedPrefixes", []))
                ):
                    continue
                if scan_extensions:
                    if path.suffix.lower() not in scan_extensions or relative in allowed_non_js:
                        continue
                    for line, dep in non_js_gui_refs(path, read_text(path), patterns):
                        violations.append(violation(rule, relative, line=line, dependency=dep))
                    continue
                if path.suffix not in JS_EXTENSIONS | {".rs"}:
                    continue
                if path.suffix == ".rs":
                    for line, specifier in rust_imports(read_text(path), patterns):
                        if any(part in specifier for part in patterns):
                            violations.append(
                                violation(rule, relative, line=line, dependency=specifier.strip())
                            )
                    continue
                for line, dep in js_rule_hits(rule, relative, path, forbidden_globals):
                    violations.append(violation(rule, relative, line=line, dependency=dep))
                if not rule.get("checkTransitiveImports"):
                    continue
                # 追踪跨出 owner 目录的相对导入，阻断经外部模块间接引入的禁用依赖或全局对象。
                visited = {path.resolve()}
                queue = [
                    (line, t)
                    for line, spec, _ in read_js(path)
                    if (t := resolve_local_js_file(root_resolved, path, spec))
                ]
                while queue:
                    origin_line, target = queue.pop(0)
                    if target in visited:
                        continue
                    visited.add(target)
                    target_rel = target.relative_to(root_resolved).as_posix()
                    if not target.is_relative_to(owner_root):
                        for _, dep in js_rule_hits(rule, target_rel, target, forbidden_globals):
                            violations.append(
                                violation(
                                    rule,
                                    relative,
                                    line=origin_line,
                                    dependency=f"{target_rel} -> {dep}",
                                )
                            )
                    for _, next_spec, _ in read_js(target):
                        nxt = resolve_local_js_file(root_resolved, target, next_spec)
                        if nxt and nxt not in visited:
                            queue.append((origin_line, nxt))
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
