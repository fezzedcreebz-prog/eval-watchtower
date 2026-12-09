#!/usr/bin/env node
/**
 * eval-watchtower · tests/file-stress.mjs
 *
 * 文件层极端测试：真实磁盘、真实子进程、真实 12MB 日志。
 *
 * 覆盖 7 类场景：
 *   1. 真实目录端到端（freeze → inspect → --out 报告可复读）
 *   2. 题目文件被篡改 1 字节 → 冻结硬拦截且退出码非 0
 *   3. 坏 JSON / 半截截断 / 空文件 → E_INVALID_JSON / E_FILE_EMPTY，绝不假通过
 *   4. 日志藏假密钥 → CREDENTIAL_LEAK、safeToShare=false，导出报告零明文
 *   5. 并发写盘（Promise.all + 6 个子进程）→ 目标始终是完整合法 JSON、无残留临时文件
 *   6. 12MB 超大日志，假密钥藏在末尾 → 扫描耗时 / 内存增量 / 不 OOM
 *   7. 中文与空格路径 + ../ 越界路径 + 目录联接越界防护
 *
 * 所有临时文件都在 os.tmpdir() 的独立沙盒中，finally 清理，不弄脏仓库。
 * 任何断言失败都会让脚本以非 0 退出码结束。
 */

import { spawn, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';
import {
  FILE_IO_DEFAULTS,
  collectDatasetFiles,
  readJsonStrict,
  readTextBounded,
  atomicWriteJson,
} from '../src/fileIO.mjs';
import { hashContent, verifyFreezeManifest } from '../src/ledger.mjs';
import { inspectRun } from '../src/watchdog.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const CLI = join(ROOT, 'src', 'cli.mjs');
const SAMPLE = join(ROOT, 'examples', 'sample-run');
const ZERO_TIME = Date.UTC(2026, 0, 20, 2, 0, 0);

let passed = 0;
let failed = 0;
const failures = [];
const metrics = {};

function section(number, title) {
  console.log(`\n▌ ${number}. ${title}`);
}

function ok(name) {
  passed += 1;
  console.log(`  ✓ ${name}`);
}

function bad(name, error) {
  failed += 1;
  failures.push({ name, error });
  console.log(`  ✗ ${name}`);
  console.log(`      ${error?.stack ?? error}`);
}

function check(name, fn) {
  try {
    fn();
    ok(name);
  } catch (error) {
    bad(name, error);
  }
}

async function checkAsync(name, fn) {
  try {
    await fn();
    ok(name);
  } catch (error) {
    bad(name, error);
  }
}

function expect(condition, message) {
  if (!condition) throw new Error(message);
}

function expectEqual(actual, expected, label) {
  if (actual !== expected) {
    throw new Error(`${label}：期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`);
  }
}

function expectClose(actual, expected, tolerance, label) {
  if (!Number.isFinite(actual) || Math.abs(actual - expected) > tolerance) {
    throw new Error(`${label}：期望约 ${expected}，实际 ${String(actual)}`);
  }
}

function expectErrorCode(fn, code, label) {
  try {
    fn();
  } catch (error) {
    expectEqual(error?.code, code, label);
    return error;
  }
  throw new Error(`${label}：期望抛出 ${code}，实际没有抛错`);
}

function runCli(args, options = {}) {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd: options.cwd ?? ROOT,
    encoding: 'utf8',
    timeout: options.timeout ?? 180_000,
    windowsHide: true,
    env: { ...process.env, ...(options.env ?? {}) },
  });
  if (result.error) throw result.error;
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

function runNodeAsync(script, args, options = {}) {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [script, ...args], {
      cwd: options.cwd ?? ROOT,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...(options.env ?? {}) },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.on('error', (error) => resolvePromise({ status: null, stdout, stderr: String(error) }));
    child.on('close', (code) => resolvePromise({ status: code, stdout, stderr }));
  });
}

function combined(result) {
  return `${result.stdout}\n${result.stderr}`;
}

function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, 'utf8'));
}

function copyDirRecursive(src, dst) {
  mkdirSync(dst, { recursive: true });
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    const srcPath = join(src, entry.name);
    const dstPath = join(dst, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, dstPath);
    } else if (entry.isFile()) {
      copyFileSync(srcPath, dstPath);
    }
  }
}

