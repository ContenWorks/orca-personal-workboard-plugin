import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { fileURLToPath } from 'node:url'
import {
  PINNED_SERVER_HASH,
  SAMPLE_REMINDER_TITLE,
  SAMPLE_TASK_FILE,
  SAMPLE_TASK_TITLE,
  bootstrapFirstRun,
  syncDeferredSampleReminder
} from '../pair.mjs'
import { createBoardAggregator } from '../src/aggregator.mjs'
import { createBoardServer } from '../src/server.mjs'
import { readObsidianTasks } from '../src/sources/obsidian.mjs'
import { createConflictService } from '../src/writes/conflict-service.mjs'
import { createControlledUpdateService } from '../src/writes/controlled-update-service.mjs'
import { createLocalStateStore } from '../src/writes/store.mjs'
import { createTaskStatusService } from '../src/writes/task-status-service.mjs'
import { readMacReminders, requestMacRemindersAuth } from '../src/sources/reminders.mjs'
import { executeReminderWrite } from '../src/writes/reminders-writer.mjs'

const BACKEND_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function makeTempDir(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))
}

function httpReq(port, reqPath, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: reqPath,
        method,
        headers: {
          Host: `127.0.0.1:${port}`,
          Origin: `http://127.0.0.1:${port}`,
          ...headers
        }
      },
      (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          let json = null
          try {
            json = JSON.parse(text)
          } catch {
            json = null
          }
          resolve({ status: res.statusCode, json, text })
        })
      }
    )
    req.on('error', reject)
    if (body != null) req.write(typeof body === 'string' ? body : JSON.stringify(body))
    req.end()
  })
}

function createMockReminderStore({ authStatus = 3, failNextCreate = false } = {}) {
  const reminders = []
  let nextId = 1
  const state = { authStatus, failNextCreate, createCalls: 0 }
  return {
    state,
    reminders,
    probeAuthFn: async () => ({
      authStatus: state.authStatus,
      authorized: state.authStatus === 3
    }),
    writeReminderFn: async ({ op, setName, setBody, createListIfMissing, idempotent }) => {
      if (op === 'create') {
        state.createCalls++
        if (state.failNextCreate) {
          state.failNextCreate = false
          throw Object.assign(new Error('simulated reminder failure'), { code: 'REMINDERS_WRITE_FAILED' })
        }
        if (state.authStatus !== 3) {
          throw Object.assign(new Error('Mac 提醒事项未授权'), { code: 'permission_denied' })
        }
        const title = setName || ''
        const existing = reminders.find((r) => r.title === title && !r.completed)
        if (existing && idempotent) {
          return { ok: true, alreadyExists: true, after: { id: existing.id, name: existing.title, completed: false } }
        }
        const created = {
          id: `rem_${nextId++}`,
          title,
          notes: setBody || '',
          completed: false,
          createListIfMissing: Boolean(createListIfMissing)
        }
        reminders.push(created)
        return { ok: true, alreadyExists: false, after: { id: created.id, name: created.title, completed: false } }
      }
      return { ok: true, after: {} }
    }
  }
}

