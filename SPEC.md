# ✦ SPEC — Neon Optimize (`neon-optimize`)

## 1. One-Line Hook
An interactive, repo-aware **Optimization Interviewer + Deterministic Benchmark Loop Harness** that turns vague *"make it faster/smaller/cheaper"* asks into a disciplined `baseline -> edit -> test -> re-measure -> keep/revert` workflow for **Gemini 4 Neon** (solo, `/goal`, or `/swarm`).

## 2. Release Target
- **Queue:** Banked Buffer (`registry/days.json` -> `drops[]`, `day: null`, ready to assign to any day or share directly with customers).
- **Category:** `factory-organ` (compounding infrastructure reusable on any codebase).

## 3. Architecture & Boundaries
Zero external npm dependencies (Node.js >= 18 built-ins only):
- `plugin.json` & `.agents/skills.json` — zero-duplication native Antigravity plugin & Agent Skills discovery.
- `skills/optimize-app/SKILL.md` — 4-phase interactive protocol:
  1. **Silent Repo Recon** via `detect-stack.mjs` (git state, languages, frameworks, package manager, existing build/test/bench scripts, installed CLI benchmark tools).
  2. **Adaptive Customer Interview** (4–6 tailored questions locking target, exact benchmark command, regression/visual gate, hard boundaries, stop condition, and execution mode).
  3. **Deterministic Harness & Baseline Lock** via `bench-runner.mjs` (runs regression gate first, executes warmup + N measured runs, computes median/p95/stdev/CV%, rejects noisy or broken baselines, writes `.neon-optimize/REPORT.md`).
  4. **Execution Mode Handoff** — run immediately on a `perf/*` branch, emit a copy-paste `/goal` deep-loop prompt, or emit a `/swarm` parallel hypothesis-racing prompt with sequential merge verification.
- `skills/optimize-app/scripts/detect-stack.mjs` — read-only repo inspector emitting structured JSON.
- `skills/optimize-app/scripts/bench-runner.mjs` — deterministic benchmark evaluator supporting `wall-ms`, `regex:<pat>`, `json:<dot.path>`, `bytes:<path>`, and `gzip-bytes:<path>` with noise-floor guarding, test gating, `--auto-revert`, JSONL ledger, Markdown reporting (`REPORT.md`), and self-contained offline visual HTML reporting (`REPORT.html` with inline SVG trajectory chart & before/after bar).
- `skills/optimize-app/references/targets-playbook.md` — target-specific benchmark recipes & high-leverage optimization moves (`latency`, `throughput`, `build-time`, `bundle-size`, `cost`, `core-web-vitals`, `memory`).
- `skills/optimize-app/references/execution-modes.md` — canonical prompt templates for Solo, `/goal`, and `/swarm`.
- `skills/setup-optimize/SKILL.md` — fork-ready customization interviewer for teams.

## 4. Verification Gate
1. `node ../neon-christmas/scripts/validate-plugin.mjs .` passes with zero errors.
2. End-to-end test of `detect-stack.mjs` on real workspace repos.
3. End-to-end test of `bench-runner.mjs` (`init`, `baseline`, `eval` KEEP path, `eval` REVERT-on-regression path, `eval` REVERT-on-test-fail path with `--auto-revert`, `status`, and generated `REPORT.md`) in an isolated temp git repo.
