# Optimization Targets Playbook

Concrete benchmark commands, measurement hygiene traps, and highest-leverage optimization moves per target. Consult the relevant section during Phase 2 (Interview) and Phase 4 (Hypotheses).

---

## 1. Latency (API / SSR / DB Query / CLI)

**Best Benchmark Patterns:**
- **HTTP endpoint (with `curl`, zero extra deps):**
  - Run a small loop or `.neon-optimize/bench.mjs` using `fetch` + `performance.now()` over 50–100 sequential/concurrent requests and print `p95_ms=<val>` (`--metric "regex:p95_ms=([\\d.]+)" --direction lower --unit ms`).
  - Avoid measuring a single cold `curl` unless **cold-start latency** is specifically the target.
- **CLI / script execution:**
  - `--bench "<exact cli command>" --metric wall-ms --direction lower --unit ms --warmup 1 --runs 5`
- **Go / Rust / Python microbenchmarks:**
  - Go: `go test -bench=BenchmarkTarget -count=1 ./...` (`--metric "regex:(\\d+(?:\\.\\d+)?)\\s+ns/op"`)
  - Python: `pytest --benchmark-only --benchmark-json=-`

**Measurement Traps:**
- External live APIs add uncontrollable network jitter — mock/replay external calls or pin local fixtures when optimizing application code.
- Always warm up JITs, DB connection pools, and OS page caches (`--warmup 1` or `2`) unless benchmarking cold starts.

**High-Leverage Moves:**
- Eliminate sequential `await` waterfalls (`Promise.all` for independent IO).
- Fix N+1 DB queries (batch `IN (...)`, JOINs, proper composite indexes, projection of only needed columns).
- Replace O(n²) buffer/string concatenation or repeated JSON parse/stringify on hot paths (e.g., `Buffer.indexOf` vs repeated `string += chunk`).
- Cache deterministic expensive computations / add memoization or HTTP `Cache-Control` / stale-while-revalidate.
- Move non-critical side effects (analytics, email, webhook logging) off the critical response path.

---

## 2. Throughput (req/s, jobs/s, rows/s)

**Best Benchmark Patterns:**
- `autocannon -d 10 -c 20 --json http://localhost:3000/api/target` (`--metric "json:requests.average" --direction higher --unit req/s`)
- `wrk` / `hey` / `k6` with regex extraction on `Requests/sec` (`--direction higher`).
- Batch/worker pipelines: fixed input fixture of N records, print `ops_per_sec=<val>` (`--metric "regex:ops_per_sec=([\\d.]+)" --direction higher`).

**High-Leverage Moves:**
- Connection pooling, HTTP keep-alive, and pipelining (`socket.setNoDelay(true)` on local RPC/IPC bridges).
- Streaming instead of buffering entire payloads in memory.
- Worker threads / bounded concurrency pools / batch inserts instead of row-by-row commits.
- Eliminating event-loop blocking synchronous crypto/compression/regex operations.

---

## 3. Build / CI Time

**Best Benchmark Patterns:**
- Full clean build (if optimizing cold CI): `--bench "rm -rf .next dist && npm run build" --metric wall-ms --direction lower --unit ms --warmup 0 --runs 3`
- Incremental build (if optimizing local dev): `--bench "npm run build" --metric wall-ms --direction lower --unit ms --warmup 1 --runs 3`
- Test suite speed: `--bench "npm test" --metric wall-ms --direction lower --unit ms`

**High-Leverage Moves:**
- Enable incremental builds, persistent build caches, and parallel test workers.
- Replace heavy legacy bundlers/transpilers (e.g., Babel/ts-jest → SWC/esbuild/Vitest/oxc where compatible).
- Trim barrel-file re-export graphs (`export * from ...`) that force bundlers and `tsc` to crawl hundreds of unused modules.
- Optimize Dockerfile layer ordering (dependencies before source copy, `.dockerignore` hygiene, multi-stage builds).
- Scope typechecking (`tsconfig` project references, `skipLibCheck: true` when appropriate).

---

## 4. Bundle / Artifact Size

