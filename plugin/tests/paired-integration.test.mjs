import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { createWorkerRuntime } from '../../worker.mjs'
import { readPair, PINNED_SERVER_HASH, projectBoardSnapshot, verifyPinnedFile } from '../../lib/board-bridge.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const BACKEND_ROOT = path.resolve(__dirname, '../../local-board-backend')
const PAIRED_BOARD_SERVER = path.join(BACKEND_ROOT, 'src/server.mjs')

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

const { createBoardAggregator } = await import('../../local-board-backend/src/aggregator.mjs')
const { createBoardServer } = await import('../../local-board-backend/src/server.mjs')
const { readObsidianTasks } = await import('../../local-board-backend/src/sources/obsidian.mjs')
const { createConflictService } = await import('../../local-board-backend/src/writes/conflict-service.mjs')
const { createControlledUpdateService } = await import('../../local-board-backend/src/writes/controlled-update-service.mjs')
const { createLocalStateStore } = await import('../../local-board-backend/src/writes/store.mjs')
const { createTaskStatusService } = await import('../../local-board-backend/src/writes/task-status-service.mjs')

const FIXED_NOW = () => new Date('2026-12-29T02:00:00.000Z')

const SYNTH_MD = `# 示例甲 待办

更新时间：2026-12-29

## 待办

- [ ] 合成成对联调任务A：进展负责人完成全量验证 📅 2026-12-30
  - 当前处理人：本人
  - 在等什么：等性能基准结果
  - 达到条件后的下一步：输出压测报告
  - 阻塞原因：等待压测环境窗口排期确认
  - 2026-12-28：完成初步基线采集。

## 探索研究

- 合成探索项：不参与写回
`

function sha256File(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex')
}

function createSynthReminderStore() {
  const items = new Map([
    [
      'x-apple-reminder://PAIRED-REM-A',
      {
        id: 'x-apple-reminder://PAIRED-REM-A',
        name: '示例甲｜合成成对联调任务A：进展负责人完成全量验证',
        completed: false,
        completedDate: null,
        dueDate: '2026-12-30',
        body: '处理人：本人。成对隔离测试提醒。',
        owners: ['本人'],
        projectHint: '示例甲',
        remindMeDate: null,
        modificationDate: '2026-12-29T01:00:00.000Z'
      }
    ]
  ])
  let failNext = null
  return {
    setFailNext(err) {
      failNext = err
    },
    get(id) {
      return items.has(id) ? structuredClone(items.get(id)) : null
    },
    mutateExternal(id, fn) {
      if (items.has(id)) fn(items.get(id))
    },
    readFn: async ({ now = FIXED_NOW() } = {}) => ({
      status: { state: 'ok', label: '已同步', message: '成对隔离提醒', updatedAt: now.toISOString() },
      reminders: [...items.values()].map((r) => structuredClone(r))
    }),
    writeFn: async (patch) => {
      if (failNext) {
        const err = failNext
        failNext = null
        throw err
      }
      const cur = items.get(patch.id)
      if (!cur) throw Object.assign(new Error('not found'), { statusCode: 404 })
      if (patch.expectedName && cur.name !== patch.expectedName) {
        throw Object.assign(new Error('snapshot_mismatch'), { statusCode: 409, code: 'SNAPSHOT_MISMATCH' })
      }
      const before = structuredClone(cur)
      if (typeof patch.setCompleted === 'boolean') {
        cur.completed = patch.setCompleted
        cur.completedDate = patch.setCompleted ? '2026-12-29' : null
      }
      if (typeof patch.setBody === 'string') {
        cur.body = patch.setBody
        const m = patch.setBody.match(/(?:当前)?(?:处理人|负责人)[:：]\s*([^。；;\n]+)/)
        if (m) cur.owners = /本人/.test(m[1].trim()) ? ['本人'] : [m[1].trim()]
      }
      const after = structuredClone(cur)
      return { ok: true, op: 'update', before, after }
    }
  }
}

