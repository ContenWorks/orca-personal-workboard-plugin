import { SCHEMA_VERSION, generateOpaqueId, makeCodedError } from './protocol.mjs'

const DISPATCH_STORAGE_KEY = 'workboard.dispatches.v2'
const LEGACY_DISPATCH_KEY = 'workboard.dispatches.v1'
const WRITE_OPS_STORAGE_KEY = 'workboard.writeOps.v2'
const LEGACY_WRITE_OPS_KEY = 'workboard.writeOps.v1'
const MAX_DISPATCHES = 80
const MAX_WRITE_OPS = 80

function isPermissionError(err) {
  const code = String(err?.code || '')
  return code === 'capability_denied' || code === 'consent_required' || code === 'not_permitted'
}

function normalizeReadback(raw) {
  if (!raw || typeof raw !== 'object') return null
  const out = {
    verifiedAt:
      typeof raw.verifiedAt === 'string'
        ? raw.verifiedAt
        : typeof raw.readAt === 'string'
          ? raw.readAt
          : new Date().toISOString(),
    targetVerified: Boolean(raw.targetVerified),
    botId: typeof raw.botId === 'string' ? raw.botId.slice(0, 80) : null,
    botName: typeof raw.botName === 'string' ? raw.botName.slice(0, 64) : 'mac 助手',
    chatId: typeof raw.chatId === 'string' ? raw.chatId.slice(0, 80) : null,
    liveState: typeof raw.liveState === 'string' ? raw.liveState.slice(0, 40) : 'unknown',
    correlationMatched: Boolean(raw.correlationMatched),
    deliveryStage: typeof raw.deliveryStage === 'string' ? raw.deliveryStage.slice(0, 48) : 'unknown',
    warning: typeof raw.warning === 'string' ? raw.warning.slice(0, 180) : null
  }
  return out
}

function normalizeDispatchRecord(raw, nowMs = Date.now()) {
  if (!raw || typeof raw !== 'object' || typeof raw.dispatchId !== 'string' || !raw.dispatchId) {
    return null
  }
  const state = typeof raw.state === 'string' ? raw.state : 'unknown_receipt'
  const createdAt = typeof raw.createdAt === 'string' ? raw.createdAt : new Date(nowMs).toISOString()
  const updatedAt = typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date(nowMs).toISOString()

  // Strict privacy invariant: NEVER persist draft/prompt body in storage:own!
  // Only store correlationId, draftSha256, draftLength, target identifiers, and sanitized receipt/readback.
  return {
    schemaVersion: SCHEMA_VERSION,
    dispatchId: raw.dispatchId,
    idempotencyKey: typeof raw.idempotencyKey === 'string' ? raw.idempotencyKey : raw.dispatchId,
    kind: raw.kind === 'mac_home' ? 'mac_home' : 'legacy',
    sourceKey: typeof raw.sourceKey === 'string' ? raw.sourceKey : '',
    receiptKey: typeof raw.receiptKey === 'string' ? raw.receiptKey : '',
    taskId: typeof raw.taskId === 'string' ? raw.taskId : '',
    taskTitle: typeof raw.taskTitle === 'string' ? raw.taskTitle.slice(0, 120) : '',
    project: typeof raw.project === 'string' ? raw.project.slice(0, 80) : '',
    correlationId: typeof raw.correlationId === 'string' ? raw.correlationId : '',
    targetBotId: typeof raw.targetBotId === 'string' ? raw.targetBotId.slice(0, 80) : null,
    targetBotName: typeof raw.targetBotName === 'string' ? raw.targetBotName.slice(0, 64) : 'mac 助手',
    targetChatId: typeof raw.targetChatId === 'string' ? raw.targetChatId.slice(0, 80) : null,
    targetAgent: typeof raw.targetAgent === 'string' ? raw.targetAgent.slice(0, 32) : null,
    requestId: typeof raw.requestId === 'string' ? raw.requestId.slice(0, 80) : null,
    turnId: typeof raw.turnId === 'string' ? raw.turnId.slice(0, 80) : null,
    retryRequestId: typeof raw.retryRequestId === 'string' ? raw.retryRequestId.slice(0, 80) : null,
    promptSha256: typeof raw.promptSha256 === 'string' ? raw.promptSha256 : '',
    promptLength: Number.isFinite(raw.promptLength) ? raw.promptLength : 0,
    confirmedPromptText: null,
    state,
    createdAt,
    updatedAt,
    readback: normalizeReadback(raw.readback),
    errorCode: typeof raw.errorCode === 'string' ? raw.errorCode : null,
    errorMessage: typeof raw.errorMessage === 'string' ? raw.errorMessage.slice(0, 220) : null
  }
}

