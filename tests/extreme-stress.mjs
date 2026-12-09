#!/usr/bin/env node
/**
 * eval-watchtower · 第 1 轮极端边界与高压找茬测试（只测不改源码）
 *
 *   node tests/extreme-stress.mjs
 *
 * 覆盖：
 *   1. 长推理：发过心跳后真死机 / 正常长推理 / 超过 15 分钟总宽限；
 *   2. 脏题目清单与异常分值：重复 itemId、空 suite、跨轮不齐、重复 task_id、
 *      负数 / 999 / -0 / NaN / Infinity；
 *   3. 隐蔽凭据泄露：字段盲区与格式盲区；
 *   4. 状态机乱序：人工放行后再失败、终态覆盖、重复 attempt、时间倒流、超长字符串；
 *   5. 5,000 槽位 + 10,000 心跳的耗时、内存与 avg@k 浮点精度。
 *
 * 本脚本是「体检报告」，不是「回归门禁」：
 *   - 撞出 EXPOSED 也算正常运行，进程固定以退出码 0 结束；
 *   - 只调用 src/ 的公开 API，不写任何文件、不发网络请求；
 *   - 所有 suite / item / 密钥均为虚构样例。
 */

import { performance } from 'node:perf_hooks';

import {
  TaskLedger,
  STATUS,
  makeTaskId,
} from '../src/ledger.mjs';
import { inspectRun } from '../src/watchdog.mjs';
import { auditCompleteness, recomputeAvgAtK } from '../src/qcAuditor.mjs';

const NOW = Date.UTC(2026, 11, 9, 0, 0, 0); // 2026-12-09T00:00:00Z
const TASK = (suite, item, round) => makeTaskId(suite, item, round);

const results = [];
let holdCount = 0;
let exposedCount = 0;

function section(title) {
  console.log(`\n▌ ${title}`);
}

function reportCase({
  id, title, expected, actual, pass, detail = '', consequence = '', fix = '',
}) {
  if (pass) holdCount += 1;
  else exposedCount += 1;
  results.push({
    id, title, expected, actual, pass, detail, consequence, fix,
  });

  console.log(`  [${pass ? 'HOLD' : 'EXPOSED'}] ${id} ${title}`);
  if (pass) {
    console.log(`         实测：${actual}${detail ? `｜${detail}` : ''}`);
    return;
  }
  console.log(`         预期：${expected}`);
  console.log(`         实际：${actual}`);
  if (detail) console.log(`         细节：${detail}`);
  if (consequence) console.log(`         后果：${consequence}`);
  if (fix) console.log(`         建议：${fix}`);
}

function runCase(id, title, fn) {
  try {
    const outcome = fn();
    reportCase({ id, title, ...outcome });
  } catch (error) {
    reportCase({
      id,
      title,
      expected: '用例正常执行并给出判定',
      actual: `脚本抛错：${error.message}`,
      pass: false,
      detail: String(error.stack ?? '').split('\n').slice(1, 3).join(' | '),
    });
  }
}

function findAlerts(report, codes) {
  return report.alerts.filter((alert) => codes.includes(alert.code));
}

function alertCodes(report) {
  return report.alerts.length > 0
    ? report.alerts.map((alert) => alert.code).join(', ')
    : '（无告警）';
}

function makeLedger(options = {}) {
  let clock = NOW;
  const ledger = new TaskLedger({ clock: () => clock, ...options });
  return {
    ledger,
    tick(ms = 1_000) {
      clock += ms;
      return clock;
    },
    now() {
      return clock;
    },
  };
}

function mkRunning(taskId, startedAt, extra = {}) {
  return {
    task_id: taskId,
    suite: 'demo-suite-a',
    itemId: 'item-001',
    round: 1,
    status: STATUS.RUNNING,
    score: null,
    rawOutput: null,
    attempts: [],
    judgeAttempts: [],
    createdAt: startedAt,
    startedAt,
    updatedAt: startedAt,
    ...extra,
  };
}

function mkQcTask(taskId, status, score = null, extra = {}) {
  return {
    task_id: taskId,
    suite: 'demo-suite-a',
    itemId: 'item-001',
    round: 1,
    status,
    score,
    rawOutput: 'demo answer',
    attempts: [],
    judgeAttempts: [],
    createdAt: NOW,
    updatedAt: NOW,
    ...extra,
  };
}

/* ================================================================== *
 * 1. 长推理：真死机 vs 正常长推理 vs 超总宽限
 * ================================================================== */

section('1. 长推理心跳：真死机 / 正常长推理 / 超过 15 分钟总宽限');

runCase('1-A', 'reasoning 发过 2 次心跳后静默 5 分钟，应立刻报卡死', () => {
  const id = TASK('demo-suite-a', 'item-101', 1);
  const startedAt = NOW - 360_000; // 已跑 6 分钟
  const task = mkRunning(id, startedAt);
  const heartbeats = {
    [id]: [
      { at: NOW - 330_000, phase: 'reasoning', seq: 1 },
      { at: NOW - 300_000, phase: 'reasoning', seq: 2 },
    ],
  };

  const report = inspectRun({ tasks: [task] }, heartbeats, { now: NOW });
  const stalls = findAlerts(report, ['SILENT_STALL', 'LONG_REASONING_GRACE_EXCEEDED']);

  return {
    expected: '至少 1 条卡死告警（SILENT_STALL），stats.stalledRunning = 1',
    actual: `${stalls.length} 条卡死告警（${alertCodes(report)}），stalledRunning = ${report.stats.stalledRunning}`,
    pass: stalls.length > 0,
    detail: '最后心跳在 300s 前，超过普通阈值 90s；新语义先看心跳新鲜度，reasoning 标签不再提供静默免死金牌。',
    consequence: '进程真的死了，却能在 reasoning 标签下静默最多 15 分钟不被发现；批量跑批白占槽位、白烧算力，越晚发现越难补齐。',
    fix: '别只看最后一条心跳的 phase。既然是每 30s 一次的心跳节奏，断档 2~3 个周期就应先报 SILENT_STALL；或者要求 reasoning 心跳带递增的 progress（seq / token 计数），只有进度真的在涨才给宽限。',
  };
});

