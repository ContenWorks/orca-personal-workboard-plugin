import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createBoardAggregator } from '../src/aggregator.mjs';
import { createIdentityManager } from '../src/identity.mjs';
import { createBoardServer } from '../src/server.mjs';
import { readObsidianTasks } from '../src/sources/obsidian.mjs';
import { reminderSnapshotHash } from '../src/sources/reconcile.mjs';
import { createConflictService } from '../src/writes/conflict-service.mjs';
import { createControlledUpdateService } from '../src/writes/controlled-update-service.mjs';
import { createLocalStateStore } from '../src/writes/store.mjs';
import { createTaskStatusService } from '../src/writes/task-status-service.mjs';

const FIXED_NOW = () => new Date('2026-12-29T02:00:00.000Z');

const SYNTH_MD = `# 示例甲 待办

更新时间：2026-12-29

## 待办

- [ ] 合成受控写回任务A：验证进展负责人与完成状态 📅 2026-12-30
  - 当前处理人：本人
  - 在等什么：等性能压测数据
  - 达到条件后的下一步：汇总压测结论
  - 2026-12-28：已完成第一轮基线排查。

- [ ] 合成无提醒任务B：验证仅任务页原子落盘
  - 当前处理人：张三
  - 2026-12-28：初步方案对齐。

## 探索研究

- 合成探索项：不参与写回
`;

function createSyntheticReminderStore() {
  const items = new Map([
    [
      'x-apple-reminder://REM-SYNTH-A',
      {
        id: 'x-apple-reminder://REM-SYNTH-A',
        name: '示例甲｜合成受控写回任务A：验证进展负责人与完成状态',
        completed: false,
        completedDate: null,
        dueDate: '2026-12-30',
        body: '处理人：本人。合成隔离测试提醒。',
        owners: ['本人'],
        projectHint: '示例甲',
        remindMeDate: null,
        modificationDate: '2026-12-29T01:00:00.000Z'
      }
    ]
  ]);
  let failNext = null;
  return {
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
      status: { state: 'ok', label: '已同步', message: '合成隔离提醒', updatedAt: now.toISOString() },
      reminders: [...items.values()].map((r) => structuredClone(r))
    }),
    writeFn: async (patch) => {
      if (failNext) {
        const err = failNext;
        failNext = null;
        throw err;
      }
      const cur = items.get(patch.id);
      if (!cur) throw Object.assign(new Error('not found'), { statusCode: 404 });
      if (patch.expectedName && cur.name !== patch.expectedName) {
        throw Object.assign(new Error('snapshot mismatch'), { statusCode: 409, code: 'SNAPSHOT_MISMATCH' });
      }
      const before = structuredClone(cur);
      if (typeof patch.setCompleted === 'boolean') {
        cur.completed = patch.setCompleted;
        cur.completedDate = patch.setCompleted ? '2026-12-29' : null;
      }
      if (typeof patch.setBody === 'string') {
        cur.body = patch.setBody;
        const m = patch.setBody.match(/(?:当前)?(?:处理人|负责人)[:：]\s*([^。；;\n]+)/);
        if (m) cur.owners = /本人/.test(m[1].trim()) ? ['本人'] : [m[1].trim()];
      }
      const after = structuredClone(cur);
      return { ok: true, op: 'update', before, after };
    }
  };
}

function rawHttp({ port, method, pathname, headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, method, path: pathname, headers },
      (res) => {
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
      }
    );
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

