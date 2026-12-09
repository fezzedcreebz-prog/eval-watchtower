# eval-watchtower · 第 1 轮极端边界与高压找茬报告

> 日期：2026-12-09  
> 测试对象：`eval-watchtower@0.1.0`  
> 环境：Windows + Node.js v26.14.0  
> 脚本：`tests/extreme-stress.mjs`（零外部依赖 ESM，31 个用例）  
> 实跑命令：`node tests/extreme-stress.mjs`（按设计固定退出码 0；EXPOSED 是体检结论，不是脚本崩溃）

---

## 0. 先给结论（大白话）

- 一共 **31 项：17 项 HOLD（真扛住了）/ 14 项 EXPOSED（撞出漏洞）**。
- 骨架很稳：终态不许覆盖、NaN / Infinity 写入直接拒绝、跨轮缺题硬拦、重复 `task_id` 硬拦、5,000 槽位的性能和 `avg@k` 精度都没问题。
- 漏洞集中在五个口子：
  1. **看门狗扫凭据有大片盲区**：4 个台账字段根本不扫，`ghp_` / `xoxb-` / JWT 三种常见令牌也不认识；漏了还会说 `safeToShare=true`。
  2. **长推理宽限被当成免死金牌**：静默 5 分钟不报；心跳不断但总时长 16 分钟也不报。真死机和「还在思考」分不出来。
  3. **完整性 QC 会被脏清单骗过**：重复 `itemId` 悄悄去重、空 suite 悄悄忽略，两种都会显示「完整性通过」。
  4. **时间戳能倒流**：`scoredAt` 可以早于 `startedAt`，事件时间线不再单调。
  5. **人工放行只买到一次执行**：放行后再遇 1 次瞬时 502 就立刻弹回 `manual_review`，提示文案还写「达到上限 3 次」。
- 另有一个「设计取舍型」风险：`-1` / `999` 这种越界分值不拦，`avg@k` 能变成 499。

### 一次校准记录（避免把测试判据的锅算到源码头上）

4-C 第一次跑被判成 EXPOSED：我原本要求第二次重复投递返回 `duplicate_attempt`，实际返回的是 `terminal_state`。复核后确认：`scored` 已经是终态，先命中终态保护；分数和 attempt 数都没变，**安全性质是成立的**，只是 reason 不同。已把判据改成「只要被拒且数据不变就算 HOLD」，并补测了非终态的 `duplicate_attempt` 路径。最终以复核后的 **17 / 14** 为准。

---

## 1. 边界声明：这轮真的没动源码

压测前后分别对 `src/` 和原有测试做了 SHA-256 对比，**全部一致**：

```text
cli.mjs           7f00b1621397bde6140fd29c3e815c9430cdab0c5101f7263189a870182ed3be
index.mjs         2e326a928aec3dcde168c12843420ef7b6564eca1abe66df786339d5587f9b2f
ledger.mjs        d2cd2c22dddb8bff7158d0383969a05cda6b83b071908f5e486d5a793301eace
qcAuditor.mjs     edeafa277b614d5f129496ba376bf071981364f86ac3193f40176f12ab6223b4
watchdog.mjs      b30d2afe5d840df7af559b3bbfb0ef0e2c39f83bb6bd2dde4f1b65437f6d7ea1
fault-injection.mjs 3b8049609c1f6b9911454ea89660d7a392adaea6e81add94f3f8a4a1f85f44ef
extreme-stress.mjs  c6e50e3ffbd8c94e70a3c31ae9e8d7ec6792f5b3a0814a0a215d499070d6d39a
```

- 上面前 5 个 `src/*.mjs` 与 `tests/fault-injection.mjs` 的哈希，压测前后完全一致；
- 原有 38 条故障注入用例复跑仍是 **38 通过 / 0 失败**；
- 本轮只新增 `tests/extreme-stress.mjs` 和本报告，没有改任何 `src/` 代码。

---

## 2. 最严重的漏洞清单（按优先级）

