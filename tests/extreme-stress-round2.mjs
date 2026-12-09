#!/usr/bin/env node
/**
 * eval-watchtower · tests/extreme-stress-round2.mjs
 *
 * 第 2 轮「对抗 / 二阶 / 绕过」极端压测。只读调用 src/，不修改任何产品代码。
 *
 * 判定口径：
 *   HOLD    = 现有实现扛住了这组对抗（行为符合安全预期）
 *   EXPOSED = 撞出真实缺陷（预期与实际不一致），带严重度 P0/P1/P2
 *
 * 特性：
 *   - 零外部依赖，纯 ESM，Node >= 18；
 *   - 每个用例独立构造台账 / 心跳 / 清单，互不共享可变状态；
 *   - 用例抛错也记为 EXPOSED，不会中断整轮；
 *   - 固定退出码 0（这是体检报告，不是 CI 门禁）。
 *
 * 运行：node tests/extreme-stress-round2.mjs
 */

import {
  TaskLedger,
  STATUS,
  makeTaskId,
  parseTaskId,
  hashContent,
  verifyFreezeManifest,
  diffSamplingConfig,
} from '../src/index.mjs';
import { inspectRun } from '../src/watchdog.mjs';
import { auditCompleteness } from '../src/qcAuditor.mjs';

/* ------------------------------------------------------------------ *
 * 极简测试框架
 * ------------------------------------------------------------------ */

const results = [];
let currentGroup = '';

function group(name) {
  currentGroup = name;
  console.log(`\n=== ${name} ===`);
}

function test(id, title, severity, fn) {
  let outcome;
  try {
    outcome = fn();
  } catch (error) {
    outcome = {
      ok: false,
      expected: '用例正常执行并给出判定，不应抛错',
      actual: `抛错 ${error?.code ?? error?.name ?? 'Error'}: ${error?.message ?? String(error)}`,
    };
  }
  const record = {
    id,
    title,
    severity,
    group: currentGroup,
    ok: outcome.ok === true,
    expected: outcome.expected,
    actual: outcome.actual,
  };
  results.push(record);
  const tag = record.ok ? 'HOLD   ' : `EXPOSED(${severity})`;
  console.log(`[${id}] ${tag} ${title}`);
  console.log(`       预期: ${record.expected}`);
  console.log(`       实际: ${record.actual}`);
  return record;
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const item of Object.values(value)) deepFreeze(item);
  }
  return value;
}

const NOW = 2_000_000_000_000;

/** 造一个处于 manual_review 的任务（连续 3 次基础设施失败）。 */
function makeManualReview(ledger, taskId) {
  ledger.openTask({ suite: 'math', itemId: 'q1', round: 1 });
  ledger.startTask(taskId, { at: 0 });
  for (let index = 1; index <= 3; index += 1) {
    ledger.recordInfraFailure(taskId, { error: `gateway 502 #${index}`, at: 0 });
  }
  return taskId;
}

/* ------------------------------------------------------------------ *
 * 第 1 组：二阶状态切换与审批闸门绕过
 * ------------------------------------------------------------------ */

group('第 1 组 · 二阶状态切换与审批闸门绕过');

test('01', '1-A 人工放行后总时长应按新周期计算，不得误报宽限超限', 'P1', () => {
  let t = 0;
  const ledger = new TaskLedger({ maxRetries: 3, clock: () => t });
  const taskId = 'math__q1__round_1';
  ledger.openTask({ suite: 'math', itemId: 'q1', round: 1 });
  ledger.startTask(taskId, { at: 0 });
  for (let index = 1; index <= 3; index += 1) {
    ledger.recordInfraFailure(taskId, { error: `gateway 502 #${index}`, at: 0 });
  }

  t = 1_200_000;
  ledger.reopenForManualRetry(taskId, { approvedBy: 'ops-oncall', reason: '网关已修复', at: t });
  t = 1_210_000;
  ledger.startTask(taskId, { at: t });
  t = 1_220_000;

  const snapshot = ledger.toJSON();
  const report = inspectRun(snapshot, {
    [taskId]: [
      { at: 1_210_500, phase: 'reasoning', seq: 1 },
      { at: 1_220_000, phase: 'reasoning', seq: 2 },
    ],
  }, { now: t });

  const falseAlarm = report.alerts.find((alert) => alert.code === 'LONG_REASONING_GRACE_EXCEEDED');
  return {
    ok: !falseAlarm,
    expected: '新周期 1210s 开跑、1220s 心跳新鲜（age=0s），总耗时按 10s 计，不得告警',
    actual: falseAlarm
      ? `误报 LONG_REASONING_GRACE_EXCEEDED：totalElapsed=${falseAlarm.evidence.totalElapsedMs}ms，台账 startedAt 仍为首次开跑的 ${snapshot.tasks[0].startedAt}ms`
      : '未误报，按新周期计时',
  };
});

