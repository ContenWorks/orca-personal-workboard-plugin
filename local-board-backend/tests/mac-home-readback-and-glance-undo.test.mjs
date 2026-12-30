import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createBoardServer } from '../src/server.mjs';
import { createBoardAggregator } from '../src/aggregator.mjs';
import { createLocalStateStore } from '../src/writes/store.mjs';
import { createJumpActions } from '../src/actions.mjs';
import { readObsidianTasks } from '../src/sources/obsidian.mjs';
import { createTaskStatusService } from '../src/writes/task-status-service.mjs';
import { createControlledUpdateService } from '../src/writes/controlled-update-service.mjs';
import { createConflictService } from '../src/writes/conflict-service.mjs';

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'wb036-mac-home-'));
}

function makeSyntheticCrossMd() {
  return [
    '# 跨项目待办',
    '',
    '## 待办',
    '',
    '- [ ] [合成-036-A] 验证本机 Mac 助手投递回读与在等下一步 📅 2026-12-31',
    '  - 当前处理人：合成测试人甲',
    '  - 当前阶段：阶段一测试',
    '  - 阻塞：合成前置接口待确认',
    '  - 2026-12-29：合成进展基线保留验证',
    '  - 更新时间：2026-12-29 18:00',
    ''
  ].join('\n');
}