test('First-run bootstrap creates verified staged backend, pair.json, ONE eye-catching sample task & ONE Mac Reminder, and stays idempotent across repeats/concurrency/retry', async () => {
  const tmpHome = makeTempDir('wb-first-run-home-')
  const vaultDir = path.join(tmpHome, 'work', 'WorkboardVault')
  const env = { ...process.env, HOME: tmpHome, BOARD_VAULT_DIR: vaultDir }
  const mockRem = createMockReminderStore({ authStatus: 3 })

  try {
    // 1. Clean first run
    const res1 = await bootstrapFirstRun({
      sourceDir: BACKEND_ROOT,
      home: tmpHome,
      env,
      reminderProbeFn: mockRem.probeAuthFn,
      reminderCreateFn: mockRem.writeReminderFn
    })
    assert.equal(res1.ok, true)
    assert.equal(res1.mode, 'clean_first_run_sample')
    assert.equal(res1.sampleCreated, true)
    assert.equal(res1.sampleReminderState, 'created')
    assert.equal(mockRem.reminders.length, 1)
    assert.equal(mockRem.reminders[0].title, SAMPLE_REMINDER_TITLE)
    assert.equal(mockRem.reminders[0].createListIfMissing, true)

    // Verify 1-to-1 reminder-map.json binding between sample task and Mac Reminder
    const remMap = JSON.parse(fs.readFileSync(path.join(vaultDir, 'tasks', 'reminder-map.json'), 'utf8'))
    assert.equal(remMap[SAMPLE_REMINDER_TITLE], SAMPLE_TASK_TITLE)

    const pairPath = path.join(tmpHome, '.workboard-live', 'pair.json')
    const stagedDir = path.join(tmpHome, '.workboard-live', 'backend')
    const pair = JSON.parse(fs.readFileSync(pairPath, 'utf8'))
    assert.equal(pair.boardDir, fs.realpathSync(stagedDir))
    assert.equal((fs.statSync(path.join(tmpHome, '.workboard-live')).mode & 0o777), 0o700)
    assert.equal((fs.statSync(pairPath).mode & 0o777), 0o600)

    const sampleMdPath = path.join(vaultDir, 'tasks', SAMPLE_TASK_FILE)
    const sampleMd = fs.readFileSync(sampleMdPath, 'utf8')
    assert.equal(sampleMd.includes(SAMPLE_TASK_TITLE), true)
    assert.equal((sampleMd.match(/- \[ \] /g) || []).length, 1)

    // 2. Repeated run & concurrent double-open MUST NOT duplicate task or reminder
    const [res2, res3] = await Promise.all([
      bootstrapFirstRun({
        sourceDir: BACKEND_ROOT,
        home: tmpHome,
        env,
        reminderProbeFn: mockRem.probeAuthFn,
        reminderCreateFn: mockRem.writeReminderFn
      }),
      bootstrapFirstRun({
        sourceDir: BACKEND_ROOT,
        home: tmpHome,
        env,
        reminderProbeFn: mockRem.probeAuthFn,
        reminderCreateFn: mockRem.writeReminderFn
      })
    ])
    assert.equal(res2.ok, true)
    assert.equal(res3.ok, true)
    assert.equal(res2.sampleCreated, false)
    assert.equal(res3.sampleCreated, false)
    assert.equal((fs.readFileSync(sampleMdPath, 'utf8').match(/- \[ \] /g) || []).length, 1)
    assert.equal(mockRem.reminders.length, 1)

    // 3. Stale lock recovery + retry after mid-bootstrap failure MUST NOT duplicate sample task
    const retryHome = makeTempDir('wb-first-run-retry-')
    const retryVault = path.join(retryHome, 'work', 'WorkboardVault')
    const retryEnv = { ...process.env, HOME: retryHome, BOARD_VAULT_DIR: retryVault }
    try {
      const mockRetryRem = createMockReminderStore({ authStatus: 3, failNextCreate: true })
      const firstAttempt = await bootstrapFirstRun({
        sourceDir: BACKEND_ROOT,
        home: retryHome,
        env: retryEnv,
        reminderProbeFn: mockRetryRem.probeAuthFn,
        reminderCreateFn: mockRetryRem.writeReminderFn
      })
      assert.equal(firstAttempt.ok, true)
      assert.equal(firstAttempt.sampleCreated, true)
      assert.equal(firstAttempt.sampleReminderState, 'failed')
      assert.equal(mockRetryRem.reminders.length, 0)

      // Write an aged stale lock file to verify automatic stale lock recovery
      const staleLockPath = path.join(retryHome, '.workboard-live', 'bootstrap.lock')
      fs.writeFileSync(staleLockPath, JSON.stringify({ pid: 999999, createdAt: '2020-01-01T00:00:00.000Z' }))
      const oldTime = new Date(Date.now() - 120_000)
      fs.utimesSync(staleLockPath, oldTime, oldTime)

      // Retry after transient failure -> preserves single sample task without duplicating!
      const secondAttempt = await bootstrapFirstRun({
        sourceDir: BACKEND_ROOT,
        home: retryHome,
        env: retryEnv,
        reminderProbeFn: mockRetryRem.probeAuthFn,
        reminderCreateFn: mockRetryRem.writeReminderFn
      })
      assert.equal(secondAttempt.ok, true)
      assert.equal(secondAttempt.sampleCreated, false)
      const mdAfterRetry = fs.readFileSync(path.join(retryVault, 'tasks', SAMPLE_TASK_FILE), 'utf8')
      assert.equal((mdAfterRetry.match(/- \[ \] /g) || []).length, 1)
    } finally {
      fs.rmSync(retryHome, { recursive: true, force: true })
    }
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true })
  }
})

test('Upgrade preserves existing pair.json, directory, tasks & reminders without creating any sample; tampered source fails closed', async () => {
  const tmpHome = makeTempDir('wb-upgrade-home-')
  const customBackend = path.join(tmpHome, 'my-existing-backend')
  const existingVault = path.join(tmpHome, 'work', 'WorkboardVault')
  const env = { ...process.env, HOME: tmpHome, BOARD_VAULT_DIR: existingVault }
  const mockRem = createMockReminderStore({ authStatus: 3 })
  mockRem.reminders.push({ id: 'existing_rem_1', title: '示例乙｜老任务提醒', completed: false })

  try {
    fs.cpSync(BACKEND_ROOT, customBackend, { recursive: true })
    fs.mkdirSync(path.join(existingVault, 'tasks'), { recursive: true })
    const oldMd = '# 示例乙\n\n## 待办\n\n- [ ] 既有用户任务\n  - 当前处理人：本人\n'
    const oldFile = path.join(existingVault, 'tasks', 'demo-b.md')
    fs.writeFileSync(oldFile, oldMd, 'utf8')

    // Pre-existing pair.json pointing to customBackend
    const pairDir = path.join(tmpHome, '.workboard-live')
    fs.mkdirSync(pairDir, { mode: 0o700 })
    const realNode = fs.realpathSync(process.execPath)
    const oldPair = { boardDir: customBackend, nodeBin: realNode, nodeHash: 'a'.repeat(64) }
    fs.writeFileSync(path.join(pairDir, 'pair.json'), JSON.stringify(oldPair), { mode: 0o600 })

    const res = await bootstrapFirstRun({
      sourceDir: BACKEND_ROOT,
      home: tmpHome,
      env,
      reminderProbeFn: mockRem.probeAuthFn,
      reminderCreateFn: mockRem.writeReminderFn
    })
    assert.equal(res.ok, true)
    assert.equal(res.mode, 'existing_pair_preserved')
    assert.equal(res.sampleCreated, false)
    assert.equal(res.sampleReminderState, 'skipped_existing_pair')
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(pairDir, 'pair.json'), 'utf8')), oldPair)
    assert.equal(fs.readFileSync(oldFile, 'utf8'), oldMd)
    assert.equal(fs.existsSync(path.join(existingVault, 'tasks', SAMPLE_TASK_FILE)), false)
    assert.equal(mockRem.reminders.length, 1)
    assert.equal(mockRem.state.createCalls, 0)

    // Tampered sourceDir fails closed without touching pair.json!
    const badHome = makeTempDir('wb-tampered-home-')
    const badSource = path.join(badHome, 'bad-source')
    try {
      fs.cpSync(BACKEND_ROOT, badSource, { recursive: true })
      fs.appendFileSync(path.join(badSource, 'src', 'server.mjs'), '\n// tampered\n')
      await assert.rejects(
        () =>
          bootstrapFirstRun({
            sourceDir: badSource,
            home: badHome,
            env: { ...process.env, HOME: badHome, BOARD_VAULT_DIR: path.join(badHome, 'vault') },
            reminderProbeFn: mockRem.probeAuthFn,
            reminderCreateFn: mockRem.writeReminderFn
          }),
        (err) => err?.code === 'SERVER_HASH_MISMATCH'
      )
      assert.equal(fs.existsSync(path.join(badHome, '.workboard-live', 'pair.json')), false)
    } finally {
      fs.rmSync(badHome, { recursive: true, force: true })
    }
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true })
  }
})

