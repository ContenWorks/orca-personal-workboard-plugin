import assert from 'node:assert/strict'
import test from 'node:test'
import { projectBoardSnapshot } from '../../lib/board-bridge.mjs'
import { createOrcaAdapter } from '../../lib/orca-adapter.mjs'
import { openAssociatedSession } from '../../lib/session-opener.mjs'

function makeSnapshot(tasks, workspaces = [{ id: 'ws-local-1', name: '主工作区', repo: 'Demo', kind: 'worktree' }]) {
  return {
    ok: true,
    data: {
      generatedAt: '2026-12-30T08:00:00.000Z',
      sources: { obsidian: { state: 'ok' } },
      workspaces,
      decisionItems: [],
      openTasks: tasks,
      doneTodayTasks: []
    }
  }
}

function baseTask(overrides = {}) {
  return {
    id: 'obs_task_1',
    sourceKey: 'src_task_1',
    file: 'demo-a.md',
    lineNumber: 5,
    done: false,
    title: '合成任务：路由网关验证',
    project: '示例甲',
    ownerType: 'me',
    ownerDisplay: '本人',
    blocked: false,
    isHeld: false,
    blockHash: '0123456789abcdef',
    actionState: 'active',
    actionStateLabel: '待推进',
    stage: '第二阶段验证',
    dispatchSummary: { orcaReadable: true, linkedExecution: null, candidateExecutions: [] },
    ...overrides
  }
}

test('Feature 1: Official 4318 bot_item structured session opens workspace natively via Host API without CLI bridge', async () => {
  const sessUuid = '11111111-2222-3333-4444-555555555555'
  const projected = projectBoardSnapshot(
    makeSnapshot([
      baseTask({
        dispatchSummary: {
          orcaReadable: true,
          linkedExecution: {
            targetKind: 'bot_item',
            targetId: 'bot_mac_item_103',
            liveFound: true,
            node: 'mac',
            matchMode: 'correlation_id',
            correlationId: 'bd_99887766',
            worktreeId: 'ws-local-1',
            terminalId: `orca_session_id:${sessUuid}`,
            executionSessionId: sessUuid,
            chatId: 'bot-home-chat-999',
            botName: 'mac 助手',
            title: '结构化聊天执行会话（含超长标题）' + '测试'.repeat(60),
            statusLabel: '运行中'
          }
        }
      })
    ])
  )

  const row = projected.publicBoard.rows[0]
  assert.equal(row.stageNote, '第二阶段验证', 'stage field must project cleanly to stageNote')
  assert.equal(row.session.kind, 'worktree_chat')
  assert.equal(row.session.locateScope, 'workspace_only')
  assert.equal(row.session.requiresCliBridge, false)
  assert.ok(row.session.label.length <= 80)

  let openedWs = null
  const adapter = createOrcaAdapter({
    host: {
      has: (m) => ['workspace.list', 'workspace.open'].includes(m),
      call: async (m, params) => {
        if (m === 'workspace.list') {
          return { workspaces: [{ id: 'ws-local-1', kind: 'worktree', name: '主工作区', hostId: 'local' }], truncated: false }
        }
        if (m === 'workspace.open') {
          openedWs = params.workspaceId
          return { opened: true }
        }
        throw new Error(`unexpected host call ${m}`)
      }
    },
    grantedCapabilities: ['workspace:read', 'workspace:write', 'agent:read']
  })

  const res = await openAssociatedSession({
    input: { taskKey: row.taskKey, sessionHandle: row.session.handle, snapshotRev: projected.publicBoard.snapshotRev },
    snapshotState: projected.snapshotState,
    orcaAdapter: adapter
  })
  assert.equal(res.ok, true)
  assert.equal(res.locateScope, 'workspace_only')
  assert.equal(res.verifiedLive, true)
  assert.equal(openedWs, 'ws-local-1')
})

