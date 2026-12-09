/**
 * eval-watchtower · watchdog.mjs
 *
 * 独立只读看门狗：只读台账、心跳与日志，输出结构化、去重、脱敏的告警。
 *
 * 硬边界（模块不会也不能做这些事）：
 *   - 不修改传入的台账 / 心跳；
 *   - 不自动重跑、不自动补判、不自动解除熔断；
 *   - 不修改任何分数；
 *   - 不在告警里回显原始凭据。
 *
 * 零外部依赖，仅使用 node:crypto。
 */

import { createHash } from 'node:crypto';
import { STATUS } from './ledger.mjs';

export const WATCHDOG_VERSION = 'eval-watchtower/watchdog@1.0.0';

export const DEFAULT_OPTIONS = Object.freeze({
  /** 普通阶段多久没有心跳判定为静默卡死。 */
  heartbeatTimeoutMs: 90_000,
  /** 长思考推理阶段的宽限上限；超过仍会告警。 */
  longReasoningGraceMs: 900_000,
  /** 带 seq 的心跳在同一个序号上停留多久，判定为「心跳假活、进度停滞」。 */
  progressStallMs: 180_000,
  /** 至少要有这么多条连续同 seq 的心跳，才判定进度停滞。 */
  progressStallMinHeartbeats: 3,
  /** 这些心跳阶段被视为长思考推理。 */
  longReasoningPhases: ['reasoning', 'long_reasoning', 'thinking', 'planning'],
  /** 至少要有这么多条心跳，才承认「长推理活跃」，避免单条假心跳掩盖卡死。 */
  minLongReasoningHeartbeats: 2,
  /** 连续基础设施失败达到多少次，建议熔断。 */
  infraFailureStreakThreshold: 3,
  /** 最近尝试中基础设施失败占比达到多少，建议熔断。 */
  infraFailureRatio: 0.3,
  minAttemptsForInfraRatio: 5,
  infraRatioWindow: 20,
  /** judge_pending 积压条数阈值。 */
  judgePendingThreshold: 10,
  /** judge_pending 最老一条的等待时长阈值。 */
  judgePendingAgeMs: 600_000,
  /** 有效槽位中格式错占比超过多少，怀疑题目或提取器有问题。 */
  formatErrorRatioThreshold: 0.2,
  /** 至少有多少个已解决有效槽位才评估格式错占比。 */
  minCompletedForFormatRatio: 5,
  /** 已经通知过的 fingerprint，用于跨轮去重。 */
  seenFingerprints: [],
  /** 额外扫描凭据的日志文本，字符串或字符串数组。 */
  logText: null,
  /** 其他需要扫描的文本（例如外部轨迹），字符串或字符串数组。 */
  extraTexts: [],
  /** 只读检查的「当前时间」，默认 Date.now()。 */
  now: null,
});

const SEVERITY_ORDER = Object.freeze({ critical: 0, warning: 1, info: 2 });

/* ------------------------------------------------------------------ *
 * 凭据扫描与脱敏
 * ------------------------------------------------------------------ */

function genericMask(match, groups) {
  const secret = groups?.[0];
  return secret ? match.replace(secret, '[REDACTED]') : '[REDACTED]';
}

/**
 * 常见凭据形态。只做保守的格式匹配，不联网、不查库。
 * mask 返回的内容会写入告警，绝不会包含原始值。
 */
