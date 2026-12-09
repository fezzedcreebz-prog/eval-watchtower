# eval-watchtower

[![CI](https://github.com/fezzedcreebz-prog/eval-watchtower/actions/workflows/ci.yml/badge.svg)](https://github.com/fezzedcreebz-prog/eval-watchtower/actions/workflows/ci.yml)
![Node >= 18](https://img.shields.io/badge/node-%3E%3D18-brightgreen)
![Zero Dependencies](https://img.shields.io/badge/dependencies-0-blue)
![License: MIT](https://img.shields.io/badge/license-MIT-green)

**English** | [简体中文](./README.zh-CN.md)

> A zero-dependency **ledger + read-only watchdog + completeness QC gate** for LLM batch evaluation pipelines, bundled with a red-teamed Agent Skill (`eval-pipeline-architect`).  
> Built to eliminate the three most common batch evaluation failures: **misclassified format errors, undetected silent/zombie stalls, and unverified averages published before judging completes**.

`eval-watchtower` uses only the Node.js standard library (`node:crypto`, `node:fs`, `node:fs/promises`)—**no `npm install`, no Docker, no network calls, no model bindings, and no external database**. All bundled fixtures use synthetic identifiers (`demo-suite-a`, `item-001`).

---

## What's Inside (Two-in-One Package)

1. **Runnable Evaluation Quality Gate (`src/`)**: A pure Node.js CLI and library that inspects real local evaluation run directories end-to-end: **SHA-256 dataset freeze check → field-by-field sampling config diff → read-only watchdog & recursive secret redaction → completeness matrix gate & recomputable `avg@k`**.
2. **Battle-Tested Agent Skill (`skills/eval-pipeline-architect/SKILL.md`)**: A drop-in methodology Skill (v2.1) for AI assistants (Claude, Gemini, Cursor, OpenMausBot, etc.), refined through two rounds of 7-scenario red-team audits with full reports preserved in `docs/` and `skills/eval-pipeline-architect/docs/`.

---

## Why This Exists

Running batch LLM benchmarks looks like a simple loop, yet real failures almost always happen in state semantics and audit boundaries:

| Common Failure Mode | Impact | How `eval-watchtower` Handles It |
|---|---|---|
| Model answers normally with broken output format, flagged as "invalid execution" | Valid slots get retried repeatedly until a lucky pass inflates scores and hides instruction-following flaws | Dedicated `format_error_zero`: **valid slot, fixed score `0`, never auto-retried** |
| Gateway 429 / container crash recorded as score `0` | Infrastructure noise corrupts model scores | Dedicated `infra_failed`: **invalid slot, never scored `0`**, bounded backoff, escalates to `manual_review` |
| Judge API outage scored as `0` or triggers full re-generation | Original model answers are lost, double billing occurs | Dedicated `judge_pending`: **preserves `rawOutput`, never scored `0`**, incremental re-judging only |
| Detecting stalls only by total runtime, or blindly raising heartbeat timeout to 20 min | Legitimate long-reasoning runs get killed, or dead/zombie tasks stall unnoticed | Independent checks: **heartbeat freshness (90s) + `seq` progress stall (180s) + per-cycle grace cap (15m)** |
| Publishing averages despite missing items, duplicate IDs, empty suites, or pending judges | Non-reproducible leaderboards that fail review | Hard completeness gate: returns `canPublish: false, avgAtK: null` until 100% resolved |

---

## Core Design

### 1. Deterministic Idempotent Task Key

```text
task_id = <suite>__<itemId>__round_<round>
Example: demo-suite-a__item-001__round_2
```

- `suite` and `itemId` forbid `__` and whitespace; `round` strictly matches `[1-9]\d*` (rejecting leading zeros like `round_007`) so `makeTaskId` and `parseTaskId` are strictly bijective;
- Duplicate `openTask` calls keep a single record; duplicate `attempt` deliveries are ignored idempotently (`attempt_duplicate_ignored`).

### 2. Three-Way Failure State Machine

| Status | Cause | Valid Slot? | Score | Auto-Retry? | Recovery Path |
|---|---|---|---|---|---|
| `infra_failed` | Gateway timeout, 429/5xx, container crash, silent hang | **No** | `null` (never `0`) | Bounded backoff (`maxRetries=3`) | Escalates to `manual_review`; human approval resets cycle budget & `cycleStartedAt` |
| `format_error_zero` | Model completed reasoning, but output broke required format | **Yes** | **`0` (terminal)** | **Forbidden** | Keep `rawOutput`; >20% ratio fires `PROMPT_OR_EXTRACTOR_SUSPECT` |
| `judge_pending` | Judge API outage or unparseable judge response | Yes (answer saved) | `null` (never `0`) | Never re-solve | Incremental `resolveJudge` only |
| `scored` | Normally judged | Yes | Finite score (default `[0, 1]`) | Terminal | Stores `rawOutput`, `judgeVersion`, and attempt history |

### 3. Strictly Read-Only Watchdog

Hard guarantees of `inspectRun(ledgerState, heartbeats, options)`:

- **Read-only**: Deep-clones inputs, never mutates snapshots; always returns `readOnly: true` and `autoActions: []`;
- **Three independent liveness checks**:
  - `SILENT_STALL`: last heartbeat older than `90s` (never relaxed for long reasoning);
  - `PROGRESS_STALLED`: fresh heartbeats whose `seq` stays stuck for `>=3` beats and `>180s`;
  - `LONG_REASONING_GRACE_EXCEEDED`: current cycle elapsed time (`cycleStartedAt`) exceeds `15m`;
- **Stable fingerprinting**: Deduplicates repeated alerts in-round (`occurrences`) and suppresses already-notified alerts across rounds via `seenFingerprints`;
- **Deep recursive secret redaction**: Recursively scans the entire ledger (all task fields, `manualReviewApprovedBy`, `events[]`), all heartbeat fields (including `note`), and logs for `sk-` (word-bounded so words like `risk-assessment-*` never false-positive), `AIza`, `Bearer`, AWS `AKIA/ASIA`, HuggingFace `hf_`, GitHub `gh[pousr]_`, Slack `xox[baprs]-`, JWTs, PEM private keys, and URL credentials (`user:pass@`). All outputs mask matches to `[REDACTED]`.

### 4. Completeness QC & Recomputable `avg@k`

`auditCompleteness(ledgerState, expectedSuiteSpec)` blocks publication (`canPublish: false, avgAtK: null`) on any of:
- Missing expected slots (`items × rounds`), duplicate `itemId` inside a suite, empty suites (unless `allowEmptySuites: true`), duplicate `task_id`, unexpected out-of-scope tasks;
- Any unresolved `infra_failed`, `manual_review`, `judge_pending`, `running`, or `queued` task;
- Non-numeric or out-of-range scores (configurable `scoreRange`, default `[0, 1]`, or `null` to disable).

Once complete, it computes per-round means `S_k` (counting `format_error_zero` as `0`) and `avg@k = mean(S_1..S_k)` with full slot-level detail for independent recomputation.

---

## Architecture

```mermaid
flowchart TD
    A["Local dataset dir + runner version"] --> A2["collectDatasetFiles<br/>Recursive scan / path-escape & size guard"]
    A2 --> B["verifyFreezeManifest<br/>SHA-256 freeze check"]
    B -->|Mismatch / missing / extra| X["Block launch<br/>Zero API spend"]
    B -->|Verified| C["diffSamplingConfig<br/>Field-by-field override snapshot"]
    C --> D["Batch solving & judging"]

    D --> E[("TaskLedger<br/>Idempotent task_id + 3-way state machine")]
    E --> F["inspectRun<br/>Read-only watchdog + recursive redaction"]
    F -->|"Deduplicated alerts"| H{"Human Gate"}

    H -->|Re-judge only| I["resolveJudge<br/>judge_pending only"]
    H -->|Approve retry| J["reopenForManualRetry<br/>New cycle + infra only"]
    I --> E
    J --> D

    E --> G["auditCompleteness<br/>items x rounds matrix check"]
    G -->|Incomplete / dirty / pending| Y["Hard block<br/>avg@k = null"]
    G -->|Complete| Z["avg@k<br/>Recomputable S1..Sk"]
```

---

## Quick Start

Requires **Node.js >= 18**. Zero dependencies to install.

```bash
# 1. Run the full local CI gate (139 tests + real directory inspection + demo + hygiene)
node scripts/ci-check.mjs

# 2. Inspect the bundled real-disk sample run directory
node src/cli.mjs inspect --dir examples/sample-run

# 3. Export a redacted JSON inspection report (atomic write)
node src/cli.mjs inspect --dir examples/sample-run --out report.json

# 4. Generate a SHA-256 freeze manifest for any local dataset directory
node src/cli.mjs freeze --dataset examples/sample-run/dataset --out examples/sample-run/manifest.json

# 5. Run the in-memory end-to-end walkthrough demo
node src/cli.mjs demo
```

Shortcut npm scripts (still zero-install):

```bash
npm run ci            # Exact same gate run by GitHub Actions
npm run test:all      # All 139 tests across 4 suites
npm run inspect:sample
npm run demo
```

### Run Directory Layout (`inspect --dir <runDir>`)

```text
<runDir>/
├── dataset/                 # Benchmark files (nested directories supported)
├── manifest.json            # Generated by `freeze`: { files: { relPath: sha256 } }
├── config-defaults.json     # Runner default parameters
├── config-target.json       # Target run parameters
├── suite-spec.json          # Expected suites, itemIds, and rounds
├── ledger.json              # TaskLedger snapshot
├── heartbeats.json          # Heartbeat snapshot
└── runner.log               # Optional runner log (scanned for secrets)
```

Exit codes for CI integration: `0` pass · `3` QC blocked · `4` credential leak detected · `5` freeze check failed.

---

## Library Usage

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

## Bundled Agent Skill: `eval-pipeline-architect`

This repository ships with a standalone Agent Skill encoding the methodology validated by `eval-watchtower`:

- **[skills/eval-pipeline-architect/SKILL.md](./skills/eval-pipeline-architect/SKILL.md)** (v2.1)
- Covers L0–L3 tiering (so 5-item local smoke tests aren't bogged down), 4 pre-flight gates (including the 1-item × 2-run resume probe), 3-way failure semantics + >20% format-error escalation, 3-condition watchdog rules, compliant exit paths under deadline pressure, full-object recursive redaction (`scannedObjects` / `skippedObjects`), P50/P90 cost estimation, and a 1-page sign-off template.
- Two rounds of 7-scenario red-team audit reports: [Round 1](./skills/eval-pipeline-architect/docs/skill-redteam-round1.md) and [Round 2](./skills/eval-pipeline-architect/docs/skill-redteam-round2.md).

---

## Test Suite & CI (139 Checks Passing)

GitHub Actions (`.github/workflows/ci.yml`) runs `node scripts/ci-check.mjs` across **Ubuntu & Windows × Node 20 / 22** on every push and pull request:

| Suite | Command | Checks | Focus |
|---|---|---:|---|
| Fault-injection baseline | `node tests/fault-injection.mjs` | 38 | Freeze gate, config diff, 3-way state machine, watchdog, QC, `avg@k` |
| Round 1 extreme stress | `node tests/extreme-stress.mjs` | 31 | Long-reasoning crash/cap, duplicate `itemId`, empty suites, score bounds, 5,000-slot / 10,000-heartbeat perf & float precision |
| Round 2 adversarial stress | `node tests/extreme-stress-round2.mjs` | 28 | Post-reopen cycle timing, approval gate integrity, recursive `events[]`/heartbeat redaction, stuck `seq`, `..` folding, `__proto__` safety |
| Real-disk file-layer stress | `node tests/file-stress.mjs` | 42 | `freeze`/`inspect` E2E, 1-byte tamper, corrupt/truncated JSON, 48-way + 18-subprocess concurrent atomic writes, 12MB log tail secret scan, CJK/space paths & symlink escape |

Full round-by-round findings are documented in [docs/extreme-test-round1.md](./docs/extreme-test-round1.md) and [docs/extreme-test-round2.md](./docs/extreme-test-round2.md).

---

## Repository Layout

```text
eval-watchtower/
├── .github/workflows/ci.yml            # Cross-platform GitHub Actions CI
├── scripts/ci-check.mjs                # Shared local & cloud CI gate
├── package.json                        # Zero-dependency ESM
├── README.md                           # English README (this file)
├── README.zh-CN.md                     # 简体中文 README
├── LICENSE                             # MIT
├── src/
│   ├── ledger.mjs                      # TaskLedger, 3-way state machine, freeze & config diff
│   ├── watchdog.mjs                    # Read-only watchdog, deduplication & recursive redaction
│   ├── qcAuditor.mjs                   # Completeness hard gate & avg@k recomputation
│   ├── fileIO.mjs                      # Bounded dataset scanner, strict readers & atomic JSON write
│   ├── cli.mjs                         # demo / audit / freeze / inspect CLI
│   └── index.mjs                       # Public API exports
├── examples/sample-run/                # Complete sanitized local sample run
├── tests/                              # 139 automated tests across 4 suites
├── docs/                               # Round 1 & Round 2 stress audit reports
└── skills/eval-pipeline-architect/     # v2.1 Agent Skill + red-team reports
```

---

## Explicit Non-Goals (Intentional Boundaries)

- **Not a job scheduler**: Manages state, audits, and recommendations—never spawns workers or manages concurrency pools;
- **Single-writer clock assumption**: Timestamp monotonicity and `cycleStartedAt` assume writes come from a single synchronized scheduler;
- **Never kills processes automatically**: `inspectRun` is strictly read-only (`autoActions: []`); process kills, circuit breaks, and retries require explicit human gates;
- **Regex redaction, not full DLP**: Deep-scans common secret formats across tasks, events, heartbeats, and logs, but cannot guarantee detection of arbitrary obfuscated secrets;
- **No vendor/model lock-in**: Does not bundle model clients, judge APIs, or proprietary benchmark runners.

## License

MIT
