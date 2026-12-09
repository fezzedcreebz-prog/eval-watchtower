#!/usr/bin/env node
/**
 * eval-watchtower · cli.mjs
 *
 * 用法：
 *   node src/cli.mjs demo                       # 中文端到端演示（不联网、不写文件）
 *   node src/cli.mjs audit <ledger.json> [spec.json]
 *   node src/cli.mjs help
 *
 * 零外部依赖。
 */

import { readFileSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { basename, isAbsolute, relative, resolve } from 'node:path';
import {
  TaskLedger,
  STATUS,
  hashContent,
  verifyFreezeManifest,
  assertFrozen,
  diffSamplingConfig,
  makeTaskId,
} from './ledger.mjs';
import { inspectRun, redactSecrets } from './watchdog.mjs';
import {
  auditCompleteness,
  assertPublishable,
  recomputeAvgAtK,
} from './qcAuditor.mjs';
import {
  FILE_IO_DEFAULTS,
  FileIOError,
  collectDatasetFiles,
  readJsonStrict,
  readTextBounded,
  atomicWriteJson,
} from './fileIO.mjs';

const WIDTH = 78;
const HEAVY = '═'.repeat(WIDTH);
const LIGHT = '─'.repeat(WIDTH);

function section(step, title) {
  console.log(`\n${HEAVY}`);
  console.log(` ${step}  ${title}`);
  console.log(`${HEAVY}`);
}

function sub(title) {
  console.log(`\n${LIGHT}`);
  console.log(` ${title}`);
  console.log(`${LIGHT}`);
}

function bullet(text) {
  console.log(`  • ${text}`);
}

function ok(text) {
  console.log(`  ✓ ${text}`);
}

function warn(text) {
  console.log(`  ! ${text}`);
}

function bad(text) {
  console.log(`  ✗ ${text}`);
}

function seconds(ms) {
  return `${Math.round(ms / 1000)}s`;
}

const SEVERITY_LABEL = {
  critical: '严重',
  warning: '警告',
  info: '提示',
};

/* ------------------------------------------------------------------ *
 * demo
 * ------------------------------------------------------------------ */

function runDemo() {
  console.log(`${HEAVY}`);
  console.log(' eval-watchtower · 端到端演示');
  console.log(' 零外部依赖 / 纯内存 / 不联网 / 演示数据全部为虚构');
  console.log(`${HEAVY}`);

  const BASE = Date.UTC(2026, 0, 15, 2, 0, 0);
  const at = (sec) => BASE + Math.round(sec * 1000);
  let nowMs = BASE;
  const ledger = new TaskLedger({
    maxRetries: 3,
    baseBackoffMs: 2_000,
    maxBackoffMs: 30_000,
    judgeVersion: 'judge@v1.0',
    clock: () => nowMs,
  });
  const go = (sec) => { nowMs = at(sec); };
  const taskId = (itemId, round) => makeTaskId('demo-suite-a', itemId, round);

  const items = ['item-001', 'item-002', 'item-003', 'item-004', 'item-005', 'item-006'];
  for (const round of [1, 2]) {
    for (const itemId of items) ledger.openTask({ suite: 'demo-suite-a', itemId, round });
  }

  /* -------------------- 1. 冻结 + 参数 diff -------------------- */
  section('01', '开跑前门禁：版本冻结 + 采样参数逐字段 diff');

  const frozenFiles = {
    'fixtures/demo-suite-a.jsonl': '{"itemId":"item-001","answer":"42"}\n{"itemId":"item-002","answer":"B"}\n',
    'fixtures/demo-suite-b.jsonl': '{"itemId":"item-101","answer":"7"}\n',
    'runner/frozen-runner.mjs': 'export const RUNNER_VERSION = "1.0.0";\n',
  };
  const manifest = Object.fromEntries(
    Object.entries(frozenFiles).map(([path, content]) => [path, hashContent(content)]),
  );

  const tampered = {
    ...frozenFiles,
    'fixtures/demo-suite-a.jsonl': `${frozenFiles['fixtures/demo-suite-a.jsonl']}{"itemId":"item-666","answer":"0"}\n`,
  };
  const badFreeze = verifyFreezeManifest(tampered, manifest);
  bad(`篡改题目集后校验：ok=${badFreeze.ok}，不一致 ${badFreeze.mismatches.length} 个文件`);
  for (const item of badFreeze.mismatches) {
    bullet(`${item.path}：清单 ${item.expected.slice(0, 12)}… / 实际 ${item.actual.slice(0, 12)}…`);
  }
  try {
    assertFrozen(badFreeze);
    bad('闸门未生效（不应出现）');
  } catch (error) {
    ok(`已拒绝开跑：${error.code}，不会产生任何跑批与判分费用`);
  }

  const freeze = verifyFreezeManifest(frozenFiles, manifest);
  assertFrozen(freeze);
  ok(`恢复正确版本后校验通过：${freeze.expectedFiles} 个文件，manifest=${freeze.manifestHash.slice(0, 16)}…`);

  const runnerDefaults = {
    temperature: 0,
    top_p: 1,
    max_tokens: 4096,
    n: 1,
    web_search: false,
    judge: { model: 'demo-judge-v1', temperature: 0 },
  };
  const targetConfig = {
    temperature: 0.2,
    top_p: 1,
    max_tokens: 8192,
    web_search: true,
    seed: 20260115,
    judge: { model: 'demo-judge-v2', temperature: 0 },
  };
  const configDiff = diffSamplingConfig(runnerDefaults, targetConfig);

  sub('采样参数覆盖快照（逐字段）');
  for (const field of configDiff.overrides) {
    bullet(`${field.path.padEnd(18)} ${JSON.stringify(field.from)} → ${JSON.stringify(field.to)}  [显式覆盖]`);
  }
  for (const field of configDiff.added) {
    bullet(`${field.path.padEnd(18)} 新增 ${JSON.stringify(field.value)}  [显式新增]`);
  }
  for (const warning of configDiff.warnings) warn(warning);
  bullet(`快照哈希 ${configDiff.snapshotHash.slice(0, 16)}…（随成绩一起归档，可复核）`);

  /* -------------------- 2. 混合跑批 -------------------- */
  section('02', '混合跑批：正常 / 长推理 / 静默卡死 / 格式错 / Judge 挂起 / 基础设施失败');

  const raw = {
    answer42: '<answer>42</answer>',
    answerB: '<answer>B</answer>',
    answerC: '<answer>C</answer>',
    answerHalf: '<answer>0.5</answer>',
  };

  // Round 1
  for (const [itemId, score, started] of [
    ['item-001', 1, 10],
    ['item-002', 1, 15],
  ]) {
    go(started);
    ledger.startTask(taskId(itemId, 1), { at: at(started) });
    ledger.recordScored(taskId(itemId, 1), {
      score,
      rawOutput: itemId === 'item-001' ? raw.answer42 : raw.answerB,
      at: at(started + 70),
    });
  }

  // 长推理：持续心跳，运行很久也不应误报
  go(30);
  ledger.startTask(taskId('item-003', 1), { at: at(30) });

  go(20);
  ledger.startTask(taskId('item-004', 1), { at: at(20) });
  ledger.recordFormatError(taskId('item-004', 1), {
    reason: '缺少 <answer> 标签，提取器无法取到答案',
    rawOutput: '答案是 42，但只写了自然语言，没有按约定标签输出。',
    at: at(100),
  });

  go(40);
  ledger.startTask(taskId('item-005', 1), { at: at(40) });
  ledger.recordJudgePending(taskId('item-005', 1), {
    error: 'judge API 503 Service Unavailable',
    errorCode: 'JUDGE_HTTP_503',
    rawOutput: raw.answerC,
    at: at(120),
  });

  go(50);
  ledger.startTask(taskId('item-006', 1), { at: at(50) });
  ledger.recordInfraFailure(taskId('item-006', 1), {
    error: 'gateway 429 rate limited',
    errorCode: 'HTTP_429',
    at: at(60),
  });
  go(70);
  ledger.startTask(taskId('item-006', 1), { at: at(70) });
  ledger.recordInfraFailure(taskId('item-006', 1), {
    error: 'gateway 502 bad gateway',
    errorCode: 'HTTP_502',
    at: at(90),
  });
  go(180);
  ledger.startTask(taskId('item-006', 1), { at: at(180) });
  ledger.recordScored(taskId('item-006', 1), {
    score: 0.5,
    rawOutput: raw.answerHalf,
    at: at(200),
  });

  // Round 2
  go(240);
  ledger.startTask(taskId('item-002', 2), { at: at(240) }); // 随后静默卡死
  go(270);
  ledger.startTask(taskId('item-006', 2), { at: at(270) });

  go(300);
  ledger.startTask(taskId('item-001', 2), { at: at(300) });
  ledger.recordFormatError(taskId('item-001', 2), {
    reason: '只输出了 "Final: 7"，没有 <answer> 标签',
    rawOutput: 'Final: 7',
    at: at(330),
  });

  go(310);
  ledger.startTask(taskId('item-003', 2), { at: at(310) });
  ledger.recordScored(taskId('item-003', 2), {
    score: 1,
    rawOutput: raw.answer42,
    at: at(400),
  });

  go(320);
  ledger.startTask(taskId('item-004', 2), { at: at(320) });
  ledger.recordFormatError(taskId('item-004', 2), {
    reason: '输出被截断，缺少结束标签',
    rawOutput: '<answer>0.',
    at: at(360),
  });

  go(340);
  ledger.startTask(taskId('item-005', 2), { at: at(340) });
  ledger.recordScored(taskId('item-005', 2), {
    score: 0.5,
    rawOutput: raw.answerHalf,
    at: at(420),
  });

  ledger.recordInfraFailure(taskId('item-006', 2), {
    error: 'gateway 429 rate limited',
    errorCode: 'HTTP_429',
    at: at(280),
  });
  go(300);
  ledger.startTask(taskId('item-006', 2), { at: at(300) });
  ledger.recordInfraFailure(taskId('item-006', 2), {
    error: 'gateway 429 rate limited',
    errorCode: 'HTTP_429',
    at: at(320),
  });
  go(340);
  ledger.startTask(taskId('item-006', 2), { at: at(340) });
  ledger.recordInfraFailure(taskId('item-006', 2), {
    error: 'gateway 502 bad gateway',
    errorCode: 'HTTP_502',
    at: at(380),
  }); // 第 3 次 -> manual_review

  const snapshot = ledger.summary();
  for (const [label, status] of [
    ['正常判分 scored', STATUS.SCORED],
    ['格式错 format_error_zero（有效 0 分）', STATUS.FORMAT_ERROR_ZERO],
    ['判分挂起 judge_pending', STATUS.JUDGE_PENDING],
    ['基础设施失败 infra_failed', STATUS.INFRA_FAILED],
    ['转人工 manual_review', STATUS.MANUAL_REVIEW],
    ['运行中 running（含长推理）', STATUS.RUNNING],
  ]) {
    bullet(`${label.padEnd(40)} ${snapshot.byStatus[status] ?? 0}`);
  }

  /* -------------------- 3. 看门狗 -------------------- */
  section('03', '独立只读看门狗：静默卡死、熔断建议、判分积压、格式错、凭据脱敏');

  const heartbeats = {
    [taskId('item-002', 2)]: [
      { at: at(250), phase: 'tool_call', seq: 1 },
      { at: at(300), phase: 'tool_call', seq: 2 },
    ],
    [taskId('item-003', 1)]: Array.from({ length: 11 }, (_, index) => ({
      at: at(30 + index * 45),
      phase: 'reasoning',
      seq: index + 1,
    })),
  };

  const watchdogOptions = {
    now: at(540),
    heartbeatTimeoutMs: 90_000,
    longReasoningGraceMs: 900_000,
    infraFailureStreakThreshold: 3,
    judgePendingThreshold: 2,
    judgePendingAgeMs: 300_000,
    formatErrorRatioThreshold: 0.2,
    minCompletedForFormatRatio: 5,
    logText: [
      '[runner] boot ok',
      '[gateway] Authorization: Bearer demo-token-abcdef1234567890',
      '[provider] api_key=sk-demo-abcdef1234567890',
    ],
  };

  const beforeHash = createHash('sha256').update(JSON.stringify(ledger.toJSON())).digest('hex');
  const report = inspectRun(ledger.toJSON(), heartbeats, watchdogOptions);
  const afterHash = createHash('sha256').update(JSON.stringify(ledger.toJSON())).digest('hex');

  ok(`只读校验：台账哈希 ${beforeHash.slice(0, 12)} → ${afterHash.slice(0, 12)}（未变化）`);
  ok(`自动动作：${report.autoActions.length} 个；所有告警 autoAction=none`);

  for (const alert of report.alerts) {
    console.log(`\n  [${SEVERITY_LABEL[alert.severity]}] ${alert.code}  ${alert.title}`);
    console.log(`    ${alert.message}`);
    console.log(`    建议：${alert.suggestion}`);
    if (alert.code === 'CREDENTIAL_LEAK') {
      const examples = alert.evidence.examples ?? [];
      console.log(`    脱敏样例：${examples.map((item) => item.masked).join(' / ')}`);
    }
    if (alert.code === 'CIRCUIT_BREAKER_RECOMMENDED') {
      console.log(`    circuitBreakerRecommended=${alert.evidence.circuitBreakerRecommended}`);
    }
  }

  const longTask = taskId('item-003', 1);
  const longLastBeat = at(30 + 10 * 45);
  const longAge = at(540) - longLastBeat;
  const longFlagged = report.alerts.some((item) => item.scope?.task_id === longTask);
  if (longFlagged) {
    throw new Error(`预期长推理任务 ${longTask} 不被误报，但触发了告警`);
  }
  ok(`防误报：${longTask} 已运行 ${seconds(at(540) - at(30))}（< 长推理宽限 ${seconds(900_000)}），最近心跳 ${seconds(longAge)} 前（< 心跳阈值 ${seconds(90_000)}），不判定卡死`);
  ok('双条件：长推理期间心跳持续且总时长未超 900s 不误杀；一旦心跳断档 > 90s 或总时长 > 900s 仍会立即告警');

  /* -------------------- 4. 完整性硬拦截 -------------------- */
  section('04', '完整性 QC：未解决项存在时硬拦截，不输出 avg@k');

  const suiteSpec = {
    suites: [{ suite: 'demo-suite-a', itemIds: items, rounds: 2 }],
  };
  const blocked = auditCompleteness(ledger.toJSON(), suiteSpec);
  bad(`canPublish=${blocked.canPublish}，avg@k=${String(blocked.avgAtK)}；共 ${blocked.blockers.length} 类阻断`);
  for (const blocker of blocked.blockers) {
    bullet(`${blocker.code}（${blocker.count}）：${blocker.message}`);
  }
  ok('规则：格式错不算阻断；infra_failed / manual_review / judge_pending / 未跑完 才阻断');

  /* -------------------- 5. 人工闸门 -------------------- */
  section('05', '人工闸门：只补判 pending、只补跑 infra，绝不重跑格式错');

  go(600);
  ledger.recordScored(taskId('item-003', 1), {
    score: 1,
    rawOutput: raw.answer42,
    at: at(600),
  });
  ok('长推理任务正常完成并判分，未因运行时间长被误杀、重跑');

  go(605);
  ledger.resolveJudge(taskId('item-005', 1), {
    score: 1,
    judgeVersion: 'judge@v1.1',
    at: at(605),
  });
  ok('人工确认 Judge 恢复：仅对 judge_pending 增量补判 1 条，原模型答案保留，未重跑解题');

  go(620);
  ledger.reopenForManualRetry(taskId('item-006', 2), {
    approvedBy: 'human:run-owner',
    reason: '网关已恢复，人工批准补跑第 4 次',
    at: at(620),
  });
  go(630);
  ledger.startTask(taskId('item-006', 2), { at: at(630) });
  ledger.recordScored(taskId('item-006', 2), {
    score: 1,
    rawOutput: raw.answer42,
    at: at(700),
  });
  ok('人工确认网关恢复：manual_review 显式解除后补跑 1 次，未自动解除熔断');

  go(650);
  ledger.recordInfraFailure(taskId('item-002', 2), {
    error: '看门狗发现 240s 无心跳，人工 kill 进程',
    errorCode: 'PROCESS_HUNG',
    at: at(650),
  });
  go(660);
  ledger.startTask(taskId('item-002', 2), { at: at(660) });
  ledger.recordScored(taskId('item-002', 2), {
    score: 0.5,
    rawOutput: raw.answerHalf,
    at: at(720),
  });
  ok('静默卡死按基础设施失败记录（不记 0 分），人工 kill 后重跑 1 次');

  const formatTask = ledger.toJSON().tasks.find((task) => task.task_id === taskId('item-004', 1));
  if (formatTask?.status === STATUS.FORMAT_ERROR_ZERO && formatTask.attempts.length === 1) {
    ok('格式错任务全程 0 次重跑，仍保持 0 分有效槽位');
  }

  /* -------------------- 6. 告警复查与去重 -------------------- */
  sub('告警复查（跨轮 fingerprint 去重）');
  go(730);
  const recheck = inspectRun(ledger.toJSON(), heartbeats, {
    ...watchdogOptions,
    now: at(730),
    seenFingerprints: report.alerts.map((alert) => alert.fingerprint),
    logText: watchdogOptions.logText,
  });
  ok(`新告警 ${recheck.alerts.length} 条；重复告警抑制 ${recheck.suppressed.length} 条（fingerprint 去重）`);

  /* -------------------- 7. 完整 QC 与 avg@k -------------------- */
  section('06', '完整 QC 与 avg@k 可复算汇总');

  const finalReport = auditCompleteness(ledger.toJSON(), suiteSpec);
  if (!finalReport.ok) {
    for (const blocker of finalReport.blockers) {
      bad(`${blocker.code}：${blocker.message}`);
    }
    throw new Error('演示跑批在人工恢复后仍未通过 QC');
  }
  assertPublishable(finalReport);

  ok(`完整性通过：${finalReport.totals.expectedTasks}/${finalReport.totals.expectedTasks} 个槽位`);
  bullet(`正常判分 ${finalReport.totals.scored} 个；格式错 ${finalReport.totals.formatErrorZero} 个（按 0 分计入有效槽位）`);

  for (const round of finalReport.rounds) {
    bullet(`S${round.round} = ${round.sum} / ${round.slots} = ${round.sK.toFixed(6)}`);
  }
  const recomputed = recomputeAvgAtK(finalReport.rounds);
  bullet(`avg@${finalReport.rounds.length} = mean(${finalReport.roundMeans.map((value) => value.toFixed(6)).join(', ')}) = ${finalReport.avgAtK.toFixed(6)}`);
  bullet(`用明细独立复算：${recomputed.toFixed(6)}；与总分均值交叉校验：${finalReport.avgFromAllSlots.toFixed(6)}（一致=${finalReport.recompute.consistent}）`);

  sub('结论');
  ok(`QC 放行，avg@${finalReport.rounds.length} = ${finalReport.avgAtK.toFixed(3)}`);
  ok('格式错 0 次重跑、judge_pending 0 次判 0、基础设施失败 0 次判 0、看门狗 0 次改状态');
  console.log(`\n${HEAVY}`);
  console.log(' 演示结束（全部为虚构数据，可安全公开）');
  console.log(`${HEAVY}`);
}

/* ------------------------------------------------------------------ *
 * audit
 * ------------------------------------------------------------------ */

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new Error(`读取或解析 JSON 失败：${path}（${error.message}）`);
  }
}