test('Unauthorized Mac Reminders defers sample reminder without blocking first-run board, then syncs ONCE after authorization', async () => {
  const tmpHome = makeTempDir('wb-unauth-home-')
  const vaultDir = path.join(tmpHome, 'work', 'WorkboardVault')
  const env = { ...process.env, HOME: tmpHome, BOARD_VAULT_DIR: vaultDir }
  const mockRem = createMockReminderStore({ authStatus: 2 }) // Denied

  try {
    const res = await bootstrapFirstRun({
      sourceDir: BACKEND_ROOT,
      home: tmpHome,
      env,
      reminderProbeFn: mockRem.probeAuthFn,
      reminderCreateFn: mockRem.writeReminderFn
    })
    assert.equal(res.ok, true)
    assert.equal(res.sampleCreated, true)
    assert.equal(res.sampleReminderState, 'deferred_unauthorized')
    assert.equal(mockRem.reminders.length, 0)
    assert.equal(mockRem.state.createCalls, 0)

    // Still unauthorized -> deferred sync stays pending
    const stillDenied = await syncDeferredSampleReminder({
      home: tmpHome,
      env,
      reminderProbeFn: mockRem.probeAuthFn,
      reminderCreateFn: mockRem.writeReminderFn
    })
    assert.equal(stillDenied.synced, false)
    assert.equal(stillDenied.state || stillDenied.reason, 'deferred_unauthorized')

    // User approves system Reminders authorization -> syncs ONCE!
    mockRem.state.authStatus = 3
    const synced = await syncDeferredSampleReminder({
      home: tmpHome,
      env,
      reminderProbeFn: mockRem.probeAuthFn,
      reminderCreateFn: mockRem.writeReminderFn
    })
    assert.equal(synced.synced, true)
    assert.equal(synced.state, 'created')
    assert.equal(mockRem.reminders.length, 1)
    assert.equal(mockRem.reminders[0].title, SAMPLE_REMINDER_TITLE)

    // Calling again is a strict no-op (never duplicates!)
    const noop = await syncDeferredSampleReminder({
      home: tmpHome,
      env,
      reminderProbeFn: mockRem.probeAuthFn,
      reminderCreateFn: mockRem.writeReminderFn
    })
    assert.equal(noop.synced, false)
    assert.equal(mockRem.reminders.length, 1)
    assert.equal(mockRem.state.createCalls, 1)
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true })
  }
})

