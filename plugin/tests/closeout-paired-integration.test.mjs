import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { createWorkerRuntime } from '../../worker.mjs'
import { PINNED_SERVER_HASH, verifyPinnedFile } from '../../lib/board-bridge.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const RELEASE_ROOT = path.resolve(__dirname, '../..')
const BACKEND_ROOT = path.join(RELEASE_ROOT, 'local-board-backend')
const PAIRED_BOARD_SERVER = path.join(BACKEND_ROOT, 'src/server.mjs')

const { createBoardAggregator } = await import('../../local-board-backend/src/aggregator.mjs')
const { createBoardServer } = await import('../../local-board-backend/src/server.mjs')
const { readObsidianTasks } = await import('../../local-board-backend/src/sources/obsidian.mjs')
const { createConflictService } = await import('../../local-board-backend/src/writes/conflict-service.mjs')
const { createControlledUpdateService } = await import('../../local-board-backend/src/writes/controlled-update-service.mjs')
const { createLocalStateStore } = await import('../../local-board-backend/src/writes/store.mjs')
const { createTaskStatusService } = await import('../../local-board-backend/src/writes/task-status-service.mjs')

const FIXED_NOW = () => new Date('2026-12-29T10:30:00.000Z') // 2026-12-29 18:30 Shanghai

function assertStrictJsonValue(value, label = '$') {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return
  if (typeof value === 'number') {
    assert.equal(Number.isFinite(value), true, `Non-finite number at ${label}`)
    return
  }
  if (Array.isArray(value)) {
    value.forEach((v, i) => assertStrictJsonValue(v, `${label}[${i}]`))
    return
  }
  assert.equal(typeof value, 'object', `Non-JSON primitive ${typeof value} at ${label}`)
  for (const [k, v] of Object.entries(value)) {
    assert.notEqual(v, undefined, `Real Orca IPC rejects undefined value at ${label}.${k}`)
    assertStrictJsonValue(v, `${label}.${k}`)
  }
}

const SYNTH_MD = `# 示例甲 待办

更新时间：2026-12-29

## 待办

- [ ] 合成插件关单任务A：模型路由策略确认 📅 2026-12-30
  - 当前处理人：本人
  - 2026-12-28：待线下对齐。

- [ ] 合成插件快速完成任务B：清理临时配置
  - 当前处理人：本人

- [x] 合成昨日完成老任务C：旧版本基线归档 📅 2026-12-24 ✅ 2026-12-25
  - 当前处理人：李四
  - 2026-12-24：已完成评审。

## 探索研究

- 合成探索项：不参与关单
`

function createReminderStore() {
  const items = new Map([
    [
      'x-apple-reminder://PLUG-CLOSE-A',
      {
        id: 'x-apple-reminder://PLUG-CLOSE-A',
        name: '示例甲｜合成插件关单任务A：模型路由策略确认',
        completed: false,
        completedDate: null,
        dueDate: '2026-12-30',
        body: '处理人：本人。插件关单隔离提醒。',
        owners: ['本人']
      }
    ]
  ])
  let failNext = null
  const writes = []
  return {
    writes,
    setFailNext(err) {
      failNext = err
    },
    get(id) {
      return items.has(id) ? structuredClone(items.get(id)) : null
    },
    readFn: async ({ now = FIXED_NOW() } = {}) => ({
      status: { state: 'ok', label: '已同步', message: 'ok', updatedAt: now.toISOString() },
      reminders: [...items.values()].map((r) => structuredClone(r))
    }),
    writeFn: async (patch) => {
      writes.push(structuredClone(patch))
      if (failNext) {
        const err = failNext
        failNext = null
        throw err
      }
      const cur = items.get(patch.id)
      const before = structuredClone(cur)
      if (typeof patch.setCompleted === 'boolean') {
        cur.completed = patch.setCompleted
        cur.completedDate = patch.setCompleted ? '2026-12-29' : null
      }
      if (typeof patch.setBody === 'string') cur.body = patch.setBody
      return { ok: true, op: 'update', before, after: structuredClone(cur) }
    }
  }
}