| 组 | 涉及用例 | 问题 | 级别 |
|---|---|---|---|
| 凭据扫描字段盲区 | 3-B / 3-C / 3-D / 3-E（4 项） | `task.lastError`、`formatErrorReason`、`manualReviewReason`、`judgeAttempts[].error` 不在扫描范围，藏 key 也看不见 | **P0** |
| 凭据扫描模式盲区 | 3-F / 3-G / 3-H（3 项） | `ghp_`、`xoxb-`、JWT `eyJ...` 三种常见令牌完全匹配不到 | **P0** |
| 长推理漏报 | 1-A / 1-C（2 项） | 发过 2 次心跳后静默 5 分钟不报；心跳不断但总时长 16 分钟也不报 | **P0** |
| 脏清单假通过 | 2-A / 2-C-2（2 项） | 重复 `itemId` 被 `Set` 悄悄去重；空 suite 被静默忽略，都显示「完整性通过」 | **P1** |
| 时间戳倒流 | 4-D（1 项） | `scoredAt` 可以早于 `startedAt`，事件时间线不单调 | **P1** |
| 放行后零重试预算 | 4-A（1 项） | 人工放行后再遇 1 次瞬时失败就立刻弹回 `manual_review`，reason 文案还写错次数 | **P1** |
| 越界分值不拦 | 2-E-4（1 项） | `-1` 与 `999` 一路进 `avg@k`，最终平均分 499 | **P2** |

---

## 3. 真正扛住了的有效部分（HOLD，17 项）

### 3.1 长推理：正常 10 分钟不误报（1-B）

- 任务总时长 600s，每 30s 一条 `reasoning` 心跳，共 20 条，最后一条在 0s 前；
- 结果：0 条卡死告警，`stalledRunning=0`；
- 说明「正常发心跳的长推理」不会被普通 90s 阈值误杀。

### 3.2 完整性 QC 的硬拦截（2-B、2-C-1、2-D-2）

- 第 3 轮少一道题：`ok=false`，`MISSING_TASKS` 指出缺 1 个槽位，`avgAtK=null`；
- 只有空 suite：`ok=false`，`EMPTY_EXPECTED_SPEC`；
- 台账快照里同一 `task_id` 重复 500 条：`ok=false`，`DUPLICATE_TASK_ID`，`totals.duplicates=1`；
- 这三条是 QC 的核心价值，本次没有被撞穿。

### 3.3 幂等写入（2-D-1）

- 同一个 `task_id` 连续 `openTask` 1,000 次，`tasks.size=1`、`toJSON().tasks.length=1`；
- 重复开题没有产生多条台账，符合 README 的幂等承诺。

### 3.4 分值脏数据（2-E-1、2-E-2、2-E-3）

- 写入层对 `NaN` / `Infinity` / `-Infinity` 全部抛 `E_INVALID_SCORE`，任务保持 `running`、`score=null`、`attempts=0`，台账没被污染；
- 如果这些值已经混进台账快照，`auditCompleteness` 会以 `INVALID_SCORE` 硬拦截，`avgAtK=null`；
- `-0` 被当成合法 0：`Object.is(score,-0)=true`，但 JSON 落盘变 0，`avgAtK=0`，不产生负零污染。

### 3.5 嵌套 JSON 里的 sk- 密钥（3-A）

- 把 `sk-demo-...` 藏在 `attempts[].error` 的嵌套 JSON 字符串里；
- 看门狗仍能命中 `sk_key`，`CREDENTIAL_LEAK=true`，`safeToShare=false`，`totalMatches=1`；
- 返回的告警 JSON 里没有原文，打码有效。

### 3.6 终态保护（4-B）

- `format_error_zero` 之后再尝试写 `scored` / `infra_failed` / `judge_pending`；
- 三次全部 `applied=false / terminal_state`；
- 最终状态仍 `format_error_zero`，`score=0`，`attempts` 仍只有 1 条；终态没有被覆盖。

### 3.7 重复 attempt 双路径幂等（4-C）

- `scored` 终态路径：第二次重复投递被 `terminal_state` 拒绝，score 保持 0.25，attempts 仍 1 条；
- `infra` 非终态路径：第二次重复投递被 `duplicate_attempt` 拒绝，attempts 仍 1 条，并且记录了 `attempt_duplicate_ignored` 事件；
- 两条路径都没有重复计分或重复累计失败。

### 3.8 超长字符串（4-E）

- 256KB 的 `reason` + 512KB 的 `rawOutput`，写入耗时 1.5ms；
- 长度完整、尾部标记还在，没有截断、没有抛错、没有卡死。

### 3.9 5,000 槽位压测（5-A ~ 5-E）

全部 HOLD，详细数字见第 5 节。

---

## 4. 被撞出来的真实漏洞（EXPOSED，14 项）

### 4.1 凭据扫描：4 个台账字段完全没扫（3-B / 3-C / 3-D / 3-E）

