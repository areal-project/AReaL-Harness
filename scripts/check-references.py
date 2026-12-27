#!/usr/bin/env python3
"""脚本、清单、CI、文档之间的名字一致性检查。

1. package.json 脚本、Makefile、工作流与测试清单里写到的仓库文件必须存在。
2. 开发与测试文档里用反引号写的仓库路径必须存在。
3. clients/gui/scripts 与 scripts 下的脚本必须有可执行入口：被 package.json、Makefile、工作流、
   vite.config.mts、.githooks、unittest discover 的测试（仅限显式导入/加载，不含临时夹具字面量）
   或另一个有入口的脚本引用。仅在 Markdown 文档或 test-manifest.json 中提及不构成有效入口。
   没有入口的脚本不会被任何人运行，要么登记要么删除。
   存量登记在 scripts/check-references-baseline.json 的 orphanScripts，只减不增。
4. R-SCRIPT-001：scripts/ 与 clients/gui/scripts/ 顶层禁止新增独立 *-smoke.* / *-probe.* /
   *-e2e.* / *-acceptance.* 脚本（即使已登记到 Makefile / package.json / test-manifest.json）。
   存量登记在 scripts/check-references-baseline.json 的 standaloneSmokeAllowlist，只减不增。

    python3 scripts/check-references.py          # 检查
    python3 scripts/check-references.py --write  # 删完孤儿或存量独立脚本后收紧基线
"""

import ast
import fnmatch
import json
from pathlib import Path
import re
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
BASELINE = ROOT / "scripts/check-references-baseline.json"
SCRIPT_DIRS = ("clients/gui/scripts/", "scripts/")
SCRIPT_SUFFIXES = (".mjs", ".cjs", ".js", ".py", ".sh", ".ts", ".mts")
DISCOVERED_PY_TEST_RE = re.compile(r"scripts/(?:tests|launcher-tests)/test_\w+\.py$")
# R-SCRIPT-001：顶层独立 smoke/probe/e2e/acceptance 脚本禁止新增，统一收敛到 suites/。
STANDALONE_SMOKE_RE = re.compile(
    r"^(?:scripts|clients/gui/scripts)/[^/]+-(?:smoke|probe|e2e|acceptance)\.(?:mjs|cjs|js|mts|ts|py)$"
)
# 入口：仅包含真正会执行脚本的入口文件；文档与 test-manifest.json 不构成可执行入口。
ENTRY_GLOBS = (
    "package.json",
    "clients/gui/package.json",
    "clients/gui/*/package.json",
    "services/*/package.json",
    "Makefile",
    ".github/workflows/*.yml",
    "clients/gui/vite.config.mts",
    ".githooks/*",
)
# 仍校验文件存在性的额外清单文件（不赋予可执行入口资格）。
MANIFEST_REF_GLOBS = (
    "packages/*/package.json",
    "clients/gui/packages/*/package.json",
    "clients/gui/scripts/test-manifest.json",
)
# 只检查这些文档里的反引号路径：Agent 按它们找文件，断了就会走错。
DOC_GLOBS = (
    "AGENTS.md",
    "CLAUDE.md",
    "docs/development/README*.md",
    "docs/development/testing*.md",
    "tests/guides/*.md",
    ".agents/skills/*/SKILL.md",
)
PATH_TOKEN = re.compile(
    r"`((?:\.?[\w@.-]+/)+[\w@.*-]+\.(?:mjs|cjs|js|ts|mts|tsx|py|sh|rs|md|json|toml|yml|css))`"
)
FILE_TOKEN = re.compile(
    r"(?<![\w/.-])((?:\.{0,2}/)?(?:[\w@.-]+/)*[\w@.*-]+\.(?:mjs|cjs|js|py|sh|ts|mts|json|toml|yml))\b"
)
PY_IMPORT = re.compile(r"(?m)^\s*(?:from\s+([A-Za-z_][\w.]*)\s+import|import\s+([A-Za-z_][\w.]*))")