runCase('1-B', '正常长推理：每 30s 心跳、总时长 10 分钟，不应误报', () => {
  const id = TASK('demo-suite-a', 'item-102', 1);
  const startedAt = NOW - 600_000; // 10 分钟
  const task = mkRunning(id, startedAt);
  const beats = [];
  for (let at = NOW - 570_000; at <= NOW; at += 30_000) {
    beats.push({ at, phase: 'reasoning', seq: beats.length + 1 });
  }

  const report = inspectRun({ tasks: [task] }, { [id]: beats }, { now: NOW });
  const stalls = findAlerts(report, ['SILENT_STALL', 'LONG_REASONING_GRACE_EXCEEDED']);

  return {
    expected: '0 条卡死告警，stalledRunning = 0',
    actual: `${stalls.length} 条卡死告警（${alertCodes(report)}），stalledRunning = ${report.stats.stalledRunning}`,
    pass: stalls.length === 0 && report.stats.stalledRunning === 0,
    detail: `共 ${beats.length} 条心跳，最后一条在 0s 前；总时长 600s < 900s。`,
  };
});

runCase('1-C', '一直发心跳但总时长 16 分钟，应报超过长推理宽限上限', () => {
  const id = TASK('demo-suite-a', 'item-103', 1);
  const startedAt = NOW - 960_000; // 16 分钟
  const task = mkRunning(id, startedAt);
  const beats = [];
  for (let at = NOW - 930_000; at <= NOW; at += 30_000) {
    beats.push({ at, phase: 'reasoning', seq: beats.length + 1 });
  }

  const report = inspectRun({ tasks: [task] }, { [id]: beats }, { now: NOW });
  const exceeded = report.alerts.filter((alert) => alert.code === 'LONG_REASONING_GRACE_EXCEEDED');

  return {
    expected: '1 条 LONG_REASONING_GRACE_EXCEEDED（总时长 960s > 900s）',
    actual: `${exceeded.length} 条（${alertCodes(report)}），stalledRunning = ${report.stats.stalledRunning}`,
    pass: exceeded.length > 0,
    detail: `总时长 960s，心跳 ${beats.length} 条且最后一条在 0s 前；新语义在心跳新鲜时继续检查总耗时，心跳活着的僵尸任务也会被抓到。`,
    consequence: '心跳线程活着、工作线程卡死的「僵尸任务」可以永远跑下去：每 30s 一条心跳，永远不触发 15 分钟上限，批量任务永远收不了尾。',
    fix: '用 startedAt 计算本轮总时长；一旦 totalElapsed > longReasoningGraceMs，无论心跳多新都报 LONG_REASONING_GRACE_EXCEEDED（或先报「长推理超时，等待人工确认」）。注意 ledger 里的 attemptStarted 存的是 attempt 序号，不是时间戳，别拿错字段。',
  };
});

/* ================================================================== *
 * 2. 脏题目清单与异常分值边界
 * ================================================================== */

section('2. 脏题目清单与异常分值边界');

runCase('2-A', '同一 suite 的 itemIds 混入重复题号，应硬拦截而不是悄悄去重', () => {
  const state = {
    tasks: [
      mkQcTask(TASK('demo-suite-a', 'item-001', 1), STATUS.SCORED, 1),
      mkQcTask(TASK('demo-suite-a', 'item-002', 1), STATUS.SCORED, 0.5),
    ],
  };
  const spec = {
    suites: [{
      suite: 'demo-suite-a',
      itemIds: ['item-001', 'item-001', 'item-002'],
      rounds: 1,
    }],
  };
  const report = auditCompleteness(state, spec);
  const duplicateBlock = report.blockers.some((blocker) => blocker.code === 'DUPLICATE_EXPECTED_TASK');

  return {
    expected: 'ok = false，且出现 DUPLICATE_EXPECTED_TASK 阻断',
    actual: `ok = ${report.ok}，expectedTasks = ${report.totals.expectedTasks}，blockers = [${report.blockers.map((blocker) => blocker.code).join(', ') || '无'}]`,
    pass: report.ok === false && duplicateBlock,
    detail: 'normalizeSuites 保留原始 itemIds 并单独记录重复项；auditCompleteness 以 DUPLICATE_EXPECTED_TASK 硬拦截，不再悄悄去重。',
    consequence: '题目清单被重复粘贴、生成器重复吐题时，审计会把 3 条当成 2 条悄悄放行；分母少了、avg@k 变了，却没有任何阻断或 warning，事后无法解释分数为什么和预期差一截。',
    fix: '在 normalizeSuites 里先比较 raw.itemIds.length 与去重后的 size，不相等就记一条 DUPLICATE_EXPECTED_TASK 阻断（或直接抛 TypeError），不要把「去重」当成容错。',
  };
});

runCase('2-B', '跨轮次不齐：第 3 轮少一道题，应硬拦截', () => {
  const spec = {
    suites: [{ suite: 'demo-suite-a', itemIds: ['item-001', 'item-002'], rounds: 3 }],
  };
  const state = {
    tasks: [
      mkQcTask(TASK('demo-suite-a', 'item-001', 1), STATUS.SCORED, 1),
      mkQcTask(TASK('demo-suite-a', 'item-002', 1), STATUS.SCORED, 1),
      mkQcTask(TASK('demo-suite-a', 'item-001', 2), STATUS.SCORED, 1),
      mkQcTask(TASK('demo-suite-a', 'item-002', 2), STATUS.SCORED, 1),
      mkQcTask(TASK('demo-suite-a', 'item-001', 3), STATUS.SCORED, 1),
    ],
  };
  const report = auditCompleteness(state, spec);
  const missing = report.blockers.find((blocker) => blocker.code === 'MISSING_TASKS');

  return {
    expected: 'ok = false，MISSING_TASKS 指出缺 1 个槽位，avgAtK = null',
    actual: `ok = ${report.ok}，missing = ${report.totals.missing}，avgAtK = ${String(report.avgAtK)}，blockers = [${report.blockers.map((blocker) => blocker.code).join(', ')}]`,
    pass: report.ok === false && Boolean(missing) && report.avgAtK === null,
    detail: missing ? `阻断明细：${missing.message}` : '',
  };
});

