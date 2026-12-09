/**
 * eval-watchtower · Local & GitHub Actions CI Gate
 *
 * Zero-dependency CI runner that enforces:
 *   1. Fault-injection baseline (38 cases)
 *   2. Round 1 extreme stress test (must report EXPOSED 0)
 *   3. Round 2 adversarial stress test (must report EXPOSED 0)
 *   4. Real-disk file-layer stress test (42 assertions)
 *   5. End-to-end sample directory inspection
 *   6. End-to-end in-memory demo
 *   7. Repository hygiene & sanitization check (no local paths / leftover temp files)
 *   8. Bilingual README & bundled Agent Skill presence check
 */

import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

const CHECKS = [
  {
    name: 'Baseline fault-injection tests (38 cases)',
    args: ['tests/fault-injection.mjs'],
    mustMatch: [/0 失败/],
  },
  {
    name: 'Round 1 extreme stress gate (EXPOSED 0 required)',
    args: ['tests/extreme-stress.mjs'],
    mustMatch: [/EXPOSED 0\b/],
  },
  {
    name: 'Round 2 adversarial stress gate (EXPOSED 0 required)',
    args: ['tests/extreme-stress-round2.mjs'],
    mustMatch: [/EXPOSED 0\b/],
  },
  {
    name: 'File-layer stress tests (42 assertions)',
    args: ['tests/file-stress.mjs'],
    mustMatch: [/0 失败/],
  },
  {
    name: 'Real local directory inspection (examples/sample-run)',
    args: ['src/cli.mjs', 'inspect', '--dir', 'examples/sample-run'],
    mustMatch: [/QC 放行/, /avg@2/],
  },
  {
    name: 'End-to-end in-memory demo',
    args: ['src/cli.mjs', 'demo'],
    mustMatch: [/QC 放行/, /avg@2 = 0\.625/],
  },
];

function runNodeCheck(check) {
  const start = Date.now();
  const proc = spawnSync(process.execPath, check.args, {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  const elapsedMs = Date.now() - start;
  const combined = `${proc.stdout ?? ''}\n${proc.stderr ?? ''}`;

  if (proc.status !== 0) {
    return {
      ok: false,
      elapsedMs,
      detail: `exit code ${proc.status}\n${combined.slice(-800)}`,
    };
  }
  for (const regex of check.mustMatch ?? []) {
    if (!regex.test(combined)) {
      return {
        ok: false,
        elapsedMs,
        detail: `expected output to match ${regex}`,
      };
    }
  }
  return { ok: true, elapsedMs, detail: 'ok' };
}

function walkFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

function runHygieneCheck() {
  const start = Date.now();
  const issues = [];
  const requiredFiles = [
    'README.md',
    'README.zh-CN.md',
    'LICENSE',
    'package.json',
    '.github/workflows/ci.yml',
    'skills/eval-pipeline-architect/SKILL.md',
  ];

  for (const rel of requiredFiles) {
    try {
      const st = statSync(join(ROOT, rel));
      if (!st.isFile() || st.size === 0) issues.push(`missing or empty required file: ${rel}`);
    } catch {
      issues.push(`missing required file: ${rel}`);
    }
  }

  const forbiddenPatterns = [
    { label: 'Windows user path', regex: /[A-Za-z]:\\Users\\/ },
    { label: 'Local desktop path', regex: /HuaweiMoveData/ },
    { label: 'macOS user path', regex: /\/Users\/[A-Za-z0-9._-]+\// },
  ];

  for (const file of walkFiles(ROOT)) {
    const rel = relative(ROOT, file).replace(/\\/g, '/');
    if (rel === 'scripts/ci-check.mjs') continue;
    if (rel.endsWith('.tmp') || rel === 'report.json') {
      issues.push(`leftover temporary artifact: ${rel}`);
      continue;
    }
    const content = readFileSync(file, 'utf8');
    for (const rule of forbiddenPatterns) {
      if (rule.regex.test(content)) {
        issues.push(`${rule.label} found in ${rel}`);
      }
    }
  }

  const elapsedMs = Date.now() - start;
  return {
    ok: issues.length === 0,
    elapsedMs,
    detail: issues.length === 0 ? 'ok' : issues.join('; '),
  };
}

console.log('======================================================================');
console.log(' eval-watchtower · CI Gate Runner');
console.log(` Node ${process.version} | ${process.platform} (${process.arch})`);
console.log('======================================================================\n');

let passed = 0;
let failed = 0;

for (const check of CHECKS) {
  const result = runNodeCheck(check);
  if (result.ok) {
    passed += 1;
    console.log(`  [PASS] ${check.name} (${result.elapsedMs}ms)`);
  } else {
    failed += 1;
    console.error(`  [FAIL] ${check.name} (${result.elapsedMs}ms)`);
    console.error(`         ${result.detail}`);
  }
}

const hygiene = runHygieneCheck();
if (hygiene.ok) {
  passed += 1;
  console.log(`  [PASS] Repository hygiene, bilingual README & Skill check (${hygiene.elapsedMs}ms)`);
} else {
  failed += 1;
  console.error(`  [FAIL] Repository hygiene, bilingual README & Skill check (${hygiene.elapsedMs}ms)`);
  console.error(`         ${hygiene.detail}`);
}

console.log('\n======================================================================');
console.log(` CI Summary: ${passed} passed / ${failed} failed (total ${passed + failed} gates)`);
console.log('======================================================================');

process.exit(failed === 0 ? 0 : 1);
