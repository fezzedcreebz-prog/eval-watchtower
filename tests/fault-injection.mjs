#!/usr/bin/env node
/**
 * eval-watchtower · 故障注入测试
 *
 * 纯 Node.js，零外部依赖，不写文件、不联网：
 *   node tests/fault-injection.mjs
 *
 * 覆盖：
 *   冻结失败拦截 / 参数漂移 / 三分类状态机 / 格式错不重跑 /
 *   judge_pending 不判 0 且可增量补判 / 看门狗抓静默卡死且不误报长推理 /
 *   看门狗只读 / 告警指纹去重 / 熔断建议 / 判分积压 / 格式错比例 /
 *   凭据脱敏 / 完整性硬拦截 / 可复算 avg@k / 人工重开边界。
 */

import assert from 'node:assert/strict';
import {
  TaskLedger,
  STATUS,
  makeTaskId,
  parseTaskId,
  hashContent,
  verifyFreezeManifest,
  assertFrozen,
  diffSamplingConfig,
} from '../src/ledger.mjs';
import { inspectRun, redactSecrets } from '../src/watchdog.mjs';
import {
  auditCompleteness,
  assertPublishable,
  recomputeAvgAtK,
  QCBlockedError,
} from '../src/qcAuditor.mjs';

let passed = 0;
let failed = 0;
const failures = [];

function section(title) {
  console.log(`\n▌ ${title}`);
}

function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failed += 1;
    failures.push({ name, error });
    console.log(`  ✗ ${name}`);
    console.log(`      ${error.message.split('\n')[0]}`);
  }
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

function expectError(fn, code) {
  let caught = null;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught, `预期抛出 ${code}，实际没有抛错`);
  assert.equal(caught.code, code, `预期错误码 ${code}，实际 ${caught.code}`);
  return caught;
}

const NOW = 1_730_000_000_000;
const TASK = (suite, item, round) => makeTaskId(suite, item, round);

/* ------------------------------------------------------------------ *
 * 测试夹具
 * ------------------------------------------------------------------ */

function makeLedger(options = {}) {
  let now = NOW;
  const ledger = new TaskLedger({
    clock: () => now,
    ...options,
  });
  return {
    ledger,
    tick(ms = 1_000) {
      now += ms;
      return now;
    },
    now() {
      return now;
    },
  };
}

function runningTask(taskId, startedAt = NOW - 600_000) {
  return {
    task_id: taskId,
    suite: 's',
    itemId: 'i',
    round: 1,
    status: STATUS.RUNNING,
    score: null,
    rawOutput: null,
    attempts: [],
    judgeAttempts: [],
    createdAt: startedAt,
    startedAt,
    updatedAt: startedAt,
  };
}

function qcTask(taskId, status, score = null, rawOutput = 'demo') {
  return {
    task_id: taskId,
    suite: 's',
    itemId: 'i',
    round: 1,
    status,
    score,
    rawOutput,
    attempts: [],
    judgeAttempts: [],
    createdAt: NOW,
    updatedAt: NOW,
  };
}

const QC_SPEC = {
  suites: [{ suite: 's', itemIds: ['i1', 'i2'], rounds: 2 }],
};

function completeQcState() {
  return {
    tasks: [
      qcTask(TASK('s', 'i1', 1), STATUS.SCORED, 1),
      qcTask(TASK('s', 'i2', 1), STATUS.SCORED, 0.5),
      qcTask(TASK('s', 'i1', 2), STATUS.FORMAT_ERROR_ZERO, 0),
      qcTask(TASK('s', 'i2', 2), STATUS.SCORED, 1),
    ],
  };
}

/* ------------------------------------------------------------------ *
 * 1. 任务主键 / 冻结校验
 * ------------------------------------------------------------------ */

section('1. 任务主键与冻结校验');

test('task_id 形状为 <suite>__<itemId>__round_<round> 且可解析', () => {
  const id = makeTaskId('demo-suite-a', 'item-001', 3);
  assert.equal(id, 'demo-suite-a__item-001__round_3');
  assert.deepEqual(parseTaskId(id), { suite: 'demo-suite-a', itemId: 'item-001', round: 3 });
});

test('非法 suite / itemId / round 被拒绝', () => {
  expectError(() => makeTaskId('bad__suite', 'item-1', 1), 'E_INVALID_ID');
  expectError(() => makeTaskId('s', 'bad__item', 1), 'E_INVALID_ID');
  expectError(() => makeTaskId('', 'item-1', 1), 'E_INVALID_ID');
  expectError(() => makeTaskId('s', 'item-1', 0), 'E_INVALID_ROUND');
});