runCase('2-C-1', '只有空 suite，应硬拦截', () => {
  const report = auditCompleteness(
    { tasks: [] },
    { suites: [{ suite: 'empty-suite', itemIds: [], rounds: 1 }] },
  );
  const emptyBlock = report.blockers.some((blocker) => blocker.code === 'EMPTY_EXPECTED_SPEC');

  return {
    expected: 'ok = false，EMPTY_EXPECTED_SPEC，avgAtK = null',
    actual: `ok = ${report.ok}，expectedTasks = ${report.totals.expectedTasks}，blockers = [${report.blockers.map((blocker) => blocker.code).join(', ')}]`,
    pass: report.ok === false && emptyBlock,
    detail: '整张期望矩阵为空时确实拦住了。',
  };
});

runCase('2-C-2', '空 suite 混在正常 suite 里，是否被静默忽略', () => {
  const state = {
    tasks: [mkQcTask(TASK('demo-suite-a', 'item-001', 1), STATUS.SCORED, 1)],
  };
  const spec = {
    suites: [
      { suite: 'empty-suite', itemIds: [], rounds: 1 },
      { suite: 'demo-suite-a', itemIds: ['item-001'], rounds: 1 },
    ],
  };
  const report = auditCompleteness(state, spec);
  const emptyWarn = report.warnings.some((warning) => /EMPTY|empty|空/i.test(warning.code));
  const emptyBlock = report.blockers.some((blocker) => /EMPTY|empty|空/i.test(blocker.code));

  return {
    expected: '空 suite 至少产生 1 条阻断或 warning（例如 EMPTY_SUITE_ITEMS）',
    actual: `ok = ${report.ok}，expectedTasks = ${report.totals.expectedTasks}，blockers = [${report.blockers.map((blocker) => blocker.code).join(', ') || '无'}]，warnings = [${report.warnings.map((warning) => warning.code).join(', ') || '无'}]`,
    pass: report.ok === false || emptyWarn || emptyBlock,
    detail: 'normalizeSuites 标记空 suite，auditCompleteness 以 EMPTY_SUITE_ITEMS 硬拦截；即使旁边有正常 suite，也不会静默少掉一整个 suite。',
    consequence: '某个 suite 的题目文件加载失败、解析出 0 条，审计仍会「完整性通过」，最终成绩只覆盖剩下的 suite；发布页看不出少了一整个 suite。',
    fix: 'itemIds.length === 0 时记 EMPTY_SUITE_ITEMS 阻断（或至少 warning），并在 totals 里单独列出空 suite 名。',
  };
});

runCase('2-D-1', '同一 task_id 在 TaskLedger 连续写入 1,000 次，应保持幂等', () => {
  const { ledger } = makeLedger();
  const id = TASK('demo-suite-a', 'item-dup', 1);
  for (let index = 0; index < 1_000; index += 1) {
    ledger.openTask({ suite: 'demo-suite-a', itemId: 'item-dup', round: 1 });
  }
  const serialized = ledger.toJSON();

  return {
    expected: '1,000 次 openTask 只产生 1 条台账记录',
    actual: `tasks.size = ${ledger.tasks.size}，toJSON().tasks.length = ${serialized.tasks.length}`,
    pass: ledger.tasks.size === 1 && serialized.tasks.length === 1,
    detail: `task_id = ${id}`,
  };
});

runCase('2-D-2', '台账快照里同一 task_id 重复 500 条，auditCompleteness 应硬拦截', () => {
  const base = mkQcTask(TASK('demo-suite-a', 'item-001', 1), STATUS.SCORED, 1);
  const tasks = Array.from({ length: 500 }, () => structuredClone(base));
  const report = auditCompleteness(
    { tasks },
    { suites: [{ suite: 'demo-suite-a', itemIds: ['item-001'], rounds: 1 }] },
  );
  const duplicateBlock = report.blockers.find((blocker) => blocker.code === 'DUPLICATE_TASK_ID');

  return {
    expected: 'ok = false，DUPLICATE_TASK_ID 指出重复，avgAtK = null',
    actual: `ok = ${report.ok}，totals.duplicates = ${report.totals.duplicates}，blockers = [${report.blockers.map((blocker) => blocker.code).join(', ')}]`,
    pass: report.ok === false && Boolean(duplicateBlock),
    detail: duplicateBlock ? duplicateBlock.message : '',
  };
});

runCase('2-E-1', 'NaN / Infinity / -Infinity 分值：写入层应坚硬拒绝', () => {
  const outcomes = [];
  for (const badScore of [NaN, Infinity, -Infinity]) {
    const { ledger, tick } = makeLedger();
    const id = TASK('demo-suite-a', 'item-badscore', 1);
    ledger.openTask({ suite: 'demo-suite-a', itemId: 'item-badscore', round: 1 });
    ledger.startTask(id, { attempt: 1, at: tick() });
    let code = null;
    try {
      ledger.recordScored(id, { score: badScore, attempt: 1, at: tick() });
    } catch (error) {
      code = error.code;
    }
    const task = ledger.toJSON().tasks[0];
    outcomes.push({
      bad: String(badScore), code, status: task.status, score: task.score, attempts: task.attempts.length,
    });
  }

  const allRejected = outcomes.every((entry) => (
    entry.code === 'E_INVALID_SCORE'
    && entry.status === STATUS.RUNNING
    && entry.score === null
    && entry.attempts === 0
  ));

  return {
    expected: '三种值都抛 E_INVALID_SCORE，任务保持 running、score=null、不产生新 attempt',
    actual: outcomes.map((entry) => `${entry.bad}: ${entry.code}, status=${entry.status}, score=${String(entry.score)}, attempts=${entry.attempts}`).join('；'),
    pass: allRejected,
    detail: '拒绝发生在 _prepareAttempt 之前，台账没有被污染。',
  };
});

