# eval-watchtower 第 2 轮极端测试报告

> 一句话结论：**第 2 轮 28 个对抗用例，15 个 HOLD、13 个 EXPOSED（P0×2、P1×7、P2×4）。**
> 最要命的是两类：**人工审批字段/事件日志里的明文凭据完全不在扫描范围（P0）**，以及**人工放行后看门狗仍按首次开跑时间算总时长，会把健康任务误报成僵尸（P1）**。
> 本轮**只测不改**：`src/` 五个文件哈希与测试前完全一致，原有 38 项 + 31 项测试零破坏，只新增一个测试脚本和这份报告。

- 测试日期：2026-12-09（北京时间）
- 测试对象：`eval-watchtower/`（本地仓库根目录）
- 运行环境：Windows，Node v26.14.0
- 数据边界：100% 虚构样例，零外部依赖，未触碰 `learning-map` 或 `career-growth-kit` 下其他目录
- 复现入口：`node tests/extreme-stress-round2.mjs`（脚本固定退出码 0，EXPOSED 是体检结论，不是脚本崩溃）

---

## 一、结果总览

| 组别 | 对抗主题 | HOLD | EXPOSED |
| --- | --- | ---: | ---: |
| 第 1 组 | 二阶状态切换与审批闸门绕过 | 3 | 1 |
| 第 2 组 | 凭据扫描对抗与绕过（含防误伤） | 3 | 8 |
| 第 3 组 | 开跑门禁、配置 diff 与主键边界 | 3 | 3 |
| 第 4 组 | 乱序心跳与僵尸伪装 | 2 | 1 |
| 第 5 组 | QC 审计与 JSON 序列化往返 | 4 | 0 |
| **合计** | 28 个用例 | **15** | **13** |

严重度口径：

- **P0（先修）**：会把明文凭据带进可分享产物，或让安全结论本身说假话。
- **P1（本轮就值得排期）**：会导致错误运维动作、关键检测缺失，或真实密钥被漏扫。
- **P2（边界/误报/一致性）**：不直接泄密，但会让结论依赖写法或产生噪音。

---

## 二、第 2 轮真正扛住的（HOLD，15 项）

| 编号 | 对抗场景 | 实测结论（大白话） |
| --- | --- | --- |
| 02 | `manual_review` 下直接调 `startTask` | 被拒绝：返回 `applied=false (terminal_state)`，状态仍是 `manual_review`，尝试数不变，**没有绕过人工审批**。 |
| 03 | 连续两轮人工放行 | 第一次放行后基线 3/预算 3，第二次放行后基线 6/预算 3；本轮内 1、2 次失败允许自动重试，第 3 次再次转人工；下一次尝试号为 7，文案写清"本轮 3 次、历史累计 6 次"。 |
| 04 | `judge_pending` 下乱调四个写操作 | `startTask` 抛 `E_JUDGE_ONLY`，另外三个写操作都抛 `E_JUDGE_PENDING`；`rawOutput`、`judgeAttempts`、`score` 原样保留，模型答案没有被改判或清零。 |
| 06 | `sk-ant-` / `sk-proj-` 新前缀 | 都能被现有 `sk_key` 规则抓到，两处都命中。 |
| 13 | `Bearer` 后接 Tab、以及 JSON 转义字符串 | `Bearer\t...` 命中 `bearer_token`；`{"token":"sk-proj-..."}` 命中 `sk_key`，没有因为转义或空白字符漏掉。 |
| 14 | 正常长哈希 / 数学公式 / `task_id` / 短 `sk-` 断词 / 普通 URL | 全部 0 命中，`safeToShare=true`，没有误伤正常评测日志。 |
| 16 | `./fixtures/a.jsonl` 与 `fixtures\a.jsonl` | 两种写法都规范化为同一路径并通过；两种写法同时出现时抛 `E_DUPLICATE_PATH`，重复路径保护有效。 |
| 18 | `NaN` / `null` / 数组顺序 / 数组内嵌套对象 | 不崩溃；`NaN` 与 `null` 都识别为显式覆盖；`["a","b"]` 与 `["b","a"]` 的顺序变化、数组内对象变化都能识别；相同嵌套值不误报。 |
| 20 | 合法主键双向可逆 + 非法输入 | 含下划线、点、短横线的 5 组合法主键全部 `parseTaskId(makeTaskId(...))` 还原一致；中文、空格、双下划线都被 `E_INVALID_ID` 严格拒绝。 |
| 22 | 倒序心跳 + 未来时间戳心跳 | 倒序传入时按最新一条判活，不误报 `SILENT_STALL`；未来时间戳的 `ageMs` 夹到 0，不出现负数、不崩溃。 |
| 24 | 深度冻结的 8 类文本字段台账 + 心跳 | 零抛错、输入 JSON 前后逐字节一致、`readOnly=true`，只读承诺成立。 |
| 25 | 完整混合台账 JSON 往返 | `inspectRun` 与 `auditCompleteness` 的完整输出在内存态与往返态下逐字节一致，没有丢字段或类型漂移。 |
| 26 | 同名 suite 重复 vs 跨 suite 同名题号 | 同名 suite 重复被 `DUPLICATE_EXPECTED_TASK` 硬拦截；不同 suite 共用 `q1` 正常放行，`avg@k=0.5`。 |
| 27 | 脏类型分数 `"1"` / `true` / `null` / `[]` | 四个全部记 `INVALID_SCORE`（count=4），`avgAtK=null`、`canPublish=false`，没有隐式转数字。 |
| 28 | `scoreRange [0,100]` 与 `null` | `[0,100]` 下 85 正常出分、101 被 `OUT_OF_RANGE_SCORE` 拦截；`null` 下 -5 和 200 放行，`NaN`/`Infinity` 仍被 `INVALID_SCORE` 拦截。 |