async function setupProductionBoard({ enableControlledTaskUpdate = false, staleLockMs = 30_000, existingEnv = null } = {}) {
  const ownTmp = !existingEnv;
  const tmpDir = existingEnv ? existingEnv.tmpDir : fs.mkdtempSync(path.join(os.tmpdir(), 'prod-board-r2-'));
  const tasksDir = path.join(tmpDir, 'tasks');
  const runDir = path.join(tmpDir, 'run');
  if (ownTmp) {
    fs.mkdirSync(tasksDir, { recursive: true });
    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(path.join(tasksDir, 'demo-a.md'), SYNTH_MD, 'utf8');
    fs.writeFileSync(
      path.join(tasksDir, 'reminder-map.json'),
      JSON.stringify(
        {
          '示例甲｜合成受控写回任务A：验证进展负责人与完成状态': '合成受控写回任务A：验证进展负责人与完成状态'
        },
        null,
        2
      ),
      'utf8'
    );
  }
  const remStore = existingEnv ? existingEnv.remStore : createSyntheticReminderStore();
  const store = createLocalStateStore({ runDir });
  let atomicWrites = 0;

  const readObs = ({ now = FIXED_NOW() } = {}) =>
    readObsidianTasks({ tasksDir, reminderMapPath: path.join(tasksDir, 'reminder-map.json'), now });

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
  });

  const taskStatusService = createTaskStatusService({
    aggregator,
    store,
    tasksDir,
    reminderWriteFn: (patch) => remStore.writeFn(patch),
    readObsidianTasksFn: readObs,
    nowFn: FIXED_NOW
  });
  const controlledUpdateService = createControlledUpdateService({
    aggregator,
    store,
    tasksDir,
    reminderWriteFn: (patch) => remStore.writeFn(patch),
    enableControlledTaskUpdate,
    staleLockMs,
    nowFn: FIXED_NOW,
    onAtomicWrite: () => {
      atomicWrites++;
    }
  });
  const conflictService = createConflictService({
    aggregator,
    store,
    tasksDir,
    reminderWriteFn: (patch) => remStore.writeFn(patch),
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
    enableControlledTaskUpdate,
    staleLockMs
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  return {
    tmpDir,
    tasksDir,
    runDir,
    mdPath: path.join(tasksDir, 'demo-a.md'),
    remStore,
    store,
    server,
    port,
    csrfToken: server.csrfToken,
    controlledUpdateService,
    getAtomicWrites: () => atomicWrites,
    close: () => new Promise((resolve) => server.close(resolve)),
    cleanup: () => fs.rmSync(tmpDir, { recursive: true, force: true })
  };
}

test('Production board server defaults to controlledUpdate OFF (503 fail-closed), keeping existing setDone/undo/health backward compatible', async () => {
  const env = await setupProductionBoard({ enableControlledTaskUpdate: false });
  try {
    const h = await rawHttp({
      port: env.port,
      method: 'GET',
      pathname: '/api/health',
      headers: { Host: `127.0.0.1:${env.port}` }
    });
    assert.equal(h.statusCode, 200);
    assert.equal(h.json.writeCapabilities.supportsControlledUpdate, false);
    assert.deepEqual(h.json.writeCapabilities.supportedFields, ['setDone']);

    const b = await rawHttp({
      port: env.port,
      method: 'GET',
      pathname: '/api/board?refresh=1',
      headers: { Host: `127.0.0.1:${env.port}` }
    });
    const taskA = b.json.data.openTasks.find((t) => t.title.includes('合成受控写回任务A'));
    assert.ok(taskA);

    const upd = await rawHttp({
      port: env.port,
      method: 'POST',
      pathname: '/api/tasks/update',
      headers: {
        Host: `127.0.0.1:${env.port}`,
        'X-Local-Board-Action': '1',
        'Content-Type': 'application/json',
        'X-Local-Board-Token': env.csrfToken
      },
      body: JSON.stringify({ taskId: taskA.id, expectedBlockHash: taskA.blockHash, patch: { appendProgress: '不应写入' } })
    });
    assert.equal(upd.statusCode, 503);
    assert.equal(upd.json.code, 'PROGRESS_WRITE_DISABLED');
    assert.equal(fs.readFileSync(env.mdPath, 'utf8'), SYNTH_MD);

    // LaunchAgent plist builder keeps BOARD_CONTROLLED_UPDATE off by default and emits it only when opted in
    const im = createIdentityManager();
    const defaultXml = im.buildLaunchAgentPlistXml({ mode: 'app', enableControlledUpdate: false });
    assert.doesNotMatch(defaultXml, /BOARD_CONTROLLED_UPDATE/);
    const optInXml = im.buildLaunchAgentPlistXml({ mode: 'app', enableControlledUpdate: true });
    assert.match(optInXml, /<key>BOARD_CONTROLLED_UPDATE<\/key>\s*<string>1<\/string>/);
  } finally {
    await env.close();
    env.cleanup();
  }
});

test('Production board server with controlledUpdate ON enforces R2 single atomic write, stale lock cleanup, auto-rollback 207 & 409 conflict, 207 PARTIAL_UNDO_FAILED across restart, 429, closeout validation, and HTTP guards', async () => {
  let env = await setupProductionBoard({ enableControlledTaskUpdate: true });
  const mdPath = env.mdPath;
  const lockPath = `${mdPath}.boardlock`;
  const postJson = (pathname, payload, overrideHeaders = {}) =>
    rawHttp({
      port: env.port,
      method: 'POST',
      pathname,
      headers: {
        Host: `127.0.0.1:${env.port}`,
        'X-Local-Board-Action': '1',
        'Content-Type': 'application/json',
        'X-Local-Board-Token': env.csrfToken,
        ...overrideHeaders
      },
      body: typeof payload === 'string' ? payload : JSON.stringify(payload)
    });

  try {
    // 1. Health advertises full controlled capabilities
    const h = await rawHttp({
      port: env.port,
      method: 'GET',
      pathname: '/api/health',
      headers: { Host: `127.0.0.1:${env.port}` }
    });
    assert.equal(h.statusCode, 200);
    assert.equal(h.json.writeCapabilities.supportsControlledUpdate, true);
    assert.equal(h.json.writeCapabilities.supportsRollback, true);
    assert.ok(h.json.writeCapabilities.supportedFields.includes('appendProgress'));
    assert.ok(h.json.writeCapabilities.supportedFields.includes('setOwner'));
    assert.ok(h.json.writeCapabilities.supportedFields.includes('setDone'));

    // 2. HTTP security guards (Host, Origin, Sec-Fetch-Site, 415, CSRF 403, 413 >32KB, 429)
    assert.equal(
      (await rawHttp({ port: env.port, method: 'GET', pathname: '/api/health', headers: { Host: 'bad.invalid:4318' } })).statusCode,
      403
    );
    assert.equal(
      (
        await rawHttp({
          port: env.port,
          method: 'GET',
          pathname: '/api/health',
          headers: { Host: `127.0.0.1:${env.port}`, Origin: 'http://other.invalid' }
        })
      ).statusCode,
      403
    );
    assert.equal(
      (
        await rawHttp({
          port: env.port,
          method: 'GET',
          pathname: '/api/health',
          headers: { Host: `127.0.0.1:${env.port}`, 'Sec-Fetch-Site': 'cross-site' }
        })
      ).statusCode,
      403
    );
    assert.equal((await postJson('/api/tasks/update', '{}', { 'Content-Type': 'text/plain' })).statusCode, 415);
    assert.equal((await postJson('/api/tasks/update', '{}', { 'X-Local-Board-Token': 'wrong' })).statusCode, 403);
    const largeRes = await postJson('/api/tasks/update', JSON.stringify({ pad: 'x'.repeat(40_000) }));
    assert.equal(largeRes.statusCode, 413);
    assert.equal(largeRes.json.code, 'PAYLOAD_TOO_LARGE');

    env.server.setForceNextControlled429(true);
    const rlRes = await postJson('/api/tasks/update', { taskId: 'x' });
    assert.equal(rlRes.statusCode, 429);
    assert.equal(rlRes.json.code, 'RATE_LIMITED');
    assert.ok(rlRes.headers['retry-after']);

    // 3. Item 106 closeoutBackfill activated: malformed payload rejected with 400 INVALID_CLOSEOUT_BACKFILL
    const res106 = await postJson('/api/tasks/update', { taskId: 'x', patch: { closeoutBackfill: { note: 'missing-mode' } } });
    assert.equal(res106.statusCode, 400);
    assert.equal(res106.json.code, 'INVALID_CLOSEOUT_BACKFILL');

    // Fetch live board
    const b0 = await rawHttp({
      port: env.port,
      method: 'GET',
      pathname: '/api/board?refresh=1',
      headers: { Host: `127.0.0.1:${env.port}` }
    });
    const taskA = b0.json.data.openTasks.find((t) => t.title.includes('合成受控写回任务A'));
    assert.ok(taskA);

    // 4. Live fresh .boardlock -> 409 LOCK_BUSY (never stolen)
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: process.pid, createdAtMs: FIXED_NOW().getTime() - 1000, token: 'live-lock' }),
      'utf8'
    );
    const busyRes = await postJson('/api/tasks/update', {
      taskId: taskA.id,
      expectedBlockHash: taskA.blockHash,
      patch: { appendProgress: '应被活跃锁阻断' }
    });
    assert.equal(busyRes.statusCode, 409);
    assert.equal(busyRes.json.code, 'LOCK_BUSY');
    assert.ok(fs.existsSync(lockPath));
    fs.unlinkSync(lockPath);

    // 5. Pre-rename external edit -> 409 SNAPSHOT_MISMATCH (preserves external edit, 0 temp files left)
    env.controlledUpdateService.setBeforeWriteCommitHook(() => {
      fs.writeFileSync(mdPath, fs.readFileSync(mdPath, 'utf8') + '\n<!-- 并发外部修改 -->\n', 'utf8');
    });
    const conflictWrite = await postJson('/api/tasks/update', {
      taskId: taskA.id,
      expectedBlockHash: taskA.blockHash,
      patch: { appendProgress: '不应覆盖并发修改' }
    });
    env.controlledUpdateService.setBeforeWriteCommitHook(null);
    assert.equal(conflictWrite.statusCode, 409);
    assert.equal(conflictWrite.json.code, 'SNAPSHOT_MISMATCH');
    assert.match(fs.readFileSync(mdPath, 'utf8'), /并发外部修改/);
    // Reset file to clean SYNTH_MD
    fs.writeFileSync(mdPath, SYNTH_MD, 'utf8');

    // 6. Dead-PID stale lock reclaimed + SINGLE atomic write for combined 3-field update + Reminders sync!
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: 999999, createdAtMs: FIXED_NOW().getTime() - 60_000, token: 'dead-lock' }),
      'utf8'
    );
    const b1 = await rawHttp({
      port: env.port,
      method: 'GET',
      pathname: '/api/board?refresh=1',
      headers: { Host: `127.0.0.1:${env.port}` }
    });
    const tA1 = b1.json.data.openTasks.find((t) => t.title.includes('合成受控写回任务A'));
    const beforeAtomicCount = env.getAtomicWrites();

    const applyOk = await postJson('/api/tasks/update', {
      taskId: tA1.id,
      expectedBlockHash: tA1.blockHash,
      expectedLinkState: 'unique',
      expectedReminderId: 'x-apple-reminder://REM-SYNTH-A',
      expectedReminderHash: reminderSnapshotHash(env.remStore.get('x-apple-reminder://REM-SYNTH-A')),
      patch: {
        appendProgress: '完成进展+负责人+完成状态三字段联合落盘',
        setWaitingFor: '',
        setNextAfterCondition: '',
        setOwner: '李四',
        setDone: true
      }
    });
    assert.equal(applyOk.statusCode, 200);
    assert.equal(applyOk.json.ok, true);
    assert.equal(applyOk.json.reclaimedStaleLock, true);
    assert.equal(env.getAtomicWrites() - beforeAtomicCount, 1, 'Combined 3-field update MUST execute strictly 1 atomic write');
    assert.equal(fs.existsSync(lockPath), false, 'Lock file cleaned on exit');
    const updatedMd = fs.readFileSync(mdPath, 'utf8');
    assert.match(updatedMd, /^- \[x\] 合成受控写回任务A.*📅 2026-12-30 ✅ 2026-12-29/m);
    assert.match(updatedMd, /当前处理人：李四/);
    assert.match(updatedMd, /2026-12-29：完成进展\+负责人\+完成状态三字段联合落盘/);
    assert.equal(env.remStore.get('x-apple-reminder://REM-SYNTH-A').completed, true);
    assert.match(env.remStore.get('x-apple-reminder://REM-SYNTH-A').body, /处理人：李四/);

    // 7. R2-3: Partial Undo (207 PARTIAL_UNDO_FAILED) -> FULL SERVER RESTART -> Retry Undo restores ONLY Reminders cleanly!
    env.remStore.setFailNext(Object.assign(new Error('模拟撤销时 EventKit 瞬断'), { statusCode: 500 }));
    const partialUndo = await postJson('/api/ops/undo', { opId: applyOk.json.opId });
    assert.equal(partialUndo.statusCode, 207);
    assert.equal(partialUndo.json.code, 'PARTIAL_UNDO_FAILED');
    assert.equal(partialUndo.json.canUndo, true);
    assert.equal(fs.readFileSync(mdPath, 'utf8'), SYNTH_MD, 'Obsidian restored cleanly before Reminders failed');
    assert.equal(env.remStore.get('x-apple-reminder://REM-SYNTH-A').completed, true, 'Reminders still needs restore');

    // Full backend restart using same runDir & tasksDir!
    await env.close();
    env = await setupProductionBoard({ enableControlledTaskUpdate: true, existingEnv: env });

    const retryUndo = await rawHttp({
      port: env.port,
      method: 'POST',
      pathname: '/api/ops/undo',
      headers: {
        Host: `127.0.0.1:${env.port}`,
        'X-Local-Board-Action': '1',
        'Content-Type': 'application/json',
        'X-Local-Board-Token': env.csrfToken
      },
      body: JSON.stringify({ opId: applyOk.json.opId })
    });
    assert.equal(retryUndo.statusCode, 200);
    assert.equal(retryUndo.json.ok, true);
    assert.equal(env.remStore.get('x-apple-reminder://REM-SYNTH-A').completed, false);
    assert.match(env.remStore.get('x-apple-reminder://REM-SYNTH-A').body, /处理人：本人/);
    assert.equal(fs.readFileSync(mdPath, 'utf8'), SYNTH_MD);

    // 8. Auto-rollback 207 clean restore (rolledBack: true, partialFailed: false)
    const b2 = await rawHttp({
      port: env.port,
      method: 'GET',
      pathname: '/api/board?refresh=1',
      headers: { Host: `127.0.0.1:${env.port}` }
    });
    const tA2 = b2.json.data.openTasks.find((t) => t.title.includes('合成受控写回任务A'));
    env.remStore.setFailNext(Object.assign(new Error('模拟提醒失败触发自动回退'), { statusCode: 500 }));
    const autoRb = await rawHttp({
      port: env.port,
      method: 'POST',
      pathname: '/api/tasks/update',
      headers: {
        Host: `127.0.0.1:${env.port}`,
        'X-Local-Board-Action': '1',
        'Content-Type': 'application/json',
        'X-Local-Board-Token': env.csrfToken
      },
      body: JSON.stringify({
        taskId: tA2.id,
        expectedBlockHash: tA2.blockHash,
        patch: { setOwner: '王五', setDone: true },
        rollbackOnPartialFailure: true
      })
    });
    assert.equal(autoRb.statusCode, 207);
    assert.equal(autoRb.json.rolledBack, true);
    assert.equal(autoRb.json.partialFailed, false);
    assert.equal(fs.readFileSync(mdPath, 'utf8'), SYNTH_MD);
  } finally {
    await env.close();
    env.cleanup();
  }
});