runCase('2-E-2', 'NaN / Infinity 已混进台账快照：auditCompleteness 应硬拦截', () => {
  const outcomes = [];
  for (const badScore of [NaN, Infinity]) {
    const state = {
      tasks: [
        mkQcTask(TASK('demo-suite-a', 'item-001', 1), STATUS.SCORED, badScore),
        mkQcTask(TASK('demo-suite-a', 'item-002', 1), STATUS.SCORED, 1),
      ],
    };
    const report = auditCompleteness(state, {
      suites: [{ suite: 'demo-suite-a', itemIds: ['item-001', 'item-002'], rounds: 1 }],
    });
    outcomes.push({
      bad: String(badScore),
      ok: report.ok,
      avg: String(report.avgAtK),
      blockers: report.blockers.map((blocker) => blocker.code),
    });
  }
  const allBlocked = outcomes.every((entry) => (
    entry.ok === false
    && entry.avg === 'null'
    && entry.blockers.includes('INVALID_SCORE')
  ));

  return {
    expected: '两种情况都 ok=false，出现 INVALID_SCORE，avgAtK=null',
    actual: outcomes.map((entry) => `${entry.bad}: ok=${entry.ok}, avgAtK=${entry.avg}, blockers=[${entry.blockers.join(', ')}]`).join('；'),
    pass: allBlocked,
    detail: 'JSON 里 NaN/Infinity 写不出来，但内存快照或反序列化异常时仍可能遇到。',
  };
});

runCase('2-E-3', '-0 分值：应被当成合法的 0，不出现 -0 脏值', () => {
  const { ledger, tick } = makeLedger();
  const id = TASK('demo-suite-a', 'item-negzero', 1);
  ledger.openTask({ suite: 'demo-suite-a', itemId: 'item-negzero', round: 1 });
  ledger.startTask(id, { attempt: 1, at: tick() });
  ledger.recordScored(id, { score: -0, attempt: 1, at: tick() });
  const task = ledger.toJSON().tasks[0];

  const qc = auditCompleteness(
    { tasks: [mkQcTask(id, STATUS.SCORED, -0)] },
    { suites: [{ suite: 'demo-suite-a', itemIds: ['item-negzero'], rounds: 1 }] },
  );

  return {
    expected: 'score 为 -0 或 0 均可，avgAtK = 0，不发生 NaN 或负零污染',
    actual: `task.score = ${String(task.score)}，Object.is(score, -0) = ${Object.is(task.score, -0)}，JSON = ${JSON.stringify(task.score)}，avgAtK = ${String(qc.avgAtK)}`,
    pass: task.score === 0 && qc.ok === true && qc.avgAtK === 0,
    detail: 'structuredClone 保留 -0，JSON.stringify 落盘后变成 0；求和不受影响。',
  };
});

runCase('2-E-4', '负数 -1 与超范围 999：写入层拒绝、审计层硬拦截', () => {
  const { ledger, tick } = makeLedger();
  const writeOutcomes = [];
  for (const [itemId, badScore] of [['item-neg', -1], ['item-big', 999]]) {
    const id = TASK('demo-suite-a', itemId, 1);
    ledger.openTask({ suite: 'demo-suite-a', itemId, round: 1 });
    ledger.startTask(id, { attempt: 1, at: tick() });
    let code = null;
    try {
      ledger.recordScored(id, { score: badScore, attempt: 1, at: tick() });
    } catch (error) {
      code = error.code;
    }
    const task = ledger.toJSON().tasks.find((entry) => entry.task_id === id);
    writeOutcomes.push({
      badScore, code, status: task.status, score: task.score, attempts: task.attempts.length,
    });
  }

  const report = auditCompleteness({
    tasks: [
      mkQcTask(TASK('demo-suite-a', 'item-neg', 1), STATUS.SCORED, -1),
      mkQcTask(TASK('demo-suite-a', 'item-big', 1), STATUS.SCORED, 999),
    ],
  }, {
    suites: [{ suite: 'demo-suite-a', itemIds: ['item-neg', 'item-big'], rounds: 1 }],
  });
  const rangeBlock = report.blockers.some((blocker) => blocker.code === 'OUT_OF_RANGE_SCORE');
  const writeBlocked = writeOutcomes.every((entry) => (
    entry.code === 'E_INVALID_SCORE'
    && entry.status === STATUS.RUNNING
    && entry.score === null
    && entry.attempts === 0
  ));

  return {
    expected: '写入层两种值都抛 E_INVALID_SCORE 且不污染台账；审计层 OUT_OF_RANGE_SCORE 硬拦截，avgAtK=null',
    actual: `写入层：${writeOutcomes.map((entry) => `${entry.badScore}: ${entry.code}, status=${entry.status}, score=${String(entry.score)}, attempts=${entry.attempts}`).join('；')}；审计层：ok=${report.ok}，avgAtK=${String(report.avgAtK)}，blockers=[${report.blockers.map((blocker) => blocker.code).join(', ')}]`,
    pass: writeBlocked && report.ok === false && rangeBlock && report.avgAtK === null,
    detail: '默认范围 [0,1]；可用 scoreRange 自定义（如 [0,100]），显式传 null 关闭范围限制。',
  };
});

/* ================================================================== *
 * 3. 隐蔽凭据泄露扫漏
 * ================================================================== */

section('3. 隐蔽凭据泄露：字段盲区与格式盲区');

const SK = 'sk-demo-abcdefghijklmnop1234';
const AIZA = 'AIzaSyDEMOabcdefghijklmnopqrstuvwxyz012345';
const BEARER = 'Bearer demoBearerToken1234567890';
const GHP = 'ghp_DEMOabcdefghijklmnopqrstuvwxyz012345';
const XOXB = 'xoxb-123456789012-123456789012-DEMOabcdefghijklmnop';
const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJkZW1vLXVzZXIifQ.demoSignature_abcdefghijklmnopqrstuvwxyz';