test('Feature 1: bot_chat associated session routes via pinned loopback /api/open/chat without CLI bridge and fails closed when stale', async () => {
  const projected = projectBoardSnapshot(
    makeSnapshot([
      baseTask({
        dispatchSummary: {
          orcaReadable: true,
          linkedExecution: {
            targetKind: 'bot_chat',
            targetId: 'chat-assoc-001',
            liveFound: true,
            node: 'mac',
            matchMode: 'explicit_link',
            chatId: 'chat-assoc-001',
            botName: 'mac 助手',
            title: '关联 Bot 讨论会话'
          }
        }
      })
    ])
  )

  const row = projected.publicBoard.rows[0]
  assert.equal(row.session.kind, 'bot_chat')
  assert.equal(row.session.locateScope, 'bot_chat_tab')
  assert.equal(row.session.requiresCliBridge, false)

  let posted = null
  const okRes = await openAssociatedSession({
    input: { taskKey: row.taskKey, sessionHandle: row.session.handle, snapshotRev: projected.publicBoard.snapshotRev },
    snapshotState: projected.snapshotState,
    orcaAdapter: createOrcaAdapter({ host: null }),
    postBoardActionFn: async (_opts, req) => {
      posted = req
      return { statusCode: 200, json: { ok: true, message: '已聚焦关联 Bot 会话' } }
    }
  })
  assert.equal(okRes.ok, true)
  assert.equal(okRes.locateScope, 'bot_chat_tab')
  assert.equal(posted.pathname, '/api/open/chat')
  assert.deepEqual(posted.payload, { node: 'mac', chatId: 'chat-assoc-001' })

  const staleRes = await openAssociatedSession({
    input: { taskKey: row.taskKey, sessionHandle: row.session.handle, snapshotRev: projected.publicBoard.snapshotRev },
    snapshotState: projected.snapshotState,
    orcaAdapter: createOrcaAdapter({ host: null }),
    postBoardActionFn: async () => ({ statusCode: 404, json: { ok: false, error: '未找到白名单会话' } })
  })
  assert.equal(staleRes.ok, false)
  assert.equal(staleRes.code, 'session_stale')
})

test('Feature 1: Terminal associated session enforces live agent match, mismatch/truncation fail-closed, and Host API focus', async () => {
  const projected = projectBoardSnapshot(
    makeSnapshot([
      baseTask({
        dispatchSummary: {
          orcaReadable: true,
          linkedExecution: {
            targetKind: 'bot_item',
            targetId: 'bot_mac_term_1',
            liveFound: true,
            node: 'mac',
            matchMode: 'correlation_id',
            worktreeId: 'ws-local-1',
            terminalId: 'term_live_88',
            workerAgent: 'codex',
            workerLiveness: 'live',
            title: '关联终端执行'
          }
        }
      })
    ])
  )

  const row = projected.publicBoard.rows[0]
  assert.equal(row.session.kind, 'terminal')
  let mode = 'plain_shell'
  const adapter = createOrcaAdapter({
    host: {
      has: () => true,
      call: async (m) => {
        if (m === 'workspace.list') {
          return { workspaces: [{ id: 'ws-local-1', kind: 'worktree', name: '主工作区', hostId: 'local' }], truncated: false }
        }
        if (m === 'terminal.list') {
          if (mode === 'truncated') return { terminals: [], truncated: true }
          return { terminals: [{ id: 'term_live_88', title: 'Codex' }], truncated: false }
        }
        if (m === 'agents.list') {
          if (mode === 'plain_shell') return { agents: [] }
          if (mode === 'wrong_agent') {
            return { agents: [{ terminalId: 'term_live_88', agent: 'claude', state: 'working' }] }
          }
          return { agents: [{ terminalId: 'term_live_88', agent: 'codex', state: 'working' }] }
        }
        if (m === 'terminal.focus') return { focused: true }
        throw new Error(`unexpected ${m}`)
      }
    },
    grantedCapabilities: ['workspace:read', 'workspace:write', 'agent:read']
  })

  const r1 = await openAssociatedSession({
    input: { taskKey: row.taskKey, sessionHandle: row.session.handle, snapshotRev: projected.publicBoard.snapshotRev },
    snapshotState: projected.snapshotState,
    orcaAdapter: adapter
  })
  assert.equal(r1.code, 'session_stale')

  mode = 'wrong_agent'
  const r2 = await openAssociatedSession({
    input: { taskKey: row.taskKey, sessionHandle: row.session.handle, snapshotRev: projected.publicBoard.snapshotRev },
    snapshotState: projected.snapshotState,
    orcaAdapter: adapter
  })
  assert.equal(r2.code, 'session_mismatch')

  mode = 'truncated'
  const r3 = await openAssociatedSession({
    input: { taskKey: row.taskKey, sessionHandle: row.session.handle, snapshotRev: projected.publicBoard.snapshotRev },
    snapshotState: projected.snapshotState,
    orcaAdapter: adapter
  })
  assert.equal(r3.code, 'list_truncated_unverifiable')

  mode = 'ok'
  const r4 = await openAssociatedSession({
    input: { taskKey: row.taskKey, sessionHandle: row.session.handle, snapshotRev: projected.publicBoard.snapshotRev },
    snapshotState: projected.snapshotState,
    orcaAdapter: adapter
  })
  assert.equal(r4.ok, true)
  assert.equal(r4.locateScope, 'terminal_pane')
})
