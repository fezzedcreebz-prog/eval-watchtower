/**
 * eval-watchtower · ledger.mjs
 *
 * 幂等任务台账 + 三分类失败状态机 + 冻结校验 + 采样参数 diff。
 *
 * 设计边界（对应 README 的「四角色」）：
 *   - 本模块只负责确定性的记录与状态流转，不做任何网络请求、不调用模型；
 *   - `format_error_zero` 一旦写入即终态，任何自动重试 API 都会拒绝它；
 *   - `judge_pending` 只允许 `resolveJudge()` 增量补判，不会产生新的解题尝试；
 *   - 是否重跑基础设施失败由调用方（人）决定，台账只给出有限退避建议。
 *
 * 零外部依赖，仅使用 node:crypto 与 node:buffer。
 */

import { createHash } from 'node:crypto';
import { Buffer } from 'node:buffer';

/** 任务状态。除 scored / format_error_zero / manual_review 外都不是终态。 */
export const STATUS = Object.freeze({
  QUEUED: 'queued',
  RUNNING: 'running',
  SCORED: 'scored',
  INFRA_FAILED: 'infra_failed',
  FORMAT_ERROR_ZERO: 'format_error_zero',
  JUDGE_PENDING: 'judge_pending',
  MANUAL_REVIEW: 'manual_review',
});

export const ALL_STATUSES = Object.freeze(Object.values(STATUS));

/** 计入「有效槽位」的状态：格式错是有效槽位，固定 0 分。 */
export const VALID_SLOT_STATUSES = Object.freeze([
  STATUS.SCORED,
  STATUS.FORMAT_ERROR_ZERO,
]);

/** 会阻止最终汇总的状态（必须由人或明确的补判/补跑流程解决）。 */
export const BLOCKING_STATUSES = Object.freeze([
  STATUS.QUEUED,
  STATUS.RUNNING,
  STATUS.INFRA_FAILED,
  STATUS.JUDGE_PENDING,
  STATUS.MANUAL_REVIEW,
]);

const TERMINAL_STATUSES = Object.freeze([
  STATUS.SCORED,
  STATUS.FORMAT_ERROR_ZERO,
  STATUS.MANUAL_REVIEW,
]);

const TASK_PART_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export class TaskLedgerError extends Error {
  constructor(message, code = 'E_LEDGER') {
    super(message);
    this.name = 'TaskLedgerError';
    this.code = code;
  }
}

export class FreezeVerificationError extends Error {
  constructor(report) {
    const first = report.mismatches[0]?.path ?? report.missing[0] ?? report.unexpected[0] ?? '未知文件';
    super(`冻结校验失败，拒绝开跑（首个异常：${first}）`);
    this.name = 'FreezeVerificationError';
    this.code = 'E_FREEZE_MISMATCH';
    this.report = report;
  }
}

/** 分值范围：默认 [0,1]；显式传 null 关闭；边界必须是有限数字且 min <= max。 */
function normalizeScoreRange(value) {
  if (value === null) return null;
  if (value === undefined) return { min: 0, max: 1 };
  let min;
  let max;
  if (Array.isArray(value)) {
    if (value.length !== 2) {
      throw new TaskLedgerError('scoreRange 数组必须是 [min, max]', 'E_INVALID_OPTION');
    }
    [min, max] = value;
  } else if (typeof value === 'object') {
    min = value.min ?? 0;
    max = value.max ?? 1;
  } else {
    throw new TaskLedgerError('scoreRange 必须是 { min, max }、[min, max] 或 null', 'E_INVALID_OPTION');
  }
  if (!Number.isFinite(min) || !Number.isFinite(max) || min > max) {
    throw new TaskLedgerError('scoreRange 需要有限数字 min/max，且 min <= max', 'E_INVALID_OPTION');
  }
  return { min, max };
}

/* ------------------------------------------------------------------ *
 * 任务主键与哈希
 * ------------------------------------------------------------------ */

/**
 * 幂等任务主键：<suite>__<itemId>__round_<round>。
 * 分隔符 `__` 不允许出现在 suite / itemId 中，保证主键可无歧义解析。
 */
export function makeTaskId(suite, itemId, round) {
  for (const [name, value] of [
    ['suite', suite],
    ['itemId', itemId],
  ]) {
    if (typeof value !== 'string' || !TASK_PART_RE.test(value)) {
      throw new TaskLedgerError(
        `${name} 必须是 1-128 位的字母/数字/点/下划线/短横线，且以字母或数字开头：${String(value)}`,
        'E_INVALID_ID',
      );
    }
    if (value.includes('__')) {
      throw new TaskLedgerError(
        `${name} 不能包含双下划线 "__"（它是任务主键的分隔符）：${value}`,
        'E_INVALID_ID',
      );
    }
  }
  if (!Number.isInteger(round) || round < 1) {
    throw new TaskLedgerError(`round 必须是 >= 1 的整数：${String(round)}`, 'E_INVALID_ROUND');
  }
  return `${suite}__${itemId}__round_${round}`;
}

/** 解析由 makeTaskId 生成的主键；不合法时返回 null。
 *
 * 严格双向可逆：
 *   - suite / itemId 不得含分隔符 `__`（按 `__` 切分必须恰好三段）；
 *   - round 必须是规范十进制 `[1-9]\d*`，拒绝 `round_007` 这类前导零写法。
 */