test('冻结校验：哈希一致通过，并产生可归档的 manifestHash', () => {
  const files = { 'a.jsonl': 'alpha', 'dir\\b.mjs': 'beta' };
  const manifest = {
    'a.jsonl': hashContent('alpha'),
    'dir/b.mjs': hashContent(Buffer.from('beta')),
  };
  const report = verifyFreezeManifest(files, manifest);
  assert.equal(report.ok, true);
  assert.equal(report.missing.length, 0);
  assert.equal(report.mismatches.length, 0);
  assert.equal(report.unexpected.length, 0);
  assert.match(report.manifestHash, /^[a-f0-9]{64}$/);
});

test('冻结校验：篡改文件被拒绝，assertFrozen 抛出 E_FREEZE_MISMATCH', () => {
  const manifest = { 'a.jsonl': hashContent('alpha') };
  const report = verifyFreezeManifest({ 'a.jsonl': 'alpha-plus' }, manifest);
  assert.equal(report.ok, false);
  assert.equal(report.mismatches.length, 1);
  expectError(() => assertFrozen(report), 'E_FREEZE_MISMATCH');
});

test('冻结校验：缺文件、多文件、空清单都不能通过', () => {
  const manifest = { 'a.jsonl': hashContent('alpha') };
  assert.equal(verifyFreezeManifest({}, manifest).ok, false);
  assert.deepEqual(verifyFreezeManifest({}, manifest).missing, ['a.jsonl']);
  assert.equal(verifyFreezeManifest({ 'a.jsonl': 'alpha', 'x.txt': 'x' }, manifest).ok, false);
  assert.equal(verifyFreezeManifest({ 'a.jsonl': 'alpha' }, {}).ok, false);
  assert.equal(
    verifyFreezeManifest({ 'a.jsonl': 'alpha', 'x.txt': 'x' }, manifest, { allowExtra: true }).ok,
    true,
  );
});

/* ------------------------------------------------------------------ *
 * 2. 采样参数 diff
 * ------------------------------------------------------------------ */

section('2. 采样参数逐字段 diff');

test('逐字段识别覆盖 / 新增 / 未显式覆盖，并输出快照与合并结果', () => {
  const defaults = {
    temperature: 0,
    top_p: 1,
    n: 1,
    nested: { a: 1, b: 2 },
    tags: ['x'],
  };
  const target = { temperature: 0.2, nested: { a: 1, c: 3 }, top_p: 1 };
  const report = diffSamplingConfig(defaults, target);

  assert.equal(report.ok, true);
  assert.equal(report.hasOverrides, true);
  assert.deepEqual(report.overrides.map((item) => item.path), ['temperature']);
  assert.deepEqual(report.overrides[0], { path: 'temperature', from: 0, to: 0.2, explicit: true });
  assert.deepEqual(report.added.map((item) => item.path), ['nested.c']);
  assert.deepEqual(report.removed.map((item) => item.path).sort(), ['n', 'nested.b', 'tags']);
  assert.equal(report.warnings.length, 3);
  assert.equal(report.resolved.temperature, 0.2);
  assert.equal(report.resolved.nested.b, 2);
  assert.deepEqual(report.resolved.tags, ['x']);
  assert.equal(report.snapshot.find((item) => item.path === 'nested.c').source, 'added');
  assert.equal(report.snapshot.find((item) => item.path === 'nested.b').source, 'default');
  assert.match(report.snapshotHash, /^[a-f0-9]{64}$/);
});

test('目标配置与默认值完全一致时 hasOverrides=false', () => {
  const report = diffSamplingConfig({ temperature: 0, top_p: 1 }, { temperature: 0 });
  assert.equal(report.hasOverrides, false);
  assert.equal(report.overrides.length, 0);
  assert.equal(report.unchanged[0], 'temperature');
});

test('快照哈希与字段书写顺序无关', () => {
  const a = diffSamplingConfig({ a: 1, b: { c: 2 } }, { b: { c: 3 }, a: 1 });
  const b = diffSamplingConfig({ a: 1, b: { c: 2 } }, { a: 1, b: { c: 3 } });
  assert.equal(a.snapshotHash, b.snapshotHash);
});

/* ------------------------------------------------------------------ *
 * 3. 三分类失败状态机
 * ------------------------------------------------------------------ */

section('3. 三分类失败状态机');