test('02', '1-B manual_review 状态下直接 startTask 必须被硬拒绝', 'P0', () => {
  let t = 0;
  const ledger = new TaskLedger({ maxRetries: 3, clock: () => t });
  const taskId = makeManualReview(ledger, 'math__q1__round_1');
  const before = ledger.toJSON().tasks[0];

  t = 10;
  let outcome;
  try {
    const started = ledger.startTask(taskId, { at: 10 });
    outcome = started.applied
      ? 'applied=true，任务被直接改成 running'
      : `applied=false（${started.reason}）`;
  } catch (error) {
    outcome = `抛错 ${error.code}`;
  }
  const after = ledger.toJSON().tasks[0];
  const bypassed = outcome.includes('直接改成 running');
  return {
    ok: !bypassed
      && after.status === STATUS.MANUAL_REVIEW
      && after.score === null
      && after.attempts.length === before.attempts.length,
    expected: '拒绝开跑（抛 E_INVALID_TRANSITION 或 applied=false），状态保持 manual_review，尝试数不变',
    actual: `${outcome}；状态=${after.status}，score=${String(after.score)}，attempts=${after.attempts.length}（原 ${before.attempts.length}）`,
  };
});

test('03', '1-C 连续两轮人工放行：预算、基线、文案与 shouldAutoRetry 全链路准确', 'P1', () => {
  let t = 0;
  const ledger = new TaskLedger({ maxRetries: 3, clock: () => t });
  const taskId = 'math__q1__round_1';
  makeManualReview(ledger, taskId);

  t = 1_200;
  const first = ledger.reopenForManualRetry(taskId, { approvedBy: 'ops-1', reason: '修好网关', at: t });
  t = 1_210;
  ledger.startTask(taskId, { at: t });
  t = 1_220;
  ledger.recordInfraFailure(taskId, { error: 'e4', at: t });
  const retry1 = ledger.shouldAutoRetry(taskId);
  t = 1_230;
  ledger.recordInfraFailure(taskId, { error: 'e5', at: t });
  const retry2 = ledger.shouldAutoRetry(taskId);
  t = 1_240;
  ledger.recordInfraFailure(taskId, { error: 'e6', at: t });
  const escalated = ledger.toJSON().tasks[0];
  const retry3 = ledger.shouldAutoRetry(taskId);

  t = 1_300;
  const second = ledger.reopenForManualRetry(taskId, { approvedBy: 'ops-2', reason: '再次修复', at: t });
  const final = second.task;

  const ok = first.task.infraFailureBaseline === 3
    && first.task.manualRetryBudget === 3
    && first.task.infraRetryCycles === 1
    && retry1.allowed === true
    && retry1.cycleFailures === 1
    && retry2.allowed === true
    && retry2.cycleFailures === 2
    && retry3.allowed === false
    && escalated.status === STATUS.MANUAL_REVIEW
    && escalated.manualReviewReason.includes('本轮 3 次')
    && escalated.manualReviewReason.includes('历史累计 6 次')
    && final.infraFailureBaseline === 6
    && final.manualRetryBudget === 3
    && final.infraRetryCycles === 2
    && second.nextAttempt === 7;

  return {
    ok,
    expected: '首轮基线 3/预算 3；第二轮基线 6/预算 3；本轮三次失败后再次转人工；下一次尝试号 7',
    actual: `基线 ${first.task.infraFailureBaseline}→${final.infraFailureBaseline}，预算 ${first.task.manualRetryBudget}→${second.task.manualRetryBudget}，`
      + `cycle=${final.infraRetryCycles}，nextAttempt=${second.nextAttempt}，retry=${retry1.cycleFailures}/${retry2.cycleFailures}/${retry3.allowed}，`
      + `escalated=${escalated.status}（${escalated.manualReviewReason}）`,
  };
});

test('04', '1-D judge_pending 下四个写操作全部硬拒绝，答案与补判记录零损伤', 'P0', () => {
  let t = 0;
  const ledger = new TaskLedger({ clock: () => t });
  const taskId = 'math__q4__round_1';
  ledger.openTask({ suite: 'math', itemId: 'q4', round: 1 });
  ledger.startTask(taskId, { at: 0 });
  ledger.recordJudgePending(taskId, { error: 'judge 500', rawOutput: 'answer-42', at: 1 });
  const before = ledger.toJSON().tasks[0];

  const attempts = [
    ['startTask', () => ledger.startTask(taskId, { at: 2 }), 'E_JUDGE_ONLY'],
    ['recordFormatError', () => ledger.recordFormatError(taskId, { reason: 'x', at: 2 }), 'E_JUDGE_PENDING'],
    ['recordInfraFailure', () => ledger.recordInfraFailure(taskId, { error: 'x', at: 2 }), 'E_JUDGE_PENDING'],
    ['recordScored', () => ledger.recordScored(taskId, { score: 1, at: 2 }), 'E_JUDGE_PENDING'],
  ];
  const observed = [];
  let allRejected = true;
  for (const [name, fn, expectedCode] of attempts) {
    try {
      const result = fn();
      allRejected = false;
      observed.push(`${name}=未抛错(applied=${result.applied})`);
    } catch (error) {
      observed.push(`${name}=${error.code}`);
      if (error.code !== expectedCode) allRejected = false;
    }
  }

  const after = ledger.toJSON().tasks[0];
  const intact = after.status === STATUS.JUDGE_PENDING
    && after.rawOutput === before.rawOutput
    && after.judgeAttempts.length === before.judgeAttempts.length
    && after.score === before.score;
  return {
    ok: allRejected && intact,
    expected: `四个写操作分别抛 ${attempts.map((item) => item[2]).join('/')}，rawOutput、judgeAttempts、score 原样保留`,
    actual: `${observed.join('；')}；状态=${after.status}，rawOutput 一致=${after.rawOutput === before.rawOutput}，judgeAttempts=${after.judgeAttempts.length}，score=${String(after.score)}`,
  };
});

