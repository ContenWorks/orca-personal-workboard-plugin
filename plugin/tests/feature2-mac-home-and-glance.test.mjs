import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { createWorkerRuntime } from '../../worker.mjs'
import { PINNED_SERVER_HASH, verifyPinnedFile } from '../../lib/board-bridge.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const BACKEND_SRC = path.resolve(__dirname, '../../local-board-backend/src')

const { createBoardAggregator } = await import('../../local-board-backend/src/aggregator.mjs')
const { createJumpActions } = await import('../../local-board-backend/src/actions.mjs')
const { createBoardServer } = await import('../../local-board-backend/src/server.mjs')
const { readObsidianTasks } = await import('../../local-board-backend/src/sources/obsidian.mjs')
const { createLocalStateStore } = await import('../../local-board-backend/src/writes/store.mjs')
const { createTaskStatusService } = await import('../../local-board-backend/src/writes/task-status-service.mjs')
const { createControlledUpdateService } = await import('../../local-board-backend/src/writes/controlled-update-service.mjs')
const { createConflictService } = await import('../../local-board-backend/src/writes/conflict-service.mjs')

const SYNTH_MD = `# 合成项目待办

更新时间：2026-12-30

## 待办

- [ ] [合成-036-主测] 验证本机 Mac 助手 Home 投递回读与内联在等下一步 📅 2026-12-31
  - 当前处理人：合成测试人甲
  - 当前阶段：阶段二集成
  - 阻塞：合成前置依赖待确认
  - 2026-12-29：合成进展基线保留验证

- [ ] [合成-036-重复保护] 验证并发与超时未知回读 📅 2026-12-31
  - 当前处理人：本人
  - 在等什么：等初始参考条件
  - 达到条件后的下一步：核对初始下一步
`

function createControlledMockOrca({
  botPaused = false,
  duplicateBot = false,
  homeChatCount = 1,
  wrongOwner = false,
  sendAccepted = true,
  sendStatus = 'accepted',
  sendTurnId = 'turn_036_started',
  sendTimeoutOnce = false,
  readLiveState = 'working',
  includeCorrInRead = true,
  assistantAfterCorr = false,
  secretOtherMsg = 'SECRET_UNRELATED_BOT_CHAT_DO_NOT_LEAK'
} = {}) {
  const sent = []
  const openedChats = []
  let timedOut = false
  const execFn = async (cmd, args) => {
    if (cmd !== 'orca') return { stdout: '{}', stderr: '' }
    if (args[0] === 'status') {
      return { stdout: JSON.stringify({ ok: true, result: { runtime: { reachable: true } } }), stderr: '' }
    }
    if (args[0] === 'bot' && args[1] === 'list') {
      const bots = [
        {
          id: 'bot-local-mac-036',
          name: 'mac 助手',
          agent: 'codex',
          paused: botPaused,
          chats: { count: 2, home: homeChatCount > 0 }
        },
        {
          id: 'bot-remote-mini-036',
          name: 'mini 助手',
          agent: 'codex',
          paused: false,
          server: { name: '192.0.2.10', on: '192.0.2.10' }
        }
      ]
      if (duplicateBot) {
        bots.push({
          id: 'bot-local-mac-dup',
          name: 'mac 助手',
          agent: 'codex',
          paused: false,
          chats: { count: 1, home: true }
        })
      }
      return { stdout: JSON.stringify({ ok: true, result: { bots } }), stderr: '' }
    }
    if (args[0] === 'bot' && args[1] === 'chats' && args[2] === 'open') {
      openedChats.push(args[3])
      return { stdout: JSON.stringify({ ok: true, result: { opened: true, focused: true } }), stderr: '' }
    }
    if (args[0] === 'bot' && args[1] === 'chats') {
      const chats = []
      for (let i = 0; i < homeChatCount; i++) {
        chats.push({
          id: i === 0 ? 'aaaa1111-2222-3333-4444-555555555555' : `bbbb2222-2222-3333-4444-55555555555${i}`,
          home: true,
          closed: false,
          title: 'Home'
        })
      }
      return { stdout: JSON.stringify({ ok: true, result: { chats } }), stderr: '' }
    }
    if (args[0] === 'agent' && args[1] === 'show') {
      const id = String(args[2] || '').replace(/^orca_session_id:/, '')
      return {
        stdout: JSON.stringify({
          ok: true,
          result: {
            kind: wrongOwner ? 'terminal' : 'chat',
            places: [
              {
                orcaSessionId: id,
                workspace: wrongOwner ? 'public-ordinary-ws' : 'mac 助手',
                hostId: 'local',
                agent: 'codex',
                state: readLiveState
              }
            ]
          }
        }),
        stderr: ''
      }
    }
    if (args[0] === 'agent' && args[1] === 'send') {
      const idx = args.indexOf('--text')
      const text = idx >= 0 ? args[idx + 1] : ''
      sent.push(text)
      if (sendTimeoutOnce && !timedOut) {
        timedOut = true
        const err = new Error('ETIMEDOUT while sending to Home')
        err.code = 'ETIMEDOUT'
        err.orcaRequestId = 'req_timeout_036'
        throw err
      }
      return {
        stdout: JSON.stringify({
          ok: true,
          id: 'cli_msg_036',
          result: {
            accepted: sendAccepted,
            status: sendStatus,
            requestId: 'req_036_verified',
            turnId: sendAccepted ? sendTurnId : null
          }
        }),
        stderr: ''
      }
    }
    if (args[0] === 'agent' && args[1] === 'read') {
      const entries = [
        { role: 'user', text: secretOtherMsg },
        { role: 'assistant', text: 'PRIOR_TURN_DONE' }
      ]
      if (includeCorrInRead && sent.length) {
        entries.push({ role: 'user', text: sent[sent.length - 1] })
        if (assistantAfterCorr) {
          entries.push({ role: 'assistant', text: 'NEW_TURN_ACK' })
        }
      }
      return { stdout: JSON.stringify({ ok: true, result: { state: readLiveState, entries } }), stderr: '' }
    }
    return { stdout: JSON.stringify({ ok: true, result: {} }), stderr: '' }
  }
  return { execFn, sent, openedChats }
}