test('基础设施失败按指数退避重试，3 次后转 manual_review，绝不记 0 分', () => {
  const { ledger, tick } = makeLedger({ maxRetries: 3, baseBackoffMs: 2_000, maxBackoffMs: 30_000 });
  const id = TASK('s', 'infra', 1);
  ledger.openTask({ suite: 's', itemId: 'infra', round: 1 });

  const backoffs = [];
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    ledger.startTask(id, { attempt, at: tick(1_000) });
    const result = ledger.recordInfraFailure(id, {
      attempt,
      error: `gateway ${500 + attempt}`,
      errorCode: 'HTTP_5XX',
      at: tick(1_000),
    });
    backoffs.push(result.retry.delayMs);
    assert.equal(result.task.score, null, '基础设施失败绝不能记 0 分');
  }

  const task = ledger.toJSON().tasks[0];
  assert.equal(task.status, STATUS.MANUAL_REVIEW);
  assert.equal(task.score, null);
  assert.equal(task.attempts.length, 3);
  assert.deepEqual(backoffs, [2_000, 4_000, null], '前两次退避 2s/4s，第三次转人工');
  assert.equal(ledger.shouldAutoRetry(id).allowed, false);
  assert.equal(ledger.shouldAutoRetry(id).reason, 'STATUS_NOT_RETRYABLE');
});

test('基础设施失败第二次后仍在 infra_failed，并给出下一次退避', () => {
  const { ledger, tick } = makeLedger({ maxRetries: 3, baseBackoffMs: 1_000 });
  const id = TASK('s', 'infra2', 1);
  ledger.openTask({ suite: 's', itemId: 'infra2', round: 1 });

  ledger.startTask(id, { attempt: 1, at: tick() });
  ledger.recordInfraFailure(id, { attempt: 1, error: '429', at: tick() });
  ledger.startTask(id, { attempt: 2, at: tick() });
  ledger.recordInfraFailure(id, { attempt: 2, error: '429', at: tick() });

  const retry = ledger.shouldAutoRetry(id);
  assert.equal(retry.allowed, true);
  assert.equal(retry.reason, 'INFRA_RETRY_ALLOWED');
  assert.equal(retry.delayMs, 2_000);
});

test('同一 attempt 重复上报被幂等忽略，不重复累计失败次数', () => {
  const { ledger, tick } = makeLedger();
  const id = TASK('s', 'dup', 1);
  ledger.openTask({ suite: 's', itemId: 'dup', round: 1 });
  ledger.startTask(id, { attempt: 1, at: tick() });

  const first = ledger.recordInfraFailure(id, { attempt: 1, error: '429', at: tick() });
  const second = ledger.recordInfraFailure(id, { attempt: 1, error: '429', at: tick() });

  assert.equal(first.applied, true);
  assert.equal(second.applied, false);
  assert.equal(second.reason, 'duplicate_attempt');
  assert.equal(ledger.toJSON().tasks[0].attempts.length, 1);
  assert.ok(ledger.toJSON().events.some((event) => event.type === 'attempt_duplicate_ignored'));
});

test('格式错是有效槽位：直接 0 分、只记一次尝试、永不自动重跑', () => {
  const { ledger, tick } = makeLedger();
  const id = TASK('s', 'format', 1);
  ledger.openTask({ suite: 's', itemId: 'format', round: 1 });
  ledger.startTask(id, { attempt: 1, at: tick() });

  const result = ledger.recordFormatError(id, {
    reason: '缺少 <answer> 标签',
    rawOutput: '答案是 42，但格式不对',
    at: tick(),
  });
  assert.equal(result.task.status, STATUS.FORMAT_ERROR_ZERO);
  assert.equal(result.task.score, 0);
  assert.equal(result.task.attempts.length, 1);
  assert.equal(result.task.attempts[0].autoRetry, false);

  const retry = ledger.shouldAutoRetry(id);
  assert.equal(retry.allowed, false);
  assert.equal(retry.reason, 'FORMAT_ERROR_IS_VALID_SLOT');

  const again = ledger.recordFormatError(id, { reason: '重复投递', at: tick() });
  assert.equal(again.applied, false);
  assert.equal(again.reason, 'terminal_state');
  assert.equal(ledger.toJSON().tasks[0].attempts.length, 1);
});