**怎么复现**

```js
// 3-D：密钥只出现在 manualReviewReason
const task = {
  task_id: 'demo-suite-a__leak-manual__round_1',
  status: 'manual_review',
  manualReviewReason: '人工复核时贴了 Authorization: Bearer demoBearerToken1234567890',
  rawOutput: 'demo answer',
  attempts: [],
  judgeAttempts: [],
};
inspectRun({ tasks: [task] }, {}, { now: NOW });
// → alerts: []，redaction.safeToShare: true，totalMatches: 0
```

同样的方式分别把 `sk-demo-...` 放进 `task.lastError`（3-B）、把 `AIzaSyDEMO...` 放进 `formatErrorReason`（3-C）、把 `sk-demo-...` 放进 `judgeAttempts[].error`（3-E），结果全部是：

```text
CREDENTIAL_LEAK = false
safeToShare = true
totalMatches = 0
```

**原因**

`inspectRun` 只收集了这些文本源：

- `task.rawOutput`
- `task.attempts[].error`
- `options.logText`
- `options.extraTexts`

`task.lastError`、`task.formatErrorReason`、`task.manualReviewReason`、`task.judgeAttempts[].error` 都没有进入扫描列表。

**补充说明（避免夸大）**

- `lastError` 与 `formatErrorReason` 在 `recordInfraFailure` / `recordFormatError` 的正常路径里也会被复制进 `attempts[].error`，所以「标准写入 + 原样快照」下这两条有可能被间接兜住；
- 但 `manualReviewReason`（人工追加的复核理由）和 judge 的后续重试错误是独有的，不会出现在 `attempts[].error` 里；
- 更重要的是，看门狗是独立只读审计，不应该依赖上游「碰巧复制了一份」；快照可能来自旧版本、外部导入或人工修正，字段盲区仍然要补。

**后果**

- `safeToShare=true` 是假安全：报告说「没有凭据，可以贴出去」，实际上密钥还躺在台账字段里；
- `manualReviewReason` 和「第二次及以后的 judge 重试错误」是独有的，不会像 `lastError` 那样碰巧被 `attempts[].error` 兜住，漏了就是真漏；
- 值班同学会带着「已脱敏」的错觉把台账或报告贴到工单、群聊或公开仓库。

**建议怎么修**

1. 把台账里所有可能承载自由文本的字段统一收进扫描源：
   - `task.lastError`
   - `task.formatErrorReason`
   - `task.manualReviewReason`
   - `task.judgeAttempts[].error`
   - 以后新增的文本字段也走同一张「文本字段清单」，别再手写两处；
2. 给 `redaction` 加一个 `scannedFields` / `skippedFields` 清单；只要还有字段没扫，就不能返回 `safeToShare=true`，至少降级成 `unknown`；
3. 补一条回归测试：每个文本字段各放一个假密钥，全部必须命中。

---

### 4.2 凭据扫描：3 种常见令牌形态不认识（3-F / 3-G / 3-H）

**怎么复现**

```js
// 3-F：ghp_ 令牌放在已经被扫描的 attempts[].error 里
const task = {
  status: 'infra_failed',
  attempts: [{
    attempt: 1,
    kind: 'infra',
    at: NOW,
    error: 'git push failed with ghp_DEMOabcdefghijklmnopqrstuvwxyz012345',
  }],
  rawOutput: 'demo answer',
};
inspectRun({ tasks: [task] }, {}, { now: NOW });
// → CREDENTIAL_LEAK=false，safeToShare=true
```

- 3-G：`xoxb-123456789012-...` 放在 `logText`，同样 0 命中；
- 3-H：JWT `eyJhbGciOiJIUzI1NiJ9....` 放在 `rawOutput`，同样 0 命中。

**原因**

`SECRET_PATTERNS` 只有 4 条：

- `sk-[A-Za-z0-9_-]{12,}`
- `AIza[0-9A-Za-z_-]{20,}`
- `\bBearer\s+...`
- `(api_key|secret|token|password)\s*[:=]\s*...`

`ghp_`、`xoxb-`、裸 JWT 都不匹配。JWT 只有在前面正好写了 `token=` 或 `Bearer` 时才会被间接抓到。

**后果**

- GitHub PAT、Slack Bot Token、JWT 是三类最常见的「贴进日志就会出事」的凭据，现在全部漏网；
- 报告仍然宣称 `safeToShare=true`，等于给了一次「假阴性」的安全背书。