async function setupPaired036(mockOpts = {}, { enableControlledTaskUpdate = true } = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb036-paired-'))
  const tasksDir = path.join(tmpDir, 'tasks')
  const runDir = path.join(tmpDir, '.run')
  fs.mkdirSync(tasksDir, { recursive: true })
  fs.mkdirSync(runDir, { recursive: true })
  const mdPath = path.join(tasksDir, 'cross-project.md')
  fs.writeFileSync(mdPath, SYNTH_MD, 'utf8')

  const mockOrca = createControlledMockOrca(mockOpts)
  let reminderWrites = 0
  const store = createLocalStateStore({ runDir })
  const readObs = ({ now = new Date() } = {}) => readObsidianTasks({ tasksDir, now })
  const remWriteFn = async () => {
    reminderWrites++
    return { ok: true }
  }

  const aggregator = createBoardAggregator({
    store,
    identityManager: { getIdentitySummary: async () => ({ mode: 'app', appInstalled: true }) },
    readObsidianTasks: readObs,
    readMacReminders: async ({ now = new Date() } = {}) => ({
      status: { state: 'ok', label: '模拟提醒', updatedAt: now.toISOString() },
      reminders: []
    }),
    readOrcaLocal: async ({ now = new Date() } = {}) => {
      const bots = JSON.parse((await mockOrca.execFn('orca', ['bot', 'list', '--json'])).stdout).result.bots
      const chats = JSON.parse((await mockOrca.execFn('orca', ['bot', 'chats', '--bot', 'mac 助手', '--json'])).stdout)
        .result.chats
      const localMac = bots.filter((b) => b.name === 'mac 助手' && !b.server)
      const homes = chats.filter((c) => c.home === true && !c.closed)
      const avail = localMac.length === 1 && !localMac[0].paused && homes.length === 1
      return {
        status: { state: 'ok', label: '模拟 Orca', updatedAt: now.toISOString() },
        agentRecords: [],
        sessions: [],
        worktreeSessions: [],
        workspaces: [],
        macHomeTarget: {
          available: avail,
          botId: localMac[0]?.id || null,
          botName: 'mac 助手',
          botPaused: Boolean(localMac[0]?.paused),
          chatId: avail ? homes[0].id : null,
          title: 'Home',
          agent: 'codex',
          hostId: 'local',
          reason: avail ? null : localMac[0]?.paused ? 'mac 助手已暂停' : '本机 mac 助手目标不唯一或不可用'
        },
        miniEnvCandidate: null
      }
    },
    readOrcaMini: async ({ now = new Date() } = {}) => ({
      status: { state: 'offline', label: '未连', updatedAt: now.toISOString() },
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
    reminderWriteFn: remWriteFn,
    readObsidianTasksFn: readObs
  })
  const controlledUpdateService = createControlledUpdateService({
    aggregator,
    store,
    tasksDir,
    reminderWriteFn: remWriteFn,
    readObsidianTasksFn: readObs,
    enableControlledTaskUpdate
  })
  const conflictService = createConflictService({
    aggregator,
    store,
    tasksDir,
    reminderWriteFn: remWriteFn,
    taskStatusService,
    controlledUpdateService
  })
  const actions = createJumpActions({ tasksDir, store, execFn: mockOrca.execFn })
  const server = createBoardServer({
    port: 0,
    host: '127.0.0.1',
    aggregator,
    actions,
    taskStatusService,
    controlledUpdateService,
    conflictService,
    enableControlledTaskUpdate
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port

  const storageMap = new Map()
  const runtime = createWorkerRuntime({
    orca: {
      host: {
        has: (m) => ['workspace.list', 'workspace.open', 'terminal.list', 'terminal.focus', 'agents.list'].includes(m),
        call: async () => ({ workspaces: [], truncated: false })
      },
      grantedCapabilities: ['workspace:read', 'workspace:write', 'agent:read', 'storage:own'],
      storage: {
        get: async (k) => (storageMap.has(k) ? structuredClone(storageMap.get(k)) : null),
        set: async (k, v) => {
          storageMap.set(k, structuredClone(v))
        }
      }
    },
    bridgeOptions: {
      port,
      expectedIdentityMode: null,
      verifyIdentityFn: () => {
        verifyPinnedFile(path.join(BACKEND_SRC, 'server.mjs'), PINNED_SERVER_HASH)
        return process.pid
      },
      verifySocketFn: () => {}
    }
  })

  return {
    tmpDir,
    mdPath,
    mockOrca,
    runtime,
    storageMap,
    getReminderWrites: () => reminderWrites,
    close: async () => {
      await new Promise((r) => server.close(r))
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  }
}

test('0.3.6 Paired Mac Assistant Home dispatch: verified target + delivery + readback + duplicate guard + zero draft persistence', async () => {
  const env = await setupPaired036({ readLiveState: 'working', includeCorrInRead: true })
  try {
    const board = await env.runtime.handlers['board.read']({ force: true })
    assert.equal(board.macHomeCapabilities.supported, true)
    assert.equal(board.macHomeCapabilities.forbidsSilentFallback, true)
    assert.equal(board.macHomeTarget.available, true)
    assert.equal(board.macHomeTarget.botName, 'mac 助手')
    assert.equal(board.macHomeTarget.botIdShort, 'bot-loca…')
    assert.equal(board.macHomeTarget.chatIdShort, 'aaaa1111…')

    const row = board.rows.find((r) => r.title.includes('[合成-036-主测]'))
    assert.ok(row)
    assert.equal(row.stageNote, '阶段二集成')

    // 1. Merely opening Home MUST NOT count as delivery
    const openOnly = await env.runtime.handlers['macHome.open']({})
    assert.equal(openOnly.ok, true)
    assert.equal(openOnly.opened, true)
    assert.equal(openOnly.delivered, false)
    assert.equal(env.mockOrca.sent.length, 0)

    // 2. Preview defaults explicitly to local mac 助手 Home Chat with correlationId
    const prev = await env.runtime.handlers['macHome.preview']({
      taskKey: row.taskKey,
      snapshotRev: board.snapshotRev
    })
    assert.equal(prev.ok, true)
    assert.equal(prev.target.botName, 'mac 助手')
    assert.equal(prev.target.available, true)
    assert.match(prev.correlationId, /^bd_[a-f0-9]{8}$/)
    assert.match(prev.draft, /【关联号】bd_[a-f0-9]{8}/)

    // 3. Confirmed send delivers body + correlationId and verifies readback WITHOUT leaking unrelated chat!
    const sent = await env.runtime.handlers['macHome.send']({
      confirmToken: prev.confirmToken,
      confirmed: true,
      idempotencyKey: prev.idempotencyKey,
      draft: prev.draft + '\n【附加确认】合成探针验证'
    })
    assert.equal(sent.ok, true)
    assert.equal(sent.delivered, true)
    assert.equal(sent.target.botName, 'mac 助手')
    assert.equal(sent.readback.targetVerified, true)
    assert.equal(sent.readback.correlationMatched, true)
    assert.equal(sent.readback.liveState, 'working')
    assert.equal(sent.readback.deliveryStage, 'started_and_verified')
    assert.equal(JSON.stringify(sent).includes('SECRET_UNRELATED_BOT_CHAT_DO_NOT_LEAK'), false)
    assert.equal(env.mockOrca.sent.length, 1)
    assert.match(env.mockOrca.sent[0], /合成探针验证/)

    // 4. Privacy: storage:own MUST NOT persist draft body!
    const dumpedStorage = JSON.stringify([...env.storageMap.entries()])
    assert.equal(dumpedStorage.includes('合成探针验证'), false, 'Draft text must NEVER be persisted in storage:own')

    // 5. Idempotency replay with same idempotencyKey returns deduplicated receipt and sends ZERO new messages
    const replay = await env.runtime.handlers['macHome.send']({
      confirmToken: prev.confirmToken,
      confirmed: true,
      idempotencyKey: prev.idempotencyKey,
      draft: prev.draft
    })
    assert.equal(replay.ok, true)
    assert.equal(replay.deduplicated, true)
    assert.equal(env.mockOrca.sent.length, 1)

    // 6. Fresh board read surfaces verifiable macDispatch + requiresResendConfirm guard!
    const board2 = await env.runtime.handlers['board.read']({ force: true })
    const row2 = board2.rows.find((r) => r.receiptKey === row.receiptKey)
    assert.ok(row2.macDispatch)
    assert.equal(row2.macDispatch.deliveryStage, 'started_and_verified')
    assert.equal(row2.dispatchDetail.requiresResendConfirm, true)

    // 7. Second send without forceResendConfirmed MUST be blocked!
    const prev2 = await env.runtime.handlers['macHome.preview']({
      taskKey: row2.taskKey,
      snapshotRev: board2.snapshotRev
    })
    assert.equal(prev2.guard.requiresResendConfirm, true)
    const blockedDup = await env.runtime.handlers['macHome.send']({
      confirmToken: prev2.confirmToken,
      confirmed: true,
      idempotencyKey: prev2.idempotencyKey,
      draft: prev2.draft,
      forceResendConfirmed: false
    })
    assert.equal(blockedDup.ok, false)
    assert.equal(blockedDup.code, 'RESEND_CONFIRM_REQUIRED')
    assert.equal(env.mockOrca.sent.length, 1)

    // 8. On-demand macHome.readback verifies live target & status cleanly
    const rb = await env.runtime.handlers['macHome.readback']({
      taskKey: row2.taskKey,
      snapshotRev: board2.snapshotRev,
      correlationId: sent.correlationId
    })
    assert.equal(rb.ok, true)
    assert.equal(rb.readback.deliveryStage, 'started_and_verified')
    assert.equal(JSON.stringify(rb).includes('SECRET_UNRELATED_BOT_CHAT_DO_NOT_LEAK'), false)
  } finally {
    await env.close()
  }
})

test('0.3.6 Paired Mac Assistant failure boundaries: rejected acceptance, timeout unknown_receipt recovery, paused/duplicate/wrong-owner zero fallback', async () => {
  // Case A: Rejected acceptance (accepted: false) -> explicit error, delivered: false
  const envRej = await setupPaired036({ sendAccepted: false, sendStatus: 'rejected' })
  try {
    const b = await envRej.runtime.handlers['board.read']({ force: true })
    const row = b.rows[0]
    const prev = await envRej.runtime.handlers['macHome.preview']({ taskKey: row.taskKey, snapshotRev: b.snapshotRev })
    const res = await envRej.runtime.handlers['macHome.send']({
      confirmToken: prev.confirmToken,
      confirmed: true,
      idempotencyKey: prev.idempotencyKey,
      draft: prev.draft
    })
    assert.equal(res.ok, false)
    assert.equal(res.delivered, false)
    assert.equal(res.code, 'DELIVERY_NOT_ACCEPTED')
  } finally {
    await envRej.close()
  }

  // Case B: Timeout unknown_receipt -> persists across refresh -> reconciled by macHome.readback
  const envTo = await setupPaired036({ sendTimeoutOnce: true, includeCorrInRead: true, readLiveState: 'working' })
  try {
    const b = await envTo.runtime.handlers['board.read']({ force: true })
    const row = b.rows[1]
    const prev = await envTo.runtime.handlers['macHome.preview']({ taskKey: row.taskKey, snapshotRev: b.snapshotRev })
    const res = await envTo.runtime.handlers['macHome.send']({
      confirmToken: prev.confirmToken,
      confirmed: true,
      idempotencyKey: prev.idempotencyKey,
      draft: prev.draft
    })
    assert.equal(res.ok, false)
    assert.equal(res.unknownReceipt, true)
    assert.equal(res.code, 'UNKNOWN_RECEIPT')

    const bAfter = await envTo.runtime.handlers['board.read']({ force: true })
    const rowAfter = bAfter.rows.find((r) => r.receiptKey === row.receiptKey)
    assert.equal(rowAfter.macDispatch.needsReadback, true)

    const rb = await envTo.runtime.handlers['macHome.readback']({
      taskKey: rowAfter.taskKey,
      snapshotRev: bAfter.snapshotRev,
      correlationId: prev.correlationId
    })
    assert.equal(rb.ok, true)
    assert.equal(rb.readback.correlationMatched, true)
    assert.equal(rb.dispatchStatus, 'started_and_verified')
  } finally {
    await envTo.close()
  }

  // Case C: Paused / duplicate bot / wrong owner -> explicit block, ZERO messages sent, ZERO silent fallback
  for (const opts of [{ botPaused: true }, { duplicateBot: true }, { wrongOwner: true }]) {
    const envBad = await setupPaired036(opts)
    try {
      const b = await envBad.runtime.handlers['board.read']({ force: true })
      const row = b.rows[0]
      const prev = await envBad.runtime.handlers['macHome.preview']({ taskKey: row.taskKey, snapshotRev: b.snapshotRev })
      if (!opts.wrongOwner) {
        assert.equal(prev.target.available, false)
        assert.ok(prev.blockingReason)
      }
      const res = await envBad.runtime.handlers['macHome.send']({
        confirmToken: prev.confirmToken,
        confirmed: true,
        idempotencyKey: prev.idempotencyKey,
        draft: prev.draft
      })
      assert.equal(res.ok, false)
      assert.equal(res.delivered, false)
      assert.equal(envBad.mockOrca.sent.length, 0)
    } finally {
      await envBad.close()
    }
  }
})

test('0.3.6 Paired inline task.glance.save: add, modify, clear, refresh readback, undo, validation, 409 conflict, and zero reminder writes preserving all other fields', async () => {
  const env = await setupPaired036()
  try {
    const initialMd = fs.readFileSync(env.mdPath, 'utf8')
    let board = await env.runtime.handlers['board.read']({ force: true })
    let row = board.rows.find((r) => r.title.includes('[合成-036-主测]'))
    assert.equal(row.explicitWaitingFor, '')
    assert.equal(row.explicitNextAfterCondition, '')

    // 1. Add 「在等」
    const r1 = await env.runtime.handlers['task.glance.save']({
      taskKey: row.taskKey,
      snapshotRev: board.snapshotRev,
      field: 'setWaitingFor',
      value: '等网关压测报告'
    })
    assert.equal(r1.ok, true)
    assert.equal(r1.canUndo, true)
    assert.equal(env.getReminderWrites(), 0)
    board = r1.board
    row = board.rows.find((r) => r.receiptKey === row.receiptKey)
    assert.equal(row.explicitWaitingFor, '等网关压测报告')

    // 2. Add 「下一步」 immediately using returned fresh snapshotRev
    const r2 = await env.runtime.handlers['task.glance.save']({
      taskKey: row.taskKey,
      snapshotRev: board.snapshotRev,
      field: 'setNextAfterCondition',
      value: '输出正式评审结论'
    })
    assert.equal(r2.ok, true)
    assert.equal(env.getReminderWrites(), 0)
    board = r2.board
    row = board.rows.find((r) => r.receiptKey === row.receiptKey)
    assert.equal(row.explicitNextAfterCondition, '输出正式评审结论')

    // 3. Stale snapshot rejected cleanly (409) without altering file!
    const stale = await env.runtime.handlers['task.glance.save']({
      taskKey: row.taskKey,
      snapshotRev: 'rev_stale_old',
      field: 'setWaitingFor',
      value: '不应写入'
    })
    assert.equal(stale.ok, false)
    assert.equal(stale.statusCode, 409)

    // 4. Clear 「在等」 -> removes line, preserves 「下一步」 & ALL other task fields
    const r3 = await env.runtime.handlers['task.glance.save']({
      taskKey: row.taskKey,
      snapshotRev: board.snapshotRev,
      field: 'setWaitingFor',
      value: ''
    })
    assert.equal(r3.ok, true)
    assert.equal(r3.canUndo, true)
    const mdAfterClear = fs.readFileSync(env.mdPath, 'utf8')
    assert.doesNotMatch(mdAfterClear, /在等什么：等网关压测报告/)
    assert.match(mdAfterClear, /达到条件后的下一步：输出正式评审结论/)
    assert.match(mdAfterClear, /当前处理人：合成测试人甲/)
    assert.match(mdAfterClear, /当前阶段：阶段二集成/)
    assert.match(mdAfterClear, /阻塞：合成前置依赖待确认/)
    assert.match(mdAfterClear, /2026-12-29：合成进展基线保留验证/)

    // 5. Undo r3 -> restores 「在等」 while preserving 「下一步」 & all other fields
    const u3 = await env.runtime.handlers['task.update.undo']({ opId: r3.opId })
    assert.equal(u3.ok, true)
    assert.match(fs.readFileSync(env.mdPath, 'utf8'), /在等什么：等网关压测报告/)

    // 6. Undo r2 and r1 -> restores exact original Markdown byte-for-byte with ZERO reminder writes!
    const u2 = await env.runtime.handlers['task.update.undo']({ opId: r2.opId })
    assert.equal(u2.ok, true)
    const u1 = await env.runtime.handlers['task.update.undo']({ opId: r1.opId })
    assert.equal(u1.ok, true)
    assert.equal(fs.readFileSync(env.mdPath, 'utf8'), initialMd)
    assert.equal(env.getReminderWrites(), 0)
  } finally {
    await env.close()
  }
})

test('0.3.7 P1-1/P1-2/P1-3 worker regressions: unconfirmed timeout readback stays unknown_receipt, old done without turnId stays delivered_verified, and rotated taskKey resolves via receiptKey', async () => {
  // 1. Timeout NOT delivered -> after board refresh rotates taskKey, readback with receiptKey+correlationId+dispatchId succeeds cleanly and reports not_found_in_readback!
  const envNotDeliv = await setupPaired036({
    sendTimeoutOnce: true,
    includeCorrInRead: false,
    readLiveState: 'idle'
  })
  try {
    const b0 = await envNotDeliv.runtime.handlers['board.read']({ force: true })
    assert.equal(b0.macHomeCapabilities.readbackContractVersion, 2)
    const row = b0.rows[0]
    const prev = await envNotDeliv.runtime.handlers['macHome.preview']({ taskKey: row.taskKey, snapshotRev: b0.snapshotRev })
    const sent = await envNotDeliv.runtime.handlers['macHome.send']({
      confirmToken: prev.confirmToken,
      confirmed: true,
      idempotencyKey: prev.idempotencyKey,
      draft: prev.draft
    })
    assert.equal(sent.ok, false)
    assert.equal(sent.statusCode, 504)
    assert.equal(sent.unknownReceipt, true)

    // Replay same idempotencyKey MUST deduplicate without calling mockOrca again
    const beforeLen = envNotDeliv.mockOrca.sent.length
    const replay = await envNotDeliv.runtime.handlers['macHome.send']({
      confirmToken: prev.confirmToken,
      confirmed: true,
      idempotencyKey: prev.idempotencyKey,
      draft: prev.draft
    })
    assert.equal(replay.deduplicated, true)
    assert.equal(replay.delivered, false)
    assert.equal(envNotDeliv.mockOrca.sent.length, beforeLen)

    // Refresh rotates snapshotRev and taskKey; readback using stable receiptKey + correlationId + dispatchId MUST NOT fail with task_not_found!
    const b1 = await envNotDeliv.runtime.handlers['board.read']({ force: true })
    assert.notEqual(b1.snapshotRev, b0.snapshotRev)
    const rb = await envNotDeliv.runtime.handlers['macHome.readback']({
      taskKey: row.taskKey, // intentionally old taskKey + stable receiptKey!
      receiptKey: row.receiptKey,
      snapshotRev: b1.snapshotRev,
      correlationId: sent.correlationId,
      dispatchId: sent.dispatchId
    })
    assert.equal(rb.ok, true)
    assert.equal(rb.delivered, false)
    assert.equal(rb.dispatchStatus, 'unknown_receipt')
    assert.equal(rb.readback.deliveryStage, 'not_found_in_readback')
    assert.equal(rb.readback.correlationMatched, false)

    const b2 = await envNotDeliv.runtime.handlers['board.read']({ force: true })
    const row2 = b2.rows.find((r) => r.receiptKey === row.receiptKey)
    assert.equal(row2.macDispatch.deliveryStage, 'not_found_in_readback')
    assert.equal(row2.macDispatch.needsReadback, true)
  } finally {
    await envNotDeliv.close()
  }

  // 2. Old turn `done` without `turnId` -> strictly `delivered_verified` (NOT `started_and_verified`)
  const envOldDone = await setupPaired036({
    sendTurnId: null,
    readLiveState: 'done',
    includeCorrInRead: true,
    assistantAfterCorr: false
  })
  try {
    const b0 = await envOldDone.runtime.handlers['board.read']({ force: true })
    const row = b0.rows[0]
    const prev = await envOldDone.runtime.handlers['macHome.preview']({ taskKey: row.taskKey, snapshotRev: b0.snapshotRev })
    const sent = await envOldDone.runtime.handlers['macHome.send']({
      confirmToken: prev.confirmToken,
      confirmed: true,
      idempotencyKey: prev.idempotencyKey,
      draft: prev.draft
    })
    assert.equal(sent.ok, true)
    assert.equal(sent.delivered, true)
    assert.equal(sent.readback.liveState, 'done')
    assert.equal(sent.readback.deliveryStage, 'delivered_verified')

    const b1 = await envOldDone.runtime.handlers['board.read']({ force: true })
    const row1 = b1.rows.find((r) => r.receiptKey === row.receiptKey)
    assert.equal(row1.macDispatch.deliveryStage, 'delivered_verified')
    assert.equal(row1.macDispatch.state, 'delivered')
  } finally {
    await envOldDone.close()
  }
})
