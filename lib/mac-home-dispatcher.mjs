import {
  CORRELATION_ID_RE,
  SAFE_ID_RE,
  assertAllowedKeys,
  assertBoundedString,
  generateCorrelationId,
  generateOpaqueId,
  safeTruncateDisplay,
  sanitizePromptText,
  sha256Hex
} from './protocol.mjs'
import { postLoopbackBoardAction } from './board-bridge.mjs'

const CONFIRM_TTL_MS = 5 * 60_000

/**
 * Exact Web-aligned structured draft formatter for local `mac 助手` Home Chat.
 * Preserves correlationId (`bd_xxxxxxxx`), task title/source/context/nextStep,
 * and continuation / linked-execution context without leaking unrelated data.
 */
export function buildMacHomeTaskDraft(task, correlationId, { isContinuation = false } = {}) {
  const cid = correlationId || generateCorrelationId()
  const ds = task.dispatchSummary || null
  const lines = [
    `【关联号】${cid}`,
    `【任务】${task.title}`,
    `【来源】WorkboardVault/tasks/${task.file || 'tasks'}${task.lineNumber ? `:${task.lineNumber}` : ''}（项目：${task.project}｜处理人：${task.ownerDisplay || '待确认'}${task.dueDate ? `｜截止：${task.dueDate}` : ''}）`
  ]
  const bgParts = []
  if (task.latestProgress) bgParts.push(task.latestProgress)
  if (task.blockedReason) bgParts.push(`阻塞线索：${task.blockedReason}`)
  if (task.isHeld) bgParts.push('注：任务页当前标为挂起，先核对是否恢复推进。')
  lines.push(`【当前背景】${bgParts.length ? bgParts.join('；') : '请先核对来源任务页上下文后再推进。'}`)
  if (task.nextStep || task.nextAfterCondition) {
    lines.push(`【建议下一步】${task.nextStep || task.nextAfterCondition}`)
  }
  const le = ds?.linkedExecution || null
  if (le) {
    const itemTag = le.itemNumber ? `Item #${le.itemNumber} · ` : ''
    const dispTag = le.dispatchId ? `（${le.dispatchId}）` : ''
    if (ds.state === 'linked_ended_no_receipt') {
      lines.push(
        `【异常恢复】${itemTag}${le.title || ''}${dispTag} 已结束但缺少回执，请先核查现有成品与工作区改动，再决定续接原会话或带交接另派，勿盲目重做。`
      )
    } else {
      lines.push(
        `【已关联执行】${itemTag}${le.title || ''}${dispTag}（${ds.stateLabel || '已关联'}，同任务请沿用原 Item 并优先续接原会话）。`
      )
    }
  }
  const modeNote = isContinuation
    ? `同任务续修，请沿用原 Item 与关联号 ${cid}；`
    : `建 Item 说明请原样保留关联号 ${cid}，独立任务分开会话；`
  lines.push(
    `【请主 Bot 处理】${modeNote}先查重与现有成品，再定执行者或续接会话；回执请传 --files-modified/--report-path 标明成品，并写清验证与剩余项（代码任务另标【构建实跑一致】与【独立复验】）；执行交付不自动勾业务完成，外发或改外部系统前先经我确认。`
  )
  return sanitizePromptText(lines.join('\n'), 4000)
}

function sanitizeTargetForPanel(target) {
  if (!target || typeof target !== 'object') {
    return {
      available: false,
      botName: 'mac 助手',
      botIdShort: null,
      botPaused: false,
      chatIdShort: null,
      title: 'Home',
      agent: null,
      hostId: 'local',
      reason: '本机 Mac 助手状态尚未就绪'
    }
  }
  return {
    available: Boolean(target.available !== false && target.chatId),
    botName: safeTruncateDisplay(target.botName || 'mac 助手', 64),
    botIdShort: typeof target.botId === 'string' && target.botId ? `${target.botId.slice(0, 8)}…` : null,
    botPaused: Boolean(target.botPaused),
    chatIdShort: typeof target.chatId === 'string' && target.chatId ? `${target.chatId.slice(0, 8)}…` : null,
    title: safeTruncateDisplay(target.title || 'Home', 64),
    agent: typeof target.agent === 'string' ? target.agent.slice(0, 32) : null,
    hostId: 'local',
    reason: target.reason ? safeTruncateDisplay(target.reason, 220) : null
  }
}