def tracked():
    output = subprocess.check_output(
        ["git", "ls-files", "--cached", "--others", "--exclude-standard", "-z"], cwd=ROOT
    ).decode()
    return [path for path in output.split("\0") if path and (ROOT / path).exists()]


def matches(pattern, files, base):
    """把引用解析成仓库路径；支持相对当前文件目录、仓库根和 glob。"""
    candidates = [pattern.lstrip("./")]
    if base:
        candidates.append(str(Path(base, pattern)).replace("\\", "/"))
        resolved = (ROOT / base / pattern).resolve()
        root_resolved = ROOT.resolve()
        candidates.append(
            str(resolved.relative_to(root_resolved))
            if resolved.is_relative_to(root_resolved)
            else pattern
        )
    found = set()
    for candidate in candidates:
        candidate = str(Path(candidate)).replace("\\", "/")
        if any(ch in candidate for ch in "*?["):
            found.update(path for path in files if fnmatch.fnmatch(path, candidate))
        elif candidate in files:
            found.add(candidate)
    return found


def _python_imports(text, base, files):
    result = set()
    for match in PY_IMPORT.finditer(text):
        module = match.group(1) or match.group(2)
        rel = module.replace(".", "/")
        for candidate in (f"{base}/{rel}.py", f"scripts/{rel}.py", f"{rel}.py"):
            if candidate in files:
                result.add(candidate)
    return result


def _is_repo_anchor(node):
    """识别锚定仓库根或 __file__ 所在脚本目录的 AST 路径表达式（排除临时目录夹具变量）。"""
    if isinstance(node, ast.Name) and node.id in {"ROOT", "SCRIPTS"}:
        return True
    if isinstance(node, ast.Attribute) and node.attr == "parent":
        return _is_repo_anchor(node.value)
    if (
        isinstance(node, ast.Subscript)
        and isinstance(node.value, ast.Attribute)
        and node.value.attr == "parents"
    ):
        return _is_repo_anchor(node.value.value)
    if isinstance(node, ast.Call):
        if (
            isinstance(node.func, ast.Name)
            and node.func.id == "Path"
            and len(node.args) == 1
            and isinstance(node.args[0], ast.Name)
            and node.args[0].id == "__file__"
        ):
            return True
        if isinstance(node.func, ast.Attribute) and node.func.attr == "resolve":
            return _is_repo_anchor(node.func.value)
    return False


def python_test_references(path, files):
    """通过 ast.parse 提取 Python 测试中的真实导入、load() 与仓库锚定脚本路径，忽略临时夹具字符串。"""
    text = (ROOT / path).read_text(errors="replace")
    base = str(Path(path).parent)
    try:
        tree = ast.parse(text, filename=path)
    except SyntaxError:
        return set()
    result = set()

    def add_script(token):
        token = token.lstrip("./")
        for candidate in (token, f"{base}/{token}", f"scripts/{token}"):
            normalized = str(Path(candidate)).replace("\\", "/")
            if normalized in files and normalized.endswith(SCRIPT_SUFFIXES):
                result.add(normalized)

    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                add_script(alias.name.replace(".", "/") + ".py")
        elif isinstance(node, ast.ImportFrom):
            rel = node.module.replace(".", "/") if node.module else ""
            if rel:
                add_script(f"{rel}.py")
            for alias in node.names:
                if alias.name == "*":
                    continue
                target = f"{rel}/{alias.name}.py" if rel else f"{alias.name}.py"
                add_script(target)
        elif isinstance(node, ast.Call):
            func_name = (
                node.func.id
                if isinstance(node.func, ast.Name)
                else node.func.attr
                if isinstance(node.func, ast.Attribute)
                else None
            )
            if func_name == "load":
                for arg in node.args:
                    if isinstance(arg, ast.Constant) and isinstance(arg.value, str):
                        val = arg.value
                        add_script(val if val.endswith(".py") else f"{val}.py")
        elif isinstance(node, ast.BinOp) and isinstance(node.op, ast.Div):
            if (
                _is_repo_anchor(node.left)
                and isinstance(node.right, ast.Constant)
                and isinstance(node.right.value, str)
            ):
                add_script(node.right.value)
    return result