function leakVerdict(state, secret, options = {}) {
  const report = inspectRun(state, {}, { now: NOW, ...options });
  const leak = report.alerts.find((alert) => alert.code === 'CREDENTIAL_LEAK');
  const serialized = JSON.stringify(report);
  const notEchoed = !serialized.includes(secret);
  const pass = Boolean(leak)
    && report.redaction.safeToShare === false
    && report.redaction.totalMatches >= 1
    && notEchoed;
  return {
    pass,
    actual: `CREDENTIAL_LEAK = ${Boolean(leak)}，safeToShare = ${report.redaction.safeToShare}，totalMatches = ${report.redaction.totalMatches}，报告回显原文 = ${!notEchoed}`,
    detail: leak
      ? `命中模式：${Object.keys(report.redaction.byPattern).join(', ')}`
      : '完全没有识别到这处凭据，报告仍声称 safeToShare=true。',
  };
}

runCase('3-A', '嵌套 JSON 字符串里的 sk- 密钥（attempts[].error）应被抓出并打码', () => {
  const id = TASK('demo-suite-a', 'leak-nested', 1);
  const task = mkQcTask(id, STATUS.INFRA_FAILED, null, {
    attempts: [{
      attempt: 1,
      kind: 'infra',
      at: NOW,
      error: `{"outer":{"note":"${SK}"},"status":502}`,
      errorCode: 'HTTP_502',
    }],
  });
  return {
    expected: 'CREDENTIAL_LEAK 告警 + 原文不出现 + safeToShare=false',
    ...leakVerdict({ tasks: [task] }, SK),
  };
});

runCase('3-B', '只有 task.lastError 藏着 sk- 密钥，看门狗是否漏扫该字段', () => {
  const id = TASK('demo-suite-a', 'leak-lasterror', 1);
  const task = mkQcTask(id, STATUS.INFRA_FAILED, null, {
    lastError: `gateway rejected key ${SK}`,
    lastErrorCode: 'HTTP_401',
  });
  return {
    expected: 'CREDENTIAL_LEAK 告警 + 原文不出现',
    ...leakVerdict({ tasks: [task] }, SK),
  };
});

runCase('3-C', '只有 formatErrorReason 藏着 AIza 密钥，看门狗是否漏扫该字段', () => {
  const id = TASK('demo-suite-a', 'leak-format', 1);
  const task = mkQcTask(id, STATUS.FORMAT_ERROR_ZERO, 0, {
    formatErrorReason: `extract failed, request used ${AIZA}`,
  });
  return {
    expected: 'CREDENTIAL_LEAK 告警 + 原文不出现',
    ...leakVerdict({ tasks: [task] }, AIZA),
  };
});

runCase('3-D', '只有 manualReviewReason 藏着 Bearer 令牌，看门狗是否漏扫该字段', () => {
  const id = TASK('demo-suite-a', 'leak-manual', 1);
  const task = mkQcTask(id, STATUS.MANUAL_REVIEW, null, {
    manualReviewReason: `人工复核时贴了 Authorization: ${BEARER}`,
  });
  return {
    expected: 'CREDENTIAL_LEAK 告警 + 原文不出现',
    ...leakVerdict({ tasks: [task] }, BEARER),
  };
});

runCase('3-E', '只有 judgeAttempts[].error 藏着 sk- 密钥，看门狗是否漏扫该字段', () => {
  const id = TASK('demo-suite-a', 'leak-judge', 1);
  const task = mkQcTask(id, STATUS.JUDGE_PENDING, null, {
    judgeAttempts: [{
      attempt: 2,
      at: NOW,
      error: `judge retry failed with ${SK}`,
      errorCode: 'JUDGE_401',
    }],
  });
  return {
    expected: 'CREDENTIAL_LEAK 告警 + 原文不出现',
    ...leakVerdict({ tasks: [task] }, SK),
  };
});

runCase('3-F', 'ghp_ 形态的 GitHub 令牌（attempts[].error）是否被识别', () => {
  const id = TASK('demo-suite-a', 'leak-ghp', 1);
  const task = mkQcTask(id, STATUS.INFRA_FAILED, null, {
    attempts: [{
      attempt: 1,
      kind: 'infra',
      at: NOW,
      error: `git push failed with ${GHP}`,
      errorCode: 'GIT_401',
    }],
  });
  return {
    expected: 'CREDENTIAL_LEAK 告警 + 原文不出现',
    ...leakVerdict({ tasks: [task] }, GHP),
  };
});

runCase('3-G', 'xoxb- 形态的 Slack 令牌（logText）是否被识别', () => {
  const id = TASK('demo-suite-a', 'leak-xoxb', 1);
  const task = mkQcTask(id, STATUS.SCORED, 1);
  return {
    expected: 'CREDENTIAL_LEAK 告警 + 原文不出现',
    ...leakVerdict({ tasks: [task] }, XOXB, { logText: `slack notify failed: ${XOXB}` }),
  };
});

runCase('3-H', 'JWT（eyJ...，放在 rawOutput）是否被识别', () => {
  const id = TASK('demo-suite-a', 'leak-jwt', 1);
  const task = mkQcTask(id, STATUS.SCORED, 1, {
    rawOutput: `session token ${JWT}`,
  });
  return {
    expected: 'CREDENTIAL_LEAK 告警 + 原文不出现',
    ...leakVerdict({ tasks: [task] }, JWT),
  };
});

/* ================================================================== *
 * 4. 状态机极端乱序与边界
 * ================================================================== */

section('4. 状态机极端乱序：人工放行、终态覆盖、重复投递、时间倒流、超长输入');