function createMockOrcaExec({
  botPaused = false,
  duplicateBot = false,
  homeChatCount = 1,
  wrongOwner = false,
  sendAccepted = true,
  sendStatus = 'accepted',
  sendTurnId = 'turn_036_xyz',
  sendMissingReceipt = false,
  sendTimeoutOnce = false,
  readLiveState = 'working',
  includeCorrInRead = true,
  assistantAfterCorr = false,
  secretOtherMessage = 'SECRET_UNRELATED_CHAT_LINE_DO_NOT_LEAK'
} = {}) {
  const sentMessages = [];
  const calls = [];
  let timedOut = false;

  const execFn = async (cmd, args) => {
    calls.push([cmd, ...args]);
    if (cmd !== 'orca') return { stdout: '{}', stderr: '' };
    if (args[0] === 'status') {
      return { stdout: JSON.stringify({ ok: true, result: { runtime: { reachable: true } } }), stderr: '' };
    }
    if (args[0] === 'bot' && args[1] === 'list') {
      const bots = [
        {
          id: 'bot-local-mac-001',
          name: 'mac 助手',
          agent: 'codex',
          paused: botPaused,
          chats: { count: 2, home: homeChatCount > 0 }
        },
        {
          id: 'bot-remote-mini-002',
          name: 'mini 助手',
          agent: 'codex',
          paused: false,
          server: { name: '192.0.2.10', on: '192.0.2.10' }
        }
      ];
      if (duplicateBot) {
        bots.push({
          id: 'bot-local-mac-dup',
          name: 'mac 助手',
          agent: 'codex',
          paused: false,
          chats: { count: 1, home: true }
        });
      }
      return { stdout: JSON.stringify({ ok: true, result: { bots } }), stderr: '' };
    }
    if (args[0] === 'bot' && args[1] === 'chats' && args[2] === 'open') {
      return { stdout: JSON.stringify({ ok: true, result: { opened: true, focused: true } }), stderr: '' };
    }
    if (args[0] === 'bot' && args[1] === 'chats') {
      const chats = [];
      for (let i = 0; i < homeChatCount; i++) {
        chats.push({
          id: i === 0 ? '11111111-2222-3333-4444-555555555555' : `22222222-2222-3333-4444-55555555555${i}`,
          home: true,
          closed: false,
          title: 'Home'
        });
      }
      return { stdout: JSON.stringify({ ok: true, result: { chats } }), stderr: '' };
    }
    if (args[0] === 'bot' && args[1] === 'item') {
      return { stdout: JSON.stringify({ ok: true, result: { items: [] } }), stderr: '' };
    }
    if (args[0] === 'orchestration') {
      return { stdout: JSON.stringify({ ok: true, result: { workers: [], messages: [] } }), stderr: '' };
    }
    if (args[0] === 'worktree') {
      return { stdout: JSON.stringify({ ok: true, result: { worktrees: [] } }), stderr: '' };
    }
    if (args[0] === 'agent' && args[1] === 'list') {
      return { stdout: JSON.stringify({ ok: true, result: { agents: [] } }), stderr: '' };
    }
    if (args[0] === 'agent' && args[1] === 'show') {
      const id = String(args[2] || '').replace(/^orca_session_id:/, '');
      return {
        stdout: JSON.stringify({
          ok: true,
          result: {
            kind: wrongOwner ? 'terminal' : 'chat',
            places: [
              {
                orcaSessionId: id,
                workspace: wrongOwner ? 'other-workspace' : 'mac 助手',
                hostId: 'local',
                agent: 'codex',
                state: readLiveState
              }
            ]
          }
        }),
        stderr: ''
      };
    }
    if (args[0] === 'agent' && args[1] === 'send') {
      const textIdx = args.indexOf('--text');
      const text = textIdx >= 0 ? args[textIdx + 1] : '';
      sentMessages.push(text);
      if (sendTimeoutOnce && !timedOut) {
        timedOut = true;
        const err = new Error('ETIMEDOUT while sending');
        err.code = 'ETIMEDOUT';
        err.orcaRequestId = 'req_timeout_retry_01';
        throw err;
      }
      if (sendMissingReceipt) {
        return { stdout: JSON.stringify({ ok: true, result: { status: 'unknown' } }), stderr: '' };
      }
      return {
        stdout: JSON.stringify({
          ok: true,
          id: 'cli_msg_001',
          result: {
            accepted: sendAccepted,
            status: sendStatus,
            requestId: 'req_036_abc123',
            turnId: sendAccepted ? sendTurnId : null
          }
        }),
        stderr: ''
      };
    }
    if (args[0] === 'agent' && args[1] === 'read') {
      const entries = [
        { role: 'user', text: secretOtherMessage },
        { role: 'assistant', text: 'PRIOR_TURN_FINISHED_REPLY' }
      ];
      if (includeCorrInRead && sentMessages.length) {
        entries.push({ role: 'user', text: sentMessages[sentMessages.length - 1] });
        if (assistantAfterCorr) {
          entries.push({ role: 'assistant', text: 'CURRENT_TURN_STARTED_ACK' });
        }
      }
      return {
        stdout: JSON.stringify({
          ok: true,
          result: {
            state: readLiveState,
            entries
          }
        }),
        stderr: ''
      };
    }
    return { stdout: JSON.stringify({ ok: true, result: {} }), stderr: '' };
  };

  return { execFn, sentMessages, calls };
}