function normalizeWriteOpRecord(raw) {
  if (!raw || typeof raw !== 'object' || typeof raw.opId !== 'string' || !raw.opId) {
    return null
  }
  const alreadyRolledBack = Boolean(raw.rolledBack) || raw.rollbackOutcome === 'restored_and_verified'
  const partialFailed = alreadyRolledBack ? false : Boolean(raw.partialFailed)
  const status = alreadyRolledBack ? 'rolled_back' : typeof raw.status === 'string' ? raw.status : 'failed'
  const isMarkDone = Boolean(raw.isMarkDone)
  const writeConfirmed = Boolean(raw.writeConfirmed === true && status === 'succeeded' && !partialFailed && !alreadyRolledBack)
  const canDismissReceipt = !partialFailed && status === 'succeeded'
  return {
    schemaVersion: SCHEMA_VERSION,
    opId: raw.opId,
    backendOpId: typeof raw.backendOpId === 'string' ? raw.backendOpId : null,
    idempotencyKey: typeof raw.idempotencyKey === 'string' ? raw.idempotencyKey : null,
    actionType: typeof raw.actionType === 'string' ? raw.actionType : 'task_update',
    endpoint: typeof raw.endpoint === 'string' ? raw.endpoint : '/api/tasks/status',
    taskId: typeof raw.taskId === 'string' ? raw.taskId : '',
    sourceKey: typeof raw.sourceKey === 'string' ? raw.sourceKey : '',
    receiptKey: typeof raw.receiptKey === 'string' ? raw.receiptKey : '',
    taskTitle: typeof raw.taskTitle === 'string' ? raw.taskTitle.slice(0, 120) : '',
    project: typeof raw.project === 'string' ? raw.project.slice(0, 80) : '',
    patchSummary: typeof raw.patchSummary === 'string' ? raw.patchSummary.slice(0, 180) : '',
    statusCode: Number.isFinite(raw.statusCode) ? raw.statusCode : null,
    status,
    isMarkDone,
    writeConfirmed,
    receiptAutoDismissAt:
      canDismissReceipt && isMarkDone && writeConfirmed && typeof raw.receiptAutoDismissAt === 'string'
        ? raw.receiptAutoDismissAt
        : null,
    receiptDismissed: canDismissReceipt ? Boolean(raw.receiptDismissed) : false,
    receiptDismissedAt:
      canDismissReceipt && raw.receiptDismissed && typeof raw.receiptDismissedAt === 'string'
        ? raw.receiptDismissedAt
        : null,
    receiptDismissReason:
      canDismissReceipt && raw.receiptDismissed && typeof raw.receiptDismissReason === 'string'
        ? raw.receiptDismissReason.slice(0, 32)
        : null,
    partialFailed,
    failedSide: partialFailed && typeof raw.failedSide === 'string' ? raw.failedSide : null,
    succeededSide: typeof raw.succeededSide === 'string' ? raw.succeededSide : null,
    retrySidePayload:
      partialFailed && raw.retrySidePayload && typeof raw.retrySidePayload === 'object' ? raw.retrySidePayload : null,
    perSide: raw.perSide && typeof raw.perSide === 'object' ? raw.perSide : null,
    canUndo: alreadyRolledBack ? false : Boolean(raw.canUndo),
    canRollback: alreadyRolledBack ? false : Boolean(raw.canRollback),
    undone: Boolean(raw.undone),
    rolledBack: alreadyRolledBack,
    rollbackOutcome: typeof raw.rollbackOutcome === 'string' ? raw.rollbackOutcome : null,
    message: typeof raw.message === 'string' ? raw.message.slice(0, 240) : '',
    errorCode: alreadyRolledBack ? null : typeof raw.errorCode === 'string' ? raw.errorCode : null,
    errorMessage: alreadyRolledBack ? null : typeof raw.errorMessage === 'string' ? raw.errorMessage.slice(0, 220) : null,
    closeoutRef: typeof raw.closeoutRef === 'string' ? raw.closeoutRef.slice(0, 120) : null,
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : new Date().toISOString(),
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date().toISOString()
  }
}