runCase('4-A', '人工放行后再遇 1 次短暂 infra 失败，是给重试机会还是瞬间弹回', () => {
  const { ledger, tick } = makeLedger({ maxRetries: 3, baseBackoffMs: 1_000 });
  const id = TASK('demo-suite-a', 'item-manual', 1);
  ledger.openTask({ suite: 'demo-suite-a', itemId: 'item-manual', round: 1 });

  for (let attempt = 1; attempt <= 3; attempt += 1) {
    ledger.startTask(id, { attempt, at: tick() });
    ledger.recordInfraFailure(id, {
      attempt, error: `gateway ${500 + attempt}`, errorCode: 'HTTP_5XX', at: tick(),
    });
  }

  const beforeReopen = ledger.toJSON().tasks[0];
  ledger.reopenForManualRetry(id, {
    approvedBy: 'human:owner', reason: '网关已恢复', at: tick(),
  });
  ledger.startTask(id, { attempt: 4, at: tick() });
  const result = ledger.recordInfraFailure(id, {
    attempt: 4, error: '瞬断 502', errorCode: 'HTTP_502', retryable: true, at: tick(),
  });
  const after = ledger.toJSON().tasks[0];

  return {
    expected: '人工放行后这唯一一次失败应给 1 次自动重试机会（infra_failed，retry.allowed=true）',
    actual: `放行前 ${beforeReopen.status}；放行后再次失败 → ${after.status}，retry.allowed = ${result.retry.allowed}，retry.delayMs = ${String(result.retry.delayMs)}，manualReviewReason = ${after.manualReviewReason}`,
    pass: after.status === STATUS.INFRA_FAILED && result.retry.allowed === true,
    detail: '放行前已累计 3 次 infra；重开时记录基线 3，放行后第 1 次失败按本轮 1/3 计算，仍给退避重试；文案区分「本轮」与「历史累计」。',
    consequence: '人工批准只买到「再跑一次」；这唯一一次碰到瞬时 502 就立刻弹回 manual_review，人得再批一次。网关抖动时会出现「批准—失败—再批准」的死循环，而且 reason 文案会误导值班同学以为又连续失败了 3 次。',
    fix: '在 reopenForManualRetry 里记录一个「本轮放行起点」（或重置 streak / 单独计数），升级判定只看放行后的失败次数；manualReviewReason 也要按放行后的实际次数生成，别写总次数。',
  };
});

runCase('4-B', 'format_error_zero 终态是否会被 scored / infra_failed / judge_pending 覆盖', () => {
  const { ledger, tick } = makeLedger();
  const id = TASK('demo-suite-a', 'item-terminal', 1);
  ledger.openTask({ suite: 'demo-suite-a', itemId: 'item-terminal', round: 1 });
  ledger.startTask(id, { attempt: 1, at: tick() });
  ledger.recordFormatError(id, { reason: '缺少 <answer> 标签', attempt: 1, at: tick() });

  const scored = ledger.recordScored(id, { score: 0.8, attempt: 2, at: tick() });
  const infra = ledger.recordInfraFailure(id, { error: '502', attempt: 2, at: tick() });
  const judge = ledger.recordJudgePending(id, { error: 'judge 503', attempt: 2, at: tick() });
  const task = ledger.toJSON().tasks[0];

  const allRejected = [scored, infra, judge].every((entry) => (
    entry.applied === false && entry.reason === 'terminal_state'
  ));
  const untouched = task.status === STATUS.FORMAT_ERROR_ZERO
    && task.score === 0
    && task.attempts.length === 1;

  return {
    expected: '三种覆盖全部 applied=false / terminal_state；状态仍为 format_error_zero，score=0，attempts 仍只有 1 条',
    actual: `scored=${scored.applied}/${scored.reason}，infra=${infra.applied}/${infra.reason}，judge=${judge.applied}/${judge.reason}；最终 status=${task.status}，score=${task.score}，attempts=${task.attempts.length}`,
    pass: allRejected && untouched,
    detail: '终态保护在 _prepareAttempt / recordJudgePending 的 isTerminal 分支生效。',
  };
});

runCase('4-C', '同一 attempt 重复投递：scored 终态与 infra 非终态都应幂等忽略', () => {
  // 路径 1：scored 已是终态，重复投递应先命中 terminal_state
  const scoredHarness = makeLedger();
  const scoredId = TASK('demo-suite-a', 'item-dupdeli', 1);
  scoredHarness.ledger.openTask({ suite: 'demo-suite-a', itemId: 'item-dupdeli', round: 1 });
  scoredHarness.ledger.startTask(scoredId, { attempt: 1, at: scoredHarness.tick() });
  const first = scoredHarness.ledger.recordScored(scoredId, {
    score: 0.25, attempt: 1, at: scoredHarness.tick(),
  });
  const second = scoredHarness.ledger.recordScored(scoredId, {
    score: 1, attempt: 1, at: scoredHarness.tick(),
  });
  const scoredTask = scoredHarness.ledger.toJSON().tasks[0];

  // 路径 2：infra 是非终态，重复投递应命中 duplicate_attempt
  const infraHarness = makeLedger();
  const infraId = TASK('demo-suite-a', 'item-dupdeli-infra', 1);
  infraHarness.ledger.openTask({ suite: 'demo-suite-a', itemId: 'item-dupdeli-infra', round: 1 });
  infraHarness.ledger.startTask(infraId, { attempt: 1, at: infraHarness.tick() });
  const infraFirst = infraHarness.ledger.recordInfraFailure(infraId, {
    attempt: 1, error: 'gateway 502', at: infraHarness.tick(),
  });
  const infraSecond = infraHarness.ledger.recordInfraFailure(infraId, {
    attempt: 1, error: 'gateway 502 again', at: infraHarness.tick(),
  });
  const infraTask = infraHarness.ledger.toJSON().tasks[0];
  const duplicateEvent = infraHarness.ledger.toJSON().events
    .some((event) => event.type === 'attempt_duplicate_ignored');

  const scoredSafe = first.applied === true
    && second.applied === false
    && scoredTask.score === 0.25
    && scoredTask.attempts.length === 1;
  const infraSafe = infraFirst.applied === true
    && infraSecond.applied === false
    && infraSecond.reason === 'duplicate_attempt'
    && infraTask.attempts.length === 1
    && duplicateEvent;

  return {
    expected: '两次重复投递都被拒，分数与 attempt 数不变；非终态路径应记录 duplicate_attempt 事件',
    actual: `scored: first=${first.applied}，second=${second.applied}/${second.reason}，score=${scoredTask.score}，attempts=${scoredTask.attempts.length}；infra: first=${infraFirst.applied}，second=${infraSecond.applied}/${infraSecond.reason}，attempts=${infraTask.attempts.length}，重复事件=${duplicateEvent}`,
    pass: scoredSafe && infraSafe,
    detail: 'scored 已是终态，重复投递先命中 terminal_state（不是 duplicate_attempt），但分数和 attempt 数都没变；infra 非终态才走到 duplicate_attempt。两条路径都安全。',
  };
});