test('judge_pending 保留原答案、绝不判 0，只能增量补判且不新增解题尝试', () => {
  const { ledger, tick } = makeLedger();
  const id = TASK('s', 'judge', 1);
  const other = TASK('s', 'other', 1);
  ledger.openTask({ suite: 's', itemId: 'judge', round: 1 });
  ledger.openTask({ suite: 's', itemId: 'other', round: 1 });
  ledger.startTask(other, { attempt: 1, at: tick() });
  ledger.recordScored(other, { score: 1, at: tick() });
  const otherBefore = ledger.toJSON().tasks.find((task) => task.task_id === other);

  ledger.startTask(id, { attempt: 1, at: tick() });
  const rawOutput = '<answer>C</answer>';
  const pending = ledger.recordJudgePending(id, {
    error: 'judge 503',
    rawOutput,
    at: tick(),
  });

  assert.equal(pending.task.status, STATUS.JUDGE_PENDING);
  assert.equal(pending.task.score, null);
  assert.equal(pending.task.rawOutput, rawOutput);
  assert.equal(ledger.pendingJudgeTasks().length, 1);
  expectError(() => ledger.recordScored(id, { score: 0, at: tick() }), 'E_JUDGE_PENDING');
  expectError(() => ledger.recordInfraFailure(id, { error: 'x', at: tick() }), 'E_JUDGE_PENDING');

  const resolved = ledger.resolveJudge(id, { score: 1, judgeVersion: 'judge@v1.1', at: tick() });
  assert.equal(resolved.task.status, STATUS.SCORED);
  assert.equal(resolved.task.score, 1);
  assert.equal(resolved.task.rawOutput, rawOutput, '补判不得改写原模型答案');
  assert.equal(resolved.task.attempts.length, 1, '补判不得新增解题尝试');
  assert.equal(resolved.task.judgeAttempts.length, 2);
  assert.equal(ledger.pendingJudgeTasks().length, 0);

  const otherAfter = ledger.toJSON().tasks.find((task) => task.task_id === other);
  assert.deepEqual(otherAfter, otherBefore, '补判只能影响目标任务');
});

test('manual_review 必须人工批准才能重开，重开后 attempt 继续递增', () => {
  const { ledger, tick } = makeLedger({ maxRetries: 2 });
  const id = TASK('s', 'manual', 1);
  ledger.openTask({ suite: 's', itemId: 'manual', round: 1 });

  for (let attempt = 1; attempt <= 2; attempt += 1) {
    ledger.startTask(id, { attempt, at: tick() });
    ledger.recordInfraFailure(id, { attempt, error: '502', at: tick() });
  }
  assert.equal(ledger.toJSON().tasks[0].status, STATUS.MANUAL_REVIEW);
  expectError(() => ledger.reopenForManualRetry(id, { reason: '恢复' }), 'E_APPROVAL_REQUIRED');

  const reopened = ledger.reopenForManualRetry(id, {
    approvedBy: 'human:owner',
    reason: '网关已恢复',
    at: tick(),
  });
  assert.equal(reopened.task.status, STATUS.QUEUED);
  assert.equal(reopened.nextAttempt, 3);

  ledger.startTask(id, { attempt: 3, at: tick() });
  ledger.recordScored(id, { score: 1, attempt: 3, at: tick() });
  const task = ledger.toJSON().tasks[0];
  assert.equal(task.status, STATUS.SCORED);
  assert.equal(task.attempts.length, 3);
});

test('重复 openTask 不会生成两条台账', () => {
  const { ledger } = makeLedger();
  ledger.openTask({ suite: 's', itemId: 'x', round: 1 });
  ledger.openTask({ suite: 's', itemId: 'x', round: 1 });
  assert.equal(ledger.toJSON().tasks.length, 1);
});

/* ------------------------------------------------------------------ *
 * 4. 看门狗：卡死、防误报、只读、去重
 * ------------------------------------------------------------------ */

section('4. 看门狗：静默卡死与长推理防误报');

test('心跳超时的运行中任务触发 SILENT_STALL', () => {
  const task = runningTask(TASK('s', 'stall', 1), NOW - 600_000);
  const report = inspectRun({ tasks: [task] }, {}, {
    now: NOW,
    heartbeatTimeoutMs: 90_000,
  });
  assert.equal(report.readOnly, true);
  assert.deepEqual(report.autoActions, []);
  assert.equal(report.alerts.length, 1);
  assert.equal(report.alerts[0].code, 'SILENT_STALL');
  assert.equal(report.alerts[0].severity, 'critical');
  assert.equal(report.alerts[0].autoAction, 'none');
  assert.equal(report.stats.stalledRunning, 1);
});

