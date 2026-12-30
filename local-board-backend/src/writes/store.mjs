import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { RUN_DIR } from '../config.mjs';
import { toShanghaiDate, toShanghaiDateTime } from '../utils/dates.mjs';
import { computeStableSourceKey } from '../utils/dispatch-identity.mjs';

function atomicWriteJson(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

function safeReadJson(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

export function createLocalStateStore({ runDir = RUN_DIR } = {}) {
  const ignorePath = path.join(runDir, 'ignored-conflicts.json');
  const historyPath = path.join(runDir, 'ops-history.json');
  const ledgerPath = path.join(runDir, 'dispatch-ledger.json');
  const linksPath = path.join(runDir, 'explicit-links.json');

  function getIgnoredMap() {
    const raw = safeReadJson(ignorePath, { items: {} });
    return raw && typeof raw.items === 'object' ? raw.items : {};
  }

  function setIgnored(conflictId, { fingerprint, title, summary, now = new Date() }) {
    const items = getIgnoredMap();
    items[conflictId] = {
      conflictId,
      fingerprint,
      title: String(title || '').slice(0, 120),
      summary: String(summary || '').slice(0, 180),
      ignoredAt: now.toISOString()
    };
    atomicWriteJson(ignorePath, { version: 1, items });
    return items[conflictId];
  }

  function removeIgnored(conflictId) {
    const items = getIgnoredMap();
    const existed = Object.prototype.hasOwnProperty.call(items, conflictId);
    delete items[conflictId];
    atomicWriteJson(ignorePath, { version: 1, items });
    return existed;
  }

  /**
   * 检查忽略状态：
   * - 指纹完全一致 => ignored: true
   * - 曾忽略但两端差异指纹已变化 => ignored: false, resurfaced: true（重新提示！）
   */
  function evaluateIgnoreState(conflictId, currentFingerprint) {
    const entry = getIgnoredMap()[conflictId];
    if (!entry) return { ignored: false, resurfaced: false, ignoredAt: null };
    if (entry.fingerprint === currentFingerprint) {
      return { ignored: true, resurfaced: false, ignoredAt: entry.ignoredAt };
    }
    return { ignored: false, resurfaced: true, ignoredAt: entry.ignoredAt };
  }

  function listHistory(limit = 50) {
    const raw = safeReadJson(historyPath, { ops: [] });
    const ops = Array.isArray(raw.ops) ? raw.ops : [];
    return ops.slice(0, limit);
  }

  function getOperation(opId) {
    return listHistory(200).find((o) => o.opId === opId) || null;
  }

  function findOperationByIdempotencyKey(idempotencyKey) {
    const key = typeof idempotencyKey === 'string' ? idempotencyKey.trim() : '';
    if (!key) return null;
    return listHistory(200).find((o) => o && o.idempotencyKey === key) || null;
  }

  function recordOperation(op) {
    const raw = safeReadJson(historyPath, { ops: [] });
    const ops = Array.isArray(raw.ops) ? raw.ops : [];
    const entry = {
      opId: op.opId || `op_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
      timestamp: op.timestamp || new Date().toISOString(),
      ...op
    };
    ops.unshift(entry);
    atomicWriteJson(historyPath, { version: 1, ops: ops.slice(0, 120) });
    return entry;
  }

  function updateOperation(opId, patch) {
    const raw = safeReadJson(historyPath, { ops: [] });
    const ops = Array.isArray(raw.ops) ? raw.ops : [];
    const idx = ops.findIndex((o) => o.opId === opId);
    if (idx < 0) return null;
    ops[idx] = { ...ops[idx], ...patch };
    atomicWriteJson(historyPath, { version: 1, ops });
    return ops[idx];
  }

  // --- Persistent Dispatch Ledger (.run/dispatch-ledger.json) ---
  // 自动只读合并历史 .run/ops-history.json 中旧的 send_to_mac_home 确认回执，确保旧送达记录不丢失。
  function convertLegacySendOp(op) {
    const tid = op.targetIds || {};
    const receipt = op.deliveryReceipt || null;
    const sentAt = receipt?.sentAt || op.timestamp || new Date().toISOString();
    const isSucceeded = op.status === 'succeeded' && Boolean(receipt?.accepted !== false);
    const sourceKey =
      op.sourceKey ||
      computeStableSourceKey({
        file: tid.file || '',
        title: op.title || ''
      });
    return {
      dispatchId: op.dispatchId || op.correlationId || `legacy_${String(op.opId || '').slice(-10)}`,
      correlationId: op.correlationId || null,
      legacyOpId: op.opId || null,
      sourceKey,
      taskId: tid.taskId || null,
      file: tid.file || null,
      lineNumber: tid.lineNumber || null,
      project: op.project || '',
      title: op.title || '',
      titleAliases: op.title ? [op.title] : [],
      draftSha1: op.draftMeta?.sha1 || null,
      draftLength: op.draftMeta?.length || null,
      status: isSucceeded ? 'delivered' : op.status === 'unknown_receipt' ? 'unknown_receipt' : 'failed_not_sent',
      sentAt,
      sentDateShanghai: toShanghaiDate(sentAt),
      sentTimeShanghai: toShanghaiDateTime(sentAt),
      receipt,
      retryRequestId: receipt?.requestId || null,
      error: op.error || null,
      recoveredFromOps: true
    };
  }

  function listDispatches(limit = 200) {
    const raw = safeReadJson(ledgerPath, { dispatches: [] });
    const stored = Array.isArray(raw.dispatches) ? raw.dispatches.slice() : [];
    const seenKeys = new Set();
    for (const d of stored) {
      if (d.dispatchId) seenKeys.add(`id:${d.dispatchId}`);
      if (d.legacyOpId) seenKeys.add(`op:${d.legacyOpId}`);
      if (d.receipt?.requestId) seenKeys.add(`req:${d.receipt.requestId}`);
    }

    // 只读补入 ops-history.json 中早期的 send_to_mac_home 回执（幂等，不修改 ops-history.json）
    const histRaw = safeReadJson(historyPath, { ops: [] });
    const histOps = Array.isArray(histRaw.ops) ? histRaw.ops : [];
    for (const op of histOps) {
      if (op.actionType !== 'send_to_mac_home') continue;
      const reqId = op.deliveryReceipt?.requestId;
      if (op.opId && seenKeys.has(`op:${op.opId}`)) continue;
      if (reqId && seenKeys.has(`req:${reqId}`)) continue;
      if (op.correlationId && seenKeys.has(`id:${op.correlationId}`)) continue;
      const converted = convertLegacySendOp(op);
      stored.push(converted);
      if (converted.legacyOpId) seenKeys.add(`op:${converted.legacyOpId}`);
      if (reqId) seenKeys.add(`req:${reqId}`);
    }

    stored.sort((a, b) => Date.parse(b.sentAt || 0) - Date.parse(a.sentAt || 0));
    return stored.slice(0, limit);
  }

  function getDispatch(dispatchId) {
    return listDispatches(250).find((d) => d.dispatchId === dispatchId || d.correlationId === dispatchId) || null;
  }

  function recordDispatch(entry) {
    const raw = safeReadJson(ledgerPath, { dispatches: [] });
    const dispatches = Array.isArray(raw.dispatches) ? raw.dispatches : [];
    const sentAt = entry.sentAt || new Date().toISOString();
    const record = {
      dispatchId: entry.dispatchId || entry.correlationId || `bd_${crypto.randomBytes(4).toString('hex')}`,
      correlationId: entry.correlationId || entry.dispatchId || null,
      sentAt,
      sentDateShanghai: entry.sentDateShanghai || toShanghaiDate(sentAt),
      sentTimeShanghai: entry.sentTimeShanghai || toShanghaiDateTime(sentAt),
      titleAliases: Array.isArray(entry.titleAliases) ? entry.titleAliases : entry.title ? [entry.title] : [],
      ...entry
    };
    dispatches.unshift(record);
    atomicWriteJson(ledgerPath, { version: 1, dispatches: dispatches.slice(0, 250) });
    return record;
  }

  function updateDispatch(dispatchId, patch) {
    const raw = safeReadJson(ledgerPath, { dispatches: [] });
    const dispatches = Array.isArray(raw.dispatches) ? raw.dispatches : [];
    let idx = dispatches.findIndex((d) => d.dispatchId === dispatchId);
    if (idx < 0) idx = dispatches.findIndex((d) => d.correlationId === dispatchId);
    if (idx < 0) return null;
    const merged = { ...dispatches[idx], ...patch };
    if (patch.sentAt) {
      merged.sentDateShanghai = toShanghaiDate(patch.sentAt);
      merged.sentTimeShanghai = toShanghaiDateTime(patch.sentAt);
    }
    dispatches[idx] = merged;
    atomicWriteJson(ledgerPath, { version: 1, dispatches });
    return merged;
  }

  // --- Explicit Manual Execution Links (.run/explicit-links.json) ---
  function getExplicitLinksMap() {
    const raw = safeReadJson(linksPath, { links: {} });
    return raw && typeof raw.links === 'object' ? raw.links : {};
  }

  function listExplicitLinks() {
    return Object.values(getExplicitLinksMap());
  }

  function setExplicitLink(sourceKey, linkData) {
    const links = getExplicitLinksMap();
    const record = {
      sourceKey,
      linkedAt: new Date().toISOString(),
      ...linkData
    };
    links[sourceKey] = record;
    atomicWriteJson(linksPath, { version: 1, links });
    return record;
  }

  function removeExplicitLink(sourceKey) {
    const links = getExplicitLinksMap();
    const existed = Object.prototype.hasOwnProperty.call(links, sourceKey);
    delete links[sourceKey];
    atomicWriteJson(linksPath, { version: 1, links });
    return existed;
  }

  return {
    getIgnoredMap,
    setIgnored,
    removeIgnored,
    evaluateIgnoreState,
    listHistory,
    getOperation,
    findOperationByIdempotencyKey,
    recordOperation,
    updateOperation,
    listDispatches,
    getDispatch,
    recordDispatch,
    updateDispatch,
    getExplicitLinksMap,
    listExplicitLinks,
    setExplicitLink,
    removeExplicitLink
  };
}