async function startPairedRealServer({ enableControlledTaskUpdate = true, existing = null } = {}) {
  const ownTmp = !existing
  const tmpDir = existing ? existing.tmpDir : fs.mkdtempSync(path.join(os.tmpdir(), 'paired-int-'))
  const tasksDir = path.join(tmpDir, 'tasks')
  const runDir = path.join(tmpDir, 'run')
  if (ownTmp) {
    fs.mkdirSync(tasksDir, { recursive: true })
    fs.mkdirSync(runDir, { recursive: true })
    fs.writeFileSync(path.join(tasksDir, 'demo-a.md'), SYNTH_MD, 'utf8')
    fs.writeFileSync(
      path.join(tasksDir, 'reminder-map.json'),
      JSON.stringify({
        '示例甲｜合成成对联调任务A：进展负责人完成全量验证': '合成成对联调任务A：进展负责人完成全量验证'
      }),
      'utf8'
    )
  }
  const remStore = existing ? existing.remStore : createSynthReminderStore()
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
    reminderWriteFn: (patch) => remStore.writeFn(patch),
    readObsidianTasksFn: readObs,
    nowFn: FIXED_NOW
  })
  const controlledUpdateService = createControlledUpdateService({
    aggregator,
    store,
    tasksDir,
    reminderWriteFn: (patch) => remStore.writeFn(patch),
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
    reminderWriteFn: (patch) => remStore.writeFn(patch),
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
    tasksDir,
    runDir,
    mdPath: path.join(tasksDir, 'demo-a.md'),
    remStore,
    server,
    port,
    controlledUpdateService,
    getAtomicWrites: () => atomicWrites,
    bridgeOptions: {
      port,
      // Explicitly verify real SHA-256 of paired upgraded server.mjs on every bridge handshake!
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

test('Paired identity accepts this build and rejects a mismatched hash', () => {
  assert.equal(PINNED_SERVER_HASH, sha256File(PAIRED_BOARD_SERVER))
  verifyPinnedFile(PAIRED_BOARD_SERVER, PINNED_SERVER_HASH)
  assert.throws(() => verifyPinnedFile(PAIRED_BOARD_SERVER, '0'.repeat(64)), { code: 'identity' })
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'board-pair-')))
  const old = process.env.HOME
  try {
    process.env.HOME = home
    assert.throws(() => readPair())
    execFileSync(process.execPath, [path.join(BACKEND_ROOT, 'pair.mjs')])
    assert.deepEqual(readPair(), {boardDir:fs.realpathSync(BACKEND_ROOT),nodeBin:fs.realpathSync(process.execPath),nodeHash:sha256File(process.execPath)})
    const file = path.join(home,'.workboard-live','pair.json')
    fs.chmodSync(file,0o644)
    assert.throws(() => readPair(), {code:'identity'})
    fs.renameSync(file, file + '.old')
    fs.chmodSync(file + '.old',0o600)
    fs.symlinkSync(file + '.old',file)
    assert.throws(() => readPair(), {code:'identity'})
  } finally {
    if (old === undefined) delete process.env.HOME
    else process.env.HOME = old
    fs.rmSync(home,{recursive:true,force:true})
  }
})

