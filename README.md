# ✦ Neon Optimize — Guided App Optimization Loop

**Stop guessing at performance work. Interview your codebase, lock a real baseline, and let Gemini 4 Neon optimize one verified hypothesis at a time.**

`neon-optimize` is a shareable **Google Antigravity** plugin (and open **Agent Skills** package) that interviews you about any GitHub repo or local app, auto-detects your stack and test suite, wires a zero-dependency benchmark + keep/revert harness, and either runs the optimization loop immediately or hands you a battle-tested **`/goal`** or **`/swarm`** kickoff prompt.

---

## ✦ Install & Start in 30 Seconds

### Option 1 — Install as a Native Antigravity Plugin (Recommended)
```bash
agy plugin install https://github.com/evanwgrenda/neon-optimize
```

Then open **any** project (or point Antigravity at a GitHub repo URL) and prompt:
> **"Interview me to optimize my app and set up a benchmark loop"**

### Option 2 — Point Directly at This Repo or Copy the Skill
Any Agent Skills-compatible IDE or CLI can load [`skills/optimize-app/SKILL.md`](./skills/optimize-app/SKILL.md) (plus its zero-dependency `scripts/` and `references/`).

---

## Why This Exists (The Prompt Pattern Behind It)

When kicking off an optimization loop with **Gemini 4 Neon**, the difference between a 10x win and a broken PR is a tight contract:

```text
Optimize [target: latency / throughput / build time / bundle size / cost] for [repo or system].

Run [exact benchmark command] before making changes and record the baseline.
Run it again after every change.
Only keep changes that measurably improve the metric and pass [test command]
with zero visual or functional regressions.
```

Most teams get stuck turning that template into concrete commands, multi-run medians, noise guards, and clean reverts. **`optimize-app` automates the entire setup and enforces the loop deterministically.**

---

## How the 4-Phase Workflow Works

1. **Silent Repo Recon (`detect-stack.mjs`)** — Before asking a single question, the skill inspects the target repo's git status, languages, frameworks (Next.js, Vite, React, Python/FastAPI, Go, Rust, Docker, etc.), existing build/test/typecheck scripts, and locally installed benchmark tools (`hyperfine`, `autocannon`, `lighthouse`, `curl`, etc.).
2. **Adaptive Customer Interview (4–6 Crisp Questions)** — Locks:
   - Primary optimization target (`latency`, `throughput`, `build-time`, `bundle-size`, `cost`, `core-web-vitals`, `memory`)
   - Exact benchmark command (pre-suggested from recon, or scaffolded into `.neon-optimize/bench.mjs`)
   - Exact regression gate (unit/integration tests, typecheck, and optional visual regression checks for web apps)
   - Hard boundaries (no breaking APIs, no paid services, exact UI preservation) & stop condition
   - Execution mode: **Run Now**, **`/goal`**, **`/swarm`**, or **Prompt Only**
3. **Deterministic Baseline & Harness (`bench-runner.mjs`)** — Runs your regression gate *first* (refuses to optimize a broken repo), runs warmup + `N` benchmark iterations, computes **median, p95, stdev, and noise (CV%)**, and generates both `.neon-optimize/REPORT.md` and a self-contained visual **`.neon-optimize/REPORT.html`** (automatically excluded via `.git/info/exclude`).
4. **Strict Keep-or-Revert Loop** — After every single hypothesis:
   - Runs your test/regression gate first
   - Re-runs the benchmark `N` times
   - Marks **`KEEP`** *only* if tests pass AND the median beats the current best by at least `minGainPct` (default `2%`) above the noise floor
   - Otherwise marks **`REVERT`** and cleanly restores tracked files (`--auto-revert`) so failed ideas never pollute the diff

---

## Combine With `/goal` or `/swarm`

At the end of the interview, pick how hard you want Antigravity + Gemini 4 Neon to push:

- **Solo Loop (Right Now):** Creates a `perf/<target>-<date>` branch and iterates through ranked hypotheses one commit at a time.
- **`/goal` Mode (Deep / Overnight Autonomous Loop):** Emits a hardened `/goal` prompt pre-wired with your locked baseline, `bench-runner.mjs eval` command, `--goal-pct` stop bar, and hard boundaries.
- **`/goal` + `/swarm` Mode (Goal-Driven Swarm + Optional PRs As You Go):** High-agency strategy where Gemini 4 Neon profiles the app, dynamically dispatches parallel workers in isolated `workspace: "share"` worktrees, merges & benchmarks winners sequentially, optionally opens clean PRs via `gh pr create` as verified wins land, and loops waves until your goal (e.g., `50%` reduction) is met.
- **`/swarm` Mode (Single-Pass Parallel Race):** Races independent optimization hypotheses in isolated worktrees and merges only verified winners sequentially.

---

## Built-In Zero-Dependency Scripts

Both scripts run on plain Node.js >= 18 with **zero `npm install` required**:

### 1. Stack & Benchmark Detector
```bash
node skills/optimize-app/scripts/detect-stack.mjs /path/to/your-app
```

### 2. Deterministic Benchmark & Keep/Revert Runner
Supports 5 built-in metric extractors:
- `wall-ms` — wall-clock execution duration of any command (build time, CLI latency, test speed)
- `regex:<pattern>` — extracts any numeric capture group from stdout/stderr (`p95_ms=42.3`, `total_tokens=1840`, etc.)
- `json:<dot.path>` — extracts nested numeric metrics from JSON output (Lighthouse, `autocannon --json`, custom scripts)
- `bytes:<path>` — recursive raw byte size of a build output folder or binary
- `gzip-bytes:<path>` — recursive **gzipped** byte size of a bundle directory (`.next/static`, `dist/`) using Node's native `zlib`

```bash
# 1. Initialize harness
node skills/optimize-app/scripts/bench-runner.mjs init \
  --cwd /path/to/your-app \
  --target bundle-size \
  --bench "npm run build" \
  --test "npm test && npx tsc --noEmit" \
  --metric "gzip-bytes:dist" \
  --direction lower \
  --runs 1 --warmup 0

# 2. Record verified baseline
node skills/optimize-app/scripts/bench-runner.mjs baseline --cwd /path/to/your-app

# 3. After making ONE focused edit, evaluate (auto-reverts on failure/regression/noise)
node skills/optimize-app/scripts/bench-runner.mjs eval \
  --cwd /path/to/your-app \
  --hypothesis "Lazy-load heavy chart modal with dynamic import()" \
  --auto-revert

# 4. Inspect cumulative progress or export the visual HTML report anytime
node skills/optimize-app/scripts/bench-runner.mjs status --cwd /path/to/your-app
node skills/optimize-app/scripts/bench-runner.mjs report --cwd /path/to/your-app --out ./optimization-report.html
```

Every run updates `.neon-optimize/REPORT.md` **and** a zero-dependency, offline-viewable **`.neon-optimize/REPORT.html`** featuring:
- Cumulative improvement hero card (`Baseline → Best Kept`, exact delta, `p95`, kept/reverted counts)
- Before vs. After horizontal comparison bar
- Inline SVG optimization trajectory chart plotting baseline, kept frontier, and reverted candidates with hover tooltips
- Full experiment ledger table (Hypothesis, Median, p95, CV%, vs Best, vs Baseline, Tests, Verdict, Commit SHA) & reproducible benchmark/test commands

---

## ✦ Fork & Customize for Your Team (60-Second Interview)

Want to bake your company's standard benchmarks, CI gates, or guardrails into your own copy?
1. Fork & clone this repo, then open it in **Google Antigravity**.
2. Prompt: **`"Customize neon-optimize for my team"`**
3. The bundled `setup-optimize` skill will interview you and tailor the plugin metadata, playbooks, and defaults automatically.

---

> *Personal creative sprint built on my own time. Code, opinions, and neon choices are my own.*