test('HTTP POST /api/tasks/create + taskLocation + sample walkthrough (create -> edit -> mark-done -> undo) & idempotency', async () => {
  const tmpVault = makeTempDir('wb-create-vault-')
  const tmpData = makeTempDir('wb-create-data-')
  fs.mkdirSync(path.join(tmpVault, 'tasks'), { recursive: true })
  fs.writeFileSync(
    path.join(tmpVault, 'tasks', 'demo-a.md'),
    `# 示例甲\n\n## 待办\n\n- [ ] ${SAMPLE_TASK_TITLE}\n  - 当前处理人：本人\n`,
    'utf8'
  )

  const mockRem = createMockReminderStore({ authStatus: 3 })
  const tasksDir = path.join(tmpVault, 'tasks')
  const store = createLocalStateStore({ runDir: tmpData })
  const readObs = ({ now = new Date() } = {}) =>
    readObsidianTasks({ tasksDir, reminderMapPath: path.join(tasksDir, 'reminder-map.json'), now })
  const aggregator = createBoardAggregator({
    store,
    identityManager: { getIdentitySummary: async () => ({ mode: 'node', appInstalled: false }) },
    readObsidianTasks: readObs,
    readMacReminders: () => ({
      status: { state: 'ok', label: '已同步', authStatus: 3, canRequestNativeAuth: false, openCount: 0, totalCount: 0 },
      reminders: []
    }),
    readOrcaLocal: async ({ now = new Date() } = {}) => ({
      status: { state: 'ok', label: '已连接', message: 'ok', updatedAt: now.toISOString() },
      agentRecords: [],
      sessions: [],
      worktreeSessions: [],
      workspaces: [],
      macHomeTarget: { available: false, botName: 'mac 助手', hostId: 'local' }
    }),
    readOrcaMini: async ({ now = new Date() } = {}) => ({
      status: { state: 'offline', label: '离线', message: 'offline', updatedAt: now.toISOString() },
      agentRecords: [],
      sessions: []
    }),
    readKnowledgeSummary: () => null,
    readKnowledgeDetail: () => ({ status: { state: 'offline' }, counts: {} }),
    readPipelineMirrorSummary: () => null,
    readPipelineMirrorDocument: () => ({ ok: false, statusCode: 404, error: 'disabled' })
  })
  const taskStatusService = createTaskStatusService({
    aggregator,
    store,
    tasksDir,
    reminderWriteFn: mockRem.writeReminderFn,
    readObsidianTasksFn: readObs
  })
  const controlledUpdateService = createControlledUpdateService({
    aggregator,
    store,
    tasksDir,
    reminderWriteFn: mockRem.writeReminderFn,
    enableControlledTaskUpdate: true
  })
  const conflictService = createConflictService({
    aggregator,
    store,
    tasksDir,
    reminderWriteFn: mockRem.writeReminderFn,
    taskStatusService,
    controlledUpdateService
  })
  const server = createBoardServer({
    port: 0,
    host: '127.0.0.1',
    aggregator,
    actions: {
      openTasksDir: () => ({ ok: true, message: '已在访达打开任务目录' })
    },
    taskStatusService,
    controlledUpdateService,
    conflictService,
    enableControlledTaskUpdate: true
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const srv = {
    port: server.address().port,
    close: () => new Promise((resolve) => server.close(resolve))
  }

  try {
    const health = await httpReq(srv.port, '/api/health')
    assert.equal(health.status, 200)
    assert.equal(health.json.writeCapabilities.supportsTaskCreate, true)

    const b0 = await httpReq(srv.port, '/api/board')
    assert.equal(b0.status, 200)
    const csrf = b0.json.csrfToken
    assert.ok(csrf)
    assert.equal(b0.json.data.taskLocation.tasksDir, path.join(tmpVault, 'tasks'))
    assert.equal(b0.json.data.taskLocation.files.some((f) => f.file === 'demo-a.md'), true)

    const headers = {
      'Content-Type': 'application/json',
      'X-Local-Board-Action': '1',
      'X-Local-Board-Token': csrf
    }

    // 1. Create a new task with optional reminder sync + idempotency key
    const createPayload = {
      title: '演示新建任务：核对上线清单',
      file: 'demo-a.md',
      owner: '本人',
      dueDate: '2026-12-31',
      waitingFor: '等待自验完成',
      nextAfterCondition: '点击完成并测试撤销',
      syncReminder: true,
      idempotencyKey: 'idem_create_demo_1'
    }
    const created = await httpReq(srv.port, '/api/tasks/create', {
      method: 'POST',
      headers,
      body: createPayload
    })
    assert.equal(created.status, 200)
    assert.equal(created.json.ok, true)
    assert.equal(created.json.task.title, '演示新建任务：核对上线清单')
    assert.equal(created.json.reminderSync.ok, true)
    assert.equal(created.json.reminderSync.code, 'created')
    assert.equal(mockRem.reminders.length, 1)

    // Duplicate idempotencyKey MUST NOT create a second task
    const dupCreate = await httpReq(srv.port, '/api/tasks/create', {
      method: 'POST',
      headers,
      body: createPayload
    })
    assert.equal(dupCreate.status, 200)
    assert.equal(dupCreate.json.deduplicated, true)
    const openAfterCreate = created.json.boardData.openTasks
    assert.equal(openAfterCreate.filter((t) => t.title === '演示新建任务：核对上线清单').length, 1)

    // 2. Edit the newly created task
    const newTask = openAfterCreate.find((t) => t.title === '演示新建任务：核对上线清单')
    const edited = await httpReq(srv.port, '/api/tasks/update', {
      method: 'POST',
      headers,
      body: {
        taskId: newTask.id,
        patch: { appendProgress: '已完成本地核对', setWaitingFor: '无阻塞' },
        expectedBlockHash: newTask.blockHash,
        expectedFileHash: newTask.fileHash,
        expectedLinkState: newTask.reminderLinkState,
        idempotencyKey: 'idem_edit_demo_1'
      }
    })
    assert.equal(edited.status, 200)
    assert.equal(edited.json.ok, true)

    // 3. Mark done + immediate reflection + undo
    const editedTask = edited.json.boardData.openTasks.find((t) => t.title === '演示新建任务：核对上线清单')
    const doneRes = await httpReq(srv.port, '/api/tasks/update', {
      method: 'POST',
      headers,
      body: {
        taskId: editedTask.id,
        patch: { setDone: true },
        expectedBlockHash: editedTask.blockHash,
        expectedFileHash: editedTask.fileHash,
        expectedLinkState: editedTask.reminderLinkState,
        idempotencyKey: 'idem_done_demo_1'
      }
    })
    assert.equal(doneRes.status, 200)
    assert.equal(doneRes.json.ok, true)
    assert.equal(doneRes.json.boardData.openTasks.some((t) => t.title === '演示新建任务：核对上线清单'), false)
    assert.equal(doneRes.json.boardData.doneTodayTasks.some((t) => t.title === '演示新建任务：核对上线清单'), true)

    const undoRes = await httpReq(srv.port, '/api/ops/undo', {
      method: 'POST',
      headers,
      body: { opId: doneRes.json.opId }
    })
    assert.equal(undoRes.status, 200)
    assert.equal(undoRes.json.ok, true)

    // 4. Whitelisted open tasks dir endpoint
    const openDir = await httpReq(srv.port, '/api/open/tasks-dir', {
      method: 'POST',
      headers,
      body: {}
    })
    assert.equal(openDir.status, 200)
    assert.equal(openDir.json.ok, true)

    // Sanity check pinned hash constant exported by pair.mjs
    assert.match(PINNED_SERVER_HASH, /^[a-f0-9]{64}$/)
  } finally {
    await srv.close()
    fs.rmSync(tmpVault, { recursive: true, force: true })
    fs.rmSync(tmpData, { recursive: true, force: true })
  }
})

test('R2 Fix 1 (P2-1): Granting Reminders in System Settings (authStatus 2->3) and refreshing /api/board?refresh=1 syncs the single deferred sample reminder once (concurrent safe)', async () => {
  const tmpHome = makeTempDir('wb-r2-sysset-')
  const vaultDir = path.join(tmpHome, 'work', 'WorkboardVault')
  const env = { ...process.env, HOME: tmpHome, BOARD_VAULT_DIR: vaultDir }
  const mockRem = createMockReminderStore({ authStatus: 2 }) // Denied -> no native prompt button, user must use System Settings

  try {
    const boot = await bootstrapFirstRun({
      sourceDir: BACKEND_ROOT,
      home: tmpHome,
      env,
      reminderProbeFn: mockRem.probeAuthFn,
      reminderCreateFn: mockRem.writeReminderFn
    })
    assert.equal(boot.ok, true)
    assert.equal(boot.sampleCreated, true)
    assert.equal(boot.sampleReminderState, 'deferred_unauthorized')
    assert.equal(mockRem.reminders.length, 0)

    const tasksDir = path.join(vaultDir, 'tasks')
    const store = createLocalStateStore({ runDir: path.join(tmpHome, 'run') })
    const readObs = ({ now = new Date() } = {}) =>
      readObsidianTasks({ tasksDir, reminderMapPath: path.join(tasksDir, 'reminder-map.json'), now })
    const aggregator = createBoardAggregator({
      store,
      identityManager: { getIdentitySummary: async () => ({ mode: 'node', appInstalled: false }) },
      readObsidianTasks: readObs,
      readMacReminders: () =>
        mockRem.state.authStatus === 3
          ? {
              status: { state: 'ok', label: '已同步', authStatus: 3, canRequestNativeAuth: false, openCount: mockRem.reminders.length, totalCount: mockRem.reminders.length },
              reminders: mockRem.reminders.map((r) => ({
                id: r.id,
                name: r.title,
                completed: false,
                completedDate: null,
                dueDate: null,
                body: r.notes || '',
                owners: ['本人'],
                projectHint: '示例甲',
                remindMeDate: null,
                modificationDate: new Date().toISOString()
              }))
            }
          : {
              status: { state: 'permission_denied', label: '权限不足', authStatus: 2, canRequestNativeAuth: false, openCount: 0, totalCount: 0 },
              reminders: []
            },
      readOrcaLocal: async ({ now = new Date() } = {}) => ({
        status: { state: 'offline', label: '离线', updatedAt: now.toISOString() },
        agentRecords: [],
        sessions: [],
        worktreeSessions: [],
        workspaces: [],
        macHomeTarget: { available: false, botName: 'mac 助手', hostId: 'local' }
      }),
      readOrcaMini: async ({ now = new Date() } = {}) => ({
        status: { state: 'offline', label: '离线', updatedAt: now.toISOString() },
        agentRecords: [],
        sessions: []
      }),
      readKnowledgeSummary: () => null,
      readKnowledgeDetail: () => ({ status: { state: 'offline' }, counts: {} }),
      readPipelineMirrorSummary: () => null,
      readPipelineMirrorDocument: () => ({ ok: false, statusCode: 404, error: 'disabled' })
    })

    const server = createBoardServer({
      port: 0,
      host: '127.0.0.1',
      aggregator,
      syncDeferredSampleReminderFn: () =>
        syncDeferredSampleReminder({
          home: tmpHome,
          env,
          reminderProbeFn: mockRem.probeAuthFn,
          reminderCreateFn: mockRem.writeReminderFn
        })
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = server.address().port
    try {
      // While still denied (authStatus=2), refreshing /api/board does NOT create reminder
      const before = await httpReq(port, '/api/board?refresh=1')
      assert.equal(before.status, 200)
      assert.equal(before.json.data.sources.reminders.state, 'permission_denied')
      assert.equal(mockRem.reminders.length, 0)

      // User toggles Reminders ON in macOS System Settings -> concurrent /api/board?refresh=1 syncs ONCE!
      mockRem.state.authStatus = 3
      const [r1, r2, r3] = await Promise.all([
        httpReq(port, '/api/board?refresh=1'),
        httpReq(port, '/api/board?refresh=1'),
        httpReq(port, '/api/board?refresh=1')
      ])
      assert.equal(r1.status, 200)
      assert.equal(r2.status, 200)
      assert.equal(r3.status, 200)
      assert.equal(mockRem.reminders.length, 1)
      assert.equal(mockRem.state.createCalls, 1)
      assert.equal(mockRem.reminders[0].title, SAMPLE_REMINDER_TITLE)

      const firstRunRec = JSON.parse(fs.readFileSync(path.join(tmpHome, '.workboard-live', 'first-run.json'), 'utf8'))
      assert.equal(firstRunRec.sampleReminderState, 'created')

      // Subsequent refresh returns the synced linked reminder and creates ZERO duplicates!
      const after = await httpReq(port, '/api/board?refresh=1')
      assert.equal(after.status, 200)
      assert.equal(after.json.data.sources.reminders.state, 'ok')
      assert.equal(after.json.data.openTasks[0].reminderLinkState, 'unique')
      assert.equal(mockRem.reminders.length, 1)
      assert.equal(mockRem.state.createCalls, 1)
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true })
  }
})

test('R2 Fix 2 (P2-2): WORKBOARD_DISABLE_REAL_REMINDERS=1 blocks real executeReminderWrite (create/update) and requestMacRemindersAuth while still allowing injected mock execFn', async () => {
  const prevDisable = process.env.WORKBOARD_DISABLE_REAL_REMINDERS
  process.env.WORKBOARD_DISABLE_REAL_REMINDERS = '1'
  try {
    // 1. Default real execFn -> executeReminderWrite (create & update) MUST fail-closed without calling osascript!
    await assert.rejects(
      () =>
        executeReminderWrite({
          listName: 'Workboard Tasks',
          op: 'create',
          setName: '测试隔离禁止真实写入'
        }),
      (err) => err?.code === 'permission_denied' && err?.disabledByEnv === true && err?.statusCode === 403
    )
    await assert.rejects(
      () =>
        executeReminderWrite({
          listName: 'Workboard Tasks',
          op: 'update',
          id: 'x-apple-reminder://TEST-BLOCKED-1',
          setCompleted: true
        }),
      (err) => err?.code === 'permission_denied' && err?.disabledByEnv === true && err?.statusCode === 403
    )

    // 2. Default real execFn -> requestMacRemindersAuth MUST fail-closed without calling osascript / TCC!
    const authRes = await requestMacRemindersAuth()
    assert.equal(authRes.ok, false)
    assert.equal(authRes.statusCode, 403)
    assert.equal(authRes.code, 'REMINDERS_DISABLED_BY_ENV')
    assert.equal(authRes.disabledByEnv, true)

    // 3. Adjacent positive case: injected mock execFn STILL executes cleanly in isolated tests!
    let mockWriteCalled = 0
    const mockWriteOut = await executeReminderWrite(
      {
        listName: 'Workboard Tasks',
        op: 'create',
        setName: '示例甲｜注入替身可写'
      },
      {
        execFn: async () => {
          mockWriteCalled++
          return {
            stdout: JSON.stringify({
              ok: true,
              op: 'create',
              reminder: { id: 'x-apple-reminder://MOCK-OK-1', name: '示例甲｜注入替身可写', completed: false, body: '' }
            })
          }
        }
      }
    )
    assert.equal(mockWriteCalled, 1)
    assert.equal(mockWriteOut.ok, true)

    let mockAuthCalled = 0
    const mockAuthOut = await requestMacRemindersAuth({
      execFn: async () => {
        mockAuthCalled++
        return { stdout: JSON.stringify({ ok: true, authStatus: 3, alreadyAuthorized: false }) }
      }
    })
    assert.equal(mockAuthCalled, 1)
    assert.equal(mockAuthOut.ok, true)
    assert.equal(mockAuthOut.authStatus, 3)
  } finally {
    if (prevDisable === undefined) delete process.env.WORKBOARD_DISABLE_REAL_REMINDERS
    else process.env.WORKBOARD_DISABLE_REAL_REMINDERS = prevDisable
  }
})

test('R3 Fix (R2-P2-1): Clean Mac without Workboard Tasks list propagates verified authStatus through real readMacReminders, auto-creates list & 1 unique linked sample reminder on refresh, and NEVER promotes unknown/unauthorized list_not_found to authorized', async () => {
  // 1. Verify embedded JXA script checks status !== 3 before emitting verified authStatus on list_not_found
  const remSrc = fs.readFileSync(path.join(BACKEND_ROOT, 'src', 'sources', 'reminders.mjs'), 'utf8')
  const permGuardIdx = remSrc.indexOf('if (status !== 3)')
  const listNotFoundIdx = remSrc.indexOf('error: "list_not_found", authStatus: status')
  assert.ok(permGuardIdx > 0 && listNotFoundIdx > permGuardIdx, 'JXA must check status !== 3 before emitting verified authStatus on list_not_found')

  // 2. Anti-promotion negative cases on real readMacReminders: unknown/missing/unauthorized authStatus MUST NEVER become 3!
  for (const [label, payload, expectedAuth, expectedCanPrompt] of [
    ['missing authStatus', { error: 'list_not_found', listName: 'Workboard Tasks' }, null, false],
    ['null authStatus', { error: 'list_not_found', authStatus: null, listName: 'Workboard Tasks' }, null, false],
    ['string authStatus', { error: 'list_not_found', authStatus: '3', listName: 'Workboard Tasks' }, null, false],
    ['denied authStatus=2', { error: 'list_not_found', authStatus: 2, listName: 'Workboard Tasks' }, 2, false],
    ['restricted authStatus=1', { error: 'list_not_found', authStatus: 1, listName: 'Workboard Tasks' }, 1, false],
    ['notDetermined authStatus=0', { error: 'list_not_found', authStatus: 0, listName: 'Workboard Tasks' }, 0, true]
  ]) {
    const res = await readMacReminders({
      listName: 'Workboard Tasks',
      execFn: async () => ({ stdout: JSON.stringify(payload), stderr: '' })
    })
    assert.equal(res.status.state, 'error', `${label}: state must remain error`)
    assert.equal(res.status.code, 'list_not_found', `${label}: code must be list_not_found`)
    assert.equal(res.status.authStatus, expectedAuth, `${label}: must preserve exact verified authStatus without promoting to 3`)
    assert.equal(res.status.canRequestNativeAuth, expectedCanPrompt, `${label}: canRequestNativeAuth mismatch`)
    assert.notEqual(res.status.authStatus, 3, `${label}: must NEVER promote unknown/unauthorized to 3`)
  }

  // 3. Full end-to-end clean-Mac flow through REAL readMacReminders({ execFn }) -> createBoardAggregator -> createBoardServer
  const tmpHome = makeTempDir('wb-r3-cleanmac-')
  const vaultDir = path.join(tmpHome, 'work', 'WorkboardVault')
  const env = { ...process.env, HOME: tmpHome, BOARD_VAULT_DIR: vaultDir }

  let authStatus = 2 // Initially denied on fresh Mac
  let listExists = false // Workboard Tasks list does NOT exist yet on fresh Mac!
  let forceUnknownListNotFound = false
  const reminders = []
  let createCalls = 0

  const probeAuthFn = async () => ({ ok: true, authStatus, authorized: authStatus === 3 })
  const writeReminderFn = async (patch) => {
    createCalls++
    assert.equal(patch.op, 'create')
    assert.equal(patch.createListIfMissing, true)
    assert.equal(patch.idempotent, true)
    if (authStatus !== 3) {
      throw Object.assign(new Error('Mac 提醒事项未授权'), { code: 'permission_denied', statusCode: 403 })
    }
    listExists = true
    const existing = reminders.find((r) => r.name === patch.setName)
    if (existing) {
      return { ok: true, op: 'create', alreadyExists: true, after: existing }
    }
    const item = {
      id: `x-apple-reminder://R3-CLEAN-${reminders.length + 1}`,
      name: patch.setName,
      body: patch.setBody || '',
      completed: false,
      dueComponents: null,
      remindMeDate: null,
      modificationDate: new Date().toISOString(),
      completionDate: null
    }
    reminders.push(item)
    return { ok: true, op: 'create', alreadyExists: false, after: item }
  }

  // Controlled JXA execFn faithfully matching JXA_EVENTKIT_READ output schema
  const controlledJxaExecFn = async (cmd, args) => {
    assert.equal(cmd, 'osascript')
    assert.equal(args[4], 'Workboard Tasks')
    assert.match(String(args[3]), /list_not_found.*authStatus:\s*status/)
    if (forceUnknownListNotFound) {
      return { stdout: JSON.stringify({ error: 'list_not_found', listName: 'Workboard Tasks' }), stderr: '' }
    }
    if (authStatus !== 3) {
      return { stdout: JSON.stringify({ error: 'permission_denied', authStatus }), stderr: '' }
    }
    if (!listExists) {
      return { stdout: JSON.stringify({ error: 'list_not_found', authStatus: 3, listName: 'Workboard Tasks' }), stderr: '' }
    }
    return {
      stdout: JSON.stringify({ ok: true, authStatus: 3, listName: 'Workboard Tasks', items: reminders }),
      stderr: ''
    }
  }

  try {
    // Step A: First-run while denied (authStatus=2) -> creates 1 sample task, defers reminder, no list created
    const boot = await bootstrapFirstRun({
      sourceDir: BACKEND_ROOT,
      home: tmpHome,
      env,
      reminderProbeFn: probeAuthFn,
      reminderCreateFn: writeReminderFn
    })
    assert.equal(boot.ok, true)
    assert.equal(boot.sampleCreated, true)
    assert.equal(boot.sampleReminderState, 'deferred_unauthorized')
    assert.equal(listExists, false)
    assert.equal(reminders.length, 0)
    assert.equal(createCalls, 0)

    const tasksDir = path.join(vaultDir, 'tasks')
    const store = createLocalStateStore({ runDir: path.join(tmpHome, 'run') })
    const readObs = ({ now = new Date() } = {}) =>
      readObsidianTasks({ tasksDir, reminderMapPath: path.join(tasksDir, 'reminder-map.json'), now })
    const aggregator = createBoardAggregator({
      store,
      identityManager: { getIdentitySummary: async () => ({ mode: 'node', appInstalled: false }) },
      readObsidianTasks: readObs,
      readMacReminders: ({ now = new Date() } = {}) =>
        readMacReminders({ listName: 'Workboard Tasks', execFn: controlledJxaExecFn, now }),
      readOrcaLocal: async ({ now = new Date() } = {}) => ({
        status: { state: 'offline', label: '离线', updatedAt: now.toISOString() },
        agentRecords: [],
        sessions: [],
        worktreeSessions: [],
        workspaces: [],
        macHomeTarget: { available: false, botName: 'mac 助手', hostId: 'local' }
      }),
      readOrcaMini: async ({ now = new Date() } = {}) => ({
        status: { state: 'offline', label: '离线', updatedAt: now.toISOString() },
        agentRecords: [],
        sessions: []
      }),
      readKnowledgeSummary: () => null,
      readKnowledgeDetail: () => ({ status: { state: 'offline' }, counts: {} }),
      readPipelineMirrorSummary: () => null,
      readPipelineMirrorDocument: () => ({ ok: false, statusCode: 404, error: 'disabled' })
    })

    let deferredSyncInvocations = 0
    const server = createBoardServer({
      port: 0,
      host: '127.0.0.1',
      aggregator,
      syncDeferredSampleReminderFn: async () => {
        deferredSyncInvocations++
        return syncDeferredSampleReminder({
          home: tmpHome,
          env,
          reminderProbeFn: probeAuthFn,
          reminderCreateFn: writeReminderFn
        })
      }
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = server.address().port

    try {
      // Step B: Refresh while still denied (authStatus=2) -> permission_denied, NO sync attempted
      const deniedRes = await httpReq(port, '/api/board?refresh=1')
      assert.equal(deniedRes.status, 200)
      assert.equal(deniedRes.json.data.sources.reminders.state, 'permission_denied')
      assert.equal(deniedRes.json.data.sources.reminders.authStatus, 2)
      assert.equal(deniedRes.json.data.sources.reminders.canRequestNativeAuth, false)
      assert.equal(deferredSyncInvocations, 0)
      assert.equal(listExists, false)
      assert.equal(reminders.length, 0)

      // Step C: Refresh when list_not_found lacks verified authStatus -> unknown (null), MUST NOT trigger sync!
      forceUnknownListNotFound = true
      const unknownRes = await httpReq(port, '/api/board?refresh=1')
      assert.equal(unknownRes.status, 200)
      assert.equal(unknownRes.json.data.sources.reminders.state, 'error')
      assert.equal(unknownRes.json.data.sources.reminders.authStatus, null)
      assert.equal(deferredSyncInvocations, 0, 'Unknown authStatus on list_not_found MUST NOT trigger deferred sample sync')
      assert.equal(listExists, false)
      assert.equal(reminders.length, 0)
      forceUnknownListNotFound = false

      // Step D: User enables Reminders in System Settings (authStatus=3) while Workboard Tasks list STILL does not exist!
      // Trigger 3 concurrent /api/board?refresh=1 calls -> auto-creates list + EXACTLY 1 sample reminder + unique link!
      authStatus = 3
      const [c1, c2, c3] = await Promise.all([
        httpReq(port, '/api/board?refresh=1'),
        httpReq(port, '/api/board?refresh=1'),
        httpReq(port, '/api/board?refresh=1')
      ])
      assert.equal(c1.status, 200)
      assert.equal(c2.status, 200)
      assert.equal(c3.status, 200)
      assert.equal(listExists, true, 'Deferred sample sync must create missing Workboard Tasks list')
      assert.equal(reminders.length, 1, 'Must create strictly 1 sample reminder across concurrent refreshes')
      assert.equal(createCalls, 1, 'Must call reminder create strictly once')
      assert.equal(reminders[0].name, SAMPLE_REMINDER_TITLE)

      const firstRunRec = JSON.parse(fs.readFileSync(path.join(tmpHome, '.workboard-live', 'first-run.json'), 'utf8'))
      assert.equal(firstRunRec.sampleReminderState, 'created')
      const remMap = JSON.parse(fs.readFileSync(path.join(tasksDir, 'reminder-map.json'), 'utf8'))
      assert.equal(remMap[SAMPLE_REMINDER_TITLE], SAMPLE_TASK_TITLE)

      // The response itself (and repeated refreshes) now report state=ok, authStatus=3, and reminderLinkState=unique!
      for (const r of [c1, c2, c3]) {
        assert.equal(r.json.data.sources.reminders.state, 'ok')
        assert.equal(r.json.data.sources.reminders.authStatus, 3)
        assert.equal(r.json.data.openTasks.length, 1)
        assert.equal(r.json.data.openTasks[0].title, SAMPLE_TASK_TITLE)
        assert.equal(r.json.data.openTasks[0].reminderLinkState, 'unique')
      }

      // Step E: Repeated refresh after creation -> strictly 1 reminder, 0 extra creates, unique link preserved!
      const repeatRes = await httpReq(port, '/api/board?refresh=1')
      assert.equal(repeatRes.status, 200)
      assert.equal(repeatRes.json.data.sources.reminders.state, 'ok')
      assert.equal(repeatRes.json.data.sources.reminders.authStatus, 3)
      assert.equal(repeatRes.json.data.openTasks[0].reminderLinkState, 'unique')
      assert.equal(reminders.length, 1)
      assert.equal(createCalls, 1)
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true })
  }
})
