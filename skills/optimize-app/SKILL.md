---
name: optimize-app
description: >-
  Interview-driven application optimization architect and deterministic benchmark loop controller.
  Use whenever a user asks to optimize an app, repository, or system for latency, throughput,
  build time, bundle size, Core Web Vitals, memory, or cost — or wants to be interviewed to set up
  a measurable Gemini 4 Neon optimization loop (solo, with /goal, or with /swarm). Automatically
  inspects the repo, asks crisp clarifying questions, locks exact benchmark & regression commands,
  records a multi-run baseline, enforces strict keep-or-revert gating, and generates a self-contained
  HTML improvement report (REPORT.html) with before/after charts and experiment ledger.
---

# `optimize-app` — Guided App Optimization Interviewer & Benchmark Loop

Turn a vague *"make my app faster / smaller / cheaper"* request into a disciplined, measurable optimization loop with zero guesswork and zero regressions.

Every optimization loop follows one non-negotiable rule:

> **Measure baseline first -> make ONE focused change -> run regression tests -> re-measure -> KEEP only real gains above noise, REVERT everything else.**

---

## Phase 1: Target Resolution & Silent Repo Recon

Before asking the customer any questions, inspect the codebase so your interview feels sharp and grounded:

1. **Resolve the target repository:**
   - If the user is already inside the project workspace, use `.`.
   - If the user provided a **GitHub URL** (e.g., `https://github.com/org/repo`) and it is not checked out locally, ask whether to clone it into a local working directory (e.g. `./<repo-name>`) or inspect an existing local path.
2. **Run automatic stack recon** using the bundled zero-dependency detector:
   ```bash
   node <skill-dir>/scripts/detect-stack.mjs <target-repo-dir>
   ```
   *(Replace `<skill-dir>` with the directory containing this `SKILL.md`.)*
3. **Read the JSON output** to capture:
   - `git` status (branch, clean/dirty working tree — warn if dirty before starting edits)
   - `ecosystems`, `frameworks`, `packageManager`, `isWebApp`
   - `detectedCommands` (`build`, `test`, `typecheck`, `lint`, `bench`)
   - `availableTools` (`hyperfine`, `autocannon`, `lighthouse`, `curl`, `docker`, etc.)
   - `suggestedBenchmarks` tailored to this exact repo

---

## Phase 2: The Customer Interview (4–6 Crisp Questions)

Present a brief 2–3 line summary of what you detected (stack, test command, build command), then interview the customer using `ask_question` (when available) or a single concise numbered list. **Tailor the options to what `detect-stack.mjs` found** — never ask generic questions you already know the answer to.

### Interview Questions

1. **Primary Optimization Target** *(single-select)*
   - `Latency` — API / SSR / DB query / CLI response time (p50 & p95)
   - `Throughput` — requests/sec, jobs/sec, batch processing rate
   - `Build / CI Time` — local build, test suite, or Docker image build speed
   - `Bundle / Artifact Size` — JS/CSS gzipped bundle, Docker image, or binary size
   - `Network / Wire Bytes` — total bytes sent & received over the wire (API payloads, assets, compression, polling)
   - `Cost` — LLM token spend, cloud compute/memory, DB reads/egress
   - `Core Web Vitals / UI Perf` — LCP, INP, CLS, TTFB, frame rate
   - `Memory / CPU Footprint` — peak RSS, heap growth, cold-start memory
   *(Or any custom measurable metric the user specifies.)*

2. **Exact Benchmark Command** *(pre-filled from recon!)*
   - Option 1 (`(Recommended)`): The best auto-detected command from `suggestedBenchmarks[<target>]` (e.g., `npm run build` with `gzip-bytes:.next/static`, or `go test -bench=. ./...`).
   - Option 2: Scaffold a deterministic micro-benchmark script in `.neon-optimize/bench.mjs` tailored to their hottest route/function/query.
   - Option 3: Custom command provided by the user.
   *(If you need target-specific benchmark patterns or measurement-hygiene rules, read [references/targets-playbook.md](./references/targets-playbook.md).)*