**Best Benchmark Patterns:**
- **Frontend JS/CSS (built-in gzip measurement — zero extra deps!):**
  - `--bench "npm run build" --metric "gzip-bytes:.next/static" --direction lower --unit "bytes (gzip)" --warmup 0 --runs 1`
  - *(Build output size is deterministic, so `--runs 1 --warmup 0` is exact and fast!)*
  - For Vite/Astro/CRA: `--metric "gzip-bytes:dist"`
- **Docker Image Size:**
  - `--bench "docker build -q -t neon-opt-size . >/dev/null && docker image inspect neon-opt-size --format '{{.Size}}'" --metric "regex:^(\\d+)$" --direction lower --unit bytes --warmup 0 --runs 1`
- **Compiled Binary (Go/Rust):**
  - `--bench "cargo build --release" --metric "bytes:target/release/<bin>" --direction lower --unit bytes --warmup 0 --runs 1`

**High-Leverage Moves:**
- Audit top bundle contributors first (route-level dynamic `import()` for heavy modals, charts, editors, maps, 3D engines).
- Replace bloated libraries with native browser/Node APIs or tiny tree-shakeable alternatives (e.g., `moment` → `Intl` / `date-fns`, full `lodash` → targeted imports).
- Remove accidental client-side imports of server-only SDKs or full icon packs.
- Compress/subset fonts (`woff2`, `unicode-range`) and convert heavy PNGs to WebP/AVIF.
- For Docker: switch to `slim`/`alpine`/distroless, prune devDependencies, clean apt caches in the same `RUN` layer.

---

## 5. Cost (LLM Tokens, Cloud Compute, Database Reads)

**Best Benchmark Patterns:**
- Create a deterministic fixture runner `.neon-optimize/bench-cost.mjs` that executes representative customer scenarios against fixed fixtures and computes exact metered units:
  - LLM apps: total input + output tokens (or weighted USD cost at current model pricing) → print `cost_usd=<val>` or `total_tokens=<val>` (`--metric "regex:total_tokens=([\\d.]+)" --direction lower`).
  - Database/Cloud apps: exact query count / bytes scanned / Firestore document reads per user flow.

**High-Leverage Moves:**
- **Prompt & context hygiene:** Prune redundant system-prompt bloat, use progressive disclosure, summarize or window history, enable **explicit/implicit prompt caching** by keeping static prefixes stable.
- **Model tiering:** Route classification, extraction, formatting, and simple checks to fast/lightweight models; reserve frontier reasoning models for hard architectural/synthesis steps.
- **Tool-call reduction:** Batch multi-step lookups, return compact structured projections instead of raw 50 KB payloads.
- **Infra & DB:** Cache hot reads, eliminate polling loops, right-size container memory/concurrency, avoid full table/collection scans.

---

## 6. Core Web Vitals / Frontend Performance (LCP, INP, CLS, FPS)

**Best Benchmark Patterns:**
- Lighthouse headless JSON against production build (`npm run build && npm run start`):
  - LCP: `--metric "json:audits.largest-contentful-paint.numericValue" --direction lower --unit ms`
  - TBT (INP lab proxy): `--metric "json:audits.total-blocking-time.numericValue" --direction lower --unit ms`
  - Performance Score: `--metric "json:categories.performance.score" --direction higher --unit score`
- Always pair UI perf changes with a **visual check** (Playwright screenshot comparison or browser inspection) so layout, fonts, and above-the-fold polish never regress.

**High-Leverage Moves:**
- Preload the LCP hero image/font (`fetchpriority="high"`), eliminate render-blocking CSS/JS, avoid lazy-loading above-the-fold hero media.
- Reserve explicit `width`/`height` or `aspect-ratio` on images/embeds to drive CLS to `0`.
- Break up long main-thread tasks, memoize expensive renders, virtualize long lists, move heavy computation to Web Workers.

---

## 7. Memory / CPU Footprint

**Best Benchmark Patterns:**
- Run fixed workload under `/usr/bin/time -l` (macOS) or `/usr/bin/time -v` (Linux), or inside Node/Python printing `peak_mb=<val>` via `process.memoryUsage().rss / 1048576` / `tracemalloc`.

**High-Leverage Moves:**
- Stream large files/NDJSON/CSV instead of loading whole buffers into RAM.
- Bound in-memory caches (LRU with explicit max entries/bytes) and clean up event listeners/timers/observers.
- Reuse typed arrays/buffers in tight loops instead of allocating millions of short-lived objects.