async function startTestServer(tmpDir, mockOpts = {}) {
  const tasksDir = path.join(tmpDir, 'tasks');
  const runDir = path.join(tmpDir, '.run');
  fs.mkdirSync(tasksDir, { recursive: true });
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(tasksDir, 'cross-project.md'), makeSyntheticCrossMd(), 'utf8');

  const mockOrca = createMockOrcaExec(mockOpts);
  let remWriteCount = 0;
  const store = createLocalStateStore({ runDir });
  const readObs = ({ now = new Date() } = {}) => readObsidianTasks({ tasksDir, now });
  const remWriteFn = async () => {
    remWriteCount++;
    return { ok: true };
  };
  const aggregator = createBoardAggregator({
    store,
    identityManager: { getIdentitySummary: async () => ({ mode: 'app', appInstalled: true }) },
    readObsidianTasks: readObs,
    readMacReminders: async ({ now = new Date() } = {}) => ({
      status: { state: 'ok', label: '模拟提醒', updatedAt: now.toISOString() },
      reminders: []
    }),
    readOrcaLocal: async ({ now = new Date() } = {}) => {
      const bots = JSON.parse((await mockOrca.execFn('orca', ['bot', 'list', '--json'])).stdout).result.bots;
      const chats = JSON.parse((await mockOrca.execFn('orca', ['bot', 'chats', '--bot', 'mac 助手', '--json'])).stdout)
        .result.chats;
      const localMac = bots.filter((b) => b.name === 'mac 助手' && !b.server);
      const homes = chats.filter((c) => c.home === true && !c.closed);
      const avail = localMac.length === 1 && !localMac[0].paused && homes.length === 1;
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
          reason: avail ? null : 'mac 助手不可用'
        },
        miniEnvCandidate: null
      };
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
  });
  const taskStatusService = createTaskStatusService({
    aggregator,
    store,
    tasksDir,
    reminderWriteFn: remWriteFn,
    readObsidianTasksFn: readObs
  });
  const controlledUpdateService = createControlledUpdateService({
    aggregator,
    store,
    tasksDir,
    reminderWriteFn: remWriteFn,
    readObsidianTasksFn: readObs,
    enableControlledTaskUpdate: true
  });
  const conflictService = createConflictService({
    aggregator,
    store,
    tasksDir,
    reminderWriteFn: remWriteFn,
    taskStatusService,
    controlledUpdateService
  });
  const actions = createJumpActions({ tasksDir, store, execFn: mockOrca.execFn });
  const server = createBoardServer({
    port: 0,
    host: '127.0.0.1',
    aggregator,
    actions,
    taskStatusService,
    controlledUpdateService,
    conflictService,
    enableControlledTaskUpdate: true
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    csrfToken: server.csrfToken,
    tasksDir,
    mockOrca,
    getRemWriteCount: () => remWriteCount,
    close: () => new Promise((r) => server.close(r))
  };
}

async function postJson(baseUrl, csrfToken, pathname, body) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: baseUrl,
      'X-Local-Board-Action': '1',
      'X-Local-Board-Token': csrfToken
    },
    body: JSON.stringify(body)
  });
  return { status: res.status, json: await res.json() };
}