3. **Regression Gate (Zero Functional or Visual Regressions)** *(pre-filled from recon!)*
   - Option 1 (`(Recommended)`): Detected `recommendedTestGate` (e.g., `npm test && npx tsc --noEmit`).
   - Option 2: For web/UI apps (`isWebApp: true`), combine `recommendedTestGate` + **visual regression check** (Playwright screenshots or browser before/after comparison).
   - Option 3: Custom test/smoke command (or scaffold a minimal smoke check if no tests exist yet — **strongly discourage running an optimization loop with zero correctness checks**).

4. **Hard Boundaries, Goal Target & Delivery Style** *(short confirmation)*
   - What is strictly **off-limits**? (e.g., no breaking API/schema changes, no new paid infrastructure, preserve exact visual appearance, keep edits scoped to specific folders)
   - Optional numeric stop target (e.g., *"Aim for 50% reduction"* -> wired as `--goal-pct 50` in the harness)
   - **How should verified wins be delivered?**
     - `Local commits on one branch` (`perf/<target>-<YYYYMMDD>`)
     - `Make PRs as you go` (open a clean, reviewable PR via `gh pr create` for each verified `KEEP` or wave winner with the metric delta)
     - `Single summary PR at the end`

5. **Execution Strategy — How should Gemini 4 Neon drive the loop?**
   - `(Recommended) Run the optimization loop right now` on a fresh git branch (`perf/<target>-<YYYYMMDD>`).
   - `Generate a /goal prompt` — deep, unattended solo loop iterating until the target is met.
   - `Generate a /goal + /swarm prompt` — **Goal-Driven Swarm**: let the model dynamically decompose the codebase into parallel worker tracks in isolated `workspace: "share"` worktrees, verify winners sequentially, optionally open PRs as it goes, and keep iterating waves until the goal is reached.
   - `Generate a /swarm prompt` — single-pass parallel hypothesis race.
   - `Prompt & harness only` — lock baseline and hand over the exact prompt without making edits yet.

---

## Phase 3: Lock the Harness & Record Baseline

Once the user answers the interview:

1. **Protect their current work (if running edits now):**
   - If the repo is a git repo with uncommitted changes, warn the user and ask whether to stash/commit or create a clean branch (`git checkout -b perf/<target>-<date>`).
2. **If a custom micro-benchmark was chosen**, write it under `.neon-optimize/bench.mjs` (or `.py` / `.sh`), run it once to verify it prints a clean, repeatable number, and confirm low variance.
3. **Initialize the deterministic harness:**
   ```bash
   node <skill-dir>/scripts/bench-runner.mjs init \
     --cwd "<target-repo-dir>" \
     --target "<target>" \
     --bench "<exact benchmark command>" \
     --test "<exact test command>" \
     --metric "<wall-ms | regex:... | json:... | bytes:... | gzip-bytes:...>" \
     --direction "<lower | higher>" \
     --unit "<ms | req/s | bytes (gzip) | tokens | ...>" \
     --warmup 1 \
     --runs 5 \
     --min-gain 2.0 \
     --goal-pct "<optional target %, e.g. 50>"
   ```
   *(Adjust `--runs` to `3` for slow builds > 15s, or `5`–`7` for fast benchmarks < 2s. `.neon-optimize/` is added to `.git/info/exclude` automatically so the repo stays clean.)*
4. **Record the verified baseline BEFORE changing a single line of application code:**
   ```bash
   node <skill-dir>/scripts/bench-runner.mjs baseline --cwd "<target-repo-dir>"
   ```
   - If the baseline test gate fails, **STOP** and report the failure. Never optimize on top of failing tests.
   - If benchmark noise (`cvPct`) exceeds **5%**, warn the user and tighten the benchmark (increase `--runs`, fix fixtures, eliminate external network calls, or isolate CPU) before iterating.