function sanitizeReadbackForPanel(rb) {
  if (!rb || typeof rb !== 'object') return null
  return {
    targetVerified: Boolean(rb.targetVerified),
    botName: safeTruncateDisplay(rb.botName || 'mac 助手', 64),
    botIdShort: typeof rb.botId === 'string' && rb.botId ? `${rb.botId.slice(0, 8)}…` : null,
    chatIdShort: typeof rb.chatId === 'string' && rb.chatId ? `${rb.chatId.slice(0, 8)}…` : null,
    liveState: safeTruncateDisplay(rb.liveState || 'unknown', 32),
    correlationMatched: Boolean(rb.correlationMatched),
    hasResponseAfterCorrelation: Boolean(rb.hasResponseAfterCorrelation),
    deliveryStage: safeTruncateDisplay(rb.deliveryStage || 'unknown', 48),
    verifiedAt: typeof rb.verifiedAt === 'string' ? rb.verifiedAt : null,
    warning: rb.warning ? safeTruncateDisplay(rb.warning, 160) : null
  }
}

/**
 * Local `mac 助手` Home Chat Dispatcher (0.3.6):
 * - Always targets the unique local `mac 助手` Home Chat through the pinned single-source-of-truth
 *   loopback board backend (`/api/tasks/send-to-mac-home`, `/api/tasks/mac-home-readback`, `/api/open/mac-home`).
 * - Merely opening Home Chat or prefilling text NEVER counts as delivery.
 * - Rejects unaccepted delivery (`502 DELIVERY_NOT_ACCEPTED`), ambiguous/paused/unavailable targets,
 *   and duplicate submissions (`SEND_IN_FLIGHT`, `DUPLICATE_SUBMISSION`, `ALREADY_SENT_TODAY`,
 *   `UNKNOWN_RECEIPT_PENDING`, `ACTIVE_EXECUTION_EXISTS`).
 * - ZERO silent fallback to public/ordinary sessions or arbitrary CLI calls.
 * - NEVER persists draft body text in `storage:own`.
 */