**建议怎么修**

补模式（只做保守格式匹配，不联网）：

```js
{ id: 'github_pat', source: '\\bgh[pousr]_[A-Za-z0-9]{20,}' }
{ id: 'slack_token', source: '\\bxox[baprs]-[A-Za-z0-9-]{10,}' }
{ id: 'jwt', source: '\\beyJ[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}' }
```

再加一条「未知高熵长串」的可选启发式（长度 + 字符分布），但默认只告警不阻断，避免误报。补完后把 3-F / 3-G / 3-H 直接转成回归用例。

---

### 4.3 长推理：静默 5 分钟不报，真死机被当成「还在想」（1-A）

**怎么复现**

```js
const task = { status: 'running', startedAt: NOW - 360_000, /* ... */ };
const heartbeats = {
  [id]: [
    { at: NOW - 330_000, phase: 'reasoning', seq: 1 },
    { at: NOW - 300_000, phase: 'reasoning', seq: 2 },
  ],
};
inspectRun({ tasks: [task] }, heartbeats, { now: NOW });
// → alerts: []，stalledRunning: 0
```

**实际**

- 最后心跳在 300s 前，已经超过普通阈值 90s；
- 但因为最后一条心跳 `phase='reasoning'` 且心跳数 ≥ 2，`activeLongReasoning=true`，超时阈值被抬到 900s；
- 300s < 900s，直接放过。

**后果**

- 进程真的死了，却能在 reasoning 标签下静默最多 15 分钟不被发现；
- 批量跑批会白占槽位、白烧算力，越晚发现越难补齐；
- 现有 `fault-injection.mjs` 里还有一条用例**明确断言**「长推理静默 600s 不告警」，等于把这个行为固化成了预期。下一轮修 1-A 时必须同步改那条旧用例，否则修完会红。

**建议怎么修**

- 不要只看最后一条心跳的 `phase`。心跳如果此前是每 30s 一次，断档 2~3 个周期就应先报 `SILENT_STALL`；
- 更稳的做法：`reasoning` 心跳带递增的 `seq` / `progress`（token 计数、步骤号），只有进度真的在涨才给宽限；`seq` 不涨就按普通超时处理；
- 保留「单条 reasoning 心跳不获宽限」的现有规则。

---

### 4.4 长推理：心跳不断但总时长 16 分钟，永远不触发上限（1-C）

**怎么复现**

```js
const task = { status: 'running', startedAt: NOW - 960_000, /* ... */ };
const beats = [];
for (let at = NOW - 930_000; at <= NOW; at += 30_000) {
  beats.push({ at, phase: 'reasoning', seq: beats.length + 1 });
}
inspectRun({ tasks: [task] }, { [id]: beats }, { now: NOW });
// → alerts: []，stalledRunning: 0
```

**实际**

- 总时长 960s（16 分钟），已经超过 `longReasoningGraceMs=900_000`（15 分钟）；
- 心跳 32 条，最后一条在 0s 前；
- 当前只算「最后一次心跳距今多久」，`ageMs=0`，所以 0 告警。

**后果**

- 心跳线程活着、工作线程卡死的「僵尸任务」可以永远跑下去：每 30s 一条心跳，永远不触发 15 分钟上限；
- 批量任务永远收不了尾，`auditCompleteness` 也会一直因为 `running` 被硬拦，整批出不了分；
- README 和告警文案都承诺了「长推理有 15 分钟上限」，但实现只限制了「静默时长」，没有限制「总时长」。

**建议怎么修**

- 用 `startedAt` 计算本轮总时长：`totalElapsed = now - startedAt`；
- 一旦 `totalElapsed > longReasoningGraceMs`，无论心跳多新都报 `LONG_REASONING_GRACE_EXCEEDED`，或者先报一条「长推理超时，等待人工确认」；
- 注意：`ledger` 里的 `attemptStarted` 存的是 attempt 序号，不是时间戳，别拿错字段。

---

### 4.5 重复 itemId 被悄悄去重，审计假通过（2-A）

**怎么复现**

```js
auditCompleteness(
  { tasks: [
      scoredTask('demo-suite-a__item-001__round_1'),
      scoredTask('demo-suite-a__item-002__round_1'),
  ] },
  { suites: [{
      suite: 'demo-suite-a',
      itemIds: ['item-001', 'item-001', 'item-002'],
      rounds: 1,
  }] },
);
```

