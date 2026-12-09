# eval-watchtower

[![CI](https://github.com/fezzedcreebz-prog/eval-watchtower/actions/workflows/ci.yml/badge.svg)](https://github.com/fezzedcreebz-prog/eval-watchtower/actions/workflows/ci.yml)
![Node >= 18](https://img.shields.io/badge/node-%3E%3D18-brightgreen)
![零依赖](https://img.shields.io/badge/dependencies-0-blue)
![License: MIT](https://img.shields.io/badge/license-MIT-green)

[English](./README.md) | **简体中文**

> 零外部依赖的 LLM 批量评测 **「台账 + 只读看门狗 + 完整性 QC」** 工具包，并内置经两轮红队复测的 Agent Skill（`eval-pipeline-architect`）。  
> 用一套可验证的状态机与质量门禁，堵住大模型批量评测里最常见的三类事故：**有效槽位被误判、静默卡死/假活被漏报或误杀、判分未完成就出分**。

`eval-watchtower` 仅使用 Node.js 标准库（`node:crypto` / `node:fs` / `node:fs/promises`），**无需 `npm install`、无需 Docker、不联网、不调用模型、不写数据库**。仓库内所有演示与样例数据均为虚构的 `demo-suite-a` / `item-001`。

---

## 仓库里包含什么？（一体两面）

1. **可运行的质检工具（`src/`）**：纯 Node.js 命令行与库，支持直接读取本地跑批目录完成「SHA-256 冻结校验 → 采样参数逐字段 diff → 只读看门狗与递归脱敏 → 完整性矩阵硬拦截与可复算 `avg@k`」。
2. **配套 Agent Skill（`skills/eval-pipeline-architect/SKILL.md`）**：可直接装进 Claude / Gemini / Cursor / OpenMausBot 等 AI 助手的评测架构方法论（v2.1），历经两轮 7 个极端对抗场景红队体检打磨，并附完整测试报告（`docs/` 与 `skills/.../docs/`）。

---

## 为什么需要它

批量评测（跑题 / 判分 / 多轮取平均）看起来只是「循环调用模型」，真正的事故却集中在口径与状态管理：

| 常见事故 | 直接后果 | 本工具的处理 |
|---|---|---|
| 模型正常回答但格式不合规，被平台误判成「无效执行」 | 有效槽位被当成无效，触发大量无意义补跑；反复重跑直到模型碰巧吐对格式，分数虚高、真实短板被掩盖 | 单列 `format_error_zero`：**有效槽位、直接 0 分、永不自动重跑** |
| 网关 429 / 容器挂死，被记成 0 分 | 分数被基础设施污染，模型背锅 | 单列 `infra_failed`：**无效槽位、绝不记 0 分**、有限退避，超限转人工 |
| Judge 服务挂了，结果被记 0 分或整轮重跑 | 原答案丢失、重复计费、结果不可复核 | 单列 `judge_pending`：**保留原答案、绝不判 0**，只做增量补判 |
| 用「运行了多久」一刀切判断卡死，或把心跳超时粗暴调成 20 分钟 | 正常长思考被误杀，或者真死机 / `seq` 卡死假活迟迟不报警 | 只读看门狗执行 **心跳新鲜度（90s）+ `seq` 进度推进 + 当前周期总时长上限（15min）** 三项独立检查 |
| 缺题 / 重题 / 空 suite / 还有 pending 就出平均分 | 成绩不可复现，复盘或汇报时无法自证 | 完整性矩阵硬拦截，完整后才输出可复算的 `avg@k` |

---

## 核心设计

### 1. 幂等任务主键

```text
task_id = <suite>__<itemId>__round_<round>
例：demo-suite-a__item-001__round_2
```

- `suite` / `itemId` 不允许包含 `__`，`round` 仅接受 `[1-9]\d*`（拒绝 `round_007` 前导零），保证生成与解析严格无歧义、双向可逆；
- 同一 `task_id` 在台账中只会有一条记录；
- 同一次解题尝试可用 `attempt` 号重复上报，重复投递会写一条 `attempt_duplicate_ignored` 事件并忽略，不会重复计分或重复累计失败次数。

### 2. 三分类失败状态机

| 失败类型 | 判定条件 | 有效槽位 | 分数 | 是否自动重跑 | 恢复动作 |
|---|---|---|---|---|---|
| `infra_failed` | 网关超时、429/5xx、容器崩溃、进程挂死 | **否** | **不记 0 分**（`score=null`） | 允许，指数退避，`maxRetries=3` | 超限转 `manual_review`，人工确认后显式重开并重置本轮周期 |
| `format_error_zero` | 模型完成推理，但输出格式不合规、答案无法提取 | **是** | **固定 0 分** | **严禁** | 无；保留原始输出供人工抽查（占比 >20% 触发 Prompt/提取器预警） |
| `judge_pending` | 判分服务 / 判分解析异常 | 是（答案已保留） | **不记 0 分**（`score=null`） | 不重跑解题 | 仅对 pending 项增量补判 |
| `scored` | 正常完成判分 | 是 | 记录 `score`（默认 `[0, 1]`） | 终态 | 记录 `rawOutput`、`judgeVersion`、attempt 历史 |

### 3. 独立只读看门狗

`inspectRun(ledgerState, heartbeats, options)` 的硬约束：

- **只读**：内部先克隆入参，绝不修改台账 / 心跳；返回值 `readOnly: true`、`autoActions: []`；
- **不自动重跑、不自动补判、不自动熔断、不改分**：所有告警的 `autoAction` 都是 `none`，只给建议；
- **三项独立检查防误报也防漏报**：心跳超时（默认 90s）立即 `SILENT_STALL`（不因长推理放宽）；带 `seq` 的心跳长期不增长报 `PROGRESS_STALLED` 抓假活；当前放行周期（`cycleStartedAt`）总时长超过 15 分钟报 `LONG_REASONING_GRACE_EXCEEDED`；
- **去重**：每条告警有稳定的 `fingerprint`（不含时间戳），同轮重复条件合并 `occurrences`，跨轮可用 `seenFingerprints` 抑制；
- **全对象递归脱敏**：深度遍历台账全部字段与 `events[]`、心跳全部字符串字段、显式日志，覆盖 `sk-`（带词边界防误伤 `risk-assessment-*`）、`AIza`、`Bearer`、AWS `AKIA/ASIA`、HuggingFace `hf_`、GitHub `gh[pousr]_`、Slack `xox[baprs]-`、JWT、PEM 私钥块、URL 内嵌账密等模式；输出统一打码 `[REDACTED]`，绝不回显原文。

告警类型：

| 代码 | 触发条件 | 建议 |
|---|---|---|
| `SILENT_STALL` | 运行中任务心跳超时（默认 >90s） | 人工检查进程；确认卡死后按 infra 记录，不记 0 分 |
| `PROGRESS_STALLED` | 心跳仍新鲜，但带 `seq` 的心跳停留在同一值超过阈值（默认 180s，且至少 3 条） | 检查工作线程是否仍在推进；`seq` 不增长时不能仅凭心跳判定健康 |
| `LONG_REASONING_GRACE_EXCEEDED` | 当前放行周期总时长超过宽限上限（默认 15min） | 人工检查；防止用「长推理」标签永久掩盖卡死 |
| `CIRCUIT_BREAKER_RECOMMENDED` | 连续 infra 失败达到阈值，或最近尝试中 infra 占比过高 | 人工确认网关后再决定熔断/暂停，看门狗不自动执行 |
| `JUDGE_BACKLOG` | `judge_pending` 条数或最老等待时长超阈值 | 判分恢复后仅补判 pending，不重跑解题 |
| `PROMPT_OR_EXTRACTOR_SUSPECT` | 有效槽位中格式错占比 > 20% | 抽查 prompt / 输出约定 / 提取正则，严禁为提分自动重跑 |
| `CREDENTIAL_LEAK` | 台账、事件、心跳或日志命中凭据模式 | 轮换密钥、清理产物；告警本身已脱敏且 `safeToShare=false` |

### 4. 完整性 QC 与可复算 `avg@k`

`auditCompleteness(ledgerState, expectedSuiteSpec)` 先做矩阵校验：

- `items × rounds` 是否完整；
- 输入清单是否含重复 `itemId` 或 0 题空 suite（均默认硬拦截）；
- 台账是否有重复 `task_id` 或范围外任务；
- 是否还存在 `infra_failed` / `manual_review` / `judge_pending` / 未跑完的任务，或越界 / 非数字脏分数；
- `format_error_zero` 合法计入有效槽位（0 分）。

任何一项不满足，返回 `ok: false, canPublish: false, avgAtK: null`；完整后才计算 `S_k` 与 `avg@k = mean(S1, ..., Sk)`，并附逐槽位明细支持独立复算。

---

## 架构图

```mermaid
flowchart TD
    A["本地题目目录 + runner 版本"] --> A2["collectDatasetFiles<br/>递归扫描 / 越界与大小防护"]
    A2 --> B["verifyFreezeManifest<br/>SHA-256 冻结校验"]
    B -->|哈希不符 / 缺文件 / 多文件| X["拒绝开跑<br/>不产生任何费用"]
    B -->|一致| C["diffSamplingConfig<br/>逐字段覆盖快照"]
    C --> D["批量跑批 / 判分"]

    D --> E[("TaskLedger<br/>幂等 task_id + 三分类状态机")]
    E --> F["inspectRun<br/>独立只读看门狗 + 递归脱敏"]
    F -->|"结构化告警 + fingerprint 去重"| H{"人工闸门"}

    H -->|仅补判| I["resolveJudge<br/>只处理 judge_pending"]
    H -->|仅补跑| J["reopenForManualRetry<br/>重置新周期 + 仅处理 infra"]
    I --> E
    J --> D

    E --> G["auditCompleteness<br/>items × rounds 完整性"]
    G -->|缺题 / 重题 / 空suite / 未决| Y["硬拦截<br/>avg@k = null"]
    G -->|完整| Z["avg@k<br/>S1..Sk 可复算"]
```

---

## 快速开始

要求：**Node.js >= 18**（使用 `structuredClone`），无需安装任何依赖。

```bash
# 1. 一键运行完整 CI 门禁（139 项测试 + 真实目录巡检 + 演示 + 仓库合规扫描）
node scripts/ci-check.mjs

# 2. 真实本地目录巡检（冻结 → diff → 看门狗 → QC / avg@k）
node src/cli.mjs inspect --dir examples/sample-run

# 3. 端到端中文演示（纯内存，不联网、不写文件）
node src/cli.mjs demo

# 4. 生成任意题目目录的 SHA-256 冻结清单
node src/cli.mjs freeze --dataset examples/sample-run/dataset --out examples/sample-run/manifest.json
```

npm 脚本快捷方式（同样零安装）：

```bash
npm run ci            # 完整本地 CI 门禁（与 GitHub Actions 完全一致）
npm run test:all      # 全部 139 项测试（38 基线 + 31 一轮 + 28 二轮 + 42 文件层）
npm run inspect:sample
npm run demo
```

### 真实本地目录约定（`inspect --dir <runDir>`）

```text
<runDir>/
├── dataset/                 # 题目文件（支持多层目录）
├── manifest.json            # freeze 生成的 { files: { 相对路径: sha256 } }
├── config-defaults.json     # runner 默认参数
├── config-target.json       # 本次目标参数
├── suite-spec.json          # 期望 suite / itemIds / rounds
├── ledger.json              # 台账快照
├── heartbeats.json          # 心跳快照
└── runner.log               # 运行日志（可选；有则参与凭据扫描）
```

- 传 `--out report.json` 时以「同目录临时文件 → fsync → rename」原子写出脱敏报告，不含明文凭据与本机路径；
- 退出码：`0` 全部通过；`3` QC 未通过；`4` 疑似凭据泄露；`5` 冻结校验失败（方便直接接入 CI 门禁）。

---

## 作为库使用

```js
import {
  TaskLedger,
  verifyFreezeManifest,
  assertFrozen,
  diffSamplingConfig,
  inspectRun,
  auditCompleteness,
  assertPublishable,
} from './src/index.mjs';

const freeze = verifyFreezeManifest(files, expectedHashes);
assertFrozen(freeze);
const diff = diffSamplingConfig(runnerDefaults, targetConfig);

const ledger = new TaskLedger({ maxRetries: 3 });
ledger.openTask({ suite: 'demo-suite-a', itemId: 'item-001', round: 1 });
ledger.startTask('demo-suite-a__item-001__round_1', { attempt: 1 });
ledger.recordScored('demo-suite-a__item-001__round_1', {
  score: 1,
  rawOutput: '<answer>42</answer>',
  judgeVersion: 'judge@v1.1',
});

const alerts = inspectRun(ledger.toJSON(), heartbeats, { now: Date.now() });
const qc = auditCompleteness(ledger.toJSON(), {
  suites: [{ suite: 'demo-suite-a', itemIds: ['item-001'], rounds: 1 }],
});
assertPublishable(qc);
```

---

## 内置 Agent Skill：`eval-pipeline-architect`

仓库同步附带了一份可直接给 AI Coding / 评测设计助手使用的 Skill：

- **[skills/eval-pipeline-architect/SKILL.md](./skills/eval-pipeline-architect/SKILL.md)**（v2.1 终稿）
- 覆盖：L0–L3 分级适用边界、四道开跑门禁（含 1 题 × 2 次续跑探针）、三分类失败语义与 >20% 格式错异常闭环、看门狗三项独立检查、高压催进度合规替代方案、全对象递归脱敏门槛、P50/P90 双口径成本公式及一页纸验收模板。
- 两轮 7 场景红队体检与复测记录见 [skill-redteam-round1.md](./skills/eval-pipeline-architect/docs/skill-redteam-round1.md) 与 [skill-redteam-round2.md](./skills/eval-pipeline-architect/docs/skill-redteam-round2.md)。

---

## 测试覆盖与 CI 门禁（139 项全绿）

每次 push / PR 均通过 `.github/workflows/ci.yml` 在 **Ubuntu 与 Windows × Node 20 / 22** 矩阵上自动执行 `node scripts/ci-check.mjs`：

| 套件 | 命令 | 用例数 | 覆盖重点 |
|---|---|---:|---|
| 故障注入基线 | `node tests/fault-injection.mjs` | 38 | 冻结、参数 diff、三分类状态机、看门狗、QC、`avg@k` |
| 第 1 轮极端压测 | `node tests/extreme-stress.mjs` | 31 | 长推理真死机/超宽限、重复 `itemId`、空 suite、越界分、5,000 槽位 + 10,000 心跳性能与精度 |
| 第 2 轮二阶对抗 | `node tests/extreme-stress-round2.mjs` | 28 | 人工放行新周期、审批不可绕过、全对象递归扫 `events[]`/心跳、`seq` 假活、`..` 路径折叠、`__proto__` 防护 |
| 真实磁盘文件层压测 | `node tests/file-stress.mjs` | 42 | `freeze`/`inspect` 端到端、篡改 1 字节、坏/截断 JSON、48 路 + 18 子进程并发原子写盘、12MB 大日志扫末尾密钥、中文空格路径与符号链接越界 |

两轮完整体检报告保留在 [docs/extreme-test-round1.md](./docs/extreme-test-round1.md) 与 [docs/extreme-test-round2.md](./docs/extreme-test-round2.md)。

---

## 目录结构

```text
eval-watchtower/
├── .github/workflows/ci.yml            # GitHub Actions 跨平台 CI（Ubuntu + Windows）
├── scripts/ci-check.mjs                # 本地与云端共用的一键 CI 门禁脚本
├── package.json                        # zero-dependency ESM；npm run ci / test:all
├── README.md                           # English README
├── README.zh-CN.md                     # 简体中文 README（本文件）
├── LICENSE                             # MIT
├── src/
│   ├── ledger.mjs                      # 台账 + 三分类状态机 + 冻结 + 参数 diff
│   ├── watchdog.mjs                    # 独立只读看门狗 + 递归脱敏 + 指纹去重
│   ├── qcAuditor.mjs                   # 完整性硬拦截 + avg@k 可复算
│   ├── fileIO.mjs                      # 目录扫描 + 严格读取 + 原子写盘
│   ├── cli.mjs                         # demo / audit / freeze / inspect
│   └── index.mjs                       # 公共 API 汇总出口
├── examples/sample-run/                # 完整脱敏本地真实样例
├── tests/
│   ├── fault-injection.mjs             # 38 项故障注入基线
│   ├── extreme-stress.mjs              # 31 项第 1 轮极端压测
│   ├── extreme-stress-round2.mjs       # 28 项第 2 轮二阶对抗
│   └── file-stress.mjs                 # 42 项真实磁盘文件层断言
├── docs/
│   ├── extreme-test-round1.md          # 第 1 轮压测体检报告
│   └── extreme-test-round2.md          # 第 2 轮对抗体检报告
└── skills/eval-pipeline-architect/
    ├── SKILL.md                        # v2.1 评测架构方法论 Agent Skill
    └── docs/
        ├── skill-redteam-round1.md     # Skill 第 1 轮红队体检报告
        └── skill-redteam-round2.md     # Skill 第 2 轮复测验收报告
```

---

## 设计边界（刻意不做什么）

- **不做调度器**：不负责并发队列或进程生命周期管理；只给状态、告警与建议；
- **单调度机统一打时间戳**：时间单调性与 `cycleStartedAt` 假设写入来自同一调度端，不实现跨机器时钟同步；
- **只读看门狗绝不直接 `kill` 进程**：`autoActions` 恒为空；是否 kill、熔断或重跑由人工闸门拍板；
- **凭据扫描是正则体检，不是 DLP 保险箱**：已做全对象递归遍历并覆盖常见云/平台令牌，但不能保证识别所有变形密钥；
- **不内置模型或 Judge 客户端**：不绑定任何厂商 API、网关或商业榜单，也不替代底层 runner。

---

## 脱敏声明

仓库内所有 suite、item、模型、judge 版本与密钥样例均为虚构；不含任何公司名、客户名、本机路径、真实商业榜单或真实跑分。

## License

MIT
