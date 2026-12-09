/**
 * eval-watchtower · fileIO.mjs
 *
 * 本地真实文件读写：题目目录递归扫描、严格 JSON / 有界文本读取、原子写盘。
 *
 * 设计边界：
 *   - 只做本地文件 IO，不联网、不调用模型、不写数据库；
 *   - 所有错误都带稳定错误码（E_FILE_NOT_FOUND / E_INVALID_JSON /
 *     E_FILE_TOO_LARGE / E_PATH_ESCAPE 等），绝不静默吞错或假装通过；
 *   - 原子写盘先在目标同目录写唯一临时文件，再 rename 覆盖；Windows 下对
 *     短暂 EPERM / EBUSY / EACCES 做有限退避重试，失败时清理残余临时文件；
 *   - 递归扫描不跟随越界符号链接，并同时限制单文件与总大小，避免 OOM。
 *
 * 零外部依赖，仅使用 node:fs / node:fs/promises / node:path / node:crypto。
 */

import { randomBytes } from 'node:crypto';
import { Buffer } from 'node:buffer';
import {
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
} from 'node:fs';
import {
  mkdir as mkdirAsync,
  open as openAsync,
  rename as renameAsync,
  rm as rmAsync,
} from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';

export const FILE_IO_DEFAULTS = Object.freeze({
  /** 单个题目文件默认上限 64 MiB。 */
  maxFileBytes: 64 * 1024 * 1024,
  /** 整个题目目录默认上限 256 MiB。 */
  maxTotalBytes: 256 * 1024 * 1024,
  /** 默认最多递归 32 层目录。 */
  maxDirectoryDepth: 32,
  /** 单个文本 / 日志文件默认上限 64 MiB（12 MB 日志可正常读取）。 */
  maxTextBytes: 64 * 1024 * 1024,
  /** 原子写盘遇到 Windows 短暂文件锁时的重试次数。 */
  atomicWriteRetries: 12,
  /** 原子写盘首次退避毫秒数，按指数增长并封顶。 */
  atomicWriteBaseDelayMs: 5,
  /** 单次退避上限，避免 CI 里等待过久。 */
  atomicWriteMaxDelayMs: 200,
});

/** 带稳定错误码的文件 IO 错误。 */
export class FileIOError extends Error {
  constructor(message, code = 'E_FILE_IO', details = {}) {
    super(message, details.cause ? { cause: details.cause } : undefined);
    this.name = 'FileIOError';
    this.code = code;
    this.details = details;
  }
}

function fail(message, code, details = {}) {
  throw new FileIOError(message, code, details);
}

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    fail(`${label} 必须是非空字符串`, 'E_INVALID_PATH');
  }
}

function assertSizeOption(value, label, fallback) {
  const resolved = value === undefined ? fallback : value;
  if (!Number.isSafeInteger(resolved) || resolved < 1) {
    fail(`${label} 必须是 >= 1 的整数`, 'E_INVALID_OPTION');
  }
  return resolved;
}

function toPosixPath(value) {
  return String(value).replace(/\\/g, '/');
}

function assertSafeRelativePath(relativePath) {
  if (typeof relativePath !== 'string' || relativePath === '') {
    fail('题目文件相对路径不能为空', 'E_INVALID_PATH');
  }
  if (relativePath.includes('\0')) {
    fail('题目文件相对路径不能包含 NUL 字符', 'E_INVALID_PATH');
  }
  if (isAbsolute(relativePath) || /^[A-Za-z]:/.test(relativePath)) {
    fail(`题目文件相对路径不能是绝对路径：${relativePath}`, 'E_PATH_ESCAPE');
  }
  const segments = relativePath.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    fail(`题目文件相对路径不能包含空段、"." 或 ".."：${relativePath}`, 'E_PATH_ESCAPE');
  }
}

