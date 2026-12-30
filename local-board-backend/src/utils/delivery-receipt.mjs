/**
 * 受控交付回执与验收证据解析器（纯确定性，绝不靠自由文本猜测「已验收」或「业务完成」）。
 *
 * 仅信任两类确定性来源：
 * 1) Orca 官方结构化 JSON 字段：item.links[]、worker-list、orchestration inbox worker_done payload
 *    （filesModified、reportPath、outcome、workerSettings、sender_pane_key、可选受控 JSON 字段）；
 * 2) 受控最小标记行（行首或显式【键】值）：
 *    - 【成品】...
 *    - 【验证】...
 *    - 【剩余】...
 *    - 【构建实跑一致】一致 | 不一致 | 未知
 *    - 【独立复验】已通过 | 未通过 | 未做 | 未知
 *    - 【验收】已验收（仅在 item.closeNote 或官方 payload.formalAcceptance/acceptance 字段生效，不采信 worker 自报正文！）
 */

const PANE_SESSION_RE = /^structured-agent-session-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?::|$)/i;

export function extractSessionIdFromPaneKey(paneKey) {
  const m = String(paneKey || '').trim().match(PANE_SESSION_RE);
  return m ? m[1].toLowerCase() : null;
}

function extractControlledLine(text, key) {
  if (!text) return null;
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(?:^|\\n)\\s*【${escaped}】\\s*([^\\n]+)`, 'm');
  const m = String(text).match(re);
  if (!m) return null;
  const val = m[1].trim();
  return val || null;
}

function normalizeConsistencyValue(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return 'unknown';
  if (/^(consistent|一致|是|true|matched|match)$/.test(s)) return 'consistent';
  if (/^(inconsistent|不一致|否|false|mismatch)$/.test(s)) return 'inconsistent';
  return 'unknown';
}

function normalizeIndependentReviewValue(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return 'unknown';
  if (/^(passed|pass|已通过|通过|verified)$/.test(s)) return 'passed';
  if (/^(failed|fail|未通过|失败|rejected)$/.test(s)) return 'failed';
  if (/^(not_run|none|未做|仅自验|self_only|skipped)$/.test(s)) return 'not_run';
  return 'unknown';
}

function normalizeFormalAcceptanceValue(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return 'unknown';
  if (/^(accepted|approved|已验收|验收通过)$/.test(s)) return 'accepted';
  return 'unknown';
}

export function consistencyLabel(state) {
  if (state === 'consistent') return '一致';
  if (state === 'inconsistent') return '不一致';
  return '未知';
}

export function independentReviewLabel(state) {
  if (state === 'passed') return '已通过';
  if (state === 'failed') return '未通过';
  if (state === 'not_run') return '未做（仅自验）';
  return '未知';
}

export function acceptanceLabel(state) {
  if (state === 'accepted') return '已验收（有正式证据）';
  return '未知（无正式验收证据）';
}

function safeParsePayload(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try {
    const parsed = JSON.parse(String(raw));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function pathBase(p) {
  const s = String(p || '').replace(/\/+$/, '');
  const idx = s.lastIndexOf('/');
  return idx >= 0 ? s.slice(idx + 1) : s;
}

/**
 * 解析 orchestration inbox 中的 worker_done 消息，按 dispatchId 建索引。
 */
export function indexWorkerDoneReceipts(messages) {
  const byDispatch = new Map();
  let oldestMs = null;

  for (const m of messages || []) {
    const ts = Date.parse(m.created_at || m.delivered_at || '');
    if (Number.isFinite(ts) && (oldestMs === null || ts < oldestMs)) {
      oldestMs = ts;
    }
    if (m.type !== 'worker_done') continue;
    const payload = safeParsePayload(m.payload);
    const dispatchId = payload.dispatchId || payload.dispatch_id || null;
    if (!dispatchId) continue;

    const body = String(m.body || '');
    const filesModified = Array.isArray(payload.filesModified)
      ? payload.filesModified.map((x) => String(x || '').trim()).filter(Boolean)
      : [];
    const reportPath = payload.reportPath ? String(payload.reportPath).trim() : null;

    const structured = {
      artifactsLine: extractControlledLine(body, '成品'),
      verification:
        (typeof payload.verification === 'string' && payload.verification.trim()) ||
        extractControlledLine(body, '验证'),
      remaining:
        (typeof payload.remaining === 'string' && payload.remaining.trim()) ||
        extractControlledLine(body, '剩余'),
      buildRuntimeConsistent: normalizeConsistencyValue(
        payload.buildRuntimeConsistent ?? payload.build_runtime_consistent ?? extractControlledLine(body, '构建实跑一致')
      ),
      independentReview: normalizeIndependentReviewValue(
        payload.independentReview ?? payload.independent_review ?? extractControlledLine(body, '独立复验')
      ),
      // 仅采信官方结构化 payload.formalAcceptance / payload.acceptance，不从 worker 自由正文采信自签验收！
      formalAcceptance: normalizeFormalAcceptanceValue(payload.formalAcceptance ?? payload.acceptance),
      acceptanceNote:
        typeof payload.acceptanceNote === 'string' && payload.acceptanceNote.trim()
          ? payload.acceptanceNote.trim()
          : null
    };

    const rec = {
      messageId: m.id || null,
      dispatchId,
      taskId: payload.taskId || payload.task_id || null,
      outcome: payload.outcome || null,
      phase: payload.phase || null,
      filesModified,
      reportPath,
      workerSettings: payload.workerSettings || null,
      fromHandle: m.from_handle || m.from || null,
      executionSessionId: extractSessionIdFromPaneKey(m.sender_pane_key),
      createdAt: m.created_at || m.delivered_at || null,
      createdAtMs: Number.isFinite(ts) ? ts : null,
      subject: m.subject || null,
      body,
      structured
    };

    const existing = byDispatch.get(dispatchId);
    if (!existing || (rec.createdAtMs || 0) >= (existing.createdAtMs || 0)) {
      byDispatch.set(dispatchId, rec);
    }
  }

  return { byDispatch, oldestMs };
}

/**
 * 为单条 Bot Item 或 Worker 构建结构化交付与验收证据。
 *
 * 严格边界：
 * - 当 activeLink 存在 ref=ctx_old / latest=ctx_new（续派新轮次）时，绝不继承旧派发的
 *   worker/worktree/executionSessionId/artifacts/receipt/acceptance！
 * - 只有当 inboxReadable === true 且可读窗口确认覆盖该派发结束时间（inboxCoversDispatch === true），
 *   且无 report 与无 worker_done 时，才标记 endedWithoutReceipt = true；否则一律诚实标未知！
 */
export function buildDeliveryEvidence({
  kind = 'bot_item',
  item = null,
  activeLink = null,
  allLinks = [],
  worker = null,
  receipt = null,
  previousReceipt = null,
  inboxReadable = false,
  inboxTruncated = false,
  inboxOldestMs = null
}) {
  const originalDispatchId = activeLink?.ref || null;
  const latestDispatchId = activeLink?.latest || null;
  const isResumedNewDispatch = Boolean(latestDispatchId && originalDispatchId && latestDispatchId !== originalDispatchId);
  const dispatchId = latestDispatchId || originalDispatchId || worker?.dispatchId || receipt?.dispatchId || null;

  // 防御性校验：严禁旧派发（ctx_old）的 worker 或 receipt 混入续派新轮次（ctx_new）
  const matchedWorker =
    worker && (!dispatchId || !worker.dispatchId || worker.dispatchId === dispatchId) ? worker : null;
  const matchedReceipt =
    receipt && (!dispatchId || !receipt.dispatchId || receipt.dispatchId === dispatchId) ? receipt : null;

  const taskId = matchedWorker?.taskId || matchedReceipt?.taskId || null;
  const terminalId = matchedWorker?.terminal || matchedReceipt?.fromHandle || null;
  const worktreeId = matchedWorker?.workspace || null;
  const executionSessionId = matchedReceipt?.executionSessionId || null;

  const linkState = activeLink?.state || null;
  const workerState = matchedWorker?.state || null;
  const workerLiveness = matchedWorker?.liveness || null;

  // 判断 activeLink.report 是否属于当前有效派发：
  // 若为续派新轮次且正在运行、或与旧派发 previousReceipt 完全同文，则视为旧轮次残留，不得继承！
  const rawItemReport = activeLink?.report || null;
  const isStaleResumedReport = Boolean(
    isResumedNewDispatch &&
      rawItemReport &&
      (linkState === 'working' ||
        workerLiveness === 'live' ||
        (previousReceipt &&
          String(rawItemReport.subject || '') === String(previousReceipt.subject || '') &&
          String(rawItemReport.body || '') === String(previousReceipt.body || '')))
  );
  const itemReport = isStaleResumedReport ? null : rawItemReport;
  const hasItemReport = Boolean(itemReport && (itemReport.subject || itemReport.body));
  const hasInboxReceipt = Boolean(matchedReceipt);
  const hasReceipt = hasItemReport || hasInboxReceipt;

  const receiptSource =
    hasInboxReceipt && hasItemReport
      ? 'inbox_and_item'
      : hasInboxReceipt
        ? 'inbox'
        : hasItemReport
          ? 'item_report'
          : 'none';

  const subject = matchedReceipt?.subject || itemReport?.subject || null;
  const rawBody = matchedReceipt?.body || itemReport?.body || null;
  const bodyPreview = rawBody ? String(rawBody).replace(/\s+/g, ' ').trim().slice(0, 220) : null;
  const receiptOutcome =
    matchedReceipt?.outcome ||
    (linkState === 'failed' || workerState === 'failed'
      ? 'failed'
      : hasReceipt && (linkState === 'completed' || workerState === 'succeeded')
        ? 'succeeded'
        : null);
  const receiptAt =
    matchedReceipt?.createdAt ||
    (!isStaleResumedReport && activeLink?.settledAt ? new Date(activeLink.settledAt).toISOString() : null);

  // 成品仅来自官方结构化字段（当前派发的 filesModified、reportPath、PR/file/url link 或受控【成品】行）
  // 续派新轮次尚未产出回执且处于运行/未结算时，不把旧 Item 级 file/pr 挂件继承为本轮成品。
  const artifacts = [];
  const seenArt = new Set();
  const pushArt = (artKind, value, label = null) => {
    const v = String(value || '').trim();
    if (!v) return;
    const key = `${artKind}:${v}`;
    if (seenArt.has(key)) return;
    seenArt.add(key);
    artifacts.push({ kind: artKind, value: v, label: label || pathBase(v) });
  };

  for (const f of matchedReceipt?.filesModified || []) pushArt('file', f, pathBase(f));
  if (matchedReceipt?.reportPath) pushArt('report', matchedReceipt.reportPath, `报告：${pathBase(matchedReceipt.reportPath)}`);
  // 续派新轮次（ref=ctx_old / latest=ctx_new）严禁展示未显式归属到当前 dispatchId 的旧 link.pr！
  if (activeLink?.pr) {
    const prOwnedByCurrentDispatch =
      !isResumedNewDispatch ||
      (typeof activeLink.pr === 'object' && activeLink.pr !== null && activeLink.pr.dispatchId === dispatchId);
    if (prOwnedByCurrentDispatch) {
      const prVal =
        typeof activeLink.pr === 'string'
          ? activeLink.pr
          : activeLink.pr.url || activeLink.pr.ref || JSON.stringify(activeLink.pr);
      pushArt('pr', prVal, `PR：${prVal}`);
    }
  }
  const allowItemLevelArtifacts = !isResumedNewDispatch || hasReceipt;
  if (allowItemLevelArtifacts) {
    for (const l of allLinks || []) {
      if (l.kind === 'file' && l.ref) pushArt('file', l.ref, pathBase(l.ref));
      else if (l.kind === 'pr' && l.ref) pushArt('pr', l.ref, `PR：${l.ref}`);
      else if (l.kind === 'url' && l.ref) pushArt('url', l.ref, l.title || l.ref);
    }
  }
  if (matchedReceipt?.structured?.artifactsLine) {
    pushArt('declared', matchedReceipt.structured.artifactsLine, matchedReceipt.structured.artifactsLine.slice(0, 80));
  } else if (hasItemReport) {
    const itemArt = extractControlledLine(itemReport.body, '成品');
    if (itemArt) pushArt('declared', itemArt, itemArt.slice(0, 80));
  }

  // 结构化验证、剩余项与代码核验标记（缺省一律为 null / unknown，不从自由正文推断）
  const verification =
    matchedReceipt?.structured?.verification ||
    (hasItemReport ? extractControlledLine(itemReport.body, '验证') : null) ||
    null;
  const remaining =
    matchedReceipt?.structured?.remaining ||
    (hasItemReport ? extractControlledLine(itemReport.body, '剩余') : null) ||
    null;

  let buildRuntimeConsistent = matchedReceipt?.structured?.buildRuntimeConsistent || 'unknown';
  if (buildRuntimeConsistent === 'unknown' && hasItemReport) {
    buildRuntimeConsistent = normalizeConsistencyValue(extractControlledLine(itemReport.body, '构建实跑一致'));
  }

  let independentReview = matchedReceipt?.structured?.independentReview || 'unknown';
  if (independentReview === 'unknown' && hasItemReport) {
    independentReview = normalizeIndependentReviewValue(extractControlledLine(itemReport.body, '独立复验'));
  }

  // 正式验收证据：仅采信官方结构化验收字段或 Item closeNote 的受控【验收】已验收标记；
  // 若存在未结束/运行中或未拿到本轮回执的续派新轮次，绝不继承旧 closeNote 验收！
  let acceptanceState = matchedReceipt?.structured?.formalAcceptance || 'unknown';
  let acceptanceEvidence = matchedReceipt?.structured?.acceptanceNote || null;
  const allowCloseNoteAcceptance =
    Boolean(item?.closeNote) &&
    item?.status === 'done' &&
    linkState !== 'working' &&
    workerLiveness !== 'live' &&
    (!isResumedNewDispatch || hasReceipt);
  if (acceptanceState !== 'accepted' && allowCloseNoteAcceptance) {
    const closeAcc = normalizeFormalAcceptanceValue(extractControlledLine(item.closeNote, '验收'));
    if (closeAcc === 'accepted') {
      acceptanceState = 'accepted';
      acceptanceEvidence = `Item #${item.number} closeNote 受控验收记录`;
    }
  }
  if (acceptanceState === 'accepted' && !acceptanceEvidence) {
    acceptanceEvidence = '官方结构化验收字段已确认';
  }

  // 严格判定可读 inbox 窗口是否覆盖当前派发结束时间：
  // 仅允许使用派发自身的 settledAt / startedAt，绝不得用 Item 的 updatedAt / closedAt 证明截断窗口覆盖！
  const rawDispatchTs = activeLink?.settledAt ?? activeLink?.startedAt ?? null;
  const dispatchEndedAtMs =
    rawDispatchTs !== null && Number.isFinite(Number(rawDispatchTs)) && Number(rawDispatchTs) > 0
      ? Number(rawDispatchTs)
      : null;
  const inboxCoversDispatch = Boolean(
    inboxReadable &&
      (!inboxTruncated ||
        (dispatchEndedAtMs !== null && inboxOldestMs !== null && dispatchEndedAtMs >= inboxOldestMs))
  );

  const isPreStartFailure = Boolean(
    (linkState === 'failed' || workerState === 'failed') &&
      /startfailed|preamble was not delivered/i.test(String(activeLink?.reason || ''))
  );
  let endedWithoutReceipt = false;
  let noReceiptReason = null;
  let receiptCoverage = hasReceipt ? 'verified' : 'unknown';

  if (kind === 'bot_item') {
    if (activeLink) {
      const linkEnded =
        linkState === 'completed' ||
        linkState === 'stopped' ||
        linkState === 'abandoned' ||
        (workerLiveness === 'exited' && linkState !== 'working');
      if (linkEnded && !hasReceipt && !isPreStartFailure) {
        if (!inboxReadable) {
          endedWithoutReceipt = false;
          receiptCoverage = 'inbox_unreadable';
        } else if (!inboxCoversDispatch) {
          endedWithoutReceipt = false;
          receiptCoverage = dispatchEndedAtMs === null ? 'coverage_unverified' : 'history_outside_window';
        } else {
          endedWithoutReceipt = true;
          receiptCoverage = 'confirmed_missing';
          noReceiptReason = activeLink.reason
            ? `派发 ${dispatchId} 已结束（${linkState || workerState || 'exited'}）且经可读窗口核实无正式回执：${String(activeLink.reason).slice(0, 100)}`
            : `派发 ${dispatchId} 已结束（${linkState || workerState || 'exited'}），Item 与可读 inbox 窗口均确认无 worker_done 回执`;
        }
      } else if (!hasReceipt && isPreStartFailure) {
        receiptCoverage = 'start_failed';
      } else if (!hasReceipt && linkState === 'working') {
        receiptCoverage = 'in_progress';
      }
    } else {
      receiptCoverage = 'no_dispatch_link';
    }
  } else if (kind === 'worker') {
    if (workerLiveness === 'exited' && !hasReceipt) {
      if (!inboxReadable) {
        endedWithoutReceipt = false;
        receiptCoverage = 'inbox_unreadable';
      } else if (workerState === 'stopped' || workerState === 'abandoned') {
        if (!inboxTruncated) {
          endedWithoutReceipt = true;
          receiptCoverage = 'confirmed_missing';
          noReceiptReason = `Worker ${dispatchId} 已退出（${workerState}）且经完整 inbox 核实无 worker_done 回执`;
        } else {
          endedWithoutReceipt = false;
          receiptCoverage = 'history_outside_window';
        }
      } else if (workerState === 'failed' && !isPreStartFailure) {
        if (!inboxTruncated) {
          endedWithoutReceipt = true;
          receiptCoverage = 'confirmed_missing';
          noReceiptReason = `Worker ${dispatchId} 异常退出（failed）且经完整 inbox 核实无 worker_done 回执`;
        } else {
          endedWithoutReceipt = false;
          receiptCoverage = 'history_outside_window';
        }
      } else {
        endedWithoutReceipt = false;
        receiptCoverage = inboxTruncated || inboxOldestMs ? 'history_outside_window' : 'unknown';
      }
    } else if (workerLiveness === 'live') {
      receiptCoverage = 'in_progress';
    }
  }

  return {
    dispatchId,
    originalDispatchId,
    latestDispatchId,
    isResumedNewDispatch,
    taskId,
    terminalId,
    executionSessionId,
    worktreeId,
    linkState,
    workerState,
    workerLiveness,
    hasReceipt,
    receiptSource,
    receiptCoverage,
    inboxCoversDispatch,
    receiptMessageId: matchedReceipt?.messageId || null,
    receiptOutcome,
    receiptAt,
    subject,
    bodyPreview,
    artifacts,
    verification,
    remaining,
    buildRuntimeConsistent,
    buildRuntimeConsistentLabel: consistencyLabel(buildRuntimeConsistent),
    independentReview,
    independentReviewLabel: independentReviewLabel(independentReview),
    acceptanceState,
    acceptanceLabel: acceptanceLabel(acceptanceState),
    acceptanceEvidence,
    endedWithoutReceipt,
    noReceiptReason,
    isPreStartFailure
  };
}