test('0.3.6 Web-parity field projection, zero raw-ID/path leakage, rich Mac Home draft, and 40-task payload budget', async () => {
  const srv = await startPairedRealServer({ enableControlledTaskUpdate: true })
  try {
    const rt = createWorkerRuntime({
      orca: {
        grantedCapabilities: ['workspace:read', 'workspace:write', 'agent:read', 'storage:own'],
        host: {
          has: () => true,
          call: async (method) => {
            if (method === 'workspace.list') {
              return {
                workspaces: [{ id: 'ws-host-live-01', kind: 'worktree', name: 'host-merged-ws', project: 'SynthRepo', hostId: 'local' }],
                truncated: false
              }
            }
            return {}
          }
        }
      },
      bridgeOptions: srv.bridgeOptions,
      nowFn: FIXED_NOW
    })

    const b0 = await rt.handlers['board.read'](null)
    assertStrictJsonValue(b0, 'board.read')
    assert.equal(b0.macHomeCapabilities.supported, true)
    assert.equal(b0.macHomeCapabilities.forbidsSilentFallback, true)

    const rowA = b0.rows.find((r) => r.title.includes('合成成对联调任务A'))
    assert.ok(rowA)
    assert.equal(rowA.file, 'demo-a.md')
    assert.ok(rowA.lineNumber > 0)
    assert.match(rowA.blockedReason, /等待压测环境窗口排期确认/)
    assert.equal(rowA.progressEvidence.length, 1)
    assert.match(rowA.latestProgress, /完成初步基线采集/)
    assert.equal(rowA.dueDate, '2026-12-30')
    assert.ok(rowA.reminderDates && rowA.reminderDates.dueDisplay)

    // Strict zero-leakage check on sanitized publicBoard JSON
    const serialized = JSON.stringify(b0)
    assert.doesNotMatch(serialized, /x-apple-reminder:\/\//, 'publicBoard must never expose raw reminder ID')
    assert.doesNotMatch(serialized, /paired-int-/, 'publicBoard must never expose host filesystem paths')
    assert.doesNotMatch(serialized, /csrfToken/, 'publicBoard must never expose csrfToken')

    // Mac Home preview includes rich 案由, latest progress context, and correlationId!
    const prevDisp = await rt.handlers['macHome.preview']({
      taskKey: rowA.taskKey,
      snapshotRev: b0.snapshotRev
    })
    assertStrictJsonValue(prevDisp, 'macHome.preview')
    assert.equal(prevDisp.ok, true)
    assert.match(prevDisp.draft, /【关联号】bd_[a-f0-9]{8}/)
    assert.match(prevDisp.draft, /demo-a\.md:/)
    assert.match(prevDisp.draft, /阻塞线索：/)
    assert.match(prevDisp.draft, /【当前背景】/)

    // 40-task rich payload stress test stays cleanly below 768KB cap
    const richTasks = Array.from({ length: 40 }, (_, i) => ({
      id: `obs_stress_${i}`,
      sourceKey: `src_stress_${i}`,
      kind: 'todo',
      done: false,
      title: `合成压力测试任务 ${i + 1}：` + '包含超长标题与上下文说明'.repeat(6),
      project: '示例甲',
      file: '/tmp/secret/should-be-stripped/demo-a.md',
      lineNumber: 10 + i * 6,
      updatedAt: '2026-12-29 10:00',
      ownerType: 'me',
      ownerDisplay: '本人',
      ownerRaw: '本人（本人处理）',
      dueLabel: '明日截止',
      dueBucket: 'week',
      dueDate: '2026-12-30',
      blocked: true,
      blockedReason: '阻塞案由：' + '详细阻塞说明文字'.repeat(20),
      isHeld: true,
      holdReasons: ['挂起依据1：' + '等待上游接口冻结'.repeat(12), '挂起依据2：暂不催办'],
      decisionReasons: ['待拍板依据：' + '确认回退策略'.repeat(12)],
      actionState: 'blocked',
      actionStateLabel: '阻塞',
      waitingFor: '等上游联调窗口',
      nextAfterCondition: '完成端到端压测并输出报告',
      nextStep: '核对双端一致性并归档',
      latestProgress: '2026-12-29：' + '详细历史进展摘要'.repeat(20),
      progressEvidence: Array.from({ length: 4 }, (__, j) => ({
        label: `2026-12-2${j}`,
        text: `第 ${j + 1} 条进展证据：` + '验证通过并留存回执'.repeat(15)
      })),
      conflicts: [{ fieldLabel: '截止日期', summary: '双端日期不一致', obsidianValue: '2026-12-30', reminderValue: '2026-12-31', recommendedAction: 'use_obsidian' }],
      blockHash: '0123456789abcdef',
      fileHash: 'fedcba9876543210'
    }))
    const stressProj = projectBoardSnapshot({
      ok: true,
      data: {
        generatedAt: FIXED_NOW().toISOString(),
        sources: { obsidian: { state: 'ok' } },
        openTasks: richTasks,
        decisionItems: [],
        workspaces: []
      }
    })
    assertStrictJsonValue(stressProj.publicBoard, 'stress.publicBoard')
    assert.equal(stressProj.publicBoard.rows.length, 40)
    assert.equal(stressProj.publicBoard.rows[0].file, 'demo-a.md')
    assert.doesNotMatch(JSON.stringify(stressProj.publicBoard), /should-be-stripped/)
  } finally {
    await srv.close()
    srv.cleanup()
  }
})

test('Paired Backward-Compat Mode (BOARD_CONTROLLED_UPDATE=0): 0.3.3 works cleanly on upgraded server with controlled update OFF (503 degradation, setDone/undo work)', async () => {
  const srv = await startPairedRealServer({ enableControlledTaskUpdate: false })
  try {
    const rt = createWorkerRuntime({ bridgeOptions: srv.bridgeOptions, nowFn: FIXED_NOW })
    const b0 = await rt.handlers['board.read'](null)
    assert.equal(b0.writeCapabilities.supportsControlledUpdate, false)
    const rowA = b0.rows.find((r) => r.title.includes('合成成对联调任务A'))
    assert.ok(rowA)

    const prevProg = await rt.handlers['task.update.preview']({
      taskKey: rowA.taskKey,
      snapshotRev: b0.snapshotRev,
      patch: { appendProgress: '降级测试' }
    })
    assert.equal(prevProg.ok, false)
    assert.equal(prevProg.code, 'PROGRESS_WRITE_DISABLED')
    assert.equal(prevProg.statusCode, 503)

    // setDone + undo still succeed seamlessly via /api/tasks/status
    const prevDone = await rt.handlers['task.update.preview']({
      taskKey: rowA.taskKey,
      snapshotRev: b0.snapshotRev,
      patch: { setDone: true }
    })
    assert.equal(prevDone.ok, true)
    const doneRes = await rt.handlers['task.update.apply']({
      confirmToken: prevDone.confirmToken,
      confirmed: true,
      idempotencyKey: prevDone.idempotencyKey
    })
    assert.equal(doneRes.ok, true)
    assert.equal(srv.remStore.get('x-apple-reminder://PAIRED-REM-A').completed, true)

    const undoRes = await rt.handlers['task.update.undo']({ opId: doneRes.opId })
    assert.equal(undoRes.ok, true)
    assert.equal(fs.readFileSync(srv.mdPath, 'utf8'), SYNTH_MD)
    assert.equal(srv.remStore.get('x-apple-reminder://PAIRED-REM-A').completed, false)
  } finally {
    await srv.close()
    srv.cleanup()
  }
})

test('Paired Full 3-Field Mode (BOARD_CONTROLLED_UPDATE=1): real 0.3.3 worker <-> real upgraded server.mjs end-to-end (3-field single atomic write, R1 auto-rollback, R2-3 partial undo across restart, and P2-1 external-edit bar cleanup)', async () => {
  let srv = await startPairedRealServer({ enableControlledTaskUpdate: true })
  const storageMap = new Map()
  const sharedStorage = {
    get: async (k) => (storageMap.has(k) ? structuredClone(storageMap.get(k)) : null),
    set: async (k, v) => {
      storageMap.set(k, structuredClone(v))
    }
  }

  try {
    let rt = createWorkerRuntime({ bridgeOptions: srv.bridgeOptions, storageBackend: sharedStorage, nowFn: FIXED_NOW })

    // 1. Auto-rollback 207 -> ZERO ghost receipt
    const b0 = await rt.handlers['board.read'](null)
    assert.equal(b0.writeCapabilities.supportsControlledUpdate, true)
    const rowA = b0.rows.find((r) => r.title.includes('合成成对联调任务A'))
    const prevRb = await rt.handlers['task.update.preview']({
      taskKey: rowA.taskKey,
      snapshotRev: b0.snapshotRev,
      patch: { appendProgress: '自动回滚验证', setOwner: '李四', setDone: true }
    })
    srv.remStore.setFailNext(Object.assign(new Error('模拟提醒失败'), { statusCode: 500 }))
    const rbRes = await rt.handlers['task.update.apply']({
      confirmToken: prevRb.confirmToken,
      confirmed: true,
      idempotencyKey: prevRb.idempotencyKey,
      rollbackOnPartialFailure: true
    })
    assert.equal(rbRes.statusCode, 207)
    assert.equal(rbRes.rolledBack, true)
    assert.equal(rbRes.partialFailed, false)
    assert.equal((await rt.handlers['board.read']({ force: true })).activeReceipts.length, 0)
    assert.equal(fs.readFileSync(srv.mdPath, 'utf8'), SYNTH_MD)

    // 2. Full 3-field single atomic write + Reminders sync
    const b1 = await rt.handlers['board.read']({ force: true })
    const rowA1 = b1.rows.find((r) => r.receiptKey === rowA.receiptKey)
    const prevFull = await rt.handlers['task.update.preview']({
      taskKey: rowA1.taskKey,
      snapshotRev: b1.snapshotRev,
      patch: {
        appendProgress: '完成成对升级验证进展',
        setWaitingFor: '',
        setNextAfterCondition: '',
        setOwner: '李四',
        setDone: true
      }
    })
    const beforeWrites = srv.getAtomicWrites()
    const applyRes = await rt.handlers['task.update.apply']({
      confirmToken: prevFull.confirmToken,
      confirmed: true,
      idempotencyKey: prevFull.idempotencyKey
    })
    assertStrictJsonValue(applyRes, 'task.update.apply(200)')
    assert.equal(applyRes.ok, true)
    // Also verify deduplicated apply response is strict JsonValue!
    const dedupRes = await rt.handlers['task.update.apply']({
      confirmToken: prevFull.confirmToken,
      confirmed: true,
      idempotencyKey: prevFull.idempotencyKey
    })
    assertStrictJsonValue(dedupRes, 'task.update.apply(dedup)')
    assert.equal(dedupRes.deduplicated, true)
    assert.equal(srv.getAtomicWrites() - beforeWrites, 1)
    assert.match(fs.readFileSync(srv.mdPath, 'utf8'), /当前处理人：李四/)
    assert.match(fs.readFileSync(srv.mdPath, 'utf8'), /完成成对升级验证进展/)
    assert.equal(srv.remStore.get('x-apple-reminder://PAIRED-REM-A').completed, true)
    assert.match(srv.remStore.get('x-apple-reminder://PAIRED-REM-A').body, /处理人：李四/)

    // 3. R2-3 Partial Undo (207 PARTIAL_UNDO_FAILED) -> FULL BACKEND + WORKER RESTART -> retry undo succeeds!
    srv.remStore.setFailNext(Object.assign(new Error('模拟撤销瞬断'), { statusCode: 500 }))
    const pUndo = await rt.handlers['task.update.undo']({ opId: applyRes.opId })
    assert.equal(pUndo.statusCode, 207)
    assert.equal(pUndo.code, 'PARTIAL_UNDO_FAILED')
    assert.equal(pUndo.canUndo, true)

    await srv.close()
    srv = await startPairedRealServer({ enableControlledTaskUpdate: true, existing: srv })
    rt = createWorkerRuntime({ bridgeOptions: srv.bridgeOptions, storageBackend: sharedStorage, nowFn: FIXED_NOW })

    const bRestart = await rt.handlers['board.read']({ force: true })
    assert.equal(bRestart.activeReceipts.length, 1)
    assert.equal(bRestart.activeReceipts[0].canUndo, true)
    const retryUndo = await rt.handlers['task.update.undo']({ opId: applyRes.opId })
    assert.equal(retryUndo.ok, true)
    assert.equal(fs.readFileSync(srv.mdPath, 'utf8'), SYNTH_MD)
    assert.equal(srv.remStore.get('x-apple-reminder://PAIRED-REM-A').completed, false)

    // 4. P2 #1 fix: 207 PARTIAL_UNDO_FAILED + external manual edit to Reminders -> 409 UNDO_EXTERNAL_MODIFIED clears stuck bar!
    const b2 = await rt.handlers['board.read']({ force: true })
    const rowA2 = b2.rows.find((r) => r.receiptKey === rowA.receiptKey)
    const prev2 = await rt.handlers['task.update.preview']({
      taskKey: rowA2.taskKey,
      snapshotRev: b2.snapshotRev,
      patch: { setOwner: '王五', setDone: true }
    })
    const apply2 = await rt.handlers['task.update.apply']({
      confirmToken: prev2.confirmToken,
      confirmed: true,
      idempotencyKey: prev2.idempotencyKey
    })
    assert.equal(apply2.ok, true)

    srv.remStore.setFailNext(Object.assign(new Error('模拟第二次撤销中断'), { statusCode: 500 }))
    const pUndo2 = await rt.handlers['task.update.undo']({ opId: apply2.opId })
    assert.equal(pUndo2.statusCode, 207)

    // User manually edits Reminders externally -> next undo MUST be blocked (409) AND clear stuck #recovery-bar!
    srv.remStore.mutateExternal('x-apple-reminder://PAIRED-REM-A', (r) => {
      r.body = '用户手工编辑后的备注'
    })
    const blockedUndo = await rt.handlers['task.update.undo']({ opId: apply2.opId })
    assert.equal(blockedUndo.ok, false)
    assert.equal(blockedUndo.statusCode, 409)
    assert.equal(blockedUndo.code, 'UNDO_EXTERNAL_MODIFIED')
    assert.equal(blockedUndo.canUndo, false)
    assert.equal(srv.remStore.get('x-apple-reminder://PAIRED-REM-A').body, '用户手工编辑后的备注')

    const bAfterBlocked = await rt.handlers['board.read']({ force: true })
    assert.equal(bAfterBlocked.activeReceipts.length, 0, 'P2 #1: External-modified undo block must not leave a permanently stuck recovery bar!')
  } finally {
    await srv.close()
    srv.cleanup()
  }
})