test('长推理双条件：心跳持续 600s 不误报、断心跳立刻 SILENT_STALL、持续心跳超 960s 报宽限超限', () => {
  const options = {
    now: NOW,
    heartbeatTimeoutMs: 90_000,
    longReasoningGraceMs: 900_000,
  };

  // 1) 持续发心跳、总耗时 600s：不误报
  const healthyId = TASK('s', 'longthink', 1);
  const healthyBeats = [];
  for (let at = NOW - 570_000; at <= NOW; at += 30_000) {
    healthyBeats.push({ at, phase: 'reasoning', seq: healthyBeats.length + 1 });
  }
  const healthy = inspectRun(
    { tasks: [runningTask(healthyId, NOW - 600_000)] },
    { [healthyId]: healthyBeats },
    options,
  );
  assert.equal(healthy.alerts.length, 0, '持续心跳 600s 不应误报');
  assert.equal(healthy.stats.stalledRunning, 0);

  // 2) 心跳断档 300s：即使最后阶段是 reasoning，也立刻 SILENT_STALL
  const stalledId = TASK('s', 'longthink-stalled', 1);
  const stalled = inspectRun(
    { tasks: [runningTask(stalledId, NOW - 360_000)] },
    {
      [stalledId]: [
        { at: NOW - 330_000, phase: 'reasoning', seq: 1 },
        { at: NOW - 300_000, phase: 'reasoning', seq: 2 },
      ],
    },
    options,
  );
  assert.equal(stalled.alerts.length, 1);
  assert.equal(stalled.alerts[0].code, 'SILENT_STALL');
  assert.equal(stalled.stats.stalledRunning, 1);

  // 3) 心跳持续新鲜、总耗时 960s：心跳活着的僵尸任务报宽限超限
  const zombieId = TASK('s', 'longthink-zombie', 1);
  const zombieBeats = [];
  for (let at = NOW - 930_000; at <= NOW; at += 30_000) {
    zombieBeats.push({ at, phase: 'reasoning', seq: zombieBeats.length + 1 });
  }
  const zombie = inspectRun(
    { tasks: [runningTask(zombieId, NOW - 960_000)] },
    { [zombieId]: zombieBeats },
    options,
  );
  assert.equal(zombie.alerts.length, 1);
  assert.equal(zombie.alerts[0].code, 'LONG_REASONING_GRACE_EXCEEDED');
  assert.equal(zombie.stats.stalledRunning, 1);
});

test('长推理超过宽限上限仍然告警，防止用长推理标签永久掩盖卡死', () => {
  const id = TASK('s', 'longthink2', 1);
  const task = runningTask(id, NOW - 1_500_000);
  const heartbeats = { [id]: [] };
  for (let at = NOW - 1_470_000; at <= NOW; at += 30_000) {
    heartbeats[id].push({ at, phase: 'reasoning', seq: heartbeats[id].length + 1 });
  }
  const report = inspectRun({ tasks: [task] }, heartbeats, {
    now: NOW,
    heartbeatTimeoutMs: 90_000,
    longReasoningGraceMs: 900_000,
  });
  assert.equal(report.alerts.length, 1);
  assert.equal(report.alerts[0].code, 'LONG_REASONING_GRACE_EXCEEDED');
});

test('单条 reasoning 心跳不足以获得长推理宽限', () => {
  const id = TASK('s', 'onebeat', 1);
  const task = runningTask(id, NOW - 600_000);
  const report = inspectRun({ tasks: [task] }, {
    [id]: [{ at: NOW - 300_000, phase: 'reasoning' }],
  }, {
    now: NOW,
    heartbeatTimeoutMs: 90_000,
    longReasoningGraceMs: 900_000,
    minLongReasoningHeartbeats: 2,
  });
  assert.equal(report.alerts[0].code, 'SILENT_STALL');
});

test('看门狗严格只读：冻结入参不变，输出 autoAction 全部为 none', () => {
  const id = TASK('s', 'readonly', 1);
  const state = deepFreeze({
    tasks: [
      runningTask(id, NOW - 600_000),
      qcTask(TASK('s', 'ok', 1), STATUS.SCORED, 1),
    ],
    events: [{ type: 'task_opened', at: NOW }],
  });
  const heartbeats = deepFreeze({ [id]: [{ at: NOW - 500_000, phase: 'tool_call' }] });
  const before = JSON.stringify(state);
  const beforeBeats = JSON.stringify(heartbeats);

  const report = inspectRun(state, heartbeats, { now: NOW });

  assert.equal(JSON.stringify(state), before, '台账被看门狗修改了');
  assert.equal(JSON.stringify(heartbeats), beforeBeats, '心跳被看门狗修改了');
  assert.ok(report.alerts.length > 0);
  for (const alert of report.alerts) {
    assert.equal(alert.autoAction, 'none');
    assert.ok(alert.fingerprint.startsWith('fp_'));
  }
});

test('告警 fingerprint 稳定，可跨轮抑制已通知告警', () => {
  const task = runningTask(TASK('s', 'dedupe', 1), NOW - 600_000);
  const options = { now: NOW, heartbeatTimeoutMs: 90_000 };
  const first = inspectRun({ tasks: [task] }, {}, options);
  const second = inspectRun({ tasks: [task] }, {}, options);
  assert.equal(first.alerts[0].fingerprint, second.alerts[0].fingerprint);

  const third = inspectRun({ tasks: [task] }, {}, {
    ...options,
    seenFingerprints: [first.alerts[0].fingerprint],
  });
  assert.equal(third.alerts.length, 0);
  assert.equal(third.suppressed.length, 1);
  assert.equal(third.suppressed[0].reason, 'already_notified');
});