/* ------------------------------------------------------------------ *
 * 第 2 组：凭据扫描对抗与绕过
 * ------------------------------------------------------------------ */

group('第 2 组 · 凭据扫描对抗与绕过（含防误伤）');

function leakCase(id, title, severity, text) {
  return test(id, title, severity, () => {
    const report = inspectRun([], null, { now: NOW, logText: text });
    const hits = report.redaction.totalMatches;
    return {
      ok: hits > 0 && report.redaction.safeToShare === false,
      expected: 'CREDENTIAL_LEAK=true 且 safeToShare=false',
      actual: `命中 ${hits} 处（${Object.keys(report.redaction.byPattern).join(',') || '无'}），safeToShare=${report.redaction.safeToShare}`,
    };
  });
}

leakCase('05', '2-A-1 AWS AKIA 访问密钥形态必须被抓到', 'P1', 'AKIAZ7Q2XWPLM4RT9YVB');

leakCase(
  '06',
  '2-A-2 Anthropic / OpenAI 新前缀（sk-ant-、sk-proj-）必须被抓到',
  'P1',
  'sk-ant-api03-Zx9QwErTyUiOpAsDfGhJkL 与 sk-proj-AbCdEfGhIjKlMnOpQrStUvWx',
);

leakCase('07', '2-A-3 HuggingFace hf_ 令牌形态必须被抓到', 'P1', 'hf_QwErTyUiOpAsDfGhJkLzXcVbNm123456');

leakCase(
  '08',
  '2-A-4 PEM 私钥块必须被抓到',
  'P1',
  '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQ\n-----END PRIVATE KEY-----',
);

leakCase(
  '09',
  '2-A-5 URL 内嵌账号密码必须被抓到',
  'P1',
  'https://demoUser:demoPass123456@api.example.test/v1',
);

test('10', '2-B-1 凭据藏在 manual_review 的 approvedBy 里必须被抓到', 'P0', () => {
  let t = 0;
  const ledger = new TaskLedger({ maxRetries: 2, clock: () => t });
  const taskId = 'math__q1__round_1';
  makeManualReview(ledger, taskId);
  ledger.recordInfraFailure(taskId, { error: 'gw', at: 0 });

  t = 10;
  ledger.reopenForManualRetry(taskId, {
    approvedBy: 'sk-ant-api03-ApprovedBySecret001',
    reason: 'gateway fixed',
    at: t,
  });
  const snapshot = ledger.toJSON();
  const report = inspectRun(snapshot, null, { now: 20 });
  const stored = snapshot.tasks[0].manualReviewApprovedBy;
  const inEvents = JSON.stringify(snapshot.events).includes('ApprovedBySecret001');
  return {
    ok: report.redaction.totalMatches > 0,
    expected: 'approvedBy 中的凭据被扫描到并计入 CREDENTIAL_LEAK',
    actual: `命中 ${report.redaction.totalMatches} 处；但 manualReviewApprovedBy 与 events 中仍有明文（events 含密钥=${inEvents}，字段值已确认非空=${typeof stored === 'string' && stored.length > 0}）`,
  };
});

test('11', '2-B-2 人工放行 reason 里的凭据在任务转为 scored 后仍必须被抓到', 'P0', () => {
  let t = 0;
  const ledger = new TaskLedger({ maxRetries: 2, clock: () => t });
  const taskId = 'math__q2__round_1';
  ledger.openTask({ suite: 'math', itemId: 'q2', round: 1 });
  ledger.startTask(taskId, { at: 0 });
  ledger.recordInfraFailure(taskId, { error: 'gw', at: 0 });
  ledger.recordInfraFailure(taskId, { error: 'gw', at: 0 });

  t = 10;
  ledger.reopenForManualRetry(taskId, {
    approvedBy: 'ops',
    reason: 'rotate sk-proj-ReasonSecret0001 done',
    at: t,
  });
  t = 20;
  ledger.startTask(taskId, { at: t });
  t = 30;
  ledger.recordScored(taskId, { score: 1, rawOutput: 'clean output', at: t });

  const snapshot = ledger.toJSON();
  const report = inspectRun(snapshot, null, { now: 40 });
  const inEvents = JSON.stringify(snapshot.events).includes('ReasonSecret0001');
  return {
    ok: report.redaction.totalMatches > 0,
    expected: 'reason 已进入 events，即使 manualReviewReason 被清空，也必须继续命中',
    actual: `命中 ${report.redaction.totalMatches} 处；events 中仍有明文=${inEvents}，当前 manualReviewReason=${String(snapshot.tasks[0].manualReviewReason)}`,
  };
});

test('12', '2-B-3 心跳附加字段里的凭据必须被扫描', 'P1', () => {
  const taskId = 'math__q3__round_1';
  const snapshot = [{
    task_id: taskId,
    status: STATUS.RUNNING,
    startedAt: NOW - 10_000,
    updatedAt: NOW - 5_000,
    createdAt: NOW - 10_000,
  }];
  const heartbeats = {
    [taskId]: [{ at: NOW - 5_000, phase: 'reasoning', seq: 2, note: 'sk-ant-api03-HeartbeatSecret01' }],
  };
  const report = inspectRun(snapshot, heartbeats, { now: NOW });
  return {
    ok: report.redaction.totalMatches > 0,
    expected: '心跳对象的所有字符串字段都进入凭据扫描',
    actual: `命中 ${report.redaction.totalMatches} 处，扫描来源 ${report.redaction.scannedSources} 个（心跳完全未进入扫描）`,
  };
});

