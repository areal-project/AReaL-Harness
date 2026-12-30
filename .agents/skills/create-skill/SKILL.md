---
name: create-skill
description: "Discipline for adding or editing skills: encode mechanical rules in code first, keep SKILL.md <= 3 KB with single-source ownership, and gate changes with Blind A/B Eval."
---

# Create & Evolve Skills

## 1. Encode-in-Code-First Gate

- Never write skill prose for anything a linter, type checker, schema check, static test, or CLI `--help` can enforce.
- Before adding a rule to a skill, ask: *Can a script in `scripts/`, a Rust/TS lint, or a unit test catch this deterministically?* If yes, put it in code and do not repeat it in Markdown.
- Executable scripts belong in `scripts/` (with CI tests and `--help`), never inside `.agents/skills/`.

## 2. Size Budget & Single Source of Truth

- Keep every `SKILL.md` **<= 3 KB** (target 1.5–2.5 KB) with valid YAML frontmatter (`name`, `description`).
- Retain only **irreducible durable judgment**: trade-offs, diagnostic method, and risk boundaries that cannot be statically checked.
- Never duplicate CLI flags, command manuals, or rules already owned by `AGENTS.md`, `REVIEW.md`, `DESIGN.md`, or script `--help`—link to the single source of truth instead.
- Public hygiene: tracked skills must contain zero local machine paths, private tool names, or model version slugs.

## 3. Mandatory Blind A/B Eval Gate

- Every new skill or meaningful edit must be validated by a **Blind A/B Eval** on held-out, realistic repository tasks before being kept:
  - Condition A (baseline without change) vs Condition B (with change) on identical isolated snapshots.
  - Judge outputs blindly (swapped order, no condition labels, no solution leakage).
  - **Auto-discard** any skill addition or edit that shows regression or zero net gain over baseline.
- Prefer pruning or sharpening existing skills over adding a new skill directory.