def references(path, files):
    if DISCOVERED_PY_TEST_RE.match(path):
        return python_test_references(path, files)
    text = (ROOT / path).read_text(errors="replace")
    base = str(Path(path).parent)
    result = set()
    tokens = set()
    for line in text.splitlines():
        for token in FILE_TOKEN.findall(line):
            # glob 只有交给测试运行器时才算入口；格式化命令里的 glob 不算。
            if any(ch in token for ch in "*?[") and "--test" not in line:
                continue
            tokens.add(token)
    for token in tokens:
        result |= matches(token, files, base)
        # package.json 的命令在包目录下运行；工作流和 Makefile 也常写 --dir 后的相对路径。
        for prefix in ("clients/gui/", "clients/gui/app/"):
            result |= matches(prefix + token.lstrip("./"), files, None)
    if path.endswith(".py"):
        result |= _python_imports(text, base, files)
    return result


def missing_entry_references(files):
    """入口文件里像仓库路径的字符串找不到对应文件，就是断头引用。

    命令可能在任意包目录下运行，所以只要有文件以这个路径结尾就算存在；构建产物不检查。
    """
    problems = []
    suffixes = {"/" + path for path in files} | set(files)
    pattern = re.compile(
        r"(?<![\w$/.{-])((?:scripts|clients|core|services|tests|runtime)/[\w@./-]+\.(?:mjs|cjs|js|py|sh|mts|json))\b"
    )
    for glob in list(ENTRY_GLOBS) + list(MANIFEST_REF_GLOBS):
        for path in sorted(p for p in files if fnmatch.fnmatch(p, glob)):
            text = (ROOT / path).read_text(errors="replace")
            for token in sorted(set(pattern.findall(text))):
                if re.search(r"/(dist|build|target|node_modules)/", "/" + token):
                    continue
                if not any(
                    candidate.endswith("/" + token) or candidate == token for candidate in suffixes
                ):
                    problems.append(f"{path}: 引用的文件不存在：{token}")
    return problems


def missing_doc_paths(files):
    """文档按所在包写相对路径很常见，所以有文件以它结尾、或磁盘上有这个生成文件，就算存在。"""
    problems = []
    suffixes = {"/" + path for path in files} | set(files)
    for glob in DOC_GLOBS:
        for path in sorted(p for p in files if fnmatch.fnmatch(p, glob)):
            text = (ROOT / path).read_text(errors="replace")
            for token in sorted(set(PATH_TOKEN.findall(text))):
                if (
                    token.startswith(("http", "~", "/", ".", "target/"))
                    or "<" in token
                    or "*" in token
                ):
                    continue
                if re.search(r"(^|/)(dist|build|node_modules)/", token):
                    continue
                if (ROOT / token).exists() or (ROOT / path).parent.joinpath(token).exists():
                    continue
                if not any(
                    candidate.endswith("/" + token) or candidate == token for candidate in suffixes
                ) and not ignored(token):
                    problems.append(f"{path}: 反引号路径不存在：{token}")
    return problems


def ignored(path):
    """.gitignore 里的生成物在干净检出上不存在，文档引用它不算断链。"""
    return (
        subprocess.run(
            ["git", "check-ignore", "-q", "--no-index", path], cwd=ROOT, check=False
        ).returncode
        == 0
    )