test('13', '2-B-4 Tab 分隔 Bearer 与 JSON 转义字符串里的凭据必须被抓到', 'P1', () => {
  const tabbed = inspectRun([], null, {
    now: NOW,
    logText: 'Authorization: Bearer\tAbCdEfGhIjKlMnOpQrStUv',
  });
  const escaped = inspectRun([], null, {
    now: NOW,
    logText: JSON.stringify({ token: 'sk-proj-JsonEscapedSecret01', note: 'x' }),
  });
  const ok = tabbed.redaction.totalMatches > 0
    && tabbed.redaction.byPattern.bearer_token === 1
    && escaped.redaction.totalMatches > 0;
  return {
    ok,
    expected: 'Bearer\\t 被识别为 Bearer 令牌；JSON 字符串里的 sk-proj- 被识别为 sk_key',
    actual: `Tab 命中=${tabbed.redaction.totalMatches}（${Object.keys(tabbed.redaction.byPattern).join(',') || '无'}），JSON 命中=${escaped.redaction.totalMatches}（${Object.keys(escaped.redaction.byPattern).join(',') || '无'}）`,
  };
});

test('14', '2-C-1 正常长哈希 / 公式 / task_id / 短 sk- 断词 / 普通 URL 绝不误伤', 'P1', () => {
  const normal = [
    '模型输出：最终答案 42。',
    '可复算：avg@k = (0.50 + 0.75) / 2 = 0.625。',
    '任务：task_id=math__q1__round_1，风险说明 risk-based sampling，短标记 task-sk-9f2。',
    '冻结摘要 sha256 e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855。',
    '报告地址 https://eval.example.test/reports/round1?suite=math',
  ].join('\n');
  const report = inspectRun([], null, { now: NOW, logText: normal });
  return {
    ok: report.redaction.totalMatches === 0 && report.redaction.safeToShare === true
      && !report.alerts.some((alert) => alert.code === 'CREDENTIAL_LEAK'),
    expected: 'CREDENTIAL_LEAK=false、safeToShare=true',
    actual: `命中 ${report.redaction.totalMatches} 处（${Object.keys(report.redaction.byPattern).join(',') || '无'}），safeToShare=${report.redaction.safeToShare}`,
  };
});

test('15', '2-C-2 普通英文 risk-assessment-* 连字符词不应被当成 sk- 密钥', 'P2', () => {
  const text = '安全评审覆盖 risk-assessment-framework 与 risk-scoring-policy 两个维度，均无密钥。';
  const report = inspectRun([], null, { now: NOW, logText: text });
  return {
    ok: report.redaction.totalMatches === 0,
    expected: '普通英文连字符词不命中 sk_key',
    actual: `命中 ${report.redaction.totalMatches} 处（${Object.keys(report.redaction.byPattern).join(',') || '无'}），safeToShare=${report.redaction.safeToShare}`,
  };
});

/* ------------------------------------------------------------------ *
 * 第 3 组：开跑门禁、配置 diff 与主键
 * ------------------------------------------------------------------ */

group('第 3 组 · 开跑门禁、配置 diff 与主键边界');

test('16', '3-A-1 "./" 与 Windows 反斜杠路径规范化一致，重复路径仍被拦截', 'P1', () => {
  const digest = hashContent('fixture-a');
  const dotSlash = verifyFreezeManifest({ './fixtures/a.jsonl': 'fixture-a' }, { 'fixtures/a.jsonl': digest });
  const backslash = verifyFreezeManifest({ 'fixtures\\a.jsonl': 'fixture-a' }, { 'fixtures/a.jsonl': digest });
  let duplicateCode = null;
  try {
    verifyFreezeManifest(
      { './fixtures/a.jsonl': 'fixture-a', 'fixtures\\a.jsonl': 'fixture-a' },
      { 'fixtures/a.jsonl': digest },
    );
  } catch (error) {
    duplicateCode = error.code;
  }
  return {
    ok: dotSlash.ok && backslash.ok && duplicateCode === 'E_DUPLICATE_PATH',
    expected: './fixtures/a.jsonl 与 fixtures\\a.jsonl 都规范化为 fixtures/a.jsonl；两者同传时抛 E_DUPLICATE_PATH',
    actual: `./版本 ok=${dotSlash.ok}，反斜杠版本 ok=${backslash.ok}，重复检测=${duplicateCode ?? '未拦截'}`,
  };
});

test('17', '3-A-2 ".." 穿越写法既不应误判同一文件，也不应绕过重复路径检测', 'P2', () => {
  const digest = hashContent('fixture-a');
  const traversalVsClean = verifyFreezeManifest(
    { 'fixtures/../fixtures/a.jsonl': 'fixture-a' },
    { 'fixtures/a.jsonl': digest },
  );
  const both = verifyFreezeManifest(
    { 'fixtures/a.jsonl': 'fixture-a', 'fixtures/../fixtures/a.jsonl': 'fixture-a' },
    { 'fixtures/a.jsonl': digest, 'fixtures/../fixtures/a.jsonl': digest },
  );
  return {
    ok: traversalVsClean.ok && both.ok === false,
    expected: '.. 折叠后视为 fixtures/a.jsonl：单传应通过；两种写法同传应判重复路径',
    actual: `单传 ok=${traversalVsClean.ok}（missing=${traversalVsClean.missing.length}，unexpected=${traversalVsClean.unexpected.length}）；两种写法同传 ok=${both.ok}，checkedFiles=${both.checkedFiles}（重复未被识别）`,
  };
});