export const SECRET_PATTERNS = Object.freeze([
  {
    id: 'sk_key',
    label: 'sk- 风格密钥',
    /*
     * 只认两类形态，避免 risk-assessment-* / task-sk-9f2 这类英文断词误报：
     *   1) 已知厂商前缀 sk-ant- / sk-proj- / sk-live- / sk-test- / sk-demo-；
     *   2) 通用 sk- 后接至少 16 位、不含短横线的随机串。
     * 前缀边界 (?<![A-Za-z0-9]) 保证不会从 risk- 这样的单词中间开始匹配。
     */
    source: '(?<![A-Za-z0-9])(?:sk-(?:ant|proj|live|test|demo)-[A-Za-z0-9_-]{10,}|sk-[A-Za-z0-9]{16,})',
    flags: 'g',
    mask: () => 'sk-[REDACTED]',
  },
  {
    id: 'aws_access_key',
    label: 'AWS 访问密钥',
    source: '\\b(?:AKIA|ASIA)[0-9A-Z]{16}\\b',
    flags: 'g',
    mask: (match) => `${match.slice(0, 4)}[REDACTED]`,
  },
  {
    id: 'hf_token',
    label: 'HuggingFace 令牌',
    source: '\\bhf_[A-Za-z0-9]{20,}\\b',
    flags: 'g',
    mask: () => 'hf_[REDACTED]',
  },
  {
    id: 'pem_private_key',
    label: 'PEM 私钥块',
    source: '-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----[\\s\\S]+?-----END (?:RSA |EC |OPENSSH )?PRIVATE KEY-----',
    flags: 'g',
    mask: () => '[REDACTED_PEM_PRIVATE_KEY]',
  },
  {
    id: 'url_credentials',
    label: 'URL 内嵌账号密码',
    source: '(\\b[a-z][a-z0-9+.-]*://)[^/\\s:@]+:[^/\\s@]+@',
    flags: 'g',
    mask: (match, groups) => `${groups?.[0] ?? ''}[REDACTED]@`,
  },
  {
    id: 'google_api_key',
    label: 'AIza 风格密钥',
    source: 'AIza[0-9A-Za-z_-]{20,}',
    flags: 'g',
    mask: () => 'AIza[REDACTED]',
  },
  {
    id: 'bearer_token',
    label: 'Bearer 令牌',
    source: '\\bBearer\\s+[A-Za-z0-9._~+/=-]{12,}',
    flags: 'g',
    mask: () => 'Bearer [REDACTED]',
  },
  {
    id: 'github_pat',
    label: 'GitHub 令牌',
    source: 'gh[pousr]_[A-Za-z0-9]{20,}',
    flags: 'g',
    mask: () => 'gh[REDACTED]',
  },
  {
    id: 'slack_token',
    label: 'Slack 令牌',
    source: 'xox[baprs]-[A-Za-z0-9-]{10,}',
    flags: 'g',
    mask: () => 'xox[REDACTED]',
  },
  {
    id: 'jwt',
    label: 'JWT',
    source: 'eyJ[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}',
    flags: 'g',
    mask: () => 'eyJ[REDACTED]',
  },
  {
    id: 'generic_secret',
    label: 'key/token 赋值',
    source: '\\b(?:api[_-]?key|secret|token|password)\\b\\s*[:=]\\s*["\']?([A-Za-z0-9._~+/=-]{16,})',
    flags: 'gi',
    mask: genericMask,
  },
]);

