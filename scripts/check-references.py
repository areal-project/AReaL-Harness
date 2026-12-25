#!/usr/bin/env python3
"""脚本、清单、CI、文档之间的名字一致性检查。

1. package.json 脚本、Makefile、工作流与测试清单里写到的仓库文件必须存在。
2. 开发与测试文档里用反引号写的仓库路径必须存在。
3. clients/gui/scripts 与 scripts 下的脚本必须有可执行入口：被 package.json、Makefile、工作流、
   vite.config.mts、.githooks、unittest discover 的测试或另一个有入口的脚本引用。
   仅在 Markdown 文档或 test-manifest.json 中提及不构成有效入口。
   没有入口的脚本不会被任何人运行，要么登记要么删除。
   存量登记在 scripts/check-references-baseline.json，只减不增。

    python3 scripts/check-references.py          # 检查
    python3 scripts/check-references.py --write  # 删完孤儿脚本后收紧存量
"""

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
PY_IMPORT = re.compile(r"(?m)^\s*(?:from\s+([A-Za-z_]\w*)\s+import|import\s+([A-Za-z_]\w*))")
PY_LOAD_CALL = re.compile(r'\bload\(\s*["\']([\w-]+)["\']\s*\)')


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


def references(path, files):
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
    prefixes = ("clients/gui/", "clients/gui/app/")
    if path.startswith("scripts/tests/"):
        prefixes = prefixes + ("scripts/",)
    for token in tokens:
        result |= matches(token, files, base)
        # package.json 的命令在包目录下运行；工作流和 Makefile 也常写 --dir 后的相对路径。
        for prefix in prefixes:
            result |= matches(prefix + token.lstrip("./"), files, None)
    if path.endswith(".py"):
        for match in PY_IMPORT.finditer(text):
            module = match.group(1) or match.group(2)
            for candidate in (f"{base}/{module}.py", f"scripts/{module}.py"):
                if candidate in files:
                    result.add(candidate)
        if path.startswith(("scripts/tests/", "scripts/launcher-tests/")):
            for match in PY_LOAD_CALL.finditer(text):
                candidate = f"scripts/{match.group(1)}.py"
                if candidate in files:
                    result.add(candidate)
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
    # Python 测试按目录发现：unittest discover 的目录下 test_*.py 本身即入口，其导入的脚本同样可达。
    discovered = {
        path for path in scripts if re.match(r"scripts/(tests|launcher-tests)/test_\w+\.py$", path)
    }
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


def main():
    files = set(tracked())
    problems = missing_entry_references(files) + missing_doc_paths(files)
    orphans = orphan_scripts(files)
    if "--write" in sys.argv:
        BASELINE.write_text(
            json.dumps({"orphanScripts": orphans}, ensure_ascii=False, indent=2) + "\n"
        )
        print(f"已记录 {len(orphans)} 个无入口脚本")
        return 0
    allowed = set(json.loads(BASELINE.read_text())["orphanScripts"]) if BASELINE.exists() else set()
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
    for problem in problems:
        print(problem)
    print(f"一致性检查：{len(problems)} 个问题；存量无入口脚本 {len(allowed & set(orphans))} 个")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