5. **Present the Locked Optimization Brief** to the user:
   - Exact baseline median, p95, and noise (`CV%`).
   - The canonical filled-in prompt (see [references/execution-modes.md](./references/execution-modes.md)) ready for plain chat, `/goal`, or `/swarm`.

---

## Phase 4: Execute Chosen Mode

Read [references/execution-modes.md](./references/execution-modes.md) for the exact templates and rules for each mode:

### Mode A: Run Now (Disciplined Solo Loop)
1. **Profile before guessing:** Read the hot path, profiler output, bundle stats, or query plan first. List 3–5 concrete, ranked hypotheses (highest expected impact / lowest risk first).
2. **One hypothesis per iteration:**
   - Implement **one** focused optimization.
   - Run the deterministic evaluator:
     ```bash
     node <skill-dir>/scripts/bench-runner.mjs eval \
       --cwd "<target-repo-dir>" \
       --hypothesis "<concise description of this exact change>" \
       --auto-revert
     ```
   - For web/UI apps with visual guardrails enabled, also inspect before/after UI state (or run visual regression tests) before keeping any DOM/CSS/rendering change.
   - **If `KEEP`:** Commit the isolated change (`git add -A && git commit -m "perf(<target>): <hypothesis>"`) so the next iteration builds on a clean checkpoint.
   - **If `REVERT`:** Confirm working tree is cleanly reverted (already handled by `--auto-revert`), note *why* it didn't move the needle, and move to the next hypothesis.
3. **Stop cleanly** when the target goal is met, the iteration budget is reached, or diminishing returns (< `minGainPct`) occur across 2 consecutive strong hypotheses.
4. **Deliver the Final Visual HTML & Markdown Report:**
   - Run `node <skill-dir>/scripts/bench-runner.mjs report --cwd "<target-repo-dir>"` (also auto-updated on every `baseline` and `eval`) to finalize the self-contained **`.neon-optimize/REPORT.html`** (before/after comparison bar, inline SVG trajectory chart, KPI summary, full experiment ledger, and reproducible commands) alongside **`.neon-optimize/REPORT.md`**.
   - Summarize total gain (baseline → final best), provide clickable links to both `.neon-optimize/REPORT.html` and `.neon-optimize/REPORT.md`, list every kept commit and every reverted dead-end (so the customer's team doesn't waste time retrying them), and optionally offer to export a copy to a custom path (`--out optimization-report.html`) to share with stakeholders.

### Mode B: `/goal` Handoff (Deep Autonomous Loop)
Output a crisp, ready-to-paste **`/goal` prompt** embedding the exact `bench-runner.mjs` commands, baseline numbers, target boundaries, and stop criteria from [references/execution-modes.md](./references/execution-modes.md), and instruct the user to trigger `/goal` with it.

### Mode C: `/swarm` or `/goal` + `/swarm` Handoff (Model-Driven Parallel Strategy)
Output a concise, high-agency prompt from [references/execution-modes.md](./references/execution-modes.md) that locks only the **goal, baseline, benchmark/test contract, PR delivery cadence, and sequential benchmark rule** — letting **Gemini 4 Neon** do the heavy lifting to profile the app, invent the highest-leverage strategies, and dynamically assign non-overlapping tracks to swarm workers in isolated `workspace: "share"` worktrees.

---

## Anti-Patterns to Enforce Strictly

- **Never bundle 4 changes into one benchmark run** — if the metric improves by 5%, you won't know if one change gave +15% and another hurt -10%.
- **Never claim a win from a single noisy run** — always use multi-run median + noise guard (`bench-runner.mjs`).
- **Never cheat the benchmark** — no disabling real work, deleting tests, skipping validation, hardcoding benchmark inputs, or lowering output quality/visual fidelity.
- **Never skip the regression gate** — a 50% faster app that breaks auth or shifts layouts is a `REVERT`.