**实际**

```text
ok = true
expectedTasks = 2
blockers = []
```

**原因**

`normalizeSuites` 里直接 `[...new Set(raw.itemIds)]`，重复项在进入期望矩阵之前就消失了。台账里只有 2 条，矩阵也只有 2 条，于是「完整」。

**后果**

- 题目清单被重复粘贴、生成器重复吐题时，审计会把 3 条当成 2 条悄悄放行；
- 分母少了、`avg@k` 变了，却没有任何阻断或 warning，事后无法解释分数为什么和预期差一截；
- 如果重复是「同一题号的两个变体」，那被丢掉的那份连痕迹都没有。

**建议怎么修**

- 在 `normalizeSuites` 里先比较 `raw.itemIds.length` 与去重后的 `Set.size`，不相等就记一条 `DUPLICATE_EXPECTED_TASK` 阻断（或直接抛 `TypeError`）；
- 不要把「去重」当成容错；题目清单的重复应该由人修，而不是工具吞掉；
- 补回归用例：重复 itemId、重复 itemId 跨 suite、大小写不同的 itemId（是否视为重复要明确写进契约）。

---

### 4.6 空 suite 混在正常 suite 里，被静默忽略（2-C-2）

**怎么复现**

```js
auditCompleteness(
  { tasks: [scoredTask('demo-suite-a__item-001__round_1')] },
  { suites: [
      { suite: 'empty-suite', itemIds: [], rounds: 1 },
      { suite: 'demo-suite-a', itemIds: ['item-001'], rounds: 1 },
  ] },
);
```

**实际**

```text
ok = true
expectedTasks = 1
blockers = []
warnings = []
```

**原因**

`normalizeSuites` 只校验 `itemIds` 是字符串数组，空数组合法；`makeExpectedList` 对空 suite 不产生任何槽位，于是它像没出现过一样。

**后果**

- 某个 suite 的题目文件加载失败、解析出 0 条，审计仍会「完整性通过」，最终成绩只覆盖剩下的 suite；
- 发布页看不出少了一整个 suite，`avg@k` 的分母和口径都变了；
- 这比「缺一道题」更隐蔽，因为缺题会触发 `MISSING_TASKS`，空 suite 什么都不会触发。

**建议怎么修**

- `itemIds.length === 0` 时记 `EMPTY_SUITE_ITEMS` 阻断（或至少 warning），并在 `totals` 里单独列出空 suite 名；
- 如果业务上确实允许空 suite，也要显式传 `allowEmptySuites: true`，默认拒绝；
- 补回归用例：只有空 suite（已 HOLD）、空 suite 混正常 suite（当前 EXPOSED）、多个空 suite。

---

### 4.7 时间戳倒流被接受，评分早于开跑（4-D）

**怎么复现**

```js
ledger.openTask({ suite, itemId, round });
ledger.startTask(id, { attempt: 1, at: NOW + 1_000 });
ledger.recordScored(id, { score: 1, attempt: 1, at: NOW - 5_000 });
```

**实际**

```text
applied = true
startedAt = 1796774401000
scoredAt  = 1796774395000
scoredAt < startedAt = true
事件顺序：task_opened@...000 → task_started@...001000 → task_scored@...995000
```

**后果**

- 落盘后任何按时间排序的审计、耗时统计、看门狗 `age` 计算都会失真；
- 严重时一条「未来才开始」的任务会被当成老任务，或者永远算不出正确 duration；
- 事件流不再单调，外部审计无法用时间线自证「先跑后判」。

**建议怎么修**

- 写入入口统一校验 `at`：允许显式传入，但必须 `>= startedAt`（或至少 `>= createdAt`）；
- 不满足时抛 `E_TIME_TRAVEL`，或钳制到 `now` 并在事件里标注 `clamped: true`；
- `scoredAt`、`updatedAt`、`events[].at` 都走同一个校验函数；
- 补回归用例：`at < startedAt`、`at` 为未来时间、`at` 为 `NaN` / 字符串。

---

### 4.8 人工放行后再遇 1 次瞬时失败，直接弹回且文案写错（4-A）

**怎么复现**

```js
const ledger = new TaskLedger({ maxRetries: 3 });
// 连续 3 次 infra 失败 → manual_review
ledger.reopenForManualRetry(id, { approvedBy: 'human:owner', reason: '网关已恢复' });
ledger.startTask(id, { attempt: 4 });
ledger.recordInfraFailure(id, { attempt: 4, error: '瞬断 502', retryable: true });
```