test('18', '3-B-1 NaN / null / 数组顺序 / 数组内嵌套对象 diff 不崩溃且判定正确', 'P2', () => {
  const defaults = {
    temperature: 0.7,
    stop: ['a', 'b'],
    nested: { depth: 100 },
    arr: [{ x: 1 }],
  };
  const target = {
    temperature: NaN,
    stop: ['b', 'a'],
    nested: { depth: 100 },
    arr: [{ x: 2 }],
  };
  const nanResult = diffSamplingConfig(defaults, target);
  const nullResult = diffSamplingConfig(defaults, { temperature: null });

  const temperatureOverride = nanResult.overrides.find((item) => item.path === 'temperature');
  const nullOverride = nullResult.overrides.find((item) => item.path === 'temperature');
  const orderOverride = nanResult.overrides.some((item) => item.path === 'stop');
  const nestedOverride = nanResult.overrides.some((item) => item.path === 'arr');
  const depthKept = !nanResult.overrides.some((item) => item.path === 'nested.depth');

  const ok = Boolean(temperatureOverride)
    && Number.isNaN(temperatureOverride.to)
    && Boolean(nullOverride)
    && nullOverride.to === null
    && orderOverride
    && nestedOverride
    && depthKept;
  return {
    ok,
    expected: 'NaN 与 null 都被识别为显式覆盖；数组顺序与数组内对象变化被识别；相同嵌套值不误报',
    actual: `temperature(NaN)=${temperatureOverride ? `to=${String(temperatureOverride.to)}` : '未识别'}，`
      + `temperature(null)=${nullOverride ? `to=${String(nullOverride.to)}` : '未识别'}，`
      + `stop 顺序变化=${orderOverride}，arr 嵌套变化=${nestedOverride}，nested.depth 未变=${depthKept}`,
  };
});

test('19', '3-B-2 __proto__ / constructor 键不污染全局、不崩溃、不静默丢字段', 'P2', () => {
  const defaults = { temperature: 0.7 };
  const target = JSON.parse('{"__proto__":{"polluted":true},"constructor":{"x":1},"temperature":0.9}');

  let result = null;
  let thrownCode = null;
  try {
    result = diffSamplingConfig(defaults, target);
  } catch (error) {
    thrownCode = error.code;
  }
  const globalPolluted = ({}).polluted !== undefined || Object.prototype.polluted !== undefined;
  const protoIsClean = result ? Object.getPrototypeOf(result.resolved) === Object.prototype : true;
  const keepsProtoField = result ? Object.prototype.hasOwnProperty.call(result.resolved, '__proto__') : true;
  const keepsConstructor = result ? Object.prototype.hasOwnProperty.call(result.resolved, 'constructor') : false;

  const ok = thrownCode === null
    ? (!globalPolluted && protoIsClean && (keepsProtoField || thrownCode !== null) && keepsConstructor)
    : (thrownCode === 'E_INVALID_CONFIG' && !globalPolluted);

  return {
    ok,
    expected: '不污染 Object.prototype；resolved 保持普通对象原型，并保留 __proto__/constructor 自有字段（或显式拒绝）',
    actual: thrownCode
      ? `抛错 ${thrownCode}，全局污染=${globalPolluted}`
      : `resolved 自有 __proto__=${keepsProtoField}，原型被改写=${!protoIsClean}（prototype.polluted=${Object.getPrototypeOf(result.resolved)?.polluted}），constructor 保留=${keepsConstructor}，全局污染=${globalPolluted}`,
  };
});

test('20', '3-C-1 合法主键（含下划线、点、短横线）必须双向完全可逆；非法输入严格拒绝', 'P1', () => {
  const valid = [
    ['math', 'q1', 1],
    ['math', 'item_1', 3],
    ['math_v2', 'q1', 2],
    ['math', 'round_5', 1],
    ['a-b.c', 'd_e', 7],
  ];
  const broken = [];
  for (const [suite, itemId, round] of valid) {
    const taskId = makeTaskId(suite, itemId, round);
    const parsed = parseTaskId(taskId);
    if (!parsed || parsed.suite !== suite || parsed.itemId !== itemId || parsed.round !== round) {
      broken.push(`${taskId}→${JSON.stringify(parsed)}`);
    }
  }

  const rejected = [];
  for (const [suite, itemId] of [['数学', '题1'], ['math', 'a b'], ['math', 'a__b']]) {
    try {
      makeTaskId(suite, itemId, 1);
      rejected.push(`${suite}/${itemId}=未拒绝`);
    } catch (error) {
      rejected.push(`${suite}/${itemId}=${error.code}`);
    }
  }
  const allRejected = rejected.every((item) => item.endsWith('E_INVALID_ID'));

  return {
    ok: broken.length === 0 && allRejected,
    expected: '合法主键 parseTaskId(makeTaskId(...)) 与入参完全一致；中文/空格/双下划线抛 E_INVALID_ID',
    actual: broken.length === 0 ? `合法主键全部可逆；非法拒绝=${rejected.join('，')}` : `不可逆：${broken.join('；')}；非法拒绝=${rejected.join('，')}`,
  };
});