def orphan_scripts(files):
    scripts = [
        path
        for path in files
        if path.startswith(SCRIPT_DIRS)
        and path.endswith(SCRIPT_SUFFIXES)
        and "/fixtures/" not in path  # 夹具是数据，由测试按目录读取
    ]
    # Python 测试按目录发现：unittest discover 的目录下 test_*.py 本身即入口，其显式导入/加载的脚本同样可达。
    discovered = {path for path in scripts if DISCOVERED_PY_TEST_RE.match(path)}
    reachable, frontier = set(), set(discovered)
    for glob in ENTRY_GLOBS:
        for path in [p for p in files if fnmatch.fnmatch(p, glob)]:
            frontier |= references(path, files)
    while frontier:
        path = frontier.pop()
        if path in reachable or not (ROOT / path).is_file():
            continue
        reachable.add(path)
        if path.endswith(SCRIPT_SUFFIXES):
            frontier |= references(path, files) - reachable
    return sorted(set(scripts) - reachable)


def standalone_smoke_scripts(files):
    """列出 scripts/ 与 clients/gui/scripts/ 顶层所有独立 smoke/probe/e2e/acceptance 脚本。"""
    return sorted(path for path in files if STANDALONE_SMOKE_RE.match(path))


def check_standalone_smoke_scripts(files, allowed):
    """R-SCRIPT-001：禁止新增顶层独立 smoke/probe/e2e/acceptance 脚本，存量白名单只减不增。"""
    current = standalone_smoke_scripts(files)
    allowed_set = set(allowed)
    problems = [
        f"{path}: 禁止新增独立 smoke/probe/e2e/acceptance 脚本（R-SCRIPT-001）；"
        "请作为用例并入 suites/<domain>.suite.*"
        for path in current
        if path not in allowed_set
    ]
    stale = sorted(allowed_set - set(current))
    if stale:
        problems.append(
            "存量 standaloneSmokeAllowlist 里的这些脚本已删除，请运行 --write 收紧："
            + "、".join(stale)
        )
    return problems


def main():
    files = set(tracked())
    problems = missing_entry_references(files) + missing_doc_paths(files)
    orphans = orphan_scripts(files)
    standalone = standalone_smoke_scripts(files)
    if "--write" in sys.argv:
        existing_baseline = json.loads(BASELINE.read_text()) if BASELINE.exists() else {}
        if "standaloneSmokeAllowlist" in existing_baseline:
            existing_standalone = set(existing_baseline["standaloneSmokeAllowlist"])
            added_standalone = sorted(set(standalone) - existing_standalone)
            if added_standalone:
                for path in added_standalone:
                    print(
                        f"{path}: 禁止通过 --write 将新增独立 smoke/probe/e2e/acceptance 脚本加入 "
                        "standaloneSmokeAllowlist（R-SCRIPT-001）；请作为用例并入 suites/<domain>.suite.*"
                    )
                return 1
            next_standalone = sorted(existing_standalone & set(standalone))
        else:
            next_standalone = standalone
        BASELINE.write_text(
            json.dumps(
                {"orphanScripts": orphans, "standaloneSmokeAllowlist": next_standalone},
                ensure_ascii=False,
                indent=2,
            )
            + "\n"
        )
        print(f"已记录 {len(orphans)} 个无入口脚本、{len(next_standalone)} 个存量独立冒烟/探针脚本")
        return 0
    baseline = json.loads(BASELINE.read_text()) if BASELINE.exists() else {}
    allowed = set(baseline.get("orphanScripts", []))
    allowed_standalone = set(baseline.get("standaloneSmokeAllowlist", []))
    for path in orphans:
        if path not in allowed:
            problems.append(
                f"{path}: 没有任何入口运行它；登记到 package.json/测试清单/Makefile，或删除"
            )
    stale = sorted(allowed - set(orphans))
    if stale:
        problems.append(
            "存量里的这些脚本已删除或已有入口，请运行 --write 收紧：" + "、".join(stale)
        )
    problems.extend(check_standalone_smoke_scripts(files, allowed_standalone))
    for problem in problems:
        print(problem)
    print(
        f"一致性检查：{len(problems)} 个问题；存量无入口脚本 {len(allowed & set(orphans))} 个；"
        f"存量独立冒烟/探针脚本 {len(allowed_standalone & set(standalone))} 个"
    )
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