function copySample(name, sandbox) {
  const target = join(sandbox, name);
  copyDirRecursive(SAMPLE, target);
  return target;
}

function listTemporaryFiles(directory, targetName) {
  return readdirSync(directory).filter((name) => (
    name.startsWith(`.${targetName}.`) && name.endsWith('.tmp')
  ));
}

async function main(sandbox) {
  console.log('══════════════════════════════════════════════════════════════════════');
  console.log(' eval-watchtower · 文件层极端测试（真实磁盘 / 真实子进程 / 12MB 日志）');
  console.log(` 沙盒：${sandbox}`);
  console.log('══════════════════════════════════════════════════════════════════════');

  /* ------------------------------------------------------------------ *
   * 1. 真实目录端到端
   * ------------------------------------------------------------------ */
  section(1, '真实目录端到端：freeze → inspect --dir → --out 报告可复读');

  const e2eRun = copySample('run-e2e', sandbox);
  const freezeResult = runCli([
    'freeze',
    '--dataset', join(e2eRun, 'dataset'),
    '--out', join(e2eRun, 'manifest.json'),
  ]);
  check('freeze 真实扫描退出码 0', () => {
    expectEqual(freezeResult.status, 0, 'freeze 退出码');
    expect(combined(freezeResult).includes('冻结完成'), '缺少冻结完成提示');
  });

  check('freeze 生成的清单包含 1 个文件与 64 位 SHA-256', () => {
    const manifest = readJson(join(e2eRun, 'manifest.json'));
    expectEqual(manifest.algorithm, 'sha256', 'algorithm');
    expectEqual(manifest.fileCount, 1, 'fileCount');
    expectEqual(Object.keys(manifest.files).length, 1, 'files 数量');
    expect(/^[a-f0-9]{64}$/.test(manifest.files['demo-suite-a.jsonl']), '哈希不是 64 位小写 hex');
  });

  check('重新冻结的哈希与仓库样例 manifest 完全一致', () => {
    const regenerated = readJson(join(e2eRun, 'manifest.json'));
    const original = readJson(join(SAMPLE, 'manifest.json'));
    expectEqual(
      JSON.stringify(regenerated.files),
      JSON.stringify(original.files),
      'manifest.files',
    );
  });

  const reportPath = join(e2eRun, 'report.json');
  const inspectResult = runCli([
    'inspect',
    '--dir', e2eRun,
    '--out', reportPath,
    '--now', String(ZERO_TIME),
  ]);
  check('inspect 真实目录退出码 0', () => {
    expectEqual(inspectResult.status, 0, 'inspect 退出码');
  });
  check('inspect 输出冻结通过 / diff / 看门狗 / QC 放行 / avg@k', () => {
    const text = inspectResult.stdout;
    expect(text.includes('冻结校验通过'), '缺少冻结校验通过');
    expect(text.includes('judge.model'), '缺少配置 diff');
    expect(text.includes('只读巡检完成'), '缺少看门狗巡检');
    expect(text.includes('QC 放行'), '缺少 QC 放行');
    expect(text.includes('avg@2 = 0.666667'), '缺少 avg@2 结果');
  });

  check('--out 报告是合法 JSON，且判定为 pass', () => {
    const report = readJson(reportPath);
    expectEqual(report.status, 'pass', 'status');
    expectEqual(report.exitCode, 0, 'exitCode');
    expectEqual(report.checks.freeze.ok, true, 'freeze.ok');
    expectEqual(report.checks.qc.ok, true, 'qc.ok');
    expectEqual(report.checks.watchdog.redaction.safeToShare, true, 'safeToShare');
    expectClose(report.checks.qc.avgAtK, 2 / 3, 1e-12, 'avgAtK');
  });

  check('报告不含本机绝对路径', () => {
    const text = readFileSync(reportPath, 'utf8');
    expect(!text.includes(sandbox), '报告里出现了沙盒绝对路径');
    expect(!text.includes(ROOT), '报告里出现了仓库绝对路径');
  });

  check('不带 --out 的 inspect 也能退出码 0', () => {
    const plain = runCli(['inspect', '--dir', e2eRun]);
    expectEqual(plain.status, 0, 'inspect 退出码');
    expect(plain.stdout.includes('平均分 avg@2'), '缺少最终平均分');
  });

  /* ------------------------------------------------------------------ *
   * 2. 篡改 1 字节
   * ------------------------------------------------------------------ */
  section(2, '题目文件被篡改 1 字节：冻结硬拦截且退出码非 0');

  const tamperRun = copySample('run-tamper', sandbox);
  const tamperFile = join(tamperRun, 'dataset', 'demo-suite-a.jsonl');
  const originalText = readFileSync(tamperFile, 'utf8');
  const tamperedText = originalText.replace('"referenceAnswer":"42"', '"referenceAnswer":"43"');
  writeFileSync(tamperFile, tamperedText, 'utf8');

  const tamperResult = runCli([
    'inspect',
    '--dir', tamperRun,
    '--out', join(tamperRun, 'report.json'),
  ]);
  check('篡改后 inspect 退出码为 5', () => {
    expectEqual(tamperResult.status, 5, '退出码');
  });
  check('输出明确指出冻结失败与哈希不一致', () => {
    const text = combined(tamperResult);
    expect(text.includes('冻结校验失败'), '缺少冻结校验失败');
    expect(text.includes('哈希') || text.includes('mismatch'), '缺少哈希不一致细节');
    expect(text.includes('退出码 5'), '缺少退出码说明');
  });
  check('篡改报告 checks.freeze.ok=false 且带 mismatch 明细', () => {
    const report = readJson(join(tamperRun, 'report.json'));
    expectEqual(report.status, 'fail', 'status');
    expectEqual(report.exitCode, 5, 'exitCode');
    expectEqual(report.checks.freeze.ok, false, 'freeze.ok');
    expectEqual(report.checks.freeze.mismatches.length, 1, 'mismatch 数量');
  });
  check('篡改后最终结论明确拒绝采信本轮成绩', () => {
    expect(tamperResult.stdout.includes('拒绝采信本轮成绩'), '缺少拒绝采信提示');
  });

  /* ------------------------------------------------------------------ *
   * 3. 坏 JSON / 截断 / 空文件
   * ------------------------------------------------------------------ */
  section(3, '坏 JSON / 半截截断 / 空文件：错误码清晰，绝不静默跳过');

  const jsonDir = join(sandbox, 'bad-json');
  mkdirSync(jsonDir, { recursive: true });
  const badJsonPath = join(jsonDir, 'bad.json');
  const truncatedPath = join(jsonDir, 'truncated.json');
  const emptyPath = join(jsonDir, 'empty.json');
  const whitespacePath = join(jsonDir, 'whitespace.json');
  const missingPath = join(jsonDir, 'missing.json');
  const oversizedPath = join(jsonDir, 'oversized.txt');
  writeFileSync(badJsonPath, '{"a": 1,}', 'utf8');
  writeFileSync(truncatedPath, '{"a": [1, 2', 'utf8');
  writeFileSync(emptyPath, '', 'utf8');
  writeFileSync(whitespacePath, '   \n\t ', 'utf8');
  writeFileSync(oversizedPath, 'x'.repeat(4096), 'utf8');

  check('坏 JSON 抛 E_INVALID_JSON', () => {
    expectErrorCode(() => readJsonStrict(badJsonPath), 'E_INVALID_JSON', '坏 JSON');
  });
  check('半截截断 JSON 抛 E_INVALID_JSON 并提示可能截断', () => {
    const error = expectErrorCode(
      () => readJsonStrict(truncatedPath),
      'E_INVALID_JSON',
      '截断 JSON',
    );
    expect(String(error.message).includes('截断'), '缺少截断提示');
  });
  check('空文件抛 E_FILE_EMPTY', () => {
    expectErrorCode(() => readJsonStrict(emptyPath), 'E_FILE_EMPTY', '空文件');
  });
  check('只有空白的 JSON 抛 E_FILE_EMPTY', () => {
    expectErrorCode(() => readJsonStrict(whitespacePath), 'E_FILE_EMPTY', '空白 JSON');
  });
  check('不存在的文件抛 E_FILE_NOT_FOUND', () => {
    expectErrorCode(() => readJsonStrict(missingPath), 'E_FILE_NOT_FOUND', '缺失文件');
  });
  check('超过大小上限抛 E_FILE_TOO_LARGE', () => {
    expectErrorCode(
      () => readTextBounded(oversizedPath, { maxBytes: 1024 }),
      'E_FILE_TOO_LARGE',
      '超大文本',
    );
  });

  const badLedgerRun = copySample('run-bad-ledger', sandbox);
  const badLedgerPath = join(badLedgerRun, 'ledger.json');
  const ledgerText = readFileSync(badLedgerPath, 'utf8');
  writeFileSync(badLedgerPath, ledgerText.slice(0, Math.floor(ledgerText.length / 2)), 'utf8');
  const badLedgerResult = runCli(['inspect', '--dir', badLedgerRun]);
  check('CLI 遇到坏台账退出码非 0，并打印 E_INVALID_JSON', () => {
    expect(badLedgerResult.status !== 0, '退出码不应为 0');
    expect(combined(badLedgerResult).includes('E_INVALID_JSON'), '缺少 E_INVALID_JSON');
  });
  check('CLI 遇到坏台账不会假通过 QC', () => {
    expect(!badLedgerResult.stdout.includes('QC 放行'), '不应出现 QC 放行');
  });

  /* ------------------------------------------------------------------ *
   * 4. 日志藏假密钥
   * ------------------------------------------------------------------ */
  section(4, '真实日志藏假密钥：CREDENTIAL_LEAK、safeToShare=false、报告零明文');

  const leakRun = copySample('run-leak', sandbox);
  const leakReportPath = join(leakRun, 'report.json');
  const fakeSk = 'sk-demo-FAKE1234567890abcdefSECRET';
  const fakeBearer = 'Bearer demoFAKEtokenABCDEFGHIJKLMNOP1234567890';
  appendFileSync(
    join(leakRun, 'runner.log'),
    `\n[debug] request header Authorization: ${fakeBearer}\n[debug] api_key=${fakeSk}\n`,
    'utf8',
  );

  const leakResult = runCli([
    'inspect',
    '--dir', leakRun,
    '--out', leakReportPath,
  ]);
  check('藏密钥后 inspect 退出码为 4', () => {
    expectEqual(leakResult.status, 4, '退出码');
  });
  check('输出包含 CREDENTIAL_LEAK 与 safeToShare=false', () => {
    const text = combined(leakResult);
    expect(text.includes('CREDENTIAL_LEAK'), '缺少 CREDENTIAL_LEAK');
    expect(text.includes('safeToShare=false'), '缺少 safeToShare=false');
  });
  check('控制台不回显原始密钥', () => {
    const text = combined(leakResult);
    expect(!text.includes(fakeSk), '控制台出现 sk 密钥原文');
    expect(!text.includes('demoFAKEtoken'), '控制台出现 Bearer 原文');
  });
  check('--out 报告零明文密钥且带 [REDACTED]', () => {
    const text = readFileSync(leakReportPath, 'utf8');
    expect(!text.includes(fakeSk), '报告出现 sk 密钥原文');
    expect(!text.includes('demoFAKEtoken'), '报告出现 Bearer 原文');
    expect(text.includes('[REDACTED]'), '报告缺少 [REDACTED]');
    const report = JSON.parse(text);
    expectEqual(report.exitCode, 4, 'exitCode');
    expectEqual(report.checks.watchdog.redaction.safeToShare, false, 'safeToShare');
    expect(report.checks.watchdog.redaction.totalMatches >= 2, '命中数应 >= 2');
    expect(
      report.checks.watchdog.alerts.some((alert) => alert.code === 'CREDENTIAL_LEAK'),
      '报告缺少 CREDENTIAL_LEAK 告警',
    );
  });

  /* ------------------------------------------------------------------ *
   * 5. 并发写盘
   * ------------------------------------------------------------------ */
  section(5, '并发写盘：Promise.all + 6 个子进程，目标始终是完整 JSON');

  const concurrentDir = join(sandbox, 'concurrent');
  mkdirSync(concurrentDir, { recursive: true });
  const target = join(concurrentDir, 'state.json');
  const payloads = Array.from({ length: 48 }, (_, index) => ({
    writer: `main-${index}`,
    seq: index,
    items: Array.from({ length: 5 }, (_, itemIndex) => `line-${index}-${itemIndex}`),
    padding: 'x'.repeat(512),
  }));

  await checkAsync('48 路 Promise.all 并发写入全部成功', async () => {
    const results = await Promise.all(payloads.map((payload) => atomicWriteJson(target, payload)));
    expectEqual(results.length, 48, '写入结果数');
    expect(results.every((item) => item.ok === true), '存在失败写入');
  });

  check('并发写入后目标文件可 JSON.parse 且是某一次完整写入', () => {
    const parsed = readJson(target);
    const expected = payloads.find((payload) => payload.writer === parsed.writer);
    expect(expected, `未知 writer：${parsed.writer}`);
    expectEqual(parsed.seq, expected.seq, 'seq');
    expectEqual(JSON.stringify(parsed.items), JSON.stringify(expected.items), 'items');
    expectEqual(parsed.padding.length, 512, 'padding 长度');
  });

  check('并发写入后没有残留 .tmp 临时文件', () => {
    const leftovers = listTemporaryFiles(concurrentDir, 'state.json');
    expectEqual(leftovers.length, 0, `残留临时文件：${leftovers.join(', ')}`);
  });

  const writerPath = join(concurrentDir, 'writer.mjs');
  const fileIoUrl = pathToFileURL(join(ROOT, 'src', 'fileIO.mjs')).href;
  writeFileSync(writerPath, `import { atomicWriteJson } from ${JSON.stringify(fileIoUrl)};
const [target, writer, count] = process.argv.slice(2);
for (let index = 0; index < Number(count); index += 1) {
  await atomicWriteJson(target, { writer, seq: index, padding: 'y'.repeat(1024) }, { retries: 24, baseDelayMs: 10 });
}
`, 'utf8');

  const childStatuses = [];
  const childWriters = [];
  for (let wave = 0; wave < 3; wave += 1) {
    const children = Array.from({ length: 6 }, (_, index) => {
      const writer = `child-${wave}-${index}`;
      childWriters.push(writer);
      return runNodeAsync(writerPath, [target, writer, '5'], { cwd: concurrentDir });
    });
    // eslint-disable-next-line no-await-in-loop
    const settled = await Promise.all(children);
    childStatuses.push(...settled);
    check(`第 ${wave + 1} 波 6 个子进程写完后目标仍是合法 JSON`, () => {
      const parsed = readJson(target);
      expect(typeof parsed.writer === 'string' && parsed.writer.length > 0, '缺少 writer');
      expectEqual(typeof parsed.seq, 'number', 'seq 类型');
      const leftovers = listTemporaryFiles(concurrentDir, 'state.json');
      expectEqual(leftovers.length, 0, `残留临时文件：${leftovers.join(', ')}`);
    });
  }

  check('6 × 3 波子进程全部以退出码 0 结束', () => {
    const badChildren = childStatuses
      .map((result, index) => ({ result, index }))
      .filter(({ result }) => result.status !== 0);
    expectEqual(badChildren.length, 0, `失败子进程：${JSON.stringify(badChildren)}`);
  });

  check('跨进程并发后最终内容属于某一次完整写入', () => {
    const parsed = readJson(target);
    expect(
      payloads.some((payload) => payload.writer === parsed.writer)
      || childWriters.includes(parsed.writer),
      `未知 writer：${parsed.writer}`,
    );
    if (childWriters.includes(parsed.writer)) {
      expectEqual(parsed.padding.length, 1024, '子进程 padding 长度');
    }
    const leftovers = listTemporaryFiles(concurrentDir, 'state.json');
    expectEqual(leftovers.length, 0, '跨进程后仍有临时文件');
  });

  /* ------------------------------------------------------------------ *
   * 6. 12MB 超大日志
   * ------------------------------------------------------------------ */
  section(6, '12MB 超大日志：末尾假密钥被抓出，扫描耗时与内存增量实测');

  const bigLogRun = copySample('run-big-log', sandbox);
  const bigLogPath = join(bigLogRun, 'runner.log');
  const bigSecret = 'sk-demo-BIGLOGFAKE1234567890abcdef';
  const fillerLine = '2026-01-20T01:00:00.000Z INFO  runner tick progress=ok\n';
  const targetBytes = 12 * 1024 * 1024;
  const repeats = Math.ceil(targetBytes / fillerLine.length);
  const bigLogText = `${fillerLine.repeat(repeats)}[fatal] last line api_key=${bigSecret}\n`;
  writeFileSync(bigLogPath, bigLogText, 'utf8');
  const bigLogSize = statSync(bigLogPath).size;

  check('临时日志文件真实大小 >= 12MB', () => {
    expect(bigLogSize >= targetBytes, `日志只有 ${bigLogSize} 字节`);
    expect(bigLogSize < 13 * 1024 * 1024, `日志异常偏大：${bigLogSize} 字节`);
  });
  check('假密钥确实藏在文件末尾 256 字节内', () => {
    const raw = readFileSync(bigLogPath, 'utf8');
    expect(raw.slice(-256).includes(bigSecret), '末尾没有假密钥');
  });

  const bigLedger = readJson(join(bigLogRun, 'ledger.json'));
  const memoryBefore = process.memoryUsage();
  const startedAt = performance.now();
  const scannedText = readTextBounded(bigLogPath, { maxBytes: FILE_IO_DEFAULTS.maxTextBytes });
  const bigReport = inspectRun(bigLedger, {}, { now: ZERO_TIME, logText: scannedText });
  const elapsedMs = performance.now() - startedAt;
  const memoryAfter = process.memoryUsage();

  const heapDelta = memoryAfter.heapUsed - memoryBefore.heapUsed;
  const rssDelta = memoryAfter.rss - memoryBefore.rss;
  metrics.bigLog = {
    bytes: bigLogSize,
    elapsedMs,
    heapDelta,
    rssDelta,
  };
  console.log(`      实测：${(bigLogSize / 1024 / 1024).toFixed(2)}MB，耗时 ${elapsedMs.toFixed(0)}ms，heapUsed Δ${(heapDelta / 1024 / 1024).toFixed(1)}MB，RSS Δ${(rssDelta / 1024 / 1024).toFixed(1)}MB`);

  check('12MB 日志扫描在 20s 内完成且不 OOM（heap Δ < 256MB）', () => {
    expect(elapsedMs < 20_000, `扫描耗时 ${elapsedMs.toFixed(0)}ms 超过 20s`);
    expect(heapDelta < 256 * 1024 * 1024, `heap 增量 ${(heapDelta / 1024 / 1024).toFixed(1)}MB 超过 256MB`);
  });
  check('末尾假密钥被 CREDENTIAL_LEAK 抓出，safeToShare=false', () => {
    const alert = bigReport.alerts.find((item) => item.code === 'CREDENTIAL_LEAK');
    expect(alert, '没有 CREDENTIAL_LEAK 告警');
    expectEqual(bigReport.redaction.safeToShare, false, 'safeToShare');
    expect(bigReport.redaction.totalMatches >= 1, '命中数应 >= 1');
  });

  const bigCliResult = runCli([
    'inspect',
    '--dir', bigLogRun,
    '--out', join(bigLogRun, 'report.json'),
  ], { timeout: 180_000 });
  check('CLI 也能在 12MB 日志上跑通并以 4 退出', () => {
    expectEqual(bigCliResult.status, 4, '退出码');
    expect(bigCliResult.stdout.includes('CREDENTIAL_LEAK'), '缺少 CREDENTIAL_LEAK');
    const reportText = readFileSync(join(bigLogRun, 'report.json'), 'utf8');
    expect(!reportText.includes(bigSecret), '大日志报告泄漏密钥');
    expect(reportText.includes('[REDACTED]'), '大日志报告缺少 [REDACTED]');
  });

  /* ------------------------------------------------------------------ *
   * 7. 中文 / 空格路径与越界防护
   * ------------------------------------------------------------------ */
  section(7, '中文与空格路径 + ../ 越界 + 目录联接越界防护');

  const unicodeRoot = join(sandbox, '中文 空格 目录');
  const unicodeRun = join(unicodeRoot, '评测 运行 2026');
  mkdirSync(unicodeRoot, { recursive: true });
  copyDirRecursive(SAMPLE, unicodeRun);

  const unicodeFreeze = runCli([
    'freeze',
    '--dataset', join(unicodeRun, 'dataset'),
    '--out', join(unicodeRoot, '冻结 清单.json'),
  ]);
  check('中文与空格路径下 freeze 退出码 0', () => {
    expectEqual(unicodeFreeze.status, 0, 'freeze 退出码');
    expect(existsSync(join(unicodeRoot, '冻结 清单.json')), '清单未生成');
  });
  const unicodeInspect = runCli(['inspect', '--dir', unicodeRun]);
  check('中文与空格路径下 inspect 退出码 0 且 QC 放行', () => {
    expectEqual(unicodeInspect.status, 0, 'inspect 退出码');
    expect(unicodeInspect.stdout.includes('QC 放行'), '缺少 QC 放行');
    expect(unicodeInspect.stdout.includes('avg@2 = 0.666667'), '缺少 avg@2');
  });

  check('verifyFreezeManifest 直接拒绝 ../ 越界路径', () => {
    expectErrorCode(
      () => verifyFreezeManifest(
        { '../outside.json': 'payload' },
        { '../outside.json': hashContent('payload') },
      ),
      'E_PATH_ESCAPE',
      '../ 越界',
    );
  });

  const traversalManifest = readJson(join(unicodeRun, 'manifest.json'));
  const originalHash = traversalManifest.files['demo-suite-a.jsonl'];
  traversalManifest.files = { '../demo-suite-a.jsonl': originalHash };
  writeFileSync(
    join(unicodeRun, 'manifest.json'),
    `${JSON.stringify(traversalManifest, null, 2)}\n`,
    'utf8',
  );
  const traversalResult = runCli(['inspect', '--dir', unicodeRun]);
  check('清单含 ../ 时 inspect 退出码 5 并明确 E_PATH_ESCAPE', () => {
    expectEqual(traversalResult.status, 5, '退出码');
    const text = combined(traversalResult);
    expect(text.includes('E_PATH_ESCAPE') || text.includes('越界'), '缺少越界错误提示');
  });

  const outsideDir = join(sandbox, 'outside-dataset');
  const junctionDataset = join(sandbox, 'junction-dataset');
  mkdirSync(outsideDir, { recursive: true });
  mkdirSync(junctionDataset, { recursive: true });
  writeFileSync(join(outsideDir, 'secret.json'), '{"secret":true}\n', 'utf8');
  writeFileSync(join(junctionDataset, 'ok.json'), '{"ok":true}\n', 'utf8');

  let junctionCreated = false;
  try {
    symlinkSync(outsideDir, join(junctionDataset, 'escape'), 'junction');
    junctionCreated = true;
  } catch (error) {
    console.log(`      - 当前环境不允许创建目录联接，跳过该子项：${error.code ?? error.message}`);
  }

  if (junctionCreated) {
    check('指向题目目录外的目录联接被 E_PATH_ESCAPE 拒绝', () => {
      expectErrorCode(
        () => collectDatasetFiles(junctionDataset),
        'E_PATH_ESCAPE',
        '目录联接越界',
      );
    });
  } else {
    console.log('      - 目录联接防护未能实机验证（环境限制）');
  }
}