test('同一轮重复条件只产生一条告警并累计 occurrences', () => {
  const task = runningTask(TASK('s', 'dup-alert', 1), NOW - 600_000);
  const report = inspectRun({ tasks: [task, structuredClone(task)] }, {}, {
    now: NOW,
    heartbeatTimeoutMs: 90_000,
  });
  assert.equal(report.alerts.length, 1);
  assert.equal(report.alerts[0].occurrences, 2);
});

/* ------------------------------------------------------------------ *
 * 5. 看门狗：熔断、积压、格式错比例、凭据
 * ------------------------------------------------------------------ */

section('5. 看门狗：熔断建议、判分积压、格式错预警、凭据脱敏');

function taskWithAttempts(taskId, kinds, startAt = NOW - 60_000) {
  return {
    task_id: taskId,
    suite: 's',
    itemId: 'i',
    round: 1,
    status: STATUS.INFRA_FAILED,
    score: null,
    rawOutput: null,
    attempts: kinds.map((kind, index) => ({
      attempt: index + 1,
      kind,
      at: startAt + index * 1_000,
      score: kind === 'scored' ? 1 : null,
      error: kind === 'infra' ? 'gateway 502' : null,
      errorCode: kind === 'infra' ? 'HTTP_502' : null,
    })),
    judgeAttempts: [],
    createdAt: startAt,
    updatedAt: startAt + kinds.length * 1_000,
  };
}

test('连续 3 次基础设施失败建议熔断；仅 2 次不触发', () => {
  const bad = inspectRun({
    tasks: [taskWithAttempts(TASK('s', 'breaker', 1), ['infra', 'infra', 'infra'])],
  }, {}, { now: NOW, infraFailureStreakThreshold: 3 });
  assert.equal(bad.circuitBreakerRecommended, true);
  assert.ok(bad.alerts.some((alert) => alert.code === 'CIRCUIT_BREAKER_RECOMMENDED'));

  const okay = inspectRun({
    tasks: [taskWithAttempts(TASK('s', 'breaker2', 1), ['infra', 'infra'])],
  }, {}, { now: NOW, infraFailureStreakThreshold: 3, minAttemptsForInfraRatio: 5 });
  assert.equal(okay.circuitBreakerRecommended, false);
});

test('高比例基础设施失败（非连续）也会建议熔断', () => {
  const report = inspectRun({
    tasks: [taskWithAttempts(
      TASK('s', 'ratio', 1),
      ['infra', 'scored', 'infra', 'scored', 'scored', 'scored'],
    )],
  }, {}, {
    now: NOW,
    infraFailureStreakThreshold: 10,
    infraFailureRatio: 0.3,
    minAttemptsForInfraRatio: 5,
  });
  assert.equal(report.circuitBreakerRecommended, true);
  assert.equal(report.stats.consecutiveInfraFailures, 0);
});

test('judge_pending 按数量或最老等待时长触发积压告警', () => {
  const byCount = inspectRun({
    tasks: [1, 2, 3].map((index) => ({
      ...qcTask(TASK('s', `p${index}`, 1), STATUS.JUDGE_PENDING),
      judgeAttempts: [{ attempt: 1, at: NOW - 1_000 }],
    })),
  }, {}, { now: NOW, judgePendingThreshold: 2 });
  assert.ok(byCount.alerts.some((alert) => alert.code === 'JUDGE_BACKLOG'));

  const byAge = inspectRun({
    tasks: [{
      ...qcTask(TASK('s', 'old', 1), STATUS.JUDGE_PENDING),
      judgeAttempts: [{ attempt: 1, at: NOW - 400_000 }],
    }],
  }, {}, { now: NOW, judgePendingThreshold: 10, judgePendingAgeMs: 300_000 });
  assert.ok(byAge.alerts.some((alert) => alert.code === 'JUDGE_BACKLOG'));
  assert.equal(byAge.stats.oldestJudgePendingAgeMs, 400_000);
});

test('格式错占比 > 20% 触发 PROMPT_OR_EXTRACTOR_SUSPECT，低占比不触发', () => {
  const tasks = [];
  for (let index = 0; index < 7; index += 1) {
    tasks.push(qcTask(TASK('s', `ok${index}`, 1), STATUS.SCORED, 1));
  }
  for (let index = 0; index < 3; index += 1) {
    tasks.push(qcTask(TASK('s', `fmt${index}`, 1), STATUS.FORMAT_ERROR_ZERO, 0));
  }
  const high = inspectRun({ tasks }, {}, {
    now: NOW,
    formatErrorRatioThreshold: 0.2,
    minCompletedForFormatRatio: 5,
  });
  assert.ok(high.alerts.some((alert) => alert.code === 'PROMPT_OR_EXTRACTOR_SUSPECT'));
  assert.equal(high.stats.formatErrorRatio, 0.3);

  const lowTasks = [];
  for (let index = 0; index < 9; index += 1) {
    lowTasks.push(qcTask(TASK('s', `low-ok${index}`, 1), STATUS.SCORED, 1));
  }
  lowTasks.push(qcTask(TASK('s', 'low-fmt', 1), STATUS.FORMAT_ERROR_ZERO, 0));
  const low = inspectRun({ tasks: lowTasks }, {}, {
    now: NOW,
    formatErrorRatioThreshold: 0.2,
    minCompletedForFormatRatio: 5,
  });
  // 9 个 scored + 1 个格式错 = 10%，不应触发
  assert.equal(low.stats.formatErrorRatio, 0.1);
  assert.ok(!low.alerts.some((alert) => alert.code === 'PROMPT_OR_EXTRACTOR_SUSPECT'));
});

