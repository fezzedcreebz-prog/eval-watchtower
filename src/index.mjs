/**
 * eval-watchtower · index.mjs
 *
 * 公共 API 汇总出口。也可以直接按模块路径引入，避免加载不需要的部分。
 */

export {
  TaskLedger,
  TaskLedgerError,
  FreezeVerificationError,
  STATUS,
  ALL_STATUSES,
  VALID_SLOT_STATUSES,
  BLOCKING_STATUSES,
  makeTaskId,
  parseTaskId,
  hashContent,
  verifyFreezeManifest,
  assertFrozen,
  diffSamplingConfig,
  isTerminalStatus,
  isBlockingStatus,
} from './ledger.mjs';

export {
  inspectRun,
  redactSecrets,
  SECRET_PATTERNS,
  WATCHDOG_VERSION,
  DEFAULT_OPTIONS as WATCHDOG_DEFAULT_OPTIONS,
} from './watchdog.mjs';

export {
  auditCompleteness,
  assertPublishable,
  recomputeAvgAtK,
  QCBlockedError,
} from './qcAuditor.mjs';

export {
  FILE_IO_DEFAULTS,
  FileIOError,
  collectDatasetFiles,
  readJsonStrict,
  readTextBounded,
  atomicWriteJson,
} from './fileIO.mjs';
