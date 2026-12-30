import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createJumpActions } from '../src/actions.mjs';
import { createBoardAggregator } from '../src/aggregator.mjs';
import { createIdentityManager } from '../src/identity.mjs';
import { createBoardServer } from '../src/server.mjs';
import { createLocalStateStore } from '../src/writes/store.mjs';

const HOME_CHAT_ID = '33333333-3333-4333-8333-333333333333';

test('HTTP server enforces loopback host/origin/CSRF boundaries and whitelisted jumps', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'board-sec-test-'));
  const taskFile = path.join(tmpDir, 'cross-project.md');
  fs.writeFileSync(taskFile, '# 跨项目待办\n## 待办\n- [ ] 测试任务 📅 2026-12-22\n  - 处理人：本人\n');

  const execCalls = [];
  const copiedTexts = [];
  const mockExec = async (cmd, args) => {
    execCalls.push({ cmd, args });
    return { stdout: '{}', stderr: '' };
  };
  const mockCopy = async (text) => {
    copiedTexts.push(text);
    return true;
  };

  const agg = createBoardAggregator({
    readObsidianTasks: () => ({
      status: { state: 'ok', label: '已同步', message: 'ok', updatedAt: new Date().toISOString() },
      tasks: [
        {
          id: 'obs_test1',
          file: 'cross-project.md',
          filePath: taskFile,
          lineNumber: 3,
          obsidianUri: 'obsidian://open?vault=WorkboardVault&file=tasks%2Fcross-project',
          project: '跨项目待办',
          title: '测试任务',
          done: false,
          completedToday: false,
          dueDate: '2026-12-22',
          dueBucket: 'today',
          dueLabel: '今日截止',
          ownerType: 'me',
          owners: ['本人'],
          ownerDisplay: '本人',
          isHeld: false,
          holdReasons: [],
          waitingDecision: false,
          decisionReasons: [],
          blocked: false,
          progressEvidence: []
        }
      ],
      exploreItems: [],
      reminderMap: {}
    }),
    readMacReminders: async () => ({
      status: { state: 'offline', label: '不可用', message: 'test offline', updatedAt: new Date().toISOString() },
      reminders: []
    }),
    readOrcaLocal: async () => ({
      status: { state: 'ok', label: '已连接', message: 'ok', updatedAt: new Date().toISOString(), activeCount: 0 },
      agentRecords: [],
      sessions: [
        {
          id: '33333333-3333-4333-8333-333333333333',
          node: 'mac',
          nodeLabel: 'Mac 助手',
          botName: 'mac 助手',
          environment: null,
          title: 'Home',
          home: true,
          closed: false
        }
      ],
      worktreeSessions: [
        {
          id: 'sess-hist-001',
          kind: 'worktree_chat',
          node: 'mac',
          nodeLabel: '示例工作区 · 示例任务',
          agent: 'codex',
          state: 'done',
          worktreeId: 'wt-1::/tmp/demo',
          workspace: '示例任务',
          repo: '示例工作区',
          title: '测试任务历史执行会话',
          lastAssistantMessage: '已完成测试任务初步核查',
          updatedAtMs: Date.now(),
          updatedAtLabel: '刚刚'
        }
      ],
      workspaces: [
        {
          id: 'wt-1::/tmp/demo',
          name: '示例任务',
          repo: '示例工作区',
          path: '/tmp/demo',
          kind: 'git'
        }
      ],
      macHomeTarget: {
        available: true,
        botName: 'mac 助手',
        chatId: HOME_CHAT_ID,
        title: 'Home',
        agent: 'codex',
        hostId: 'local',
        reason: null
      },
      miniEnvCandidate: null
    }),
    readOrcaMini: async () => ({
      status: { state: 'offline', label: 'Mini 离线', message: 'offline', updatedAt: new Date().toISOString() },
      agentRecords: [],
      sessions: []
    })
  });

  const actions = createJumpActions({
    execFn: mockExec,
    copyFn: mockCopy,
    tasksDir: tmpDir,
    requestAuthFn: async () => ({ ok: true, authStatus: 3, message: 'ok' })
  });
  const server = createBoardServer({ port: 0, host: '127.0.0.1', aggregator: agg, actions });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port, address } = server.address();
  assert.equal(address, '127.0.0.1');
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. Health & board work on loopback
    const h = await fetch(`${base}/api/health`);
    assert.equal(h.status, 200);
    const b = await fetch(`${base}/api/board`);
    assert.equal(b.status, 200);
    const bj = await b.json();
    assert.equal(bj.ok, true);
    assert.equal(bj.data.metrics.openTotal, 1);
    assert.equal(bj.data.metrics.conflictCount, null); // reminders offline -> null, NOT 0

    // 2. Cross-origin rejected
    const crossOrigin = await fetch(`${base}/api/board`, { headers: { Origin: 'https://evil.example' } });
    assert.equal(crossOrigin.status, 403);

    // 3. Cross-site Sec-Fetch-Site rejected
    const crossSite = await fetch(`${base}/api/board`, { headers: { 'Sec-Fetch-Site': 'cross-site' } });
    assert.equal(crossSite.status, 403);

    // 4. Path traversal rejected
    const trav = await fetch(`${base}/../config.mjs`);
    assert.equal(trav.status, 404);

    // 5. POST jump without CSRF header rejected
    const noCsrf = await fetch(`${base}/api/open/task`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ taskId: 'obs_test1', target: 'obsidian' })
    });
    assert.equal(noCsrf.status, 403);

    // 6. POST jump with unlisted taskId rejected
    const badId = await fetch(`${base}/api/open/task`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Local-Board-Action': '1' },
      body: JSON.stringify({ taskId: '/etc/passwd', target: 'obsidian' })
    });
    assert.equal(badId.status, 404);

    // 7. Whitelisted task Obsidian locate (open + search), Orca related session locate, and chat jump succeed cleanly
    const okObs = await fetch(`${base}/api/open/task`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Local-Board-Action': '1' },
      body: JSON.stringify({ taskId: 'obs_test1', target: 'obsidian' })
    });
    assert.equal(okObs.status, 200);
    const obsJ = await okObs.json();
    assert.equal(obsJ.locatedBy, 'obsidian_open_and_search');

    const okOrcaSess = await fetch(`${base}/api/open/task`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Local-Board-Action': '1' },
      body: JSON.stringify({ taskId: 'obs_test1', target: 'orca' })
    });
    assert.equal(okOrcaSess.status, 200);
    const orcaSessJ = await okOrcaSess.json();
    assert.equal(orcaSessJ.focusKind, 'worktree_activate');

    const okChat = await fetch(`${base}/api/open/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Local-Board-Action': '1' },
      body: JSON.stringify({ node: 'mac', chatId: '33333333-3333-4333-8333-333333333333' })
    });
    assert.equal(okChat.status, 200);
    assert.equal(execCalls[0].cmd, 'open');
    assert.match(execCalls[0].args[0], /^obsidian:\/\/open\?/);
    assert.equal(execCalls[1].cmd, 'open');
    assert.match(execCalls[1].args[0], /^obsidian:\/\/search\?/);
    assert.equal(execCalls[2].cmd, 'orca');
    assert.equal(execCalls[2].args[0], 'worktree');
    assert.equal(execCalls[3].cmd, 'orca');
    assert.equal(execCalls[3].args[0], 'bot');

    // 7.5 Old bypass route removed; new default send-to-mac-home enforces target lock, confirmation, anti-escape, dedup, audit & retry
    const oldRouteGone = await fetch(`${base}/api/tasks/start-from-task`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Local-Board-Action': '1',
        'X-Local-Board-Token': bj.csrfToken
      },
      body: JSON.stringify({ taskId: 'obs_test1', confirmed: true })
    });
    assert.equal(oldRouteGone.status, 404);

    // Official Home focus endpoint
    const okOpenHome = await fetch(`${base}/api/open/mac-home`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Local-Board-Action': '1' },
      body: '{}'
    });
    assert.equal(okOpenHome.status, 200);
    const openHomeJ = await okOpenHome.json();
    assert.equal(openHomeJ.focusKind, 'bot_home_open');
    const homeFocusCall = execCalls[execCalls.length - 1];
    assert.equal(homeFocusCall.cmd, 'orca');
    assert.deepEqual(homeFocusCall.args, ['bot', 'chats', 'open', HOME_CHAT_ID, '--bot', 'mac 助手', '--focus', '--json']);

    // 8. Reminders auth & settings endpoints enforce CSRF header and invoke hardcoded URI only
    const noCsrfAuth = await fetch(`${base}/api/open/reminders-auth`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}'
    });
    assert.equal(noCsrfAuth.status, 403);

    const okAuth = await fetch(`${base}/api/open/reminders-auth`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Local-Board-Action': '1' },
      body: '{}'
    });
    assert.equal(okAuth.status, 200);

    const okSettings = await fetch(`${base}/api/open/reminders-settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Local-Board-Action': '1' },
      body: '{}'
    });
    assert.equal(okSettings.status, 200);
    const settingsCall = execCalls[execCalls.length - 1];
    assert.equal(settingsCall.cmd, 'open');
    assert.equal(settingsCall.args[0], 'x-apple.systempreferences:com.apple.preference.security?Privacy_Reminders');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('identity manager probes fresh status on force, blocks unverified app switch, and writes valid plist once readable', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'board-id-test-'));
  const fakeAppExe = path.join(tmpDir, 'fake-app-bin');
  fs.writeFileSync(fakeAppExe, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const plistPath = path.join(tmpDir, 'local.workboard.work-board.plist');
  let mockAuthStatus = 0;
  let mockReadOk = false;

  const mockExec = async (cmd, args) => {
    if (cmd === 'open') {
      const outIdx = args.indexOf('--out');
      const outFile = outIdx >= 0 ? args[outIdx + 1] : null;
      if (args.includes('--reminders-status') && outFile) {
        fs.writeFileSync(
          outFile,
          JSON.stringify({
            ok: true,
            authStatus: mockAuthStatus,
            authorized: mockAuthStatus === 3,
            bundleId: 'local.workboard.personal-work-board',
            bundleName: '个人工作看板',
            pid: 99999,
            ppid: 1
          })
        );
      } else if (args.includes('--reminders-read') && outFile) {
        fs.writeFileSync(
          outFile,
          JSON.stringify(
            mockReadOk
              ? { ok: true, authStatus: 3, items: [{ id: 'x-apple-reminder://1', name: 'demo' }] }
              : { ok: false, error: 'permission_denied', authStatus: mockAuthStatus }
          )
        );
      }
      return { stdout: '', stderr: '' };
    }
    if (cmd === 'plutil') {
      return { stdout: 'OK', stderr: '' };
    }
    return { stdout: '', stderr: '' };
  };

  try {
    const im = createIdentityManager({
      execFn: mockExec,
      plistPath,
      appBundlePath: tmpDir,
      appExecutablePath: fakeAppExe,
      runDir: tmpDir
    });

    // 1. Unauthorized app reports authStatus=0, canSwitchToApp=false, and refuses switch
    const s0 = await im.getIdentitySummary({ forceProbe: true });
    assert.equal(s0.appAuthStatus, 0);
    assert.equal(s0.canSwitchToApp, false);
    const blocked0 = await im.switchLaunchAgentToApp({ scheduleReload: false });
    assert.equal(blocked0.ok, false);
    assert.equal(blocked0.statusCode, 409);

    // 2. Even if status flips to 3, forceProbe bypasses cache; switch still requires readable list
    mockAuthStatus = 3;
    const s1 = await im.getIdentitySummary({ forceProbe: true });
    assert.equal(s1.appAuthStatus, 3);
    assert.equal(s1.canSwitchToApp, true);
    const blockedRead = await im.switchLaunchAgentToApp({ scheduleReload: false });
    assert.equal(blockedRead.ok, false);
    assert.equal(blockedRead.statusCode, 409);

    // 3. Once independent LaunchServices read succeeds, switch writes AssociatedBundleIdentifiers plist
    mockReadOk = true;
    const switched = await im.switchLaunchAgentToApp({ scheduleReload: false });
    assert.equal(switched.ok, true);
    const xml = fs.readFileSync(plistPath, 'utf8');
    assert.match(xml, /AssociatedBundleIdentifiers/);
    assert.match(xml, /local\.workboard\.personal-work-board/);
    assert.match(xml, /--run-server/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('send-to-mac-home verifies local Home Chat, prevents misdelivery/duplicates/escape, handles failures/retry, and keeps audit secret-free', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'board-home-send-test-'));
  const taskFile = path.join(tmpDir, 'cross-project.md');
  fs.writeFileSync(taskFile, '# 跨项目待办\n## 待办\n- [ ] 验证发送到主助手 📅 2026-12-22\n  - 处理人：本人\n');

  const store = createLocalStateStore({ runDir: tmpDir });
  const execLog = [];
  let scenario = {
    botPaused: false,
    botMissing: false,
    homeChats: [{ id: HOME_CHAT_ID, title: 'Home', home: true, closed: false }],
    showHostId: 'local',
    showWorkspace: 'mac 助手',
    sendFailOnce: false,
    sendDelayMs: 0
  };
  let sendCount = 0;

  const mockExec = async (cmd, args) => {
    execLog.push({ cmd, args });
    if (cmd !== 'orca') return { stdout: '{}', stderr: '' };

    if (args[0] === 'bot' && args[1] === 'list') {
      const bots = scenario.botMissing
        ? [{ name: 'mini 助手', agent: 'codex', paused: false, server: { name: '192.0.2.10' }, chats: { count: 1, home: true } }]
        : [
            { name: 'mac 助手', agent: 'codex', paused: scenario.botPaused, chats: { count: 2, home: true } },
            { name: 'mini 助手', agent: 'codex', paused: false, server: { name: '192.0.2.10' }, chats: { count: 1, home: true } }
          ];
      return { stdout: JSON.stringify({ ok: true, result: { bots } }), stderr: '' };
    }

    if (args[0] === 'bot' && args[1] === 'chats' && args[2] === '--bot') {
      return { stdout: JSON.stringify({ ok: true, result: { chats: scenario.homeChats } }), stderr: '' };
    }

    if (args[0] === 'agent' && args[1] === 'show') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: {
            kind: 'chat',
            places: [
              {
                orcaSessionId: args[2],
                workspace: scenario.showWorkspace,
                hostId: scenario.showHostId,
                agent: 'codex'
              }
            ]
          }
        }),
        stderr: ''
      };
    }

    if (args[0] === 'agent' && args[1] === 'send') {
      if (scenario.sendDelayMs > 0) {
        await new Promise((r) => setTimeout(r, scenario.sendDelayMs));
      }
      sendCount += 1;
      if (scenario.sendFailOnce) {
        scenario.sendFailOnce = false;
        return {
          stdout: JSON.stringify({ ok: false, error: { code: 'daemon_busy', message: 'temporary timeout' } }),
          stderr: ''
        };
      }
      return {
        stdout: JSON.stringify({
          ok: true,
          id: `cli-req-${sendCount}`,
          result: { requestId: `req-home-${sendCount}`, turnId: `turn-${sendCount}`, status: 'accepted', accepted: true }
        }),
        stderr: ''
      };
    }

    if (args[0] === 'bot' && args[1] === 'chats' && args[2] === 'open') {
      return { stdout: JSON.stringify({ ok: true, result: { focused: true } }), stderr: '' };
    }

    throw new Error(`unexpected orca command: ${args.join(' ')}`);
  };

  const agg = createBoardAggregator({
    store,
    readObsidianTasks: () => ({
      status: { state: 'ok', label: '已同步', message: 'ok', updatedAt: new Date().toISOString() },
      tasks: [
        {
          id: 'obs_home_1',
          file: 'cross-project.md',
          filePath: taskFile,
          lineNumber: 3,
          obsidianUri: 'obsidian://open?vault=WorkboardVault&file=tasks%2Fcross-project',
          project: '跨项目待办',
          title: '验证发送到主助手',
          done: false,
          completedToday: false,
          dueDate: '2026-12-22',
          dueBucket: 'today',
          dueLabel: '今日截止',
          ownerType: 'me',
          owners: ['本人'],
          ownerDisplay: '本人',
          isHeld: false,
          holdReasons: [],
          waitingDecision: false,
          decisionReasons: [],
          blocked: false,
          progressEvidence: []
        }
      ],
      exploreItems: [],
      reminderMap: {}
    }),
    readMacReminders: async () => ({
      status: { state: 'offline', label: '不可用', message: 'test', updatedAt: new Date().toISOString() },
      reminders: []
    }),
    readOrcaLocal: async () => ({
      status: { state: 'ok', label: '已连接', message: 'ok', updatedAt: new Date().toISOString(), activeCount: 0 },
      agentRecords: [],
      sessions: [],
      worktreeSessions: [],
      workspaces: [],
      macHomeTarget: {
        available: true,
        botName: 'mac 助手',
        chatId: HOME_CHAT_ID,
        title: 'Home',
        agent: 'codex',
        hostId: 'local',
        reason: null
      },
      miniEnvCandidate: null
    }),
    readOrcaMini: async () => ({
      status: { state: 'offline', label: 'Mini 离线', message: 'offline', updatedAt: new Date().toISOString() },
      agentRecords: [],
      sessions: []
    })
  });

  const actions = createJumpActions({ execFn: mockExec, tasksDir: tmpDir, store });
  const server = createBoardServer({ port: 0, host: '127.0.0.1', aggregator: agg, actions });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    const bj = await (await fetch(`${base}/api/board`)).json();
    const token = bj.csrfToken;
    assert.equal(bj.data.macHomeTarget.available, true);
    assert.equal(bj.data.macHomeTarget.chatId, HOME_CHAT_ID);

    const postSend = (body, includeToken = true) =>
      fetch(`${base}/api/tasks/send-to-mac-home`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Local-Board-Action': '1',
          ...(includeToken ? { 'X-Local-Board-Token': token } : {})
        },
        body: JSON.stringify(body)
      });

    // 1. Missing CSRF token rejected
    assert.equal((await postSend({ taskId: 'obs_home_1', draft: 'hello', confirmed: true }, false)).status, 403);

    // 2. Missing explicit confirmation rejected
    const noConfirm = await postSend({ taskId: 'obs_home_1', draft: 'hello', confirmed: false });
    assert.equal(noConfirm.status, 400);
    assert.equal((await noConfirm.json()).code, 'CONFIRMATION_REQUIRED');

    // 3. Target/environment override attempts strictly blocked (403)
    for (const badOverride of [
      { targetBot: 'mini 助手' },
      { chatId: 'other-chat-id' },
      { environment: '192.0.2.10' },
      { worktreeId: 'wt-evil' }
    ]) {
      const r = await postSend({ taskId: 'obs_home_1', draft: 'hello', confirmed: true, ...badOverride });
      assert.equal(r.status, 403);
      assert.equal((await r.json()).code, 'FORBIDDEN_TARGET_OVERRIDE');
    }

    // 4. Bot unavailable / paused / ambiguous / wrong host blocked without calling agent send or forwarding
    scenario.botPaused = true;
    const pausedRes = await postSend({ taskId: 'obs_home_1', draft: '草稿A', confirmed: true });
    assert.equal(pausedRes.status, 503);
    assert.equal((await pausedRes.json()).code, 'BOT_PAUSED');
    scenario.botPaused = false;

    scenario.botMissing = true;
    const missingRes = await postSend({ taskId: 'obs_home_1', draft: '草稿A', confirmed: true });
    assert.equal(missingRes.status, 503);
    assert.equal((await missingRes.json()).code, 'BOT_UNAVAILABLE');
    scenario.botMissing = false;

    scenario.homeChats = [
      { id: HOME_CHAT_ID, title: 'Home', home: true, closed: false },
      { id: '22222222-2222-2222-2222-222222222222', title: 'Home2', home: true, closed: false }
    ];
    const ambigRes = await postSend({ taskId: 'obs_home_1', draft: '草稿A', confirmed: true });
    assert.equal(ambigRes.status, 409);
    assert.equal((await ambigRes.json()).code, 'TARGET_AMBIGUOUS');
    scenario.homeChats = [{ id: HOME_CHAT_ID, title: 'Home', home: true, closed: false }];

    scenario.showHostId = '192.0.2.10';
    const remoteRes = await postSend({ taskId: 'obs_home_1', draft: '草稿A', confirmed: true });
    assert.equal(remoteRes.status, 409);
    assert.equal((await remoteRes.json()).code, 'TARGET_VERIFICATION_FAILED');
    scenario.showHostId = 'local';

    assert.equal(
      execLog.filter((c) => c.args[0] === 'agent' && c.args[1] === 'send').length,
      0,
      'must never invoke agent send when target verification fails'
    );

    // 5. Verified send sanitizes leading '-' flag escape, calls official CLI, returns receipt, and keeps audit secret-free
    const secretDraft = '--force-secret-token=SECRET_SHOULD_NOT_BE_IN_AUDIT\n【任务】验证发送到主助手';
    const okRes = await postSend({ taskId: 'obs_home_1', draft: secretDraft, confirmed: true });
    assert.equal(okRes.status, 200);
    const okJ = await okRes.json();
    assert.equal(okJ.delivered, true);
    assert.equal(okJ.receipt.botName, 'mac 助手');
    assert.equal(okJ.receipt.chatId, HOME_CHAT_ID);
    assert.equal(okJ.receipt.hostId, 'local');
    assert.equal(okJ.receipt.requestId, 'req-home-1');

    const sendCall = execLog.find((c) => c.args[0] === 'agent' && c.args[1] === 'send');
    assert.ok(sendCall);
    assert.equal(sendCall.args[2], '--id');
    assert.equal(sendCall.args[3], `orca_session_id:${HOME_CHAT_ID}`);
    assert.equal(sendCall.args[4], '--text');
    assert.match(sendCall.args[5], /^【关联号】bd_[a-f0-9]{8}\n任务草稿：\n--force-secret-token=/, 'leading dash sanitized and short correlationId embedded');

    // Never creates chat or launches worker
    assert.equal(execLog.some((c) => c.args[1] === 'launch' || c.args[1] === 'create' || c.args[2] === 'new'), false);

    // Audit file records delivery metadata without storing draft body or secret string
    const auditRaw = fs.readFileSync(path.join(tmpDir, 'ops-history.json'), 'utf8');
    assert.equal(auditRaw.includes('SECRET_SHOULD_NOT_BE_IN_AUDIT'), false, 'audit must not contain draft body or secrets');
    assert.equal(auditRaw.includes('req-home-1'), true);
    assert.equal(auditRaw.includes('send_to_mac_home'), true);

    // 6. Immediate duplicate submission blocked (409 DUPLICATE_SUBMISSION)
    const dupRes = await postSend({ taskId: 'obs_home_1', draft: secretDraft, confirmed: true });
    assert.equal(dupRes.status, 409);
    assert.equal((await dupRes.json()).code, 'DUPLICATE_SUBMISSION');

    // 7. Concurrent in-flight identical submission blocked (409 SEND_IN_FLIGHT) even when forceResendConfirmed=true
    scenario.sendDelayMs = 80;
    const [p1, p2] = await Promise.all([
      postSend({ taskId: 'obs_home_1', draft: '并发草稿测试', confirmed: true, forceResendConfirmed: true }),
      postSend({ taskId: 'obs_home_1', draft: '并发草稿测试', confirmed: true, forceResendConfirmed: true })
    ]);
    scenario.sendDelayMs = 0;
    const statuses = [p1.status, p2.status].sort();
    assert.deepEqual(statuses, [200, 409]);

    // 8. Failure then retry with retryRequestId passes --retry-request and succeeds
    scenario.sendFailOnce = true;
    const failRes = await postSend({ taskId: 'obs_home_1', draft: '失败重试草稿', confirmed: true, forceResendConfirmed: true });
    assert.equal(failRes.status, 502);
    assert.equal((await failRes.json()).code, 'SEND_FAILED');

    const retryRes = await postSend({
      taskId: 'obs_home_1',
      draft: '失败重试草稿',
      confirmed: true,
      forceResendConfirmed: true,
      retryRequestId: 'retry-req-42'
    });
    assert.equal(retryRes.status, 200);
    const retryCall = execLog.filter((c) => c.args[0] === 'agent' && c.args[1] === 'send').at(-1);
    assert.ok(retryCall.args.includes('--retry-request'));
    assert.ok(retryCall.args.includes('retry-req-42'));
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
