import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createBoardAggregator } from '../src/aggregator.mjs';
import { createBoardServer } from '../src/server.mjs';
import { readObsidianTasks } from '../src/sources/obsidian.mjs';
import { reminderSnapshotHash } from '../src/sources/reconcile.mjs';
import { createConflictService } from '../src/writes/conflict-service.mjs';
import { createControlledUpdateService } from '../src/writes/controlled-update-service.mjs';
import { createLocalStateStore } from '../src/writes/store.mjs';
import { createTaskStatusService } from '../src/writes/task-status-service.mjs';

// 2026-12-29 18:45 Asia/Shanghai
const FIXED_NOW = () => new Date('2026-12-29T10:45:00.000Z');

const SYNTH_MD = `# 示例甲 待办

更新时间：2026-12-29

## 待办

- [ ] 合成线下关单任务A：灰度切换评审 📅 2026-12-30 ⏳ 2026-12-28
  - 当前处理人：本人
  - 2026-12-27：待与研发确认回滚窗口。

- [ ] 合成快速完成任务B：同步文档版本号 📅 2026-12-29
  - 当前处理人：本人

- [ ] 合成老任务C无子项无处理人 🛫 2026-12-20 📅 2026-12-31

- [x] 合成老已完成任务D无补录 📅 2026-12-24 ✅ 2026-12-25
  - 当前处理人：李四
  - 2026-12-24：方案讨论中。

- [ ] 合成敏感词重开任务E：上游方案对齐 📅 2026-12-30
  - 当前处理人：本人
  - 2026-12-28：等待接口说明。

## 探索研究

- 合成探索项F：不参与待办关单
  - 核心问题：验证不会被关单接口修改
`;

function createMockReminderStore() {
  const items = new Map([
    [
      'x-apple-reminder://REM-CLOSE-A',
      {
        id: 'x-apple-reminder://REM-CLOSE-A',
        name: '示例甲｜合成线下关单任务A：灰度切换评审',
        shortTitle: '合成线下关单任务A：灰度切换评审',
        projectPrefix: '示例甲',
        completed: false,
        completedDate: null,
        dueDate: '2026-12-30',
        body: '处理人：本人。合成隔离测试提醒。',
        owners: ['本人'],
        modificationDate: '2026-12-29T01:00:00.000Z'
      }
    ],
    [
      'x-apple-reminder://REM-CLOSE-D',
      {
        id: 'x-apple-reminder://REM-CLOSE-D',
        name: '示例甲｜合成老已完成任务D无补录',
        shortTitle: '合成老已完成任务D无补录',
        projectPrefix: '示例甲',
        completed: true,
        completedDate: '2026-12-25',
        dueDate: '2026-12-24',
        body: '处理人：李四。',
        owners: ['李四'],
        modificationDate: '2026-12-25T02:00:00.000Z'
      }
    ]
  ]);
  let failNext = null;
  const writeCalls = [];
  return {
    writeCalls,
    setFailNext(err) {
      failNext = err;
    },
    get(id) {
      return items.has(id) ? structuredClone(items.get(id)) : null;
    },
    mutateExternal(id, fn) {
      if (items.has(id)) fn(items.get(id));
    },
    readFn: async ({ now = FIXED_NOW() } = {}) => ({
      status: { state: 'ok', label: '已同步', message: 'ok', updatedAt: now.toISOString() },
      reminders: [...items.values()].map((r) => structuredClone(r))
    }),
    writeFn: async (patch) => {
      writeCalls.push(structuredClone(patch));
      if (failNext) {
        const err = failNext;
        failNext = null;
        throw err;
      }
      const cur = items.get(patch.id);
      if (!cur) throw Object.assign(new Error('not found'), { statusCode: 404 });
      const before = structuredClone(cur);
      if (typeof patch.setCompleted === 'boolean') {
        cur.completed = patch.setCompleted;
        cur.completedDate = patch.setCompleted ? '2026-12-29' : null;
      }
      if (typeof patch.setBody === 'string') {
        cur.body = patch.setBody;
      }
      const after = structuredClone(cur);
      return { ok: true, op: 'update', before, after };
    }
  };
}

function rawHttp({ port, method, pathname, headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: pathname, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {
          json = null;
        }
        resolve({ statusCode: res.statusCode, headers: res.headers, json, text });
      });
    });
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

