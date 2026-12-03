#!/usr/bin/env node
/**
 * Neon Optimize — Zero-Dependency Repo & Stack Recon Script
 * Inspects a target repository and emits structured JSON with:
 *   - git state (branch, clean status, remote)
 *   - detected languages, frameworks, package manager, build/test/bench scripts
 *   - available local CLI benchmarking tools
 *   - tailored candidate benchmark & test commands per optimization target
 *
 * Usage:
 *   node detect-stack.mjs [target-dir]
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

const targetArg = process.argv[2] || '.';
const ROOT = path.resolve(process.cwd(), targetArg);

if (!fs.existsSync(ROOT) || !fs.statSync(ROOT).isDirectory()) {
  console.error(JSON.stringify({ error: `Target directory not found: ${ROOT}` }, null, 2));
  process.exit(1);
}

function exists(rel) {
  return fs.existsSync(path.join(ROOT, rel));
}

function readJsonSafe(rel) {
  const full = path.join(ROOT, rel);
  if (!fs.existsSync(full)) return null;
  try {
    return JSON.parse(fs.readFileSync(full, 'utf8'));
  } catch {
    return null;
  }
}

function readTextSafe(rel, maxBytes = 16384) {
  const full = path.join(ROOT, rel);
  if (!fs.existsSync(full)) return '';
  try {
    const buf = fs.readFileSync(full);
    return buf.subarray(0, maxBytes).toString('utf8');
  } catch {
    return '';
  }
}

function runGit(args) {
  try {
    return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}

function hasTool(cmd) {
  const res = spawnSync(process.platform === 'win32' ? 'where' : 'which', [cmd], {
    stdio: 'ignore'
  });
  return res.status === 0;
}

// 1. Git metadata
const isGitRepo = exists('.git') || runGit(['rev-parse', '--is-inside-work-tree']) === 'true';
const git = isGitRepo
  ? {
      isGitRepo: true,
      branch: runGit(['rev-parse', '--abbrev-ref', 'HEAD']) || 'unknown',
      commit: runGit(['rev-parse', '--short', 'HEAD']) || 'uncommitted',
      remote: runGit(['config', '--get', 'remote.origin.url']) || '',
      isClean: (runGit(['status', '--porcelain']) || '').length === 0
    }
  : { isGitRepo: false, branch: null, commit: null, remote: '', isClean: null };

// 2. Ecosystem & Framework detection
const ecosystems = new Set();
const frameworks = new Set();
let packageManager = null;

const pkg = readJsonSafe('package.json');
const allJsDeps = pkg
  ? { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}), ...(pkg.peerDependencies || {}) }
  : {};

if (pkg) {
  ecosystems.add('node');
  if (exists('tsconfig.json') || allJsDeps.typescript) ecosystems.add('typescript');
  if (exists('pnpm-lock.yaml')) packageManager = 'pnpm';
  else if (exists('yarn.lock')) packageManager = 'yarn';
  else if (exists('bun.lockb') || exists('bun.lock')) packageManager = 'bun';
  else packageManager = 'npm';

  if (allJsDeps.next) frameworks.add('nextjs');
  if (allJsDeps.vite) frameworks.add('vite');
  if (allJsDeps.react) frameworks.add('react');
  if (allJsDeps.vue || allJsDeps.nuxt) frameworks.add(allJsDeps.nuxt ? 'nuxt' : 'vue');
  if (allJsDeps.svelte || allJsDeps['@sveltejs/kit']) frameworks.add('svelte');
  if (allJsDeps.astro) frameworks.add('astro');
  if (allJsDeps.express || allJsDeps.fastify || allJsDeps.hono || allJsDeps.koa) {
    if (allJsDeps.express) frameworks.add('express');
    if (allJsDeps.fastify) frameworks.add('fastify');
    if (allJsDeps.hono) frameworks.add('hono');
    if (allJsDeps.koa) frameworks.add('koa');
  }
  if (allJsDeps['@playwright/test'] || allJsDeps.playwright) frameworks.add('playwright');
  if (allJsDeps.vitest) frameworks.add('vitest');
  if (allJsDeps.jest) frameworks.add('jest');
  if (allJsDeps.tailwindcss) frameworks.add('tailwind');
  if (allJsDeps.ai || allJsDeps['@google/genai'] || allJsDeps.openai || allJsDeps['@anthropic-ai/sdk']) {
    frameworks.add('ai-sdk');
  }
}

const pyproject = readTextSafe('pyproject.toml');
const requirements = readTextSafe('requirements.txt');
if (pyproject || requirements || exists('setup.py')) {
  ecosystems.add('python');
  if (!packageManager) {
    if (exists('uv.lock') || pyproject.includes('[tool.uv]')) packageManager = 'uv';
    else if (exists('poetry.lock') || pyproject.includes('[tool.poetry]')) packageManager = 'poetry';
    else packageManager = 'pip';
  }
  const pyCombined = `${pyproject}\n${requirements}`.toLowerCase();
  if (pyCombined.includes('fastapi')) frameworks.add('fastapi');
  if (pyCombined.includes('django')) frameworks.add('django');
  if (pyCombined.includes('flask')) frameworks.add('flask');
  if (pyCombined.includes('pytest')) frameworks.add('pytest');
  if (pyCombined.includes('google-genai') || pyCombined.includes('openai') || pyCombined.includes('anthropic')) {
    frameworks.add('ai-sdk');
  }
}

if (exists('go.mod')) {
  ecosystems.add('go');
  if (!packageManager) packageManager = 'go';
}
if (exists('Cargo.toml')) {
  ecosystems.add('rust');
  if (!packageManager) packageManager = 'cargo';
}
if (exists('Dockerfile') || exists('docker-compose.yml') || exists('compose.yaml')) {
  ecosystems.add('docker');
}
if (exists('index.html') || exists('public/index.html') || exists('src/index.html')) {
  ecosystems.add('web-ui');
}

// 3. Detect build / test / typecheck / bench commands
const runPrefix =
  packageManager === 'pnpm'
    ? 'pnpm'
    : packageManager === 'yarn'
      ? 'yarn'
      : packageManager === 'bun'
        ? 'bun run'
        : 'npm run';

const scripts = pkg?.scripts || {};
const detectedCommands = {
  build: null,
  test: null,
  typecheck: null,
  lint: null,
  bench: null,
  dev: null
};

if (pkg) {
  if (scripts.build) detectedCommands.build = `${runPrefix} build`;
  if (scripts.test && !scripts.test.includes('no test specified')) {
    detectedCommands.test = packageManager === 'npm' ? 'npm test' : `${runPrefix} test`;
  }
  if (scripts.typecheck) detectedCommands.typecheck = `${runPrefix} typecheck`;
  else if (scripts['type-check']) detectedCommands.typecheck = `${runPrefix} type-check`;
  else if (ecosystems.has('typescript')) detectedCommands.typecheck = 'npx tsc --noEmit';

  if (scripts.lint) detectedCommands.lint = `${runPrefix} lint`;
  if (scripts.dev) detectedCommands.dev = `${runPrefix} dev`;
  else if (scripts.start) detectedCommands.dev = `${runPrefix} start`;

  for (const key of ['bench', 'benchmark', 'perf', 'profile', 'lighthouse']) {
    if (scripts[key]) {
      detectedCommands.bench = `${runPrefix} ${key}`;
      break;
    }
  }
}

if (!detectedCommands.test && ecosystems.has('python')) {
  detectedCommands.test = packageManager === 'uv' ? 'uv run pytest' : 'pytest';
}
if (!detectedCommands.test && ecosystems.has('go')) {
  detectedCommands.test = 'go test ./...';
  detectedCommands.build = detectedCommands.build || 'go build ./...';
  detectedCommands.bench = detectedCommands.bench || 'go test -bench=. -benchmem ./...';
}
if (!detectedCommands.test && ecosystems.has('rust')) {
  detectedCommands.test = 'cargo test';
  detectedCommands.build = detectedCommands.build || 'cargo build --release';
  detectedCommands.bench = detectedCommands.bench || 'cargo bench';
}

// Combined recommended regression gate
const gateParts = [];
if (detectedCommands.test) gateParts.push(detectedCommands.test);
if (detectedCommands.typecheck) gateParts.push(detectedCommands.typecheck);
const recommendedTestGate = gateParts.length > 0 ? gateParts.join(' && ') : null;

// 4. Detect build output dirs for bundle size benchmarking
const bundleDirCandidates = [
  '.next/static',
  'dist',
  'build',
  'out',
  '.svelte-kit/output/client',
  '.output/public'
];
const detectedBundleDir =
  bundleDirCandidates.find((d) => exists(d)) ||
  (frameworks.has('nextjs')
    ? '.next/static'
    : frameworks.has('vite')
      ? 'dist'
      : frameworks.has('astro')
        ? 'dist'
        : null);

// 5. Available local tools
const toolList = [
  'node',
  'python3',
  'curl',
  'hyperfine',
  'autocannon',
  'wrk',
  'hey',
  'ab',
  'k6',
  'lighthouse',
  'docker',
  'gh',
  'go',
  'cargo'
];
const availableTools = toolList.filter(hasTool);

// 6. Tailored benchmark suggestions per target
const isWebApp =
  frameworks.has('nextjs') ||
  frameworks.has('vite') ||
  frameworks.has('react') ||
  frameworks.has('vue') ||
  frameworks.has('nuxt') ||
  frameworks.has('svelte') ||
  frameworks.has('astro') ||
  ecosystems.has('web-ui');

const suggestedBenchmarks = {
  'build-time': detectedCommands.build
    ? {
        benchCmd: detectedCommands.build,
        metricMode: 'wall-ms',
        direction: 'lower',
        unit: 'ms',
        notes: 'Measures full build wall-clock duration in milliseconds.'
      }
    : null,
  'bundle-size':
    detectedCommands.build && detectedBundleDir
      ? {
          benchCmd: detectedCommands.build,
          metricMode: `gzip-bytes:${detectedBundleDir}`,
          direction: 'lower',
          unit: 'bytes (gzip)',
          notes: `Runs build then sums gzipped bytes across ${detectedBundleDir}.`
        }
      : ecosystems.has('docker')
        ? {
            benchCmd: 'docker build -t neon-opt-bench . && docker image inspect neon-opt-bench --format "{{.Size}}"',
            metricMode: 'regex:^(\\d+)$',
            direction: 'lower',
            unit: 'bytes',
            notes: 'Measures Docker image size in bytes.'
          }
        : null,
  latency: detectedCommands.bench
    ? {
        benchCmd: detectedCommands.bench,
        metricMode: 'wall-ms',
        direction: 'lower',
        unit: 'ms',
        notes: 'Uses existing project benchmark script.'
      }
    : {
        benchCmd: availableTools.includes('curl')
          ? 'curl -s -o /dev/null -w "latency_s=%{time_total}\\n" http://localhost:3000/api/health'
          : 'node .neon-optimize/bench.mjs',
        metricMode: availableTools.includes('curl') ? 'regex:latency_s=([\\d.]+)' : 'regex:p95_ms=([\\d.]+)',
        direction: 'lower',
        unit: availableTools.includes('curl') ? 's' : 'ms',
        notes: 'Replace URL/endpoint or scaffold a repeatable .neon-optimize/bench.mjs script.'
      },
  throughput: availableTools.includes('autocannon')
    ? {
        benchCmd: 'autocannon -d 10 -c 20 --json http://localhost:3000/',
        metricMode: 'json:requests.average',
        direction: 'higher',
        unit: 'req/s',
        notes: '10s load test at 20 concurrent connections via autocannon.'
      }
    : {
        benchCmd: 'node .neon-optimize/bench-throughput.mjs',
        metricMode: 'regex:ops_per_sec=([\\d.]+)',
        direction: 'higher',
        unit: 'ops/s',
        notes: 'Scaffold a zero-dependency Node throughput harness in .neon-optimize/.'
      },
  'core-web-vitals':
    isWebApp && availableTools.includes('lighthouse')
      ? {
          benchCmd:
            'lighthouse http://localhost:3000 --only-categories=performance --chrome-flags="--headless=new --no-sandbox" --output=json --quiet',
          metricMode: 'json:audits.largest-contentful-paint.numericValue',
          direction: 'lower',
          unit: 'ms (LCP)',
          notes: 'Measures Lighthouse Largest Contentful Paint (ms) against local server.'
        }
      : null,
  cost: {
    benchCmd: 'node .neon-optimize/bench-cost.mjs',
    metricMode: 'regex:cost_units=([\\d.]+)',
    direction: 'lower',
    unit: 'tokens or USD',
    notes: 'Measure deterministic LLM token count, DB reads, or cloud compute cost on fixed fixture inputs.'
  },
  memory: {
    benchCmd: 'node .neon-optimize/bench-memory.mjs',
    metricMode: 'regex:peak_mb=([\\d.]+)',
    direction: 'lower',
    unit: 'MB',
    notes: 'Measure peak RSS / heap MB under a fixed workload.'
  }
};

const result = {
  repoName: pkg?.name || path.basename(ROOT),
  rootPath: ROOT,
  git,
  ecosystems: [...ecosystems],
  frameworks: [...frameworks],
  packageManager,
  isWebApp,
  visualRegressionRecommended: isWebApp,
  detectedCommands,
  recommendedTestGate,
  detectedBundleDir,
  availableTools,
  suggestedBenchmarks
};

console.log(JSON.stringify(result, null, 2));