**这轮 HOLD 的含金量**：审批闸门、两轮放行的预算/基线、`judge_pending` 保护、JSON 往返、QC 脏分数和自定义分数范围都扛住了二阶组合攻击；心跳乱序和未来时钟也没有把看门狗弄崩。

---

## 三、第 2 轮撞出的新漏洞（EXPOSED，13 项）

### P0（先修，安全结论会说假话）

#### E-01 [10] 人工放行的 `approvedBy` 明文凭据完全没被扫描

- **复现**：任务连续基础设施失败进入 `manual_review` 后，调用
  `reopenForManualRetry(id, { approvedBy: 'sk-ant-api03-ApprovedBySecret001', reason: 'gateway fixed' })`，
  再对 `ledger.toJSON()` 跑 `inspectRun`。
- **实际**：`redaction.totalMatches=0`、`safeToShare=true`；但 `manualReviewApprovedBy` 字段和 `events` 里都躺着完整明文。
- **后果**：台账是准备给人看、给工单贴、给复盘归档的产物。一旦审批人把密钥误粘进 `approvedBy`，工具会明确告诉你"可以安全分享"，然后明文跟着台账一起出门。
- **修法**：凭据扫描来源补上 `manualReviewApprovedBy`，并把 `events[]` 里所有字符串字段（至少 `reason`、`approvedBy`、`error`）纳入扫描；更稳的做法是对 `toJSON()` 做一次深度文本遍历，而不是靠字段白名单。

#### E-02 [11] 人工放行 `reason` 里的凭据，任务转 `scored` 后仍留在 `events` 里，但扫描已归零

- **复现**：`reopenForManualRetry(..., reason: 'rotate sk-proj-ReasonSecret0001 done')` → `startTask` → `recordScored`。`recordScored` 会把 `manualReviewReason` 清成 `null`，但 `events` 里的 `manual_review_reopened.reason` 仍在。
- **实际**：`totalMatches=0`，`events` 中明文仍在，`manualReviewReason=null`。
- **后果**：这是典型的"二阶状态切换"绕过——放行当下也许还能扫到 `manualReviewReason`，一旦任务正常判分，唯一被扫描的字段被清空，历史事件里的密钥反而永久留存且不再告警。
- **修法**：同 E-01，扫描必须以"台账里所有会持久化的文本"为准，尤其是 `events`；不能依赖会被状态机清空的任务字段。

### P1（会导致错误运维动作或关键检测缺失）

#### E-03 [01] 人工放行后看门狗仍按首次 `startedAt` 算总时长，健康任务被误报僵尸