function runAudit(args) {
  const [ledgerPath, specPath] = args;
  if (!ledgerPath) {
    console.error('用法：node src/cli.mjs audit <ledger.json> [spec.json]');
    process.exitCode = 2;
    return;
  }
  const ledgerData = readJson(ledgerPath);
  const spec = specPath
    ? readJson(specPath)
    : ledgerData.expectedSuiteSpec ?? ledgerData.spec;
  if (!spec) {
    throw new Error('缺少期望矩阵：请传入 spec.json，或在台账里放 expectedSuiteSpec');
  }

  const report = auditCompleteness(ledgerData, spec);
  if (!report.ok) {
    console.log(`QC 阻断：${report.blockers.length} 类，canPublish=false，avg@k=null`);
    for (const blocker of report.blockers) {
      console.log(`  ✗ ${blocker.code}（${blocker.count}）：${blocker.message}`);
      for (const taskId of blocker.task_ids) console.log(`      - ${taskId}`);
    }
    process.exitCode = 3;
    return;
  }

  console.log(`QC 通过：${report.totals.expectedTasks} 个槽位`);
  for (const round of report.rounds) {
    console.log(`  S${round.round} = ${round.sum} / ${round.slots} = ${round.sK.toFixed(6)}`);
  }
  console.log(`  avg@${report.rounds.length} = ${report.avgAtK.toFixed(6)}`);
  console.log(`  复算：${recomputeAvgAtK(report.rounds).toFixed(6)}`);
}