test('0.3.6 Mac Assistant send verifies acceptance + readback without leaking unrelated chat and blocks rejected delivery', async () => {
  const tmp1 = makeTmpDir();
  const s1 = await startTestServer(tmp1, { readLiveState: 'working', includeCorrInRead: true });
  try {
    const health = await (await fetch(`${s1.baseUrl}/api/health`)).json();
    assert.equal(health.macHomeCapabilities.supported, true);
    assert.equal(health.macHomeCapabilities.supportsReadback, true);
    assert.equal(health.macHomeCapabilities.forbidsSilentFallback, true);

    const b0 = await (await fetch(`${s1.baseUrl}/api/board?refresh=1`)).json();
    assert.equal(b0.data.macHomeTarget.botId, 'bot-local-mac-001');
    const task = b0.data.openTasks[0];

    const sendRes = await postJson(s1.baseUrl, s1.csrfToken, '/api/tasks/send-to-mac-home', {
      taskId: task.id,
      draft: '【关联号】bd_aabbccdd\n【任务】合成-036-A\n请开始处理',
      confirmed: true,
      correlationId: 'bd_aabbccdd'
    });
    assert.equal(sendRes.status, 200);
    assert.equal(sendRes.json.ok, true);
    assert.equal(sendRes.json.delivered, true);
    assert.equal(sendRes.json.target.botId, 'bot-local-mac-001');
    assert.equal(sendRes.json.target.chatId, '11111111-2222-3333-4444-555555555555');
    assert.equal(sendRes.json.readback.targetVerified, true);
    assert.equal(sendRes.json.readback.correlationMatched, true);
    assert.equal(sendRes.json.readback.liveState, 'working');
    assert.equal(sendRes.json.readback.deliveryStage, 'started_and_verified');
    assert.equal(JSON.stringify(sendRes.json).includes('SECRET_UNRELATED_CHAT_LINE_DO_NOT_LEAK'), false);

    // Duplicate send without forceResendConfirmed MUST be blocked (409)
    const dupRes = await postJson(s1.baseUrl, s1.csrfToken, '/api/tasks/send-to-mac-home', {
      taskId: task.id,
      draft: '【关联号】bd_aabbccdd\n【任务】合成-036-A\n请开始处理',
      confirmed: true
    });
    assert.equal(dupRes.status, 409);
    assert.equal(dupRes.json.ok, false);

    // On-demand readback endpoint requires CSRF and verifies target & delivery/start status
    const noCsrf = await fetch(`${s1.baseUrl}/api/tasks/mac-home-readback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: s1.baseUrl, 'X-Local-Board-Action': '1' },
      body: JSON.stringify({ taskId: task.id })
    });
    assert.equal(noCsrf.status, 403);

    const rbRes = await postJson(s1.baseUrl, s1.csrfToken, '/api/tasks/mac-home-readback', {
      taskId: task.id,
      correlationId: 'bd_aabbccdd'
    });
    assert.equal(rbRes.status, 200);
    assert.equal(rbRes.json.ok, true);
    assert.equal(rbRes.json.readback.deliveryStage, 'started_and_verified');
    assert.equal(rbRes.json.readback.correlationMatched, true);
    assert.equal(JSON.stringify(rbRes.json).includes('SECRET_UNRELATED_CHAT_LINE_DO_NOT_LEAK'), false);
  } finally {
    await s1.close();
    fs.rmSync(tmp1, { recursive: true, force: true });
  }

  // Rejected acceptance MUST fail explicitly (502 DELIVERY_NOT_ACCEPTED), NEVER report delivered
  const tmp2 = makeTmpDir();
  const s2 = await startTestServer(tmp2, { sendAccepted: false, sendStatus: 'rejected' });
  try {
    const b0 = await (await fetch(`${s2.baseUrl}/api/board?refresh=1`)).json();
    const task = b0.data.openTasks[0];
    const rej = await postJson(s2.baseUrl, s2.csrfToken, '/api/tasks/send-to-mac-home', {
      taskId: task.id,
      draft: '【关联号】bd_11223344\n测试拒收',
      confirmed: true,
      correlationId: 'bd_11223344'
    });
    assert.equal(rej.status, 502);
    assert.equal(rej.json.ok, false);
    assert.equal(rej.json.delivered, false);
    assert.equal(rej.json.code, 'DELIVERY_NOT_ACCEPTED');
  } finally {
    await s2.close();
    fs.rmSync(tmp2, { recursive: true, force: true });
  }
});

test('0.3.6 timeout unknown_receipt resolves via mac-home-readback and ambiguous/paused bot blocks without fallback', async () => {
  const tmp1 = makeTmpDir();
  const s1 = await startTestServer(tmp1, { sendTimeoutOnce: true, includeCorrInRead: true, readLiveState: 'working' });
  try {
    const b0 = await (await fetch(`${s1.baseUrl}/api/board?refresh=1`)).json();
    const task = b0.data.openTasks[0];
    const tOut = await postJson(s1.baseUrl, s1.csrfToken, '/api/tasks/send-to-mac-home', {
      taskId: task.id,
      draft: '【关联号】bd_55667788\n超时回读验证',
      confirmed: true,
      correlationId: 'bd_55667788'
    });
    assert.equal(tOut.status, 504);
    assert.equal(tOut.json.code, 'UNKNOWN_RECEIPT');
    assert.equal(tOut.json.unknownReceipt, true);

    // Blind resend without matching retryRequestId or forceResendConfirmed MUST be blocked (409)
    const blockedResend = await postJson(s1.baseUrl, s1.csrfToken, '/api/tasks/send-to-mac-home', {
      taskId: task.id,
      draft: '【关联号】bd_55667788\n超时回读验证',
      confirmed: true
    });
    assert.equal(blockedResend.status, 409);
    assert.equal(blockedResend.json.code, 'UNKNOWN_RECEIPT_PENDING');

    // Readback detects correlationId in Home Chat history and reconciles unknown_receipt -> delivered
    const rb = await postJson(s1.baseUrl, s1.csrfToken, '/api/tasks/mac-home-readback', {
      taskId: task.id,
      correlationId: 'bd_55667788'
    });
    assert.equal(rb.status, 200);
    assert.equal(rb.json.dispatchStatus, 'delivered');
    assert.equal(rb.json.readback.correlationMatched, true);
  } finally {
    await s1.close();
    fs.rmSync(tmp1, { recursive: true, force: true });
  }

  // Wrong owner / ambiguous Home Chat MUST fail closed without falling back
  const tmp2 = makeTmpDir();
  const s2 = await startTestServer(tmp2, { wrongOwner: true });
  try {
    const b0 = await (await fetch(`${s2.baseUrl}/api/board?refresh=1`)).json();
    const task = b0.data.openTasks[0];
    const fail = await postJson(s2.baseUrl, s2.csrfToken, '/api/tasks/send-to-mac-home', {
      taskId: task.id,
      draft: '【关联号】bd_99887766\n归属不匹配阻断测试',
      confirmed: true
    });
    assert.equal(fail.status, 409);
    assert.equal(fail.json.code, 'TARGET_VERIFICATION_FAILED');
    assert.equal(s2.mockOrca.sentMessages.length, 0);
  } finally {
    await s2.close();
    fs.rmSync(tmp2, { recursive: true, force: true });
  }
});

test('0.3.6 inline setWaitingFor / setNextAfterCondition add, modify, clear, and undo preserve all other task fields with zero reminder writes', async () => {
  const tmp = makeTmpDir();
  const s = await startTestServer(tmp);
  try {
    const mdPath = path.join(s.tasksDir, 'cross-project.md');
    const initialMd = fs.readFileSync(mdPath, 'utf8');
    const b0 = await (await fetch(`${s.baseUrl}/api/board?refresh=1`)).json();
    let task = b0.data.openTasks[0];
    assert.equal(task.explicitWaitingFor, null);
    assert.equal(task.explicitNextAfterCondition, null);

    // 1. Add waitingFor
    const addW = await postJson(s.baseUrl, s.csrfToken, '/api/tasks/update', {
      taskId: task.id,
      expectedBlockHash: task.blockHash,
      expectedFileHash: task.fileHash,
      patch: { setWaitingFor: '等待接口联调反馈' }
    });
    assert.equal(addW.status, 200);
    assert.equal(addW.json.canUndo, true);
    assert.equal(s.getRemWriteCount(), 0);
    task = addW.json.boardData.openTasks[0];
    assert.equal(task.explicitWaitingFor, '等待接口联调反馈');

    // 2. Add nextAfterCondition
    const addN = await postJson(s.baseUrl, s.csrfToken, '/api/tasks/update', {
      taskId: task.id,
      expectedBlockHash: task.blockHash,
      expectedFileHash: task.fileHash,
      patch: { setNextAfterCondition: '启动全量回归测试' }
    });
    assert.equal(addN.status, 200);
    assert.equal(s.getRemWriteCount(), 0);
    task = addN.json.boardData.openTasks[0];
    assert.equal(task.explicitNextAfterCondition, '启动全量回归测试');

    // 3. Clear waitingFor -> removes line while preserving all other fields
    const clearW = await postJson(s.baseUrl, s.csrfToken, '/api/tasks/update', {
      taskId: task.id,
      expectedBlockHash: task.blockHash,
      expectedFileHash: task.fileHash,
      patch: { setWaitingFor: '' }
    });
    assert.equal(clearW.status, 200);
    assert.equal(clearW.json.canUndo, true);
    assert.equal(s.getRemWriteCount(), 0);
    const mdAfterClear = fs.readFileSync(mdPath, 'utf8');
    assert.doesNotMatch(mdAfterClear, /在等什么：/);
    assert.match(mdAfterClear, /达到条件后的下一步：启动全量回归测试/);
    assert.match(mdAfterClear, /当前处理人：合成测试人甲/);
    assert.match(mdAfterClear, /当前阶段：阶段一测试/);
    assert.match(mdAfterClear, /阻塞：合成前置接口待确认/);
    assert.match(mdAfterClear, /2026-12-29：合成进展基线保留验证/);

    // 4. Undo clearW -> restores waitingFor while still keeping nextAfterCondition & all other fields!
    const undoClear = await postJson(s.baseUrl, s.csrfToken, '/api/ops/undo', { opId: clearW.json.opId });
    assert.equal(undoClear.status, 200);
    assert.equal(undoClear.json.ok, true);
    const mdAfterUndoClear = fs.readFileSync(mdPath, 'utf8');
    assert.match(mdAfterUndoClear, /在等什么：等待接口联调反馈/);
    assert.match(mdAfterUndoClear, /达到条件后的下一步：启动全量回归测试/);
    assert.match(mdAfterUndoClear, /当前处理人：合成测试人甲/);

    // 5. Undo addN and addW -> restores exact initial markdown!
    const undoN = await postJson(s.baseUrl, s.csrfToken, '/api/ops/undo', { opId: addN.json.opId });
    assert.equal(undoN.status, 200);
    const undoW = await postJson(s.baseUrl, s.csrfToken, '/api/ops/undo', { opId: addW.json.opId });
    assert.equal(undoW.status, 200);
    assert.equal(fs.readFileSync(mdPath, 'utf8'), initialMd);
    assert.equal(s.getRemWriteCount(), 0);
  } finally {
    await s.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('0.3.7 P1-1 & P1-2 regressions: unconfirmed timeout with retryRequestId NEVER claims delivered, and old done state without turnId NEVER claims started', async () => {
  // P1-1A: Timeout NOT delivered (idle, retryRequestId present, receipt=null, correlationMatched=false)
  const tmp1 = makeTmpDir();
  const s1 = await startTestServer(tmp1, {
    sendTimeoutOnce: true,
    includeCorrInRead: false,
    readLiveState: 'idle'
  });
  try {
    const health = await (await fetch(`${s1.baseUrl}/api/health`)).json();
    assert.equal(health.macHomeCapabilities.readbackContractVersion, 2);
    assert.equal(health.macHomeCapabilities.strictUnconfirmedTimeout, true);

    const b0 = await (await fetch(`${s1.baseUrl}/api/board?refresh=1`)).json();
    const task = b0.data.openTasks[0];
    const tOut = await postJson(s1.baseUrl, s1.csrfToken, '/api/tasks/send-to-mac-home', {
      taskId: task.id,
      draft: '【关联号】bd_a1b2c3d4\n超时未送达验证',
      confirmed: true,
      correlationId: 'bd_a1b2c3d4'
    });
    assert.equal(tOut.status, 504);
    assert.equal(tOut.json.code, 'UNKNOWN_RECEIPT');
    assert.equal(tOut.json.retryRequestId, 'req_timeout_retry_01');

    const rb = await postJson(s1.baseUrl, s1.csrfToken, '/api/tasks/mac-home-readback', {
      taskId: task.id,
      correlationId: 'bd_a1b2c3d4'
    });
    assert.equal(rb.status, 200);
    assert.equal(rb.json.delivered, false);
    assert.equal(rb.json.dispatchStatus, 'unknown_receipt');
    assert.equal(rb.json.readback.correlationMatched, false);
    assert.equal(rb.json.readback.requestId, null, 'Unconfirmed retryRequestId MUST NOT populate readback.requestId');
    assert.equal(rb.json.readback.deliveryStage, 'not_found_in_readback');
    assert.match(rb.json.message, /未在 Home Chat 近期记录中发现/);
    assert.doesNotMatch(rb.json.message, /已验证送达/);
  } finally {
    await s1.close();
    fs.rmSync(tmp1, { recursive: true, force: true });
  }

  // P1-1B: Timeout NOT delivered even when Home Chat happens to be working on another task -> STILL not_found_in_readback!
  const tmp1b = makeTmpDir();
  const s1b = await startTestServer(tmp1b, {
    sendTimeoutOnce: true,
    includeCorrInRead: false,
    readLiveState: 'working'
  });
  try {
    const b0 = await (await fetch(`${s1b.baseUrl}/api/board?refresh=1`)).json();
    const task = b0.data.openTasks[0];
    const tOut = await postJson(s1b.baseUrl, s1b.csrfToken, '/api/tasks/send-to-mac-home', {
      taskId: task.id,
      draft: '【关联号】bd_a1b2c3d5\n忙态超时未送达验证',
      confirmed: true,
      correlationId: 'bd_a1b2c3d5'
    });
    assert.equal(tOut.status, 504);
    const rb = await postJson(s1b.baseUrl, s1b.csrfToken, '/api/tasks/mac-home-readback', {
      taskId: task.id,
      correlationId: 'bd_a1b2c3d5'
    });
    assert.equal(rb.status, 200);
    assert.equal(rb.json.delivered, false);
    assert.equal(rb.json.dispatchStatus, 'unknown_receipt');
    assert.equal(rb.json.readback.deliveryStage, 'not_found_in_readback');
  } finally {
    await s1b.close();
    fs.rmSync(tmp1b, { recursive: true, force: true });
  }

  // P1-2A: Old turn finished (`done`) + new message delivered WITHOUT `turnId` and WITHOUT assistant entry after corr -> MUST stay `delivered_verified`!
  const tmp2 = makeTmpDir();
  const s2 = await startTestServer(tmp2, {
    sendTurnId: null,
    readLiveState: 'done',
    includeCorrInRead: true,
    assistantAfterCorr: false
  });
  try {
    const b0 = await (await fetch(`${s2.baseUrl}/api/board?refresh=1`)).json();
    const task = b0.data.openTasks[0];
    const sendRes = await postJson(s2.baseUrl, s2.csrfToken, '/api/tasks/send-to-mac-home', {
      taskId: task.id,
      draft: '【关联号】bd_d0d0d0d0\n旧轮完成态送达未开始验证',
      confirmed: true,
      correlationId: 'bd_d0d0d0d0'
    });
    assert.equal(sendRes.status, 200);
    assert.equal(sendRes.json.delivered, true);
    assert.equal(sendRes.json.readback.liveState, 'done');
    assert.equal(sendRes.json.readback.correlationMatched, true);
    assert.equal(sendRes.json.readback.hasResponseAfterCorrelation, false);
    assert.equal(sendRes.json.readback.deliveryStage, 'delivered_verified', 'Old done state without turnId MUST NOT claim started_and_verified');

    const rb = await postJson(s2.baseUrl, s2.csrfToken, '/api/tasks/mac-home-readback', {
      taskId: task.id,
      correlationId: 'bd_d0d0d0d0'
    });
    assert.equal(rb.status, 200);
    assert.equal(rb.json.readback.deliveryStage, 'delivered_verified');
  } finally {
    await s2.close();
    fs.rmSync(tmp2, { recursive: true, force: true });
  }

  // P1-2B: `done` state WITH post-correlation assistant reply (or bound `turnId`) legitimately reports `started_and_verified`!
  const tmp3 = makeTmpDir();
  const s3 = await startTestServer(tmp3, {
    sendTurnId: null,
    readLiveState: 'done',
    includeCorrInRead: true,
    assistantAfterCorr: true
  });
  try {
    const b0 = await (await fetch(`${s3.baseUrl}/api/board?refresh=1`)).json();
    const task = b0.data.openTasks[0];
    const sendRes = await postJson(s3.baseUrl, s3.csrfToken, '/api/tasks/send-to-mac-home', {
      taskId: task.id,
      draft: '【关联号】bd_e0e0e0e0\n新轮已有回复验证',
      confirmed: true,
      correlationId: 'bd_e0e0e0e0'
    });
    assert.equal(sendRes.status, 200);
    assert.equal(sendRes.json.readback.hasResponseAfterCorrelation, true);
    assert.equal(sendRes.json.readback.deliveryStage, 'started_and_verified');
  } finally {
    await s3.close();
    fs.rmSync(tmp3, { recursive: true, force: true });
  }
});