const sandbox = mkdtempSync(join(tmpdir(), 'eval-watchtower-file-'));
let cleanupError = null;
try {
  await main(sandbox);
} catch (error) {
  bad('测试脚本整体执行', error);
} finally {
  try {
    rmSync(sandbox, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch (error) {
    cleanupError = error;
  }
  if (existsSync(sandbox)) {
    cleanupError = cleanupError ?? new Error('沙盒目录仍然存在');
  }
}

if (cleanupError) {
  failed += 1;
  failures.push({ name: 'finally 清理沙盒', error: cleanupError });
  console.log(`\n  ✗ 沙盒清理失败：${cleanupError.message}`);
} else {
  console.log('\n  ✓ finally 已清理临时沙盒，仓库未被污染');
}

console.log('\n══════════════════════════════════════════════════════════════════════');
console.log(` 文件层测试结果：${passed} 通过 / ${failed} 失败 / 共 ${passed + failed}`);
if (metrics.bigLog) {
  const item = metrics.bigLog;
  console.log(` 12MB 日志：${(item.bytes / 1024 / 1024).toFixed(2)}MB，${item.elapsedMs.toFixed(0)}ms，heap Δ${(item.heapDelta / 1024 / 1024).toFixed(1)}MB`);
}
if (failed === 0) {
  console.log(' 七类文件层场景全部通过。');
} else {
  console.log(' 存在失败项：');
  for (const failure of failures) console.log(`  - ${failure.name}：${failure.error.message}`);
}
console.log('══════════════════════════════════════════════════════════════════════');

if (failed > 0) process.exitCode = 1;