- **复现**：`t=0` 开跑并失败 3 次 → `manual_review`；`t=1200s` 人工放行；`t=1210s` 第 4 次开跑；`t=1220s` 发两条新鲜 `reasoning` 心跳；`now=1220s` 检查。
- **实际**：报 `LONG_REASONING_GRACE_EXCEEDED`，`totalElapsed=1,220,000ms`；台账 `startedAt` 仍是首次的 `0`。心跳年龄其实是 0 秒。
- **后果**：只要一个任务历史上折腾超过 15 分钟，人工修好并放行后，它一开跑就会被判"总时长超限"的 critical 告警。值班看到 `needsHumanReview=true`，很可能去杀掉一个刚启动、完全健康的任务；放行次数越多，噪音越大。
- **修法**：`reopenForManualRetry` 时把 `startedAt` 置空或新增 `cycleStartedAt`，让新周期重新计时；看门狗优先用"当前放行周期的开始时间"算 `totalElapsed`，首次开跑时间另存为审计字段。

#### E-04 [05] AWS `AKIA...` 访问密钥漏扫

- **复现**：`inspectRun([], null, {logText: 'AKIAZ7Q2XWPLM4RT9YVB'})`。
- **实际**：0 命中，`safeToShare=true`。
- **后果**：AWS 访问密钥是最常见、也最容易被扫描器漏掉的云凭据；现在这份工具对它是"睁眼瞎"。
- **修法**：增加 `\b(?:AKIA|ASIA)[0-9A-Z]{16}\b` 规则，并给出 `aws_access_key` 标签。

#### E-05 [07] HuggingFace `hf_` 令牌漏扫

- **复现**：`logText='hf_QwErTyUiOpAsDfGhJkLzXcVbNm123456'` → 0 命中。
- **后果**：评测场景经常下载模型/数据集，`hf_` 令牌出现在日志里很现实。
- **修法**：增加 `\bhf_[A-Za-z0-9]{20,}\b`。

#### E-06 [08] PEM 私钥块漏扫

- **复现**：`-----BEGIN PRIVATE KEY----- ... -----END PRIVATE KEY-----` 整段 → 0 命中。
- **后果**：这是最不该漏的一类；一旦进日志，等于把私钥原文交出去。
- **修法**：增加跨行规则 `-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----[\s\S]+?-----END (?:RSA |EC |OPENSSH )?PRIVATE KEY-----`，并保证脱敏时整段替换。

#### E-07 [09] URL 内嵌账号密码漏扫

- **复现**：`https://demoUser:demoPass123456@api.example.test/v1` → 0 命中。
- **后果**：网关地址、代理地址、数据库/对象存储 URL 经常把账密写在 `user:pass@` 里；这类凭据既不会被 `sk-` 规则抓到，也不符合 `password=` 赋值形态。
- **修法**：增加 `\b[a-z][a-z0-9+.-]*://[^/\s:@]+:[^/\s@]+@` 规则，命中后只保留协议与主机。

#### E-08 [12] 心跳附加字段完全没进凭据扫描

- **复现**：心跳对象 `{ at, phase:'reasoning', seq:2, note:'sk-ant-api03-HeartbeatSecret01' }` → `totalMatches=0`，`scannedSources=0`。
- **后果**：心跳是执行器自己写的，常常带 `note`、`message`、`lastLine` 之类的调试文本；工具承诺"只读台账、心跳与日志"，但实际只扫台账和显式传入的日志。
- **修法**：对每个心跳条目做深度字符串遍历，把心跳来源计入 `scannedSources`；`phase` 以外的字符串字段也要覆盖。

#### E-09 [23] `seq` 长期停滞的僵尸任务完全放过

- **复现**：每 30 秒发一条心跳，连续 11 条 `seq` 都是 1，`phase` 一直是 `reasoning`，持续 5 分钟；最后一条心跳很新鲜，总耗时 300 秒（未到 900 秒宽限）。
- **实际**：零告警，`stalledRunning=0`。`seq` 在归一化时被保留，但后续判定从未使用。
- **后果**：心跳线程卡死、每轮重发同一条 `seq` 的"假活"任务会被当成健康任务；这正好是"心跳活着不等于任务在推进"的反面案例。
- **修法**：按任务记录 `lastSeq` 与 `lastProgressAt`；当 `seq` 在 N 条心跳内不增长，或同一 `seq` 持续超过阈值（建议默认 120–180 秒）时，给出 `PROGRESS_STALLED` 告警；该告警应独立于 `SILENT_STALL` 和总时长宽限。