export function parseTaskId(taskId) {
  if (typeof taskId !== 'string') return null;
  const parts = taskId.split('__');
  if (parts.length !== 3) return null;
  const [suite, itemId, roundPart] = parts;
  if (!TASK_PART_RE.test(suite) || !TASK_PART_RE.test(itemId)) return null;
  if (suite.includes('__') || itemId.includes('__')) return null;
  const roundMatch = /^round_([1-9]\d*)$/.exec(roundPart);
  if (!roundMatch) return null;
  const round = Number(roundMatch[1]);
  if (!Number.isSafeInteger(round) || round < 1) return null;
  return { suite, itemId, round };
}

/** 计算 UTF-8 字符串 / Buffer / Uint8Array 的 SHA-256（小写 hex）。 */
export function hashContent(content) {
  const hash = createHash('sha256');
  if (typeof content === 'string') {
    hash.update(content, 'utf8');
  } else if (Buffer.isBuffer(content) || content instanceof Uint8Array) {
    hash.update(content);
  } else {
    throw new TaskLedgerError(
      '文件内容必须是 UTF-8 字符串、Buffer 或 Uint8Array',
      'E_INVALID_CONTENT',
    );
  }
  return hash.digest('hex');
}

function normalizeManifestPath(path) {
  const raw = String(path);
  const segments = raw.replace(/\\/g, '/').split('/');
  const stack = [];
  for (const segment of segments) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      if (stack.length === 0) {
        throw new TaskLedgerError(
          `冻结路径不能逃出根目录：${raw}`,
          'E_PATH_ESCAPE',
        );
      }
      stack.pop();
      continue;
    }
    stack.push(segment);
  }
  if (stack.length === 0) {
    throw new TaskLedgerError(`冻结路径为空或指向根目录：${raw}`, 'E_INVALID_PATH');
  }
  return stack.join('/');
}

/* ------------------------------------------------------------------ *
 * 冻结校验
 * ------------------------------------------------------------------ */

/**
 * 开跑前冻结校验。expectedHashes 是权威清单：缺文件、哈希不符都直接失败；
 * 多出的文件默认也失败（防止题目集被悄悄追加）。
 *
 * @param {Record<string, string|Buffer|Uint8Array>} filesMap 本地实际文件内容
 * @param {Record<string, string>} expectedHashes path -> sha256
 * @param {{allowExtra?: boolean}} [options]
 */
export function verifyFreezeManifest(filesMap, expectedHashes, options = {}) {
  if (!filesMap || typeof filesMap !== 'object' || Array.isArray(filesMap)) {
    throw new TaskLedgerError('filesMap 必须是 { 路径: 内容 } 对象', 'E_INVALID_FILES');
  }
  if (!expectedHashes || typeof expectedHashes !== 'object' || Array.isArray(expectedHashes)) {
    throw new TaskLedgerError('expectedHashes 必须是 { 路径: sha256 } 对象', 'E_INVALID_MANIFEST');
  }

  const actual = new Map();
  const duplicateActual = new Set();
  for (const [rawPath, content] of Object.entries(filesMap)) {
    const path = normalizeManifestPath(rawPath);
    if (actual.has(path)) {
      duplicateActual.add(path);
      continue;
    }
    actual.set(path, hashContent(content));
  }

  const expected = new Map();
  const duplicateExpected = new Set();
  for (const [rawPath, digest] of Object.entries(expectedHashes)) {
    const path = normalizeManifestPath(rawPath);
    if (expected.has(path)) {
      duplicateExpected.add(path);
      continue;
    }
    if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/i.test(digest)) {
      throw new TaskLedgerError(
        `expectedHashes["${path}"] 不是合法的 SHA-256 hex：${String(digest)}`,
        'E_INVALID_MANIFEST',
      );
    }
    expected.set(path, digest.toLowerCase());
  }

  /*
   * 重复路径统一在「折叠 . / .. 之后」判定：
   *   - 实际文件表里重复、而权威清单本身干净：视为调用方重复投递，直接抛错；
   *   - 清单自身也重复（同一逻辑文件被列两次）：返回失败报告，便于上层展示
   *     missing / unexpected / duplicatePaths，而不是把整次校验崩掉。
   */
  if (duplicateActual.size > 0 && duplicateExpected.size === 0) {
    throw new TaskLedgerError(
      `filesMap 中存在重复路径：${[...duplicateActual].sort()[0]}`,
      'E_DUPLICATE_PATH',
    );
  }
  if (duplicateExpected.size > 0 && duplicateActual.size === 0) {
    throw new TaskLedgerError(
      `expectedHashes 中存在重复路径：${[...duplicateExpected].sort()[0]}`,
      'E_DUPLICATE_PATH',
    );
  }
  const duplicatePaths = [...new Set([...duplicateActual, ...duplicateExpected])].sort();

  const missing = [];
  const mismatches = [];
  for (const [path, digest] of expected) {
    if (!actual.has(path)) {
      missing.push(path);
    } else if (actual.get(path) !== digest) {
      mismatches.push({ path, expected: digest, actual: actual.get(path) });
    }
  }
  const unexpected = [...actual.keys()].filter((path) => !expected.has(path)).sort();

  const allowExtra = options.allowExtra === true;
  const ok = expected.size > 0 && missing.length === 0 && mismatches.length === 0
    && duplicatePaths.length === 0
    && (allowExtra || unexpected.length === 0);

  const manifestHash = createHash('sha256')
    .update([...expected.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([path, digest]) => `${path}:${digest}`)
      .join('\n'), 'utf8')
    .digest('hex');

  return {
    ok,
    algorithm: 'sha256',
    checkedFiles: actual.size,
    expectedFiles: expected.size,
    missing,
    mismatches,
    unexpected,
    duplicatePaths,
    manifestHash,
    reason: ok
      ? '全部文件哈希与冻结清单一致'
      : duplicatePaths.length > 0
        ? `折叠后存在重复路径：${duplicatePaths.join('、')}`
        : expected.size === 0
          ? '冻结清单为空，不能视为通过'
          : '存在缺失、哈希不符或未登记文件',
  };
}

