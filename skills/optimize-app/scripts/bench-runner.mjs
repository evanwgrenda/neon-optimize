#!/usr/bin/env node
/**
 * Neon Optimize — Deterministic Benchmark & Keep/Revert Harness
 *
 * Enforces disciplined optimization loops:
 *   1. Records a multi-run baseline (warmup + N measured runs) AFTER verifying tests pass.
 *   2. Evaluates every candidate change against BOTH the regression test gate AND the benchmark.
 *   3. Computes median, mean, min, p95, stdev, and noise ratio (CV%) so jitter is never mistaken for a win.
 *   4. Decides KEEP vs REVERT using an explicit minimum improvement threshold + noise guard.
 *   5. Appends structured telemetry to .neon-optimize/ledger.jsonl and updates .neon-optimize/REPORT.md.
 *
 * Zero npm dependencies (Node.js >= 18).
 *
 * Usage:
 *   node bench-runner.mjs init --target <target> --bench "<cmd>" --test "<cmd>" [options]
 *   node bench-runner.mjs baseline [--cwd <dir>]
 *   node bench-runner.mjs eval --hypothesis "<what changed>" [--auto-revert] [--cwd <dir>]
 *   node bench-runner.mjs status [--cwd <dir>]
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { performance } from 'node:perf_hooks';
import { execFileSync, spawnSync } from 'node:child_process';

const STATE_DIR_NAME = '.neon-optimize';

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i++;
      }
    } else {
      positional.push(arg);
    }
  }
  return { command: positional[0] || 'help', positional: positional.slice(1), flags };
}

function getPaths(cwd) {
  const stateDir = path.join(cwd, STATE_DIR_NAME);
  return {
    stateDir,
    configPath: path.join(stateDir, 'config.json'),
    ledgerPath: path.join(stateDir, 'ledger.jsonl'),
    reportPath: path.join(stateDir, 'REPORT.md')
  };
}

function runShell(cmd, cwd, timeoutMs = 600_000) {
  const start = performance.now();
  const res = spawnSync(cmd, {
    cwd,
    shell: true,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 25 * 1024 * 1024
  });
  const elapsedMs = performance.now() - start;
  return {
    status: res.status ?? 1,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
    error: res.error ? res.error.message : null,
    elapsedMs
  };
}

function runGit(args, cwd) {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}

function computeDirSize(targetPath, gzip = false) {
  if (!fs.existsSync(targetPath)) {
    throw new Error(`Metric path not found: ${targetPath}`);
  }
  const stat = fs.statSync(targetPath);
  if (stat.isFile()) {
    const buf = fs.readFileSync(targetPath);
    return gzip ? zlib.gzipSync(buf, { level: 6 }).length : buf.length;
  }
  let total = 0;
  const stack = [targetPath];
  while (stack.length > 0) {
    const dir = stack.pop();
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        const buf = fs.readFileSync(full);
        total += gzip ? zlib.gzipSync(buf, { level: 6 }).length : buf.length;
      }
    }
  }
  return total;
}

function getJsonPath(obj, dotPath) {
  const parts = dotPath.split('.');
  let cur = obj;
  for (const part of parts) {
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = cur[part];
  }
  return cur;
}

function extractMetric(runResult, metricMode, cwd) {
  if (!metricMode || metricMode === 'wall-ms') {
    return Number(runResult.elapsedMs.toFixed(3));
  }
  if (metricMode.startsWith('bytes:')) {
    const rel = metricMode.slice('bytes:'.length).trim();
    return computeDirSize(path.resolve(cwd, rel), false);
  }
  if (metricMode.startsWith('gzip-bytes:')) {
    const rel = metricMode.slice('gzip-bytes:'.length).trim();
    return computeDirSize(path.resolve(cwd, rel), true);
  }
  if (metricMode.startsWith('regex:')) {
    const pattern = metricMode.slice('regex:'.length);
    const re = new RegExp(pattern, 'm');
    const combined = `${runResult.stdout}\n${runResult.stderr}`;
    const match = combined.match(re);
    if (!match || match[1] === undefined) {
      throw new Error(`Metric regex /${pattern}/ did not match command output.`);
    }
    const val = Number(String(match[1]).replace(/,/g, ''));
    if (!Number.isFinite(val)) {
      throw new Error(`Extracted metric "${match[1]}" is not a finite number.`);
    }
    return val;
  }
  if (metricMode.startsWith('json:')) {
    const dotPath = metricMode.slice('json:'.length).trim();
    const trimmed = runResult.stdout.trim();
    const jsonStart = trimmed.indexOf('{');
    const jsonEnd = trimmed.lastIndexOf('}');
    if (jsonStart === -1 || jsonEnd === -1) {
      throw new Error('Could not find JSON object in benchmark stdout.');
    }
    const parsed = JSON.parse(trimmed.slice(jsonStart, jsonEnd + 1));
    const val = Number(getJsonPath(parsed, dotPath));
    if (!Number.isFinite(val)) {
      throw new Error(`JSON path "${dotPath}" did not resolve to a finite number.`);
    }
    return val;
  }
  throw new Error(`Unsupported metricMode: ${metricMode}`);
}

function summarizeSamples(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const n = sorted.length;
  const mean = sorted.reduce((acc, v) => acc + v, 0) / n;
  const mid = Math.floor(n / 2);
  const median = n % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  const p95Idx = Math.min(n - 1, Math.ceil(0.95 * n) - 1);
  const p95 = sorted[p95Idx];
  const variance = n > 1 ? sorted.reduce((acc, v) => acc + (v - mean) ** 2, 0) / (n - 1) : 0;
  const stdev = Math.sqrt(variance);
  const cvPct = mean !== 0 ? (stdev / Math.abs(mean)) * 100 : 0;
  return {
    samples: samples.map((v) => Number(v.toFixed(4))),
    min: Number(sorted[0].toFixed(4)),
    median: Number(median.toFixed(4)),
    mean: Number(mean.toFixed(4)),
    p95: Number(p95.toFixed(4)),
    max: Number(sorted[n - 1].toFixed(4)),
    stdev: Number(stdev.toFixed(4)),
    cvPct: Number(cvPct.toFixed(2))
  };
}

function measureBenchmark(config, cwd) {
  const warmup = Number(config.warmup ?? 1);
  const runs = Math.max(1, Number(config.runs ?? 3));
  const timeoutMs = Number(config.timeoutMs ?? 600_000);

  for (let w = 0; w < warmup; w++) {
    const res = runShell(config.benchCmd, cwd, timeoutMs);
    if (res.status !== 0) {
      throw new Error(`Warmup run ${w + 1} failed (exit ${res.status}):\n${res.stderr || res.stdout}`.slice(0, 1200));
    }
  }

  const samples = [];
  for (let i = 0; i < runs; i++) {
    const res = runShell(config.benchCmd, cwd, timeoutMs);
    if (res.status !== 0) {
      throw new Error(`Benchmark run ${i + 1} failed (exit ${res.status}):\n${res.stderr || res.stdout}`.slice(0, 1200));
    }
    const metric = extractMetric(res, config.metricMode, cwd);
    samples.push(metric);
  }
  return summarizeSamples(samples);
}

function computeGainPct(before, after, direction) {
  if (before === 0) return 0;
  const raw = direction === 'higher' ? ((after - before) / Math.abs(before)) * 100 : ((before - after) / Math.abs(before)) * 100;
  return Number(raw.toFixed(2));
}

function readLedger(ledgerPath) {
  if (!fs.existsSync(ledgerPath)) return [];
  return fs
    .readFileSync(ledgerPath, 'utf8')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line));
}

function appendLedger(ledgerPath, entry) {
  fs.appendFileSync(ledgerPath, JSON.stringify(entry) + '\n', 'utf8');
}

function formatNum(val, unit) {
  if (val === null || val === undefined) return '—';
  const formatted = Number.isInteger(val) ? val.toLocaleString('en-US') : Number(val.toFixed(2)).toLocaleString('en-US');
  return unit ? `${formatted} ${unit}` : formatted;
}

function writeReport(config, entries, reportPath) {
  const baseline = entries.find((e) => e.kind === 'baseline');
  const kept = entries.filter((e) => e.verdict === 'KEEP' || e.kind === 'baseline');
  const best = kept[kept.length - 1] || baseline;
  const totalGain = baseline && best ? computeGainPct(baseline.stats.median, best.stats.median, config.direction) : 0;

  const lines = [
    `# ✦ Optimization Report — ${config.target}`,
    '',
    `- **Repository:** \`${config.repoName}\``,
    `- **Target:** \`${config.target}\` (${config.direction === 'higher' ? 'higher is better' : 'lower is better'})`,
    `- **Benchmark Command:** \`${config.benchCmd}\``,
    `- **Metric Extractor:** \`${config.metricMode}\` (${config.unit || 'units'})`,
    `- **Regression Gate:** \`${config.testCmd || 'none'}\``,
    `- **Sampling:** ${config.warmup} warmup + ${config.runs} measured runs (min gain threshold: ${config.minGainPct}%)`,
    '',
    '## Summary',
    '',
    `| Metric | Value |`,
    `| :--- | :--- |`,
    `| Baseline Median | ${baseline ? formatNum(baseline.stats.median, config.unit) : 'Not recorded yet'} |`,
    `| Best Kept Median | ${best ? formatNum(best.stats.median, config.unit) : '—'} |`,
    `| Cumulative Gain | **${totalGain >= 0 ? '+' : ''}${totalGain}%** |`,
    `| Experiments Kept / Reverted | ${entries.filter((e) => e.verdict === 'KEEP').length} kept / ${entries.filter((e) => e.verdict === 'REVERT').length} reverted |`,
    '',
    '## Experiment Ledger',
    '',
    '| # | Hypothesis | Median | p95 | Noise (CV%) | vs Best | vs Baseline | Tests | Verdict | Commit |',
    '| :-: | :--- | ---: | ---: | ---: | ---: | ---: | :-: | :-: | :--- |'
  ];

  entries.forEach((e, idx) => {
    const med = e.stats ? formatNum(e.stats.median, config.unit) : '—';
    const p95 = e.stats ? formatNum(e.stats.p95, config.unit) : '—';
    const cv = e.stats ? `${e.stats.cvPct}%` : '—';
    const vsBest = e.gainVsBestPct !== undefined && e.gainVsBestPct !== null ? `${e.gainVsBestPct >= 0 ? '+' : ''}${e.gainVsBestPct}%` : '—';
    const vsBase = e.gainVsBaselinePct !== undefined && e.gainVsBaselinePct !== null ? `${e.gainVsBaselinePct >= 0 ? '+' : ''}${e.gainVsBaselinePct}%` : '—';
    const tests = e.testsPassed === true ? 'PASS' : e.testsPassed === false ? 'FAIL' : '—';
    const verdict = e.kind === 'baseline' ? 'BASELINE' : e.verdict;
    const sha = e.commit || '—';
    const hyp = String(e.hypothesis || '').replace(/\|/g, '\\|');
    lines.push(`| ${idx} | ${hyp} | ${med} | ${p95} | ${cv} | ${vsBest} | ${vsBase} | ${tests} | **${verdict}** | \`${sha}\` |`);
  });

  lines.push('');
  fs.writeFileSync(reportPath, lines.join('\n'), 'utf8');
}

function ensureGitExclude(cwd) {
  const excludePath = path.join(cwd, '.git', 'info', 'exclude');
  if (!fs.existsSync(excludePath)) return;
  const content = fs.readFileSync(excludePath, 'utf8');
  if (!content.split('\n').some((line) => line.trim() === `${STATE_DIR_NAME}/` || line.trim() === STATE_DIR_NAME)) {
    fs.appendFileSync(excludePath, `\n# Neon Optimize local harness & ledger\n${STATE_DIR_NAME}/\n`, 'utf8');
  }
}

function printHelp() {
  console.log(`Neon Optimize — Deterministic Benchmark & Keep/Revert Harness

Commands:
  init      Initialize .neon-optimize/config.json & REPORT.md
            --target <latency|throughput|build-time|bundle-size|cost|core-web-vitals|memory>
            --bench "<exact benchmark command>"
            --test "<exact test command>" (optional, strongly recommended)
            --metric <wall-ms|regex:<pat>|json:<dot.path>|bytes:<path>|gzip-bytes:<path>>
            --direction <lower|higher> (default: lower)
            --unit "<label>" (default: ms)
            --runs <N> (default: 3)
            --warmup <N> (default: 1)
            --min-gain <pct> (default: 2.0)
            --cwd <repo-dir> (default: .)

  baseline  Verify tests pass, run benchmark N times, and lock baseline metrics
            [--cwd <repo-dir>]

  eval      Run tests + benchmark for a single candidate change and decide KEEP or REVERT
            --hypothesis "<concise description of change>"
            [--auto-revert] (reverts tracked git changes on REVERT verdict)
            [--cwd <repo-dir>]

  status    Print current baseline, best kept metric, and past hypotheses as JSON
            [--cwd <repo-dir>]
`);
}

const { command, flags } = parseArgs(process.argv.slice(2));
const cwd = path.resolve(process.cwd(), flags.cwd || '.');
const paths = getPaths(cwd);

if (command === 'help' || flags.help || flags.h) {
  printHelp();
  process.exit(0);
}

if (command === 'init') {
  if (!flags.bench) {
    console.error('Error: --bench "<command>" is required.');
    process.exit(1);
  }
  const target = flags.target || 'latency';
  const direction = flags.direction || (target === 'throughput' ? 'higher' : 'lower');
  const metricMode = flags.metric || 'wall-ms';
  const defaultUnit =
    metricMode === 'wall-ms'
      ? 'ms'
      : metricMode.startsWith('gzip-bytes:')
        ? 'bytes (gzip)'
        : metricMode.startsWith('bytes:')
          ? 'bytes'
          : '';

  const config = {
    version: 1,
    repoName: path.basename(cwd),
    target,
    benchCmd: flags.bench,
    testCmd: flags.test || '',
    metricMode,
    direction,
    unit: flags.unit !== undefined ? flags.unit : defaultUnit,
    warmup: Number(flags.warmup ?? 1),
    runs: Number(flags.runs ?? 3),
    minGainPct: Number(flags['min-gain'] ?? 2.0),
    timeoutMs: Number(flags['timeout-ms'] ?? 600_000),
    createdAt: new Date().toISOString()
  };

  fs.mkdirSync(paths.stateDir, { recursive: true });
  fs.writeFileSync(paths.configPath, JSON.stringify(config, null, 2) + '\n', 'utf8');
  if (!fs.existsSync(paths.ledgerPath)) {
    fs.writeFileSync(paths.ledgerPath, '', 'utf8');
  }
  if (!flags['no-git-exclude']) {
    ensureGitExclude(cwd);
  }
  writeReport(config, readLedger(paths.ledgerPath), paths.reportPath);
  console.log(JSON.stringify({ ok: true, action: 'init', configPath: paths.configPath, reportPath: paths.reportPath, config }, null, 2));
  process.exit(0);
}

if (!fs.existsSync(paths.configPath)) {
  console.error(`Error: ${paths.configPath} not found. Run "init" first.`);
  process.exit(1);
}
const config = JSON.parse(fs.readFileSync(paths.configPath, 'utf8'));

if (command === 'status') {
  const entries = readLedger(paths.ledgerPath);
  const baseline = entries.find((e) => e.kind === 'baseline') || null;
  const kept = entries.filter((e) => e.verdict === 'KEEP' || e.kind === 'baseline');
  const best = kept[kept.length - 1] || baseline;
  const cumulativeGainPct =
    baseline && best ? computeGainPct(baseline.stats.median, best.stats.median, config.direction) : 0;

  console.log(
    JSON.stringify(
      {
        config,
        baseline: baseline ? { median: baseline.stats.median, p95: baseline.stats.p95, cvPct: baseline.stats.cvPct, commit: baseline.commit } : null,
        best: best ? { median: best.stats.median, p95: best.stats.p95, commit: best.commit } : null,
        cumulativeGainPct,
        counts: {
          total: entries.filter((e) => e.kind !== 'baseline').length,
          kept: entries.filter((e) => e.verdict === 'KEEP').length,
          reverted: entries.filter((e) => e.verdict === 'REVERT').length
        },
        recentHypotheses: entries.slice(-10).map((e) => ({
          kind: e.kind,
          hypothesis: e.hypothesis,
          verdict: e.verdict || 'BASELINE',
          median: e.stats?.median ?? null,
          gainVsBestPct: e.gainVsBestPct ?? null
        }))
      },
      null,
      2
    )
  );
  process.exit(0);
}

if (command === 'baseline') {
  if (config.testCmd) {
    const testRes = runShell(config.testCmd, cwd, config.timeoutMs);
    if (testRes.status !== 0) {
      console.error(
        JSON.stringify(
          {
            ok: false,
            stage: 'baseline_test_gate',
            error: 'Refusing to record baseline because the test/regression gate failed.',
            exitCode: testRes.status,
            outputTail: `${testRes.stdout}\n${testRes.stderr}`.slice(-1200)
          },
          null,
          2
        )
      );
      process.exit(1);
    }
  }

  let stats;
  try {
    stats = measureBenchmark(config, cwd);
  } catch (err) {
    console.error(JSON.stringify({ ok: false, stage: 'baseline_benchmark', error: err.message }, null, 2));
    process.exit(1);
  }

  const entry = {
    timestamp: new Date().toISOString(),
    kind: 'baseline',
    hypothesis: 'Baseline (unmodified)',
    commit: runGit(['rev-parse', '--short', 'HEAD'], cwd) || 'untracked',
    testsPassed: config.testCmd ? true : null,
    stats,
    verdict: 'BASELINE',
    gainVsBestPct: 0,
    gainVsBaselinePct: 0
  };

  // Fresh baseline resets ledger so metrics are apples-to-apples
  fs.writeFileSync(paths.ledgerPath, JSON.stringify(entry) + '\n', 'utf8');
  writeReport(config, [entry], paths.reportPath);

  const warning =
    stats.cvPct > 5
      ? `High benchmark variance detected (CV=${stats.cvPct}%). Consider increasing --runs, closing heavy background apps, or pinning fixed fixtures.`
      : null;

  console.log(JSON.stringify({ ok: true, action: 'baseline', entry, warning, reportPath: paths.reportPath }, null, 2));
  process.exit(0);
}

if (command === 'eval') {
  const hypothesis = String(flags.hypothesis || '').trim();
  if (!hypothesis) {
    console.error('Error: --hypothesis "<description of change>" is required.');
    process.exit(1);
  }

  const entries = readLedger(paths.ledgerPath);
  const baseline = entries.find((e) => e.kind === 'baseline');
  if (!baseline) {
    console.error('Error: No baseline recorded yet. Run "baseline" before "eval".');
    process.exit(1);
  }

  const kept = entries.filter((e) => e.verdict === 'KEEP' || e.kind === 'baseline');
  const best = kept[kept.length - 1];

  // 1. Regression test gate FIRST
  let testsPassed = null;
  let testFailureTail = null;
  if (config.testCmd) {
    const testRes = runShell(config.testCmd, cwd, config.timeoutMs);
    testsPassed = testRes.status === 0;
    if (!testsPassed) {
      testFailureTail = `${testRes.stdout}\n${testRes.stderr}`.slice(-1200);
    }
  }

  let stats = null;
  let benchError = null;
  if (testsPassed !== false) {
    try {
      stats = measureBenchmark(config, cwd);
    } catch (err) {
      benchError = err.message;
    }
  }

  let verdict = 'REVERT';
  let reason = '';
  let gainVsBestPct = null;
  let gainVsBaselinePct = null;

  if (testsPassed === false) {
    reason = 'Regression test gate failed.';
  } else if (benchError) {
    reason = `Benchmark execution failed: ${benchError}`;
  } else {
    gainVsBestPct = computeGainPct(best.stats.median, stats.median, config.direction);
    gainVsBaselinePct = computeGainPct(baseline.stats.median, stats.median, config.direction);

    const minGain = Number(config.minGainPct ?? 2.0);
    // Noise guard: improvement magnitude must exceed half the combined stdev when noisy
    const combinedStdev = Math.max(best.stats.stdev || 0, stats.stdev || 0);
    const absDelta = Math.abs(stats.median - best.stats.median);
    const exceedsNoise = combinedStdev === 0 || absDelta >= combinedStdev * 0.75;

    if (gainVsBestPct >= minGain && exceedsNoise) {
      verdict = 'KEEP';
      reason = `Improved ${config.target} by +${gainVsBestPct}% vs best (+${gainVsBaselinePct}% vs baseline) with all tests passing.`;
    } else if (gainVsBestPct > 0 && gainVsBestPct < minGain) {
      reason = `Gain (+${gainVsBestPct}%) below minimum threshold (${minGain}%).`;
    } else if (gainVsBestPct >= minGain && !exceedsNoise) {
      reason = `Gain (+${gainVsBestPct}%) falls within measurement noise floor (stdev=${combinedStdev}).`;
    } else {
      reason = `No improvement (${gainVsBestPct}% vs best).`;
    }
  }

  let autoReverted = false;
  if (verdict === 'REVERT' && flags['auto-revert']) {
    const isGit = runGit(['rev-parse', '--is-inside-work-tree'], cwd) === 'true';
    if (isGit) {
      runGit(['checkout', '--', '.'], cwd);
      autoReverted = true;
    }
  }

  const entry = {
    timestamp: new Date().toISOString(),
    kind: 'experiment',
    hypothesis,
    commit: runGit(['rev-parse', '--short', 'HEAD'], cwd) || 'untracked',
    testsPassed,
    stats,
    verdict,
    reason,
    gainVsBestPct,
    gainVsBaselinePct,
    autoReverted
  };

  appendLedger(paths.ledgerPath, entry);
  const allEntries = [...entries, entry];
  writeReport(config, allEntries, paths.reportPath);

  console.log(
    JSON.stringify(
      {
        ok: true,
        action: 'eval',
        verdict,
        reason,
        entry,
        testFailureTail,
        reportPath: paths.reportPath,
        nextStep:
          verdict === 'KEEP'
            ? `Commit this winning change (e.g., git add -A && git commit -m "perf(${config.target}): ${hypothesis.slice(0, 60)}") before trying the next hypothesis.`
            : autoReverted
              ? 'Tracked files were reverted automatically. Verify git status and try a different hypothesis.'
              : 'Revert this experiment (git checkout -- .) before trying the next hypothesis.'
      },
      null,
      2
    )
  );
  process.exit(0);
}

console.error(`Unknown command: ${command}`);
printHelp();
process.exit(1);