test('凭据泄露：日志与模型输出都被扫描，告警与返回值不含原文', () => {
  const sk = 'sk-demo-abcdefghijklmnop1234';
  const google = 'AIzaSyDEMOabcdefghijklmnopqrstuvwxyz012345';
  const bearer = 'Bearer demoBearerToken1234567890';
  const state = {
    tasks: [{
      ...qcTask(TASK('s', 'leak', 1), STATUS.SCORED, 1),
      rawOutput: `model said ${sk}`,
    }],
  };
  const report = inspectRun(state, {}, {
    now: NOW,
    logText: [`Authorization: ${bearer}`, `google key ${google}`],
  });

  const leak = report.alerts.find((alert) => alert.code === 'CREDENTIAL_LEAK');
  assert.ok(leak, '应发出 CREDENTIAL_LEAK 告警');
  assert.equal(report.redaction.safeToShare, false);
  assert.ok(report.redaction.totalMatches >= 3);

  const serialized = JSON.stringify(report);
  for (const secret of [sk, google, bearer]) {
    assert.ok(!serialized.includes(secret), `返回值泄露了原始凭据：${secret}`);
  }
  assert.ok(serialized.includes('[REDACTED]'));
  for (const example of leak.evidence.examples) {
    assert.ok(!example.masked.includes('abcdefghijklmnop'), '脱敏样例仍含原文');
  }
});

test('没有凭据时扫描结果 safeToShare=true 且不发安全告警', () => {
  const report = inspectRun({ tasks: [qcTask(TASK('s', 'clean', 1), STATUS.SCORED, 1)] }, {}, {
    now: NOW,
    logText: ['runner ok, token budget=100, no secrets here'],
  });
  assert.equal(report.redaction.safeToShare, true);
  assert.ok(!report.alerts.some((alert) => alert.code === 'CREDENTIAL_LEAK'));
});

test('redactSecrets 可直接复用，输出保持可读前缀', () => {
  const result = redactSecrets('key=sk-abcdefghijklmnop1234, auth Bearer abcdefghijklmnop');
  assert.equal(result.total, 2);
  assert.ok(result.text.includes('sk-[REDACTED]'));
  assert.ok(result.text.includes('Bearer [REDACTED]'));
  assert.ok(!result.text.includes('abcdefghijklmnop1234'));
});

/* ------------------------------------------------------------------ *
 * 6. 完整性 QC 与 avg@k
 * ------------------------------------------------------------------ */

section('6. 完整性 QC 与 avg@k');

test('完整矩阵通过：format_error_zero 是有效 0 分槽位，avg@k 可复算', () => {
  const report = auditCompleteness(completeQcState(), QC_SPEC);
  assert.equal(report.ok, true);
  assert.equal(report.canPublish, true);
  assert.equal(report.totals.validSlots, 4);
  assert.equal(report.totals.formatErrorZero, 1);
  assert.equal(report.rounds.length, 2);
  assert.equal(report.rounds[0].sK, 0.75);
  assert.equal(report.rounds[1].sK, 0.5);
  assert.equal(report.avgAtK, 0.625);
  assert.equal(recomputeAvgAtK(report.rounds), 0.625);
  assert.equal(report.recompute.consistent, true);
});

test('缺题硬拦截，avg@k 必须为 null', () => {
  const state = completeQcState();
  state.tasks = state.tasks.filter((task) => task.task_id !== TASK('s', 'i2', 2));
  const report = auditCompleteness(state, QC_SPEC);
  assert.equal(report.ok, false);
  assert.equal(report.canPublish, false);
  assert.equal(report.avgAtK, null);
  assert.ok(report.blockers.some((blocker) => blocker.code === 'MISSING_TASKS'));
  expectError(() => assertPublishable(report), 'E_QC_BLOCKED');
});