/** 冻结报告不通过时抛错，方便直接放在跑批入口。 */
export function assertFrozen(report) {
  if (!report || report.ok !== true) {
    throw new FreezeVerificationError(report ?? {
      ok: false,
      mismatches: [],
      missing: [],
      unexpected: [],
      reason: '缺少冻结报告',
    });
  }
  return report;
}

/* ------------------------------------------------------------------ *
 * 采样参数 diff
 * ------------------------------------------------------------------ */

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function flattenConfig(value, prefix = '', out = new Map()) {
  for (const [key, field] of Object.entries(value)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (isPlainObject(field)) {
      flattenConfig(field, path, out);
    } else {
      out.set(path, Array.isArray(field) ? structuredClone(field) : field);
    }
  }
  return out;
}

function valuesEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, index) => valuesEqual(item, b[index]));
  }
  return false;
}

const DANGEROUS_CONFIG_KEYS = Object.freeze(new Set(['__proto__', 'constructor', 'prototype']));

/**
 * 拒绝会把原型链 / 构造函数改写的字段名。
 *
 * `{ ...target }` 与 `merged[key] = value` 遇到 `__proto__` 时会改写结果对象的
 * 原型，导致 resolved 通过继承读到 `polluted=true`；`constructor` / `prototype`
 * 也是同一类原型污染入口。这里显式抛 E_INVALID_CONFIG，而不是悄悄丢字段。
 */
function assertSafeConfigKeys(value, path, seen) {
  if (!isPlainObject(value)) return;
  if (seen.has(value)) return;
  seen.add(value);
  for (const key of Object.keys(value)) {
    const childPath = path ? `${path}.${key}` : key;
    if (DANGEROUS_CONFIG_KEYS.has(key)) {
      throw new TaskLedgerError(
        `配置字段名 "${key}" 不安全（${childPath}），拒绝合并以避免原型污染`,
        'E_INVALID_CONFIG',
      );
    }
    assertSafeConfigKeys(value[key], childPath, seen);
  }
}

function mergeConfig(defaults, target) {
  if (!isPlainObject(defaults) || !isPlainObject(target)) return structuredClone(target);
  const merged = {};
  for (const [key, value] of Object.entries(defaults)) {
    merged[key] = isPlainObject(value) && isPlainObject(target[key])
      ? mergeConfig(value, target[key])
      : structuredClone(value);
  }
  for (const [key, value] of Object.entries(target)) {
    merged[key] = isPlainObject(value) && isPlainObject(defaults[key])
      ? mergeConfig(defaults[key], value)
      : structuredClone(value);
  }
  return merged;
}

function configSnapshotHash(snapshot) {
  return createHash('sha256').update(JSON.stringify(snapshot), 'utf8').digest('hex');
}

/**
 * 把「官方 runner 默认值」与「本次目标配置」逐字段 diff。
 *
 * - overrides：目标显式改掉的字段（最重要的显式覆盖快照）
 * - added：目标新增、默认值里没有的字段
 * - removed：默认值里存在、目标没有显式给出的字段（会静默沿用默认值，给出警告）
 * - unchanged：目标显式写成了与默认值相同（仍算显式）
 *
 * @returns {{ok:boolean, hasOverrides:boolean, overrides:Array, added:Array,
 *   removed:Array, unchanged:string[], snapshot:Array, resolved:object,
 *   snapshotHash:string, warnings:string[]}}
 */
export function diffSamplingConfig(runnerDefaults, targetConfig) {
  if (!isPlainObject(runnerDefaults)) {
    throw new TaskLedgerError('runnerDefaults 必须是普通对象', 'E_INVALID_CONFIG');
  }
  if (!isPlainObject(targetConfig)) {
    throw new TaskLedgerError('targetConfig 必须是普通对象', 'E_INVALID_CONFIG');
  }
  const seenConfigObjects = new WeakSet();
  assertSafeConfigKeys(runnerDefaults, 'runnerDefaults', seenConfigObjects);
  assertSafeConfigKeys(targetConfig, 'targetConfig', seenConfigObjects);

  const defaults = flattenConfig(runnerDefaults);
  const target = flattenConfig(targetConfig);
  const overrides = [];
  const added = [];
  const unchanged = [];

  for (const [path, value] of target) {
    if (!defaults.has(path)) {
      added.push({ path, value, explicit: true });
      continue;
    }
    const from = defaults.get(path);
    if (valuesEqual(from, value)) {
      unchanged.push(path);
    } else {
      overrides.push({ path, from, to: value, explicit: true });
    }
  }

  const removed = [...defaults.keys()]
    .filter((path) => !target.has(path))
    .sort()
    .map((path) => ({ path, from: defaults.get(path), explicit: false }));

  const snapshot = [];
  for (const [path, defaultValue] of defaults) {
    const present = target.has(path);
    const value = present ? target.get(path) : defaultValue;
    snapshot.push({
      path,
      value: structuredClone(value),
      source: present && !valuesEqual(defaultValue, value) ? 'override' : 'default',
      explicit: present,
    });
  }
  for (const item of added) {
    snapshot.push({
      path: item.path,
      value: structuredClone(item.value),
      source: 'added',
      explicit: true,
    });
  }
  snapshot.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const warnings = removed.length === 0
    ? []
    : removed.map((item) => `字段 "${item.path}" 未显式覆盖，将沿用 runner 默认值 ${JSON.stringify(item.from)}`);

  return {
    ok: true,
    hasOverrides: overrides.length > 0 || added.length > 0,
    overrides,
    added,
    removed,
    unchanged: unchanged.sort(),
    snapshot,
    resolved: mergeConfig(runnerDefaults, targetConfig),
    snapshotHash: configSnapshotHash(snapshot),
    warnings,
  };
}