async function setupEnv({ enableControlledTaskUpdate = true, existing = null, nowFn = FIXED_NOW } = {}) {
  const ownTmp = !existing;
  const tmpDir = existing ? existing.tmpDir : fs.mkdtempSync(path.join(os.tmpdir(), 'closeout-test-'));
  const tasksDir = path.join(tmpDir, 'tasks');
  const runDir = path.join(tmpDir, 'run');
  if (ownTmp) {
    fs.mkdirSync(tasksDir, { recursive: true });
    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(path.join(tasksDir, 'demo-a.md'), SYNTH_MD, 'utf8');
    fs.writeFileSync(
      path.join(tasksDir, 'reminder-map.json'),
      JSON.stringify({
        '示例甲｜合成线下关单任务A：灰度切换评审': '合成线下关单任务A：灰度切换评审',
        '示例甲｜合成老已完成任务D无补录': '合成老已完成任务D无补录'
      }),
      'utf8'
    );
    // Seed a legacy ops-history.json record without idempotencyKey/closeoutMeta to verify backward compat
    fs.writeFileSync(
      path.join(runDir, 'ops-history.json'),
      JSON.stringify({
        version: 1,
        ops: [
          {
            opId: 'op_legacy_001',
            timestamp: '2026-12-25T01:00:00.000Z',
            actionType: 'task_mark_done',
            fieldLabel: '标记完成',
            title: '旧历史记录项',
            project: '示例甲',
            status: 'succeeded',
            canUndo: false,
            undone: false
          }
        ]
      }),
      'utf8'
    );
  }
  const remStore = existing ? existing.remStore : createMockReminderStore();
  const store = createLocalStateStore({ runDir });
  let atomicWrites = 0;

  const readObs = ({ now = nowFn() } = {}) =>
    readObsidianTasks({ tasksDir, reminderMapPath: path.join(tasksDir, 'reminder-map.json'), now });

  const aggregator = createBoardAggregator({
    store,
    identityManager: { getIdentitySummary: async () => ({ mode: 'app', appInstalled: true }) },
    readObsidianTasks: readObs,
    readMacReminders: (opts) => remStore.readFn(opts),
    readOrcaLocal: async ({ now = nowFn() } = {}) => ({
      status: { state: 'ok', label: '已连接', message: 'ok', updatedAt: now.toISOString() },
      agentRecords: [
        {
          id: 'ag_synth_01',
          node: 'mac',
          nodeLabel: 'Mac 助手',
          title: '合成智能体记录',
          status: 'running',
          isActive: true,
          completedToday: false
        }
      ],
      sessions: [],
      worktreeSessions: [],
      workspaces: [],
      macHomeTarget: { available: false, botName: 'mac 助手', hostId: 'local' }
    }),
    readOrcaMini: async ({ now = nowFn() } = {}) => ({
      status: { state: 'offline', label: '离线', message: 'offline', updatedAt: now.toISOString() },
      agentRecords: [],
      sessions: []
    }),
    readKnowledgeSummary: () => null,
    readKnowledgeDetail: () => ({ status: { state: 'offline' }, counts: {} }),
    readPipelineMirrorSummary: () => null,
    readPipelineMirrorDocument: () => ({ ok: false, statusCode: 404, error: 'disabled' }),
    nowFn
  });

  const taskStatusService = createTaskStatusService({
    aggregator,
    store,
    tasksDir,
    reminderWriteFn: (p) => remStore.writeFn(p),
    readObsidianTasksFn: readObs,
    nowFn
  });
  const controlledUpdateService = createControlledUpdateService({
    aggregator,
    store,
    tasksDir,
    reminderWriteFn: (p) => remStore.writeFn(p),
    enableControlledTaskUpdate,
    nowFn,
    onAtomicWrite: () => {
      atomicWrites++;
    }
  });
  const conflictService = createConflictService({
    aggregator,
    store,
    tasksDir,
    reminderWriteFn: (p) => remStore.writeFn(p),
    taskStatusService,
    controlledUpdateService
  });
  const server = createBoardServer({
    port: 0,
    host: '127.0.0.1',
    aggregator,
    taskStatusService,
    controlledUpdateService,
    conflictService,
    enableControlledTaskUpdate
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  const getBoard = () =>
    rawHttp({
      port,
      method: 'GET',
      pathname: '/api/board?refresh=1',
      headers: { Host: `127.0.0.1:${port}` }
    });
  const postJson = (pathname, payload) =>
    rawHttp({
      port,
      method: 'POST',
      pathname,
      headers: {
        Host: `127.0.0.1:${port}`,
        'X-Local-Board-Action': '1',
        'Content-Type': 'application/json',
        'X-Local-Board-Token': server.csrfToken
      },
      body: JSON.stringify(payload)
    });

  return {
    tmpDir,
    tasksDir,
    runDir,
    mdPath: path.join(tasksDir, 'demo-a.md'),
    remStore,
    store,
    server,
    port,
    controlledUpdateService,
    getAtomicWrites: () => atomicWrites,
    getBoard,
    postJson,
    close: () => new Promise((resolve) => server.close(resolve)),
    cleanup: () => fs.rmSync(tmpDir, { recursive: true, force: true })
  };
}

test('Normal closeout flow: offline source + backdated actualDoneDate vs record time, single atomic write, Mac reminder sync, quick direct complete without empty line, and future date rejection', async () => {
  const env = await setupEnv();
  try {
    const b0 = await env.getBoard();
    assert.equal(b0.statusCode, 200);
    assert.equal(b0.json.writeCapabilities.supportsCloseoutBackfill, true);
    assert.ok(b0.json.data.opsHistory.some((o) => o.opId === 'op_legacy_001'), 'Legacy ops-history remains readable');

    const taskA = b0.json.data.openTasks.find((t) => t.title.includes('合成线下关单任务A'));
    assert.ok(taskA?.fileHash);

    // 1. Future actualDoneDate rejected with 400 (zero disk / reminder writes)
    const futureRes = await env.postJson('/api/tasks/update', {
      taskId: taskA.id,
      expectedBlockHash: taskA.blockHash,
      expectedFileHash: taskA.fileHash,
      patch: {
        setDone: true,
        closeoutBackfill: { mode: 'close', source: 'offline', note: '未来日期', actualDoneDate: '2026-12-30' }
      }
    });
    assert.equal(futureRes.statusCode, 400);
    assert.equal(futureRes.json.code, 'FUTURE_ACTUAL_DONE_DATE');
    assert.equal(env.getAtomicWrites(), 0);
    assert.equal(env.remStore.writeCalls.length, 0);

    // 2. Backdated offline closeout (record time 2026-12-29 18:45 vs actualDoneDate 2026-12-26)
    const closeA = await env.postJson('/api/tasks/update', {
      taskId: taskA.id,
      expectedBlockHash: taskA.blockHash,
      expectedFileHash: taskA.fileHash,
      expectedLinkState: 'unique',
      expectedReminderId: 'x-apple-reminder://REM-CLOSE-A',
      expectedReminderHash: reminderSnapshotHash(env.remStore.get('x-apple-reminder://REM-CLOSE-A')),
      idempotencyKey: 'idem_close_a_001',
      patch: {
        setDone: true,
        closeoutBackfill: {
          mode: 'close',
          source: 'offline',
          context: '李四·评审会后',
          note: '确认直接走灰度开关，旧方案不再保留。',
          actualDoneDate: '2026-12-26'
        }
      }
    });
    assert.equal(closeA.statusCode, 200);
    assert.equal(closeA.json.ok, true);
    assert.equal(env.getAtomicWrites(), 1, 'Closeout note + done state MUST execute in 1 single atomic write');
    assert.equal(closeA.json.doneDate, '2026-12-26');
    assert.equal(closeA.json.closeoutMeta.recordedAt, '2026-12-29 18:45');
    assert.equal(closeA.json.closeoutMeta.actualDoneDate, '2026-12-26');

    const mdAfterA = fs.readFileSync(env.mdPath, 'utf8');
    assert.match(mdAfterA, /^- \[x\] 合成线下关单任务A：灰度切换评审 📅 2026-12-30 ⏳ 2026-12-28 ✅ 2026-12-26$/m);
    assert.match(
      mdAfterA,
      /^  - 2026-12-29 18:45：关单记录（线下沟通｜李四·评审会后；实际完成 2026-12-26）：确认直接走灰度开关，旧方案不再保留。$/m
    );
    assert.equal(env.remStore.get('x-apple-reminder://REM-CLOSE-A').completed, true);
    assert.equal(
      env.remStore.get('x-apple-reminder://REM-CLOSE-A').body,
      '处理人：本人。合成隔离测试提醒。',
      'Reminder body stays untouched by default'
    );

    // Backdated 12-26 task lands in recentDoneTasks (NOT doneTodayTasks) with parsed latestCloseout!
    assert.equal(
      closeA.json.boardData.doneTodayTasks.some((t) => t.id === taskA.id),
      false
    );
    const doneA = closeA.json.boardData.recentDoneTasks.find((t) => t.id === taskA.id);
    assert.ok(doneA);
    assert.equal(doneA.doneDate, '2026-12-26');
    assert.equal(doneA.latestCloseout.sourceLabel, '线下沟通');
    assert.equal(doneA.latestCloseout.context, '李四·评审会后');
    assert.equal(doneA.latestCloseout.actualDoneDate, '2026-12-26');
    assert.equal(doneA.latestCloseout.recordedAt, '2026-12-29 18:45');

    // 3. Client retry with SAME idempotencyKey -> deduplicated: true, ZERO duplicate lines, ZERO extra writes!
    const retryA = await env.postJson('/api/tasks/update', {
      taskId: taskA.id,
      expectedBlockHash: taskA.blockHash,
      expectedFileHash: taskA.fileHash,
      idempotencyKey: 'idem_close_a_001',
      patch: {
        setDone: true,
        closeoutBackfill: {
          mode: 'close',
          source: 'offline',
          context: '李四·评审会后',
          note: '确认直接走灰度开关，旧方案不再保留。',
          actualDoneDate: '2026-12-26'
        }
      }
    });
    assert.equal(retryA.statusCode, 200);
    assert.equal(retryA.json.deduplicated, true);
    assert.equal(env.getAtomicWrites(), 1);
    assert.equal(env.remStore.writeCalls.length, 1);
    assert.equal(fs.readFileSync(env.mdPath, 'utf8').match(/关单记录/g).length, 1);

    // 4. Content-level dedup fallback when client lost idempotencyKey and replays exact same content with fresh hash
    const freshA = closeA.json.boardData.recentDoneTasks.find((t) => t.id === taskA.id);
    const contentDup = await env.postJson('/api/tasks/update', {
      taskId: freshA.id,
      expectedBlockHash: freshA.blockHash,
      expectedFileHash: freshA.fileHash,
      patch: {
        setDone: true,
        closeoutBackfill: {
          mode: 'close',
          source: 'offline',
          context: '李四·评审会后',
          note: '确认直接走灰度开关，旧方案不再保留。',
          actualDoneDate: '2026-12-26'
        }
      }
    });
    assert.equal(contentDup.statusCode, 200);
    assert.equal(contentDup.json.perSide.obsidian.status, 'already_matched');
    assert.equal(env.getAtomicWrites(), 1);
    assert.equal(fs.readFileSync(env.mdPath, 'utf8').match(/关单记录/g).length, 1);

    // 5. Quick direct complete (same-day, no note/source/context) -> appends ZERO extra progress line!
    const taskB = closeA.json.boardData.openTasks.find((t) => t.title.includes('合成快速完成任务B'));
    const quickB = await env.postJson('/api/tasks/update', {
      taskId: taskB.id,
      expectedBlockHash: taskB.blockHash,
      expectedFileHash: taskB.fileHash,
      patch: { setDone: true, closeoutBackfill: { mode: 'close', actualDoneDate: '2026-12-29' } }
    });
    assert.equal(quickB.statusCode, 200);
    assert.equal(quickB.json.closeoutMeta.hasNoteLine, false);
    const mdAfterB = fs.readFileSync(env.mdPath, 'utf8');
    assert.match(mdAfterB, /^- \[x\] 合成快速完成任务B：同步文档版本号 📅 2026-12-29 ✅ 2026-12-29$/m);
    assert.equal(mdAfterB.match(/关单记录/g).length, 1, 'Quick direct complete MUST NOT append an empty closeout line');
  } finally {
    await env.close();
    env.cleanup();
  }
});

test('Conflict protection, pre-persist failure aborting Mac reminder, reminder partial failure retry + rollback + undo across restart', async () => {
  let env = await setupEnv();
  try {
    const b0 = await env.getBoard();
    const taskA = b0.json.data.openTasks.find((t) => t.title.includes('合成线下关单任务A'));

    // 1. Pre-rename external edit -> 409 SNAPSHOT_MISMATCH, preserves external edit, ZERO Mac reminder writes!
    env.controlledUpdateService.setBeforeWriteCommitHook(() => {
      fs.writeFileSync(env.mdPath, fs.readFileSync(env.mdPath, 'utf8') + '\n<!-- 外部编辑 -->\n', 'utf8');
    });
    const conflictRes = await env.postJson('/api/tasks/update', {
      taskId: taskA.id,
      expectedBlockHash: taskA.blockHash,
      expectedFileHash: taskA.fileHash,
      patch: {
        setDone: true,
        closeoutBackfill: { mode: 'close', source: 'offline', note: '不应覆盖并发改动' }
      }
    });
    env.controlledUpdateService.setBeforeWriteCommitHook(null);
    assert.equal(conflictRes.statusCode, 409);
    assert.equal(conflictRes.json.code, 'SNAPSHOT_MISMATCH');
    assert.match(fs.readFileSync(env.mdPath, 'utf8'), /外部编辑/);
    assert.equal(env.remStore.writeCalls.length, 0, 'Mac reminder MUST NOT be touched when Obsidian persistence fails');

    // Reset file cleanly
    fs.writeFileSync(env.mdPath, SYNTH_MD, 'utf8');
    const b1 = await env.getBoard();
    const tA1 = b1.json.data.openTasks.find((t) => t.title.includes('合成线下关单任务A'));

    // 2. Obsidian persists closeout + done, Mac reminder fails -> 207 partialFailed -> retrySide('reminders') does NOT duplicate closeout line!
    env.remStore.setFailNext(Object.assign(new Error('模拟 EventKit 超时'), { statusCode: 500 }));
    const partial = await env.postJson('/api/tasks/update', {
      taskId: tA1.id,
      expectedBlockHash: tA1.blockHash,
      expectedFileHash: tA1.fileHash,
      idempotencyKey: 'idem_partial_001',
      patch: {
        setDone: true,
        closeoutBackfill: { mode: 'close', source: 'offline', context: '王五', note: '线下确认完成' }
      }
    });
    assert.equal(partial.statusCode, 207);
    assert.equal(partial.json.partialFailed, true);
    assert.equal(partial.json.canRollback, true);
    assert.ok(partial.json.retrySide);
    assert.equal(fs.readFileSync(env.mdPath, 'utf8').match(/关单记录（线下沟通｜王五）：线下确认完成/g).length, 1);
    assert.equal(env.remStore.get('x-apple-reminder://REM-CLOSE-A').completed, false);

    // Retry ONLY Reminders side
    const writesBeforeRetry = env.getAtomicWrites();
    const retryRem = await env.postJson('/api/tasks/update', partial.json.retrySide);
    assert.equal(retryRem.statusCode, 200);
    assert.equal(retryRem.json.ok, true);
    assert.equal(env.getAtomicWrites(), writesBeforeRetry, 'Retry Reminders MUST NOT touch Obsidian file');
    assert.equal(fs.readFileSync(env.mdPath, 'utf8').match(/关单记录（线下沟通｜王五）：线下确认完成/g).length, 1);
    assert.equal(env.remStore.get('x-apple-reminder://REM-CLOSE-A').completed, true);

    // 3. Undo fails on Reminders -> 207 PARTIAL_UNDO_FAILED -> full server restart -> retry undo restores Reminders cleanly!
    env.remStore.setFailNext(Object.assign(new Error('模拟撤销时提醒瞬断'), { statusCode: 500 }));
    const partialUndo = await env.postJson('/api/ops/undo', { opId: retryRem.json.opId });
    assert.equal(partialUndo.statusCode, 207);
    assert.equal(partialUndo.json.code, 'PARTIAL_UNDO_FAILED');
    assert.equal(fs.readFileSync(env.mdPath, 'utf8'), SYNTH_MD, 'Obsidian restored to pre-closeout state');
    assert.equal(env.remStore.get('x-apple-reminder://REM-CLOSE-A').completed, true);

    await env.close();
    env = await setupEnv({ existing: env });
    const finishUndo = await env.postJson('/api/ops/undo', { opId: retryRem.json.opId });
    assert.equal(finishUndo.statusCode, 200);
    assert.equal(finishUndo.json.ok, true);
    assert.equal(env.remStore.get('x-apple-reminder://REM-CLOSE-A').completed, false);
    assert.equal(fs.readFileSync(env.mdPath, 'utf8'), SYNTH_MD);

    // 4. Manual conditional rollback (/api/ops/rollback) on partial failure
    const b2 = await env.getBoard();
    const tA2 = b2.json.data.openTasks.find((t) => t.title.includes('合成线下关单任务A'));
    env.remStore.setFailNext(Object.assign(new Error('模拟提醒失败待回退'), { statusCode: 500 }));
    const partial2 = await env.postJson('/api/tasks/update', {
      taskId: tA2.id,
      expectedBlockHash: tA2.blockHash,
      patch: {
        setDone: true,
        closeoutBackfill: { mode: 'close', source: 'meeting', note: '周会确认完成' }
      }
    });
    assert.equal(partial2.statusCode, 207);
    const rbRes = await env.postJson('/api/ops/rollback', { opId: partial2.json.opId });
    assert.equal(rbRes.statusCode, 200);
    assert.equal(rbRes.json.rollbackOutcome, 'restored_and_verified');
    assert.equal(fs.readFileSync(env.mdPath, 'utf8'), SYNTH_MD);
  } finally {
    await env.close();
    env.cleanup();
  }
});

test('Legacy task parsing, explore/agent rejection, post-completion backfill (zero reminder writes + undo), and reopen preserving history without false hold/blocker pollution', async () => {
  const env = await setupEnv();
  try {
    const b0 = await env.getBoard();

    // 1. Explore & Agent items strictly rejected
    const expItem = b0.json.data.exploreItems[0];
    const expRes = await env.postJson('/api/tasks/update', {
      taskId: expItem.id,
      patch: { setDone: true, closeoutBackfill: { mode: 'close', note: '不应写探索项' } }
    });
    assert.equal(expRes.statusCode, 400);
    assert.equal(expRes.json.code, 'EXPLORE_NOT_WRITABLE');

    const agRes = await env.postJson('/api/tasks/update', {
      taskId: 'ag_synth_01',
      patch: { setDone: true, closeoutBackfill: { mode: 'close', note: '不应写智能体' } }
    });
    assert.equal(agRes.statusCode, 400);
    assert.equal(agRes.json.code, 'AGENT_NOT_WRITABLE');

    // 2. Legacy task C (no owner, no children, has 🛫 and 📅) -> closes cleanly without fabricating owner/state
    const taskC = b0.json.data.openTasks.find((t) => t.title.includes('合成老任务C'));
    const closeC = await env.postJson('/api/tasks/update', {
      taskId: taskC.id,
      expectedBlockHash: taskC.blockHash,
      expectedFileHash: taskC.fileHash,
      patch: {
        setDone: true,
        closeoutBackfill: { mode: 'close', source: 'offline', note: '老任务线下确认已结项' }
      }
    });
    assert.equal(closeC.statusCode, 200);
    const mdAfterC = fs.readFileSync(env.mdPath, 'utf8');
    assert.match(mdAfterC, /^- \[x\] 合成老任务C无子项无处理人 🛫 2026-12-20 📅 2026-12-31 ✅ 2026-12-29$/m);
    assert.match(mdAfterC, /^  - 2026-12-29 18:45：关单记录（线下沟通）：老任务线下确认已结项$/m);
    assert.doesNotMatch(mdAfterC, /合成老任务C[\s\S]{0,120}当前处理人/);

    // 3. Post-completion backfill on legacy done task D (keeps head line & ✅ 2026-12-25 untouched, ZERO reminder writes, undoable)
    const taskD = closeC.json.boardData.recentDoneTasks.find((t) => t.title.includes('合成老已完成任务D'));
    assert.ok(taskD);
    assert.equal(taskD.latestCloseout, null);

    // Backfill rejects actualDoneDate mutation
    const badBfDate = await env.postJson('/api/tasks/update', {
      taskId: taskD.id,
      expectedBlockHash: taskD.blockHash,
      patch: { closeoutBackfill: { mode: 'backfill', note: '补记', actualDoneDate: '2026-12-24' } }
    });
    assert.equal(badBfDate.statusCode, 400);
    assert.equal(badBfDate.json.code, 'BACKFILL_DATE_LOCKED');

    const remWritesBeforeBf = env.remStore.writeCalls.length;
    const bfD = await env.postJson('/api/tasks/update', {
      taskId: taskD.id,
      expectedBlockHash: taskD.blockHash,
      expectedFileHash: taskD.fileHash,
      patch: {
        closeoutBackfill: { mode: 'backfill', source: 'offline', context: '赵六', note: '上周五线下确认已发版验收' }
      }
    });
    assert.equal(bfD.statusCode, 200);
    assert.equal(env.remStore.writeCalls.length, remWritesBeforeBf, 'Backfill MUST NOT touch Mac reminders');
    const mdAfterD = fs.readFileSync(env.mdPath, 'utf8');
    assert.match(mdAfterD, /^- \[x\] 合成老已完成任务D无补录 📅 2026-12-24 ✅ 2026-12-25$/m);
    assert.match(mdAfterD, /^  - 2026-12-29 18:45：完成补录（线下沟通｜赵六）：上周五线下确认已发版验收$/m);

    const parsedD = bfD.json.boardData.recentDoneTasks.find((t) => t.id === taskD.id);
    assert.equal(parsedD.latestCloseout.kind, 'backfill');
    assert.equal(parsedD.latestCloseout.sourceLabel, '线下沟通');
    assert.equal(parsedD.latestCloseout.context, '赵六');

    // Undo backfill removes ONLY the backfill line while keeping task D done!
    const undoBfD = await env.postJson('/api/ops/undo', { opId: bfD.json.opId });
    assert.equal(undoBfD.statusCode, 200);
    assert.equal(env.remStore.writeCalls.length, remWritesBeforeBf);
    assert.doesNotMatch(fs.readFileSync(env.mdPath, 'utf8'), /完成补录（线下沟通｜赵六）/);
    assert.match(fs.readFileSync(env.mdPath, 'utf8'), /^- \[x\] 合成老已完成任务D无补录 📅 2026-12-24 ✅ 2026-12-25$/m);

    // 4. Reopen preserves history AND historical closeout wording ("暂停开发 / 待用户确认 / 继续挂起") MUST NOT falsely mark reopened task held/blocked!
    const bNow = await env.getBoard();
    const taskE = bNow.json.data.openTasks.find((t) => t.title.includes('合成敏感词重开任务E'));
    const closeE = await env.postJson('/api/tasks/update', {
      taskId: taskE.id,
      expectedBlockHash: taskE.blockHash,
      expectedFileHash: taskE.fileHash,
      patch: {
        setDone: true,
        closeoutBackfill: {
          mode: 'close',
          source: 'offline',
          context: '钱七',
          note: '与上游确认暂停开发且此前待用户确认项已无需继续挂起，直接结项。'
        }
      }
    });
    assert.equal(closeE.statusCode, 200);
    const doneE = closeE.json.boardData.doneTodayTasks.find((t) => t.id === taskE.id);
    assert.ok(doneE);

    // Reopen task E
    const reopenE = await env.postJson('/api/tasks/update', {
      taskId: doneE.id,
      expectedBlockHash: doneE.blockHash,
      expectedFileHash: doneE.fileHash,
      patch: { setDone: false }
    });
    assert.equal(reopenE.statusCode, 200);
    const reopenedE = reopenE.json.boardData.openTasks.find((t) => t.id === taskE.id);
    assert.ok(reopenedE);
    assert.equal(reopenedE.done, false);
    assert.equal(reopenedE.doneDate, null);
    assert.equal(reopenedE.dueDate, '2026-12-30');
    assert.equal(reopenedE.isHeld, false, 'Reopened task MUST NOT be falsely marked held by old closeout note');
    assert.equal(reopenedE.blocked, false, 'Reopened task MUST NOT be falsely marked blocked by old closeout note');
    assert.equal(reopenedE.waitingDecision, false, 'Reopened task MUST NOT be falsely marked waitingDecision by old closeout note');
    assert.equal(reopenedE.closeoutEvidence.length, 1, 'Historical closeout note MUST be preserved after reopen');

    // Second closeout appends a second record without removing the first
    const closeE2 = await env.postJson('/api/tasks/update', {
      taskId: reopenedE.id,
      expectedBlockHash: reopenedE.blockHash,
      expectedFileHash: reopenedE.fileHash,
      patch: {
        setDone: true,
        closeoutBackfill: { mode: 'close', source: 'meeting', note: '复盘会重新对齐后最终确认完成。' }
      }
    });
    assert.equal(closeE2.statusCode, 200);
    const doneE2 = closeE2.json.boardData.doneTodayTasks.find((t) => t.id === taskE.id);
    assert.equal(doneE2.closeoutEvidence.length, 2, 'Close -> Reopen -> Close preserves full audit trail');
  } finally {
    await env.close();
    env.cleanup();
  }
});