test('重复 task_id 硬拦截', () => {
  const state = completeQcState();
  state.tasks.push(structuredClone(state.tasks[0]));
  const report = auditCompleteness(state, QC_SPEC);
  assert.equal(report.ok, false);
  assert.ok(report.blockers.some((blocker) => blocker.code === 'DUPLICATE_TASK_ID'));
});

test('infra_failed / manual_review / judge_pending / 运行中 都是硬拦截', () => {
  for (const [status, code] of [
    [STATUS.INFRA_FAILED, 'UNRESOLVED_INFRA_FAILED'],
    [STATUS.MANUAL_REVIEW, 'UNRESOLVED_MANUAL_REVIEW'],
    [STATUS.JUDGE_PENDING, 'UNRESOLVED_JUDGE_PENDING'],
    [STATUS.RUNNING, 'UNFINISHED_TASK'],
  ]) {
    const state = completeQcState();
    const target = state.tasks.find((task) => task.task_id === TASK('s', 'i2', 2));
    target.status = status;
    target.score = null;
    const report = auditCompleteness(state, QC_SPEC);
    assert.equal(report.ok, false, `${status} 不应通过`);
    assert.ok(
      report.blockers.some((blocker) => blocker.code === code),
      `缺少阻断码 ${code}`,
    );
    assert.equal(report.avgAtK, null);
  }
});

test('范围外任务默认硬拦截，显式允许时降级为 warning', () => {
  const state = completeQcState();
  state.tasks.push(qcTask(TASK('s', 'extra', 1), STATUS.SCORED, 1));
  const blocked = auditCompleteness(state, QC_SPEC);
  assert.equal(blocked.ok, false);
  assert.ok(blocked.blockers.some((blocker) => blocker.code === 'UNEXPECTED_TASK'));

  const allowed = auditCompleteness(state, QC_SPEC, { allowUnexpectedTasks: true });
  assert.equal(allowed.ok, true);
  assert.ok(allowed.warnings.some((warning) => warning.code === 'UNEXPECTED_TASK_ALLOWED'));
});

test('已判分任务缺少合法 score 被拦截', () => {
  const state = completeQcState();
  state.tasks[0].score = null;
  const report = auditCompleteness(state, QC_SPEC);
  assert.equal(report.ok, false);
  assert.ok(report.blockers.some((blocker) => blocker.code === 'INVALID_SCORE'));
});

test('空期望矩阵被硬拦截', () => {
  const report = auditCompleteness(completeQcState(), { suites: [] });
  assert.equal(report.ok, false);
  assert.ok(report.blockers.some((blocker) => blocker.code === 'EMPTY_EXPECTED_SPEC'));
});

test('QC 严格只读：冻结入参不报错，调用前后完全一致', () => {
  const state = deepFreeze(completeQcState());
  const spec = deepFreeze(structuredClone(QC_SPEC));
  const before = JSON.stringify(state);
  const report = auditCompleteness(state, spec);
  assert.equal(report.ok, true);
  assert.equal(JSON.stringify(state), before);
});

test('各轮槽位数不同时，avg@k 与总分均值分开报告', () => {
  const state = {
    tasks: [
      qcTask(TASK('s', 'i1', 1), STATUS.SCORED, 1),
      qcTask(TASK('s', 'i2', 1), STATUS.SCORED, 1),
      qcTask(TASK('s', 'i1', 2), STATUS.SCORED, 0),
      qcTask(TASK('s', 'i2', 2), STATUS.SCORED, 0),
      qcTask(TASK('t', 't1', 1), STATUS.SCORED, 1),
      qcTask(TASK('t', 't2', 1), STATUS.SCORED, 1),
    ],
  };
  const report = auditCompleteness(state, {
    suites: [
      { suite: 's', itemIds: ['i1', 'i2'], rounds: 2 },
      { suite: 't', itemIds: ['t1', 't2'], rounds: 1 },
    ],
  });
  assert.equal(report.ok, true);
  assert.equal(report.rounds[0].slots, 4);
  assert.equal(report.rounds[1].slots, 2);
  assert.equal(report.avgAtK, 0.5);
  assert.equal(Number(report.avgFromAllSlots.toFixed(6)), Number((4 / 6).toFixed(6)));
  assert.equal(report.recompute.equalRoundSizes, false);
  assert.equal(report.recompute.consistent, true);
});

/* ------------------------------------------------------------------ *
 * main
 * ------------------------------------------------------------------ */

console.log(`\n${'═'.repeat(64)}`);
console.log(` 结果：${passed} 通过 / ${failed} 失败 / 共 ${passed + failed}`);
console.log(`${'═'.repeat(64)}`);

if (failed > 0) {
  for (const failure of failures) {
    console.error(`\n[${failure.name}]\n${failure.error.stack}`);
  }
  process.exitCode = 1;
} else {
  console.log(' 全部故障注入用例通过。');
}
