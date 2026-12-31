import {
  ALLOWED_GLANCE_FIELDS,
  CLOSEOUT_SOURCE_LABELS,
  MARK_DONE_RECEIPT_AUTO_COLLAPSE_MS,
  PLUGIN_VERSION,
  RESERVED_EXTENSIONS,
  SAFE_ID_RE,
  assertAllowedKeys,
  assertBoundedString,
  computeStableReceiptKey,
  generateOpaqueId,
  todayShanghai,
  validateGlanceFieldValue,
  validateTaskCreateInput,
  validateTaskUpdatePatch
} from './lib/protocol.mjs'
import { createStorageJournal } from './lib/storage-journal.mjs'
import { createOrcaAdapter } from './lib/orca-adapter.mjs'
import {
  bootstrapAndStartLocalBackend,
  buildPublicDiagnostic,
  normalizeBackendMacHomeCapabilities,
  normalizeBackendWriteCapabilities,
  postLoopbackBoardAction,
  projectBoardSnapshot,
  readLoopbackBoard,
  resolvePackagedBackendDir
} from './lib/board-bridge.mjs'
import { openAssociatedSession } from './lib/session-opener.mjs'
import { createMacHomeDispatcher } from './lib/mac-home-dispatcher.mjs'

const TASK_CONFIRM_TTL_MS = 5 * 60_000

function summarizePatchChanges(task, patch, todayYmd = todayShanghai()) {
  const changes = []
  const cb = patch.closeoutBackfill || null
  if (cb) {
    const srcLabel = cb.source ? CLOSEOUT_SOURCE_LABELS[cb.source] || cb.source : ''
    const srcText = [srcLabel, cb.context].filter(Boolean).join('｜')
    if (cb.mode === 'backfill') {
      changes.push({
        field: '事后补录完成说明',
        before: `原完成日期 ${task.doneDate || '已记录'}（锁定不变）`,
        after: `${srcText ? `[${srcText}] ` : ''}${cb.note}`
      })
      return changes
    }
    const targetDate = cb.actualDoneDate || todayYmd
    changes.push({
      field: '完成状态',
      before: task.done ? '已完成' : '未完成',
      after: `已完成（✅ ${targetDate}${targetDate !== todayYmd ? ' · 归入近期完成' : ''}）`
    })
    if (cb.note || srcText || targetDate !== todayYmd) {
      changes.push({
        field: '关单完成依据',
        before: '先持久化至原任务页 dated progress',
        after: `${srcText ? `[${srcText}] ` : ''}${cb.note || `实际完成 ${targetDate}`}`
      })
    } else {
      changes.push({
        field: '快速直接完成',
        before: '不补录额外依据行',
        after: '仅写入 ✅ 完成日期'
      })
    }
    return changes
  }
  if (patch.setDone !== undefined) {
    changes.push({
      field: '完成状态',
      before: task.done ? '已完成' : '未完成',
      after: patch.setDone ? '已完成（补齐 ✅ 完成日）' : '重新打开（保留原截止、处理人与历史关单记录）'
    })
  }
  if (patch.setOwner !== undefined) {
    changes.push({
      field: '负责人',
      before: task.ownerDisplay || '未标注',
      after: patch.setOwner
    })
  }
  if (patch.setActionState !== undefined && patch.setActionState !== 'keep') {
    changes.push({
      field: '当前状态',
      before: task.actionState || '未记录',
      after: patch.setActionState
    })
  }
  if (patch.setWaitingFor !== undefined) {
    changes.push({
      field: '在等什么',
      before: task.explicitWaitingFor || '未记录',
      after: patch.setWaitingFor || '（清空）'
    })
  }
  if (patch.setNextAfterCondition !== undefined) {
    changes.push({
      field: '下一步',
      before: task.explicitNextAfterCondition || '未记录',
      after: patch.setNextAfterCondition || '（清空）'
    })
  }
  if (patch.appendProgress !== undefined) {
    changes.push({
      field: '追加今日进展',
      before: '保留全部历史进展',
      after: patch.appendProgress
    })
  }
  return changes
}

/**
 * Single-Source-of-Truth Orca Plugin Worker Runtime (0.3.6):
 * - 4 minimal capabilities (`workspace:read`, `workspace:write`, `agent:read`, `storage:own`).
 * - Removed `agent:launch`, `terminal:read`, and all CLI execution paths from plugin worker!
 * - Default task dispatch targets unique local `mac 助手` Home Chat via pinned single-source-of-truth
 *   loopback board backend (`/api/tasks/send-to-mac-home`, `/api/tasks/mac-home-readback`, `/api/open/mac-home`)
 *   with strict acceptance & sanitized readback, anti-duplicate guards, and ZERO silent fallback.
 * - Preserves existing associated session opening (`terminal` native Host API, `bot_chat` via pinned `/api/open/chat`,
 *   `worktree_chat`/`workspace` native Host API).
 * - Adds latest Web-parity `task.glance.save` for inline 「在等」/「下一步」 add/modify/clear with readback & undo.
 */