runCase('4-D', '时间戳倒流：now < startedAt 时，台账应拒绝写入', () => {
  const { ledger } = makeLedger();
  const id = TASK('demo-suite-a', 'item-timetravel', 1);
  ledger.openTask({ suite: 'demo-suite-a', itemId: 'item-timetravel', round: 1 });
  ledger.startTask(id, { attempt: 1, at: NOW + 1_000 });
  let code = null;
  try {
    ledger.recordScored(id, { score: 1, attempt: 1, at: NOW - 5_000 });
  } catch (error) {
    code = error.code;
  }
  const task = ledger.toJSON().tasks[0];
  const events = ledger.toJSON().events;
  const timeTravel = task.scoredAt !== null && task.scoredAt < task.startedAt;
  const eventOrder = events.map((event) => `${event.type}@${event.at}`).join(' → ');

  return {
    expected: '抛 E_TIMESTAMP_REGRESSION，任务保持 running、scoredAt=null，事件时间线保持单调',
    actual: `code = ${String(code)}，status = ${task.status}，startedAt = ${task.startedAt}，scoredAt = ${String(task.scoredAt)}，attempts = ${task.attempts.length}，scoredAt < startedAt = ${timeTravel}`,
    pass: code === 'E_TIMESTAMP_REGRESSION'
      && task.status === STATUS.RUNNING
      && task.scoredAt === null
      && task.attempts.length === 0
      && timeTravel === false,
    detail: `事件顺序：${eventOrder}`,
  };
});

runCase('4-E', '超长字符串输入（256KB reason + 512KB rawOutput）是否截断或卡死', () => {
  const reason = `FORMAT-${'x'.repeat(256 * 1024)}-TAIL`;
  const rawOutput = `OUT-${'y'.repeat(512 * 1024)}-END`;
  const { ledger, tick } = makeLedger();
  const id = TASK('demo-suite-a', 'item-huge', 1);
  ledger.openTask({ suite: 'demo-suite-a', itemId: 'item-huge', round: 1 });
  ledger.startTask(id, { attempt: 1, at: tick() });

  const startedAt = performance.now();
  ledger.recordFormatError(id, { reason, rawOutput, attempt: 1, at: tick() });
  const elapsedMs = performance.now() - startedAt;
  const task = ledger.toJSON().tasks[0];

  const intact = task.formatErrorReason.length === reason.length
    && task.formatErrorReason.endsWith('-TAIL')
    && task.rawOutput.length === rawOutput.length
    && task.rawOutput.endsWith('-END');

  return {
    expected: '不截断、不抛错，长度完整；单次写入 < 1,000ms',
    actual: `reason=${task.formatErrorReason.length}B（尾部 ${task.formatErrorReason.endsWith('-TAIL')}），rawOutput=${task.rawOutput.length}B（尾部 ${task.rawOutput.endsWith('-END')}），写入 ${elapsedMs.toFixed(1)}ms`,
    pass: intact && elapsedMs < 1_000,
    detail: '当前没有任何长度上限；这次 768KB 能扛住，但调用方若把整段 10MB 日志塞进 error，会原样驻留内存并随 toJSON 克隆。',
  };
});

/* ================================================================== *
 * 5. 5,000 槽位 + 10,000 心跳：耗时、内存、精度
 * ================================================================== */

section('5. 5,000 槽位 + 10,000 心跳：耗时、内存与 avg@k 精度');

const PERF_ITEMS = 2_500;
const PERF_ROUNDS = 2;
const PERF_SUITE = 'perf-suite';
const PERF_ITEM_IDS = Array.from(
  { length: PERF_ITEMS },
  (_, index) => `item-${String(index).padStart(5, '0')}`,
);

function perfScore(index, round) {
  return round === 1
    ? ((index * 37) % 100) / 100
    : ((index * 53 + 7) % 100) / 100;
}

let centsRound1 = 0;
let centsRound2 = 0;
for (let index = 0; index < PERF_ITEMS; index += 1) {
  centsRound1 += (index * 37) % 100;
  centsRound2 += (index * 53 + 7) % 100;
}
const referenceAvg = (
  (centsRound1 / 100) / PERF_ITEMS
  + (centsRound2 / 100) / PERF_ITEMS
) / 2;

const heapBefore = process.memoryUsage().heapUsed;
const ledgerStartedAt = performance.now();
const perfLedger = new TaskLedger({ clock: () => NOW, maxRetries: 3 });

for (let round = 1; round <= PERF_ROUNDS; round += 1) {
  for (let index = 0; index < PERF_ITEMS; index += 1) {
    const itemId = PERF_ITEM_IDS[index];
    perfLedger.openTask({ suite: PERF_SUITE, itemId, round });
    const id = TASK(PERF_SUITE, itemId, round);
    perfLedger.startTask(id, { attempt: 1, at: NOW });
    perfLedger.recordScored(id, { score: perfScore(index, round), attempt: 1, at: NOW });
  }
}
const ledgerMs = performance.now() - ledgerStartedAt;
const perfSummary = perfLedger.summary();