/* ------------------------------------------------------------------ *
 * 台账
 * ------------------------------------------------------------------ */

function clone(value) {
  return structuredClone(value);
}

function isTerminal(task) {
  return TERMINAL_STATUSES.includes(task.status);
}

/**
 * 幂等任务台账。
 *
 * 调用方每次写入都带一个可选 `attempt`（解题尝试序号）。同一 attempt 重复上报
 * 会被视为重复投递并忽略，不会重复计分或重复累计失败次数。
 */
export class TaskLedger {
  constructor({
    maxRetries = 3,
    extraRetries = 0,
    baseBackoffMs = 2_000,
    maxBackoffMs = 30_000,
    judgeVersion = 'judge@v1',
    clock = () => Date.now(),
    schemaVersion = 1,
    scoreRange = { min: 0, max: 1 },
  } = {}) {
    if (!Number.isInteger(maxRetries) || maxRetries < 1) {
      throw new TaskLedgerError('maxRetries 必须是 >= 1 的整数', 'E_INVALID_OPTION');
    }
    if (!Number.isInteger(extraRetries) || extraRetries < 0) {
      throw new TaskLedgerError('extraRetries 必须是 >= 0 的整数', 'E_INVALID_OPTION');
    }
    if (!Number.isFinite(baseBackoffMs) || baseBackoffMs < 0 || !Number.isFinite(maxBackoffMs)) {
      throw new TaskLedgerError('退避参数必须是合法数字', 'E_INVALID_OPTION');
    }
    this.maxRetries = maxRetries;
    this.extraRetries = extraRetries;
    this.scoreRange = normalizeScoreRange(scoreRange);
    this.baseBackoffMs = baseBackoffMs;
    this.maxBackoffMs = Math.max(baseBackoffMs, maxBackoffMs);
    this.judgeVersion = judgeVersion;
    this.clock = clock;
    this.schemaVersion = schemaVersion;
    this.tasks = new Map();
    this.events = [];
    this.createdAt = this._now();
    this.updatedAt = this.createdAt;
  }

  _now() {
    const value = Number(this.clock());
    return Number.isFinite(value) ? value : Date.now();
  }

  _event(type, payload) {
    this.events.push({ type, at: this._now(), ...payload });
  }

  _get(taskId) {
    const task = this.tasks.get(taskId);
    if (!task) {
      throw new TaskLedgerError(`未知 task_id：${taskId}`, 'E_UNKNOWN_TASK');
    }
    return task;
  }

  _view(taskId) {
    return clone(this._get(taskId));
  }

  _markUpdated(task, at) {
    task.updatedAt = at;
    this.updatedAt = at;
  }

  _infraFailureCount(task) {
    return task.attempts.filter((attempt) => attempt.kind === 'infra').length;
  }

  _retryBudget(task) {
    return Number.isInteger(task.manualRetryBudget) && task.manualRetryBudget >= 1
      ? task.manualRetryBudget
      : this.maxRetries;
  }

  _cycleInfraCount(task) {
    const baseline = Number.isInteger(task.infraFailureBaseline) && task.infraFailureBaseline >= 0
      ? task.infraFailureBaseline
      : 0;
    return this._infraFailureCount(task) - baseline;
  }

  /**
   * 统一校验写入时间：显式 at 必须不早于任务已记录的 startedAt / updatedAt，
   * 防止时间倒流污染耗时统计、看门狗 age 与事件时间线。
   */
  _resolveWriteAt(task, at) {
    let atMs;
    if (at === undefined) {
      atMs = this._now();
    } else if (!Number.isFinite(at) || at < 0) {
      throw new TaskLedgerError(
        `写入时间必须是有限、非负的毫秒时间戳，收到：${String(at)}`,
        'E_INVALID_TIMESTAMP',
      );
    } else {
      atMs = at;
    }
    const startedAt = Number.isFinite(task.startedAt) ? task.startedAt : null;
    const updatedAt = Number.isFinite(task.updatedAt) ? task.updatedAt : null;
    const floor = Math.max(startedAt ?? -Infinity, updatedAt ?? -Infinity);
    if (atMs < floor) {
      throw new TaskLedgerError(
        `写入时间 ${atMs} 早于任务 ${task.task_id} 的已记录时间 ${floor}（startedAt=${String(startedAt)}，updatedAt=${String(updatedAt)}）`,
        'E_TIMESTAMP_REGRESSION',
      );
    }
    return atMs;
  }