function isPathInside(root, candidate) {
  const rel = relative(root, candidate);
  if (rel === '') return true;
  if (isAbsolute(rel)) return false;
  return rel !== '..' && !rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`);
}

function describeFsError(error) {
  return error && typeof error.message === 'string' ? error.message : String(error);
}

/* ------------------------------------------------------------------ *
 * 有界文本 / 严格 JSON 读取
 * ------------------------------------------------------------------ */

/**
 * 读取本地文本文件，并在真正读入内存前检查大小上限。
 *
 * @param {string} filePath
 * @param {{maxBytes?:number, encoding?:BufferEncoding, allowEmpty?:boolean}} [options]
 * @returns {string}
 */
export function readTextBounded(filePath, options = {}) {
  assertNonEmptyString(filePath, 'filePath');
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    fail('options 必须是对象', 'E_INVALID_OPTION');
  }
  const maxBytes = assertSizeOption(options.maxBytes, 'maxBytes', FILE_IO_DEFAULTS.maxTextBytes);
  const encoding = options.encoding ?? 'utf8';
  const allowEmpty = options.allowEmpty === true;

  let fd;
  try {
    fd = openSync(filePath, 'r');
  } catch (error) {
    if (error?.code === 'ENOENT') {
      fail(`文件不存在：${filePath}`, 'E_FILE_NOT_FOUND', { path: filePath, cause: error });
    }
    if (error?.code === 'EISDIR' || error?.code === 'EPERM') {
      fail(`不是可读取的普通文件：${filePath}`, 'E_NOT_A_FILE', { path: filePath, cause: error });
    }
    fail(`打开文件失败：${filePath}（${describeFsError(error)}）`, 'E_FILE_READ_FAILED', {
      path: filePath,
      cause: error,
    });
  }

  try {
    const stats = fstatSync(fd);
    if (!stats.isFile()) {
      fail(`不是普通文件：${filePath}`, 'E_NOT_A_FILE', { path: filePath });
    }
    if (stats.size > maxBytes) {
      fail(
        `文件过大：${filePath} 为 ${stats.size} 字节，超过上限 ${maxBytes} 字节`,
        'E_FILE_TOO_LARGE',
        { path: filePath, size: stats.size, maxBytes },
      );
    }
    if (stats.size === 0 && !allowEmpty) {
      fail(`文件为空：${filePath}`, 'E_FILE_EMPTY', { path: filePath });
    }

    let buffer;
    try {
      buffer = readFileSync(fd);
    } catch (error) {
      fail(`读取文件失败：${filePath}（${describeFsError(error)}）`, 'E_FILE_READ_FAILED', {
        path: filePath,
        cause: error,
      });
    }
    if (buffer.length > maxBytes) {
      fail(
        `文件过大：${filePath} 读取到 ${buffer.length} 字节，超过上限 ${maxBytes} 字节`,
        'E_FILE_TOO_LARGE',
        { path: filePath, size: buffer.length, maxBytes },
      );
    }
    if (buffer.length === 0 && !allowEmpty) {
      fail(`文件为空：${filePath}`, 'E_FILE_EMPTY', { path: filePath });
    }
    try {
      return buffer.toString(encoding);
    } catch (error) {
      fail(`文本解码失败：${filePath}（${describeFsError(error)}）`, 'E_INVALID_ENCODING', {
        path: filePath,
        encoding,
        cause: error,
      });
    }
  } finally {
    try {
      closeSync(fd);
    } catch {
      /* 关闭失败不覆盖主错误 */
    }
  }
}

/**
 * 严格读取 JSON：文件不存在、空文件、坏 JSON、半截截断、超限都抛带错误码的错误。
 *
 * @param {string} filePath
 * @param {{maxBytes?:number, encoding?:BufferEncoding}} [options]
 */
export function readJsonStrict(filePath, options = {}) {
  const text = readTextBounded(filePath, { ...options, allowEmpty: false });
  const withoutBom = text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text;
  if (withoutBom.trim() === '') {
    fail(`JSON 文件为空或只有空白：${filePath}`, 'E_FILE_EMPTY', { path: filePath });
  }
  try {
    return JSON.parse(withoutBom);
  } catch (error) {
    const message = String(error?.message ?? '');
    const position = /position\s+(\d+)/i.exec(message);
    const atEnd = position
      ? Number(position[1]) >= withoutBom.trimEnd().length - 1
      : false;
    const likelyTruncated = atEnd || /unexpected end|unterminated|expected ',' or '}|expected ',' or ']'|expected double-quoted/i
      .test(message);
    fail(
      `JSON 解析失败：${filePath}（${describeFsError(error)}${likelyTruncated ? '；内容可能被截断' : ''}）`,
      'E_INVALID_JSON',
      { path: filePath, cause: error, likelyTruncated },
    );
  }
}

/* ------------------------------------------------------------------ *
 * 题目目录递归扫描
 * ------------------------------------------------------------------ */

/**
 * 递归扫描本地题目目录，返回 { 相对正斜杠路径: Buffer }。
 *
 * 防护：
 *   - 拒绝逃出根目录的符号链接 / 目录联接；
 *   - 拒绝空段、`.`、`..` 与绝对路径；
 *   - 单文件、总大小、递归深度都有上限；
 *   - 空目录默认报 E_EMPTY_DATASET，避免生成空清单后“假通过”。
 *
 * @param {string} datasetDir
 * @param {{maxFileBytes?:number,maxTotalBytes?:number,maxDepth?:number,allowEmpty?:boolean}} [options]
 * @returns {Record<string, Buffer>}
 */
export function collectDatasetFiles(datasetDir, options = {}) {
  assertNonEmptyString(datasetDir, 'datasetDir');
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    fail('options 必须是对象', 'E_INVALID_OPTION');
  }

  const maxFileBytes = assertSizeOption(
    options.maxFileBytes,
    'maxFileBytes',
    FILE_IO_DEFAULTS.maxFileBytes,
  );
  const maxTotalBytes = assertSizeOption(
    options.maxTotalBytes,
    'maxTotalBytes',
    FILE_IO_DEFAULTS.maxTotalBytes,
  );
  const maxDepth = assertSizeOption(
    options.maxDepth,
    'maxDepth',
    FILE_IO_DEFAULTS.maxDirectoryDepth,
  );
  const allowEmpty = options.allowEmpty === true;

  const root = resolve(datasetDir);
  let rootLstat;
  try {
    rootLstat = lstatSync(root);
  } catch (error) {
    if (error?.code === 'ENOENT') {
      fail(`题目目录不存在：${root}`, 'E_DATASET_NOT_FOUND', { path: root, cause: error });
    }
    fail(`读取题目目录失败：${root}（${describeFsError(error)}）`, 'E_DATASET_READ_FAILED', {
      path: root,
      cause: error,
    });
  }
  if (!rootLstat.isDirectory() && !rootLstat.isSymbolicLink()) {
    fail(`题目目录不是目录：${root}`, 'E_NOT_A_DIRECTORY', { path: root });
  }

  let realRoot;
  try {
    realRoot = realpathSync(root);
  } catch (error) {
    fail(`解析题目目录真实路径失败：${root}（${describeFsError(error)}）`, 'E_DATASET_READ_FAILED', {
      path: root,
      cause: error,
    });
  }
  let realRootStat;
  try {
    realRootStat = statSync(realRoot);
  } catch (error) {
    fail(`读取题目目录失败：${root}（${describeFsError(error)}）`, 'E_DATASET_READ_FAILED', {
      path: root,
      cause: error,
    });
  }
  if (!realRootStat.isDirectory()) {
    fail(`题目目录不是目录：${root}`, 'E_NOT_A_DIRECTORY', { path: root });
  }

  const files = Object.create(null);
  let totalBytes = 0;

  const addFile = (absolutePath, relativePath, size) => {
    if (size > maxFileBytes) {
      fail(
        `题目文件过大：${relativePath} 为 ${size} 字节，超过单文件上限 ${maxFileBytes} 字节`,
        'E_FILE_TOO_LARGE',
        { path: relativePath, size, maxFileBytes },
      );
    }
    if (totalBytes + size > maxTotalBytes) {
      fail(
        `题目目录总大小超过上限：已累计 ${totalBytes} 字节，再加入 ${relativePath}（${size} 字节）会超过 ${maxTotalBytes} 字节`,
        'E_DATASET_TOO_LARGE',
        { path: relativePath, totalBytes, size, maxTotalBytes },
      );
    }
    let buffer;
    try {
      buffer = readFileSync(absolutePath);
    } catch (error) {
      fail(`读取题目文件失败：${relativePath}（${describeFsError(error)}）`, 'E_FILE_READ_FAILED', {
        path: relativePath,
        cause: error,
      });
    }
    if (buffer.length > maxFileBytes) {
      fail(
        `题目文件过大：${relativePath} 读取到 ${buffer.length} 字节，超过单文件上限 ${maxFileBytes} 字节`,
        'E_FILE_TOO_LARGE',
        { path: relativePath, size: buffer.length, maxFileBytes },
      );
    }
    if (totalBytes + buffer.length > maxTotalBytes) {
      fail(
        `题目目录总大小超过上限：${relativePath} 使总量达到 ${totalBytes + buffer.length} 字节（上限 ${maxTotalBytes} 字节）`,
        'E_DATASET_TOO_LARGE',
        { path: relativePath, totalBytes: totalBytes + buffer.length, maxTotalBytes },
      );
    }
    files[relativePath] = buffer;
    totalBytes += buffer.length;
  };

  const walk = (absoluteDir, relativeDir, depth) => {
    if (depth > maxDepth) {
      fail(
        `题目目录递归深度超过上限 ${maxDepth}：${relativeDir || '.'}`,
        'E_MAX_DEPTH_EXCEEDED',
        { path: relativeDir, maxDepth },
      );
    }
    let entries;
    try {
      entries = readdirSync(absoluteDir, { withFileTypes: true });
    } catch (error) {
      fail(
        `读取题目子目录失败：${relativeDir || '.'}（${describeFsError(error)}）`,
        'E_DATASET_READ_FAILED',
        { path: relativeDir, cause: error },
      );
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (const entry of entries) {
      const absolutePath = join(absoluteDir, entry.name);
      const relativePath = toPosixPath(relativeDir ? `${relativeDir}/${entry.name}` : entry.name);
      assertSafeRelativePath(relativePath);

      if (entry.isSymbolicLink()) {
        let realTarget;
        try {
          realTarget = realpathSync(absolutePath);
        } catch (error) {
          fail(
            `符号链接无法解析：${relativePath}（${describeFsError(error)}）`,
            'E_BROKEN_SYMLINK',
            { path: relativePath, cause: error },
          );
        }
        if (!isPathInside(realRoot, realTarget)) {
          fail(
            `符号链接指向题目目录之外，已拒绝：${relativePath}`,
            'E_PATH_ESCAPE',
            { path: relativePath, target: realTarget, root: realRoot },
          );
        }
        let targetStat;
        try {
          targetStat = statSync(realTarget);
        } catch (error) {
          fail(
            `符号链接目标无法读取：${relativePath}（${describeFsError(error)}）`,
            'E_FILE_READ_FAILED',
            { path: relativePath, cause: error },
          );
        }
        if (targetStat.isDirectory()) {
          fail(
            `不支持指向目录的符号链接 / 目录联接（可能形成环）：${relativePath}`,
            'E_UNSUPPORTED_FILE_TYPE',
            { path: relativePath },
          );
        }
        if (!targetStat.isFile()) {
          fail(
            `符号链接目标不是普通文件：${relativePath}`,
            'E_UNSUPPORTED_FILE_TYPE',
            { path: relativePath },
          );
        }
        addFile(absolutePath, relativePath, targetStat.size);
        continue;
      }

      if (entry.isDirectory()) {
        /*
         * 目录联接在部分 Windows 配置下可能被 readdir 报成目录而不是符号链接，
         * 因此对每个真实目录再做一次 realpath 边界检查，避免绕过符号链接分支。
         */
        let realDirectory;
        try {
          realDirectory = realpathSync(absolutePath);
        } catch (error) {
          fail(
            `目录无法解析真实路径：${relativePath}（${describeFsError(error)}）`,
            'E_DATASET_READ_FAILED',
            { path: relativePath, cause: error },
          );
        }
        if (!isPathInside(realRoot, realDirectory)) {
          fail(
            `目录指向题目目录之外，已拒绝：${relativePath}`,
            'E_PATH_ESCAPE',
            { path: relativePath, target: realDirectory, root: realRoot },
          );
        }
        walk(absolutePath, relativePath, depth + 1);
        continue;
      }
      if (entry.isFile()) {
        const stats = statSync(absolutePath);
        addFile(absolutePath, relativePath, stats.size);
        continue;
      }
      fail(
        `题目目录中存在不支持的文件类型（不是普通文件 / 目录 / 符号链接）：${relativePath}`,
        'E_UNSUPPORTED_FILE_TYPE',
        { path: relativePath },
      );
    }
  };

  walk(realRoot, '', 0);

  if (Object.keys(files).length === 0 && !allowEmpty) {
    fail(`题目目录为空，拒绝生成空冻结清单：${root}`, 'E_EMPTY_DATASET', { path: root });
  }
  return files;
}

/* ------------------------------------------------------------------ *
 * 原子写盘
 * ------------------------------------------------------------------ */

const writeQueues = new Map();

function queueKey(filePath) {
  const absolute = resolve(filePath);
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
}

function delay(ms) {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}

const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES', 'EEXIST']);

async function renameWithRetry(source, target, options) {
  const retries = Number.isSafeInteger(options.retries) && options.retries > 0
    ? options.retries
    : FILE_IO_DEFAULTS.atomicWriteRetries;
  const baseDelay = Number.isFinite(options.baseDelayMs) && options.baseDelayMs >= 0
    ? options.baseDelayMs
    : FILE_IO_DEFAULTS.atomicWriteBaseDelayMs;

  for (let attempt = 1; ; attempt += 1) {
    try {
      await renameAsync(source, target);
      return attempt;
    } catch (error) {
      if (!RETRYABLE_RENAME_CODES.has(error?.code) || attempt >= retries) throw error;
      const waitMs = Math.min(
        baseDelay * 2 ** (attempt - 1),
        FILE_IO_DEFAULTS.atomicWriteMaxDelayMs,
      );
      await delay(waitMs);
    }
  }
}

async function atomicWriteJsonInner(filePath, data, options) {
  assertNonEmptyString(filePath, 'filePath');
  let text;
  try {
    text = JSON.stringify(data, null, 2);
  } catch (error) {
    fail(`数据无法序列化为 JSON（${describeFsError(error)}）`, 'E_INVALID_DATA', { cause: error });
  }
  if (text === undefined) {
    fail('数据无法序列化为 JSON（序列化结果为 undefined）', 'E_INVALID_DATA');
  }
  text += '\n';

  const target = resolve(filePath);
  const directory = dirname(target);
  if (options.createDirs !== false) {
    try {
      await mkdirAsync(directory, { recursive: true });
    } catch (error) {
      fail(`创建输出目录失败：${directory}（${describeFsError(error)}）`, 'E_OUTPUT_DIR_FAILED', {
        path: directory,
        cause: error,
      });
    }
  }

  const temporary = join(
    directory,
    `.${basename(target)}.${process.pid}.${Date.now().toString(36)}.${randomBytes(8).toString('hex')}.tmp`,
  );

  let handle = null;
  let renamed = false;
  try {
    handle = await openAsync(temporary, 'wx', 0o600);
    await handle.writeFile(text, 'utf8');
    await handle.sync();
    await handle.close();
    handle = null;

    const attempts = await renameWithRetry(temporary, target, options);
    renamed = true;
    return {
      ok: true,
      target,
      bytes: Buffer.byteLength(text, 'utf8'),
      attempts,
    };
  } catch (error) {
    if (handle) {
      try {
        await handle.close();
      } catch {
        /* 忽略清理异常，保留主错误 */
      }
    }
    if (!renamed) {
      try {
        await rmAsync(temporary, { force: true });
      } catch {
        /* 清理失败不覆盖主错误；调用方仍能从错误码判断写入失败 */
      }
    }
    if (error instanceof FileIOError) throw error;
    fail(
      `原子写入失败：${target}（${describeFsError(error)}）`,
      error?.code === 'EACCES' ? 'E_ATOMIC_WRITE_DENIED' : 'E_ATOMIC_WRITE_FAILED',
      { path: target, cause: error },
    );
  }
}

/**
 * 原子写 JSON：
 *   1. 在目标同目录创建唯一临时文件并以 wx 独占写入；
 *   2. fsync 后关闭；
 *   3. rename 覆盖目标；Windows 短暂 EPERM / EBUSY / EACCES 有限退避重试；
 *   4. 失败时删除残余临时文件，并抛出带错误码的异常。
 *
 * 同一进程内对同一路径的并发调用会排队，避免自己和自己抢 rename；
 * 多进程并发由 rename 重试兜底。目标文件任何时刻都只会是某一次完整写入。
 *
 * @param {string} filePath
 * @param {unknown} data
 * @param {{createDirs?:boolean,retries?:number,baseDelayMs?:number}} [options]
 * @returns {Promise<{ok:true,target:string,bytes:number,attempts:number}>}
 */
export function atomicWriteJson(filePath, data, options = {}) {
  assertNonEmptyString(filePath, 'filePath');
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    return Promise.reject(new FileIOError('options 必须是对象', 'E_INVALID_OPTION'));
  }

  const key = queueKey(filePath);
  const previous = writeQueues.get(key) ?? Promise.resolve();
  let release;
  const gate = new Promise((resolveGate) => { release = resolveGate; });
  const tail = previous.catch(() => {}).then(() => gate);
  writeQueues.set(key, tail);

  return previous
    .catch(() => {})
    .then(async () => {
      try {
        return await atomicWriteJsonInner(filePath, data, options);
      } finally {
        release();
        if (writeQueues.get(key) === tail) writeQueues.delete(key);
      }
    });
}