### P2（边界、误报与一致性）

#### E-10 [15] 普通英文 `risk-assessment-*` 被当成 `sk-` 密钥

- **复现**：`安全评审覆盖 risk-assessment-framework 与 risk-scoring-policy 两个维度` → 2 处 `sk_key` 命中，`safeToShare=false`。
- **原因**：`sk-[A-Za-z0-9_-]{12,}` 允许 `sk-` 后面接任意字母/短横线，`risk-assessment-framework` 里的 `sk-assessment-framework` 刚好满足。
- **后果**：不泄密，但会产生"狼来了"：正常评审报告被标成凭据泄露，团队会逐渐忽略 `CREDENTIAL_LEAK`。
- **修法**：把通用 `sk-` 规则收紧为"`sk-` 后至少 16 位且不含短横线"，再单独保留 `sk-ant-`、`sk-proj-` 的专用规则；或对 `risk-`、`task-sk-` 等英文断词加排除。

#### E-11 [17] `..` 穿越路径不折叠：同一文件被当成两个身份

- **复现**：
  1. `verifyFreezeManifest({'fixtures/../fixtures/a.jsonl': 'A'}, {'fixtures/a.jsonl': sha256('A')})` → `ok=false`（missing 1 + unexpected 1），**同一文件被误判不一致**。
  2. 两种写法同时传入、清单也同时列两条 → `ok=true`、`checkedFiles=2`，**重复路径检测被绕过**。
- **后果**：冻结校验结果取决于路径怎么写，而不是文件内容；更糟的是"同一逻辑文件出现两次"这种本应硬拦截的情况被放行。
- **修法**：规范化时按段折叠 `.`/`..`（并拒绝逃出根目录的路径），在折叠后再做重复检测；如需保留原始写法，另存 `originalPath` 供审计。

#### E-12 [19] `__proto__` 键让 `resolved` 静默丢字段、原型被改写

- **复现**：`diffSamplingConfig({temperature:0.7}, JSON.parse('{"__proto__":{"polluted":true},"constructor":{"x":1},"temperature":0.9}'))`。
- **实际**：`resolved` 没有自有 `__proto__` 字段，`Object.getPrototypeOf(resolved)` 被改成 `{polluted:true}`（`resolved.polluted === true`）；`constructor` 保留；`Object.prototype` 没有被污染。
- **后果**：`snapshot`/`added` 里明明记录了 `__proto__.polluted`，`resolved` 里却读不到自有字段，反而通过原型"继承"到 `polluted=true`；下游若用 `resolved.xxx` 判断配置，会被原型链误导。目前不是全局原型污染，但属于同一类隐患。
- **修法**：合并时用 `Object.create(null)` 或 `Map` 承载结果；显式跳过/拒绝 `__proto__`、`constructor`、`prototype` 三个键，并给出 `E_INVALID_CONFIG` 或 warning。

#### E-13 [21] `parseTaskId` 静默接受歧义主键与非规范 round

- **复现**：
  - `parseTaskId('a__b__c__round_1')` → `{suite:'a__b', itemId:'c', round:1}`。但 `makeTaskId('a__b','c',1)` 会因 `__` 被拒；同理 `('a','b__c')` 也会被拒。这个字符串有两种拆分，却被静默接受。
  - `parseTaskId('math__q1__round_007')` → `round=7`，回写为 `math__q1__round_7`，与原串不一致。
- **后果**：依赖 `parseTaskId` 做去重/路由的组件，可能把同一个逻辑任务当成两个不同 `task_id`（`round_7` 与 `round_007`），或对歧义主键做出与生成端不同的拆分。
- **修法**：解析时显式要求 `suite`/`itemId` 不含 `__`（含则返回 `null`），round 限定 `[1-9]\d*`；或在文档中明确 `parseTaskId` 只保证接受 `makeTaskId` 的输出，并对非规范输入抛 `E_INVALID_ID`。

