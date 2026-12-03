#!/usr/bin/env node
/**
 * Neon Optimize — Deterministic Benchmark & Keep/Revert Harness
 *
 * Enforces disciplined optimization loops:
 *   1. Records a multi-run baseline (warmup + N measured runs) AFTER verifying tests pass.
 *   2. Evaluates every candidate change against BOTH the regression test gate AND the benchmark.
 *   3. Computes median, mean, min, p95, stdev, and noise ratio (CV%) so jitter is never mistaken for a win.
 *   4. Decides KEEP vs REVERT using an explicit minimum improvement threshold + noise guard.
 *   5. Appends structured telemetry to .neon-optimize/ledger.jsonl and generates both
 *      .neon-optimize/REPORT.md and a self-contained visual .neon-optimize/REPORT.html.
 *
 * Zero npm dependencies (Node.js >= 18).
 *
 * Usage:
 *   node bench-runner.mjs init --target <target> --bench "<cmd>" --test "<cmd>" [options]
 *   node bench-runner.mjs baseline [--cwd <dir>]
 *   node bench-runner.mjs eval --hypothesis "<what changed>" [--auto-revert] [--cwd <dir>]
 *   node bench-runner.mjs report [--cwd <dir>] [--out <path.html>]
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
    reportPath: path.join(stateDir, 'REPORT.md'),
    htmlReportPath: path.join(stateDir, 'REPORT.html')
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

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function buildTrajectorySvg(config, entries) {
  const measured = entries
    .map((e, idx) => ({ ...e, idx }))
    .filter((e) => e.stats && Number.isFinite(e.stats.median));

  if (measured.length === 0) {
    return '<div class="empty-chart">Record a baseline and run experiments to plot the optimization trajectory.</div>';
  }

  const width = 820;
  const height = 270;
  const pad = { top: 26, right: 28, bottom: 40, left: 78 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;

  const vals = measured.map((m) => m.stats.median);
  let minVal = Math.min(...vals);
  let maxVal = Math.max(...vals);
  if (minVal === maxVal) {
    const span = minVal === 0 ? 1 : Math.abs(minVal) * 0.2;
    minVal = Math.max(0, minVal - span);
    maxVal = maxVal + span;
  } else {
    const margin = (maxVal - minVal) * 0.14;
    minVal = Math.max(0, minVal - margin);
    maxVal = maxVal + margin;
  }

  const xOf = (i) => (measured.length === 1 ? pad.left + plotW / 2 : pad.left + (i / (measured.length - 1)) * plotW);
  const yOf = (v) => pad.top + ((maxVal - v) / (maxVal - minVal || 1)) * plotH;

  // Horizontal grid + Y ticks
  const yTicks = 4;
  let gridSvg = '';
  for (let t = 0; t <= yTicks; t++) {
    const frac = t / yTicks;
    const val = maxVal - frac * (maxVal - minVal);
    const y = pad.top + frac * plotH;
    gridSvg += `<line x1="${pad.left}" y1="${y.toFixed(1)}" x2="${width - pad.right}" y2="${y.toFixed(1)}" stroke="rgba(255,122,26,0.12)" stroke-width="1"/>`;
    gridSvg += `<text x="${pad.left - 10}" y="${(y + 4).toFixed(1)}" text-anchor="end" fill="#8C7365" font-size="11" font-family="ui-monospace,SFMono-Regular,Menlo,monospace">${escapeHtml(formatNum(val, ''))}</text>`;
  }

  // Baseline dashed reference line
  const baseline = measured.find((m) => m.kind === 'baseline') || measured[0];
  const baseY = yOf(baseline.stats.median);
  const baselineLine = `<line x1="${pad.left}" y1="${baseY.toFixed(1)}" x2="${width - pad.right}" y2="${baseY.toFixed(1)}" stroke="rgba(140,115,101,0.55)" stroke-dasharray="5 5" stroke-width="1.2"/>` +
    `<text x="${width - pad.right}" y="${(baseY - 6).toFixed(1)}" text-anchor="end" fill="#8C7365" font-size="10" font-family="ui-monospace,SFMono-Regular,Menlo,monospace">BASELINE ${escapeHtml(formatNum(baseline.stats.median, config.unit))}</text>`;

  // Kept frontier path (tracks running best kept median across runs)
  let currentBest = baseline.stats.median;
  const frontierPts = measured.map((m, i) => {
    if (m.kind === 'baseline' || m.verdict === 'KEEP') {
      currentBest = m.stats.median;
    }
    return `${xOf(i).toFixed(1)},${yOf(currentBest).toFixed(1)}`;
  });
  const frontierPath = measured.length > 1
    ? `<polyline fill="none" stroke="#FF7A1A" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round" filter="url(#neonGlow)" points="${frontierPts.join(' ')}"/>`
    : '';

  // Plotted points & X labels
  let dotsSvg = '';
  measured.forEach((m, i) => {
    const cx = xOf(i);
    const cy = yOf(m.stats.median);
    const isKept = m.kind === 'baseline' || m.verdict === 'KEEP';
    const fill = m.kind === 'baseline' ? '#FFF3D6' : isKept ? '#FF7A1A' : '#160D08';
    const stroke = m.kind === 'baseline' ? '#FF7A1A' : isKept ? '#FFF3D6' : '#8C7365';
    const r = isKept ? 5.5 : 4.2;
    const tip = `#${m.idx} ${m.hypothesis} | Median: ${formatNum(m.stats.median, config.unit)} | Verdict: ${m.kind === 'baseline' ? 'BASELINE' : m.verdict}`;
    dotsSvg += `<g>` +
      `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${r}" fill="${fill}" stroke="${stroke}" stroke-width="2"><title>${escapeHtml(tip)}</title></circle>` +
      `<text x="${cx.toFixed(1)}" y="${height - 14}" text-anchor="middle" fill="#8C7365" font-size="11" font-family="ui-monospace,SFMono-Regular,Menlo,monospace">#${m.idx}</text>` +
      `</g>`;
  });

  return `<svg viewBox="0 0 ${width} ${height}" class="chart-svg" role="img" aria-label="Optimization trajectory chart">
    <defs>
      <filter id="neonGlow" x="-20%" y="-20%" width="140%" height="140%">
        <feGaussianBlur stdDeviation="3" result="blur"/>
        <feMerge><feMergeNode in="blur"/><feMergeNode in="SourceGraphic"/></feMerge>
      </filter>
    </defs>
    ${gridSvg}
    ${baselineLine}
    ${frontierPath}
    ${dotsSvg}
  </svg>`;
}

function buildGoalProgressHtml(config, totalGain) {
  if (!config.goalPct || config.goalPct <= 0) return '';
  const pct = Math.max(0, Math.min(100, (totalGain / config.goalPct) * 100));
  const met = totalGain >= config.goalPct;
  return `<div class="goal-wrap">
    <div class="goal-head">
      <span class="mono muted">Goal Progress (${escapeHtml(String(config.goalPct))}% target)</span>
      <span class="mono" style="color:var(--neon-core)">${totalGain >= 0 ? '+' : ''}${totalGain}% / ${config.goalPct}% ${met ? '✦ GOAL MET' : ''}</span>
    </div>
    <div class="bar-track"><div class="bar-best" style="width:${pct.toFixed(1)}%"></div></div>
  </div>`;
}

function writeHtmlReport(config, entries, htmlReportPath) {
  const baseline = entries.find((e) => e.kind === 'baseline') || null;
  const kept = entries.filter((e) => e.verdict === 'KEEP' || e.kind === 'baseline');
  const best = kept[kept.length - 1] || baseline;
  const keptCount = entries.filter((e) => e.verdict === 'KEEP').length;
  const revertedCount = entries.filter((e) => e.verdict === 'REVERT').length;
  const totalGain = baseline && best ? computeGainPct(baseline.stats.median, best.stats.median, config.direction) : 0;

  // Before/After comparison bar widths
  let baseBarPct = 100;
  let bestBarPct = 100;
  if (baseline && best) {
    const maxVal = Math.max(baseline.stats.median, best.stats.median, 0.0001);
    baseBarPct = Math.max(4, Math.min(100, (baseline.stats.median / maxVal) * 100));
    bestBarPct = Math.max(4, Math.min(100, (best.stats.median / maxVal) * 100));
  }

  const deltaAbs =
    baseline && best ? Number((best.stats.median - baseline.stats.median).toFixed(2)) : null;
  const deltaSigned =
    deltaAbs === null ? '—' : `${deltaAbs > 0 ? '+' : ''}${formatNum(deltaAbs, config.unit)}`;

  const rowsHtml = entries
    .map((e, idx) => {
      const verdict = e.kind === 'baseline' ? 'BASELINE' : e.verdict;
      const badgeClass =
        verdict === 'KEEP' ? 'badge-keep' : verdict === 'BASELINE' ? 'badge-base' : 'badge-revert';
      const testsLabel = e.testsPassed === true ? 'PASS' : e.testsPassed === false ? 'FAIL' : '—';
      const testsClass = e.testsPassed === true ? 'pass' : e.testsPassed === false ? 'fail' : 'muted';
      const vsBest =
        e.gainVsBestPct !== undefined && e.gainVsBestPct !== null
          ? `${e.gainVsBestPct >= 0 ? '+' : ''}${e.gainVsBestPct}%`
          : '—';
      const vsBase =
        e.gainVsBaselinePct !== undefined && e.gainVsBaselinePct !== null
          ? `${e.gainVsBaselinePct >= 0 ? '+' : ''}${e.gainVsBaselinePct}%`
          : '—';
      return `<tr>
        <td class="mono muted">#${idx}</td>
        <td>
          <div class="hyp-title">${escapeHtml(e.hypothesis || '')}</div>
          ${e.reason ? `<div class="hyp-reason">${escapeHtml(e.reason)}</div>` : ''}
        </td>
        <td class="mono num">${escapeHtml(e.stats ? formatNum(e.stats.median, config.unit) : '—')}</td>
        <td class="mono num muted">${escapeHtml(e.stats ? formatNum(e.stats.p95, config.unit) : '—')}</td>
        <td class="mono num muted">${escapeHtml(e.stats ? `${e.stats.cvPct}%` : '—')}</td>
        <td class="mono num ${e.gainVsBestPct > 0 ? 'gain-pos' : ''}">${escapeHtml(vsBest)}</td>
        <td class="mono num ${e.gainVsBaselinePct > 0 ? 'gain-pos' : ''}">${escapeHtml(vsBase)}</td>
        <td class="mono ${testsClass}">${testsLabel}</td>
        <td><span class="badge ${badgeClass}">${verdict}</span></td>
        <td class="mono muted">${escapeHtml(e.commit || '—')}</td>
      </tr>`;
    })
    .join('\n');

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>✦ Optimization Report — ${escapeHtml(config.repoName)} (${escapeHtml(config.target)})</title>
  <style>
    :root {
      --bg-void: #070301;
      --surface-wire: #160D08;
      --surface-elev: #1E120B;
      --neon-core: #FFF3D6;
      --neon-amber: #FF7A1A;
      --neon-ember: #B83800;
      --text-body: #E8DDD2;
      --text-muted: #8C7365;
      --border-dim: rgba(255, 122, 26, 0.22);
      --border-lit: rgba(255, 122, 26, 0.65);
      --sans: "Plus Jakarta Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      --mono: "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      background: radial-gradient(circle at 50% -10%, rgba(184, 56, 0, 0.16), var(--bg-void) 55%);
      background-color: var(--bg-void);
      color: var(--text-body);
      font-family: var(--sans);
      line-height: 1.5;
      -webkit-font-smoothing: antialiased;
    }
    .wrap {
      max-width: 1080px;
      margin: 0 auto;
      padding: 40px 24px 72px;
    }
    .eyebrow {
      font-family: var(--mono);
      font-size: 12px;
      letter-spacing: 0.14em;
      text-transform: uppercase;
      color: var(--neon-amber);
      margin-bottom: 8px;
    }
    h1 {
      margin: 0 0 8px;
      font-size: clamp(28px, 4vw, 38px);
      font-weight: 400;
      letter-spacing: -0.02em;
      color: var(--neon-core);
      text-shadow: 0 0 6px rgba(255, 122, 26, 0.75), 0 0 22px rgba(184, 56, 0, 0.45);
    }
    .subtitle {
      margin: 0 0 28px;
      color: var(--text-muted);
      font-size: 14px;
    }
    .kpi-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
      gap: 16px;
      margin-bottom: 24px;
    }
    .card {
      background: var(--surface-wire);
      border: 1px solid var(--border-dim);
      border-radius: 12px;
      padding: 20px;
    }
    .card-hero {
      border-color: var(--border-lit);
      box-shadow: inset 0 0 12px rgba(255, 122, 26, 0.16), 0 0 24px rgba(184, 56, 0, 0.22);
    }
    .kpi-label {
      font-family: var(--mono);
      font-size: 11px;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      color: var(--text-muted);
      margin-bottom: 6px;
    }
    .kpi-val {
      font-family: var(--mono);
      font-size: 28px;
      font-weight: 500;
      color: var(--neon-core);
    }
    .kpi-hero {
      color: var(--neon-core);
      text-shadow: 0 0 8px rgba(255, 122, 26, 0.85), 0 0 20px rgba(184, 56, 0, 0.5);
    }
    .kpi-sub {
      font-family: var(--mono);
      font-size: 12px;
      color: var(--text-muted);
      margin-top: 4px;
    }
    .section-title {
      font-size: 14px;
      font-family: var(--mono);
      letter-spacing: 0.08em;
      text-transform: uppercase;
      color: var(--neon-amber);
      margin: 0 0 14px;
    }
    .compare-row {
      display: grid;
      grid-template-columns: 110px 1fr 140px;
      align-items: center;
      gap: 12px;
      margin-bottom: 12px;
    }
    .compare-row:last-child { margin-bottom: 0; }
    .goal-wrap { margin-top: 16px; padding-top: 14px; border-top: 1px solid rgba(255, 122, 26, 0.14); }
    .goal-head { display: flex; justify-content: space-between; font-size: 12px; margin-bottom: 8px; gap: 12px; flex-wrap: wrap; }
    .bar-track {
      height: 14px;
      background: rgba(255, 122, 26, 0.08);
      border-radius: 999px;
      overflow: hidden;
      border: 1px solid rgba(255, 122, 26, 0.16);
    }
    .bar-base {
      height: 100%;
      background: rgba(140, 115, 101, 0.65);
      border-radius: 999px;
    }
    .bar-best {
      height: 100%;
      background: linear-gradient(90deg, #B83800, #FF7A1A, #FFF3D6);
      box-shadow: 0 0 14px rgba(255, 122, 26, 0.65);
      border-radius: 999px;
    }
    .chart-wrap { margin-bottom: 24px; }
    .chart-svg { width: 100%; height: auto; display: block; }
    .chart-legend {
      display: flex;
      gap: 18px;
      flex-wrap: wrap;
      font-family: var(--mono);
      font-size: 11px;
      color: var(--text-muted);
      margin-top: 8px;
    }
    .dot { display: inline-block; width: 9px; height: 9px; border-radius: 50%; margin-right: 6px; vertical-align: middle; }
    .dot-base { background: #FFF3D6; border: 1.5px solid #FF7A1A; }
    .dot-keep { background: #FF7A1A; border: 1.5px solid #FFF3D6; }
    .dot-rev { background: #160D08; border: 1.5px solid #8C7365; }
    .empty-chart { padding: 32px; text-align: center; color: var(--text-muted); font-family: var(--mono); font-size: 13px; }
    .table-wrap { overflow-x: auto; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th {
      text-align: left;
      padding: 10px 10px;
      font-family: var(--mono);
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      color: var(--text-muted);
      border-bottom: 1px solid var(--border-dim);
      white-space: nowrap;
    }
    td {
      padding: 11px 10px;
      border-bottom: 1px solid rgba(255, 122, 26, 0.1);
      vertical-align: top;
    }
    tr:last-child td { border-bottom: none; }
    .mono { font-family: var(--mono); }
    .num { text-align: right; white-space: nowrap; }
    .muted { color: var(--text-muted); }
    .gain-pos { color: var(--neon-core); }
    .pass { color: #A6E3A1; }
    .fail { color: #FF6B57; }
    .hyp-title { color: var(--text-body); font-weight: 500; }
    .hyp-reason { color: var(--text-muted); font-size: 12px; margin-top: 2px; }
    .badge {
      display: inline-block;
      padding: 2px 8px;
      border-radius: 999px;
      font-family: var(--mono);
      font-size: 11px;
      letter-spacing: 0.05em;
      white-space: nowrap;
    }
    .badge-keep {
      background: rgba(255, 122, 26, 0.2);
      color: var(--neon-core);
      border: 1px solid rgba(255, 122, 26, 0.7);
      box-shadow: 0 0 10px rgba(255, 122, 26, 0.25);
    }
    .badge-base {
      background: rgba(255, 243, 214, 0.1);
      color: var(--neon-core);
      border: 1px solid rgba(255, 243, 214, 0.35);
    }
    .badge-revert {
      background: rgba(140, 115, 101, 0.12);
      color: var(--text-muted);
      border: 1px solid rgba(140, 115, 101, 0.35);
    }
    .meta-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
      gap: 12px;
      margin-top: 24px;
    }
    .code-pill {
      display: block;
      margin-top: 4px;
      padding: 8px 10px;
      background: var(--bg-void);
      border: 1px solid rgba(255, 122, 26, 0.18);
      border-radius: 8px;
      font-family: var(--mono);
      font-size: 12px;
      color: var(--text-body);
      overflow-wrap: anywhere;
    }
    .footer {
      margin-top: 28px;
      font-family: var(--mono);
      font-size: 11px;
      color: var(--text-muted);
      display: flex;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 8px;
    }
  </style>
</head>
<body>
  <main class="wrap">
    <div class="eyebrow">✦ NEON OPTIMIZE · BENCHMARK REPORT</div>
    <h1>${escapeHtml(config.repoName)} — ${escapeHtml(config.target)}</h1>
    <p class="subtitle">
      Direction: <span class="mono">${config.direction === 'higher' ? 'higher is better' : 'lower is better'}</span> ·
      Sampling: <span class="mono">${config.warmup} warmup + ${config.runs} measured runs</span> ·
      Min Keep Threshold: <span class="mono">${config.minGainPct}%</span>
    </p>

    <section class="kpi-grid">
      <div class="card card-hero">
        <div class="kpi-label">Cumulative Improvement</div>
        <div class="kpi-val kpi-hero">${totalGain >= 0 ? '+' : ''}${totalGain}%</div>
        <div class="kpi-sub">Delta: ${escapeHtml(deltaSigned)}</div>
      </div>
      <div class="card">
        <div class="kpi-label">Baseline Median</div>
        <div class="kpi-val">${escapeHtml(baseline ? formatNum(baseline.stats.median, config.unit) : '—')}</div>
        <div class="kpi-sub">p95: ${escapeHtml(baseline ? formatNum(baseline.stats.p95, config.unit) : '—')} · CV ${baseline ? baseline.stats.cvPct : '—'}%</div>
      </div>
      <div class="card">
        <div class="kpi-label">Best Kept Median</div>
        <div class="kpi-val">${escapeHtml(best ? formatNum(best.stats.median, config.unit) : '—')}</div>
        <div class="kpi-sub">p95: ${escapeHtml(best ? formatNum(best.stats.p95, config.unit) : '—')} · Commit ${escapeHtml(best?.commit || '—')}</div>
      </div>
      <div class="card">
        <div class="kpi-label">Experiments</div>
        <div class="kpi-val">${keptCount} <span class="muted" style="font-size:16px">kept</span> / ${revertedCount} <span class="muted" style="font-size:16px">reverted</span></div>
        <div class="kpi-sub">${entries.filter((e) => e.kind !== 'baseline').length} total candidates tested</div>
      </div>
    </section>

    <section class="card" style="margin-bottom:24px">
      <h2 class="section-title">Before vs. After</h2>
      <div class="compare-row">
        <span class="mono muted">Baseline</span>
        <div class="bar-track"><div class="bar-base" style="width:${baseBarPct.toFixed(1)}%"></div></div>
        <span class="mono num">${escapeHtml(baseline ? formatNum(baseline.stats.median, config.unit) : '—')}</span>
      </div>
      <div class="compare-row">
        <span class="mono" style="color:var(--neon-core)">Best Kept</span>
        <div class="bar-track"><div class="bar-best" style="width:${bestBarPct.toFixed(1)}%"></div></div>
        <span class="mono num" style="color:var(--neon-core)">${escapeHtml(best ? formatNum(best.stats.median, config.unit) : '—')}</span>
      </div>
      ${buildGoalProgressHtml(config, totalGain)}
    </section>

    <section class="card chart-wrap">
      <h2 class="section-title">Optimization Trajectory</h2>
      ${buildTrajectorySvg(config, entries)}
      <div class="chart-legend">
        <span><i class="dot dot-base"></i>Baseline</span>
        <span><i class="dot dot-keep"></i>Kept Frontier</span>
        <span><i class="dot dot-rev"></i>Reverted Candidate</span>
      </div>
    </section>

    <section class="card">
      <h2 class="section-title">Experiment Ledger</h2>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>#</th>
              <th>Hypothesis</th>
              <th class="num">Median</th>
              <th class="num">p95</th>
              <th class="num">CV%</th>
              <th class="num">vs Best</th>
              <th class="num">vs Base</th>
              <th>Tests</th>
              <th>Verdict</th>
              <th>Commit</th>
            </tr>
          </thead>
          <tbody>
            ${rowsHtml || '<tr><td colspan="10" class="muted mono">No runs recorded yet.</td></tr>'}
          </tbody>
        </table>
      </div>
    </section>

    <section class="meta-grid">
      <div class="card">
        <div class="kpi-label">Benchmark Command</div>
        <code class="code-pill">${escapeHtml(config.benchCmd)}</code>
      </div>
      <div class="card">
        <div class="kpi-label">Regression Gate</div>
        <code class="code-pill">${escapeHtml(config.testCmd || 'none configured')}</code>
      </div>
      <div class="card">
        <div class="kpi-label">Metric Extractor</div>
        <code class="code-pill">${escapeHtml(config.metricMode)} (${escapeHtml(config.unit || 'units')})</code>
      </div>
    </section>

    <footer class="footer">
      <span>Generated by Neon Optimize (zero-dependency deterministic harness)</span>
      <span>Updated ${escapeHtml(new Date().toISOString())}</span>
    </footer>
  </main>
</body>
</html>
`;
  fs.writeFileSync(htmlReportPath, html, 'utf8');
}

function writeAllReports(config, entries, paths) {
  writeReport(config, entries, paths.reportPath);
  writeHtmlReport(config, entries, paths.htmlReportPath);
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
  init      Initialize .neon-optimize/config.json, REPORT.md, and REPORT.html
            --target <latency|throughput|build-time|bundle-size|cost|core-web-vitals|memory>
            --bench "<exact benchmark command>"
            --test "<exact test command>" (optional, strongly recommended)
            --metric <wall-ms|regex:<pat>|json:<dot.path>|bytes:<path>|gzip-bytes:<path>>
            --direction <lower|higher> (default: lower)
            --unit "<label>" (default: ms)
            --runs <N> (default: 3)
            --warmup <N> (default: 1)
            --min-gain <pct> (default: 2.0)
            --goal-pct <pct> (optional target cumulative improvement %, e.g. 50)
            --cwd <repo-dir> (default: .)

  baseline  Verify tests pass, run benchmark N times, and lock baseline metrics
            [--cwd <repo-dir>]

  eval      Run tests + benchmark for a single candidate change and decide KEEP or REVERT
            --hypothesis "<concise description of change>"
            [--auto-revert] (reverts tracked git changes on REVERT verdict)
            [--cwd <repo-dir>]

  report    Regenerate .neon-optimize/REPORT.md and self-contained visual REPORT.html
            [--out <custom-path.html>]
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
    goalPct: flags['goal-pct'] !== undefined ? Number(flags['goal-pct']) : null,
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
  writeAllReports(config, readLedger(paths.ledgerPath), paths);
  console.log(
    JSON.stringify(
      { ok: true, action: 'init', configPath: paths.configPath, reportPath: paths.reportPath, htmlReportPath: paths.htmlReportPath, config },
      null,
      2
    )
  );
  process.exit(0);
}

if (!fs.existsSync(paths.configPath)) {
  console.error(`Error: ${paths.configPath} not found. Run "init" first.`);
  process.exit(1);
}
const config = JSON.parse(fs.readFileSync(paths.configPath, 'utf8'));

if (command === 'report') {
  const entries = readLedger(paths.ledgerPath);
  const outHtml = flags.out ? path.resolve(cwd, flags.out) : paths.htmlReportPath;
  writeReport(config, entries, paths.reportPath);
  writeHtmlReport(config, entries, outHtml);
  console.log(
    JSON.stringify(
      { ok: true, action: 'report', reportPath: paths.reportPath, htmlReportPath: outHtml, entries: entries.length },
      null,
      2
    )
  );
  process.exit(0);
}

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
        goalPct: config.goalPct ?? null,
        goalMet: config.goalPct ? cumulativeGainPct >= config.goalPct : null,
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
  writeAllReports(config, [entry], paths);

  const warning =
    stats.cvPct > 5
      ? `High benchmark variance detected (CV=${stats.cvPct}%). Consider increasing --runs, closing heavy background apps, or pinning fixed fixtures.`
      : null;

  console.log(
    JSON.stringify(
      { ok: true, action: 'baseline', entry, warning, reportPath: paths.reportPath, htmlReportPath: paths.htmlReportPath },
      null,
      2
    )
  );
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
  writeAllReports(config, allEntries, paths);

  const bestAfter = verdict === 'KEEP' ? entry : best;
  const cumulativeGainPct = computeGainPct(baseline.stats.median, bestAfter.stats.median, config.direction);
  const goalMet = config.goalPct ? cumulativeGainPct >= config.goalPct : null;

  console.log(
    JSON.stringify(
      {
        ok: true,
        action: 'eval',
        verdict,
        reason,
        cumulativeGainPct,
        goalPct: config.goalPct ?? null,
        goalMet,
        entry,
        testFailureTail,
        reportPath: paths.reportPath,
        htmlReportPath: paths.htmlReportPath,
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
