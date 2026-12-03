# Execution Modes & Kickoff Prompt Templates

After completing Phase 2 (Customer Interview) and Phase 3 (Baseline Lock), use the appropriate template below based on the user's chosen execution mode.

---

## 1. Canonical Prompt Template (Solo / Plain Chat)

Always show the customer the exact filled-in version of the canonical optimization loop prompt so they can inspect, share, or reuse it anytime:

```text
Optimize <TARGET> for <REPO_OR_SYSTEM>.

Run `<EXACT_BENCHMARK_COMMAND>` before making changes and record the baseline (baseline recorded: <BASELINE_MEDIAN> <UNIT>, p95 <BASELINE_P95> <UNIT>, CV <BASELINE_CV>%). Run it again after every change via:
`node <SKILL_DIR>/scripts/bench-runner.mjs eval --cwd "<REPO_DIR>" --hypothesis "<change>" --auto-revert`

Only keep changes that measurably improve the metric (>= <MIN_GAIN_PCT>% above noise) and pass `<EXACT_TEST_COMMAND>` with zero visual or functional regressions.

Hard boundaries:
- <BOUNDARY_1>
- <BOUNDARY_2>
- One focused hypothesis per iteration; commit every KEEP and immediately revert every REVERT.
```

---

## 2. `/goal` Mode Prompt (Deep Autonomous Optimization Loop)

Best for: multi-iteration or overnight optimization runs with **Gemini 4 Neon** where you want the agent to keep iterating methodically until the stop bar or iteration budget is hit.

Tell the user they can paste this directly with `/goal`:

```text
/goal Optimize <TARGET> for <REPO_OR_SYSTEM> until <STOP_CONDITION_OR_MAX_ITERATIONS>.

Setup (already verified):
- Working directory / branch: `<REPO_DIR>` on branch `<PERF_BRANCH>`
- Baseline: <BASELINE_MEDIAN> <UNIT> (p95: <BASELINE_P95> <UNIT>, CV: <BASELINE_CV>%)
- Benchmark command: `<EXACT_BENCHMARK_COMMAND>`
- Regression gate: `<EXACT_TEST_COMMAND>`
- Visual check: <VISUAL_CHECK_OR_NONE>
- Harness command (always use this to score each change):
  `node <SKILL_DIR>/scripts/bench-runner.mjs eval --cwd "<REPO_DIR>" --hypothesis "<one-line summary>" --auto-revert`

Loop Protocol:
1. Run `node <SKILL_DIR>/scripts/bench-runner.mjs status --cwd "<REPO_DIR>"` to review current best and previously tried hypotheses.
2. Profile / inspect the real bottleneck before editing — never guess blindly.
3. Make ONE focused, clean optimization per iteration. Never bundle unrelated changes.
4. Run `bench-runner.mjs eval --hypothesis "..." --auto-revert` (plus visual regression check if enabled).
5. If verdict is `KEEP`: commit cleanly (`git add -A && git commit -m "perf(<TARGET>): <summary>"`) and continue to the next highest-leverage hypothesis.
6. If verdict is `REVERT`: verify `git status` is clean, log why the hypothesis failed, and move to a different angle.
7. Stop when `<STOP_CONDITION>` is reached or after 2 consecutive strong hypotheses fail to beat the best metric by >= <MIN_GAIN_PCT>%.

Hard boundaries:
- <BOUNDARY_1>
- <BOUNDARY_2>
- Never disable tests, lower quality/accuracy, hardcode benchmark inputs, or break public APIs.

Final Deliverable:
Run `node <SKILL_DIR>/scripts/bench-runner.mjs report --cwd "<REPO_DIR>"` to finalize the self-contained visual HTML report (`.neon-optimize/REPORT.html`) and Markdown summary (`.neon-optimize/REPORT.md`). Summarize baseline -> final best metric (% gain), list every kept commit with its individual gain, list reverted hypotheses, and link both `.neon-optimize/REPORT.html` and `.neon-optimize/REPORT.md`.
```

---

## 3. `/swarm` Mode Prompt (Parallel Hypothesis Racing)

Best for: complex apps where 3–4 independent optimization angles can be explored simultaneously in isolated working copies (`workspace: "share"`), then sequentially merged and re-benchmarked so only verified non-conflicting wins land.

> **Important Benchmark Isolation Rule for `/swarm`:** Never run CPU/IO-sensitive benchmarks concurrently on the same machine while other workers are compiling or stress-testing — CPU contention invalidates wall-clock numbers! Have workers develop & unit-test their hypotheses in parallel, then run final benchmark scoring **sequentially** on the coordinator (or one worker at a time) against the locked baseline.

Tell the user they can paste this directly with `/swarm`:

```text
/swarm Optimize <TARGET> for <REPO_OR_SYSTEM> by racing 3–4 independent optimization hypotheses in isolated workspaces and merging only verified wins.

Locked Baseline & Contract:
- Repo: `<REPO_DIR>` (branch `<PERF_BRANCH>`)
- Baseline: <BASELINE_MEDIAN> <UNIT> (p95: <BASELINE_P95> <UNIT>)
- Benchmark command: `<EXACT_BENCHMARK_COMMAND>`
- Regression gate: `<EXACT_TEST_COMMAND>`
- Harness: `node <SKILL_DIR>/scripts/bench-runner.mjs`
- Hard boundaries: <BOUNDARIES>

Swarm Roster & Ownership:
1. `profiler` (workspace: `inherit`, read-only): Inspects the codebase & profiles the hot path first, then posts the top 3 non-overlapping bottleneck areas on the board so workers don't collide on the same files.
2. `opt-track-1` (workspace: `share`): Implements Optimization Track 1 (e.g., <TRACK_1_EXAMPLE: hot-path algorithm / query / waterfall elimination>), verifies `<EXACT_TEST_COMMAND>` passes, and reports its branch/diff.
3. `opt-track-2` (workspace: `share`): Implements Optimization Track 2 (e.g., <TRACK_2_EXAMPLE: caching / concurrency / lazy-loading / bundle splitting>), verifies `<EXACT_TEST_COMMAND>` passes, and reports its branch/diff.
4. `opt-track-3` (workspace: `share`): Implements Optimization Track 3 (e.g., <TRACK_3_EXAMPLE: dependency trimming / build config / serialization / token reduction>), verifies `<EXACT_TEST_COMMAND>` passes, and reports its branch/diff.

Sequential Verification & Merge Gate (Coordinator):
- Do NOT run CPU-sensitive benchmarks simultaneously across workers.
- Once tracks pass `<EXACT_TEST_COMMAND>`, cherry-pick/merge ONE track at a time into `<PERF_BRANCH>` and run:
  `node <SKILL_DIR>/scripts/bench-runner.mjs eval --cwd "<REPO_DIR>" --hypothesis "<track summary>" --auto-revert`
- Keep and commit only tracks that earn `KEEP` (>= <MIN_GAIN_PCT>% improvement + zero functional/visual regressions). Revert any track that regresses or adds noise.
- Final output: run `node <SKILL_DIR>/scripts/bench-runner.mjs report --cwd "<REPO_DIR>"` and deliver the self-contained visual HTML improvement report (`.neon-optimize/REPORT.html`), cumulative improvement table from `.neon-optimize/REPORT.md`, and kept commit log.
```

---

## 4. Goal-Driven Swarm (`/goal` + `/swarm` + Optional PRs As You Go)

Best for: ambitious targets (e.g., *"50% reduction in bytes over the wire"*, *"cut p95 latency in half"*) where you want **Gemini 4 Neon** to do the heavy lifting — profiling the system, inventing strategies, orchestrating waves of parallel swarm workers in isolated worktrees, and shipping clean PRs as verified wins land.

Keep the prompt **high-agency and un-micromanaged** — lock the goal, measurement contract, and safety gates, then let the model own the strategy:

```text
/goal Use a swarm to <OPTIMIZATION_GOAL — e.g., minimize total bytes sent and received by this application over the wire>. Aim for <GOAL_PCT>% reduction<IF_PRS: and make PRs as you go>.

Locked Contract:
- Repo: `<REPO_DIR>` (base branch: `<BASE_BRANCH>`)
- Baseline: <BASELINE_MEDIAN> <UNIT> (target: <GOAL_PCT>% improvement -> <TARGET_VALUE> <UNIT>)
- Benchmark command: `<EXACT_BENCHMARK_COMMAND>`
- Regression gate: `<EXACT_TEST_COMMAND>` + zero visual or functional regressions
- Harness scorer: `node <SKILL_DIR>/scripts/bench-runner.mjs eval --cwd "<REPO_DIR>" --hypothesis "<summary>" --auto-revert`
- Hard boundaries: <BOUNDARIES>

Strategy Guidance (let the swarm own the heavy lifting):
- Profile first to find where the biggest real wins live — don't guess.
- Spawn non-overlapping workers in isolated `workspace: "share"` worktrees to pursue independent high-leverage angles in parallel and verify `<EXACT_TEST_COMMAND>` in each worktree.
- Score and merge winning diffs **sequentially** on the coordinator (never run CPU/network-sensitive benchmarks concurrently across workers) via `bench-runner.mjs eval`.
- <IF_PRS: For each verified `KEEP` (or wave winner), push a clean scoped branch (`perf/<TARGET>-<N>-<slug>`) and open a PR (`gh pr create`) containing the before/after metric delta, cumulative progress toward <GOAL_PCT>%, and test proof.>
- <IF_LOCAL: Commit each verified `KEEP` cleanly on `<PERF_BRANCH>`.>
- Repeat waves targeting the new largest bottleneck until `goalMet: true` (>= <GOAL_PCT>%) or diminishing returns (< <MIN_GAIN_PCT>% across a wave).

Final Deliverable:
Run `node <SKILL_DIR>/scripts/bench-runner.mjs report --cwd "<REPO_DIR>"` and deliver the self-contained visual HTML improvement report (`.neon-optimize/REPORT.html`), `.neon-optimize/REPORT.md`, and the list of kept PRs/commits.
```

---

## 5. Optional Track Inspiration (Only If Helpful)

Pick 3 non-overlapping tracks matching the customer's target:

- **Latency:** (1) DB/IO & waterfall elimination, (2) Hot-path compute/serialization, (3) Caching & connection reuse
- **Bundle Size:** (1) Route/component lazy-splitting, (2) Heavy dependency replacement & tree-shaking, (3) Assets/fonts/CSS pruning
- **Build Time:** (1) Bundler/transpiler & cache config, (2) Barrel-file & import-graph pruning, (3) Typecheck/test parallelization
- **Cost (LLM/Cloud):** (1) Prompt/context pruning & prefix caching, (2) Model-tier routing for simple steps, (3) Tool-payload & DB-read reduction
- **Throughput:** (1) Concurrency/pooling & keep-alive, (2) Streaming & zero-copy parsing, (3) Batching & lock contention removal