---

## 四、给不写代码的人：最严重的 3 件事

1. **审批人把密钥粘进"批准人"栏，工具会说"可以安全分享"（P0）。**
   密钥会同时留在台账字段和事件日志里；更隐蔽的是，任务后来正常判分时，唯一被扫描的"复核原因"会被清空，事件里的明文却永远留着。对外发台账前，这两处必须先补扫描。

2. **人工修好并放行的任务，一开跑就可能被报"僵尸任务"（P1）。**
   看门狗还在用第一次开跑的时间算总时长。一个折腾了 20 分钟才修好的任务，第 4 次刚跑 10 秒、心跳新鲜，也会立刻报 critical 超时。值班可能因此杀掉完全健康的任务。

3. **四类真实凭据形态完全漏扫，心跳里的密钥也看不见（P1）。**
   AWS `AKIA...`、HuggingFace `hf_...`、PEM 私钥块、URL 里的 `user:pass@` 都不在规则里；心跳的 `note` 等附加字段根本没进扫描范围。这几类恰恰是评测日志里最常出现的。

---

## 五、基线复跑与零改动证明

在目标目录依次实跑，三条命令**退出码均为 0**：

| 命令 | 结果 |
| --- | --- |
| `node tests/extreme-stress-round2.mjs` | 28 项 → **HOLD 15 / EXPOSED 13**（P0 2、P1 7、P2 4） |
| `node tests/extreme-stress.mjs` | **31 项 → HOLD 31 / EXPOSED 0**，第 1 轮修复未被打破 |
| `node tests/fault-injection.mjs` | **38 通过 / 0 失败 / 共 38**，原基线全绿 |

`src/` 五个文件与测试前基线逐字节一致（SHA-256 前 16 位对照，完整哈希见下表）：

| 文件 | 测试前 | 测试后 | 结论 |
| --- | --- | --- | --- |
| `src/cli.mjs` | `258471E2171AEA8B` | `258471E2171AEA8B` | 未改 |
| `src/index.mjs` | `2E326A928AEC3DCD` | `2E326A928AEC3DCD` | 未改 |
| `src/ledger.mjs` | `5D1A3F30B3446BCE` | `5D1A3F30B3446BCE` | 未改 |
| `src/qcAuditor.mjs` | `D1016AAF62338919` | `D1016AAF62338919` | 未改 |
| `src/watchdog.mjs` | `4D626EAAFA4A3381` | `4D626EAAFA4A3381` | 未改 |
| `tests/extreme-stress.mjs` | `2355356D0A7A5B17` | `2355356D0A7A5B17` | 未改 |
| `tests/fault-injection.mjs` | `D3E62ADDB8D09B30` | `D3E62ADDB8D09B30` | 未改 |

本轮**只新增**：

- `tests/extreme-stress-round2.mjs`（零依赖 ESM，36.8 KB，固定退出码 0）
- `docs/extreme-test-round2.md`（本报告）

---

## 六、修复优先级建议（本轮不实施）

1. **P0**：补扫 `manualReviewApprovedBy` 与 `events[]` 全部字符串字段，先把"safeToShare 说假话"堵住。
2. **P1**：人工放行时重置周期起点，修掉 1-A 的 `LONG_REASONING_GRACE_EXCEEDED` 误报。
3. **P1**：补齐 AWS / HuggingFace / PEM / URL 账密四类凭据规则，并把心跳文本纳入扫描。
4. **P1**：用 `seq` 停滞识别"心跳线程假活"，单独输出 `PROGRESS_STALLED`。
5. **P2**：路径折叠 `..`、`diffSamplingConfig` 的危险键处理、`parseTaskId` 的歧义/非规范拒绝，以及收紧 `sk-` 规则避免 `risk-assessment-*` 误报。

---

## 七、本轮边界与未验证项

- 本轮只证明这 28 条攻击路径的行为；**并发写盘、真实进程 kill、超大日志/台账、跨机器时钟漂移**未覆盖。
- 所有凭据均为虚构样例，未连接任何真实服务、未读取任何真实密钥。
- `EXPOSED` 是测试结论，不是脚本失败；脚本按设计固定退出码 0，方便串行体检。