function patternRegex(pattern) {
  return new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`);
}

function scanSecretHits(text, patterns = SECRET_PATTERNS) {
  const hits = [];
  for (const pattern of patterns) {
    const regex = patternRegex(pattern);
    let match;
    while ((match = regex.exec(text)) !== null) {
      hits.push({
        pattern,
        raw: match[0],
        masked: pattern.mask(match[0], match.slice(1)),
      });
      if (match[0] === '') regex.lastIndex += 1;
    }
  }
  return hits;
}

/**
 * 把文本中的凭据替换为 [REDACTED]，返回脱敏后的文本与命中摘要。
 * 返回值不包含任何原始凭据。
 */
export function redactSecrets(text, patterns = SECRET_PATTERNS) {
  if (typeof text !== 'string' || text === '') {
    return { text: typeof text === 'string' ? text : '', matches: [], total: 0 };
  }
  const hits = scanSecretHits(text, patterns);
  let output = text;
  for (const pattern of patterns) {
    output = output.replace(patternRegex(pattern), (...args) => {
      const match = args[0];
      const groups = args.slice(1, -2);
      return pattern.mask(match, groups);
    });
  }
  return {
    text: output,
    matches: hits.map((hit) => ({
      pattern: hit.pattern.id,
      label: hit.pattern.label,
      masked: hit.masked,
    })),
    total: hits.length,
  };
}

/* ------------------------------------------------------------------ *
 * 输入归一化
 * ------------------------------------------------------------------ */

function extractTasks(ledgerState) {
  if (Array.isArray(ledgerState)) return structuredClone(ledgerState);
  if (ledgerState && Array.isArray(ledgerState.tasks)) {
    return structuredClone(ledgerState.tasks);
  }
  if (ledgerState && ledgerState.tasks instanceof Map) {
    return structuredClone([...ledgerState.tasks.values()]);
  }
  throw new TypeError('ledgerState 必须是任务数组或 { tasks: [...] }');
}

function toMs(value) {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function heartbeatEntry(raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'number' || typeof raw === 'string' || raw instanceof Date) {
    const at = toMs(raw);
    return at === null ? null : { at, phase: null, seq: null };
  }
  if (typeof raw === 'object') {
    const at = toMs(raw.at ?? raw.timestamp ?? raw.ts ?? raw.lastBeat ?? raw.time);
    if (at === null) return null;
    return {
      at,
      phase: typeof raw.phase === 'string' ? raw.phase : null,
      seq: Number.isInteger(raw.seq) ? raw.seq : null,
    };
  }
  return null;
}

/**
 * 支持：
 *   { task_id: 1710000000000 }
 *   { task_id: { at, phase } }
 *   { task_id: [{ at, phase }, ...] }
 *   [{ task_id, at, phase }, ...]
 */
function normalizeHeartbeats(heartbeats) {
  const map = new Map();
  if (!heartbeats) return map;

  const add = (taskId, raw) => {
    if (typeof taskId !== 'string' || taskId === '') return;
    const entry = heartbeatEntry(raw);
    if (!entry) return;
    if (!map.has(taskId)) map.set(taskId, []);
    map.get(taskId).push(entry);
  };

  if (Array.isArray(heartbeats)) {
    for (const item of heartbeats) {
      if (item && typeof item === 'object') add(item.task_id ?? item.taskId, item);
    }
  } else if (typeof heartbeats === 'object') {
    for (const [taskId, value] of Object.entries(heartbeats)) {
      if (Array.isArray(value)) {
        for (const entry of value) add(taskId, entry);
      } else {
        add(taskId, value);
      }
    }
  }

  for (const beats of map.values()) {
    beats.sort((a, b) => a.at - b.at || (a.seq ?? 0) - (b.seq ?? 0));
  }
  return map;
}

/**
 * 深度收集对象里所有非空字符串，并记录可读来源路径。
 * 用于凭据扫描：不再依赖手写字段白名单，台账新增字段、events[] 历史事件、
 * 心跳 note/message/lastLine 等附加文本都会自动进入扫描范围。
 * 只读取，不修改任何输入。
 */
const SOURCE_PATH_IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function sourceChildPath(base, key, index = null) {
  const suffix = index === null ? key : `[${index}]`;
  if (index !== null) return `${base}${suffix}`;
  return SOURCE_PATH_IDENT_RE.test(String(key))
    ? `${base}.${key}`
    : `${base}[${JSON.stringify(String(key))}]`;
}

function collectStringSources(value, path, out, seen) {
  if (typeof value === 'string') {
    if (value !== '') out.push({ source: path, text: value });
    return;
  }
  if (value === null || typeof value !== 'object') return;
  if (seen.has(value)) return;
  seen.add(value);

  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      collectStringSources(item, sourceChildPath(path, index, index), out, seen);
    });
    return;
  }
  if (value instanceof Map) {
    for (const [key, item] of value) {
      collectStringSources(item, `${path}<${String(key)}>`, out, seen);
    }
    return;
  }
  if (value instanceof Set) {
    let index = 0;
    for (const item of value) {
      collectStringSources(item, sourceChildPath(path, index, index), out, seen);
      index += 1;
    }
    return;
  }
  if (value instanceof Date) return;
  for (const [key, item] of Object.entries(value)) {
    collectStringSources(item, sourceChildPath(path, key), out, seen);
  }
}

function collectCredentialSources(ledgerState, heartbeats) {
  const sources = [];
  const seen = new WeakSet();
  collectStringSources(ledgerState, 'ledger', sources, seen);
  collectStringSources(heartbeats, 'heartbeats', sources, seen);
  return sources;
}

function resolveOptions(options = {}) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('options 必须是对象');
  }
  const merged = { ...DEFAULT_OPTIONS, ...options };
  if (merged.now !== null && !Number.isFinite(merged.now)) {
    throw new TypeError('options.now 必须是毫秒时间戳');
  }
  for (const key of [
    'heartbeatTimeoutMs',
    'longReasoningGraceMs',
    'progressStallMs',
    'progressStallMinHeartbeats',
    'infraFailureStreakThreshold',
    'infraFailureRatio',
    'minAttemptsForInfraRatio',
    'infraRatioWindow',
    'judgePendingThreshold',
    'judgePendingAgeMs',
    'formatErrorRatioThreshold',
    'minCompletedForFormatRatio',
  ]) {
    if (!Number.isFinite(merged[key]) || merged[key] < 0) {
      throw new TypeError(`options.${key} 必须是非负数字`);
    }
  }
  merged.seenFingerprints = new Set(
    Array.isArray(merged.seenFingerprints) ? merged.seenFingerprints : [],
  );
  merged.logText = merged.logText ?? null;
  merged.extraTexts = Array.isArray(merged.extraTexts) ? merged.extraTexts : [];
  return merged;
}

/* ------------------------------------------------------------------ *
 * 指纹与脱敏
 * ------------------------------------------------------------------ */

function stableScopeKey(scope) {
  if (!scope || typeof scope !== 'object') return '';
  return Object.keys(scope)
    .filter((key) => scope[key] !== undefined && scope[key] !== null)
    .sort()
    .map((key) => `${key}=${String(scope[key])}`)
    .join('&');
}

function makeFingerprint(code, scope, reason) {
  const digest = createHash('sha256')
    .update(`${code}|${stableScopeKey(scope)}|${reason}`, 'utf8')
    .digest('hex')
    .slice(0, 12);
  return `fp_${digest}`;
}

function sanitizeDeep(value) {
  if (typeof value === 'string') return redactSecrets(value).text;
  if (Array.isArray(value)) return value.map((item) => sanitizeDeep(item));
  if (value && typeof value === 'object') {
    const output = {};
    for (const [key, item] of Object.entries(value)) output[key] = sanitizeDeep(item);
    return output;
  }
  return value;
}

/* ------------------------------------------------------------------ *
 * 主检查
 * ------------------------------------------------------------------ */

/**
 * 只读检查一次跑批。
 *
 * @param {object|Array} ledgerState 台账快照（`ledger.toJSON()` 或任务数组）
 * @param {object} heartbeats 心跳快照
 * @param {object} options 阈值与额外日志
 */
export function inspectRun(ledgerState, heartbeats = {}, options = {}) {
  const opts = resolveOptions(options);
  const now = opts.now ?? Date.now();
  const tasks = extractTasks(ledgerState);
  const beats = normalizeHeartbeats(heartbeats);

  const alerts = [];
  const byFingerprint = new Map();

  const pushAlert = (alert) => {
    const fingerprint = alert.fingerprint
      ?? makeFingerprint(alert.code, alert.scope, alert.reason);
    const existing = byFingerprint.get(fingerprint);
    if (existing) {
      existing.occurrences += 1;
      return existing;
    }
    const record = {
      id: `ALT-${String(alerts.length + 1).padStart(3, '0')}`,
      fingerprint,
      code: alert.code,
      severity: alert.severity,
      scope: alert.scope ?? {},
      reason: alert.reason,
      title: alert.title,
      message: alert.message,
      suggestion: alert.suggestion,
      autoAction: 'none',
      evidence: alert.evidence ?? {},
      occurrences: 1,
    };
    byFingerprint.set(fingerprint, record);
    alerts.push(record);
    return record;
  };

  const longPhases = new Set(opts.longReasoningPhases);

  /* 1. 静默卡死 + 总时长宽限 + seq 进度停滞（三类独立信号） */
  let stalledRunning = 0;
  let progressStalled = false;
  const minSeqHeartbeats = Math.max(3, Math.floor(opts.progressStallMinHeartbeats));
  for (const task of tasks.filter((item) => item.status === STATUS.RUNNING)) {
    const taskBeats = beats.get(task.task_id) ?? [];
    const last = taskBeats[taskBeats.length - 1] ?? null;
    const startedAt = Number.isFinite(task.startedAt)
      ? task.startedAt
      : Number.isFinite(task.createdAt) ? task.createdAt : null;
    /*
     * 人工放行后，总时长必须按「当前放行周期」重新计时。
     * startedAt 保留首次开跑时间供审计，cycleStartedAt 才是当前周期起点。
     */
    const cycleStartedAt = Number.isFinite(task.cycleStartedAt) ? task.cycleStartedAt : startedAt;
    const reference = last?.at ?? startedAt ?? task.updatedAt;
    const ageMs = Number.isFinite(reference) ? Math.max(0, now - reference) : 0;
    const totalElapsedMs = cycleStartedAt === null ? ageMs : Math.max(0, now - cycleStartedAt);
    const activeLongReasoning = Boolean(
      last
      && longPhases.has(last.phase)
      && taskBeats.length >= opts.minLongReasoningHeartbeats,
    );
    /*
     * 双条件（硬规则）：
     *   - 最后一次心跳（或从未心跳时的已等待时长）超过 heartbeatTimeoutMs：
     *     无论阶段是不是 reasoning，立刻 SILENT_STALL；
     *   - 当前周期总耗时超过 longReasoningGraceMs：无论心跳多新鲜都报
     *     LONG_REASONING_GRACE_EXCEEDED（长推理标签只是宽限，不是免死金牌）。
     *   刚启动、尚未发首条心跳且未超时的任务不误杀。
     */
    if (ageMs > opts.heartbeatTimeoutMs) {
      stalledRunning += 1;
      const noHeartbeat = last === null;
      pushAlert({
        code: 'SILENT_STALL',
        severity: 'critical',
        scope: { task_id: task.task_id },
        reason: noHeartbeat ? 'silent_stall_no_heartbeat' : 'silent_stall_heartbeat_timeout',
        title: noHeartbeat ? '运行中任务从未上报心跳' : '静默卡死（心跳超时）',
        message: noHeartbeat
          ? `任务 ${task.task_id} 处于运行中，但从未收到心跳，已等待 ${Math.round(ageMs / 1000)}s。`
          : `任务 ${task.task_id} 已 ${Math.round(ageMs / 1000)}s 无心跳，超过阈值 ${Math.round(opts.heartbeatTimeoutMs / 1000)}s；长推理宽限不能覆盖心跳断档。`,
        suggestion: '人工检查进程与容器；确认卡死后按基础设施失败记录并有限重试，不能记 0 分。',
        evidence: {
          ageMs,
          timeoutMs: opts.heartbeatTimeoutMs,
          phase: last?.phase ?? null,
          heartbeats: taskBeats.length,
          totalElapsedMs,
          cycleStartedAt,
        },
      });
      continue;
    }

    if (totalElapsedMs > opts.longReasoningGraceMs) {
      stalledRunning += 1;
      const lastIsLongReasoning = Boolean(last && longPhases.has(last.phase));
      pushAlert({
        code: 'LONG_REASONING_GRACE_EXCEEDED',
        severity: 'critical',
        scope: { task_id: task.task_id },
        reason: 'long_reasoning_grace_exceeded',
        title: lastIsLongReasoning
          ? '长推理超过宽限上限，疑似僵尸任务'
          : '运行总时长超过宽限上限，疑似僵尸任务',
        message: last
          ? `任务 ${task.task_id} 心跳仍新鲜（最后 ${Math.round(ageMs / 1000)}s 前），但当前周期总耗时 ${Math.round(totalElapsedMs / 1000)}s 已超过宽限 ${Math.round(opts.longReasoningGraceMs / 1000)}s；${lastIsLongReasoning ? '长推理标签不能无限延长' : '心跳活着不等于任务在推进'}。`
          : `任务 ${task.task_id} 从未收到心跳，但当前周期总耗时 ${Math.round(totalElapsedMs / 1000)}s 已超过宽限 ${Math.round(opts.longReasoningGraceMs / 1000)}s。`,
        suggestion: '人工检查工作线程是否仍在推进；心跳活着不等于任务在推进。确认卡死后按基础设施失败记录，不要直接判 0 分。',
        evidence: {
          ageMs,
          totalElapsedMs,
          timeoutMs: opts.longReasoningGraceMs,
          phase: last?.phase ?? null,
          heartbeats: taskBeats.length,
          activeLongReasoning,
          cycleStartedAt,
        },
      });
      continue;
    }

    /*
     * 1b. seq 进度停滞：心跳还在发、seq 却在同一个值上停留超过阈值，
     * 说明心跳线程可能只是在重发同一条记录，工作线程并没有推进。
     * 只在心跳新鲜、当前周期未超宽限时判定，作为独立于静默卡死的信号。
     */
    if (Number.isInteger(last?.seq) && taskBeats.length >= minSeqHeartbeats) {
      let firstSameSeq = taskBeats.length - 1;
      while (
        firstSameSeq > 0
        && Number.isInteger(taskBeats[firstSameSeq - 1].seq)
        && taskBeats[firstSameSeq - 1].seq === last.seq
      ) {
        firstSameSeq -= 1;
      }
      const repeatedHeartbeats = taskBeats.length - firstSameSeq;
      const seqStalledForMs = Math.max(0, last.at - taskBeats[firstSameSeq].at);
      if (repeatedHeartbeats >= minSeqHeartbeats && seqStalledForMs > opts.progressStallMs) {
        progressStalled = true;
        stalledRunning += 1;
        pushAlert({
          code: 'PROGRESS_STALLED',
          severity: 'warning',
          scope: { task_id: task.task_id },
          reason: 'seq_progress_stalled',
          title: '心跳存活但进度停滞（seq 长期不增长）',
          message: `任务 ${task.task_id} 最近 ${repeatedHeartbeats} 条心跳的 seq 都是 ${last.seq}，已停滞 ${Math.round(seqStalledForMs / 1000)}s（阈值 ${Math.round(opts.progressStallMs / 1000)}s）；心跳线程可能只是在重发同一条记录。`,
          suggestion: '检查执行器的工作线程是否仍在推进；seq 不增长时不能仅凭心跳新鲜判定健康。确认卡死后按基础设施失败记录，不要直接判 0 分。',
          evidence: {
            lastSeq: last.seq,
            repeatedHeartbeats,
            seqStalledForMs,
            thresholdMs: opts.progressStallMs,
            firstSameSeqAt: taskBeats[firstSameSeq].at,
            lastHeartbeatAt: last.at,
            phase: last.phase ?? null,
            totalElapsedMs,
            cycleStartedAt,
          },
        });
      }
    }
  }

  /* 2. 连续 / 高比例基础设施失败 */
  const attempts = [];
  for (const task of tasks) {
    for (const attempt of Array.isArray(task.attempts) ? task.attempts : []) {
      attempts.push({
        task_id: task.task_id,
        attempt: attempt.attempt,
        kind: attempt.kind,
        at: Number.isFinite(attempt.at) ? attempt.at : 0,
      });
    }
  }
  attempts.sort((a, b) => a.at - b.at
    || (a.task_id < b.task_id ? -1 : a.task_id > b.task_id ? 1 : 0)
    || (a.attempt ?? 0) - (b.attempt ?? 0));

  const window = opts.infraRatioWindow > 0
    ? attempts.slice(-opts.infraRatioWindow)
    : attempts.slice();
  let trailingInfra = 0;
  for (let index = window.length - 1; index >= 0; index -= 1) {
    if (window[index].kind !== 'infra') break;
    trailingInfra += 1;
  }
  const infraInWindow = window.filter((attempt) => attempt.kind === 'infra').length;
  const infraRatio = window.length > 0 ? infraInWindow / window.length : 0;
  const ratioTriggered = window.length >= opts.minAttemptsForInfraRatio
    && infraRatio >= opts.infraFailureRatio;
  const streakTriggered = trailingInfra >= opts.infraFailureStreakThreshold;
  const circuitBreakerRecommended = ratioTriggered || streakTriggered;

  if (circuitBreakerRecommended) {
    const reasons = [];
    if (trailingInfra > 0) reasons.push(`当前连续 ${trailingInfra} 次基础设施失败`);
    reasons.push(`最近 ${window.length} 次尝试中 ${infraInWindow} 次为基础设施失败（${(infraRatio * 100).toFixed(1)}%）`);
    pushAlert({
      code: 'CIRCUIT_BREAKER_RECOMMENDED',
      severity: 'critical',
      scope: {},
      reason: 'infra_failure_cluster',
      title: '基础设施失败聚集，建议人工熔断',
      message: `${reasons.join('；')}。`,
      suggestion: '请人工确认网关 / 容器 / 配额状态后再决定是否暂停放量。看门狗不会自动熔断、解除熔断或重跑。',
      evidence: {
        consecutiveInfraFailures: trailingInfra,
        infraInWindow,
        attemptsInWindow: window.length,
        infraRatio,
        circuitBreakerRecommended: true,
      },
    });
  }

  /* 3. judge_pending 积压 */
  const pending = tasks.filter((task) => task.status === STATUS.JUDGE_PENDING);
  const pendingAges = pending.map((task) => {
    const at = task.judgeAttempts?.[0]?.at ?? task.updatedAt ?? task.createdAt;
    return Number.isFinite(at) ? Math.max(0, now - at) : 0;
  });
  const oldestJudgePendingAgeMs = pendingAges.length > 0 ? Math.max(...pendingAges) : 0;
  if (pending.length > 0
    && (pending.length >= opts.judgePendingThreshold
      || oldestJudgePendingAgeMs >= opts.judgePendingAgeMs)) {
    pushAlert({
      code: 'JUDGE_BACKLOG',
      severity: 'warning',
      scope: {},
      reason: 'judge_pending_backlog',
      title: '判分积压',
      message: `当前有 ${pending.length} 条 judge_pending，最老一条已等待 ${Math.round(oldestJudgePendingAgeMs / 1000)}s；这些任务的有效答案已保留，未记 0 分。`,
      suggestion: '判分服务恢复后，仅对 judge_pending 做增量补判；不要重跑解题，也不要提前记 0 分。',
      evidence: {
        pendingCount: pending.length,
        oldestAgeMs: oldestJudgePendingAgeMs,
        taskIds: pending.slice(0, 20).map((task) => task.task_id),
      },
    });
  }

  /* 4. 批量格式错比例异常 */
  const resolved = tasks.filter((task) => (
    task.status === STATUS.SCORED || task.status === STATUS.FORMAT_ERROR_ZERO
  ));
  const formatErrors = resolved.filter((task) => task.status === STATUS.FORMAT_ERROR_ZERO);
  const formatErrorRatio = resolved.length > 0 ? formatErrors.length / resolved.length : 0;
  const formatRatioTriggered = resolved.length >= opts.minCompletedForFormatRatio
    && formatErrorRatio > opts.formatErrorRatioThreshold;

  if (formatRatioTriggered) {
    pushAlert({
      code: 'PROMPT_OR_EXTRACTOR_SUSPECT',
      severity: 'warning',
      scope: {},
      reason: 'format_error_ratio_high',
      title: '格式错占比异常，建议人工复核题目或提取器',
      message: `已解决的 ${resolved.length} 个有效槽位中，${formatErrors.length} 个为格式错（${(formatErrorRatio * 100).toFixed(1)}%），超过阈值 ${(opts.formatErrorRatioThreshold * 100).toFixed(1)}%。`,
      suggestion: '抽查失败样本的 prompt、输出格式约定与提取正则；可能是题目或提取器 bug，而不是模型能力问题。严禁为了提分而自动重跑这些有效槽位。',
      evidence: {
        formatErrors: formatErrors.length,
        validSlots: resolved.length,
        formatErrorRatio,
        taskIds: formatErrors.slice(0, 20).map((task) => task.task_id),
      },
    });
  }

  /* 5. 凭据泄露扫描（深度遍历台账 + 心跳 + 显式日志，先收集来源再统一脱敏） */
  const sources = collectCredentialSources(ledgerState, heartbeats);
  if (typeof opts.logText === 'string') {
    sources.push({ source: 'log', text: opts.logText });
  } else if (Array.isArray(opts.logText)) {
    opts.logText.forEach((text, index) => {
      if (typeof text === 'string') sources.push({ source: `log[${index}]`, text });
    });
  }
  opts.extraTexts.forEach((text, index) => {
    if (typeof text === 'string') sources.push({ source: `extra[${index}]`, text });
  });

  const leakHits = [];
  const leakByPattern = new Map();
  const leakLocations = new Set();
  for (const { source, text } of sources) {
    for (const hit of scanSecretHits(text)) {
      leakHits.push(hit);
      leakLocations.add(source);
      leakByPattern.set(hit.pattern.id, (leakByPattern.get(hit.pattern.id) ?? 0) + 1);
    }
  }
  const leakDigest = leakHits.length > 0
    ? createHash('sha256')
      .update(leakHits.map((hit) => hit.raw).sort().join('\n'), 'utf8')
      .digest('hex')
      .slice(0, 16)
    : null;
  const redaction = {
    scannedSources: sources.length,
    totalMatches: leakHits.length,
    byPattern: Object.fromEntries(leakByPattern),
    safeToShare: leakHits.length === 0,
  };

  if (leakHits.length > 0) {
    const examples = [];
    const seenPatterns = new Set();
    for (const hit of leakHits) {
      if (seenPatterns.has(hit.pattern.id)) continue;
      seenPatterns.add(hit.pattern.id);
      examples.push({ pattern: hit.pattern.id, label: hit.pattern.label, masked: hit.masked });
    }
    pushAlert({
      code: 'CREDENTIAL_LEAK',
      severity: 'critical',
      scope: {},
      reason: `credential_leak:${leakDigest ?? 'none'}`,
      title: '疑似凭据泄露（已脱敏）',
      message: `在 ${leakLocations.size} 个来源中发现 ${leakHits.length} 处疑似凭据，告警与日志中的原文已打码为 [REDACTED]。`,
      suggestion: '立即轮换相关密钥，清理日志与产物中的明文凭据；不要把原始日志贴到工单或公开仓库。',
      evidence: {
        locations: [...leakLocations].slice(0, 20),
        byPattern: Object.fromEntries(leakByPattern),
        examples,
        leakDigest,
      },
    });
  }

  /* 6. 去重、排序、统一脱敏 */
  const sorted = alerts
    .slice()
    .sort((a, b) => (SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity])
      || (a.code < b.code ? -1 : a.code > b.code ? 1 : 0)
      || (a.fingerprint < b.fingerprint ? -1 : 1));

  const seen = opts.seenFingerprints;
  const emitted = [];
  const suppressed = [];
  for (const alert of sorted) {
    if (seen.has(alert.fingerprint)) {
      suppressed.push({
        fingerprint: alert.fingerprint,
        code: alert.code,
        severity: alert.severity,
        reason: 'already_notified',
      });
    } else {
      emitted.push(alert);
    }
  }

  const sanitizedAlerts = sanitizeDeep(emitted);
  const counts = { critical: 0, warning: 0, info: 0, total: sanitizedAlerts.length };
  for (const alert of sanitizedAlerts) counts[alert.severity] += 1;

  const scoreable = tasks.filter((task) => (
    task.status === STATUS.SCORED || task.status === STATUS.FORMAT_ERROR_ZERO
  ));
  const scored = tasks.filter((task) => task.status === STATUS.SCORED);

  return {
    watchdogVersion: WATCHDOG_VERSION,
    readOnly: true,
    autoActions: [],
    generatedAt: now,
    alerts: sanitizedAlerts,
    suppressed,
    counts,
    circuitBreakerRecommended,
    needsHumanReview: counts.critical > 0 || formatRatioTriggered,
    redaction,
    stats: {
      tasks: tasks.length,
      running: tasks.filter((task) => task.status === STATUS.RUNNING).length,
      scored: scored.length,
      formatErrorZero: formatErrors.length,
      judgePending: pending.length,
      infraFailed: tasks.filter((task) => task.status === STATUS.INFRA_FAILED).length,
      manualReview: tasks.filter((task) => task.status === STATUS.MANUAL_REVIEW).length,
      validSlots: scoreable.length,
      formatErrorRatio,
      stalledRunning,
      progressStalled,
      consecutiveInfraFailures: trailingInfra,
      infraFailureRatio: infraRatio,
      judgePendingCount: pending.length,
      oldestJudgePendingAgeMs,
    },
    fingerprintIndex: Object.fromEntries(
      [...sanitizedAlerts, ...suppressed].map((alert) => [alert.fingerprint, alert.code]),
    ),
  };
}