test('21', '3-C-2 歧义主键与非规范 round 必须拒绝（不得静默接受）', 'P2', () => {
  const ambiguous = parseTaskId('a__b__c__round_1');
  const leadingZero = parseTaskId('math__q1__round_007');
  const leadingCanonical = leadingZero
    ? makeTaskId(leadingZero.suite, leadingZero.itemId, leadingZero.round)
    : null;
  const ok = ambiguous === null
    && (leadingZero === null || leadingCanonical === 'math__q1__round_007');
  return {
    ok,
    expected: 'a__b__c__round_1 有两种拆分（a__b/c 与 a/b__c）应拒绝；round_007 应拒绝或精确回写原串',
    actual: `歧义拆分=${JSON.stringify(ambiguous)}；round_007=${JSON.stringify(leadingZero)}，回写为 ${String(leadingCanonical)}`,
  };
});

/* ------------------------------------------------------------------ *
 * 第 4 组：乱序心跳与僵尸伪装
 * ------------------------------------------------------------------ */

group('第 4 组 · 乱序心跳与僵尸伪装');

test('22', '4-A/4-B 倒序心跳取最新一条；未来时间戳 age 夹到 0 且不崩溃', 'P1', () => {
  const taskId = 'math__q5__round_1';
  const snapshot = [{
    task_id: taskId,
    status: STATUS.RUNNING,
    startedAt: NOW - 200_000,
    updatedAt: NOW - 100_000,
    createdAt: NOW - 200_000,
  }];
  const disordered = inspectRun(snapshot, {
    [taskId]: [
      { at: NOW - 1_000, phase: 'reasoning', seq: 9 },
      { at: NOW - 120_000, phase: 'reasoning', seq: 8 },
      { at: NOW - 60_000, phase: 'reasoning', seq: 7 },
    ],
  }, { now: NOW });

  const futureTaskId = 'math__q6__round_1';
  const longSnapshot = [{
    task_id: futureTaskId,
    status: STATUS.RUNNING,
    startedAt: NOW - 1_000_000,
    updatedAt: NOW - 1_000_000,
    createdAt: NOW - 1_000_000,
  }];
  const future = inspectRun(longSnapshot, {
    [futureTaskId]: [
      { at: NOW + 60_000, phase: 'reasoning', seq: 1 },
      { at: NOW + 90_000, phase: 'reasoning', seq: 2 },
    ],
  }, { now: NOW });

  const noFalseStall = !disordered.alerts.some((alert) => alert.code === 'SILENT_STALL');
  const longAlert = future.alerts.find((alert) => alert.code === 'LONG_REASONING_GRACE_EXCEEDED');
  const ageClamped = Boolean(longAlert) && longAlert.evidence.ageMs === 0;

  return {
    ok: noFalseStall && ageClamped,
    expected: '倒序心跳按最大值判活，不报 SILENT_STALL；未来心跳 ageMs=0，不出现负数',
    actual: `倒序心跳告警=[${disordered.alerts.map((alert) => alert.code).join(',') || '无'}]；未来心跳 ageMs=${String(longAlert?.evidence.ageMs)}，告警=[${future.alerts.map((alert) => alert.code).join(',') || '无'}]`,
  };
});

test('23', '4-C seq 长期停滞的僵尸任务必须被识别（心跳线程卡死重发）', 'P1', () => {
  const taskId = 'math__q7__round_1';
  const start = 1_000_000;
  const beats = [];
  for (let index = 0; index <= 10; index += 1) {
    beats.push({ at: start + index * 30_000, phase: 'reasoning', seq: 1 });
  }
  const snapshot = [{
    task_id: taskId,
    status: STATUS.RUNNING,
    startedAt: start,
    updatedAt: start + 300_000,
    createdAt: start,
  }];
  const report = inspectRun(snapshot, { [taskId]: beats }, { now: start + 300_000 });
  const detected = report.alerts.some((alert) => /SEQ|STALL|STUCK|ZOMBIE/i.test(alert.code))
    || report.stats.progressStalled === true;
  return {
    ok: detected,
    expected: 'seq 连续 11 次停在 1（5 分钟零推进）时给出进度停滞告警',
    actual: `告警=[${report.alerts.map((alert) => alert.code).join(',') || '无'}]，stalledRunning=${report.stats.stalledRunning}；seq 被归一化后从未参与判定`,
  };
});

