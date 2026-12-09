/**
 * eval-watchtower · qcAuditor.mjs
 *
 * 完整性 QC 与可复算 avg@k 汇总。
 *
 * 硬规则：
 *   - 缺题、重题、范围外任务、未解决的 infra_failed / manual_review /
 *     judge_pending、未跑完的任务，全部硬拦截，不出平均分；
 *   - format_error_zero 是合法有效槽位，固定 0 分参与均值；
 *   - 汇总公式：先算每轮 S_k，再 avg@k = mean(S1..Sk)。
 *
 * 零外部依赖。
 */

import { STATUS } from './ledger.mjs';

export class QCBlockedError extends Error {
  constructor(blockers) {
    const first = blockers?.[0];
    super(first
      ? `QC 未通过，拒绝发布成绩：${first.message}（另有 ${Math.max(0, blockers.length - 1)} 类阻断）`
      : 'QC 未通过，拒绝发布成绩');
    this.name = 'QCBlockedError';
    this.code = 'E_QC_BLOCKED';
    this.blockers = blockers ?? [];
  }
}

function clone(value) {
  return structuredClone(value);
}

function extractTasks(ledgerState) {
  if (Array.isArray(ledgerState)) return clone(ledgerState);
  if (ledgerState && Array.isArray(ledgerState.tasks)) return clone(ledgerState.tasks);
  if (ledgerState && ledgerState.tasks instanceof Map) {
    return clone([...ledgerState.tasks.values()]);
  }
  throw new TypeError('ledgerState 必须是任务数组或 { tasks: [...] }');
}

function normalizeSuites(expectedSuiteSpec) {
  if (expectedSuiteSpec === null || typeof expectedSuiteSpec !== 'object') {
    throw new TypeError('expectedSuiteSpec 必须是 { suites: [...] } 或 suite 数组');
  }
  const defaultRounds = Number.isInteger(expectedSuiteSpec.rounds)
    ? expectedSuiteSpec.rounds
    : null;
  const rawSuites = Array.isArray(expectedSuiteSpec)
    ? expectedSuiteSpec
    : expectedSuiteSpec.suites;

  if (!Array.isArray(rawSuites)) {
    throw new TypeError('expectedSuiteSpec.suites 必须是数组');
  }

  return rawSuites.map((raw) => {
    if (!raw || typeof raw.suite !== 'string' || raw.suite === '') {
      throw new TypeError('每个 suite 需要非空字符串 suite');
    }
    if (!Array.isArray(raw.itemIds) || raw.itemIds.some((id) => typeof id !== 'string' || id === '')) {
      throw new TypeError(`suite ${raw.suite} 需要非空 itemIds 字符串数组`);
    }
    const rounds = Number.isInteger(raw.rounds) ? raw.rounds : defaultRounds;
    if (!Number.isInteger(rounds) || rounds < 1) {
      throw new TypeError(`suite ${raw.suite} 需要 >= 1 的整数 rounds`);
    }
    /*
     * 不做静默去重：重复题号原样保留并单独记录，由 auditCompleteness 硬拦截。
     * uniqueItemIds 只用于生成期望矩阵，避免重复主键把「重复」伪装成正常题目。
     */
    const itemIds = [...raw.itemIds];
    const seen = new Set();
    const duplicateItemIds = [];
    for (const itemId of itemIds) {
      if (seen.has(itemId)) duplicateItemIds.push(itemId);
      else seen.add(itemId);
    }
    return {
      suite: raw.suite,
      itemIds,
      uniqueItemIds: [...seen],
      duplicateItemIds,
      rounds,
    };
  });
}

function makeExpectedList(suites) {
  const expected = [];
  for (const suite of suites) {
    for (const itemId of suite.uniqueItemIds ?? suite.itemIds) {
      for (let round = 1; round <= suite.rounds; round += 1) {
        expected.push({
          suite: suite.suite,
          itemId,
          round,
          task_id: `${suite.suite}__${itemId}__round_${round}`,
        });
      }
    }
  }
  return expected;
}