/* ------------------------------------------------------------------ *
 * freeze / inspect：真实本地文件命令
 * ------------------------------------------------------------------ */

class CliUsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CliUsageError';
    this.code = 'E_USAGE';
  }
}

function parseOptions(args, allowed) {
  const options = {};
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (typeof token !== 'string' || !token.startsWith('--')) {
      throw new CliUsageError(`无法识别的参数：${String(token)}`);
    }
    const name = token.slice(2);
    if (!allowed.includes(name)) {
      throw new CliUsageError(`未知选项：--${name}（可用：${allowed.map((item) => `--${item}`).join(' ')}）`);
    }
    const value = args[index + 1];
    if (value === undefined || value.startsWith('--')) {
      throw new CliUsageError(`选项 --${name} 缺少取值`);
    }
    options[name] = value;
    index += 1;
  }
  return options;
}

function isPathInside(root, candidate) {
  const rel = relative(resolve(root), resolve(candidate));
  if (rel === '') return true;
  if (isAbsolute(rel)) return false;
  return rel !== '..' && !rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`);
}

function readOptionalJson(filePath, fallback) {
  try {
    return readJsonStrict(filePath);
  } catch (error) {
    if (error?.code === 'E_FILE_NOT_FOUND') return fallback;
    throw error;
  }
}

function readOptionalLog(filePath) {
  try {
    const stats = statSync(filePath);
    const text = readTextBounded(filePath, {
      maxBytes: FILE_IO_DEFAULTS.maxTextBytes,
      allowEmpty: true,
    });
    return { text, bytes: stats.size, present: true };
  } catch (error) {
    if (error?.code === 'E_FILE_NOT_FOUND') {
      return { text: '', bytes: 0, present: false };
    }
    throw error;
  }
}

function extractManifestHashes(manifest) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new FileIOError('冻结清单必须是 JSON 对象', 'E_INVALID_MANIFEST');
  }
  for (const candidate of [manifest.files, manifest.hashes, manifest.expectedHashes]) {
    if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
      return candidate;
    }
  }
  const entries = Object.entries(manifest);
  if (entries.length > 0
    && entries.every(([, value]) => typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value))) {
    return manifest;
  }
  throw new FileIOError('冻结清单缺少 files 映射（相对路径 -> sha256）', 'E_INVALID_MANIFEST');
}

function shorten(value, max = 60) {
  let text;
  try {
    text = JSON.stringify(value);
  } catch {
    text = String(value);
  }
  if (text === undefined) text = String(value);
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function sanitizeForReport(value, localRoots = []) {
  if (typeof value === 'string') {
    let text = redactSecrets(value).text;
    for (const root of localRoots) {
      if (typeof root !== 'string' || root === '') continue;
      for (const variant of new Set([root, root.replace(/\\/g, '/'), root.replace(/\//g, '\\')])) {
        if (variant) text = text.split(variant).join('<runDir>');
      }
    }
    return text;
  }
  if (Array.isArray(value)) return value.map((item) => sanitizeForReport(item, localRoots));
  if (value && typeof value === 'object') {
    const output = {};
    for (const [key, item] of Object.entries(value)) {
      output[key] = sanitizeForReport(item, localRoots);
    }
    return output;
  }
  return value;
}

function freezeSummary(freezeReport) {
  if (freezeReport.ok) {
    return `冻结校验通过：${freezeReport.checkedFiles} 个实际文件 / ${freezeReport.expectedFiles} 个期望文件，manifest=${String(freezeReport.manifestHash).slice(0, 16)}…`;
  }
  return `冻结校验失败：${freezeReport.reason}`;
}

/**
 * node src/cli.mjs freeze --dataset <dir> --out <manifest.json>
 */
async function runFreeze(args) {
  const options = parseOptions(args, ['dataset', 'out']);
  if (!options.dataset || !options.out) {
    throw new CliUsageError('用法：node src/cli.mjs freeze --dataset <dir> --out <manifest.json>');
  }

  const datasetDir = resolve(options.dataset);
  const outPath = resolve(options.out);
  if (isPathInside(datasetDir, outPath)) {
    throw new CliUsageError('冻结清单不能写进 dataset/ 题目目录，否则下次扫描会把它当成多余题目文件');
  }

  console.log(`${HEAVY}`);
  console.log(' eval-watchtower · 冻结本地题目目录');
  console.log(` 目录：${options.dataset}`);
  console.log(' 只读扫描 + SHA-256；清单通过原子写盘落地');
  console.log(`${HEAVY}`);

  section('01', '递归扫描题目目录');
  const files = collectDatasetFiles(datasetDir);
  const entries = Object.entries(files).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const totalBytes = entries.reduce((sum, [, buffer]) => sum + buffer.length, 0);
  ok(`发现 ${entries.length} 个文件，共 ${totalBytes} 字节`);
  for (const [relativePath, buffer] of entries.slice(0, 20)) {
    bullet(`${relativePath}  ${buffer.length} 字节`);
  }
  if (entries.length > 20) bullet(`……其余 ${entries.length - 20} 个文件略`);

  /* 用无原型对象，避免题目文件名恰好叫 "__proto__"/"constructor" 时写坏映射。 */
  const hashes = Object.create(null);
  for (const [relativePath, buffer] of entries) {
    hashes[relativePath] = hashContent(buffer);
  }

  const manifest = {
    schemaVersion: 1,
    algorithm: 'sha256',
    dataset: basename(datasetDir) || 'dataset',
    fileCount: entries.length,
    totalBytes,
    files: hashes,
    generatedAt: new Date().toISOString(),
  };

  section('02', '原子写出冻结清单');
  const written = await atomicWriteJson(outPath, manifest);
  const verify = verifyFreezeManifest(files, hashes);
  assertFrozen(verify);
  ok(`已写出：${options.out}（${written.bytes} 字节，rename 尝试 ${written.attempts} 次）`);
  bullet(`清单哈希 ${verify.manifestHash}（可随成绩归档）`);
  bullet('写入方式：同目录唯一临时文件 → fsync → rename 覆盖；失败会自动清理残余临时文件');

  console.log(`\n${HEAVY}`);
  console.log(' 冻结完成（所有路径均为相对路径，不包含本机绝对路径）');
  console.log(`${HEAVY}`);
}

/**
 * node src/cli.mjs inspect --dir <runDir> [--out <report.json>] [--now <ms>]
 */
async function runInspect(args) {
  const options = parseOptions(args, ['dir', 'out', 'now']);
  if (!options.dir) {
    throw new CliUsageError('用法：node src/cli.mjs inspect --dir <runDir> [--out <report.json>] [--now <ms>]');
  }

  const runDir = resolve(options.dir);
  const now = options.now === undefined ? Date.now() : Number(options.now);
  if (!Number.isFinite(now) || now < 0) {
    throw new CliUsageError('--now 必须是有限、非负的毫秒时间戳');
  }

  const paths = {
    manifest: resolve(runDir, 'manifest.json'),
    dataset: resolve(runDir, 'dataset'),
    defaults: resolve(runDir, 'config-defaults.json'),
    target: resolve(runDir, 'config-target.json'),
    spec: resolve(runDir, 'suite-spec.json'),
    ledger: resolve(runDir, 'ledger.json'),
    heartbeats: resolve(runDir, 'heartbeats.json'),
    log: resolve(runDir, 'runner.log'),
  };

  if (options.out) {
    const outPath = resolve(options.out);
    const protectedPaths = new Set(Object.values(paths).map((item) => resolve(item)));
    if (protectedPaths.has(outPath)) {
      throw new CliUsageError('--out 不能覆盖巡检输入文件（manifest / 配置 / 台账 / 心跳 / 日志）');
    }
    if (isPathInside(paths.dataset, outPath)) {
      throw new CliUsageError('--out 不能写进 dataset/ 题目目录');
    }
  }

  console.log(`${HEAVY}`);
  console.log(' eval-watchtower · 真实本地目录巡检');
  console.log(` 目录：${options.dir}`);
  console.log(' 只读读取真实硬盘文件；不联网、不调用模型、不修改台账');
  console.log(`${HEAVY}`);

  /* 先读必填输入：坏 JSON / 空文件 / 超限会带错误码直接失败，绝不假通过 */
  const ledgerData = readJsonStrict(paths.ledger);
  const spec = readJsonStrict(paths.spec);
  const runnerDefaults = readJsonStrict(paths.defaults);
  const targetConfig = readJsonStrict(paths.target);
  const manifest = readJsonStrict(paths.manifest);
  const heartbeats = readOptionalJson(paths.heartbeats, {});
  const log = readOptionalLog(paths.log);

  /* 01 冻结校验 */
  section('01', '冻结校验：题目文件 SHA-256 与清单逐字节比对');
  let freezeReport;
  let freezeError = null;
  try {
    const expectedHashes = extractManifestHashes(manifest);
    const files = collectDatasetFiles(paths.dataset);
    freezeReport = verifyFreezeManifest(files, expectedHashes);
  } catch (error) {
    freezeError = { code: error?.code ?? 'E_FREEZE_ERROR', message: error?.message ?? String(error) };
    freezeReport = {
      ok: false,
      algorithm: 'sha256',
      checkedFiles: 0,
      expectedFiles: 0,
      missing: [],
      mismatches: [],
      unexpected: [],
      manifestHash: null,
      reason: `冻结校验无法完成：${error?.message ?? String(error)}`,
    };
  }
  if (freezeReport.ok) {
    ok(`冻结校验通过：${freezeReport.checkedFiles} 个实际文件 / ${freezeReport.expectedFiles} 个期望文件`);
    bullet(`manifest 哈希 ${String(freezeReport.manifestHash).slice(0, 16)}…（sha256）`);
  } else {
    bad(`冻结校验失败：${freezeReport.reason}`);
    if (freezeError) bullet(`错误码 ${freezeError.code}`);
    for (const item of freezeReport.mismatches.slice(0, 20)) {
      bullet(`${item.path}：清单 ${String(item.expected).slice(0, 12)}… / 实际 ${String(item.actual).slice(0, 12)}…`);
    }
    for (const item of freezeReport.missing.slice(0, 20)) bullet(`缺少文件：${item}`);
    for (const item of freezeReport.unexpected.slice(0, 20)) bullet(`清单外文件：${item}`);
    warn('冻结失败时拒绝开跑，不应再采信本轮任何成绩');
  }

  /* 02 配置 diff */
  section('02', '采样参数 diff：runner 默认值 vs 本次目标配置');
  let configDiff;
  try {
    configDiff = diffSamplingConfig(runnerDefaults, targetConfig);
  } catch (error) {
    configDiff = {
      ok: false,
      error: { code: error?.code ?? 'E_CONFIG', message: error?.message ?? String(error) },
      hasOverrides: false,
      overrides: [],
      added: [],
      removed: [],
      unchanged: [],
      warnings: [],
      snapshotHash: null,
    };
    bad(`配置 diff 失败：${error?.message ?? String(error)}`);
  }
  if (configDiff.ok) {
    for (const field of configDiff.overrides) {
      bullet(`${field.path.padEnd(20)} ${shorten(field.from)} → ${shorten(field.to)}  [显式覆盖]`);
    }
    for (const field of configDiff.added) {
      bullet(`${field.path.padEnd(20)} 新增 ${shorten(field.value)}  [显式新增]`);
    }
    if (configDiff.overrides.length === 0 && configDiff.added.length === 0) {
      warn('目标配置没有显式覆盖任何默认字段，成绩将完全沿用 runner 默认值');
    }
    for (const warning of configDiff.warnings) warn(warning);
    ok(`快照哈希 ${String(configDiff.snapshotHash).slice(0, 16)}…（逐字段快照，可随成绩归档）`);
  }

  /* 03 看门狗 */
  section('03', '只读看门狗：心跳 / 熔断建议 / 判分积压 / 格式错 / 凭据泄露');
  const watchdogReport = inspectRun(ledgerData, heartbeats, {
    now,
    logText: log.text === '' ? null : log.text,
  });
  const stats = watchdogReport.stats;
  ok(`只读巡检完成：${stats.tasks} 个任务，${watchdogReport.alerts.length} 条告警，autoActions=${watchdogReport.autoActions.length}`);
  bullet(`状态：scored=${stats.scored} / format_error_zero=${stats.formatErrorZero} / running=${stats.running} / judge_pending=${stats.judgePending} / infra_failed=${stats.infraFailed} / manual_review=${stats.manualReview}`);
  bullet(`有效槽位 ${stats.validSlots} 个，格式错占比 ${(stats.formatErrorRatio * 100).toFixed(1)}%`);
  if (log.present) {
    bullet(`日志扫描：runner.log ${log.bytes} 字节（上限 ${FILE_IO_DEFAULTS.maxTextBytes} 字节）`);
  } else {
    warn('未找到 runner.log：本次跳过日志凭据扫描');
  }
  if (watchdogReport.alerts.length === 0) {
    ok('看门狗未发现异常');
  }
  for (const alert of watchdogReport.alerts) {
    const label = SEVERITY_LABEL[alert.severity] ?? alert.severity;
    console.log(`\n  [${label}] ${alert.code}  ${alert.title}`);
    console.log(`    ${alert.message}`);
    console.log(`    建议：${alert.suggestion}`);
    if (alert.code === 'CREDENTIAL_LEAK') {
      const examples = alert.evidence?.examples ?? [];
      if (examples.length > 0) {
        console.log(`    脱敏样例：${examples.map((item) => item.masked).join(' / ')}`);
      }
    }
  }
  const credentialLeak = watchdogReport.alerts.some((alert) => alert.code === 'CREDENTIAL_LEAK');
  if (watchdogReport.redaction.safeToShare) {
    ok(`凭据扫描 safeToShare=true：扫描 ${watchdogReport.redaction.scannedSources} 个来源，未发现明文凭据`);
  } else {
    bad(`凭据扫描 safeToShare=false：${watchdogReport.redaction.totalMatches} 处疑似凭据已打码，禁止外传原始日志`);
  }

  /* 04 完整性 QC 与 avg@k */
  section('04', '完整性 QC 与 avg@k 复算');
  let qcReport;
  try {
    qcReport = auditCompleteness(ledgerData, spec);
  } catch (error) {
    qcReport = {
      ok: false,
      canPublish: false,
      blockers: [{
        code: error?.code ?? 'E_QC_INVALID',
        message: error?.message ?? String(error),
        count: 0,
        task_ids: [],
      }],
      warnings: [],
      totals: {},
      rounds: [],
      roundMeans: [],
      avgAtK: null,
      message: `QC 无法完成：${error?.message ?? String(error)}`,
    };
  }

  if (qcReport.ok) {
    ok(`完整性通过：${qcReport.totals.expectedTasks}/${qcReport.totals.expectedTasks} 个期望槽位`);
    bullet(`正常判分 ${qcReport.totals.scored} 个；格式错 ${qcReport.totals.formatErrorZero} 个（按 0 分计入有效槽位）`);
    for (const round of qcReport.rounds) {
      bullet(`S${round.round} = ${round.sum} / ${round.slots} = ${round.sK.toFixed(6)}`);
    }
    const recomputed = recomputeAvgAtK(qcReport.rounds);
    bullet(`avg@${qcReport.rounds.length} = ${qcReport.avgAtK.toFixed(6)}`);
    bullet(`用明细独立复算：${recomputed === null ? 'null' : recomputed.toFixed(6)}；与总分均值交叉校验：${qcReport.avgFromAllSlots === null ? 'null' : qcReport.avgFromAllSlots.toFixed(6)}（一致=${qcReport.recompute.consistent}）`);
    ok('QC 放行');
  } else {
    bad(`QC 未通过：canPublish=false，avg@k=null，共 ${qcReport.blockers.length} 类阻断`);
    for (const blocker of qcReport.blockers) {
      bullet(`${blocker.code}（${blocker.count}）：${blocker.message}`);
      for (const taskId of (blocker.task_ids ?? []).slice(0, 5)) bullet(`  - ${taskId}`);
    }
  }

  /* 05 结论 / 退出码 */
  let exitCode = 0;
  if (!freezeReport.ok) exitCode = 5;
  else if (credentialLeak) exitCode = 4;
  else if (!qcReport.ok) exitCode = 3;

  sub('结论');
  if (exitCode === 0) {
    ok('冻结校验、凭据扫描、完整性 QC 全部通过');
    ok(`平均分 avg@${qcReport.rounds.length} = ${qcReport.avgAtK.toFixed(6)}`);
  } else if (exitCode === 5) {
    bad('冻结校验失败：退出码 5，拒绝采信本轮成绩');
  } else if (exitCode === 4) {
    bad('发现疑似凭据泄露：退出码 4，先轮换密钥并清理日志');
  } else {
    bad('完整性 QC 未通过：退出码 3，不输出平均分');
  }

  /* 06 可选：原子写出脱敏报告 */
  if (options.out) {
    const report = {
      tool: 'eval-watchtower',
      schemaVersion: 1,
      generatedAt: new Date(now).toISOString(),
      runDir: basename(runDir) || '.',
      readOnly: true,
      status: exitCode === 0 ? 'pass' : 'fail',
      exitCode,
      checks: {
        freeze: {
          ok: freezeReport.ok,
          algorithm: freezeReport.algorithm ?? 'sha256',
          checkedFiles: freezeReport.checkedFiles ?? 0,
          expectedFiles: freezeReport.expectedFiles ?? 0,
          missing: freezeReport.missing ?? [],
          mismatches: freezeReport.mismatches ?? [],
          unexpected: freezeReport.unexpected ?? [],
          manifestHash: freezeReport.manifestHash ?? null,
          reason: freezeReport.reason ?? null,
          error: freezeError,
        },
        configDiff: {
          ok: configDiff.ok === true,
          hasOverrides: configDiff.hasOverrides === true,
          overrides: configDiff.overrides ?? [],
          added: configDiff.added ?? [],
          removed: configDiff.removed ?? [],
          unchanged: configDiff.unchanged ?? [],
          warnings: configDiff.warnings ?? [],
          snapshotHash: configDiff.snapshotHash ?? null,
          error: configDiff.error ?? null,
        },
        watchdog: {
          readOnly: watchdogReport.readOnly,
          autoActions: watchdogReport.autoActions,
          generatedAt: watchdogReport.generatedAt,
          counts: watchdogReport.counts,
          stats: watchdogReport.stats,
          alerts: watchdogReport.alerts,
          suppressed: watchdogReport.suppressed,
          circuitBreakerRecommended: watchdogReport.circuitBreakerRecommended,
          needsHumanReview: watchdogReport.needsHumanReview,
          redaction: watchdogReport.redaction,
        },
        qc: {
          ok: qcReport.ok === true,
          canPublish: qcReport.canPublish === true,
          blockers: qcReport.blockers ?? [],
          warnings: qcReport.warnings ?? [],
          totals: qcReport.totals ?? {},
          rounds: qcReport.rounds ?? [],
          roundMeans: qcReport.roundMeans ?? [],
          avgAtK: qcReport.avgAtK ?? null,
          avgFromAllSlots: qcReport.avgFromAllSlots ?? null,
          recompute: qcReport.recompute ?? null,
          message: qcReport.message ?? null,
        },
        logs: {
          file: 'runner.log',
          present: log.present,
          bytes: log.bytes,
          scanned: log.text !== '',
        },
      },
      conclusion: [
        freezeSummary(freezeReport),
        credentialLeak
          ? `发现 ${watchdogReport.redaction.totalMatches} 处疑似凭据，已脱敏`
          : '未发现明文凭据（safeToShare=true）',
        qcReport.ok
          ? `QC 放行，avg@${qcReport.rounds.length}=${qcReport.avgAtK.toFixed(6)}`
          : 'QC 未通过，不输出 avg@k',
      ],
    };
    const safeReport = sanitizeForReport(report, [runDir]);
    const written = await atomicWriteJson(resolve(options.out), safeReport);
    ok(`已原子写出脱敏报告：${options.out}（${written.bytes} 字节）`);
    bullet('报告只含相对路径与已打码文本，不包含明文凭据或本机绝对路径');
  }

  process.exitCode = exitCode;
}

/* ------------------------------------------------------------------ *
 * help / main
 * ------------------------------------------------------------------ */

function printHelp() {
  console.log(`eval-watchtower · 零依赖的批量评测台账 / 只读看门狗 / 完整性 QC

用法：
  node src/cli.mjs demo
      用虚构数据演示完整闭环，纯内存，不写文件、不联网。

  node src/cli.mjs audit <ledger.json> [spec.json]
      对已有台账做完整性 QC；不通过时退出码 3，不输出 avg@k。

  node src/cli.mjs freeze --dataset <dir> --out <manifest.json>
      递归扫描本地题目目录，原子写出 SHA-256 冻结清单（相对正斜杠路径）。
      拒绝越界符号链接、空目录、超过大小上限的文件。

  node src/cli.mjs inspect --dir <runDir> [--out <report.json>] [--now <ms>]
      直接读取真实本地目录，完成：冻结校验 → 配置 diff → 只读看门狗巡检
      → 完整性 QC 与 avg@k 复算。--out 时原子写出脱敏 JSON 报告。
      退出码：0 全部通过；3 QC 未通过；4 疑似凭据泄露；5 冻结校验失败。

  node src/cli.mjs help
      显示本帮助。

示例目录：
  examples/sample-run/      完整脱敏样例（dataset / manifest / 台账 / 心跳 / 日志）

库入口：
  src/ledger.mjs     TaskLedger / verifyFreezeManifest / diffSamplingConfig
  src/watchdog.mjs   inspectRun / redactSecrets
  src/qcAuditor.mjs  auditCompleteness / assertPublishable / recomputeAvgAtK
  src/fileIO.mjs     collectDatasetFiles / readJsonStrict / atomicWriteJson
`);
}

async function main() {
  const [command = 'demo', ...args] = process.argv.slice(2);
  if (command === 'demo') {
    runDemo();
  } else if (command === 'audit') {
    runAudit(args);
  } else if (command === 'freeze') {
    await runFreeze(args);
  } else if (command === 'inspect') {
    await runInspect(args);
  } else if (command === 'help' || command === '--help' || command === '-h') {
    printHelp();
  } else {
    console.error(`未知命令：${command}\n`);
    printHelp();
    process.exitCode = 2;
  }
}

main().catch((error) => {
  const code = error?.code ? ` [${error.code}]` : '';
  console.error(`\n[失败]${code} ${error?.message ?? String(error)}`);
  if (process.env.DEBUG) console.error(error?.stack);
  process.exitCode = error?.code === 'E_USAGE' ? 2 : 1;
});
