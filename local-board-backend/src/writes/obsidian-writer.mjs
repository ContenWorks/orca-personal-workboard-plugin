import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ALLOWED_TASK_FILES, PROJECT_FILE_MAP, STALE_LOCK_MS, TASKS_DIR } from '../config.mjs';
import { cleanTaskTitle, parseTaskMarkdown } from '../sources/obsidian.mjs';
import { todayShanghai, toShanghaiDateTime } from '../utils/dates.mjs';

const OWNER_LINE_RE = /^\s+- (?:当前)?(?:处理人|负责人)[:：]/;

export const CLOSEOUT_SOURCE_LABELS = Object.freeze({
  offline: '线下沟通',
  dingtalk: '钉钉',
  meeting: '会议',
  doc_mail: '文档·邮件',
  self_check: '自验'
});

function isValidCalendarYmd(ymd) {
  if (typeof ymd !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return false;
  const [y, m, d] = ymd.split('-').map(Number);
  if (y < 1990 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() + 1 === m && dt.getUTCDate() === d;
}

export function validateCloseoutBackfill(raw, { now = new Date() } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw Object.assign(new Error('closeoutBackfill 必须为结构化对象'), {
      statusCode: 400,
      code: 'INVALID_CLOSEOUT_BACKFILL'
    });
  }
  const allowedKeys = new Set(['mode', 'note', 'source', 'context', 'actualDoneDate']);
  for (const key of Object.keys(raw)) {
    if (!allowedKeys.has(key)) {
      throw Object.assign(new Error(`closeoutBackfill 包含未授权字段：${key}`), {
        statusCode: 400,
        code: 'INVALID_CLOSEOUT_BACKFILL'
      });
    }
  }
  const mode = raw.mode === 'backfill' ? 'backfill' : raw.mode === 'close' ? 'close' : null;
  if (!mode) {
    throw Object.assign(new Error('closeoutBackfill.mode 必须为 close 或 backfill'), {
      statusCode: 400,
      code: 'INVALID_CLOSEOUT_BACKFILL'
    });
  }
  if (raw.note !== undefined && raw.note !== null && typeof raw.note !== 'string') {
    throw Object.assign(new Error('完成依据必须为字符串'), { statusCode: 400, code: 'INVALID_CLOSEOUT_BACKFILL' });
  }
  const note = sanitizeSingleLine(raw.note || '', 400);

  const source = raw.source == null ? '' : String(raw.source).trim();
  if (source && !Object.prototype.hasOwnProperty.call(CLOSEOUT_SOURCE_LABELS, source)) {
    throw Object.assign(new Error(`不支持的完成依据来源：${source}`), {
      statusCode: 400,
      code: 'INVALID_CLOSEOUT_SOURCE'
    });
  }
  const sourceLabel = source ? CLOSEOUT_SOURCE_LABELS[source] : '';

  if (raw.context !== undefined && raw.context !== null && typeof raw.context !== 'string') {
    throw Object.assign(new Error('确认人/场景说明必须为字符串'), {
      statusCode: 400,
      code: 'INVALID_CLOSEOUT_BACKFILL'
    });
  }
  const context = sanitizeSingleLine(raw.context || '', 80);

  const recordDate = todayShanghai(now);
  const recordedAt = toShanghaiDateTime(now) || `${recordDate} 00:00`;

  let actualDoneDate = null;
  if (raw.actualDoneDate !== undefined && raw.actualDoneDate !== null && String(raw.actualDoneDate).trim() !== '') {
    if (mode === 'backfill') {
      throw Object.assign(new Error('事后补录默认锁定原完成日期，不支持修改 actualDoneDate'), {
        statusCode: 400,
        code: 'BACKFILL_DATE_LOCKED'
      });
    }
    const ymd = String(raw.actualDoneDate).trim();
    if (!isValidCalendarYmd(ymd)) {
      throw Object.assign(new Error('实际完成日期格式无效，必须为有效 YYYY-MM-DD'), {
        statusCode: 400,
        code: 'INVALID_ACTUAL_DONE_DATE'
      });
    }
    if (ymd > recordDate) {
      throw Object.assign(new Error(`实际完成日期（${ymd}）不能晚于今日（${recordDate}）`), {
        statusCode: 400,
        code: 'FUTURE_ACTUAL_DONE_DATE'
      });
    }
    actualDoneDate = ymd;
  } else if (mode === 'close') {
    actualDoneDate = recordDate;
  }

  if (mode === 'backfill' && !note) {
    throw Object.assign(new Error('事后补录必须填写完成依据或背景说明'), {
      statusCode: 400,
      code: 'EMPTY_CLOSEOUT_NOTE'
    });
  }

  const hasDetail = Boolean(note || sourceLabel || context);
  const isBackdated = Boolean(mode === 'close' && actualDoneDate && actualDoneDate !== recordDate);
  const shouldAppendLine = mode === 'backfill' || hasDetail || isBackdated;

  let formattedLine = null;
  let dedupBodyKey = null;
  if (shouldAppendLine) {
    const metaParts = [];
    if (sourceLabel && context) metaParts.push(`${sourceLabel}｜${context}`);
    else if (sourceLabel) metaParts.push(sourceLabel);
    else if (context) metaParts.push(context);
    if (isBackdated) metaParts.push(`实际完成 ${actualDoneDate}`);
    const metaBracket = metaParts.length ? `（${metaParts.join('；')}）` : '';
    const prefixLabel = mode === 'backfill' ? '完成补录' : '关单记录';
    const bodyText = note ? `：${note}` : '';
    const semanticBody = `${prefixLabel}${metaBracket}${bodyText}`;
    formattedLine = `  - ${recordedAt}：${semanticBody}`;
    dedupBodyKey = `${recordDate}::${semanticBody}`;
  }

  return {
    mode,
    note,
    source,
    sourceLabel,
    context,
    recordDate,
    recordedAt,
    actualDoneDate,
    isBackdated,
    shouldAppendLine,
    formattedLine,
    dedupBodyKey
  };
}

function extractLineCloseoutDedupKey(line) {
  const m = String(line || '').match(/^\s+-\s+(\d{4}-\d{2}-\d{2})(?:\s+\d{2}:\d{2})?[:：]\s*((?:关单记录|完成补录).*)$/);
  if (!m) return null;
  return `${m[1]}::${m[2].trim()}`;
}

function sha1(text) {
  return crypto.createHash('sha1').update(String(text || '')).digest('hex').slice(0, 16);
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function fsyncParentDirBestEffort(filePath) {
  try {
    const dirFd = fs.openSync(path.dirname(filePath), 'r');
    try {
      fs.fsyncSync(dirFd);
    } finally {
      fs.closeSync(dirFd);
    }
  } catch {
    // Best-effort POSIX directory sync
  }
}

/**
 * Advisory file lock with safe stale-lock reclamation (R2-2):
 * - Fresh active lock -> throws `409 LOCK_BUSY` (never stolen).
 * - Expired (> staleLockMs) OR dead-PID lock -> atomically moved aside & cleaned, then retried ONCE.
 */
export function withAdvisoryFileLock(
  filePath,
  fn,
  { staleLockMs = STALE_LOCK_MS, nowMsFn = () => Date.now() } = {}
) {
  const lockPath = `${filePath}.boardlock`;
  const token = crypto.randomBytes(8).toString('hex');
  const lockBody = JSON.stringify({ pid: process.pid, createdAtMs: nowMsFn(), token }) + '\n';

  function tryAcquire() {
    const fd = fs.openSync(lockPath, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, lockBody, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  }

  let acquired = false;
  let reclaimedStale = false;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      tryAcquire();
      acquired = true;
      break;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      let isStale = false;
      try {
        const st = fs.statSync(lockPath);
        const nowMs = nowMsFn();
        let meta = null;
        try {
          meta = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
        } catch {
          meta = null;
        }
        const createdMs = Number.isFinite(meta?.createdAtMs) ? meta.createdAtMs : st.mtimeMs;
        const expired = nowMs - createdMs > staleLockMs;
        const deadPid = Number.isInteger(meta?.pid) && meta.pid !== process.pid && !isPidAlive(meta.pid);
        isStale = expired || deadPid;
      } catch (statErr) {
        if (statErr?.code === 'ENOENT') continue;
      }

      if (!isStale || attempt === 1) {
        throw Object.assign(new Error('目标任务文件正被其他写操作锁定，请稍后重试'), {
          statusCode: 409,
          code: 'LOCK_BUSY'
        });
      }

      const reclaimPath = `${lockPath}.reclaim.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
      try {
        fs.renameSync(lockPath, reclaimPath);
        reclaimedStale = true;
        try {
          fs.unlinkSync(reclaimPath);
        } catch {
          // ignore cleanup failure on moved stale lock
        }
      } catch (renErr) {
        if (renErr?.code !== 'ENOENT') {
          throw Object.assign(new Error('目标任务文件正被锁定且陈旧锁回收竞态失败，请稍后重试'), {
            statusCode: 409,
            code: 'LOCK_BUSY'
          });
        }
      }
    }
  }

  if (!acquired) {
    throw Object.assign(new Error('未能获取任务文件写锁，请稍后重试'), { statusCode: 409, code: 'LOCK_BUSY' });
  }

  try {
    return fn({ reclaimedStale });
  } finally {
    try {
      const cur = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      if (cur?.token === token) fs.unlinkSync(lockPath);
    } catch {
      // ignore if already removed or token mismatch
    }
  }
}

/**
 * Single atomic file write with O_CREAT|O_EXCL temp file, fsyncSync,
 * pre-rename whole-file hash re-verify, single renameSync, and parent dir fsync (R2-1).
 */
function atomicSingleWriteWithVerify({
  filePath,
  expectedFileHash,
  content,
  beforeCommitHook = null,
  renameFn = fs.renameSync,
  conflictCode = 'SNAPSHOT_MISMATCH',
  conflictExtra = {}
}) {
  const tmp = `${filePath}.boardtmp.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}`;
  try {
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, content, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (typeof beforeCommitHook === 'function') {
      beforeCommitHook();
    }
    const rawPreCommit = fs.readFileSync(filePath, 'utf8');
    if (sha1(rawPreCommit) !== expectedFileHash) {
      throw Object.assign(new Error('提交落盘前检测到外部并发写入，已中止替换并保留外部修改'), {
        statusCode: 409,
        code: conflictCode,
        ...conflictExtra
      });
    }
    renameFn(tmp, filePath);
    fsyncParentDirBestEffort(filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {
      // ignore temp cleanup failure; propagate primary error
    }
    throw err;
  }
}

export function readTaskFileHash(filePath) {
  return sha1(fs.readFileSync(filePath, 'utf8'));
}

/**
 * 严格白名单路径校验：仅允许 tasks/ 目录内的真实 .md 任务页，拒绝软链接逃逸及 README/context 文件。
 */
export function resolveAllowedTaskFile(fileName, tasksDir = TASKS_DIR) {
  const base = path.basename(String(fileName || ''));
  if (!base || base !== fileName || !/\.md$/i.test(base)) {
    throw Object.assign(new Error('非法任务文件名'), { statusCode: 400, code: 'INVALID_FILE' });
  }
  if (base === 'README.md' || base === 'project-task-context.md') {
    throw Object.assign(new Error('禁止写入非任务页文件'), { statusCode: 403, code: 'FORBIDDEN_FILE' });
  }
  if (!ALLOWED_TASK_FILES.includes(base) && tasksDir === TASKS_DIR) {
    throw Object.assign(new Error(`文件不在任务页白名单中：${base}`), { statusCode: 403, code: 'FORBIDDEN_FILE' });
  }
  const realRoot = fs.realpathSync(tasksDir);
  const full = path.join(realRoot, base);
  const realFile = fs.realpathSync(full);
  if (!realFile.startsWith(realRoot + path.sep)) {
    throw Object.assign(new Error('检测到软链接路径越界'), { statusCode: 403, code: 'PATH_ESCAPE' });
  }
  return realFile;
}

/**
 * 读取任务精确块（头行 + 连续缩进子项）并计算快照哈希，用于写前校验与撤销防覆盖。
 */
export function readTaskBlock(filePath, { lineNumber, title }) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const lines = raw.split(/\r?\n/);

  const idx = Number(lineNumber) - 1;
  if (idx < 0 || idx >= lines.length) {
    throw Object.assign(new Error('任务行号已失效，请刷新后重试'), { statusCode: 409, code: 'SNAPSHOT_MISMATCH' });
  }

  const headLine = lines[idx];
  const m = headLine.match(/^- \[([ xX])\]\s+(.+)$/);
  if (!m) {
    throw Object.assign(new Error('目标行不再是任务项，已阻断写入'), { statusCode: 409, code: 'SNAPSHOT_MISMATCH' });
  }

  const actualTitle = cleanTaskTitle(headLine);
  if (title && actualTitle !== title) {
    throw Object.assign(new Error('任务标题已变更或行号漂移，已阻断写入'), {
      statusCode: 409,
      code: 'SNAPSHOT_MISMATCH'
    });
  }

  let endIdx = idx;
  let ownerLineIdx = -1;
  for (let i = idx + 1; i < lines.length; i++) {
    const l = lines[i];
    if (/^\s+- /.test(l) || /^\s{2,}\S/.test(l)) {
      endIdx = i;
      if (ownerLineIdx < 0 && /^\s+- (?:当前)?(?:处理人|负责人)[:：]/.test(l)) {
        ownerLineIdx = i;
      }
    } else {
      break;
    }
  }

  const blockLines = lines.slice(idx, endIdx + 1);
  const blockText = blockLines.join('\n');
  return {
    eol,
    lines,
    startIdx: idx,
    endIdx,
    headLine,
    ownerLineIdx,
    ownerLineRaw: ownerLineIdx >= 0 ? lines[ownerLineIdx] : null,
    blockLines,
    blockHash: sha1(blockText),
    done: m[1] !== ' ',
    dueDate: (headLine.match(/📅\s*(\d{4}-\d{2}-\d{2})/) || [])[1] || null,
    doneDate: (headLine.match(/✅\s*(\d{4}-\d{2}-\d{2})/) || [])[1] || null,
    title: actualTitle
  };
}

function writeFileAtomically(filePath, content, { renameFn = fs.renameSync } = {}) {
  const tmp = `${filePath}.boardtmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`;
  try {
    fs.writeFileSync(tmp, content, 'utf8');
    renameFn(tmp, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {
      // ignore temp cleanup failure; propagate primary write/rename error
    }
    throw err;
  }
}

function locateTaskBlockInRaw(raw, { lineNumber, title, expectedBlockHash = null }) {
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const lines = raw.split(/\r?\n/);

  const parseAt = (idx) => {
    if (idx < 0 || idx >= lines.length) return null;
    const headLine = lines[idx];
    const m = headLine.match(/^- \[([ xX])\]\s+(.+)$/);
    if (!m) return null;
    const actualTitle = cleanTaskTitle(headLine);
    if (title && actualTitle !== title) return null;
    let endIdx = idx;
    let ownerLineIdx = -1;
    for (let i = idx + 1; i < lines.length; i++) {
      const l = lines[i];
      if (/^\s+- /.test(l) || /^\s{2,}\S/.test(l)) {
        endIdx = i;
        if (ownerLineIdx < 0 && /^\s+- (?:当前)?(?:处理人|负责人)[:：]/.test(l)) {
          ownerLineIdx = i;
        }
      } else {
        break;
      }
    }
    const blockLines = lines.slice(idx, endIdx + 1);
    return {
      eol,
      lines,
      startIdx: idx,
      endIdx,
      lineNumber: idx + 1,
      headLine,
      ownerLineIdx,
      ownerLineRaw: ownerLineIdx >= 0 ? lines[ownerLineIdx] : null,
      blockLines,
      blockHash: sha1(blockLines.join('\n')),
      done: m[1] !== ' ',
      dueDate: (headLine.match(/📅\s*(\d{4}-\d{2}-\d{2})/) || [])[1] || null,
      doneDate: (headLine.match(/✅\s*(\d{4}-\d{2}-\d{2})/) || [])[1] || null,
      title: actualTitle
    };
  };

  const direct = parseAt(Number(lineNumber) - 1);
  if (direct && (!expectedBlockHash || direct.blockHash === expectedBlockHash)) {
    return direct;
  }

  // 若同文件上方其他任务增删行导致行号偏移，且目标块哈希唯一匹配本次写后快照，允许安全重定位并保留同文件其他修改
  if (expectedBlockHash) {
    const matches = [];
    for (let i = 0; i < lines.length; i++) {
      const cand = parseAt(i);
      if (cand && cand.blockHash === expectedBlockHash) {
        matches.push(cand);
      }
    }
    if (matches.length === 1) return matches[0];
  }

  return null;
}

/**
 * 精准字段级修改 Obsidian 任务页（只改目标行/处理人行，保护所有其余正文与子项），写前校验快照、写后回读核验。
 */
export function applyObsidianFieldPatch({
  tasksDir = TASKS_DIR,
  file,
  lineNumber,
  title,
  expectedBlockHash,
  patch, // { setDone?: boolean, doneDate?: string, setDueDate?: string|null, setOwner?: string }
  now = new Date()
}) {
  const filePath = resolveAllowedTaskFile(file, tasksDir);
  const snap = readTaskBlock(filePath, { lineNumber, title });

  if (expectedBlockHash && snap.blockHash !== expectedBlockHash) {
    throw Object.assign(new Error('Obsidian 任务内容在打开后已发生变化，已阻断写入，请刷新重试'), {
      statusCode: 409,
      code: 'SNAPSHOT_MISMATCH'
    });
  }

  const before = {
    file,
    lineNumber,
    title: snap.title,
    startIdx: snap.startIdx,
    endIdx: snap.endIdx,
    blockLines: snap.blockLines.slice(),
    blockHash: snap.blockHash,
    done: snap.done,
    dueDate: snap.dueDate,
    doneDate: snap.doneDate,
    ownerLineRaw: snap.ownerLineRaw
  };

  const nextBlock = snap.blockLines.slice();
  let head = nextBlock[0];

  if (typeof patch.setDone === 'boolean') {
    if (patch.setDone) {
      head = head.replace(/^- \[[ ]\]/, '- [x]');
      if (!/✅\s*\d{4}-\d{2}-\d{2}/.test(head)) {
        const dStr = patch.doneDate || todayShanghai(now);
        head = `${head.trimEnd()} ✅ ${dStr}`;
      }
    } else {
      head = head
        .replace(/^- \[[xX]\]/, '- [ ]')
        .replace(/\s*✅\s*\d{4}-\d{2}-\d{2}/g, ' ')
        .replace(/ {2,}/g, ' ')
        .trimEnd();
    }
  }

  if (patch.setDueDate !== undefined) {
    if (patch.setDueDate === null || patch.setDueDate === '') {
      head = head.replace(/\s*📅\s*\d{4}-\d{2}-\d{2}/g, '').trimEnd();
    } else {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(patch.setDueDate)) {
        throw Object.assign(new Error('非法日期格式，必须为 YYYY-MM-DD'), { statusCode: 400 });
      }
      if (/📅\s*\d{4}-\d{2}-\d{2}/.test(head)) {
        head = head.replace(/📅\s*\d{4}-\d{2}-\d{2}/, `📅 ${patch.setDueDate}`);
      } else if (/✅\s*\d{4}-\d{2}-\d{2}/.test(head)) {
        head = head.replace(/\s*(✅\s*\d{4}-\d{2}-\d{2})/, ` 📅 ${patch.setDueDate} $1`);
      } else {
        head = `${head.trimEnd()} 📅 ${patch.setDueDate}`;
      }
    }
  }

  nextBlock[0] = head;

  if (typeof patch.setOwner === 'string' && patch.setOwner.trim()) {
    const cleanOwner = patch.setOwner.trim().replace(/[\r\n]+/g, ' ');
    if (snap.ownerLineIdx >= 0) {
      const relIdx = snap.ownerLineIdx - snap.startIdx;
      const oldLine = nextBlock[relIdx];
      const prefix = oldLine.match(/^(\s+- (?:当前)?(?:处理人|负责人)[:：]\s*)/)?.[1] || '  - 当前处理人：';
      nextBlock[relIdx] = `${prefix}${cleanOwner}`;
    } else {
      nextBlock.splice(1, 0, `  - 当前处理人：${cleanOwner}`);
    }
  }

  const newLines = [
    ...snap.lines.slice(0, snap.startIdx),
    ...nextBlock,
    ...snap.lines.slice(snap.endIdx + 1)
  ];
  writeFileAtomically(filePath, newLines.join(snap.eol));

  // 写后立即回读验证（完成状态、完成日期、原到期日与处理人保留校验）
  const afterSnap = readTaskBlock(filePath, { lineNumber, title: snap.title });
  if (typeof patch.setDone === 'boolean') {
    if (afterSnap.done !== patch.setDone) {
      throw new Error('回读校验失败：完成状态与预期不符');
    }
    if (patch.setDone && !/^\d{4}-\d{2}-\d{2}$/.test(String(afterSnap.doneDate || ''))) {
      throw new Error('回读校验失败：缺少规范完成日期 ✅ YYYY-MM-DD');
    }
    if (!patch.setDone && afterSnap.doneDate !== null) {
      throw new Error('回读校验失败：重开后仍残留完成日期');
    }
  }
  if (patch.setDueDate !== undefined) {
    if ((afterSnap.dueDate || null) !== (patch.setDueDate || null)) {
      throw new Error('回读校验失败：截止日期与预期不符');
    }
  } else if ((afterSnap.dueDate || null) !== (before.dueDate || null)) {
    throw new Error('回读校验失败：原截止日期未保持不变');
  }
  if (patch.setOwner === undefined && (afterSnap.ownerLineRaw || null) !== (before.ownerLineRaw || null)) {
    throw new Error('回读校验失败：原处理人记录未保持不变');
  }

  return {
    ok: true,
    before,
    after: {
      file,
      lineNumber,
      title: afterSnap.title,
      blockLines: afterSnap.blockLines.slice(),
      blockHash: afterSnap.blockHash,
      done: afterSnap.done,
      dueDate: afterSnap.dueDate,
      doneDate: afterSnap.doneDate,
      ownerLineRaw: afterSnap.ownerLineRaw
    }
  };
}

const ACTION_STATE_WRITE_MAP = {
  active: '进行中',
  follow: '跟进中',
  unassigned: '待指派',
  paused: '暂停 · 不催办',
  held: '挂起 · 不催办',
  waiting_decision: '等待确认',
  blocked: '阻塞'
};

const BLOCK_HASH_RE = /^[a-f0-9]{16}$/;
const STATE_LINE_RE = /^\s+- (?:当前状态|任务状态)[:：]/;
const WAIT_LINE_RE = /^\s+- (?:在等什么|等待条件|挂起条件|恢复条件|等待事项)[:：]/;
const NEXT_COND_LINE_RE = /^\s+- (?:达到条件后的下一步|条件达成后下一步|恢复后下一步)[:：]/;

export function assertValidExpectedBlockHash(expectedBlockHash) {
  if (expectedBlockHash === undefined || expectedBlockHash === null) {
    throw Object.assign(new Error('缺少任务块并发校验哈希（expectedBlockHash），已拒绝写入，请刷新看板后重试'), {
      statusCode: 400,
      code: 'MISSING_BLOCK_HASH'
    });
  }
  if (typeof expectedBlockHash !== 'string' || !expectedBlockHash.trim()) {
    throw Object.assign(new Error('缺少任务块并发校验哈希（expectedBlockHash），已拒绝写入，请刷新看板后重试'), {
      statusCode: 400,
      code: 'MISSING_BLOCK_HASH'
    });
  }
  const normalized = expectedBlockHash.trim();
  if (!BLOCK_HASH_RE.test(normalized)) {
    throw Object.assign(new Error('任务块并发校验哈希格式无效，已拒绝写入，请刷新看板后重试'), {
      statusCode: 400,
      code: 'INVALID_BLOCK_HASH'
    });
  }
  return normalized;
}

function sanitizeSingleLine(raw, maxLen) {
  return String(raw || '')
    .replace(/[\u0000-\u001F\u007F]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

/**
 * 在原 Obsidian 任务块内受控维护「当前状态 / 在等什么 / 达到条件后的下一步 / 今日进展」：
 * - 绝不修改头行（复选框 - [ ]/- [x]、截止日 📅、计划日 ⏳、完成日 ✅）
 * - 绝不修改当前处理人，绝不删除历史进展行
 * - setActionState === 'keep'（默认）时完整保留既有暂停/挂起，绝不解除暂停
 * - 写前校验 blockHash，写后立即回读验证所有不变式与写入内容
 */
export function applyObsidianProgressPatch({
  tasksDir = TASKS_DIR,
  file,
  lineNumber,
  title,
  expectedBlockHash,
  patch = {},
  preserveContext = null,
  now = new Date()
}) {
  const validHash = assertValidExpectedBlockHash(expectedBlockHash);
  const filePath = resolveAllowedTaskFile(file, tasksDir);
  const snap = readTaskBlock(filePath, { lineNumber, title });

  if (snap.blockHash !== validHash) {
    throw Object.assign(new Error('Obsidian 任务内容在打开后已发生变化，已阻断写入，请刷新重试'), {
      statusCode: 409,
      code: 'SNAPSHOT_MISMATCH'
    });
  }

  const stateAction = patch.setActionState ? String(patch.setActionState).trim() : 'keep';
  if (stateAction !== 'keep' && !Object.prototype.hasOwnProperty.call(ACTION_STATE_WRITE_MAP, stateAction)) {
    throw Object.assign(new Error(`不支持的状态值：${stateAction}`), { statusCode: 400, code: 'INVALID_ACTION_STATE' });
  }

  const hasWaitingUpdate = patch.setWaitingFor !== undefined;
  const cleanWaiting = hasWaitingUpdate && patch.setWaitingFor !== null ? sanitizeSingleLine(patch.setWaitingFor, 200) : '';
  const hasNextUpdate = patch.setNextAfterCondition !== undefined;
  const cleanNext =
    hasNextUpdate && patch.setNextAfterCondition !== null ? sanitizeSingleLine(patch.setNextAfterCondition, 240) : '';
  const cleanProgress = patch.appendProgress ? sanitizeSingleLine(patch.appendProgress, 600) : '';

  if (stateAction === 'keep' && !hasWaitingUpdate && !hasNextUpdate && !cleanProgress) {
    throw Object.assign(new Error('请至少修改一项状态/条件或填写今日进展'), { statusCode: 400, code: 'EMPTY_PATCH' });
  }

  const before = {
    file,
    lineNumber,
    title: snap.title,
    headLine: snap.headLine,
    startIdx: snap.startIdx,
    endIdx: snap.endIdx,
    blockLines: snap.blockLines.slice(),
    blockHash: snap.blockHash,
    done: snap.done,
    dueDate: snap.dueDate,
    doneDate: snap.doneDate,
    ownerLineRaw: snap.ownerLineRaw
  };

  const nextBlock = snap.blockLines.slice();
  const findFirstSubIdx = (re) => {
    for (let i = 1; i < nextBlock.length; i++) {
      if (re.test(nextBlock[i])) return i;
    }
    return -1;
  };
  const headerInsertPos = () => {
    let pos = 1;
    const ownerRel = findFirstSubIdx(/^\s+- (?:当前)?(?:处理人|负责人)[:：]/);
    if (ownerRel >= 1) pos = Math.max(pos, ownerRel + 1);
    const stRel = findFirstSubIdx(STATE_LINE_RE);
    if (stRel >= 1) pos = Math.max(pos, stRel + 1);
    const wRel = findFirstSubIdx(WAIT_LINE_RE);
    if (wRel >= 1) pos = Math.max(pos, wRel + 1);
    const nRel = findFirstSubIdx(NEXT_COND_LINE_RE);
    if (nRel >= 1) pos = Math.max(pos, nRel + 1);
    return pos;
  };

  const upsertOrRemove = (re, label, value) => {
    const idx = findFirstSubIdx(re);
    if (!value) {
      if (idx >= 1) nextBlock.splice(idx, 1);
      return;
    }
    const line = `  - ${label}：${value}`;
    if (idx >= 1) {
      nextBlock[idx] = line;
    } else {
      nextBlock.splice(headerInsertPos(), 0, line);
    }
  };

  const changeLabels = [];
  if (stateAction !== 'keep') {
    const stateText = ACTION_STATE_WRITE_MAP[stateAction];
    upsertOrRemove(STATE_LINE_RE, '当前状态', stateText);
    changeLabels.push(`状态→${stateText}`);
  } else if (cleanProgress && findFirstSubIdx(STATE_LINE_RE) < 0 && preserveContext?.actionState) {
    // 保持现状且追加自由文本进展时，将既有状态固化为显式「当前状态：」，彻底禁止自由文本触发状态漂移或解除暂停/挂起
    const pinnedStateText = ACTION_STATE_WRITE_MAP[preserveContext.actionState];
    if (pinnedStateText) {
      upsertOrRemove(STATE_LINE_RE, '当前状态', pinnedStateText);
    }
  }
  if (hasWaitingUpdate) {
    upsertOrRemove(WAIT_LINE_RE, '在等什么', cleanWaiting);
    changeLabels.push(cleanWaiting ? '更新等待条件' : '清空等待条件');
  } else if (cleanProgress && findFirstSubIdx(WAIT_LINE_RE) < 0 && preserveContext?.waitingFor) {
    // 追加自由文本进展且未要求改等待条件时，固化既有恢复条件，防止被自由文本中的“等/待”覆盖
    const pinnedWait = sanitizeSingleLine(preserveContext.waitingFor, 200);
    if (pinnedWait) {
      upsertOrRemove(WAIT_LINE_RE, '在等什么', pinnedWait);
    }
  }
  if (hasNextUpdate) {
    upsertOrRemove(NEXT_COND_LINE_RE, '达到条件后的下一步', cleanNext);
    changeLabels.push(cleanNext ? '更新条件后下一步' : '清空条件后下一步');
  } else if (cleanProgress && findFirstSubIdx(NEXT_COND_LINE_RE) < 0 && preserveContext?.nextAfterCondition) {
    // 追加自由文本进展且未要求改下一步时，固化既有条件后下一步，防止自由文本漂移
    const pinnedNext = sanitizeSingleLine(preserveContext.nextAfterCondition, 240);
    if (pinnedNext) {
      upsertOrRemove(NEXT_COND_LINE_RE, '达到条件后的下一步', pinnedNext);
    }
  }
  let appendedLine = null;
  if (cleanProgress) {
    const today = todayShanghai(now);
    appendedLine = `  - ${today}：${cleanProgress}`;
    nextBlock.push(appendedLine);
    changeLabels.push('追加今日进展');
  }

  // 若最终文本完全无变化，直接返回幂等无写
  if (nextBlock.join('\n') === snap.blockLines.join('\n')) {
    return {
      ok: true,
      noOp: true,
      changeLabels: ['无实际变更'],
      before,
      after: {
        file,
        lineNumber,
        title: snap.title,
        blockLines: snap.blockLines.slice(),
        blockHash: snap.blockHash,
        done: snap.done,
        dueDate: snap.dueDate,
        doneDate: snap.doneDate,
        ownerLineRaw: snap.ownerLineRaw
      }
    };
  }

  const newLines = [
    ...snap.lines.slice(0, snap.startIdx),
    ...nextBlock,
    ...snap.lines.slice(snap.endIdx + 1)
  ];
  writeFileAtomically(filePath, newLines.join(snap.eol));

  // 写后立即回读验证所有保护不变式
  const afterSnap = readTaskBlock(filePath, { lineNumber, title: snap.title });
  if (afterSnap.headLine !== before.headLine) {
    throw new Error('回读校验失败：任务头行（复选框/截止日）发生了非预期变化');
  }
  if (afterSnap.done !== before.done) {
    throw new Error('回读校验失败：写入进展不得修改任务完成状态');
  }
  if ((afterSnap.dueDate || null) !== (before.dueDate || null)) {
    throw new Error('回读校验失败：写入进展不得修改原截止日期');
  }
  if ((afterSnap.ownerLineRaw || null) !== (before.ownerLineRaw || null)) {
    throw new Error('回读校验失败：写入进展不得修改原处理人');
  }
  if (appendedLine && !afterSnap.blockLines.includes(appendedLine)) {
    throw new Error('回读校验失败：未回读到刚追加的进展行');
  }

  return {
    ok: true,
    noOp: false,
    changeLabels,
    appendedLine,
    before,
    after: {
      file,
      lineNumber,
      title: afterSnap.title,
      blockLines: afterSnap.blockLines.slice(),
      blockHash: afterSnap.blockHash,
      done: afterSnap.done,
      dueDate: afterSnap.dueDate,
      doneDate: afterSnap.doneDate,
      ownerLineRaw: afterSnap.ownerLineRaw
    }
  };
}

/**
 * 写后解析回读校验失败时的安全条件回滚：
 * - 必须同时证明原哈希（expectedBeforeHash）与本次写后哈希（expectedAfterHash）归属；无法证明即拒绝写回。
 * - 仅当目标块当前哈希严格等于 expectedAfterHash 时允许替换目标块，并完整保留同文件其他任务块的并发修改。
 * - 写好临时文件后、提交 rename 前再次复核整文件哈希；若期间出现晚到外部写入，立即删除临时文件并跳过回滚（409）。
 * - rename 失败或回滚后回读未确证恢复原哈希时，绝不静默吞错、绝不自动重试，明确抛出失败异常。
 */
export function rollbackObsidianBlock({
  tasksDir = TASKS_DIR,
  file,
  lineNumber,
  title,
  expectedAfterHash,
  expectedBeforeHash,
  restoreBlockLines,
  beforeCommitHook = null,
  renameFn = fs.renameSync
}) {
  if (
    typeof expectedAfterHash !== 'string' ||
    !BLOCK_HASH_RE.test(expectedAfterHash.trim()) ||
    typeof expectedBeforeHash !== 'string' ||
    !BLOCK_HASH_RE.test(expectedBeforeHash.trim()) ||
    !Array.isArray(restoreBlockLines) ||
    restoreBlockLines.length === 0 ||
    sha1(restoreBlockLines.join('\n')) !== expectedBeforeHash.trim()
  ) {
    throw Object.assign(new Error('无法证明写前/写后任务块哈希归属，已拒绝自动回滚以保护现有文件'), {
      statusCode: 409,
      code: 'ROLLBACK_UNPROVEN_OWNERSHIP',
      rollbackOutcome: 'skipped_conflict'
    });
  }

  const afterHash = expectedAfterHash.trim();
  const beforeHash = expectedBeforeHash.trim();
  const filePath = resolveAllowedTaskFile(file, tasksDir);
  const rawBeforeRollback = fs.readFileSync(filePath, 'utf8');
  const fileHashBeforeRollback = sha1(rawBeforeRollback);

  const cur = locateTaskBlockInRaw(rawBeforeRollback, {
    lineNumber,
    title,
    expectedBlockHash: afterHash
  });
  if (!cur || cur.blockHash !== afterHash) {
    throw Object.assign(new Error('目标任务块已不再等于本次写后快照，已跳过自动回滚以保留外部人工编辑'), {
      statusCode: 409,
      code: 'ROLLBACK_SKIPPED_CONFLICT',
      rollbackOutcome: 'skipped_conflict'
    });
  }

  const newLines = [
    ...cur.lines.slice(0, cur.startIdx),
    ...restoreBlockLines,
    ...cur.lines.slice(cur.endIdx + 1)
  ];
  const mergedContent = newLines.join(cur.eol);
  const tmp = `${filePath}.boardtmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`;

  try {
    fs.writeFileSync(tmp, mergedContent, 'utf8');
    if (typeof beforeCommitHook === 'function') {
      beforeCommitHook();
    }
    const rawPreCommit = fs.readFileSync(filePath, 'utf8');
    if (sha1(rawPreCommit) !== fileHashBeforeRollback) {
      throw Object.assign(new Error('回滚提交前检测到晚到外部写入，已中止回滚并保留外部修改'), {
        statusCode: 409,
        code: 'ROLLBACK_SKIPPED_CONFLICT',
        rollbackOutcome: 'skipped_conflict'
      });
    }
    renameFn(tmp, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {
      // ignore temp cleanup failure; propagate primary error
    }
    if (err && (err.code === 'ROLLBACK_SKIPPED_CONFLICT' || err.code === 'ROLLBACK_UNPROVEN_OWNERSHIP')) {
      throw err;
    }
    throw Object.assign(
      new Error(`自动回滚落盘失败（未重试覆盖）：${err instanceof Error ? err.message : String(err)}`),
      {
        statusCode: 500,
        code: 'ROLLBACK_WRITE_FAILED',
        rollbackOutcome: 'failed',
        cause: err
      }
    );
  }

  // 仅在回读确证目标块已精确恢复到 expectedBeforeHash 时才回报已恢复
  let restored;
  try {
    restored = readTaskBlock(filePath, { lineNumber: cur.lineNumber, title });
  } catch (err) {
    throw Object.assign(
      new Error(`回滚后回读目标任务块失败：${err instanceof Error ? err.message : String(err)}`),
      {
        statusCode: 500,
        code: 'ROLLBACK_VERIFY_FAILED',
        rollbackOutcome: 'failed'
      }
    );
  }

  if (restored.blockHash !== beforeHash) {
    throw Object.assign(new Error('回滚后回读哈希与写前原快照不一致，未能确证恢复'), {
      statusCode: 500,
      code: 'ROLLBACK_VERIFY_FAILED',
      rollbackOutcome: 'failed'
    });
  }

  return {
    ok: true,
    outcome: 'restored_and_verified',
    restoredHash: restored.blockHash,
    lineNumber: cur.lineNumber
  };
}

/**
 * 安全撤销 Obsidian 修改：先重读核对当前块哈希 === after.blockHash，已被外部改动则拒绝覆盖！
 */
export function undoObsidianFieldPatch({ tasksDir = TASKS_DIR, file, lineNumber, title, expectedAfterHash, restoreBlockLines }) {
  const filePath = resolveAllowedTaskFile(file, tasksDir);
  const cur = readTaskBlock(filePath, { lineNumber, title });
  if (cur.blockHash !== expectedAfterHash) {
    throw Object.assign(new Error('Obsidian 任务在操作后已被外部修改，已阻止撤销以防覆盖新内容'), {
      statusCode: 409,
      code: 'UNDO_EXTERNAL_MODIFIED'
    });
  }
  const newLines = [
    ...cur.lines.slice(0, cur.startIdx),
    ...restoreBlockLines,
    ...cur.lines.slice(cur.endIdx + 1)
  ];
  writeFileAtomically(filePath, newLines.join(cur.eol));
  const verified = readTaskBlock(filePath, { lineNumber, title });
  return { ok: true, restoredHash: verified.blockHash, blockLines: verified.blockLines };
}

/**
 * 将独有 Mac 提醒导入指定项目任务页（追加至 ## 待办 末尾、## 探索研究 之前），绝不改动既有正文。
 */
export function importMacReminderToObsidian({
  tasksDir = TASKS_DIR,
  file,
  title,
  dueDate = null,
  owner = null,
  sourceReminderName,
  note = null,
  now = new Date()
}) {
  const filePath = resolveAllowedTaskFile(file, tasksDir);
  const raw = fs.readFileSync(filePath, 'utf8');
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const lines = raw.split(/\r?\n/);

  const cleanT = String(title || '').replace(/[\r\n]+/g, ' ').trim();
  if (!cleanT) throw Object.assign(new Error('导入标题不能为空'), { statusCode: 400 });

  // 写前查重：同项目页已有相同标题则阻断
  const dup = lines.find((l) => /^- \[[ xX]\]\s+/.test(l) && cleanTaskTitle(l) === cleanT);
  if (dup) {
    throw Object.assign(new Error(`目标任务页已存在同名任务「${cleanT}」，已阻断重复导入`), {
      statusCode: 409,
      code: 'DUPLICATE_TASK'
    });
  }

  const today = todayShanghai(now);
  const head = `- [ ] ${cleanT}${dueDate && /^\d{4}-\d{2}-\d{2}$/.test(dueDate) ? ` 📅 ${dueDate}` : ''}`;
  const insertedLines = [head];
  insertedLines.push(`  - 当前处理人：${owner && owner.trim() ? owner.trim() : '待确认'}`);
  const cleanNote = note ? String(note).replace(/[\r\n]+/g, ' ').trim().slice(0, 180) : '';
  insertedLines.push(
    `  - ${today}：从 Mac 提醒「${String(sourceReminderName || cleanT).replace(/[\r\n]+/g, ' ').slice(0, 80)}」确认导入${cleanNote ? `；原备注：${cleanNote}` : ''}。`
  );

  // 定位插入位置：## 探索研究 之前，或文件末尾
  let insertAt = lines.findIndex((l) => /^##\s+探索研究/.test(l));
  if (insertAt < 0) {
    insertAt = lines.length;
    while (insertAt > 0 && lines[insertAt - 1].trim() === '') insertAt--;
  } else {
    while (insertAt > 0 && lines[insertAt - 1].trim() === '') insertAt--;
  }

  const lineNumber = insertAt + 1;
  const newLines = [...lines.slice(0, insertAt), ...insertedLines, ...lines.slice(insertAt)];
  writeFileAtomically(filePath, newLines.join(eol));

  const verified = readTaskBlock(filePath, { lineNumber, title: cleanT });
  return {
    ok: true,
    file,
    lineNumber,
    title: cleanT,
    insertedLines: verified.blockLines.slice(),
    blockHash: verified.blockHash
  };
}

/**
 * 安全撤销导入：仅当该导入块原封不动（哈希未变）时移除，已被用户编辑则阻断！
 */
export function undoImportedObsidianTask({ tasksDir = TASKS_DIR, file, lineNumber, title, expectedAfterHash }) {
  const filePath = resolveAllowedTaskFile(file, tasksDir);
  const cur = readTaskBlock(filePath, { lineNumber, title });
  if (cur.blockHash !== expectedAfterHash) {
    throw Object.assign(new Error('导入后的任务已被编辑，已阻止撤销以防丢失新内容'), {
      statusCode: 409,
      code: 'UNDO_EXTERNAL_MODIFIED'
    });
  }
  const newLines = [...cur.lines.slice(0, cur.startIdx), ...cur.lines.slice(cur.endIdx + 1)];
  writeFileAtomically(filePath, newLines.join(cur.eol));
  return { ok: true, removedLines: cur.blockLines.length };
}

/**
 * Pure single-pass computation of combined progress + state + waiting + next + owner + done block
 * so disk is written ONCE atomically (R2-1).
 */
export function computeCombinedTaskBlock({ snap, patch, task, now = new Date() }) {
  const nextBlock = snap.blockLines.slice();
  let head = nextBlock[0];

  const stateAction = patch.setActionState ? String(patch.setActionState).trim() : 'keep';
  if (stateAction !== 'keep' && !Object.prototype.hasOwnProperty.call(ACTION_STATE_WRITE_MAP, stateAction)) {
    throw Object.assign(new Error(`不支持的状态值：${stateAction}`), {
      statusCode: 400,
      code: 'INVALID_ACTION_STATE'
    });
  }

  const hasWaitingUpdate = patch.setWaitingFor !== undefined;
  const cleanWaiting =
    hasWaitingUpdate && patch.setWaitingFor !== null ? sanitizeSingleLine(patch.setWaitingFor, 200) : '';
  const hasNextUpdate = patch.setNextAfterCondition !== undefined;
  const cleanNext =
    hasNextUpdate && patch.setNextAfterCondition !== null ? sanitizeSingleLine(patch.setNextAfterCondition, 240) : '';
  const cleanProgress = patch.appendProgress ? sanitizeSingleLine(patch.appendProgress, 600) : '';
  const cleanOwner =
    typeof patch.setOwner === 'string' && patch.setOwner.trim() ? sanitizeSingleLine(patch.setOwner, 80) : null;
  const hasCloseout = patch.closeoutBackfill !== undefined && patch.closeoutBackfill !== null;
  const closeout = hasCloseout ? validateCloseoutBackfill(patch.closeoutBackfill, { now }) : null;

  if (closeout) {
    if (closeout.mode === 'backfill') {
      if (
        patch.setDone !== undefined ||
        cleanOwner !== null ||
        stateAction !== 'keep' ||
        hasWaitingUpdate ||
        hasNextUpdate ||
        cleanProgress
      ) {
        throw Object.assign(new Error('事后补录仅允许追加完成补录行，不得同时修改头行、负责人或其他字段'), {
          statusCode: 400,
          code: 'INVALID_CLOSEOUT_BACKFILL'
        });
      }
      if (!snap.done) {
        throw Object.assign(new Error('任务尚未完成，请使用关单补录而非事后补录'), {
          statusCode: 409,
          code: 'TASK_NOT_DONE'
        });
      }
    } else if (closeout.mode === 'close') {
      if (patch.setDone === false) {
        throw Object.assign(new Error('关单补录模式与 setDone=false 冲突'), {
          statusCode: 400,
          code: 'INVALID_CLOSEOUT_BACKFILL'
        });
      }
    }
  }

  const effectiveSetDone = closeout?.mode === 'close' ? true : patch.setDone;
  const hasDoneUpdate = typeof effectiveSetDone === 'boolean';

  if (
    stateAction === 'keep' &&
    !hasWaitingUpdate &&
    !hasNextUpdate &&
    !cleanProgress &&
    !cleanOwner &&
    !hasDoneUpdate &&
    !closeout
  ) {
    throw Object.assign(new Error('请至少修改一项进展、状态、负责人、关单补录或完成状态'), {
      statusCode: 400,
      code: 'EMPTY_PATCH'
    });
  }

  // Build & validate closeout line FIRST (persist content semantically before closing head)
  let appendedCloseoutLine = null;
  let duplicateCloseoutSkipped = false;
  if (closeout && closeout.shouldAppendLine && closeout.formattedLine) {
    const existingDedupKeys = new Set(
      snap.blockLines.slice(1).map(extractLineCloseoutDedupKey).filter(Boolean)
    );
    if (closeout.dedupBodyKey && existingDedupKeys.has(closeout.dedupBodyKey)) {
      duplicateCloseoutSkipped = true;
    } else {
      appendedCloseoutLine = closeout.formattedLine;
    }
  }

  if (closeout?.mode === 'close' && snap.done) {
    const sameDoneDate = !closeout.actualDoneDate || snap.doneDate === closeout.actualDoneDate;
    if (!(sameDoneDate && (!closeout.shouldAppendLine || duplicateCloseoutSkipped))) {
      throw Object.assign(new Error('任务已完成，如需补充完成依据请使用「补录说明」'), {
        statusCode: 409,
        code: 'TASK_ALREADY_DONE'
      });
    }
  }

  if (hasDoneUpdate) {
    if (effectiveSetDone) {
      const doneDateStr = closeout?.actualDoneDate || todayShanghai(now);
      head = head.replace(/^- \[[ ]\]/, '- [x]');
      if (/✅\s*\d{4}-\d{2}-\d{2}/.test(head)) {
        if (closeout?.actualDoneDate) {
          head = head.replace(/✅\s*\d{4}-\d{2}-\d{2}/, `✅ ${doneDateStr}`);
        }
      } else {
        head = `${head.trimEnd()} ✅ ${doneDateStr}`;
      }
    } else {
      head = head
        .replace(/^- \[[xX]\]/, '- [ ]')
        .replace(/\s*✅\s*\d{4}-\d{2}-\d{2}/g, ' ')
        .replace(/ {2,}/g, ' ')
        .trimEnd();
    }
    nextBlock[0] = head;
  }

  const findFirstSubIdx = (re) => {
    for (let i = 1; i < nextBlock.length; i++) {
      if (re.test(nextBlock[i])) return i;
    }
    return -1;
  };

  if (cleanOwner) {
    const ownerRel = findFirstSubIdx(OWNER_LINE_RE);
    if (ownerRel >= 1) {
      const prefix =
        nextBlock[ownerRel].match(/^(\s+- (?:当前)?(?:处理人|负责人)[:：]\s*)/)?.[1] || '  - 当前处理人：';
      nextBlock[ownerRel] = `${prefix}${cleanOwner}`;
    } else {
      nextBlock.splice(1, 0, `  - 当前处理人：${cleanOwner}`);
    }
  }

  const headerInsertPos = () => {
    let pos = 1;
    const oRel = findFirstSubIdx(OWNER_LINE_RE);
    if (oRel >= 1) pos = Math.max(pos, oRel + 1);
    const stRel = findFirstSubIdx(STATE_LINE_RE);
    if (stRel >= 1) pos = Math.max(pos, stRel + 1);
    const wRel = findFirstSubIdx(WAIT_LINE_RE);
    if (wRel >= 1) pos = Math.max(pos, wRel + 1);
    const nRel = findFirstSubIdx(NEXT_COND_LINE_RE);
    if (nRel >= 1) pos = Math.max(pos, nRel + 1);
    return pos;
  };

  const upsertOrRemove = (re, label, value) => {
    const idx = findFirstSubIdx(re);
    if (!value) {
      if (idx >= 1) nextBlock.splice(idx, 1);
      return;
    }
    const line = `  - ${label}：${value}`;
    if (idx >= 1) nextBlock[idx] = line;
    else nextBlock.splice(headerInsertPos(), 0, line);
  };

  if (stateAction !== 'keep') {
    upsertOrRemove(STATE_LINE_RE, '当前状态', ACTION_STATE_WRITE_MAP[stateAction]);
  } else if (
    cleanProgress &&
    !closeout &&
    findFirstSubIdx(STATE_LINE_RE) < 0 &&
    (task?.actionState === 'paused' || task?.actionState === 'held')
  ) {
    upsertOrRemove(STATE_LINE_RE, '当前状态', ACTION_STATE_WRITE_MAP[task.actionState]);
  }

  if (hasWaitingUpdate) {
    upsertOrRemove(WAIT_LINE_RE, '在等什么', cleanWaiting);
  } else if (cleanProgress && !closeout && findFirstSubIdx(WAIT_LINE_RE) < 0 && task?.waitingFor) {
    const pinnedWait = sanitizeSingleLine(task.waitingFor, 200);
    if (pinnedWait) upsertOrRemove(WAIT_LINE_RE, '在等什么', pinnedWait);
  }

  if (hasNextUpdate) {
    upsertOrRemove(NEXT_COND_LINE_RE, '达到条件后的下一步', cleanNext);
  } else if (cleanProgress && !closeout && findFirstSubIdx(NEXT_COND_LINE_RE) < 0 && task?.nextAfterCondition) {
    const pinnedNext = sanitizeSingleLine(task.nextAfterCondition, 240);
    if (pinnedNext) upsertOrRemove(NEXT_COND_LINE_RE, '达到条件后的下一步', pinnedNext);
  }

  let appendedLine = null;
  if (cleanProgress) {
    appendedLine = `  - ${todayShanghai(now)}：${cleanProgress}`;
    nextBlock.push(appendedLine);
  }

  if (appendedCloseoutLine) {
    nextBlock.push(appendedCloseoutLine);
  }

  return {
    nextBlock,
    appendedLine,
    appendedCloseoutLine,
    closeout,
    duplicateCloseoutSkipped,
    effectiveSetDone,
    noOp: nextBlock.join('\n') === snap.blockLines.join('\n')
  };
}

export function locateTaskBlockByHashOrLine(filePath, { lineNumber, title, expectedBlockHash }) {
  const raw = fs.readFileSync(filePath, 'utf8');
  return locateTaskBlockInRaw(raw, { lineNumber, title, expectedBlockHash });
}

/**
 * R2-1 & R2-2 controlled single-atomic-write update under advisory stale-reclaiming lock.
 */
export function applyControlledObsidianUpdate({
  tasksDir = TASKS_DIR,
  task,
  expectedBlockHash,
  expectedFileHash = null,
  patch,
  now = new Date(),
  staleLockMs = STALE_LOCK_MS,
  beforeCommitHook = null,
  onAtomicWrite = null
}) {
  const filePath = resolveAllowedTaskFile(task.file, tasksDir);
  return withAdvisoryFileLock(
    filePath,
    ({ reclaimedStale }) => {
      const lockedRaw = fs.readFileSync(filePath, 'utf8');
      const lockedFileHash = sha1(lockedRaw);
      const lockedSnap = readTaskBlock(filePath, { lineNumber: task.lineNumber, title: task.title });

      if (expectedBlockHash && lockedSnap.blockHash !== expectedBlockHash) {
        throw Object.assign(new Error('Obsidian 任务块已变化，已阻断写入'), {
          statusCode: 409,
          code: 'SNAPSHOT_MISMATCH'
        });
      }
      if (expectedFileHash && lockedFileHash !== expectedFileHash) {
        throw Object.assign(new Error('获取文件锁后检测到外部并发修改，已阻断写入'), {
          statusCode: 409,
          code: 'SNAPSHOT_MISMATCH'
        });
      }

      const { nextBlock, appendedLine, appendedCloseoutLine, closeout, duplicateCloseoutSkipped, effectiveSetDone, noOp } =
        computeCombinedTaskBlock({
          snap: lockedSnap,
          patch,
          task,
          now
        });

      const beforeSnap = {
        file: task.file,
        lineNumber: task.lineNumber,
        title: lockedSnap.title,
        headLine: lockedSnap.headLine,
        blockLines: lockedSnap.blockLines.slice(),
        blockHash: lockedSnap.blockHash,
        done: lockedSnap.done,
        dueDate: lockedSnap.dueDate,
        doneDate: lockedSnap.doneDate,
        ownerLineRaw: lockedSnap.ownerLineRaw
      };

      if (noOp) {
        return {
          ok: true,
          status: 'already_matched',
          idempotent: true,
          duplicateCloseoutSkipped,
          closeout,
          before: beforeSnap,
          after: beforeSnap,
          reclaimedStaleLock: reclaimedStale,
          message: duplicateCloseoutSkipped
            ? '任务页已存在相同完成依据记录（幂等去重，未重复追加）'
            : 'Obsidian 任务页已是目标内容（无实际改动）'
        };
      }

      const mergedLines = [
        ...lockedSnap.lines.slice(0, lockedSnap.startIdx),
        ...nextBlock,
        ...lockedSnap.lines.slice(lockedSnap.endIdx + 1)
      ];

      atomicSingleWriteWithVerify({
        filePath,
        expectedFileHash: lockedFileHash,
        content: mergedLines.join(lockedSnap.eol),
        beforeCommitHook,
        conflictCode: 'SNAPSHOT_MISMATCH'
      });
      if (typeof onAtomicWrite === 'function') onAtomicWrite();

      const afterSnap = readTaskBlock(filePath, { lineNumber: task.lineNumber, title: lockedSnap.title });
      const rereadRaw = fs.readFileSync(filePath, 'utf8');
      const parsedCheck = parseTaskMarkdown(rereadRaw, {
        file: task.file,
        filePath,
        mtimeIso: now.toISOString(),
        todayYmd: todayShanghai(now)
      });
      const foundTask = parsedCheck.tasks.find(
        (x) => x.title === lockedSnap.title && x.blockHash === afterSnap.blockHash
      );
      if (!foundTask) {
        throw Object.assign(new Error('写后全量解析回读未命中目标任务块'), {
          statusCode: 500,
          code: 'READBACK_MISMATCH'
        });
      }
      if (typeof effectiveSetDone === 'boolean' && afterSnap.done !== effectiveSetDone) {
        throw Object.assign(new Error('回读校验失败：完成状态与预期不符'), {
          statusCode: 500,
          code: 'READBACK_MISMATCH'
        });
      }
      if (closeout?.mode === 'close' && afterSnap.doneDate !== closeout.actualDoneDate) {
        throw Object.assign(new Error('回读校验失败：实际完成日期 ✅ YYYY-MM-DD 与预期不符'), {
          statusCode: 500,
          code: 'READBACK_MISMATCH'
        });
      }
      if (closeout?.mode === 'backfill' && afterSnap.headLine !== beforeSnap.headLine) {
        throw Object.assign(new Error('回读校验失败：事后补录不得修改任务头行与原完成日期'), {
          statusCode: 500,
          code: 'READBACK_MISMATCH'
        });
      }
      if (effectiveSetDone === false) {
        if (afterSnap.doneDate !== null) {
          throw Object.assign(new Error('回读校验失败：重开后仍残留完成日期'), {
            statusCode: 500,
            code: 'READBACK_MISMATCH'
          });
        }
        // Reopen MUST preserve all historical dated closeout/backfill lines intact
        for (const prevLine of beforeSnap.blockLines.slice(1)) {
          if (/^\s+-\s+\d{4}-\d{2}-\d{2}.*(?:关单记录|完成补录)/.test(prevLine) && !afterSnap.blockLines.includes(prevLine)) {
            throw Object.assign(new Error('回读校验失败：重开后丢失了历史关单记录'), {
              statusCode: 500,
              code: 'READBACK_MISMATCH'
            });
          }
        }
      }
      if ((afterSnap.dueDate || null) !== (beforeSnap.dueDate || null)) {
        throw Object.assign(new Error('回读校验失败：原截止日期未保持不变'), {
          statusCode: 500,
          code: 'READBACK_MISMATCH'
        });
      }
      if (patch.setOwner === undefined && (afterSnap.ownerLineRaw || null) !== (beforeSnap.ownerLineRaw || null)) {
        throw Object.assign(new Error('回读校验失败：原处理人未保持不变'), {
          statusCode: 500,
          code: 'READBACK_MISMATCH'
        });
      }
      if (appendedLine && !afterSnap.blockLines.includes(appendedLine)) {
        throw Object.assign(new Error('回读校验失败：未回读到追加进展行'), {
          statusCode: 500,
          code: 'READBACK_MISMATCH'
        });
      }
      if (appendedCloseoutLine && !afterSnap.blockLines.includes(appendedCloseoutLine)) {
        throw Object.assign(new Error('回读校验失败：未回读到写入的完成依据记录行'), {
          statusCode: 500,
          code: 'READBACK_MISMATCH'
        });
      }

      const successMessage =
        closeout?.mode === 'backfill'
          ? '已完成任务页补录说明并回读确认（未修改原完成日期与提醒）'
          : closeout?.mode === 'close'
            ? appendedCloseoutLine
              ? `已先保存完成依据并标记完成（✅ ${afterSnap.doneDate}）且全量回读确认`
              : `已快速标记完成（✅ ${afterSnap.doneDate}）并回读确认`
            : 'Obsidian 任务页已单次原子落盘并全量解析回读确认';

      return {
        ok: true,
        status: 'updated_and_verified',
        closeout,
        appendedCloseoutLine,
        before: beforeSnap,
        after: {
          file: task.file,
          lineNumber: task.lineNumber,
          title: afterSnap.title,
          headLine: afterSnap.headLine,
          blockLines: afterSnap.blockLines.slice(),
          blockHash: afterSnap.blockHash,
          done: afterSnap.done,
          dueDate: afterSnap.dueDate,
          doneDate: afterSnap.doneDate,
          ownerLineRaw: afterSnap.ownerLineRaw
        },
        reclaimedStaleLock: reclaimedStale,
        message: successMessage
      };
    },
    { staleLockMs, nowMsFn: () => now.getTime() }
  );
}

/**
 * R2 hardened conditional rollback / undo block restore under advisory lock + fsyncSync + pre-rename whole-file verify.
 */
export function rollbackControlledObsidianBlock({
  tasksDir = TASKS_DIR,
  file,
  lineNumber,
  title,
  expectedAfterHash,
  expectedBeforeHash,
  restoreBlockLines,
  beforeCommitHook = null,
  staleLockMs = STALE_LOCK_MS,
  nowMsFn = () => Date.now()
}) {
  if (
    typeof expectedAfterHash !== 'string' ||
    !BLOCK_HASH_RE.test(expectedAfterHash.trim()) ||
    typeof expectedBeforeHash !== 'string' ||
    !BLOCK_HASH_RE.test(expectedBeforeHash.trim()) ||
    !Array.isArray(restoreBlockLines) ||
    restoreBlockLines.length === 0 ||
    sha1(restoreBlockLines.join('\n')) !== expectedBeforeHash.trim()
  ) {
    throw Object.assign(new Error('无法证明写前/写后任务块哈希归属，已拒绝自动回滚'), {
      statusCode: 409,
      code: 'ROLLBACK_UNPROVEN_OWNERSHIP',
      rollbackOutcome: 'skipped_conflict'
    });
  }

  const afterHash = expectedAfterHash.trim();
  const beforeHash = expectedBeforeHash.trim();
  const filePath = resolveAllowedTaskFile(file, tasksDir);

  return withAdvisoryFileLock(
    filePath,
    () => {
      const rawBefore = fs.readFileSync(filePath, 'utf8');
      const fileHashBefore = sha1(rawBefore);
      const cur = locateTaskBlockInRaw(rawBefore, {
        lineNumber,
        title,
        expectedBlockHash: afterHash
      });
      if (!cur || cur.blockHash !== afterHash) {
        throw Object.assign(new Error('目标任务块已不再等于本次写后快照，已跳过自动回滚以保留外部人工编辑'), {
          statusCode: 409,
          code: 'ROLLBACK_SKIPPED_CONFLICT',
          rollbackOutcome: 'skipped_conflict'
        });
      }

      const newLines = [
        ...cur.lines.slice(0, cur.startIdx),
        ...restoreBlockLines,
        ...cur.lines.slice(cur.endIdx + 1)
      ];
      atomicSingleWriteWithVerify({
        filePath,
        expectedFileHash: fileHashBefore,
        content: newLines.join(cur.eol),
        beforeCommitHook,
        conflictCode: 'ROLLBACK_SKIPPED_CONFLICT',
        conflictExtra: { rollbackOutcome: 'skipped_conflict' }
      });

      const restored = readTaskBlock(filePath, { lineNumber: cur.lineNumber, title });
      if (restored.blockHash !== beforeHash) {
        throw Object.assign(new Error('回滚后回读哈希与写前原快照不一致'), {
          statusCode: 500,
          code: 'ROLLBACK_VERIFY_FAILED',
          rollbackOutcome: 'failed'
        });
      }
      return {
        ok: true,
        outcome: 'restored_and_verified',
        restoredHash: restored.blockHash,
        lineNumber: cur.lineNumber
      };
    },
    { staleLockMs, nowMsFn }
  );
}

/**
 * Resolves a safe target task markdown file for task creation:
 * - Rejects non-.md, README.md, project-task-context.md, path traversal, and symlinks.
 * - Allows any already-existing real `.md` task file inside `tasksDir`, OR any whitelisted
 *   file in `ALLOWED_TASK_FILES` (creating the initial file scaffold if missing).
 */
function resolveTaskCreateTarget({ file, project, tasksDir = TASKS_DIR }) {
  const base = path.basename(String(file || ''));
  if (!base || base !== file || !/\.md$/i.test(base)) {
    throw Object.assign(new Error('非法任务文件名'), { statusCode: 400, code: 'INVALID_FILE' });
  }
  if (base === 'README.md' || base === 'project-task-context.md') {
    throw Object.assign(new Error('禁止写入非任务页文件'), { statusCode: 403, code: 'FORBIDDEN_FILE' });
  }
  fs.mkdirSync(tasksDir, { recursive: true });
  const realRoot = fs.realpathSync(tasksDir);
  const full = path.join(realRoot, base);

  let exists = false;
  try {
    const ls = fs.lstatSync(full);
    if (ls.isSymbolicLink() || !ls.isFile()) {
      throw Object.assign(new Error('目标任务文件为软链接或非普通文件，已拒绝写入'), {
        statusCode: 403,
        code: 'PATH_ESCAPE'
      });
    }
    exists = true;
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }

  if (!exists) {
    if (!ALLOWED_TASK_FILES.includes(base)) {
      throw Object.assign(new Error(`文件不在白名单中且尚未存在：${base}`), {
        statusCode: 403,
        code: 'FORBIDDEN_FILE'
      });
    }
    const headerProj = sanitizeSingleLine(project || PROJECT_FILE_MAP[base] || base.replace(/\.md$/i, ''), 60) || '待办';
    fs.writeFileSync(full, `# ${headerProj}\n\n## 待办\n`, { encoding: 'utf8', mode: 0o644, flag: 'wx' });
  }

  const realFile = fs.realpathSync(full);
  if (!realFile.startsWith(realRoot + path.sep)) {
    throw Object.assign(new Error('检测到软链接路径越界'), { statusCode: 403, code: 'PATH_ESCAPE' });
  }
  return { filePath: realFile, file: base, project: PROJECT_FILE_MAP[base] || project || base.replace(/\.md$/i, '') };
}

/**
 * Deterministically appends a single new Markdown task under `## 待办` with advisory file lock,
 * whole-file SHA-1 pre-rename verification, fsync, and full parse readback verification.
 */
export function createObsidianTask({
  tasksDir = TASKS_DIR,
  file = 'demo-a.md',
  project = '',
  title,
  owner = '本人',
  dueDate = null,
  waitingFor = '',
  nextAfterCondition = '',
  now = new Date(),
  staleLockMs = STALE_LOCK_MS
} = {}) {
  const cleanTitle = sanitizeSingleLine(title, 200);
  if (!cleanTitle) {
    throw Object.assign(new Error('请填写任务标题'), { statusCode: 400, code: 'EMPTY_TITLE' });
  }
  if (/\[\[|\]\(/.test(cleanTitle)) {
    throw Object.assign(new Error('任务标题请填写纯文本，不要包含 Markdown 链接语法'), {
      statusCode: 400,
      code: 'INVALID_TITLE'
    });
  }
  const cleanOwner = sanitizeSingleLine(owner || '本人', 80) || '本人';
  const cleanWaiting = sanitizeSingleLine(waitingFor || '', 200);
  const cleanNext = sanitizeSingleLine(nextAfterCondition || '', 240);
  if (/\[\[|\]\(/.test(cleanWaiting) || /\[\[|\]\(/.test(cleanNext)) {
    throw Object.assign(new Error('在等/下一步请填写纯文本或直接粘贴网址'), {
      statusCode: 400,
      code: 'GLANCE_MARKDOWN_LINK'
    });
  }
  let cleanDue = null;
  if (dueDate !== undefined && dueDate !== null && String(dueDate).trim() !== '') {
    const ymd = String(dueDate).trim();
    if (!isValidCalendarYmd(ymd)) {
      throw Object.assign(new Error('截止日期格式无效，须为有效 YYYY-MM-DD'), {
        statusCode: 400,
        code: 'INVALID_DUE_DATE'
      });
    }
    cleanDue = ymd;
  }

  const target = resolveTaskCreateTarget({ file, project, tasksDir });

  return withAdvisoryFileLock(
    target.filePath,
    () => {
      const raw = fs.readFileSync(target.filePath, 'utf8');
      const fileHashBefore = sha1(raw);
      const eol = raw.includes('\r\n') ? '\r\n' : '\n';
      const lines = raw.split(/\r?\n/);

      const headLine = cleanDue ? `- [ ] ${cleanTitle} 📅 ${cleanDue}` : `- [ ] ${cleanTitle}`;
      const newBlock = [headLine, `  - 当前处理人：${cleanOwner}`];
      if (cleanWaiting) newBlock.push(`  - 在等什么：${cleanWaiting}`);
      if (cleanNext) newBlock.push(`  - 达到条件后的下一步：${cleanNext}`);

      let todoIdx = lines.findIndex((l) => /^##\s+待办\s*$/.test(l.trim()));
      let nextLines;
      if (todoIdx >= 0) {
        let insertAt = lines.length;
        for (let i = todoIdx + 1; i < lines.length; i++) {
          if (/^##\s+/.test(lines[i])) {
            insertAt = i;
            break;
          }
        }
        while (insertAt > todoIdx + 1 && lines[insertAt - 1].trim() === '') {
          insertAt--;
        }
        const beforePart = lines.slice(0, insertAt);
        const afterPart = lines.slice(insertAt);
        const needLeadingBlank = beforePart.length > todoIdx + 1 ? false : true;
        const prefix = needLeadingBlank ? [...beforePart, ''] : beforePart;
        const suffix = afterPart.length && afterPart[0].trim() !== '' ? ['', ...afterPart] : afterPart;
        nextLines = [...prefix, ...newBlock, ...suffix];
      } else {
        const trimmed = lines.slice();
        while (trimmed.length && trimmed[trimmed.length - 1].trim() === '') trimmed.pop();
        nextLines = [...trimmed, '', '## 待办', '', ...newBlock, ''];
      }

      const content = nextLines.join(eol).replace(/\n*$/, eol);
      atomicSingleWriteWithVerify({
        filePath: target.filePath,
        expectedFileHash: fileHashBefore,
        content,
        conflictCode: 'SNAPSHOT_MISMATCH'
      });

      const rereadRaw = fs.readFileSync(target.filePath, 'utf8');
      const parsed = parseTaskMarkdown(rereadRaw, {
        file: target.file,
        filePath: target.filePath,
        mtimeIso: now.toISOString(),
        todayYmd: todayShanghai(now)
      });
      const expectedBlockHash = sha1(newBlock.join('\n'));
      const created =
        parsed.tasks.find((t) => t.title === cleanTitle && t.blockHash === expectedBlockHash) ||
        parsed.tasks.filter((t) => t.title === cleanTitle).pop();
      if (!created) {
        throw Object.assign(new Error('新建任务后回读校验未命中目标条目'), {
          statusCode: 500,
          code: 'READBACK_MISMATCH'
        });
      }
      return {
        ok: true,
        status: 'created_and_verified',
        file: target.file,
        filePath: target.filePath,
        project: parsed.project || target.project,
        task: created,
        blockLines: newBlock,
        afterFileHash: sha1(rereadRaw),
        message: `已在 ${target.file} 新建任务「${cleanTitle}」并回读确认`
      };
    },
    { staleLockMs, nowMsFn: () => now.getTime() }
  );
}