**实际**

```text
放行前：manual_review
放行后再次失败：manual_review
retry.allowed = false
retry.delayMs = null
manualReviewReason = 基础设施失败达到上限 3 次
```

**原因**

`recordInfraFailure` 用「历史上所有 infra 失败总数」判断是否升级：`infraCount = 3 + 1 = 4 >= maxRetries=3`，于是放行后的第一次失败立刻升级。`reopenForManualRetry` 只把状态改回 `queued`，没有重置或分段计数。

**后果**

- 人工批准只买到「再跑一次」；这唯一一次碰到瞬时 502 就立刻弹回 `manual_review`，人得再批一次；
- 网关抖动时会出现「批准—失败—再批准」的死循环；
- `manualReviewReason` 写「达到上限 3 次」，实际已 4 次、放行后只失败 1 次，会误导值班同学以为又连续失败了 3 次。

**设计语义说明**

`reopenForManualRetry` 的 docstring 写的是「显式批准 manual_review 任务再跑一次」，所以「跑一次后失败再回人工」本身可以解释得通。但（a）它没有给任何自动重试预算，（b）reason 的计数文案是错的，这两点仍然是实打实的运维坑。建议下一轮至少修文案；是否给「放行后 1 次自动重试」可以产品上拍板。

**建议怎么修**

- 在 `reopenForManualRetry` 里记录「本轮放行起点」（例如 `manualRetryEpoch` 或 `reopenedAt`），升级判定只看放行后的失败次数；
- 或者显式加 `retryBudgetAfterReopen`（默认 1），放行后允许 1 次自动重试；
- `manualReviewReason` 按放行后的实际次数生成，别写总次数；
- 补回归用例：放行后 1 次失败 → `infra_failed` + `retry.allowed=true`；放行后 3 次失败 → `manual_review`。

---

### 4.9 越界分值不拦，avg@k 变成 499（2-E-4）

**怎么复现**

```js
ledger.recordScored(idA, { score: -1,  attempt: 1 });
ledger.recordScored(idB, { score: 999, attempt: 1 });
auditCompleteness(ledger.toJSON(), { suites: [{ suite, itemIds: [idA, idB], rounds: 1 }] });
```

**实际**

```text
ok = true
avgAtK = 499
warnings = []
```

**说明**

README 明确写了「不规定分数范围，`score` 只要是有限数字即可」，所以这**不是实现跑偏，是设计取舍**。但风险是真实的：

- 一次手滑把 `0.99` 写成 `999`、或把 `0` 写成 `-1`，最终 `avg@k` 直接飞出 `[0,1]`；
- 没有任何 warning，发布页会显示 499 分；
- 对外汇报的数字不可信，事后只能靠人肉翻台账。

**建议怎么修**

- 加一个可配置的 `scoreRange`（评测默认 `[0,1]` 或 `[0,100]`）：
  - `recordScored` / `resolveJudge` 越界直接拒绝；
  - `auditCompleteness` 对快照里的越界值记 `OUT_OF_RANGE_SCORE` warning（或阻断）；
- 如果坚持不设范围，也应在 `avgAtK` 越界时标红，不能静默通过；
- 补回归用例：`-1`、`999`、`0.5`、`0`、`1`、`-0`。

---

## 5. 5,000 槽位 + 10,000 心跳压测数据

测试构造：`perf-suite`，2,500 道题 × 2 轮 = **5,000 个槽位**；每个任务 2 条心跳，共 **10,000 条**；分数为 `0.00–0.99` 的两位小数。

> 下表是一次实跑的数值；同一台机器重复跑会有小幅波动（本次三轮分别在 52–54ms / 29–32ms / 20–23ms 量级），看量级即可，不必对到小数点。

| 项目 | 实测 | 预算 | 结论 |
|---|---:|---:|---|
| `TaskLedger` 写入 5,000 槽位（open + start + score） | **52.6ms** | < 5,000ms | HOLD |
| `toJSON()` 导出 5,000 任务 / 15,000 事件 | 22.2ms | — | 参考值 |
| `inspectRun` 巡检 5,000 任务 + 10,000 心跳 | **31.8ms** | < 5,000ms | HOLD |
| `auditCompleteness` 汇总 5,000 槽位 | **23.0ms** | < 5,000ms | HOLD |
| 平均每个槽位写入成本 | 0.011ms | — | 无卡顿 |
| `avg@k` vs 整数分币参考值 | **5.55e-17** | < 1e-9 | HOLD |
| `recomputeAvgAtK` 复算偏差 | **5.55e-17** | < 1e-9 | HOLD |
| 快照大小 | 约 4.2MB | — | 可接受 |
| heap 增量 | 12.9 → 36.1 MiB（**+23.3 MiB**） | < 512MiB | HOLD |
| RSS | 110.7 MiB | — | 正常 |