  /** 有限数字 + 可选范围；越界与 NaN/Infinity 都抛 E_INVALID_SCORE。 */
  _assertScore(score) {
    if (!Number.isFinite(score)) {
      throw new TaskLedgerError(`score 必须是有限数字：${String(score)}`, 'E_INVALID_SCORE');
    }
    const range = this.scoreRange;
    if (range && (score < range.min || score > range.max)) {
      throw new TaskLedgerError(
        `score ${score} 超出允许范围 [${range.min}, ${range.max}]`,
        'E_INVALID_SCORE',
      );
    }
  }

  _backoffFor(attemptNo) {
    return Math.min(this.baseBackoffMs * 2 ** Math.max(0, attemptNo - 1), this.maxBackoffMs);
  }

  openTask({ suite, itemId, round }) {
    const taskId = makeTaskId(suite, itemId, round);
    if (this.tasks.has(taskId)) return clone(this.tasks.get(taskId));

    const at = this._now();
    const task = {
      task_id: taskId,
      suite,
      itemId,
      round,
      status: STATUS.QUEUED,
      score: null,
      rawOutput: null,
      judgeVersion: null,
      attempts: [],
      judgeAttempts: [],
      attemptStarted: null,
      startedAt: null,
      /** 当前放行周期的开跑时间；人工重开时清空，由下一次 startTask 重新写入。 */
      cycleStartedAt: null,
      scoredAt: null,
      lastError: null,
      lastErrorCode: null,
      formatErrorReason: null,
      manualReviewReason: null,
      manualReviewApprovedBy: null,
      manualReviewApprovedAt: null,
      /** 当前放行周期的 infra 失败计数基线（人工重开时重置）。 */
      infraFailureBaseline: 0,
      /** 当前放行周期允许的 infra 失败次数；null 表示沿用 maxRetries。 */
      manualRetryBudget: null,
      /** 人工放行过几次。 */
      infraRetryCycles: 0,
      /** 当前放行周期的进度说明（本轮 / 历史累计分开写）。 */
      retryCycleNote: null,
      createdAt: at,
      updatedAt: at,
    };
    this.tasks.set(taskId, task);
    this.updatedAt = at;
    this._event('task_opened', { task_id: taskId });
    return clone(task);
  }

  /** 排队 -> 运行中（或基础设施退避后的下一次开跑）。 */
  startTask(taskId, { attempt, at } = {}) {
    const task = this._get(taskId);
    if (isTerminal(task)) {
      return { task: clone(task), applied: false, reason: 'terminal_state' };
    }
    if (task.status === STATUS.JUDGE_PENDING) {
      throw new TaskLedgerError('judge_pending 只能补判，不能重新解题', 'E_JUDGE_ONLY');
    }
    const atMs = this._resolveWriteAt(task, at);
    const attemptNo = Number.isInteger(attempt) && attempt > 0
      ? attempt
      : this.nextAttemptNumber(taskId);
    task.status = STATUS.RUNNING;
    task.attemptStarted = attemptNo;
    /* 首次开跑时间保留供审计；每个放行周期单独用 cycleStartedAt 重新计时。 */
    task.startedAt ??= atMs;
    if (!Number.isFinite(task.cycleStartedAt)) task.cycleStartedAt = atMs;
    this._markUpdated(task, atMs);
    this._event('task_started', { task_id: taskId, attempt: attemptNo, at: atMs });
    return { task: clone(task), applied: true, attempt: attemptNo };
  }

  nextAttemptNumber(taskId) {
    return this._get(taskId).attempts.length + 1;
  }

  _prepareAttempt(task, { attempt, at }) {
    if (isTerminal(task)) {
      return { ok: false, reason: 'terminal_state', task: clone(task) };
    }
    const attemptNo = Number.isInteger(attempt) && attempt > 0
      ? attempt
      : task.attempts.length + 1;
    if (task.attempts.some((entry) => entry.attempt === attemptNo)) {
      this._event('attempt_duplicate_ignored', { task_id: task.task_id, attempt: attemptNo, at });
      return { ok: false, reason: 'duplicate_attempt', task: clone(task) };
    }
    return { ok: true, attemptNo };
  }

  /** 正常完成判分 -> scored（0 分也是合法分数）。 */
  recordScored(taskId, { score, rawOutput, judgeVersion, attempt, at } = {}) {
    const task = this._get(taskId);
    if (task.status === STATUS.JUDGE_PENDING) {
      throw new TaskLedgerError(
        '任务处于 judge_pending，只能调用 resolveJudge() 增量补判',
        'E_JUDGE_PENDING',
      );
    }
    this._assertScore(score);
    const atMs = this._resolveWriteAt(task, at);
    const prepared = this._prepareAttempt(task, { attempt, at: atMs });
    if (!prepared.ok) {
      return { task: prepared.task, applied: false, reason: prepared.reason };
    }

    const version = judgeVersion ?? this.judgeVersion;
    task.attempts.push({
      attempt: prepared.attemptNo,
      kind: 'scored',
      at: atMs,
      score,
      judgeVersion: version,
      error: null,
      errorCode: null,
    });
    task.status = STATUS.SCORED;
    task.score = score;
    if (typeof rawOutput === 'string') task.rawOutput = rawOutput;
    task.judgeVersion = version;
    task.scoredAt = atMs;
    task.lastError = null;
    task.lastErrorCode = null;
    task.manualReviewReason = null;
    task.retryCycleNote = null;
    this._markUpdated(task, atMs);
    this._event('task_scored', {
      task_id: taskId,
      attempt: prepared.attemptNo,
      score,
      judgeVersion: version,
      at: atMs,
    });
    return { task: clone(task), applied: true, attempt: prepared.attemptNo };
  }