async function startServer({ enableControlledTaskUpdate = true, existing = null } = {}) {
  const ownTmp = !existing
  const tmpDir = existing ? existing.tmpDir : fs.mkdtempSync(path.join(os.tmpdir(), 'plug-closeout-'))
  const tasksDir = path.join(tmpDir, 'tasks')
  const runDir = path.join(tmpDir, 'run')
  if (ownTmp) {
    fs.mkdirSync(tasksDir, { recursive: true })
    fs.mkdirSync(runDir, { recursive: true })
    fs.writeFileSync(path.join(tasksDir, 'demo-a.md'), SYNTH_MD, 'utf8')
    fs.writeFileSync(
      path.join(tasksDir, 'reminder-map.json'),
      JSON.stringify({ '示例甲｜合成插件关单任务A：模型路由策略确认': '合成插件关单任务A：模型路由策略确认' }),
      'utf8'
    )
  }
  const remStore = existing ? existing.remStore : createReminderStore()
  const store = createLocalStateStore({ runDir })
  let atomicWrites = 0
  const readObs = ({ now = FIXED_NOW() } = {}) =>
    readObsidianTasks({ tasksDir, reminderMapPath: path.join(tasksDir, 'reminder-map.json'), now })

  const aggregator = createBoardAggregator({
    store,
    identityManager: { getIdentitySummary: async () => ({ mode: 'app', appInstalled: true }) },
    readObsidianTasks: readObs,
    readMacReminders: (opts) => remStore.readFn(opts),
    readOrcaLocal: async ({ now = FIXED_NOW() } = {}) => ({
      status: { state: 'ok', label: '已连接', message: 'ok', updatedAt: now.toISOString() },
      agentRecords: [],
      sessions: [],
      worktreeSessions: [],
      workspaces: [],
      macHomeTarget: { available: false, botName: 'mac 助手', hostId: 'local' }
    }),
    readOrcaMini: async ({ now = FIXED_NOW() } = {}) => ({
      status: { state: 'offline', label: '离线', message: 'offline', updatedAt: now.toISOString() },
      agentRecords: [],
      sessions: []
    }),
    readKnowledgeSummary: () => null,
    readKnowledgeDetail: () => ({ status: { state: 'offline' }, counts: {} }),
    readPipelineMirrorSummary: () => null,
    readPipelineMirrorDocument: () => ({ ok: false, statusCode: 404, error: 'disabled' }),
    nowFn: FIXED_NOW
  })
  const taskStatusService = createTaskStatusService({
    aggregator,
    store,
    tasksDir,
    reminderWriteFn: (p) => remStore.writeFn(p),
    readObsidianTasksFn: readObs,
    nowFn: FIXED_NOW
  })
  const controlledUpdateService = createControlledUpdateService({
    aggregator,
    store,
    tasksDir,
    reminderWriteFn: (p) => remStore.writeFn(p),
    enableControlledTaskUpdate,
    nowFn: FIXED_NOW,
    onAtomicWrite: () => {
      atomicWrites++
    }
  })
  const conflictService = createConflictService({
    aggregator,
    store,
    tasksDir,
    reminderWriteFn: (p) => remStore.writeFn(p),
    taskStatusService,
    controlledUpdateService
  })
  const server = createBoardServer({
    port: 0,
    host: '127.0.0.1',
    aggregator,
    taskStatusService,
    controlledUpdateService,
    conflictService,
    enableControlledTaskUpdate
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  return {
    tmpDir,
    mdPath: path.join(tasksDir, 'demo-a.md'),
    remStore,
    server,
    port,
    getAtomicWrites: () => atomicWrites,
    bridgeOptions: {
      port,
      verifyIdentityFn: () => {
        verifyPinnedFile(PAIRED_BOARD_SERVER, PINNED_SERVER_HASH)
        return process.pid
      },
      verifySocketFn: () => {},
      expectedIdentityMode: null
    },
    close: () => new Promise((resolve) => server.close(resolve)),
    cleanup: () => fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

test('0.3.4 Plugin <-> Upgraded Backend full closeout lifecycle: offline closeout + backdate, recentDoneTasks projection, duplicate retry, conflict, partial fail + retry + undo, post-completion backfill, and reopen', async () => {
  const srv = await startServer({ enableControlledTaskUpdate: true })
  const storageMap = new Map()
  const storageBackend = {
    get: async (k) => (storageMap.has(k) ? structuredClone(storageMap.get(k)) : null),
    set: async (k, v) => {
      storageMap.set(k, structuredClone(v))
    }
  }
  try {
    const rt = createWorkerRuntime({ bridgeOptions: srv.bridgeOptions, storageBackend, nowFn: FIXED_NOW })

    const b0 = await rt.handlers['board.read'](null)
    assert.equal(b0.writeCapabilities.supportsCloseoutBackfill, true)
    // Verify recentDoneTasks IS projected into Orca right-sidebar rows!
    const oldDoneRow = b0.rows.find((r) => r.title.includes('合成昨日完成老任务C'))
    assert.ok(oldDoneRow, '0.3.4 plugin MUST project recentDoneTasks for historical review & backfill')
    assert.equal(oldDoneRow.done, true)
    assert.equal(oldDoneRow.doneDate, '2026-12-25')
    assert.equal(oldDoneRow.latestCloseout, null)

    // 1. Post-completion backfill on old done task C (zero reminder writes)
    const prevBf = await rt.handlers['task.update.preview']({
      taskKey: oldDoneRow.taskKey,
      snapshotRev: b0.snapshotRev,
      patch: {
        closeoutBackfill: {
          mode: 'backfill',
          source: 'offline',
          context: '王经理',
          note: '补记上周四线下确认旧基线归档完成。'
        }
      }
    })
    assert.equal(prevBf.ok, true)
    assert.match(prevBf.reminderPlan, /不改动 Mac 提醒/)

    const remWritesBefore = srv.remStore.writes.length
    const applyBf = await rt.handlers['task.update.apply']({
      confirmToken: prevBf.confirmToken,
      confirmed: true,
      idempotencyKey: prevBf.idempotencyKey
    })
    assertStrictJsonValue(applyBf, 'backfill.apply')
    assert.equal(applyBf.ok, true)
    assert.equal(srv.remStore.writes.length, remWritesBefore)
    assert.match(fs.readFileSync(srv.mdPath, 'utf8'), /2026-12-29 18:30：完成补录（线下沟通｜王经理）：补记上周四线下确认旧基线归档完成。/)

    // 2. Backdated offline closeout on task A + reminder partial failure -> retrySide -> duplicate idempotency -> undo
    const b1 = await rt.handlers['board.read']({ force: true })
    const rowA = b1.rows.find((r) => r.title.includes('合成插件关单任务A'))
    const prevA = await rt.handlers['task.update.preview']({
      taskKey: rowA.taskKey,
      snapshotRev: b1.snapshotRev,
      patch: {
        setDone: true,
        closeoutBackfill: {
          mode: 'close',
          source: 'offline',
          context: '张三',
          note: '当面确认路由策略已切全量。',
          actualDoneDate: '2026-12-26'
        }
      }
    })
    assert.equal(prevA.ok, true)

    srv.remStore.setFailNext(Object.assign(new Error('模拟提醒暂不可达'), { statusCode: 500 }))
    const partialA = await rt.handlers['task.update.apply']({
      confirmToken: prevA.confirmToken,
      confirmed: true,
      idempotencyKey: prevA.idempotencyKey
    })
    assertStrictJsonValue(partialA, 'closeout.partial')
    assert.equal(partialA.statusCode, 207)
    assert.equal(partialA.partialFailed, true)
    assert.ok(partialA.retrySide)
    assert.match(fs.readFileSync(srv.mdPath, 'utf8'), /^- \[x\] 合成插件关单任务A.*✅ 2026-12-26$/m)
    assert.match(fs.readFileSync(srv.mdPath, 'utf8'), /2026-12-29 18:30：关单记录（线下沟通｜张三；实际完成 2026-12-26）：当面确认路由策略已切全量。/)

    // Replay with SAME idempotencyKey -> deduplicated!
    const dupA = await rt.handlers['task.update.apply']({
      confirmToken: prevA.confirmToken,
      confirmed: true,
      idempotencyKey: prevA.idempotencyKey
    })
    assert.equal(dupA.deduplicated, true)
    assert.equal(fs.readFileSync(srv.mdPath, 'utf8').match(/当面确认路由策略已切全量/g).length, 1)

    // Retry Reminders side only
    const retryA = await rt.handlers['task.update.retrySide']({ opId: partialA.opId, onlySide: 'reminders' })
    assert.equal(retryA.ok, true)
    assert.equal(srv.remStore.get('x-apple-reminder://PLUG-CLOSE-A').completed, true)
    assert.equal(fs.readFileSync(srv.mdPath, 'utf8').match(/当面确认路由策略已切全量/g).length, 1)

    // Reopen task A -> preserves historical closeout note!
    const b2 = await rt.handlers['board.read']({ force: true })
    const doneRowA = b2.rows.find((r) => r.receiptKey === rowA.receiptKey)
    assert.equal(doneRowA.done, true)
    assert.equal(doneRowA.doneDate, '2026-12-26')
    assert.equal(doneRowA.latestCloseout.sourceLabel, '线下沟通')
    const prevReopen = await rt.handlers['task.update.preview']({
      taskKey: doneRowA.taskKey,
      snapshotRev: b2.snapshotRev,
      patch: { setDone: false }
    })
    const reopenRes = await rt.handlers['task.update.apply']({
      confirmToken: prevReopen.confirmToken,
      confirmed: true,
      idempotencyKey: prevReopen.idempotencyKey
    })
    assertStrictJsonValue(reopenRes, 'reopen.apply')
    assert.equal(reopenRes.ok, true)
    assert.match(fs.readFileSync(srv.mdPath, 'utf8'), /^- \[ \] 合成插件关单任务A：模型路由策略确认 📅 2026-12-30$/m)
    assert.match(fs.readFileSync(srv.mdPath, 'utf8'), /当面确认路由策略已切全量/, 'Reopen MUST keep historical closeout note')
    assert.equal(srv.remStore.get('x-apple-reminder://PLUG-CLOSE-A').completed, false)

    // 3. Stale snapshot / external edit conflict (body line edit -> 409 SNAPSHOT_MISMATCH, preserves external edit)
    const b3 = await rt.handlers['board.read']({ force: true })
    const rowB = b3.rows.find((r) => r.title.includes('合成插件快速完成任务B'))
    const prevB = await rt.handlers['task.update.preview']({
      taskKey: rowB.taskKey,
      snapshotRev: b3.snapshotRev,
      patch: { setDone: true, closeoutBackfill: { mode: 'close', source: 'self_check', note: '自检通过' } }
    })
    fs.writeFileSync(
      srv.mdPath,
      fs.readFileSync(srv.mdPath, 'utf8').replace('- 当前处理人：本人', '- 当前处理人：本人\n  - 2026-12-29：外部并发补充一行'),
      'utf8'
    )
    const conflictB = await rt.handlers['task.update.apply']({
      confirmToken: prevB.confirmToken,
      confirmed: true,
      idempotencyKey: prevB.idempotencyKey
    })
    assert.equal(conflictB.ok, false)
    assert.equal(conflictB.statusCode, 409)
    assert.equal(conflictB.code, 'SNAPSHOT_MISMATCH')
    assert.match(fs.readFileSync(srv.mdPath, 'utf8'), /外部并发补充一行/, 'External edit preserved')
  } finally {
    await srv.close()
    srv.cleanup()
  }
})

test('0.3.4 Plugin degrades honestly (503 CLOSEOUT_BACKFILL_DISABLED) when BOARD_CONTROLLED_UPDATE=0 while quick setDone still works', async () => {
  const srv = await startServer({ enableControlledTaskUpdate: false })
  try {
    const rt = createWorkerRuntime({ bridgeOptions: srv.bridgeOptions, nowFn: FIXED_NOW })
    const b0 = await rt.handlers['board.read'](null)
    assert.equal(b0.writeCapabilities.supportsCloseoutBackfill, false)
    const rowB = b0.rows.find((r) => r.title.includes('合成插件快速完成任务B'))

    const prevDisabled = await rt.handlers['task.update.preview']({
      taskKey: rowB.taskKey,
      snapshotRev: b0.snapshotRev,
      patch: { setDone: true, closeoutBackfill: { mode: 'close', note: '降级测试' } }
    })
    assert.equal(prevDisabled.ok, false)
    assert.equal(prevDisabled.statusCode, 503)
    assert.equal(prevDisabled.code, 'CLOSEOUT_BACKFILL_DISABLED')

    const prevQuick = await rt.handlers['task.update.preview']({
      taskKey: rowB.taskKey,
      snapshotRev: b0.snapshotRev,
      patch: { setDone: true }
    })
    assert.equal(prevQuick.ok, true)
    const applyQuick = await rt.handlers['task.update.apply']({
      confirmToken: prevQuick.confirmToken,
      confirmed: true,
      idempotencyKey: prevQuick.idempotencyKey
    })
    assert.equal(applyQuick.ok, true)
  } finally {
    await srv.close()
    srv.cleanup()
  }
})