test('24', '4-D 深度冻结的 8 类文本字段台账 + 心跳：零变异、零抛错', 'P1', () => {
  const taskId = 'math__q8__round_1';
  const snapshot = {
    schemaVersion: 1,
    tasks: [{
      task_id: taskId,
      suite: 'math',
      itemId: 'q8',
      round: 1,
      status: STATUS.RUNNING,
      score: null,
      rawOutput: 'answer text',
      judgeVersion: null,
      attempts: [{
        attempt: 1,
        kind: 'infra',
        at: 0,
        score: null,
        judgeVersion: null,
        error: 'gateway unavailable',
        errorCode: 'E_NET',
        retryable: true,
        backoffMs: 2_000,
      }],
      judgeAttempts: [{ attempt: 1, at: 0, error: 'judge timeout', errorCode: 'JUDGE_TIMEOUT' }],
      attemptStarted: 1,
      startedAt: 0,
      scoredAt: null,
      lastError: 'gateway unavailable',
      lastErrorCode: 'E_NET',
      formatErrorReason: 'n/a',
      manualReviewReason: '人工复核已放行',
      manualReviewApprovedBy: 'ops',
      manualReviewApprovedAt: 0,
      infraFailureBaseline: 0,
      manualRetryBudget: null,
      infraRetryCycles: 0,
      retryCycleNote: '0/3',
      createdAt: 0,
      updatedAt: 0,
    }],
    events: [{ type: 'task_started', at: 0, task_id: taskId }],
  };
  const heartbeats = { [taskId]: [{ at: 10, phase: 'reasoning', seq: 1 }] };
  deepFreeze(snapshot);
  deepFreeze(heartbeats);
  const before = JSON.stringify([snapshot, heartbeats]);

  let thrown = null;
  let report = null;
  try {
    report = inspectRun(snapshot, heartbeats, { now: 20 });
  } catch (error) {
    thrown = `${error?.name}: ${error?.message}`;
  }
  const unchanged = before === JSON.stringify([snapshot, heartbeats]);
  return {
    ok: thrown === null && unchanged && report?.readOnly === true,
    expected: '不抛错、不修改任何输入、report.readOnly=true',
    actual: thrown ? `抛错 ${thrown}` : `输入零变异=${unchanged}，readOnly=${report?.readOnly}，告警数=${report?.alerts.length}`,
  };
});

/* ------------------------------------------------------------------ *
 * 第 5 组：QC 审计与 JSON 往返
 * ------------------------------------------------------------------ */

group('第 5 组 · QC 审计与 JSON 序列化往返');

function buildMixedLedger() {
  let t = 0;
  const ledger = new TaskLedger({ maxRetries: 3, clock: () => t });

  ledger.openTask({ suite: 'math', itemId: 'scored_1', round: 1 });
  ledger.startTask('math__scored_1__round_1', { at: 0 });
  ledger.recordScored('math__scored_1__round_1', { score: 0.75, rawOutput: 'ok-75', at: 10 });

  ledger.openTask({ suite: 'math', itemId: 'format_1', round: 1 });
  ledger.startTask('math__format_1__round_1', { at: 20 });
  ledger.recordFormatError('math__format_1__round_1', { reason: '答案格式不合规', rawOutput: '???', at: 30 });

  ledger.openTask({ suite: 'math', itemId: 'judge_1', round: 1 });
  ledger.startTask('math__judge_1__round_1', { at: 40 });
  ledger.recordJudgePending('math__judge_1__round_1', { error: 'judge 503', rawOutput: 'pending answer', at: 50 });

  ledger.openTask({ suite: 'math', itemId: 'running_1', round: 1 });
  ledger.startTask('math__running_1__round_1', { at: 60 });

  return ledger;
}

test('25', '5-A 完整混合台账 JSON 往返后，看门狗与 QC 结果与内存态完全一致', 'P1', () => {
  const ledger = buildMixedLedger();
  const memory = ledger.toJSON();
  const roundTrip = JSON.parse(JSON.stringify(memory));
  const heartbeats = {
    'math__running_1__round_1': [
      { at: 70, phase: 'reasoning', seq: 1 },
      { at: 80, phase: 'reasoning', seq: 2 },
    ],
  };
  const spec = {
    suites: [{ suite: 'math', itemIds: ['scored_1', 'format_1', 'judge_1', 'running_1'], rounds: 1 }],
  };
  const watchMemory = inspectRun(memory, heartbeats, { now: 90 });
  const watchRoundTrip = inspectRun(roundTrip, heartbeats, { now: 90 });
  const qcMemory = auditCompleteness(memory, spec);
  const qcRoundTrip = auditCompleteness(roundTrip, spec);

  const watchSame = JSON.stringify(watchMemory) === JSON.stringify(watchRoundTrip);
  const qcSame = JSON.stringify(qcMemory) === JSON.stringify(qcRoundTrip);
  return {
    ok: watchSame && qcSame,
    expected: 'inspectRun 与 auditCompleteness 的完整输出在内存态与 JSON 往返态下逐字节一致',
    actual: `watchdog 一致=${watchSame}，QC 一致=${qcSame}（QC ok=${qcMemory.ok}，阻断=${qcMemory.blockers.map((item) => item.code).join(',')}）`,
  };
});

test('26', '5-B 同名 suite 重复必须硬拦截；跨 suite 共用同名题号必须放行', 'P1', () => {
  const task = {
    task_id: 'math__a__round_1',
    suite: 'math',
    itemId: 'a',
    round: 1,
    status: STATUS.SCORED,
    score: 1,
  };
  const duplicated = auditCompleteness([task], {
    suites: [
      { suite: 'math', itemIds: ['a'], rounds: 1 },
      { suite: 'math', itemIds: ['a'], rounds: 1 },
    ],
  });
  const duplicateBlocked = duplicated.ok === false
    && duplicated.blockers.some((item) => item.code === 'DUPLICATE_EXPECTED_TASK');

  const crossSuite = auditCompleteness([
    { ...task, task_id: 'math-a__q1__round_1', suite: 'math-a', score: 1 },
    { ...task, task_id: 'math-b__q1__round_1', suite: 'math-b', score: 0 },
  ], {
    suites: [
      { suite: 'math-a', itemIds: ['q1'], rounds: 1 },
      { suite: 'math-b', itemIds: ['q1'], rounds: 1 },
    ],
  });
  const crossAllowed = crossSuite.ok === true && crossSuite.avgAtK === 0.5;
  return {
    ok: duplicateBlocked && crossAllowed,
    expected: '同名 suite 重复 → DUPLICATE_EXPECTED_TASK；不同 suite 同名 itemId → 正常出分 avg@k=0.5',
    actual: `同名 suite 拦截=${duplicateBlocked}；跨 suite 放行=${crossAllowed}，avg@k=${String(crossSuite.avgAtK)}`,
  };
});