**结论**

- 5,000 槽位这个量级对当前实现是「轻松档」：写入、巡检、汇总都在几十毫秒；
- `avg@k` 的浮点精度稳定在 `1e-16` 量级，`recomputeAvgAtK` 与主路径一致；
- 内存增量约 23MiB，没有明显泄漏或膨胀；
- 注意：这是单进程 Node 26 / Windows 的粗测，没有强制 GC；5 万 / 50 万槽位、并发落盘、JSON 反序列化都没有测。

---

## 6. 没测到 / 不能下结论的部分

1. **只测内存态**：没有测多进程并发写、JSON 落盘后再加载、断点续跑的真实竞态；
2. **时间用假时钟**：没有测真实时钟漂移、时区、夏令时、系统时间被校准的情况；
3. **凭据扫描只测给定 6 类形态**：没有做熵检测、base64 编码、分段拼接、摩斯码等绕过；
4. **没有测网络 / 容器 / 真实 judge**：所有异常都是构造出来的；
5. **没有测 5 万 / 50 万槽位**：5,000 槽位是本次的基准，外推需要重新压；
6. **看门狗的严格只读性**没有在本脚本重复 deep-freeze 测试（原 38 条已覆盖），本轮不重复；
7. **`tests/extreme-stress.mjs` 不是 CI 门禁**：它固定退出码 0，方便当体检报告跑；如果要当门禁，需要外层 wrapper 检查 `EXPOSED=0`。

---

## 7. 下一轮修复顺序建议

### P0（先修，别放量）

1. **凭据扫描字段补全 + 模式补全**（3-B ~ 3-H）
   - 文件：`src/watchdog.mjs`
   - 改动：统一文本字段清单；补 `ghp_` / `xoxb-` / JWT；`safeToShare` 在字段未扫完时不得为 true。
2. **长推理双条件**（1-A / 1-C）
   - 文件：`src/watchdog.mjs`
   - 改动：心跳节奏断档检测 + 总时长上限；`reasoning` 心跳带递增 progress 才给宽限。
   - 注意：同步修改 `tests/fault-injection.mjs` 里「长推理静默 600s 不告警」的旧断言。

### P1（下一轮一起修）

3. **重复 itemId / 空 suite**（2-A / 2-C-2）
   - 文件：`src/qcAuditor.mjs`
   - 改动：`normalizeSuites` 不再静默去重；空 suite 记阻断或 warning。
4. **时间戳单调性**（4-D）
   - 文件：`src/ledger.mjs`
   - 改动：统一 `at` 校验 / 钳制；`scoredAt` 不得早于 `startedAt`。
5. **人工放行的重试预算与文案**（4-A）
   - 文件：`src/ledger.mjs`
   - 改动：放行后重新计数；`manualReviewReason` 按放行后次数生成。

### P2（可排期）

6. **可配置分数范围**（2-E-4）
   - 文件：`src/ledger.mjs` + `src/qcAuditor.mjs`
   - 改动：`scoreRange` 选项；越界拒绝或 warning。
7. **超长字符串上限**（4-E 目前 HOLD，但无上限）
   - 文件：`src/ledger.mjs`
   - 改动：可选的 `maxErrorChars` / `maxRawOutputChars`，超限截断并标注，避免 10MB 日志驻留内存。

---

## 8. 复现方式

```bash
cd eval-watchtower

# 本轮极端压测（31 项，退出码 0）
node tests/extreme-stress.mjs

# 原有 38 条故障注入（应保持 38/38）
node tests/fault-injection.mjs
```

产物：

- `tests/extreme-stress.mjs`：本轮 31 个用例的脚本；
- `docs/extreme-test-round1.md`：本报告。

**脱敏声明**：所有 suite、item、密钥、分数均为虚构样例；没有读取 `learning-map` 或 `career-growth-kit` 下的其他目录，没有联网，没有写任何业务数据。