  /**
   * 模型正常完成推理，但输出格式不合规、无法提取答案。
   * 有效槽位，直接记 0 分，绝不自动重跑，也不消耗新的解题尝试。
   */
  recordFormatError(taskId, { reason, rawOutput, attempt, at } = {}) {
    const task = this._get(taskId);
    if (isTerminal(task)) {
      return { task: clone(task), applied: false, reason: 'terminal_state' };
    }
    if (task.status === STATUS.JUDGE_PENDING) {
      throw new TaskLedgerError('judge_pending 不能改判为格式错', 'E_JUDGE_PENDING');
    }
    const atMs = this._resolveWriteAt(task, at);
    const prepared = this._prepareAttempt(task, { attempt, at: atMs });
    if (!prepared.ok) {
      return { task: prepared.task, applied: false, reason: prepared.reason };
    }

    const message = reason || '模型输出无法按约定格式提取答案';
    task.attempts.push({
      attempt: prepared.attemptNo,
      kind: 'format_error',
      at: atMs,
      score: 0,
      judgeVersion: null,
      error: message,
      errorCode: 'FORMAT_EXTRACT_FAILED',
      autoRetry: false,
    });
    task.status = STATUS.FORMAT_ERROR_ZERO;
    task.score = 0;
    if (typeof rawOutput === 'string') task.rawOutput = rawOutput;
    task.formatErrorReason = message;
    task.lastError = message;
    task.lastErrorCode = 'FORMAT_EXTRACT_FAILED';
    task.manualReviewReason = null;
    task.retryCycleNote = null;
    task.scoredAt = atMs;
    this._markUpdated(task, atMs);
    this._event('task_format_error_zero', {
      task_id: taskId,
      attempt: prepared.attemptNo,
      at: atMs,
    });
    return { task: clone(task), applied: true, attempt: prepared.attemptNo };
  }

  /**
   * 判分服务/解析失败：保留原模型答案，记 pending、不记 0 分。
   * 若任务已经 pending，再次上报视为「一次补判失败」，只追加 judgeAttempts，
   * 不会产生新的解题尝试。
   */
  recordJudgePending(taskId, {
    error, errorCode = 'JUDGE_UNAVAILABLE', rawOutput, attempt, at,
  } = {}) {
    const task = this._get(taskId);
    const atMs = this._resolveWriteAt(task, at);
    const message = error || '判分服务不可用或判分结果无法解析';

    if (task.status === STATUS.JUDGE_PENDING) {
      task.judgeAttempts.push({
        attempt: task.judgeAttempts.length + 1,
        at: atMs,
        error: message,
        errorCode,
      });
      this._markUpdated(task, atMs);
      this._event('judge_retry_failed', {
        task_id: taskId,
        judgeAttempt: task.judgeAttempts.length,
        at: atMs,
      });
      return { task: clone(task), applied: true, judgeRetry: true };
    }

    if (isTerminal(task)) {
      return { task: clone(task), applied: false, reason: 'terminal_state' };
    }
    if (task.status === STATUS.INFRA_FAILED) {
      throw new TaskLedgerError('infra_failed 任务不应写 judge_pending', 'E_INVALID_TRANSITION');
    }
    const prepared = this._prepareAttempt(task, { attempt, at: atMs });
    if (!prepared.ok) {
      return { task: prepared.task, applied: false, reason: prepared.reason };
    }

    task.attempts.push({
      attempt: prepared.attemptNo,
      kind: 'judge_pending',
      at: atMs,
      score: null,
      judgeVersion: null,
      error: message,
      errorCode,
    });
    task.judgeAttempts.push({
      attempt: 1,
      at: atMs,
      error: message,
      errorCode,
    });
    task.status = STATUS.JUDGE_PENDING;
    task.score = null; // 绝不记 0 分
    if (typeof rawOutput === 'string') task.rawOutput = rawOutput;
    task.lastError = message;
    task.lastErrorCode = errorCode;
    this._markUpdated(task, atMs);
    this._event('task_judge_pending', {
      task_id: taskId,
      attempt: prepared.attemptNo,
      at: atMs,
    });
    return { task: clone(task), applied: true, attempt: prepared.attemptNo };
  }

  /** 仅对 judge_pending 增量补判；保留原模型答案，不新增解题尝试。 */
  resolveJudge(taskId, { score, judgeVersion, at } = {}) {
    const task = this._get(taskId);
    if (task.status !== STATUS.JUDGE_PENDING) {
      throw new TaskLedgerError(
        `只有 judge_pending 可以补判，当前状态：${task.status}`,
        'E_INVALID_TRANSITION',
      );
    }
    this._assertScore(score);
    const atMs = this._resolveWriteAt(task, at);
    const version = judgeVersion ?? this.judgeVersion;
    task.judgeAttempts.push({
      attempt: task.judgeAttempts.length + 1,
      at: atMs,
      error: null,
      errorCode: null,
      score,
      judgeVersion: version,
    });
    task.status = STATUS.SCORED;
    task.score = score;
    task.judgeVersion = version;
    task.scoredAt = atMs;
    task.lastError = null;
    task.lastErrorCode = null;
    task.manualReviewReason = null;
    task.retryCycleNote = null;
    this._markUpdated(task, atMs);
    this._event('judge_resolved', { task_id: taskId, score, judgeVersion: version, at: atMs });
    return { task: clone(task), applied: true };
  }