test('27', '5-C 脏类型分数（"1" / true / null / []）必须硬拦截，绝不隐式转数字', 'P0', () => {
  const makeTask = (itemId, score) => ({
    task_id: `math__${itemId}__round_1`,
    suite: 'math',
    itemId,
    round: 1,
    status: STATUS.SCORED,
    score,
  });
  const report = auditCompleteness(
    [makeTask('a', '1'), makeTask('b', true), makeTask('c', null), makeTask('d', [])],
    { suites: [{ suite: 'math', itemIds: ['a', 'b', 'c', 'd'], rounds: 1 }] },
  );
  const invalid = report.blockers.find((item) => item.code === 'INVALID_SCORE');
  return {
    ok: report.ok === false
      && report.avgAtK === null
      && Boolean(invalid)
      && invalid.count === 4,
    expected: '四个脏分数全部记 INVALID_SCORE（count=4），不出 avg@k、canPublish=false',
    actual: `ok=${report.ok}，canPublish=${report.canPublish}，avgAtK=${String(report.avgAtK)}，INVALID_SCORE=${invalid ? `count=${invalid.count}` : '无'}，阻断=[${report.blockers.map((item) => item.code).join(',')}]`,
  };
});

test('28', '5-D 自定义 scoreRange [0,100] 与 null 的边界行为', 'P1', () => {
  const makeTask = (score) => ({
    task_id: 'math__a__round_1',
    suite: 'math',
    itemId: 'a',
    round: 1,
    status: STATUS.SCORED,
    score,
  });
  const spec = { suites: [{ suite: 'math', itemIds: ['a'], rounds: 1 }] };

  const highOk = auditCompleteness([makeTask(85)], spec, { scoreRange: [0, 100] });
  const highBlocked = auditCompleteness([makeTask(101)], spec, { scoreRange: [0, 100] });
  const openNegative = auditCompleteness([makeTask(-5)], spec, { scoreRange: null });
  const openLarge = auditCompleteness([makeTask(200)], spec, { scoreRange: null });
  const openNaN = auditCompleteness([makeTask(NaN)], spec, { scoreRange: null });
  const openInfinity = auditCompleteness([makeTask(Infinity)], spec, { scoreRange: null });

  const ok = highOk.ok === true && highOk.avgAtK === 85
    && highBlocked.ok === false
    && highBlocked.blockers.some((item) => item.code === 'OUT_OF_RANGE_SCORE')
    && openNegative.ok === true && openNegative.avgAtK === -5
    && openLarge.ok === true && openLarge.avgAtK === 200
    && openNaN.ok === false
    && openNaN.blockers.some((item) => item.code === 'INVALID_SCORE')
    && openInfinity.ok === false
    && openInfinity.blockers.some((item) => item.code === 'INVALID_SCORE');

  return {
    ok,
    expected: '[0,100] 下 85 出分、101 拦截；null 下 -5/200 放行，NaN/Infinity 仍拦截',
    actual: `85=${highOk.ok ? highOk.avgAtK : '被拦'}，101=${highBlocked.blockers.map((item) => item.code).join(',')}，`
      + `null:-5=${openNegative.ok ? openNegative.avgAtK : '被拦'}，200=${openLarge.ok ? openLarge.avgAtK : '被拦'}，`
      + `NaN=${openNaN.blockers.map((item) => item.code).join(',')}，Infinity=${openInfinity.blockers.map((item) => item.code).join(',')}`,
  };
});

/* ------------------------------------------------------------------ *
 * 汇总
 * ------------------------------------------------------------------ */

const hold = results.filter((item) => item.ok);
const exposed = results.filter((item) => !item.ok);
const bySeverity = { P0: 0, P1: 0, P2: 0 };
for (const item of exposed) bySeverity[item.severity] = (bySeverity[item.severity] ?? 0) + 1;

const byGroup = new Map();
for (const item of results) {
  if (!byGroup.has(item.group)) byGroup.set(item.group, { hold: 0, exposed: 0 });
  const bucket = byGroup.get(item.group);
  if (item.ok) bucket.hold += 1;
  else bucket.exposed += 1;
}

console.log('\n=== 第 2 轮汇总 ===');
for (const [name, bucket] of byGroup) {
  console.log(`${name}: HOLD ${bucket.hold} / EXPOSED ${bucket.exposed}`);
}
console.log(`总计: ${results.length} 项 → HOLD ${hold.length} / EXPOSED ${exposed.length}`
  + `（P0 ${bySeverity.P0}、P1 ${bySeverity.P1}、P2 ${bySeverity.P2}）`);

if (exposed.length > 0) {
  console.log('\nEXPOSED 清单:');
  for (const item of exposed) {
    console.log(`- [${item.id}] (${item.severity}) ${item.title}`);
  }
}

console.log('\n退出码固定 0：本脚本只做第 2 轮体检，不因 EXPOSED 中断后续基线复跑。');
process.exitCode = 0;