export function createMacHomeDispatcher({
  journal,
  bridgeOptions = {},
  postBoardActionFn = postLoopbackBoardAction,
  nowFn = () => Date.now()
}) {
  const pendingConfirms = new Map()
  const inFlightSourceKeys = new Set()
  const inFlightIdempotencyKeys = new Set()

  function pruneExpiredConfirms() {
    const now = nowFn()
    for (const [token, plan] of pendingConfirms.entries()) {
      if (now - plan.createdAt > CONFIRM_TTL_MS) pendingConfirms.delete(token)
    }
  }

  async function previewDispatch({ input, snapshotState }) {
    assertAllowedKeys(input, ['taskKey', 'snapshotRev'], 'macHome.preview')
    const taskKey = assertBoundedString(input.taskKey, { name: 'taskKey', min: 8, max: 64, pattern: SAFE_ID_RE })
    const snapshotRev = assertBoundedString(input.snapshotRev, { name: 'snapshotRev', min: 4, max: 64, pattern: SAFE_ID_RE })

    if (!snapshotState || snapshotState.snapshotRev !== snapshotRev) {
      return { ok: false, code: 'stale_snapshot', statusCode: 409, error: '看板快照已过期，请先刷新后再发送给 Mac 助手。' }
    }
    const task = snapshotState.tasksByKey.get(taskKey)
    if (!task) {
      return { ok: false, code: 'task_not_found', statusCode: 404, error: '未找到对应的白名单任务' }
    }

    const macCaps = snapshotState.backendMacHomeCapabilities || {
      supported: false,
      supportsReadback: false,
      targetBotName: 'mac 助手',
      forbidsSilentFallback: true
    }
    const rawTarget = snapshotState.macHomeTarget || {
      available: false,
      botName: 'mac 助手',
      reason: '未检测到本机 Mac 助手 Home 状态'
    }
    const target = sanitizeTargetForPanel(rawTarget)

    let localDispatches = []
    try {
      localDispatches = (await journal.listDispatches(80)).filter(
        (d) => d.kind === 'mac_home' && d.sourceKey === task.sourceKey
      )
    } catch {
      localDispatches = []
    }
    const localUnknown = localDispatches.find((d) => d.state === 'unknown_receipt') || null
    const ds = task.dispatchSummary || null

    const reusableCid = ds?.reusableCorrelationId || localUnknown?.correlationId || null
    const isContinuation = Boolean(reusableCid)
    const correlationId = reusableCid || generateCorrelationId()
    const draft = buildMacHomeTaskDraft(task, correlationId, { isContinuation })

    let requiresResendConfirm = Boolean(ds?.requiresResendConfirm)
    let guardState = ds?.state || 'unsent'
    let guardLabel = ds?.stateLabel || '未派发'
    let guardReason = null
    let retryRequestId =
      guardState === 'unknown_receipt' || localUnknown
        ? ds?.latestDispatch?.retryRequestId || localUnknown?.retryRequestId || null
        : null

    if (localUnknown && !requiresResendConfirm) {
      requiresResendConfirm = true
      guardState = 'unknown_receipt'
      guardLabel = '送达未知·待核对'
    }
    if (requiresResendConfirm) {
      if (guardState === 'unknown_receipt') {
        guardReason =
          '该任务存在「送达未知」记录（上次超时或连接中断，消息可能已送达 Home Chat）。请先点击「核验投递状态」或「定位 Home 核对 ↗」，绝不静默重发。'
      } else if (guardState === 'linked_ended_no_receipt') {
        guardReason = `该任务关联执行「${ds?.linkedExecution?.title || ''}」已结束但缺少回执，请先定位核查现有成品后再决定是否续修。`
      } else if (guardState === 'linked_running' || guardState === 'linked_blocked') {
        guardReason = `该任务已有${guardState === 'linked_running' ? '运行中' : '阻塞/待决策'}的关联执行「${ds?.linkedExecution?.title || ''}」，默认建议先定位查看，避免重复派发。`
      } else {
        guardReason = `该任务于 ${ds?.latestDeliveredLabel || '今日'} 已送达本机 Mac 助手 Home，建议先核验投递状态或定位 Home，确认需要再勾选重发。`
      }
    }

    const blockingReason = !macCaps.supported
      ? '当前连接的 4318 看板服务未升级 Mac 助手投递与回读契约；绝不静默切换至公共/普通会话。'
      : !target.available
        ? target.reason || '本机「mac 助手」Home Chat 当前不可用，已阻断发送且绝不静默切换至其他会话。'
        : null

    pruneExpiredConfirms()
    const confirmToken = generateOpaqueId('mhcfm', 12)
    const idempotencyKey = generateOpaqueId('mhidem', 8)
    pendingConfirms.set(confirmToken, {
      confirmToken,
      idempotencyKey,
      createdAt: nowFn(),
      snapshotRev,
      taskKey,
      taskId: task.id,
      sourceKey: task.sourceKey,
      receiptKey: task.receiptKey,
      taskTitle: task.title,
      project: task.project,
      correlationId,
      isContinuation,
      requiresResendConfirm,
      retryRequestId,
      defaultDraft: draft
    })

    return {
      ok: true,
      previewOnly: true,
      confirmToken,
      idempotencyKey,
      correlationId,
      isContinuation,
      taskTitle: safeTruncateDisplay(task.title, 180),
      project: safeTruncateDisplay(task.project, 80),
      file: task.file || '',
      lineNumber: task.lineNumber || null,
      draft,
      macHomeSupported: Boolean(macCaps.supported),
      supportsReadback: Boolean(macCaps.supportsReadback),
      forbidsSilentFallback: true,
      target,
      blockingReason,
      guard: {
        requiresResendConfirm,
        state: guardState,
        stateLabel: guardLabel,
        reason: guardReason,
        retryRequestId,
        canLocateSession: Boolean(task.sessionHandle)
      }
    }
  }

  async function sendDispatch({ input, snapshotState, signal }) {
    assertAllowedKeys(
      input,
      ['confirmToken', 'confirmed', 'idempotencyKey', 'draft', 'forceResendConfirmed', 'retryRequestId'],
      'macHome.send'
    )
    if (input.confirmed !== true) {
      return { ok: false, statusCode: 400, code: 'CONFIRMATION_REQUIRED', delivered: false, error: '必须明确点击确认后才能发送到本机 Mac 助手。' }
    }
    const confirmToken = assertBoundedString(input.confirmToken, { name: 'confirmToken', min: 8, max: 64, pattern: SAFE_ID_RE })
    const idempotencyKey = assertBoundedString(input.idempotencyKey, { name: 'idempotencyKey', min: 6, max: 64, pattern: SAFE_ID_RE })
    const forceResendConfirmed = input.forceResendConfirmed === true
    const inputRetryRequestId =
      typeof input.retryRequestId === 'string' && SAFE_ID_RE.test(input.retryRequestId)
        ? input.retryRequestId
        : null

    // Synchronous zero-yield in-flight guards BEFORE first await!
    if (inFlightIdempotencyKeys.has(idempotencyKey)) {
      return {
        ok: false,
        statusCode: 409,
        code: 'SEND_IN_FLIGHT',
        delivered: false,
        error: '该发送请求正在投递中，已拦截并发重复提交。'
      }
    }
    pruneExpiredConfirms()
    const syncPlan = pendingConfirms.get(confirmToken)
    const lockedSource = syncPlan?.sourceKey || null
    if (lockedSource && inFlightSourceKeys.has(lockedSource)) {
      return {
        ok: false,
        statusCode: 409,
        code: 'SEND_IN_FLIGHT',
        delivered: false,
        error: '该任务正在向本机 Mac 助手投递中，请勿并发重复点击。'
      }
    }
    inFlightIdempotencyKeys.add(idempotencyKey)
    if (lockedSource) inFlightSourceKeys.add(lockedSource)

    try {
      // Idempotency replay protection from durable storage:own
      try {
        const existing = await journal.findDispatchByIdempotencyKey(idempotencyKey)
        if (existing) {
          const wasDelivered = existing.state === 'delivered' || existing.state === 'started_and_verified'
          return {
            ok: wasDelivered,
            deduplicated: true,
            statusCode: wasDelivered ? 200 : existing.state === 'unknown_receipt' ? 504 : 409,
            delivered: wasDelivered,
            unknownReceipt: existing.state === 'unknown_receipt',
            code: existing.errorCode || (wasDelivered ? null : 'DUPLICATE_SUBMISSION'),
            dispatchId: existing.dispatchId,
            correlationId: existing.correlationId,
            receiptKey: existing.receiptKey,
            target: sanitizeTargetForPanel({
              available: true,
              botId: existing.targetBotId,
              botName: existing.targetBotName,
              chatId: existing.targetChatId,
              agent: existing.targetAgent
            }),
            readback: sanitizeReadbackForPanel(existing.readback),
            retryRequestId: existing.retryRequestId || null,
            message: wasDelivered
              ? '重复提交已幂等拦截，返回原已验证投递回执'
              : existing.errorMessage || '该请求已记录，请先核验投递状态'
          }
        }
      } catch (storageErr) {
        return {
          ok: false,
          statusCode: 503,
          code: storageErr?.code || 'storage_unavailable',
          missingCapability: storageErr?.missingCapability || null,
          delivered: false,
          error: storageErr?.message || '持久化存储不可用，已拒绝无台账发送'
        }
      }

      if (!syncPlan || syncPlan.idempotencyKey !== idempotencyKey) {
        return {
          ok: false,
          statusCode: 400,
          code: 'INVALID_CONFIRM_TOKEN',
          delivered: false,
          error: '确认令牌无效、已过期或已使用，请重新打开预览确认。'
        }
      }

      const macCaps = snapshotState?.backendMacHomeCapabilities
      if (!macCaps?.supported) {
        return {
          ok: false,
          statusCode: 503,
          code: 'MAC_HOME_UNSUPPORTED_BY_BACKEND',
          delivered: false,
          error: '当前连接的 4318 看板后端未开放本机 Mac 助手投递与回读契约，已阻断发送（绝不静默切换普通会话）。'
        }
      }

      const rawDraft =
        typeof input.draft === 'string' && input.draft.trim() ? input.draft : syncPlan.defaultDraft
      let finalDraft = sanitizePromptText(rawDraft, 4000)
      if (!finalDraft) {
        return { ok: false, statusCode: 400, code: 'EMPTY_DRAFT', delivered: false, error: '待发送的任务正文不能为空' }
      }
      if (!CORRELATION_ID_RE.test(finalDraft)) {
        finalDraft = `【关联号】${syncPlan.correlationId}\n${finalDraft}`
      }
      const corrMatch = finalDraft.match(CORRELATION_ID_RE)
      const effectiveCorrelationId = corrMatch ? corrMatch[0].toLowerCase() : syncPlan.correlationId

      const effRetryId = inputRetryRequestId || (syncPlan.retryRequestId && forceResendConfirmed ? syncPlan.retryRequestId : undefined)
      if (syncPlan.requiresResendConfirm && !forceResendConfirmed) {
        return {
          ok: false,
          statusCode: 409,
          code: 'RESEND_CONFIRM_REQUIRED',
          delivered: false,
          error: '该任务已有既有发送或执行记录，请先核对后勾选「确认再次发送给 Mac 助手」。'
        }
      }

      const effSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(25_000)]) : AbortSignal.timeout(25_000)
      let res
      try {
        res = await postBoardActionFn(bridgeOptions, {
          pathname: '/api/tasks/send-to-mac-home',
          payload: {
            taskId: syncPlan.taskId,
            draft: finalDraft,
            confirmed: true,
            correlationId: effectiveCorrelationId,
            forceResendConfirmed,
            retryRequestId: effRetryId
          },
          signal: effSignal
        })
      } catch (transportErr) {
        const isOffline =
          transportErr?.code === 'identity' ||
          transportErr?.code === 'service_offline' ||
          /ECONNREFUSED|ENOTFOUND/i.test(String(transportErr?.message || ''))
        if (isOffline) {
          return {
            ok: false,
            statusCode: 503,
            code: transportErr?.code || 'service_offline',
            delivered: false,
            error: `本机看板服务不可达（${transportErr?.message || 'offline'}），未发送且绝不静默切换普通会话。`
          }
        }
        // Ambiguous timeout / socket reset during POST -> record unknown_receipt, consume confirmToken!
        pendingConfirms.delete(confirmToken)
        const rec = await journal.recordDispatch({
          kind: 'mac_home',
          idempotencyKey,
          sourceKey: syncPlan.sourceKey,
          receiptKey: syncPlan.receiptKey,
          taskId: syncPlan.taskId,
          taskTitle: syncPlan.taskTitle,
          project: syncPlan.project,
          correlationId: effectiveCorrelationId,
          targetBotName: 'mac 助手',
          retryRequestId: effRetryId || null,
          promptSha256: sha256Hex(finalDraft),
          promptLength: finalDraft.length,
          state: 'unknown_receipt',
          errorCode: 'UNKNOWN_RECEIPT',
          errorMessage: '调用本机看板超时或中断，消息可能已送达 Mac 助手 Home，请先核验投递状态'
        })
        return {
          ok: false,
          statusCode: 504,
          code: 'UNKNOWN_RECEIPT',
          delivered: false,
          unknownReceipt: true,
          dispatchId: rec.dispatchId,
          correlationId: effectiveCorrelationId,
          receiptKey: syncPlan.receiptKey,
          error: '发送请求超时或连接中断，结果未知。已登记为「送达未知·待核对」，请先点「核验投递状态」或「定位 Home」。'
        }
      }

      const body = res?.json || {}
      const statusCode = res?.statusCode || 500

      // Strictly require explicit delivered=true + target + receipt! Opening chat or prefill NEVER counts!
      const strictlyDelivered = Boolean(
        statusCode === 200 &&
          body.ok === true &&
          body.delivered === true &&
          body.target &&
          typeof body.target.chatId === 'string' &&
          body.target.chatId.length > 0 &&
          body.receipt &&
          (body.receipt.requestId || body.receipt.turnId || body.receipt.cliMessageId)
      )

      if (strictlyDelivered) {
        pendingConfirms.delete(confirmToken)
        const rb = body.readback || null
        const settledState =
          rb?.deliveryStage === 'started_and_verified' ? 'started_and_verified' : 'delivered'
        const saved = await journal.recordDispatch({
          kind: 'mac_home',
          idempotencyKey,
          sourceKey: syncPlan.sourceKey,
          receiptKey: syncPlan.receiptKey,
          taskId: syncPlan.taskId,
          taskTitle: syncPlan.taskTitle,
          project: syncPlan.project,
          correlationId: body.correlationId || effectiveCorrelationId,
          targetBotId: body.target.botId || null,
          targetBotName: body.target.botName || 'mac 助手',
          targetChatId: body.target.chatId,
          targetAgent: body.target.agent || null,
          requestId: body.receipt.requestId || null,
          turnId: body.receipt.turnId || null,
          retryRequestId: null,
          promptSha256: sha256Hex(finalDraft),
          promptLength: finalDraft.length,
          state: settledState,
          readback: rb,
          errorCode: null,
          errorMessage: null
        })
        return {
          ok: true,
          deduplicated: false,
          statusCode: 200,
          delivered: true,
          dispatchId: saved.dispatchId,
          correlationId: saved.correlationId,
          receiptKey: saved.receiptKey,
          target: sanitizeTargetForPanel(body.target),
          receipt: {
            requestIdShort: saved.requestId ? `${saved.requestId.slice(0, 14)}…` : null,
            turnIdShort: saved.turnId ? `${saved.turnId.slice(0, 14)}…` : null
          },
          readback: sanitizeReadbackForPanel(rb),
          message:
            body.message ||
            (settledState === 'started_and_verified'
              ? `已送达本机「mac 助手」Home 并核验启动处理（${saved.correlationId}）`
              : `已送达本机「mac 助手」Home 并回读确认（${saved.correlationId}）`)
        }
      }

      // 504 UNKNOWN_RECEIPT from backend -> persist unknown_receipt so refresh still guards against double-send!
      if (statusCode === 504 || body.unknownReceipt === true || body.code === 'UNKNOWN_RECEIPT') {
        pendingConfirms.delete(confirmToken)
        const saved = await journal.recordDispatch({
          kind: 'mac_home',
          idempotencyKey,
          sourceKey: syncPlan.sourceKey,
          receiptKey: syncPlan.receiptKey,
          taskId: syncPlan.taskId,
          taskTitle: syncPlan.taskTitle,
          project: syncPlan.project,
          correlationId: body.correlationId || effectiveCorrelationId,
          targetBotName: 'mac 助手',
          retryRequestId: body.retryRequestId || effRetryId || null,
          promptSha256: sha256Hex(finalDraft),
          promptLength: finalDraft.length,
          state: 'unknown_receipt',
          errorCode: 'UNKNOWN_RECEIPT',
          errorMessage: body.error || '发送超时，送达结果未知，请先核验投递状态'
        })
        return {
          ok: false,
          statusCode: 504,
          code: 'UNKNOWN_RECEIPT',
          delivered: false,
          unknownReceipt: true,
          dispatchId: saved.dispatchId,
          correlationId: saved.correlationId,
          receiptKey: saved.receiptKey,
          retryRequestId: saved.retryRequestId,
          error: body.error || '发送超时，结果未知。请先点击「核验投递状态」或「定位 Home 核对 ↗」。'
        }
      }

      // Explicit rejection (409 duplicate/target mismatch, 502 DELIVERY_NOT_ACCEPTED, 503 paused/unavailable, 400)
      return {
        ok: false,
        statusCode,
        code: body.code || (statusCode === 502 ? 'DELIVERY_NOT_ACCEPTED' : 'SEND_REJECTED'),
        delivered: false,
        unknownReceipt: false,
        correlationId: body.correlationId || effectiveCorrelationId,
        receiptKey: syncPlan.receiptKey,
        retryRequestId: body.retryRequestId || null,
        error: body.error || body.message || `本机 Mac 助手未确认受理本次投递（HTTP ${statusCode}），未切换至其他会话。`
      }
    } finally {
      inFlightIdempotencyKeys.delete(idempotencyKey)
      if (lockedSource) inFlightSourceKeys.delete(lockedSource)
    }
  }

  async function readbackDispatch({ input, snapshotState, signal }) {
    assertAllowedKeys(input, ['taskKey', 'receiptKey', 'snapshotRev', 'correlationId', 'dispatchId'], 'macHome.readback')
    const snapshotRev = assertBoundedString(input.snapshotRev, { name: 'snapshotRev', min: 4, max: 64, pattern: SAFE_ID_RE })
    const taskKey = input.taskKey
      ? assertBoundedString(input.taskKey, { name: 'taskKey', min: 8, max: 64, pattern: SAFE_ID_RE })
      : null
    const receiptKey = input.receiptKey
      ? assertBoundedString(input.receiptKey, { name: 'receiptKey', min: 8, max: 64, pattern: SAFE_ID_RE })
      : null
    const correlationId = input.correlationId
      ? assertBoundedString(input.correlationId, { name: 'correlationId', min: 8, max: 32, pattern: CORRELATION_ID_RE })
      : null
    const dispatchId = input.dispatchId
      ? assertBoundedString(input.dispatchId, { name: 'dispatchId', min: 4, max: 64, pattern: SAFE_ID_RE })
      : null

    if (!snapshotState || snapshotState.snapshotRev !== snapshotRev) {
      return { ok: false, statusCode: 409, code: 'stale_snapshot', error: '看板快照已过期，请刷新后再核验投递状态。' }
    }
    if (!snapshotState.backendMacHomeCapabilities?.supportsReadback) {
      return {
        ok: false,
        statusCode: 503,
        code: 'READBACK_UNSUPPORTED_BY_BACKEND',
        error: '当前连接的 4318 后端未开放 Mac 助手投递回读接口（/api/tasks/mac-home-readback）。'
      }
    }
    let task = taskKey ? snapshotState.tasksByKey.get(taskKey) || null : null
    if (!task && receiptKey) {
      for (const candidate of snapshotState.tasksByKey.values()) {
        if (candidate.receiptKey === receiptKey) {
          task = candidate
          break
        }
      }
    }
    if (taskKey && !task && !correlationId && !dispatchId) {
      return { ok: false, statusCode: 404, code: 'task_not_found', error: '未找到对应的白名单任务' }
    }

    const effSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000)
    const res = await postBoardActionFn(bridgeOptions, {
      pathname: '/api/tasks/mac-home-readback',
      payload: {
        taskId: task?.id || null,
        correlationId: correlationId || null,
        dispatchId: dispatchId || null
      },
      signal: effSignal
    })
    const body = res?.json || {}
    if (!body.ok || res.statusCode < 200 || res.statusCode >= 300) {
      return {
        ok: false,
        statusCode: res.statusCode,
        code: body.code || 'READBACK_FAILED',
        error: body.error || `核验投递状态失败（HTTP ${res.statusCode}）`
      }
    }

    const rb = body.readback || null
    const nextState =
      rb?.deliveryStage === 'started_and_verified'
        ? 'started_and_verified'
        : rb?.deliveryStage === 'delivered_verified' || body.dispatchStatus === 'delivered' || rb?.correlationMatched
          ? 'delivered'
          : body.dispatchStatus || 'unknown_receipt'
    const isUnconfirmed = nextState === 'unknown_receipt' || rb?.deliveryStage === 'not_found_in_readback'

    const lookupId = dispatchId || body.correlationId || correlationId
    if (lookupId) {
      await journal
        .updateDispatch(lookupId, {
          state: nextState,
          targetBotId: body.target?.botId || null,
          targetBotName: body.target?.botName || 'mac 助手',
          targetChatId: body.target?.chatId || null,
          targetAgent: body.target?.agent || null,
          readback: rb,
          errorCode: isUnconfirmed ? 'NOT_FOUND_IN_READBACK' : null,
          errorMessage: isUnconfirmed ? body.message || '未在 Home Chat 近期记录中发现该关联号' : null
        })
        .catch(() => {})
    }

    return {
      ok: true,
      statusCode: 200,
      delivered: nextState === 'delivered' || nextState === 'started_and_verified',
      dispatchStatus: nextState,
      correlationId: body.correlationId || correlationId || null,
      target: sanitizeTargetForPanel(body.target),
      readback: sanitizeReadbackForPanel(rb),
      linkedExecution: body.linkedExecution || null,
      message: body.message || '已核验本机 Mac 助手投递与处理状态'
    }
  }

  async function openMacHome({ input, snapshotState, signal }) {
    if (input !== null && input !== undefined) {
      assertAllowedKeys(input, [], 'macHome.open')
    }
    const effSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000)
    const res = await postBoardActionFn(bridgeOptions, {
      pathname: '/api/open/mac-home',
      payload: {},
      signal: effSignal
    })
    const body = res?.json || {}
    if (!body.ok || res.statusCode < 200 || res.statusCode >= 300) {
      return {
        ok: false,
        statusCode: res.statusCode,
        code: body.code || 'OPEN_MAC_HOME_FAILED',
        error: body.error || `定位本机 Mac 助手 Home 失败（HTTP ${res.statusCode}）`
      }
    }
    return {
      ok: true,
      opened: true,
      delivered: false,
      target: sanitizeTargetForPanel(snapshotState?.macHomeTarget),
      message: body.message || '已定位本机「mac 助手」Home Chat（仅定位会话，未发送消息）'
    }
  }

  return {
    previewDispatch,
    sendDispatch,
    readbackDispatch,
    openMacHome
  }
}