  /**
   * 基础设施失败：无效槽位，不记 0 分。
   * 达到 maxRetries 或 retryable=false 时转 manual_review，等待人处理。
   */
  recordInfraFailure(taskId, {
    error, errorCode = 'INFRA_ERROR', retryable = true, attempt, at,
  } = {}) {
    const task = this._get(taskId);
    if (isTerminal(task)) {
      return { task: clone(task), applied: false, reason: 'terminal_state' };
    }
    if (task.status === STATUS.JUDGE_PENDING) {
      throw new TaskLedgerError(
        'judge_pending 的模型答案已保留，只能补判，不能当作基础设施失败重跑',
        'E_JUDGE_PENDING',
      );
    }
    const atMs = this._resolveWriteAt(task, at);
    const prepared = this._prepareAttempt(task, { attempt, at: atMs });
    if (!prepared.ok) {
      return { task: prepared.task, applied: false, reason: prepared.reason };
    }

    const message = error || '基础设施异常';
    /* 只按当前放行周期计数：人工重开后历史失败不再立刻触发升级。 */
    const totalInfra = this._infraFailureCount(task) + 1;
    const baseline = Number.isInteger(task.infraFailureBaseline) && task.infraFailureBaseline >= 0
      ? task.infraFailureBaseline
      : 0;
    const cycleInfra = totalInfra - baseline;
    const budget = this._retryBudget(task);
    const willEscalate = retryable !== true || cycleInfra >= budget;
    const backoffMs = retryable === true && !willEscalate ? this._backoffFor(cycleInfra) : null;

    task.attempts.push({
      attempt: prepared.attemptNo,
      kind: 'infra',
      at: atMs,
      score: null,
      judgeVersion: null,
      error: message,
      errorCode,
      retryable: retryable === true,
      backoffMs,
    });
    task.status = willEscalate ? STATUS.MANUAL_REVIEW : STATUS.INFRA_FAILED;
    task.score = null; // 绝不记 0 分
    task.lastError = message;
    task.lastErrorCode = errorCode;
    const inManualCycle = baseline > 0 || (task.infraRetryCycles ?? 0) > 0;
    if (inManualCycle) {
      task.retryCycleNote = retryable !== true
        ? `本轮 ${cycleInfra}/${budget} 次失败（不可重试；历史累计 ${totalInfra} 次）`
        : `本轮 ${cycleInfra}/${budget} 次失败（历史累计 ${totalInfra} 次）${willEscalate ? '，已转人工复核' : '，仍在自动退避重试'}`;
    }
    if (willEscalate) {
      task.manualReviewReason = retryable !== true
        ? `不可重试的基础设施错误（本轮 ${cycleInfra} 次，历史累计 ${totalInfra} 次）`
        : baseline > 0
          ? `本轮（人工放行后）基础设施失败达到上限 ${budget} 次（本轮 ${cycleInfra} 次，历史累计 ${totalInfra} 次）`
          : `基础设施失败达到上限 ${budget} 次（累计 ${totalInfra} 次）`;
    } else if (inManualCycle) {
      /* 放行后的周期内尚未超限：reason 只写本轮进度，避免把历史 3 次误报成当前又满了。 */
      task.manualReviewReason = `本轮（人工放行后）基础设施失败 ${cycleInfra}/${budget} 次（历史累计 ${totalInfra} 次），仍在自动退避重试`;
    }
    this._markUpdated(task, atMs);
    this._event(willEscalate ? 'task_manual_review' : 'task_infra_failed', {
      task_id: taskId,
      attempt: prepared.attemptNo,
      errorCode,
      at: atMs,
    });
    return {
      task: clone(task),
      applied: true,
      attempt: prepared.attemptNo,
      retry: {
        allowed: !willEscalate,
        delayMs: backoffMs,
        manualReviewRequired: willEscalate,
      },
    };
  }

  /**
   * 人工闸门：确认基础设施修复后，显式批准 manual_review 任务再跑一次。
   * 必须提供 approvedBy 与 reason；自动化流程没有调用它的理由。
   */
  reopenForManualRetry(taskId, { approvedBy, reason, at } = {}) {
    const task = this._get(taskId);
    if (task.status !== STATUS.MANUAL_REVIEW) {
      throw new TaskLedgerError(
        `只有 manual_review 可以人工重开，当前状态：${task.status}`,
        'E_INVALID_TRANSITION',
      );
    }
    if (typeof approvedBy !== 'string' || approvedBy.trim() === '') {
      throw new TaskLedgerError('人工重开必须记录 approvedBy', 'E_APPROVAL_REQUIRED');
    }
    if (typeof reason !== 'string' || reason.trim() === '') {
      throw new TaskLedgerError('人工重开必须记录 reason', 'E_APPROVAL_REQUIRED');
    }
    const atMs = this._resolveWriteAt(task, at);
    /* 记录放行基线：历史 3 次失败不再立刻算作本轮超限，人工重开重新获得预算。 */
    const priorInfra = this._infraFailureCount(task);
    const previousBudget = this._retryBudget(task);
    const nextBudget = this.extraRetries > 0 ? this.extraRetries : this.maxRetries;
    task.infraFailureBaseline = priorInfra;
    task.manualRetryBudget = nextBudget;
    task.infraRetryCycles = (task.infraRetryCycles ?? 0) + 1;
    task.status = STATUS.QUEUED;
    /* 新周期从下一次 startTask 重新计时；首次 startedAt 保留审计。 */
    task.cycleStartedAt = null;
    task.manualReviewApprovedBy = approvedBy;
    task.manualReviewApprovedAt = atMs;
    task.retryCycleNote = `人工放行后新周期 0/${nextBudget} 次（历史累计 ${priorInfra} 次）`;
    /* 历史触发原因只保留事实，不再把旧周期的「达到上限」当成当前状态。 */
    task.manualReviewReason = `人工复核已放行：此前基础设施失败累计 ${priorInfra} 次（上一轮预算 ${previousBudget} 次）；人工批准：${reason}。自本轮起重新计数 0/${nextBudget} 次。`;
    task.lastError = null;
    task.lastErrorCode = null;
    this._markUpdated(task, atMs);
    this._event('manual_review_reopened', {
      task_id: taskId,
      approvedBy,
      reason,
      infraFailureBaseline: priorInfra,
      manualRetryBudget: task.manualRetryBudget,
      at: atMs,
    });
    return { task: clone(task), applied: true, nextAttempt: this.nextAttemptNumber(taskId) };
  }