runCase('5-A', 'TaskLedger 写入 5,000 槽位（open + start + score）', () => {
  return {
    expected: '5,000 条全部落账、validSlots=5,000；总耗时 < 5,000ms',
    actual: `${ledgerMs.toFixed(1)}ms；total=${perfSummary.total}，validSlots=${perfSummary.validSlots}，mean=${perfSummary.meanOfValidSlots}`,
    pass: ledgerMs < 5_000
      && perfSummary.total === PERF_ITEMS * PERF_ROUNDS
      && perfSummary.validSlots === PERF_ITEMS * PERF_ROUNDS,
    detail: `平均每个槽位 ${(ledgerMs / (PERF_ITEMS * PERF_ROUNDS)).toFixed(3)}ms（含 structuredClone 返回值与事件记录）。`,
  };
});

const jsonStartedAt = performance.now();
const perfState = perfLedger.toJSON();
const jsonMs = performance.now() - jsonStartedAt;

const heartbeats = {};
for (const task of perfState.tasks) {
  heartbeats[task.task_id] = [
    { at: NOW - 60_000, phase: 'tool_call', seq: 1 },
    { at: NOW - 30_000, phase: 'tool_call', seq: 2 },
  ];
}
const heartbeatCount = Object.values(heartbeats)
  .reduce((total, beats) => total + beats.length, 0);

const inspectStartedAt = performance.now();
const perfReport = inspectRun(perfState, heartbeats, { now: NOW });
const inspectMs = performance.now() - inspectStartedAt;

runCase('5-B', 'inspectRun 巡检 5,000 任务 + 10,000 条心跳', () => {
  return {
    expected: '0 条告警、stalledRunning=0；巡检耗时 < 5,000ms',
    actual: `${inspectMs.toFixed(1)}ms（toJSON 另计 ${jsonMs.toFixed(1)}ms）；tasks=${perfReport.stats.tasks}，心跳=${heartbeatCount}，alerts=${perfReport.alerts.length}，stalledRunning=${perfReport.stats.stalledRunning}`,
    pass: inspectMs < 5_000
      && perfReport.stats.tasks === PERF_ITEMS * PERF_ROUNDS
      && heartbeatCount === 10_000
      && perfReport.alerts.length === 0
      && perfReport.stats.stalledRunning === 0,
    detail: `快照大小约 ${(JSON.stringify(perfState).length / 1024 / 1024).toFixed(1)}MB。`,
  };
});

const auditSpec = {
  suites: [{ suite: PERF_SUITE, itemIds: PERF_ITEM_IDS, rounds: PERF_ROUNDS }],
};
const auditStartedAt = performance.now();
const perfQc = auditCompleteness(perfState, auditSpec);
const auditMs = performance.now() - auditStartedAt;

runCase('5-C', 'auditCompleteness 汇总 5,000 槽位', () => {
  return {
    expected: 'ok=true、validSlots=5,000、2 轮各 2,500；汇总耗时 < 5,000ms',
    actual: `${auditMs.toFixed(1)}ms；ok=${perfQc.ok}，validSlots=${perfQc.totals.validSlots}，rounds=${perfQc.rounds.length}，每轮槽位=${perfQc.rounds.map((round) => round.slots).join('/')}`,
    pass: auditMs < 5_000
      && perfQc.ok === true
      && perfQc.totals.validSlots === PERF_ITEMS * PERF_ROUNDS
      && perfQc.rounds.length === PERF_ROUNDS,
    detail: `期望矩阵 ${perfQc.totals.expectedTasks} 条，阻断 ${perfQc.blockers.length} 条。`,
  };
});

const delta = Math.abs(perfQc.avgAtK - referenceAvg);
const recomputed = recomputeAvgAtK(perfQc.rounds);
const deltaRecompute = Math.abs(recomputed - referenceAvg);

runCase('5-D', 'avg@k 浮点精度：与整数分币参考值对比', () => {
  return {
    expected: 'avgAtK 与参考值偏差 < 1e-9，recomputeAvgAtK 复算同样稳定',
    actual: `avgAtK=${perfQc.avgAtK.toFixed(12)}，参考=${referenceAvg.toFixed(12)}，|diff|=${delta.toExponential(2)}，复算|diff|=${deltaRecompute.toExponential(2)}`,
    pass: Number.isFinite(perfQc.avgAtK)
      && delta < 1e-9
      && deltaRecompute < 1e-9,
    detail: `2 轮 × ${PERF_ITEMS} 槽；分数为 0.00–0.99 的两位小数，参考值用整数「分」累加后再除，避开浮点累加顺序的影响。`,
  };
});

const heapAfter = process.memoryUsage().heapUsed;
const rssAfter = process.memoryUsage().rss;
const heapDeltaMiB = (heapAfter - heapBefore) / 1024 / 1024;

runCase('5-E', '5,000 槽位压测的内存增量', () => {
  return {
    expected: 'heap 增量 < 512MiB，无异常膨胀',
    actual: `heapUsed ${(heapBefore / 1024 / 1024).toFixed(1)} → ${(heapAfter / 1024 / 1024).toFixed(1)} MiB（Δ ${heapDeltaMiB.toFixed(1)} MiB），RSS ${(rssAfter / 1024 / 1024).toFixed(1)} MiB`,
    pass: heapDeltaMiB < 512,
    detail: '这是进程内粗测，没有强制 GC；数字会受 V8 分配策略影响，只看量级。',
  };
});

/* ================================================================== *
 * 汇总
 * ================================================================== */

console.log(`\n${'═'.repeat(76)}`);
console.log(` 极端压测汇总：HOLD ${holdCount} / EXPOSED ${exposedCount} / 共 ${holdCount + exposedCount}`);
if (exposedCount > 0) {
  console.log(' 撞出来的漏洞：');
  for (const item of results.filter((entry) => !entry.pass)) {
    console.log(`   - ${item.id} ${item.title}`);
  }
}
console.log(' 说明：EXPOSED 是体检结论，不是脚本崩溃；本脚本固定以退出码 0 结束。');
console.log(`${'═'.repeat(76)}`);

process.exitCode = 0;