function buildBlocker(code, message, taskIds = []) {
  return {
    code,
    severity: 'blocker',
    message,
    count: taskIds.length,
    task_ids: taskIds.slice(0, 50),
  };
}

/**
 * 分值范围：默认 [0,1]；显式传 null 关闭范围限制。
 * 只接受有限数字边界，且 min <= max。
 */
function normalizeScoreRange(value) {
  if (value === null) return null;
  if (value === undefined) return { min: 0, max: 1 };
  let min;
  let max;
  if (Array.isArray(value)) {
    if (value.length !== 2) {
      throw new TypeError('options.scoreRange 数组必须是 [min, max]');
    }
    [min, max] = value;
  } else if (typeof value === 'object') {
    min = value.min ?? 0;
    max = value.max ?? 1;
  } else {
    throw new TypeError('options.scoreRange 必须是 { min, max }、[min, max] 或 null');
  }
  if (!Number.isFinite(min) || !Number.isFinite(max) || min > max) {
    throw new TypeError('options.scoreRange 需要有限数字 min/max，且 min <= max');
  }
  return { min, max };
}

/**
 * 完整性矩阵校验。
 *
 * @param {object|Array} ledgerState 台账快照
 * @param {object|Array} expectedSuiteSpec { suites: [{suite,itemIds,rounds}], rounds? }
 * @param {{allowUnexpectedTasks?: boolean, allowEmptySuites?: boolean,
 *   includeTaskDetail?: boolean, scoreRange?: {min:number,max:number}|null}} [options]
 *   scoreRange 默认 [0,1]，null 关闭；allowEmptySuites 默认 false，显式 true 才放行空 suite
 */