  /**
   * 自动重试判定。格式错永远拒绝；judge_pending 永远拒绝；
   * 基础设施失败只有在上限内且可重试时允许，退避时间由台账给出。
   */
  shouldAutoRetry(taskIdOrTask) {
    const task = typeof taskIdOrTask === 'string' ? this._get(taskIdOrTask) : taskIdOrTask;
    if (!task) {
      throw new TaskLedgerError('shouldAutoRetry 需要 task 或 task_id', 'E_INVALID_ARGUMENT');
    }
    if (task.status === STATUS.FORMAT_ERROR_ZERO) {
      return {
        allowed: false,
        reason: 'FORMAT_ERROR_IS_VALID_SLOT',
        message: '格式错是有效槽位，已记 0 分；自动重跑会掩盖模型不守格式的缺陷',
      };
    }
    if (task.status === STATUS.JUDGE_PENDING) {
      return {
        allowed: false,
        reason: 'JUDGE_PENDING_MUST_NOT_RERUN',
        message: '模型答案已保留，只能增量补判，不能重新解题',
      };
    }
    if (task.status === STATUS.INFRA_FAILED) {
      const cycleCount = this._cycleInfraCount(task);
      const budget = this._retryBudget(task);
      const last = [...task.attempts].reverse().find((attempt) => attempt.kind === 'infra');
      const allowed = cycleCount < budget && last?.retryable === true;
      return {
        allowed,
        reason: allowed ? 'INFRA_RETRY_ALLOWED' : 'INFRA_RETRY_EXHAUSTED',
        attempt: task.attempts.length + 1,
        delayMs: allowed ? last?.backoffMs ?? this._backoffFor(cycleCount + 1) : null,
        cycleFailures: cycleCount,
        retryBudget: budget,
        message: allowed ? '按退避时间重试基础设施失败（无效槽位）' : '已转人工复核',
      };
    }
    return {
      allowed: false,
      reason: 'STATUS_NOT_RETRYABLE',
      message: `当前状态 ${task.status} 不需要也不允许自动重试`,
    };
  }

  retryQueue() {
    return [...this.tasks.values()]
      .filter((task) => task.status === STATUS.INFRA_FAILED)
      .map((task) => ({ task: clone(task), retry: this.shouldAutoRetry(task) }))
      .filter((entry) => entry.retry.allowed)
      .sort((a, b) => (a.task.task_id < b.task.task_id ? -1 : 1));
  }

  pendingJudgeTasks() {
    return [...this.tasks.values()]
      .filter((task) => task.status === STATUS.JUDGE_PENDING)
      .map((task) => clone(task))
      .sort((a, b) => (a.task_id < b.task_id ? -1 : 1));
  }

  summary() {
    const byStatus = Object.fromEntries(ALL_STATUSES.map((status) => [status, 0]));
    let scoreSum = 0;
    let validSlots = 0;
    for (const task of this.tasks.values()) {
      byStatus[task.status] = (byStatus[task.status] ?? 0) + 1;
      if (task.status === STATUS.SCORED) {
        scoreSum += task.score;
        validSlots += 1;
      } else if (task.status === STATUS.FORMAT_ERROR_ZERO) {
        validSlots += 1;
      }
    }
    return {
      total: this.tasks.size,
      byStatus,
      validSlots,
      meanOfValidSlots: validSlots > 0 ? scoreSum / validSlots : null,
      formatErrorRatio: validSlots > 0 ? byStatus[STATUS.FORMAT_ERROR_ZERO] / validSlots : 0,
      unresolved: (byStatus[STATUS.INFRA_FAILED] ?? 0)
        + (byStatus[STATUS.MANUAL_REVIEW] ?? 0)
        + (byStatus[STATUS.JUDGE_PENDING] ?? 0)
        + (byStatus[STATUS.QUEUED] ?? 0)
        + (byStatus[STATUS.RUNNING] ?? 0),
    };
  }

  toJSON() {
    const tasks = [...this.tasks.values()]
      .map((task) => clone(task))
      .sort((a, b) => (a.task_id < b.task_id ? -1 : a.task_id > b.task_id ? 1 : 0));
    return {
      schemaVersion: this.schemaVersion,
      maxRetries: this.maxRetries,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
      tasks,
      events: clone(this.events),
    };
  }
}

export function isTerminalStatus(status) {
  return TERMINAL_STATUSES.includes(status);
}

export function isBlockingStatus(status) {
  return BLOCKING_STATUSES.includes(status);
}