export function createStorageJournal({ orcaStorage = null, storageBackend = null, nowFn = () => Date.now() } = {}) {
  const memStore = new Map()
  let lastStorageError = null
  const persistenceMode = orcaStorage ? 'orca_storage' : storageBackend ? 'injected_backend' : 'memory_only'

  let dispatchQueue = Promise.resolve()
  let writeOpQueue = Promise.resolve()

  function withDispatchLock(fn) {
    const run = dispatchQueue.then(fn, fn)
    dispatchQueue = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }

  function withWriteOpLock(fn) {
    const run = writeOpQueue.then(fn, fn)
    writeOpQueue = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }

  async function rawGet(key) {
    if (orcaStorage) {
      try {
        const val = await orcaStorage.get(key)
        lastStorageError = null
        return val
      } catch (err) {
        lastStorageError = err
        if (isPermissionError(err)) {
          throw makeCodedError('permission_denied', '插件缺少 storage:own 权限，无法持久读写派发与写回台账', {
            missingCapability: 'storage:own',
            causeCode: err.code
          })
        }
        throw makeCodedError('storage_unavailable', `持久化存储读取失败：${err?.message || err}`, {
          causeCode: err?.code
        })
      }
    }
    if (storageBackend) return storageBackend.get(key)
    return memStore.has(key) ? structuredClone(memStore.get(key)) : null
  }

  async function rawSet(key, value) {
    const jsonSafeValue = JSON.parse(JSON.stringify(value))
    if (orcaStorage) {
      try {
        await orcaStorage.set(key, jsonSafeValue)
        lastStorageError = null
        return
      } catch (err) {
        lastStorageError = err
        if (isPermissionError(err)) {
          throw makeCodedError('permission_denied', '插件缺少 storage:own 权限，已拒绝非持久化写入', {
            missingCapability: 'storage:own',
            causeCode: err.code
          })
        }
        throw makeCodedError('storage_unavailable', `持久化存储写入失败：${err?.message || err}`, {
          causeCode: err?.code
        })
      }
    }
    if (storageBackend) {
      await storageBackend.set(key, jsonSafeValue)
      return
    }
    memStore.set(key, jsonSafeValue)
  }

  function extractMigratedList(v2Raw, v1Raw, listField, normalizeFn, maxItems) {
    const out = []
    let needsPersist = false
    const seen = new Set()
    const pushFrom = (rawList, isLegacy = false) => {
      if (!Array.isArray(rawList)) return
      for (const item of rawList) {
        const norm = normalizeFn(item)
        if (!norm) continue
        const id = norm.dispatchId || norm.opId
        if (seen.has(id)) continue
        seen.add(id)
        if (isLegacy) needsPersist = true
        if (item && typeof item.confirmedPromptText === 'string' && norm.confirmedPromptText === null) {
          needsPersist = true
        }
        if (item && item.partialFailed === true && norm.partialFailed === false && norm.rolledBack === true) {
          needsPersist = true
        }
        out.push(norm)
      }
    }
    if (v2Raw && typeof v2Raw === 'object') {
      pushFrom(v2Raw[listField], false)
    } else if (Array.isArray(v2Raw)) {
      pushFrom(v2Raw, true)
    }
    if (v1Raw) {
      pushFrom(Array.isArray(v1Raw) ? v1Raw : v1Raw[listField], true)
    }
    return { items: out.slice(0, maxItems), needsPersist }
  }

  async function loadDispatchesUnlocked() {
    const nowMs = nowFn()
    const v2 = await rawGet(DISPATCH_STORAGE_KEY)
    const v1 = v2 ? null : await rawGet(LEGACY_DISPATCH_KEY)
    const { items, needsPersist } = extractMigratedList(
      v2,
      v1,
      'dispatches',
      (r) => normalizeDispatchRecord(r, nowMs),
      MAX_DISPATCHES
    )
    if (needsPersist) {
      await rawSet(DISPATCH_STORAGE_KEY, { schemaVersion: SCHEMA_VERSION, dispatches: items })
    }
    return items
  }

  async function saveDispatchesUnlocked(items) {
    await rawSet(DISPATCH_STORAGE_KEY, {
      schemaVersion: SCHEMA_VERSION,
      dispatches: items.slice(0, MAX_DISPATCHES)
    })
  }

  async function loadWriteOpsUnlocked() {
    const v2 = await rawGet(WRITE_OPS_STORAGE_KEY)
    const v1 = v2 ? null : await rawGet(LEGACY_WRITE_OPS_KEY)
    const { items, needsPersist } = extractMigratedList(
      v2,
      v1,
      'ops',
      normalizeWriteOpRecord,
      MAX_WRITE_OPS
    )
    if (needsPersist) {
      await rawSet(WRITE_OPS_STORAGE_KEY, { schemaVersion: SCHEMA_VERSION, ops: items })
    }
    return items
  }

  async function saveWriteOpsUnlocked(items) {
    await rawSet(WRITE_OPS_STORAGE_KEY, {
      schemaVersion: SCHEMA_VERSION,
      ops: items.slice(0, MAX_WRITE_OPS)
    })
  }

  return {
    getPersistenceInfo() {
      return {
        mode: persistenceMode,
        schemaVersion: SCHEMA_VERSION,
        serializedWrites: true,
        neverPersistsDraftBody: true,
        maxDispatches: MAX_DISPATCHES,
        maxWriteOps: MAX_WRITE_OPS,
        lastErrorCode: lastStorageError?.code || null
      }
    },

    listDispatches(limit = 50) {
      return withDispatchLock(async () => {
        const items = await loadDispatchesUnlocked()
        return items.slice(0, limit)
      })
    },

    getDispatch(dispatchId) {
      return withDispatchLock(async () => {
        const items = await loadDispatchesUnlocked()
        return items.find((d) => d.dispatchId === dispatchId || d.correlationId === dispatchId) || null
      })
    },

    findDispatchByIdempotencyKey(idempotencyKey) {
      if (!idempotencyKey) return Promise.resolve(null)
      return withDispatchLock(async () => {
        const items = await loadDispatchesUnlocked()
        return items.find((d) => d.idempotencyKey === idempotencyKey) || null
      })
    },

    recordDispatch(entry) {
      return withDispatchLock(async () => {
        const items = await loadDispatchesUnlocked()
        const nowMs = nowFn()
        const nowIso = new Date(nowMs).toISOString()
        const norm = normalizeDispatchRecord(
          {
            dispatchId: entry.dispatchId || generateOpaqueId('disp', 6),
            createdAt: nowIso,
            updatedAt: nowIso,
            ...entry
          },
          nowMs
        )
        items.unshift(norm)
        await saveDispatchesUnlocked(items)
        return norm
      })
    },

    updateDispatch(dispatchId, patch) {
      return withDispatchLock(async () => {
        const items = await loadDispatchesUnlocked()
        const idx = items.findIndex((d) => d.dispatchId === dispatchId || d.correlationId === dispatchId)
        if (idx < 0) return null
        const nowMs = nowFn()
        const next = normalizeDispatchRecord(
          {
            ...items[idx],
            ...patch,
            dispatchId: items[idx].dispatchId,
            updatedAt: new Date(nowMs).toISOString()
          },
          nowMs
        )
        items[idx] = next
        await saveDispatchesUnlocked(items)
        return next
      })
    },

    listWriteOps(limit = 50) {
      return withWriteOpLock(async () => {
        const items = await loadWriteOpsUnlocked()
        return items.slice(0, limit)
      })
    },

    getWriteOp(opId) {
      return withWriteOpLock(async () => {
        const items = await loadWriteOpsUnlocked()
        return items.find((o) => o.opId === opId) || null
      })
    },

    findWriteOpByIdempotencyKey(idempotencyKey) {
      if (!idempotencyKey) return Promise.resolve(null)
      return withWriteOpLock(async () => {
        const items = await loadWriteOpsUnlocked()
        return items.find((o) => o.idempotencyKey === idempotencyKey) || null
      })
    },

    recordWriteOp(entry) {
      return withWriteOpLock(async () => {
        const items = await loadWriteOpsUnlocked()
        const nowIso = new Date(nowFn()).toISOString()
        const norm = normalizeWriteOpRecord({
          opId: entry.opId || generateOpaqueId('op', 6),
          createdAt: nowIso,
          updatedAt: nowIso,
          ...entry
        })
        items.unshift(norm)
        await saveWriteOpsUnlocked(items)
        return norm
      })
    },

    updateWriteOp(opId, patch) {
      return withWriteOpLock(async () => {
        const items = await loadWriteOpsUnlocked()
        const idx = items.findIndex((o) => o.opId === opId)
        if (idx < 0) return null
        const next = normalizeWriteOpRecord({
          ...items[idx],
          ...patch,
          opId: items[idx].opId,
          updatedAt: new Date(nowFn()).toISOString()
        })
        items[idx] = next
        await saveWriteOpsUnlocked(items)
        return next
      })
    }
  }
}