export function auditCompleteness(ledgerState, expectedSuiteSpec, options = {}) {
  const tasks = extractTasks(ledgerState);
  const suites = normalizeSuites(expectedSuiteSpec);
  const scoreRange = normalizeScoreRange(options.scoreRange);
  const allowEmptySuites = options.allowEmptySuites === true;
  const expected = makeExpectedList(suites);
  const expectedIds = new Set(expected.map((item) => item.task_id));

  const blockers = [];
  const warnings = [];

  if (expected.length === 0) {
    blockers.push(buildBlocker('EMPTY_EXPECTED_SPEC', '期望矩阵为空，无法判断跑批是否完整'));
  }

  for (const suite of suites) {
    if (suite.itemIds.length === 0) {
      const blocker = buildBlocker(
        'EMPTY_SUITE_ITEMS',
        `suite ${suite.suite} 的 itemIds 为空数组（即使其他 suite 正常也要拦截，不能静默少掉一整个 suite）`,
        [suite.suite],
      );
      if (allowEmptySuites) {
        warnings.push({ ...blocker, severity: 'warning', code: 'EMPTY_SUITE_ITEMS_ALLOWED' });
      } else {
        blockers.push(blocker);
      }
    }
    if (suite.duplicateItemIds.length > 0) {
      blockers.push(buildBlocker(
        'DUPLICATE_EXPECTED_TASK',
        `suite ${suite.suite} 内出现 ${suite.duplicateItemIds.length} 个重复题号，已拒绝静默去重`,
        suite.duplicateItemIds,
      ));
    }
  }

  if (expectedIds.size !== expected.length) {
    blockers.push(buildBlocker(
      'DUPLICATE_EXPECTED_TASK',
      '期望矩阵中存在重复的任务主键（同一 suite/item/round 被列了多次）',
      expected
        .map((item) => item.task_id)
        .filter((id, index, all) => all.indexOf(id) !== index),
    ));
  }

  /* 台账侧重复 task_id */
  const occurrences = new Map();
  for (const task of tasks) {
    const id = task?.task_id;
    if (typeof id !== 'string' || id === '') {
      blockers.push(buildBlocker('INVALID_TASK_RECORD', '台账中存在缺少 task_id 的任务记录'));
      continue;
    }
    if (!occurrences.has(id)) occurrences.set(id, []);
    occurrences.get(id).push(task);
  }
  const duplicateIds = [...occurrences.entries()]
    .filter(([, entries]) => entries.length > 1)
    .map(([id]) => id)
    .sort();
  if (duplicateIds.length > 0) {
    blockers.push(buildBlocker(
      'DUPLICATE_TASK_ID',
      `台账中出现 ${duplicateIds.length} 个重复 task_id；并行落盘或续跑覆盖会破坏幂等`,
      duplicateIds,
    ));
  }

  const byId = new Map();
  for (const [id, entries] of occurrences) byId.set(id, entries[0]);

  const missing = expected.filter((item) => !byId.has(item.task_id)).map((item) => item.task_id);
  if (missing.length > 0) {
    blockers.push(buildBlocker(
      'MISSING_TASKS',
      `缺少 ${missing.length} 个期望任务（items × rounds 不完整）`,
      missing,
    ));
  }

  const unexpected = [...byId.keys()].filter((id) => !expectedIds.has(id)).sort();
  if (unexpected.length > 0) {
    const blocker = buildBlocker(
      'UNEXPECTED_TASK',
      `台账中有 ${unexpected.length} 个任务不在冻结矩阵内（范围漂移或串批）`,
      unexpected,
    );
    if (options.allowUnexpectedTasks === true) {
      warnings.push({ ...blocker, severity: 'warning', code: 'UNEXPECTED_TASK_ALLOWED' });
    } else {
      blockers.push(blocker);
    }
  }

  /* 逐任务状态检查；format_error_zero 是合法有效槽位 */
  const unresolved = new Map();
  const addUnresolved = (code, message, taskId) => {
    if (!unresolved.has(code)) unresolved.set(code, { message, ids: [] });
    unresolved.get(code).ids.push(taskId);
  };

  let scoredCount = 0;
  let formatZeroCount = 0;
  let validSlots = 0;
  let totalScore = 0;

  for (const item of expected) {
    const task = byId.get(item.task_id);
    if (!task) continue; // 已在 MISSING_TASKS 统计
    switch (task.status) {
      case STATUS.SCORED:
        if (!Number.isFinite(task.score)) {
          addUnresolved('INVALID_SCORE', '已判分任务缺少有限数值的 score', item.task_id);
        } else if (scoreRange && (task.score < scoreRange.min || task.score > scoreRange.max)) {
          addUnresolved(
            'OUT_OF_RANGE_SCORE',
            `已判分任务的 score 超出允许范围 [${scoreRange.min}, ${scoreRange.max}]`,
            item.task_id,
          );
        } else {
          scoredCount += 1;
          validSlots += 1;
          totalScore += task.score;
        }
        break;
      case STATUS.FORMAT_ERROR_ZERO:
        // 合法有效槽位：模型完成推理但格式不合规，固定 0 分
        formatZeroCount += 1;
        validSlots += 1;
        break;
      case STATUS.INFRA_FAILED:
        addUnresolved('UNRESOLVED_INFRA_FAILED', '存在未解决的 infra_failed（无效槽位，不能出分）', item.task_id);
        break;
      case STATUS.MANUAL_REVIEW:
        addUnresolved('UNRESOLVED_MANUAL_REVIEW', '存在未通过人工复核的 manual_review', item.task_id);
        break;
      case STATUS.JUDGE_PENDING:
        addUnresolved('UNRESOLVED_JUDGE_PENDING', '存在未补判的 judge_pending（答案已保留，不能记 0 分）', item.task_id);
        break;
      case STATUS.QUEUED:
      case STATUS.RUNNING:
        addUnresolved('UNFINISHED_TASK', '存在尚未跑完的任务', item.task_id);
        break;
      default:
        addUnresolved('INVALID_TASK_STATUS', `存在未知任务状态：${String(task.status)}`, item.task_id);
    }
  }

  for (const [code, group] of unresolved) {
    blockers.push(buildBlocker(code, `${group.message}（${group.ids.length} 个）`, group.ids));
  }

  const totals = {
    ledgerTasks: tasks.length,
    expectedTasks: expected.length,
    presentExpectedTasks: expected.length - missing.length,
    missing: missing.length,
    duplicates: duplicateIds.length,
    unexpected: unexpected.length,
    validSlots,
    scored: scoredCount,
    formatErrorZero: formatZeroCount,
    scoreRange: scoreRange ? { ...scoreRange } : null,
  };

  if (blockers.length > 0) {
    return {
      ok: false,
      canPublish: false,
      blocked: true,
      blockers,
      warnings,
      totals,
      rounds: [],
      roundMeans: [],
      avgAtK: null,
      formula: 'avg@k = mean(S1..Sk)，Sk = 第 k 轮全部有效槽位的均值',
      message: `共 ${blockers.length} 类阻断，已硬拦截，不输出平均分`,
    };
  }

  /* 完整性通过：先算每轮 S_k，再求 avg@k */
  const roundNumbers = [...new Set(expected.map((item) => item.round))].sort((a, b) => a - b);
  const rounds = [];
  for (const round of roundNumbers) {
    const slots = expected.filter((item) => item.round === round);
    let sum = 0;
    const taskScores = [];
    for (const item of slots) {
      const task = byId.get(item.task_id);
      const score = task.status === STATUS.SCORED ? task.score : 0;
      sum += score;
      taskScores.push({
        task_id: item.task_id,
        suite: item.suite,
        itemId: item.itemId,
        status: task.status,
        score,
      });
    }
    const sK = slots.length > 0 ? sum / slots.length : 0;
    rounds.push({
      round,
      slots: slots.length,
      sum,
      sK,
      taskScores: options.includeTaskDetail === false ? undefined : taskScores,
    });
  }

  const roundMeans = rounds.map((round) => round.sK);
  const avgAtK = roundMeans.length > 0
    ? roundMeans.reduce((total, value) => total + value, 0) / roundMeans.length
    : null;
  const avgFromAllSlots = validSlots > 0 ? totalScore / validSlots : null;
  const roundSizes = new Set(rounds.map((round) => round.slots));
  const equalRoundSizes = roundSizes.size <= 1;
  const consistent = !equalRoundSizes
    ? true
    : Math.abs((avgAtK ?? 0) - (avgFromAllSlots ?? 0)) < 1e-12;

  return {
    ok: true,
    canPublish: true,
    blocked: false,
    blockers: [],
    warnings,
    totals,
    rounds,
    roundMeans,
    avgAtK,
    avgFromAllSlots,
    formula: 'avg@k = mean(S1..Sk)，Sk = 第 k 轮全部有效槽位的均值',
    recompute: {
      roundMeans,
      avgFromRoundMeans: avgAtK,
      avgFromAllSlots,
      equalRoundSizes,
      consistent,
      note: equalRoundSizes
        ? '各轮槽位数相同，avg@k 也等于全部有效槽位总分的均值，可交叉复算'
        : '各轮槽位数不同，avg@k 必须按轮均值再平均，不能直接用总分除以总槽位',
    },
    message: `完整性通过：${totals.expectedTasks}/${totals.expectedTasks} 个槽位，其中格式错 ${formatZeroCount} 个按 0 分计入`,
  };
}

/** 先用明细复算一遍 avg@k，方便外部审计脚本对齐口径。 */
export function recomputeAvgAtK(rounds) {
  if (!Array.isArray(rounds) || rounds.length === 0) return null;
  const means = rounds.map((round) => {
    if (Number.isFinite(round.sK)) return round.sK;
    if (Array.isArray(round.taskScores) && round.taskScores.length > 0) {
      return round.taskScores.reduce((sum, item) => sum + item.score, 0) / round.taskScores.length;
    }
    if (Number.isFinite(round.sum) && Number.isFinite(round.slots) && round.slots > 0) {
      return round.sum / round.slots;
    }
    return null;
  });
  if (means.some((value) => value === null)) return null;
  return means.reduce((total, value) => total + value, 0) / means.length;
}

/** QC 不通过时抛错，供发布/汇总入口直接调用。 */
export function assertPublishable(report) {
  if (!report || report.ok !== true) {
    throw new QCBlockedError(report?.blockers ?? []);
  }
  return report;
}