export function createWorkerRuntime({
  orca = null,
  bridgeOptions = {},
  orcaAdapterOptions = {},
  bootstrapOptions = {},
  postBoardActionFn = postLoopbackBoardAction,
  bootstrapFn = bootstrapAndStartLocalBackend,
  storageBackend = null,
  nowFn = () => new Date()
} = {}) {
  const journal = createStorageJournal({
    orcaStorage: orca?.storage || null,
    storageBackend,
    nowFn: () => nowFn().getTime()
  })

  const bootstrapEnabled = Boolean(bootstrapOptions?.enabled === true)
  const markDoneAutoCollapseMs =
    Number.isFinite(bootstrapOptions?.markDoneAutoCollapseMs) && bootstrapOptions.markDoneAutoCollapseMs > 0
      ? bootstrapOptions.markDoneAutoCollapseMs
      : MARK_DONE_RECEIPT_AUTO_COLLAPSE_MS

  let readBusy = false
  let bootstrapInflight = null
  let currentSnapshot = null
  let lastBackendWriteCaps = normalizeBackendWriteCapabilities(null)
  let lastBackendMacHomeCaps = normalizeBackendMacHomeCapabilities(null)
  const pendingTaskConfirms = new Map()
  const inFlightTaskApplyIdem = new Set()
  const inFlightTaskApplySource = new Set()
  const inFlightOpActions = new Set()

  function canOfferBootstrap() {
    const plat = bootstrapOptions?.platform ?? process.platform
    if (plat !== 'darwin') return false
    if (typeof bootstrapOptions?.resolvePackagedFn === 'function') {
      return Boolean(bootstrapOptions.resolvePackagedFn(bootstrapOptions?.pluginRootDir || null))
    }
    return Boolean(resolvePackagedBackendDir(bootstrapOptions?.pluginRootDir || null))
  }

  function pruneTaskConfirms() {
    const now = nowFn().getTime()
    for (const [k, v] of pendingTaskConfirms.entries()) {
      if (now - v.createdAt > TASK_CONFIRM_TTL_MS) pendingTaskConfirms.delete(k)
    }
  }

  function resolveAdapter() {
    return createOrcaAdapter({
      host: orca?.host || null,
      grantedCapabilities: orca?.grantedCapabilities ?? null,
      ...orcaAdapterOptions
    })
  }

  const macHomeDispatcher = createMacHomeDispatcher({
    journal,
    bridgeOptions,
    postBoardActionFn,
    nowFn: () => nowFn().getTime()
  })

  async function projectAndStoreBoardData(rawBoard, { signal } = {}) {
    if (rawBoard._backendWriteCapabilities) {
      lastBackendWriteCaps = rawBoard._backendWriteCapabilities
    }
    if (rawBoard._backendMacHomeCapabilities) {
      lastBackendMacHomeCaps = rawBoard._backendMacHomeCapabilities
    }
    let dispatches = []
    let writeOps = []
    try {
      ;[dispatches, writeOps] = await Promise.all([journal.listDispatches(80), journal.listWriteOps(50)])
    } catch {
      dispatches = []
      writeOps = []
    }
    const orcaAdapter = resolveAdapter()
    let liveLocalWorkspaces = []
    if (orcaAdapter.getCapabilitiesSummary().hostMethods.workspaceList) {
      try {
        const wsRes = await orcaAdapter.listWorkspaces({ signal })
        if (Array.isArray(wsRes?.workspaces)) liveLocalWorkspaces = wsRes.workspaces
      } catch {
        liveLocalWorkspaces = []
      }
    }
    const projected = projectBoardSnapshot(rawBoard, {
      dispatches,
      writeOps,
      backendWriteCapabilities: lastBackendWriteCaps,
      backendMacHomeCapabilities: lastBackendMacHomeCaps,
      liveLocalWorkspaces,
      nowMs: nowFn().getTime()
    })
    currentSnapshot = projected.snapshotState
    return projected.publicBoard
  }

  async function runSingleflightBootstrap({ signal } = {}) {
    if (bootstrapInflight) return bootstrapInflight
    bootstrapInflight = (async () => {
      try {
        return await bootstrapFn({
          port: bridgeOptions?.port ?? 4318,
          verifyIdentityFn: bridgeOptions?.verifyIdentityFn,
          ...bootstrapOptions,
          signal
        })
      } finally {
        bootstrapInflight = null
      }
    })()
    return bootstrapInflight
  }

  async function handleBoardRead(input, { signal } = {}) {
    if (input !== null && input !== undefined) {
      try {
        assertAllowedKeys(input, ['force', 'autoBootstrap'], 'board.read')
        if (input.force !== undefined && typeof input.force !== 'boolean') {
          return { error: 'denied' }
        }
        if (input.autoBootstrap !== undefined && typeof input.autoBootstrap !== 'boolean') {
          return { error: 'denied' }
        }
      } catch {
        return { error: 'denied' }
      }
    }
    if (readBusy) {
      return {
        error: 'denied',
        diagnostic: buildPublicDiagnostic('read_busy', { port: bridgeOptions?.port ?? 4318 })
      }
    }
    readBusy = true
    try {
      const effSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000)
      const forceRefresh = Boolean(input && input.force === true)
      let rawBoard = await readLoopbackBoard(effSignal, {
        ...bridgeOptions,
        forceRefresh
      })

      const shouldAutoBootstrap =
        input?.autoBootstrap === true || (input?.autoBootstrap !== false && bootstrapEnabled)
      const bootableReason =
        rawBoard?.error &&
        ['pair_missing', 'service_not_running'].includes(rawBoard?.diagnostic?.reason || '')

      let bootstrapSummary = null
      if (shouldAutoBootstrap && bootableReason) {
        const bootRes = await runSingleflightBootstrap({ signal: effSignal })
        if (bootRes && bootRes.ok) {
          bootstrapSummary = {
            mode: bootRes.mode || 'bootstrapped',
            started: Boolean(bootRes.started),
            sampleCreated: Boolean(bootRes.sampleCreated),
            sampleReminderState: bootRes.sampleReminderState || null,
            remindersAuthStatus: bootRes.remindersAuthStatus ?? null
          }
          rawBoard = await readLoopbackBoard(effSignal, {
            ...bridgeOptions,
            forceRefresh: true
          })
        } else if (bootRes && bootRes.reason) {
          return {
            error: 'identity',
            diagnostic: buildPublicDiagnostic(bootRes.reason, {
              port: bridgeOptions?.port ?? 4318,
              canBootstrap: canOfferBootstrap()
            })
          }
        }
      }

      if (rawBoard?.error) {
        const diag = rawBoard.diagnostic
          ? {
              ...rawBoard.diagnostic,
              canBootstrap: Boolean(
                canOfferBootstrap() &&
                  ['pair_missing', 'service_not_running', 'bootstrap_failed'].includes(rawBoard.diagnostic.reason)
              )
            }
          : null
        return diag ? { error: rawBoard.error, diagnostic: diag } : { error: rawBoard.error }
      }
      const pub = await projectAndStoreBoardData(rawBoard, { signal: effSignal })
      return bootstrapSummary ? { ...pub, bootstrapSummary } : pub
    } catch (err) {
      return {
        error: 'source',
        diagnostic: buildPublicDiagnostic(err?.diagnosticReason || 'source_invalid', {
          port: bridgeOptions?.port ?? 4318,
          canBootstrap: canOfferBootstrap()
        })
      }
    } finally {
      readBusy = false
    }
  }

  async function handleBoardBootstrap(input, { signal } = {}) {
    if (input !== null && input !== undefined) {
      try {
        assertAllowedKeys(input, ['force'], 'board.bootstrap')
      } catch {
        return { ok: false, code: 'invalid_params', error: '请求参数非法' }
      }
    }
    const effSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(25_000)]) : AbortSignal.timeout(25_000)
    const bootRes = await runSingleflightBootstrap({ signal: effSignal })
    if (!bootRes || !bootRes.ok) {
      const reason = bootRes?.reason || 'bootstrap_failed'
      return {
        ok: false,
        code: reason,
        error: bootRes?.detail || '本地初始化或启动未完成',
        diagnostic: buildPublicDiagnostic(reason, {
          port: bridgeOptions?.port ?? 4318,
          canBootstrap: canOfferBootstrap()
        })
      }
    }
    const rawBoard = await readLoopbackBoard(effSignal, {
      ...bridgeOptions,
      forceRefresh: true
    })
    if (rawBoard?.error) {
      return {
        ok: false,
        code: rawBoard.diagnostic?.reason || rawBoard.error,
        error: '已完成初始化但读取看板未就绪，请重试',
        diagnostic: rawBoard.diagnostic
          ? { ...rawBoard.diagnostic, canBootstrap: canOfferBootstrap() }
          : buildPublicDiagnostic('connection_interrupted', { port: bridgeOptions?.port ?? 4318 })
      }
    }
    const board = await projectAndStoreBoardData(rawBoard, { signal: effSignal })
    return {
      ok: true,
      bootstrapSummary: {
        mode: bootRes.mode || 'bootstrapped',
        started: Boolean(bootRes.started),
        sampleCreated: Boolean(bootRes.sampleCreated),
        sampleReminderState: bootRes.sampleReminderState || null,
        remindersAuthStatus: bootRes.remindersAuthStatus ?? null
      },
      board
    }
  }

  async function handleCapabilities(input) {
    if (input !== null && input !== undefined) {
      return { ok: false, code: 'invalid_params', error: '不接受额外参数' }
    }
    const orcaAdapter = resolveAdapter()
    return {
      ok: true,
      version: PLUGIN_VERSION,
      architecture: 'single_source_of_truth_bridge',
      operationMode: 'bridge',
      minimalCapabilitiesCount: 4,
      settingsPermissionRemoved: true,
      agentLaunchRemoved: true,
      persistence: journal.getPersistenceInfo(),
      orca: orcaAdapter.getCapabilitiesSummary(),
      writeCapabilities: {
        sourceOfTruth: 'loopback_board_backend',
        ...lastBackendWriteCaps
      },
      macHomeCapabilities: {
        sourceOfTruth: 'loopback_board_backend',
        ...lastBackendMacHomeCaps
      },
      reservedExtensions: RESERVED_EXTENSIONS
    }
  }

  async function handleSessionOpen(input, { signal } = {}) {
    try {
      const orcaAdapter = resolveAdapter()
      return await openAssociatedSession({
        input,
        snapshotState: currentSnapshot,
        orcaAdapter,
        bridgeOptions,
        postBoardActionFn,
        signal
      })
    } catch (err) {
      return {
        ok: false,
        code: err?.code || 'invalid_params',
        error: err?.message || '请求参数非法'
      }
    }
  }

  async function handleMacHomePreview(input) {
    try {
      return await macHomeDispatcher.previewDispatch({ input, snapshotState: currentSnapshot })
    } catch (err) {
      return {
        ok: false,
        code: err?.code || 'invalid_params',
        error: err?.message || '预览发送给本机 Mac 助手失败'
      }
    }
  }

  async function handleMacHomeSend(input, { signal } = {}) {
    try {
      return await macHomeDispatcher.sendDispatch({ input, snapshotState: currentSnapshot, signal })
    } catch (err) {
      return {
        ok: false,
        delivered: false,
        code: err?.code || 'invalid_params',
        error: err?.message || '发送到本机 Mac 助手失败'
      }
    }
  }

  async function handleMacHomeReadback(input, { signal } = {}) {
    try {
      return await macHomeDispatcher.readbackDispatch({ input, snapshotState: currentSnapshot, signal })
    } catch (err) {
      return {
        ok: false,
        code: err?.code || 'invalid_params',
        error: err?.message || '核验本机 Mac 助手投递状态失败'
      }
    }
  }

  async function handleMacHomeOpen(input, { signal } = {}) {
    try {
      return await macHomeDispatcher.openMacHome({ input, snapshotState: currentSnapshot, signal })
    } catch (err) {
      return {
        ok: false,
        code: err?.code || 'invalid_params',
        error: err?.message || '定位本机 Mac 助手 Home 失败'
      }
    }
  }

  /**
   * Latest live Web (Dec 30) parity: direct inline save for 「在等」 / 「下一步」
   * with strict validation, zero reminder writes, post-write readback verification,
   * and durable `安全撤销` receipt in `storage:own`.
   */
  async function handleTaskGlanceSave(input, { signal } = {}) {
    try {
      assertAllowedKeys(input, ['taskKey', 'snapshotRev', 'field', 'value', 'idempotencyKey'], 'task.glance.save')
      const taskKey = assertBoundedString(input.taskKey, { name: 'taskKey', min: 8, max: 64, pattern: SAFE_ID_RE })
      const snapshotRev = assertBoundedString(input.snapshotRev, { name: 'snapshotRev', min: 4, max: 64, pattern: SAFE_ID_RE })
      const field = assertBoundedString(input.field, { name: 'field', min: 8, max: 32 })
      if (!ALLOWED_GLANCE_FIELDS.includes(field)) {
        return { ok: false, statusCode: 400, code: 'invalid_params', error: `不支持的内联字段：${field}` }
      }
      const cleanValue = validateGlanceFieldValue(field, input.value)
      const idempotencyKey = input.idempotencyKey
        ? assertBoundedString(input.idempotencyKey, { name: 'idempotencyKey', min: 6, max: 64, pattern: SAFE_ID_RE })
        : generateOpaqueId('glc', 8)

      if (!currentSnapshot || currentSnapshot.snapshotRev !== snapshotRev) {
        return { ok: false, statusCode: 409, code: 'stale_snapshot', error: '任务已变化，请核对' }
      }
      const task = currentSnapshot.tasksByKey.get(taskKey)
      if (!task) {
        return { ok: false, statusCode: 404, code: 'task_not_found', error: '未找到对应的白名单任务' }
      }
      if (task.kind !== 'todo' || task.done || !task.blockHash) {
        return { ok: false, statusCode: 409, code: 'TASK_NOT_WRITABLE', error: '任务已变化或不支持内联编辑，请核对' }
      }

      const writeCaps = currentSnapshot.backendWriteCapabilities || lastBackendWriteCaps
      if (!writeCaps.supportsControlledUpdate || !writeCaps.supportedFields.includes(field)) {
        return {
          ok: false,
          statusCode: 503,
          code: 'PROGRESS_WRITE_DISABLED',
          disabled: true,
          error: '当前连接的 4318 后端未开启受控字段写回（BOARD_CONTROLLED_UPDATE=0）。'
        }
      }

      const lockKey = task.sourceKey || task.id
      if (inFlightTaskApplyIdem.has(idempotencyKey) || inFlightTaskApplySource.has(lockKey)) {
        return { ok: false, statusCode: 409, code: 'WRITE_IN_FLIGHT', error: '该任务正在保存中，请勿并发提交。' }
      }
      inFlightTaskApplyIdem.add(idempotencyKey)
      inFlightTaskApplySource.add(lockKey)

      try {
        const effSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000)
        const res = await postBoardActionFn(bridgeOptions, {
          pathname: '/api/tasks/update',
          payload: {
            taskId: task.id,
            patch: { [field]: cleanValue },
            expectedBlockHash: task.blockHash,
            expectedFileHash: task.fileHash,
            expectedLinkState: task.reminderLinkState,
            expectedReminderId: task.linkedReminderId,
            expectedReminderHash: task.linkedReminderHash,
            idempotencyKey
          },
          signal: effSignal
        })
        const body = res?.json || {}
        const statusCode = res?.statusCode || 500
        if (!body.ok || statusCode < 200 || statusCode >= 300) {
          return {
            ok: false,
            statusCode,
            code: body.code || (statusCode === 409 ? 'SNAPSHOT_MISMATCH' : statusCode === 429 ? 'RATE_LIMITED' : 'write_failed'),
            retryAfterMs: body.retryAfterMs ?? res?.retryAfterMs ?? null,
            error: body.error || body.message || `保存失败（HTTP ${statusCode}）`
          }
        }

        const fieldLabel = field === 'setWaitingFor' ? '在等' : '下一步'
        const msg = cleanValue ? `已更新「${fieldLabel}」并回读确认` : `已清空「${fieldLabel}」并回读确认`
        const backendOpId = typeof body.opId === 'string' && body.opId ? body.opId : null
        const savedOp = await journal.recordWriteOp({
          backendOpId,
          idempotencyKey,
          actionType: 'task_glance_inline',
          endpoint: '/api/tasks/update',
          taskId: task.id,
          sourceKey: task.sourceKey,
          receiptKey: task.receiptKey,
          taskTitle: task.title,
          project: task.project,
          patchSummary: `${fieldLabel}→${cleanValue || '（清空）'}`,
          statusCode,
          status: 'succeeded',
          partialFailed: false,
          failedSide: null,
          succeededSide: 'obsidian',
          retrySidePayload: null,
          perSide: body.perSide || null,
          canUndo: Boolean(body.canUndo),
          canRollback: false,
          undone: false,
          rolledBack: false,
          rollbackOutcome: null,
          message: msg,
          errorCode: null,
          errorMessage: null
        })

        // Re-project fresh board from backend's fast post-write readback!
        let freshBoard = null
        if (body.boardData && typeof body.boardData === 'object') {
          freshBoard = await projectAndStoreBoardData(
            {
              ok: true,
              data: body.boardData,
              _backendWriteCapabilities: lastBackendWriteCaps,
              _backendMacHomeCapabilities: lastBackendMacHomeCaps
            },
            { signal: effSignal }
          )
        }
        const freshRow = freshBoard?.rows?.find((r) => r.receiptKey === task.receiptKey) || null
        const verifiedVal = freshRow
          ? field === 'setWaitingFor'
            ? freshRow.explicitWaitingFor
            : freshRow.explicitNextAfterCondition
          : null
        if (!freshBoard || !freshRow || verifiedVal !== cleanValue) {
          return {
            ok: false,
            statusCode: 500,
            code: 'READBACK_UNCONFIRMED',
            opId: savedOp.opId,
            receiptKey: task.receiptKey,
            error: '未确认写回，请刷新核对'
          }
        }

        return {
          ok: true,
          statusCode: 200,
          opId: savedOp.opId,
          receiptKey: task.receiptKey,
          canUndo: savedOp.canUndo,
          field,
          value: cleanValue,
          message: msg,
          board: freshBoard
        }
      } finally {
        inFlightTaskApplyIdem.delete(idempotencyKey)
        inFlightTaskApplySource.delete(lockKey)
      }
    } catch (err) {
      return {
        ok: false,
        statusCode: err?.statusCode || 400,
        code: err?.code || 'write_failed',
        error: err?.message || '保存失败'
      }
    }
  }

  async function handleTaskUpdatePreview(input) {
    try {
      assertAllowedKeys(input, ['taskKey', 'snapshotRev', 'patch'], 'task.update.preview')
      const taskKey = assertBoundedString(input.taskKey, { name: 'taskKey', min: 8, max: 64, pattern: SAFE_ID_RE })
      const snapshotRev = assertBoundedString(input.snapshotRev, { name: 'snapshotRev', min: 4, max: 64, pattern: SAFE_ID_RE })
      const cleanPatch = validateTaskUpdatePatch(input.patch)

      if (!currentSnapshot || currentSnapshot.snapshotRev !== snapshotRev) {
        return { ok: false, code: 'stale_snapshot', statusCode: 409, error: '看板快照已过期，请刷新后重试。' }
      }
      const task = currentSnapshot.tasksByKey.get(taskKey)
      if (!task) {
        return { ok: false, code: 'task_not_found', statusCode: 404, error: '未找到对应的白名单任务' }
      }
      if (task.kind !== 'todo') {
        return { ok: false, code: 'EXPLORE_NOT_WRITABLE', statusCode: 400, error: '探索研究项不支持直接写回待办任务页' }
      }
      if (!task.blockHash) {
        return { ok: false, code: 'MISSING_BLOCK_HASH', statusCode: 400, error: '该任务缺少版本哈希（blockHash），无法安全写回' }
      }

      const writeCaps = currentSnapshot.backendWriteCapabilities || lastBackendWriteCaps
      const patchKeys = Object.keys(cleanPatch).filter((k) => !(k === 'setActionState' && cleanPatch[k] === 'keep'))
      const isDoneOnly = patchKeys.length === 1 && patchKeys[0] === 'setDone'
      const unsupportedFields = patchKeys.filter((k) => !writeCaps.supportedFields.includes(k))

      if (cleanPatch.closeoutBackfill) {
        if (!writeCaps.supportsCloseoutBackfill) {
          return {
            ok: false,
            statusCode: 503,
            code: 'CLOSEOUT_BACKFILL_DISABLED',
            disabled: true,
            unsupportedFields: ['closeoutBackfill'],
            error: '当前连接的 4318 后端未开启受控关单补录（BOARD_CONTROLLED_UPDATE=0）；请使用快速完成或开启受控写回。'
          }
        }
        const cb = cleanPatch.closeoutBackfill
        const todayYmd = todayShanghai(nowFn())
        if (cb.mode === 'backfill' && !task.done) {
          return { ok: false, statusCode: 409, code: 'TASK_NOT_DONE', error: '任务尚未完成，请使用关单补录而非事后补录。' }
        }
        if (cb.mode === 'close' && task.done) {
          return { ok: false, statusCode: 409, code: 'TASK_ALREADY_DONE', error: '该任务已完成，如需补充完成依据请点击「补录说明」。' }
        }
        if (cb.mode === 'close' && cb.actualDoneDate && cb.actualDoneDate > todayYmd) {
          return {
            ok: false,
            statusCode: 400,
            code: 'FUTURE_ACTUAL_DONE_DATE',
            error: `实际完成日期（${cb.actualDoneDate}）不能晚于今日（${todayYmd}）。`
          }
        }
      } else if (!isDoneOnly && (!writeCaps.supportsControlledUpdate || unsupportedFields.length > 0)) {
        return {
          ok: false,
          statusCode: 503,
          code: 'PROGRESS_WRITE_DISABLED',
          disabled: true,
          unsupportedFields,
          error:
            '现役 4318 看板服务未开启进展/负责人受控写回；按单一真源架构，插件不另建第二套写盘引擎，仅转发后端已批准接口。'
        }
      }

      const todayYmd = todayShanghai(nowFn())
      const changes = summarizePatchChanges(task, cleanPatch, todayYmd)
      const isBackfillOnly = cleanPatch.closeoutBackfill?.mode === 'backfill'
      const needsReminderSync = !isBackfillOnly && (cleanPatch.setDone !== undefined || cleanPatch.setOwner !== undefined)
      const reminderPlan = isBackfillOnly
        ? '事后补录仅追加任务页说明，锁定原完成日且不改动 Mac 提醒'
        : !needsReminderSync
          ? '仅更新任务页，不改动 Mac 提醒'
          : task.reminderLinkState === 'unique'
            ? '经本机看板单一真源先持久化任务页，再同步更新唯一关联的 Mac 提醒并回读确认'
            : task.reminderLinkState === 'ambiguous'
              ? '存在多条/歧义提醒，仅写任务页，绝不静默覆盖提醒'
              : task.reminderLinkState === 'permission_denied'
                ? 'Mac 提醒无权限，仅写任务页'
                : '无关联 Mac 提醒，仅写任务页（绝不自动新建提醒）'

      const useControlledEndpoint = writeCaps.supportsControlledUpdate === true || Boolean(cleanPatch.closeoutBackfill)
      pruneTaskConfirms()
      const confirmToken = generateOpaqueId('tcfm', 12)
      const idempotencyKey = generateOpaqueId('tidem', 8)
      pendingTaskConfirms.set(confirmToken, {
        confirmToken,
        idempotencyKey,
        createdAt: nowFn().getTime(),
        snapshotRev,
        task,
        patch: cleanPatch,
        endpoint: useControlledEndpoint ? '/api/tasks/update' : '/api/tasks/status',
        useControlledEndpoint
      })

      return {
        ok: true,
        previewOnly: true,
        confirmToken,
        idempotencyKey,
        receiptKey: task.receiptKey,
        taskTitle: task.title,
        project: task.project,
        changes,
        reminderLinkState: task.reminderLinkState,
        reminderPlan,
        activeSessionNotice: task.sessionHandle
          ? '该任务存在关联 Orca 会话，关单仅更新任务页与提醒，不会发消息或关闭会话'
          : null,
        supportsRollback: Boolean(writeCaps.supportsRollback),
        extensions: { closeoutBackfill: { supported: Boolean(writeCaps.supportsCloseoutBackfill), item: 106 } }
      }
    } catch (err) {
      return {
        ok: false,
        code: err?.code || 'invalid_params',
        statusCode: err?.statusCode || 400,
        error: err?.message || '预览任务更新失败'
      }
    }
  }

  async function handleTaskUpdateApply(input, { signal } = {}) {
    try {
      assertAllowedKeys(
        input,
        ['confirmToken', 'confirmed', 'idempotencyKey', 'rollbackOnPartialFailure'],
        'task.update.apply'
      )
      if (input.confirmed !== true) {
        return { ok: false, code: 'confirmation_required', statusCode: 400, error: '必须明确确认预览后才能写回任务页。' }
      }
      const confirmToken = assertBoundedString(input.confirmToken, { name: 'confirmToken', min: 8, max: 64, pattern: SAFE_ID_RE })
      const idempotencyKey = assertBoundedString(input.idempotencyKey, { name: 'idempotencyKey', min: 6, max: 64, pattern: SAFE_ID_RE })

      if (inFlightTaskApplyIdem.has(idempotencyKey)) {
        return { ok: false, code: 'WRITE_IN_FLIGHT', statusCode: 409, error: '该写回请求正在执行中，已拦截并发重复提交。' }
      }
      pruneTaskConfirms()
      const syncPlan = pendingTaskConfirms.get(confirmToken)
      const lockedSource = syncPlan?.task?.sourceKey || syncPlan?.task?.id || null
      if (lockedSource && inFlightTaskApplySource.has(lockedSource)) {
        return { ok: false, code: 'WRITE_IN_FLIGHT', statusCode: 409, error: '该任务正在写回中，请勿并发提交。' }
      }
      inFlightTaskApplyIdem.add(idempotencyKey)
      if (lockedSource) inFlightTaskApplySource.add(lockedSource)

      try {
        try {
          const existingOp = await journal.findWriteOpByIdempotencyKey(idempotencyKey)
          if (existingOp) {
            return {
              ok: existingOp.status === 'succeeded',
              deduplicated: true,
              statusCode:
                existingOp.statusCode ||
                (existingOp.status === 'succeeded' ? 200 : existingOp.partialFailed ? 207 : 409),
              code: existingOp.errorCode || null,
              opId: existingOp.opId,
              receiptKey: existingOp.receiptKey,
              status: existingOp.status,
              isMarkDone: Boolean(existingOp.isMarkDone),
              writeConfirmed: Boolean(existingOp.writeConfirmed),
              autoDismissAt: existingOp.receiptAutoDismissAt || null,
              receiptDismissed: Boolean(existingOp.receiptDismissed),
              partialFailed: existingOp.partialFailed,
              rolledBack: existingOp.rolledBack,
              failedSide: existingOp.failedSide,
              succeededSide: existingOp.succeededSide,
              perSide: existingOp.perSide,
              canUndo: existingOp.canUndo && !existingOp.undone && !existingOp.rolledBack,
              canRollback: existingOp.canRollback && !existingOp.rolledBack && !existingOp.undone,
              retrySide:
                existingOp.partialFailed && existingOp.retrySidePayload
                  ? { opId: existingOp.opId, onlySide: existingOp.failedSide || 'reminders' }
                  : null,
              rollbackOutcome: existingOp.rollbackOutcome,
              message: '重复写回已幂等拦截，返回原执行结果',
              extensions: { closeoutBackfill: { supported: Boolean(lastBackendWriteCaps.supportsCloseoutBackfill), item: 106 } }
            }
          }
        } catch (storageErr) {
          return {
            ok: false,
            code: storageErr?.code || 'storage_unavailable',
            missingCapability: storageErr?.missingCapability || null,
            error: storageErr?.message || '持久化存储不可用，已拒绝无台账写入'
          }
        }

        const plan = syncPlan
        if (!plan || plan.idempotencyKey !== idempotencyKey) {
          return { ok: false, code: 'invalid_confirm_token', statusCode: 400, error: '确认令牌无效、已过期或已使用，请重新预览确认。' }
        }
        pendingTaskConfirms.delete(confirmToken)

        const effSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000)
        const patchKeys = Object.keys(plan.patch).filter((k) => !(k === 'setActionState' && plan.patch[k] === 'keep'))
        const isDoneOnly = patchKeys.length === 1 && patchKeys[0] === 'setDone'
        const useControlled = plan.useControlledEndpoint === true

        let pathname
        let payload
        if (useControlled) {
          pathname = '/api/tasks/update'
          payload = {
            taskId: plan.task.id,
            patch: plan.patch,
            expectedBlockHash: plan.task.blockHash,
            expectedFileHash: plan.task.fileHash,
            expectedLinkState: plan.task.reminderLinkState,
            expectedReminderId: plan.task.linkedReminderId,
            expectedReminderHash: plan.task.linkedReminderHash,
            idempotencyKey,
            rollbackOnPartialFailure: Boolean(input.rollbackOnPartialFailure === true)
          }
        } else {
          if (!isDoneOnly) {
            return { ok: false, statusCode: 503, code: 'PROGRESS_WRITE_DISABLED', disabled: true, error: '现役 4318 看板服务未开启进展/负责人写回。' }
          }
          pathname = '/api/tasks/status'
          payload = {
            taskId: plan.task.id,
            targetDone: plan.patch.setDone,
            expectedBlockHash: plan.task.blockHash,
            expectedLinkState: plan.task.reminderLinkState,
            expectedReminderId: plan.task.linkedReminderId,
            expectedReminderHash: plan.task.linkedReminderHash
          }
        }

        const res = await postBoardActionFn(bridgeOptions, { pathname, payload, signal: effSignal })
        const body = res.json || {}
        const statusCode = res.statusCode
        const ok = Boolean(body.ok === true && statusCode >= 200 && statusCode < 300)

        const autoRolledBack = Boolean(body.rolledBack === true && body.partialFailed !== true)
        const partialFailed = autoRolledBack
          ? false
          : typeof body.partialFailed === 'boolean'
            ? body.partialFailed
            : statusCode === 207

        if (autoRolledBack) {
          const matchingBackendOpId = typeof body.opId === 'string' && body.opId ? body.opId : null
          const existingOps = await journal.listWriteOps(80).catch(() => [])
          for (const prev of existingOps) {
            if (!prev || !prev.partialFailed || prev.rolledBack || prev.undone) continue
            const sameBackendOp = matchingBackendOpId && prev.backendOpId === matchingBackendOpId
            const sameIdem = prev.idempotencyKey && prev.idempotencyKey === idempotencyKey
            if (sameBackendOp || sameIdem) {
              await journal
                .updateWriteOp(prev.opId, {
                  status: 'rolled_back',
                  partialFailed: false,
                  failedSide: null,
                  retrySidePayload: null,
                  rolledBack: true,
                  canRollback: false,
                  canUndo: false,
                  rollbackOutcome: body.rollbackOutcome || 'restored_and_verified',
                  errorCode: null,
                  errorMessage: null
                })
                .catch(() => {})
            }
          }
          return {
            ok: false,
            statusCode,
            code: body.code || 'REMINDERS_FAILED_ROLLED_BACK',
            partialFailed: false,
            rolledBack: true,
            rollbackOutcome: body.rollbackOutcome || 'restored_and_verified',
            canRetrySide: false,
            canRollback: false,
            canUndo: false,
            retrySide: null,
            receiptKey: plan.task.receiptKey,
            error: body.error || body.message || 'Mac 提醒同步失败，后端已自动核对写后哈希并安全回退任务页',
            extensions: { closeoutBackfill: { supported: Boolean(lastBackendWriteCaps.supportsCloseoutBackfill), item: 106 } }
          }
        }

        if (!ok && !partialFailed) {
          return {
            ok: false,
            statusCode,
            code:
              body.code ||
              (statusCode === 429
                ? 'RATE_LIMITED'
                : statusCode === 409
                  ? 'SNAPSHOT_MISMATCH'
                  : statusCode === 503
                    ? 'SERVICE_UNAVAILABLE'
                    : 'write_failed'),
            disabled: Boolean(body.disabled),
            retryAfterMs: body.retryAfterMs ?? res.retryAfterMs ?? null,
            rollbackOutcome: body.rollbackOutcome || null,
            receiptKey: plan.task.receiptKey,
            error: body.error || body.message || `任务写回失败（HTTP ${statusCode}）`
          }
        }

        const backendOpId = typeof body.opId === 'string' && body.opId ? body.opId : null
        const failedSide = body.failedSide || (partialFailed ? 'reminders' : null)
        const rawRetrySide = body.retrySide && typeof body.retrySide === 'object' ? body.retrySide : null
        const canRollback =
          body.canRollback === false || body.rollbackOutcome === 'skipped_conflict'
            ? false
            : Boolean(body.canRollback === true) ||
              Boolean(
                partialFailed &&
                  (currentSnapshot?.backendWriteCapabilities?.supportsRollback || lastBackendWriteCaps.supportsRollback)
              )

        const isMarkDone = Boolean(plan.patch.setDone === true)
        const writeConfirmed = Boolean(ok && !partialFailed && !autoRolledBack && statusCode >= 200 && statusCode < 300)
        const receiptAutoDismissAt =
          isMarkDone && writeConfirmed
            ? new Date(nowFn().getTime() + markDoneAutoCollapseMs).toISOString()
            : null

        const savedOp = await journal.recordWriteOp({
          backendOpId,
          idempotencyKey,
          actionType: useControlled ? 'task_controlled_update' : plan.patch.setDone ? 'task_mark_done' : 'task_reopen',
          endpoint: pathname,
          taskId: plan.task.id,
          sourceKey: plan.task.sourceKey,
          receiptKey: plan.task.receiptKey,
          taskTitle: plan.task.title,
          project: plan.task.project,
          patchSummary: summarizePatchChanges(plan.task, plan.patch, todayShanghai(nowFn()))
            .map((c) => `${c.field}→${c.after}`)
            .join('；'),
          statusCode,
          status: ok ? 'succeeded' : 'partial_failed',
          isMarkDone,
          writeConfirmed,
          receiptAutoDismissAt,
          receiptDismissed: false,
          partialFailed,
          failedSide,
          succeededSide: body.succeededSide || (partialFailed ? 'obsidian' : null),
          retrySidePayload: rawRetrySide,
          perSide: body.perSide || null,
          canUndo: Boolean(body.canUndo),
          canRollback: Boolean(partialFailed && canRollback && backendOpId),
          undone: false,
          rolledBack: false,
          rollbackOutcome: body.rollbackOutcome || null,
          message: body.message || (ok ? '写回成功并回读确认' : body.error || '部分写回失败'),
          errorCode: body.code || (partialFailed ? 'PARTIAL_WRITE_FAILED' : null),
          errorMessage: body.error || null
        })

        let freshBoard = null
        if (body.boardData && typeof body.boardData === 'object') {
          try {
            freshBoard = await projectAndStoreBoardData(
              {
                ok: true,
                data: body.boardData,
                _backendWriteCapabilities: lastBackendWriteCaps,
                _backendMacHomeCapabilities: lastBackendMacHomeCaps
              },
              { signal: effSignal }
            )
          } catch {
            freshBoard = null
          }
        }

        return {
          ok,
          deduplicated: false,
          statusCode,
          code: body.code || (partialFailed ? 'PARTIAL_WRITE_FAILED' : null),
          opId: savedOp.opId,
          receiptKey: savedOp.receiptKey,
          status: savedOp.status,
          isMarkDone: savedOp.isMarkDone,
          writeConfirmed: savedOp.writeConfirmed,
          autoDismissAt: savedOp.receiptAutoDismissAt,
          autoDismissMs: savedOp.isMarkDone && savedOp.writeConfirmed ? markDoneAutoCollapseMs : null,
          partialFailed,
          rolledBack: false,
          failedSide,
          succeededSide: savedOp.succeededSide,
          perSide: savedOp.perSide,
          canUndo: savedOp.canUndo,
          canRollback: savedOp.canRollback,
          retrySide:
            partialFailed && savedOp.retrySidePayload
              ? { opId: savedOp.opId, onlySide: failedSide || 'reminders' }
              : null,
          rollbackOutcome: savedOp.rollbackOutcome,
          doneDate: body.doneDate || null,
          closeoutMeta: body.closeoutMeta || null,
          message: savedOp.message,
          error: ok ? null : savedOp.errorMessage || savedOp.message,
          ...(freshBoard ? { board: freshBoard } : {}),
          extensions: { closeoutBackfill: { supported: Boolean(lastBackendWriteCaps.supportsCloseoutBackfill), item: 106 } }
        }
      } finally {
        inFlightTaskApplyIdem.delete(idempotencyKey)
        if (lockedSource) inFlightTaskApplySource.delete(lockedSource)
      }
    } catch (err) {
      return {
        ok: false,
        code: err?.code || 'write_failed',
        statusCode: err?.statusCode || 500,
        rollbackOutcome: err?.rollbackOutcome || null,
        error: err?.message || '任务写回失败'
      }
    }
  }

  async function handleTaskRetrySide(input, { signal } = {}) {
    try {
      assertAllowedKeys(input, ['opId', 'onlySide'], 'task.update.retrySide')
      const opId = assertBoundedString(input.opId, { name: 'opId', min: 4, max: 64, pattern: SAFE_ID_RE })
      const onlySide = assertBoundedString(input.onlySide, { name: 'onlySide', min: 4, max: 20 })
      if (onlySide !== 'reminders' && onlySide !== 'obsidian') {
        return { ok: false, code: 'INVALID_SIDE', statusCode: 400, error: `不支持的单端补写目标：${onlySide}` }
      }
      if (inFlightOpActions.has(opId)) {
        return { ok: false, code: 'WRITE_IN_FLIGHT', statusCode: 409, error: '该补写请求正在执行中，请勿重复提交。' }
      }
      inFlightOpActions.add(opId)
      try {
        const op = await journal.getWriteOp(opId)
        if (!op) return { ok: false, code: 'not_found', statusCode: 404, error: '未在持久化台账中找到对应操作记录' }
        if (op.undone || op.rolledBack) return { ok: false, code: 'OP_ALREADY_SETTLED', statusCode: 409, error: '该操作已撤销或回退，无需单端补写。' }
        if (!op.partialFailed) {
          return {
            ok: true,
            idempotent: true,
            opId: op.opId,
            receiptKey: op.receiptKey,
            canUndo: op.canUndo && !op.undone,
            message: '该操作已完成双端同步，无需重复补写。'
          }
        }
        if (!op.retrySidePayload) {
          return { ok: false, code: 'MISSING_RETRY_PAYLOAD', statusCode: 409, error: '缺少单端补写元数据，请刷新看板核对。' }
        }

        const effSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000)
        const pathname = op.endpoint === '/api/tasks/update' ? '/api/tasks/update' : '/api/tasks/status'
        const payload = {
          ...op.retrySidePayload,
          onlySide,
          retryOfOpId: op.retrySidePayload.retryOfOpId || op.backendOpId || undefined
        }

        const res = await postBoardActionFn(bridgeOptions, { pathname, payload, signal: effSignal })
        const body = res.json || {}
        const statusCode = res.statusCode
        const ok = Boolean(body.ok === true && statusCode >= 200 && statusCode < 300)

        if (!ok) {
          await journal.updateWriteOp(op.opId, {
            retrySidePayload: body.retrySide && typeof body.retrySide === 'object' ? body.retrySide : op.retrySidePayload,
            errorCode: body.code || 'RETRY_FAILED',
            errorMessage: body.error || body.message || '单端补写失败'
          })
          return {
            ok: false,
            statusCode,
            code:
              body.code ||
              (statusCode === 429
                ? 'RATE_LIMITED'
                : statusCode === 409
                  ? 'SNAPSHOT_MISMATCH'
                  : 'RETRY_FAILED'),
            retryAfterMs: body.retryAfterMs ?? res.retryAfterMs ?? null,
            opId: op.opId,
            receiptKey: op.receiptKey,
            partialFailed: Boolean(body.partialFailed || statusCode === 207 || op.partialFailed),
            canRollback: op.canRollback,
            error: body.error || body.message || `单端补写失败（HTTP ${statusCode}）`
          }
        }

        const mergedBackendOpId = typeof body.opId === 'string' && body.opId ? body.opId : op.backendOpId
        const isMarkDone = Boolean(op.isMarkDone)
        const receiptAutoDismissAt = isMarkDone
          ? new Date(nowFn().getTime() + markDoneAutoCollapseMs).toISOString()
          : null
        const updated = await journal.updateWriteOp(op.opId, {
          backendOpId: mergedBackendOpId,
          statusCode,
          status: 'succeeded',
          isMarkDone,
          writeConfirmed: true,
          receiptAutoDismissAt,
          receiptDismissed: false,
          partialFailed: false,
          failedSide: null,
          retrySidePayload: null,
          perSide: body.perSide || op.perSide,
          canUndo: Boolean(body.canUndo),
          canRollback: false,
          message: body.message || '单端补写已成功并回读确认',
          errorCode: null,
          errorMessage: null
        })

        let freshBoard = null
        if (body.boardData && typeof body.boardData === 'object') {
          try {
            freshBoard = await projectAndStoreBoardData(
              {
                ok: true,
                data: body.boardData,
                _backendWriteCapabilities: lastBackendWriteCaps,
                _backendMacHomeCapabilities: lastBackendMacHomeCaps
              },
              { signal: effSignal }
            )
          } catch {
            freshBoard = null
          }
        }

        return {
          ok: true,
          statusCode,
          opId: updated.opId,
          receiptKey: updated.receiptKey,
          isMarkDone: updated.isMarkDone,
          writeConfirmed: updated.writeConfirmed,
          autoDismissAt: updated.receiptAutoDismissAt,
          autoDismissMs: updated.isMarkDone && updated.writeConfirmed ? markDoneAutoCollapseMs : null,
          perSide: updated.perSide,
          canUndo: updated.canUndo,
          canRollback: false,
          retrySide: null,
          ...(freshBoard ? { board: freshBoard } : {}),
          message: updated.message
        }
      } finally {
        inFlightOpActions.delete(opId)
      }
    } catch (err) {
      return {
        ok: false,
        code: err?.code || 'retry_failed',
        statusCode: err?.statusCode || 500,
        missingCapability: err?.missingCapability || null,
        error: err?.message || '单端补写失败'
      }
    }
  }

  async function handleTaskRollback(input, { signal } = {}) {
    try {
      assertAllowedKeys(input, ['opId'], 'task.update.rollback')
      const opId = assertBoundedString(input.opId, { name: 'opId', min: 4, max: 64, pattern: SAFE_ID_RE })
      if (inFlightOpActions.has(opId)) {
        return { ok: false, code: 'WRITE_IN_FLIGHT', statusCode: 409, error: '该回退请求正在执行中，请勿重复提交。' }
      }
      inFlightOpActions.add(opId)
      try {
        const op = await journal.getWriteOp(opId)
        if (!op) return { ok: false, code: 'not_found', statusCode: 404, error: '未在持久化台账中找到对应操作记录' }
        if (op.rolledBack) {
          return {
            ok: true,
            idempotent: true,
            opId: op.opId,
            receiptKey: op.receiptKey,
            rollbackOutcome: 'restored_and_verified',
            message: '该记录已完成安全回退，无需重复执行。'
          }
        }
        if (!op.backendOpId) {
          return { ok: false, code: 'MISSING_BACKEND_OP', statusCode: 400, error: '缺少后端操作 ID，无法执行条件回退。' }
        }

        const effSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000)
        const res = await postBoardActionFn(bridgeOptions, {
          pathname: '/api/ops/rollback',
          payload: { opId: op.backendOpId },
          signal: effSignal
        })
        const body = res.json || {}
        const statusCode = res.statusCode

        if (statusCode === 404 && !body.code) {
          return {
            ok: false,
            statusCode: 501,
            code: 'rollback_not_supported_by_backend',
            opId: op.opId,
            receiptKey: op.receiptKey,
            error: '当前连接的看板后端未开放 /api/ops/rollback 条件回退接口；请改用「安全撤销」或「仅补 Mac 提醒」。'
          }
        }

        if (!body.ok || statusCode < 200 || statusCode >= 300) {
          const outcome = body.rollbackOutcome || (statusCode === 409 ? 'skipped_conflict' : 'failed')
          await journal.updateWriteOp(op.opId, {
            canRollback: outcome === 'skipped_conflict' ? false : op.canRollback,
            rollbackOutcome: outcome,
            errorCode: body.code || (statusCode === 409 ? 'ROLLBACK_SKIPPED_CONFLICT' : 'ROLLBACK_FAILED'),
            errorMessage: body.error || body.message || '安全回退失败'
          })
          return {
            ok: false,
            statusCode,
            code: body.code || (statusCode === 409 ? 'ROLLBACK_SKIPPED_CONFLICT' : 'rollback_failed'),
            rollbackOutcome: outcome,
            canRollback: outcome === 'skipped_conflict' ? false : op.canRollback,
            retryAfterMs: body.retryAfterMs ?? res.retryAfterMs ?? null,
            opId: op.opId,
            receiptKey: op.receiptKey,
            error: body.error || body.message || `安全回退失败（HTTP ${statusCode}）`
          }
        }

        const updated = await journal.updateWriteOp(op.opId, {
          status: 'rolled_back',
          partialFailed: false,
          failedSide: null,
          retrySidePayload: null,
          rolledBack: true,
          canRollback: false,
          canUndo: false,
          rollbackOutcome: body.rollbackOutcome || 'restored_and_verified',
          message: body.message || '已核对写后哈希并安全回退任务页',
          errorCode: null,
          errorMessage: null
        })

        return {
          ok: true,
          statusCode,
          opId: updated.opId,
          receiptKey: updated.receiptKey,
          rollbackOutcome: updated.rollbackOutcome,
          canUndo: false,
          canRollback: false,
          message: updated.message
        }
      } finally {
        inFlightOpActions.delete(opId)
      }
    } catch (err) {
      return {
        ok: false,
        code: err?.code || 'rollback_failed',
        statusCode: err?.statusCode || 500,
        rollbackOutcome: err?.rollbackOutcome || null,
        missingCapability: err?.missingCapability || null,
        error: err?.message || '安全回退失败'
      }
    }
  }

  async function handleTaskUndo(input, { signal } = {}) {
    try {
      assertAllowedKeys(input, ['opId'], 'task.update.undo')
      const opId = assertBoundedString(input.opId, { name: 'opId', min: 4, max: 64, pattern: SAFE_ID_RE })
      if (inFlightOpActions.has(opId)) {
        return { ok: false, code: 'WRITE_IN_FLIGHT', statusCode: 409, error: '该撤销请求正在执行中，请勿重复提交。' }
      }
      inFlightOpActions.add(opId)
      try {
        const op = await journal.getWriteOp(opId)
        if (!op) return { ok: false, code: 'not_found', statusCode: 404, error: '未在持久化台账中找到对应操作记录' }
        if (op.undone) return { ok: false, code: 'ALREADY_UNDONE', statusCode: 409, error: '该操作已撤销，无需重复执行。' }
        if (!op.canUndo || !op.backendOpId) {
          return { ok: false, code: 'UNDO_NOT_AVAILABLE', statusCode: 400, error: '该操作不支持自动撤销。' }
        }

        const effSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000)
        const res = await postBoardActionFn(bridgeOptions, {
          pathname: '/api/ops/undo',
          payload: { opId: op.backendOpId },
          signal: effSignal
        })
        const body = res.json || {}
        const statusCode = res.statusCode

        if (statusCode === 207 || body.code === 'PARTIAL_UNDO_FAILED') {
          const updated = await journal.updateWriteOp(op.opId, {
            statusCode: 207,
            status: 'partial_undo_failed',
            partialFailed: true,
            failedSide: body.failedSide || 'reminders',
            retrySidePayload: null,
            perSide: body.perSideResult || op.perSide,
            canUndo: body.canUndo !== false,
            canRollback: false,
            undone: false,
            errorCode: body.code || 'PARTIAL_UNDO_FAILED',
            errorMessage: body.error || body.message || '部分撤销：任务页已还原，Mac 提醒还原失败，可再次点击安全撤销'
          })
          return {
            ok: false,
            statusCode: 207,
            code: body.code || 'PARTIAL_UNDO_FAILED',
            partialFailed: true,
            failedSide: updated.failedSide,
            perSideResult: body.perSideResult || null,
            opId: updated.opId,
            undoOpId: body.undoOpId || null,
            receiptKey: updated.receiptKey,
            canUndo: updated.canUndo,
            canRollback: false,
            retrySide: null,
            error: updated.errorMessage
          }
        }

        if (!body.ok || statusCode < 200 || statusCode >= 300) {
          const errCode =
            body.code ||
            (statusCode === 409
              ? 'UNDO_EXTERNAL_MODIFIED'
              : statusCode === 429
                ? 'RATE_LIMITED'
                : 'undo_failed')
          const errMsg = body.error || body.message || `安全撤销失败（HTTP ${statusCode}）`
          if (statusCode === 409 && errCode === 'UNDO_EXTERNAL_MODIFIED') {
            await journal.updateWriteOp(op.opId, {
              status: 'undo_blocked_external_modified',
              partialFailed: false,
              canUndo: false,
              canRollback: false,
              errorCode: errCode,
              errorMessage: errMsg
            })
          }
          return {
            ok: false,
            statusCode,
            code: errCode,
            retryAfterMs: body.retryAfterMs ?? res.retryAfterMs ?? null,
            opId: op.opId,
            receiptKey: op.receiptKey,
            canUndo: statusCode === 409 && errCode === 'UNDO_EXTERNAL_MODIFIED' ? false : op.canUndo,
            error: errMsg
          }
        }

        const updated = await journal.updateWriteOp(op.opId, {
          status: 'undone',
          partialFailed: false,
          failedSide: null,
          retrySidePayload: null,
          undone: true,
          canUndo: false,
          canRollback: false,
          message: body.message || '已安全撤销变更并回读确认',
          errorCode: null,
          errorMessage: null
        })

        return {
          ok: true,
          statusCode,
          opId: updated.opId,
          undoOpId: body.undoOpId || null,
          receiptKey: updated.receiptKey,
          perSideResult: body.perSideResult || null,
          canUndo: false,
          canRollback: false,
          message: updated.message
        }
      } finally {
        inFlightOpActions.delete(opId)
      }
    } catch (err) {
      return {
        ok: false,
        code: err?.code || 'undo_failed',
        statusCode: err?.statusCode || 500,
        missingCapability: err?.missingCapability || null,
        error: err?.message || '撤销失败'
      }
    }
  }

  async function handleOpsReceiptDismiss(input) {
    try {
      assertAllowedKeys(input, ['opId', 'reason'], 'ops.receipt.dismiss')
      const opId = assertBoundedString(input.opId, { name: 'opId', min: 4, max: 64, pattern: SAFE_ID_RE })
      const reason = input.reason === 'auto' || input.reason === 'manual' ? input.reason : 'manual'
      const op = await journal.getWriteOp(opId)
      if (!op) {
        return { ok: false, code: 'not_found', statusCode: 404, error: '未找到对应的操作回执记录' }
      }
      if (op.partialFailed || op.status !== 'succeeded') {
        return {
          ok: false,
          code: 'PARTIAL_FAILURE_NOT_DISMISSIBLE',
          statusCode: 409,
          error: '失败、部分失败或待恢复提示不可自动收起，请先处理或核对'
        }
      }
      const updated = await journal.updateWriteOp(opId, {
        receiptDismissed: true,
        receiptDismissedAt: nowFn().toISOString(),
        receiptDismissReason: reason
      })
      return {
        ok: true,
        opId: updated.opId,
        receiptKey: updated.receiptKey,
        receiptDismissed: true,
        receiptDismissReason: reason
      }
    } catch (err) {
      return {
        ok: false,
        code: err?.code || 'invalid_params',
        statusCode: err?.statusCode || 400,
        error: err?.message || '收起回执失败'
      }
    }
  }

  async function handleTaskCreate(input, { signal } = {}) {
    try {
      const clean = validateTaskCreateInput(input)
      const writeCaps = currentSnapshot?.backendWriteCapabilities || lastBackendWriteCaps
      if (writeCaps.supportsTaskCreate === false) {
        return {
          ok: false,
          statusCode: 501,
          code: 'TASK_CREATE_NOT_SUPPORTED',
          error: '当前连接的旧版 4318 后端尚未提供新建任务接口；可直接在任务目录 Markdown 文件添加，或切换至最新版后端。'
        }
      }
      const effSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000)
      const res = await postBoardActionFn(bridgeOptions, {
        pathname: '/api/tasks/create',
        payload: clean,
        signal: effSignal
      })
      const body = res?.json || {}
      const statusCode = res?.statusCode || 500
      if (!body.ok || statusCode < 200 || statusCode >= 300) {
        return {
          ok: false,
          statusCode,
          code: body.code || (statusCode === 404 ? 'TASK_CREATE_NOT_SUPPORTED' : 'TASK_CREATE_FAILED'),
          error: body.error || body.message || `新建任务失败（HTTP ${statusCode}）`
        }
      }

      const createdTask = body.task || {}
      const sourceKey = createdTask.id || `${clean.file}:${createdTask.title || clean.title}`
      const savedOp = await journal.recordWriteOp({
        backendOpId: typeof body.opId === 'string' ? body.opId : null,
        idempotencyKey: clean.idempotencyKey,
        actionType: 'task_create',
        endpoint: '/api/tasks/create',
        taskId: createdTask.id || '',
        sourceKey,
        receiptKey: computeStableReceiptKey(sourceKey),
        taskTitle: createdTask.title || clean.title,
        project: createdTask.project || clean.project || '示例甲',
        patchSummary: `新建任务 → ${createdTask.file || clean.file}`,
        statusCode,
        status: 'succeeded',
        isMarkDone: false,
        writeConfirmed: true,
        receiptDismissed: true,
        partialFailed: false,
        canUndo: false,
        canRollback: false,
        message: body.message || '已新建任务并回读确认'
      })

      let freshBoard = null
      if (body.boardData && typeof body.boardData === 'object') {
        freshBoard = await projectAndStoreBoardData(
          {
            ok: true,
            data: body.boardData,
            _backendWriteCapabilities: lastBackendWriteCaps,
            _backendMacHomeCapabilities: lastBackendMacHomeCaps
          },
          { signal: effSignal }
        )
      }

      return {
        ok: true,
        statusCode: 200,
        opId: savedOp.opId,
        task: createdTask,
        reminderSync: body.reminderSync || null,
        message: body.message || '已新建任务并回读确认',
        board: freshBoard
      }
    } catch (err) {
      return {
        ok: false,
        statusCode: err?.statusCode || 400,
        code: err?.code || 'TASK_CREATE_FAILED',
        error: err?.message || '新建任务失败'
      }
    }
  }

  async function handleTaskLocationOpen(input, { signal } = {}) {
    if (input !== null && input !== undefined) {
      try {
        assertAllowedKeys(input, [], 'task.location.open')
      } catch {
        return { ok: false, code: 'invalid_params', error: '不接受额外参数' }
      }
    }
    try {
      const effSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000)
      const res = await postBoardActionFn(bridgeOptions, {
        pathname: '/api/open/tasks-dir',
        payload: {},
        signal: effSignal
      })
      const body = res?.json || {}
      return {
        ok: Boolean(body.ok && res.statusCode >= 200 && res.statusCode < 300),
        statusCode: res?.statusCode || 500,
        message: body.message || null,
        error: body.ok ? null : body.error || '打开任务目录失败'
      }
    } catch (err) {
      return {
        ok: false,
        code: err?.code || 'open_failed',
        error: err?.message || '打开任务目录失败'
      }
    }
  }

  async function handleRemindersRequestAuth(input, { signal } = {}) {
    if (input !== null && input !== undefined) {
      try {
        assertAllowedKeys(input, [], 'reminders.requestAuth')
      } catch {
        return { ok: false, code: 'invalid_params', error: '不接受额外参数' }
      }
    }
    try {
      const effSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(55_000)]) : AbortSignal.timeout(55_000)
      const res = await postBoardActionFn(bridgeOptions, {
        pathname: '/api/open/reminders-auth',
        payload: {},
        signal: effSignal
      })
      const body = res?.json || {}
      return {
        ok: Boolean(body.ok && res.statusCode >= 200 && res.statusCode < 300),
        statusCode: res?.statusCode || 500,
        authStatus: body.authStatus ?? null,
        pending: Boolean(body.pending),
        sampleReminderSync: body.sampleReminderSync || null,
        message: body.message || null,
        error: body.ok ? null : body.error || '触发 Mac 提醒事项授权失败'
      }
    } catch (err) {
      return {
        ok: false,
        code: err?.code || 'auth_failed',
        error: err?.message || '触发 Mac 提醒事项授权失败'
      }
    }
  }

  async function handleRemindersOpenSettings(input, { signal } = {}) {
    if (input !== null && input !== undefined) {
      try {
        assertAllowedKeys(input, [], 'reminders.openSettings')
      } catch {
        return { ok: false, code: 'invalid_params', error: '不接受额外参数' }
      }
    }
    try {
      const effSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000)
      const res = await postBoardActionFn(bridgeOptions, {
        pathname: '/api/open/reminders-settings',
        payload: {},
        signal: effSignal
      })
      const body = res?.json || {}
      return {
        ok: Boolean(body.ok && res.statusCode >= 200 && res.statusCode < 300),
        statusCode: res?.statusCode || 500,
        message: body.message || null,
        error: body.ok ? null : body.error || '打开系统设置失败'
      }
    } catch (err) {
      return {
        ok: false,
        code: err?.code || 'open_failed',
        error: err?.message || '打开系统设置失败'
      }
    }
  }

  function toStrictJsonValue(value) {
    if (value === undefined) return null
    return JSON.parse(JSON.stringify(value))
  }

  const rawHandlers = {
    'board.read': handleBoardRead,
    'board.bootstrap': handleBoardBootstrap,
    'health.capabilities': handleCapabilities,
    'session.open': handleSessionOpen,
    'macHome.preview': handleMacHomePreview,
    'macHome.send': handleMacHomeSend,
    'macHome.readback': handleMacHomeReadback,
    'macHome.open': handleMacHomeOpen,
    'task.create': handleTaskCreate,
    'task.location.open': handleTaskLocationOpen,
    'task.glance.save': handleTaskGlanceSave,
    'task.update.preview': handleTaskUpdatePreview,
    'task.update.apply': handleTaskUpdateApply,
    'task.update.retrySide': handleTaskRetrySide,
    'task.update.rollback': handleTaskRollback,
    'task.update.undo': handleTaskUndo,
    'ops.receipt.dismiss': handleOpsReceiptDismiss,
    'reminders.requestAuth': handleRemindersRequestAuth,
    'reminders.openSettings': handleRemindersOpenSettings
  }

  const handlers = Object.fromEntries(
    Object.entries(rawHandlers).map(([name, fn]) => [
      name,
      async (input, ctx) => toStrictJsonValue(await fn(input, ctx))
    ])
  )

  return {
    handlers,
    journal,
    getSnapshotState: () => currentSnapshot
  }
}

let activeDisposables = []

export default function activate(orca) {
  activeDisposables = []
  const runtime = createWorkerRuntime({ orca, bootstrapOptions: { enabled: true } })
  for (const [name, fn] of Object.entries(runtime.handlers)) {
    const d = orca.panels.handle(name, fn)
    if (d && typeof d.dispose === 'function') activeDisposables.push(d)
  }
}

export function deactivate() {
  for (const d of activeDisposables) {
    try {
      d.dispose()
    } catch {
      // ignore dispose errors on teardown
    }
  }
  activeDisposables = []
}
