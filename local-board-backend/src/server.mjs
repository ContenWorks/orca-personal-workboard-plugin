import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createJumpActions } from './actions.mjs';
import { createBoardAggregator } from './aggregator.mjs';
import { syncDeferredSampleReminder } from '../pair.mjs';
import {
  ALLOWED_STATIC_FILES,
  APP_DISPLAY_NAME,
  CONTROLLED_TASK_UPDATE_ENABLED,
  HOST,
  PORT,
  PUBLIC_DIR,
  STALE_LOCK_MS
} from './config.mjs';
import { createConflictService } from './writes/conflict-service.mjs';
import { createControlledUpdateService } from './writes/controlled-update-service.mjs';
import { createTaskStatusService } from './writes/task-status-service.mjs';

function isAllowedHost(hostHeader, port) {
  if (!hostHeader) return false;
  const h = String(hostHeader).trim().toLowerCase();
  return (
    h === `127.0.0.1:${port}` ||
    h === `localhost:${port}` ||
    h === '127.0.0.1' ||
    h === 'localhost'
  );
}

function isAllowedOrigin(originHeader, port) {
  if (!originHeader) return true;
  const o = String(originHeader).trim().toLowerCase();
  return o === `http://127.0.0.1:${port}` || o === `http://localhost:${port}`;
}

function setSecurityHeaders(res, contentType) {
  res.setHeader('Content-Type', contentType);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'"
  );
}

function sendJson(res, statusCode, payload, extraHeaders = null) {
  setSecurityHeaders(res, 'application/json; charset=utf-8');
  if (extraHeaders && typeof extraHeaders === 'object') {
    for (const [k, v] of Object.entries(extraHeaders)) {
      res.setHeader(k, v);
    }
  }
  res.writeHead(statusCode);
  res.end(JSON.stringify(payload));
}

function readJsonBody(req, maxBytes = 32768) {
  return new Promise((resolve, reject) => {
    let total = 0;
    let tooLarge = false;
    const chunks = [];
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        tooLarge = true;
        chunks.length = 0;
        if (total > maxBytes * 8) {
          reject(Object.assign(new Error('请求体过大'), { statusCode: 413, code: 'PAYLOAD_TOO_LARGE' }));
          req.destroy();
        }
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) {
        reject(Object.assign(new Error('请求体过大'), { statusCode: 413, code: 'PAYLOAD_TOO_LARGE' }));
        return;
      }
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(Object.assign(new Error('无效 JSON 请求体'), { statusCode: 400, code: 'INVALID_JSON' }));
      }
    });
    req.on('error', (err) => reject(err));
  });
}

export function createBoardServer({
  port = PORT,
  host = HOST,
  aggregator = createBoardAggregator(),
  actions = null,
  conflictService = null,
  taskStatusService = null,
  controlledUpdateService = null,
  syncDeferredSampleReminderFn = syncDeferredSampleReminder,
  enableControlledTaskUpdate = CONTROLLED_TASK_UPDATE_ENABLED,
  staleLockMs = STALE_LOCK_MS,
  rateLimitMaxPerWindow = 60,
  rateLimitWindowMs = 60_000
} = {}) {
  const csrfToken = crypto.randomBytes(24).toString('hex');
  const resolvedActions = actions || createJumpActions({ store: aggregator.store });
  const taskStatus =
    taskStatusService ||
    createTaskStatusService({
      aggregator,
      store: aggregator.store
    });
  const controlledUpdate =
    controlledUpdateService ||
    createControlledUpdateService({
      aggregator,
      store: aggregator.store,
      enableControlledTaskUpdate,
      staleLockMs
    });
  const conflicts =
    conflictService ||
    createConflictService({
      aggregator,
      store: aggregator.store,
      taskStatusService: taskStatus,
      controlledUpdateService: controlledUpdate
    });

  const controlledWriteTimestamps = [];
  let forceNextControlled429 = false;
  let deferredSampleSyncInflight = null;

  async function maybeSyncDeferredSampleAfterAuth(snapshotData) {
    if (typeof syncDeferredSampleReminderFn !== 'function') return snapshotData;
    const remState = snapshotData?.sources?.reminders?.state;
    const remAuthStatus = snapshotData?.sources?.reminders?.authStatus;
    if (remState !== 'ok' && remAuthStatus !== 3) return snapshotData;

    try {
      if (!deferredSampleSyncInflight) {
        deferredSampleSyncInflight = Promise.resolve()
          .then(() => syncDeferredSampleReminderFn())
          .finally(() => {
            deferredSampleSyncInflight = null;
          });
      }
      const syncRes = await deferredSampleSyncInflight;
      if (syncRes && syncRes.synced === true) {
        if (typeof aggregator.invalidateCache === 'function') aggregator.invalidateCache();
        return typeof aggregator.getFastPublicSnapshot === 'function'
          ? await aggregator.getFastPublicSnapshot()
          : await aggregator.getPublicSnapshot({ force: true });
      }
    } catch {
      // Best-effort deferred sample sync must never break board reads
    }
    return snapshotData;
  }

  function checkControlledRateLimit() {
    if (forceNextControlled429) {
      forceNextControlled429 = false;
      return { limited: true, retryAfterSec: 2 };
    }
    if (!rateLimitMaxPerWindow || rateLimitMaxPerWindow <= 0) return { limited: false };
    const now = Date.now();
    while (controlledWriteTimestamps.length && now - controlledWriteTimestamps[0] > rateLimitWindowMs) {
      controlledWriteTimestamps.shift();
    }
    if (controlledWriteTimestamps.length >= rateLimitMaxPerWindow) {
      return { limited: true, retryAfterSec: Math.max(1, Math.ceil(rateLimitWindowMs / 1000)) };
    }
    controlledWriteTimestamps.push(now);
    return { limited: false };
  }

  function assertPostGuards(req, requireToken = false) {
    if (req.headers['x-local-board-action'] !== '1') {
      throw Object.assign(new Error('缺少本地动作校验头'), { statusCode: 403, code: 'FORBIDDEN_ACTION' });
    }
    const ct = String(req.headers['content-type'] || '').toLowerCase();
    if (!ct.includes('application/json')) {
      throw Object.assign(new Error('仅接受 application/json'), { statusCode: 415, code: 'UNSUPPORTED_MEDIA_TYPE' });
    }
    if (requireToken) {
      const provided = String(req.headers['x-local-board-token'] || '');
      const a = Buffer.from(provided);
      const b = Buffer.from(csrfToken);
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        throw Object.assign(new Error('请求防伪令牌无效或已过期，请刷新页面重试'), {
          statusCode: 403,
          code: 'INVALID_CSRF'
        });
      }
    }
  }

  const server = http.createServer(async (req, res) => {
    try {
      const actualPort = server.address()?.port || port;

      if (!isAllowedHost(req.headers.host, actualPort)) {
        return sendJson(res, 403, { ok: false, code: 'FORBIDDEN_HOST', error: '拒绝非本地回环 Host 访问' });
      }

      if (!isAllowedOrigin(req.headers.origin, actualPort)) {
        return sendJson(res, 403, { ok: false, code: 'FORBIDDEN_ORIGIN', error: '拒绝跨来源访问' });
      }

      const secFetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
      if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
        return sendJson(res, 403, { ok: false, code: 'FORBIDDEN_CROSS_SITE', error: '拒绝跨站请求' });
      }

      const parsedUrl = new URL(req.url || '/', `http://127.0.0.1:${actualPort}`);
      const pathname = parsedUrl.pathname;

      // 1. Static whitelisted frontend assets (GET only)
      if (req.method === 'GET' && pathname === '/favicon.ico') {
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.method === 'GET' && Object.prototype.hasOwnProperty.call(ALLOWED_STATIC_FILES, pathname)) {
        const spec = ALLOWED_STATIC_FILES[pathname];
        const filePath = path.join(PUBLIC_DIR, spec.file);
        const content = fs.readFileSync(filePath);
        setSecurityHeaders(res, spec.mime);
        res.writeHead(200);
        res.end(content);
        return;
      }

      // 2. Health endpoint (GET only; exposes controlled write & Mac Assistant dispatch capabilities)
      if (req.method === 'GET' && pathname === '/api/health') {
        return sendJson(res, 200, {
          ok: true,
          appName: APP_DISPLAY_NAME,
          identityMode: process.env.BOARD_APP_LAUNCHED === '1' ? 'app' : 'node',
          bind: `${host}:${actualPort}`,
          pid: process.pid,
          writeCapabilities: controlledUpdate.getWriteCapabilities(),
          macHomeCapabilities: {
            supported: true,
            supportsReadback: true,
            readbackContractVersion: 2,
            strictUnconfirmedTimeout: true,
            targetBotName: 'mac 助手',
            forbidsSilentFallback: true
          }
        });
      }

      // 3. Main board snapshot API (GET only; issues session CSRF token for same-origin writes)
      if (req.method === 'GET' && pathname === '/api/board') {
        const force = parsedUrl.searchParams.get('refresh') === '1';
        let data = await aggregator.getPublicSnapshot({ force });
        data = await maybeSyncDeferredSampleAfterAuth(data);
        return sendJson(res, 200, {
          ok: true,
          csrfToken,
          writeCapabilities: controlledUpdate.getWriteCapabilities(),
          macHomeCapabilities: {
            supported: true,
            supportsReadback: true,
            readbackContractVersion: 2,
            strictUnconfirmedTimeout: true,
            targetBotName: 'mac 助手',
            forbidsSilentFallback: true
          },
          data
        });
      }

      // 3.5 On-demand Knowledge Base detail API (GET only; strictly read-only, does not slow down /api/board)
      if (req.method === 'GET' && pathname === '/api/knowledge') {
        const force = parsedUrl.searchParams.get('refresh') === '1';
        const data = await aggregator.getPublicKnowledgeDetail({ force });
        return sendJson(res, 200, { ok: true, data });
      }

      // 3.6 On-demand Inference Pipeline Mini-Mirror API (GET only; strictly read-only, whitelisted to BOARD.md & strict-date 01-intake)
      if (pathname === '/api/pipeline-mirror') {
        if (req.method !== 'GET') {
          return sendJson(res, 405, {
            ok: false,
            code: 'METHOD_NOT_ALLOWED',
            error: '本地流水线镜像仅支持只读 GET 访问'
          });
        }
        const allowedParams = new Set(['doc', 'file']);
        for (const key of parsedUrl.searchParams.keys()) {
          if (!allowedParams.has(key)) {
            return sendJson(res, 403, {
              ok: false,
              code: 'FORBIDDEN_QUERY_PARAM',
              error: '包含不允许的查询参数'
            });
          }
        }
        const doc = parsedUrl.searchParams.get('doc') || 'board';
        const file = parsedUrl.searchParams.get('file');
        const result = aggregator.getPipelineMirrorDocument({ doc, file });
        if (!result.ok) {
          return sendJson(res, result.statusCode || 400, {
            ok: false,
            code: result.code || 'PIPELINE_MIRROR_ERROR',
            error: result.error || '无法读取流水线镜像'
          });
        }
        return sendJson(res, 200, { ok: true, data: result.data });
      }

      // 4. Local operations history (GET only)
      if (req.method === 'GET' && pathname === '/api/ops/history') {
        return sendJson(res, 200, { ok: true, ops: conflicts.listHistory() });
      }

      // 5. Controlled whitelisted jump & native auth actions (POST)
      if (req.method === 'POST' && pathname.startsWith('/api/open/')) {
        assertPostGuards(req, false);
        const body = await readJsonBody(req);
        const snapshot = aggregator.getLastSnapshot() || (await aggregator.getSnapshot());

        if (pathname === '/api/open/task') {
          const result = await resolvedActions.openTask(snapshot, {
            taskId: body.taskId,
            target: body.target || 'obsidian'
          });
          return sendJson(res, result.ok ? 200 : result.statusCode || 400, result);
        }

        if (pathname === '/api/open/knowledge') {
          const knowledgeDetail =
            (typeof aggregator.getLastKnowledgeDetail === 'function' && aggregator.getLastKnowledgeDetail()) ||
            (await aggregator.getKnowledgeDetail({ force: false }));
          const result = await resolvedActions.openKnowledge(knowledgeDetail, {
            itemId: body.itemId || null,
            special: body.special || null
          });
          return sendJson(res, result.ok ? 200 : result.statusCode || 400, result);
        }

        if (pathname === '/api/open/chat') {
          const result = await resolvedActions.openChat(snapshot, {
            node: body.node,
            chatId: body.chatId
          });
          return sendJson(res, result.ok ? 200 : result.statusCode || 400, result);
        }

        if (pathname === '/api/open/session') {
          const result = await resolvedActions.openSession(snapshot, {
            sessionId: body.sessionId
          });
          return sendJson(res, result.ok ? 200 : result.statusCode || 400, result);
        }

        if (pathname === '/api/open/mac-home') {
          const result = await resolvedActions.openMacHome(snapshot);
          return sendJson(res, result.ok ? 200 : result.statusCode || 400, result);
        }

        if (pathname === '/api/open/execution') {
          const result = await resolvedActions.openExecution(snapshot, {
            taskId: body.taskId || null,
            targetKind: body.targetKind || null,
            targetId: body.targetId || null,
            locateMode: body.locateMode || 'auto'
          });
          return sendJson(res, result.ok ? 200 : result.statusCode || 400, result);
        }

        if (pathname === '/api/open/reminder') {
          const result = await resolvedActions.openReminder(snapshot, {
            reminderId: body.reminderId
          });
          return sendJson(res, result.ok ? 200 : result.statusCode || 400, result);
        }

        if (pathname === '/api/open/tasks-dir') {
          const result = await resolvedActions.openTasksDir();
          return sendJson(res, result.ok ? 200 : result.statusCode || 400, result);
        }

        if (pathname === '/api/open/reminders-auth') {
          const result = await resolvedActions.requestRemindersAuth();
          let sampleReminderSync = null;
          if (result && result.ok && typeof syncDeferredSampleReminderFn === 'function') {
            try {
              sampleReminderSync = await syncDeferredSampleReminderFn();
            } catch {
              sampleReminderSync = null;
            }
            aggregator.invalidateCache();
          }
          return sendJson(res, result.ok ? 200 : result.statusCode || 400, {
            ...result,
            ...(sampleReminderSync ? { sampleReminderSync } : {})
          });
        }

        if (pathname === '/api/open/reminders-settings') {
          const result = await resolvedActions.openRemindersSettings();
          return sendJson(res, result.ok ? 200 : result.statusCode || 400, result);
        }

        return sendJson(res, 404, { ok: false, error: '未知跳转接口' });
      }

      // 6. Conflict preview / confirmed apply / ignore / safe undo (strict CSRF token required!)
      //    均附带快速双端刷新后的 boardData（仅重读 Obsidian+Reminders，~260ms），避免前端二次全量重刷！
      if (req.method === 'POST' && pathname === '/api/conflicts/preview') {
        assertPostGuards(req, true);
        const body = await readJsonBody(req);
        const result = await conflicts.preview(body.items);
        return sendJson(res, 200, result);
      }

      if (req.method === 'POST' && pathname === '/api/conflicts/apply') {
        assertPostGuards(req, true);
        const body = await readJsonBody(req);
        const result = await conflicts.apply(body.items, { confirmed: body.confirmed === true });
        const tRef = Date.now();
        const boardData =
          typeof aggregator.getFastPublicSnapshot === 'function'
            ? await aggregator.getFastPublicSnapshot()
            : await aggregator.getPublicSnapshot({ force: true });
        const postRefreshMs = Date.now() - tRef;
        return sendJson(res, result.ok ? 200 : result.partialFailed ? 207 : 409, {
          ...result,
          timing: { ...(result.timing || {}), postRefreshMs },
          boardData
        });
      }

      if (req.method === 'POST' && pathname === '/api/conflicts/ignore') {
        assertPostGuards(req, true);
        const body = await readJsonBody(req);
        const result = await conflicts.ignore(body.id);
        const boardData =
          typeof aggregator.getFastPublicSnapshot === 'function'
            ? await aggregator.getFastPublicSnapshot()
            : await aggregator.getPublicSnapshot({ force: true });
        return sendJson(res, 200, { ...result, boardData });
      }

      if (req.method === 'POST' && pathname === '/api/conflicts/unignore') {
        assertPostGuards(req, true);
        const body = await readJsonBody(req);
        const result = await conflicts.unignore(body.id);
        const boardData =
          typeof aggregator.getFastPublicSnapshot === 'function'
            ? await aggregator.getFastPublicSnapshot()
            : await aggregator.getPublicSnapshot({ force: true });
        return sendJson(res, 200, { ...result, boardData });
      }

      if (req.method === 'POST' && pathname === '/api/ops/undo') {
        assertPostGuards(req, true);
        const body = await readJsonBody(req);
        try {
          const result = await conflicts.undo(body.opId);
          const boardData =
            typeof aggregator.getFastPublicSnapshot === 'function'
              ? await aggregator.getFastPublicSnapshot()
              : await aggregator.getPublicSnapshot({ force: true });
          return sendJson(res, 200, { ...result, boardData });
        } catch (undoErr) {
          if (undoErr?.statusCode === 207) {
            const boardData =
              typeof aggregator.getFastPublicSnapshot === 'function'
                ? await aggregator.getFastPublicSnapshot()
                : await aggregator.getPublicSnapshot({ force: true });
            return sendJson(res, 207, {
              ok: false,
              code: undoErr.code || 'PARTIAL_UNDO_FAILED',
              partialFailed: true,
              failedSide: undoErr.failedSide || 'reminders',
              perSideResult: undoErr.perSideResult || null,
              opId: undoErr.opId || body.opId || null,
              undoOpId: undoErr.undoOpId || null,
              canUndo: undoErr.canUndo !== false,
              error: undoErr instanceof Error ? undoErr.message : String(undoErr),
              boardData
            });
          }
          throw undoErr;
        }
      }

      // 6.3.5 Controlled Conditional Rollback Endpoint (strict CSRF + opt-in BOARD_CONTROLLED_UPDATE=1)
      if (req.method === 'POST' && pathname === '/api/ops/rollback') {
        assertPostGuards(req, true);
        const rl = checkControlledRateLimit();
        if (rl.limited) {
          return sendJson(
            res,
            429,
            {
              ok: false,
              code: 'RATE_LIMITED',
              retryAfterMs: rl.retryAfterSec * 1000,
              error: '请求过于频繁（429），请稍后重试'
            },
            { 'Retry-After': String(rl.retryAfterSec) }
          );
        }
        const body = await readJsonBody(req);
        const out = await controlledUpdate.rollbackUpdate(body);
        const boardData =
          typeof aggregator.getFastPublicSnapshot === 'function'
            ? await aggregator.getFastPublicSnapshot()
            : await aggregator.getPublicSnapshot({ force: true });
        return sendJson(res, out.statusCode, { ...out.json, boardData });
      }

      // 6.4.0 Controlled Task Create (strict CSRF + whitelisted task files + optional authorized Mac Reminder)
      if (req.method === 'POST' && pathname === '/api/tasks/create') {
        assertPostGuards(req, true);
        const rl = checkControlledRateLimit();
        if (rl.limited) {
          return sendJson(
            res,
            429,
            {
              ok: false,
              code: 'RATE_LIMITED',
              retryAfterMs: rl.retryAfterSec * 1000,
              error: '请求过于频繁（429），请稍后重试'
            },
            { 'Retry-After': String(rl.retryAfterSec) }
          );
        }
        const body = await readJsonBody(req);
        const out = await controlledUpdate.createTask(body);
        const boardData =
          typeof aggregator.getFastPublicSnapshot === 'function'
            ? await aggregator.getFastPublicSnapshot()
            : await aggregator.getPublicSnapshot({ force: true });
        return sendJson(res, out.statusCode, { ...out.json, boardData });
      }

      // 6.4.1 Controlled Single-Source-of-Truth Task Update (Progress + State + Owner + Done + Reminders Sync)
      if (req.method === 'POST' && pathname === '/api/tasks/update') {
        assertPostGuards(req, true);
        const rl = checkControlledRateLimit();
        if (rl.limited) {
          return sendJson(
            res,
            429,
            {
              ok: false,
              code: 'RATE_LIMITED',
              retryAfterMs: rl.retryAfterSec * 1000,
              error: '请求过于频繁（429），请稍后重试'
            },
            { 'Retry-After': String(rl.retryAfterSec) }
          );
        }
        const body = await readJsonBody(req);
        const out = await controlledUpdate.updateTask(body);
        const boardData =
          typeof aggregator.getFastPublicSnapshot === 'function'
            ? await aggregator.getFastPublicSnapshot()
            : await aggregator.getPublicSnapshot({ force: true });
        return sendJson(res, out.statusCode, { ...out.json, boardData });
      }

      // 6.4 Deterministic Task Status Update (Mark Done / Reopen / Retry Failed Side Only; strict CSRF + dual-side precheck & readback)
      if (req.method === 'POST' && pathname === '/api/tasks/status') {
        assertPostGuards(req, true);
        const body = await readJsonBody(req);
        const result = await taskStatus.updateTaskStatus(body);
        const tRef = Date.now();
        const boardData =
          typeof aggregator.getFastPublicSnapshot === 'function'
            ? await aggregator.getFastPublicSnapshot()
            : await aggregator.getPublicSnapshot({ force: true });
        const postRefreshMs = Date.now() - tRef;
        return sendJson(res, result.statusCode || (result.ok ? 200 : result.partialFailed ? 207 : 500), {
          ...result,
          timing: { ...(result.timing || {}), postRefreshMs },
          boardData
        });
      }

      // 6.4.5 Task Progress & Glance Fields Write Endpoint (FAIL CLOSED: safely disabled to prevent POSIX check-then-rename TOCTOU overwrite against external editors)
      if (req.method === 'POST' && pathname === '/api/tasks/progress') {
        assertPostGuards(req, true);
        return sendJson(res, 503, {
          ok: false,
          code: 'PROGRESS_WRITE_DISABLED',
          disabled: true,
          error:
            '看板内进展直写入口已安全停用（因 POSIX rename 无法对 Obsidian 等外部并发编辑提供原子防覆盖保障）；请点「Obsidian 定位 ↗」在原任务页维护，看板将自动只读同步摘要。'
        });
      }

      // 6.5 Default Task Dispatch -> Local Mac 助手 Home Chat (strict CSRF + verified target + persistent dedup + zero bypass)
      if (req.method === 'POST' && pathname === '/api/tasks/send-to-mac-home') {
        assertPostGuards(req, true);
        const body = await readJsonBody(req);
        const snapshot = aggregator.getLastSnapshot() || (await aggregator.getSnapshot());
        const result = await resolvedActions.sendTaskToMacHome(snapshot, body);
        const boardData =
          typeof aggregator.getStoreRefreshedPublicSnapshot === 'function'
            ? await aggregator.getStoreRefreshedPublicSnapshot()
            : await aggregator.getPublicSnapshot({ force: false });
        return sendJson(res, result.ok ? 200 : result.statusCode || 400, { ...result, boardData });
      }

      // 6.5.5 Verifiable Readback of Local Mac 助手 Home Dispatch Target & Delivery/Start State (strict CSRF)
      if (req.method === 'POST' && pathname === '/api/tasks/mac-home-readback') {
        assertPostGuards(req, true);
        const body = await readJsonBody(req);
        const snapshot = aggregator.getLastSnapshot() || (await aggregator.getSnapshot());
        const result = await resolvedActions.readbackMacHomeDispatch(snapshot, body);
        const boardData =
          result.ok && typeof aggregator.getStoreRefreshedPublicSnapshot === 'function'
            ? await aggregator.getStoreRefreshedPublicSnapshot()
            : undefined;
        return sendJson(res, result.ok ? 200 : result.statusCode || 400, { ...result, boardData });
      }

      // 6.6 Explicit Execution Link / Unlink (strict CSRF + whitelisted tasks & executions)
      if (req.method === 'POST' && pathname === '/api/tasks/link-execution') {
        assertPostGuards(req, true);
        const body = await readJsonBody(req);
        const snapshot = aggregator.getLastSnapshot() || (await aggregator.getSnapshot());
        const result = resolvedActions.linkExecution(snapshot, body);
        const boardData =
          result.ok && typeof aggregator.getStoreRefreshedPublicSnapshot === 'function'
            ? await aggregator.getStoreRefreshedPublicSnapshot()
            : undefined;
        return sendJson(res, result.ok ? 200 : result.statusCode || 400, { ...result, boardData });
      }

      if (req.method === 'POST' && pathname === '/api/tasks/unlink-execution') {
        assertPostGuards(req, true);
        const body = await readJsonBody(req);
        const snapshot = aggregator.getLastSnapshot() || (await aggregator.getSnapshot());
        const result = resolvedActions.unlinkExecution(snapshot, body);
        const boardData =
          result.ok && typeof aggregator.getStoreRefreshedPublicSnapshot === 'function'
            ? await aggregator.getStoreRefreshedPublicSnapshot()
            : undefined;
        return sendJson(res, result.ok ? 200 : result.statusCode || 400, { ...result, boardData });
      }

      // 7. Independent App Identity («个人工作看板») explicit auth & switch endpoints
      if (req.method === 'POST' && pathname === '/api/identity/auth-app') {
        assertPostGuards(req, true);
        const result = await aggregator.identityManager.triggerAppIdentityAuth();
        aggregator.invalidateCache();
        return sendJson(res, result.ok ? 200 : result.statusCode || 400, result);
      }

      if (req.method === 'POST' && pathname === '/api/identity/switch-to-app') {
        assertPostGuards(req, true);
        const result = await aggregator.identityManager.switchLaunchAgentToApp();
        return sendJson(res, result.ok ? 200 : result.statusCode || 400, result);
      }

      return sendJson(res, 404, { ok: false, error: '接口或资源不存在' });
    } catch (err) {
      const status = err && err.statusCode ? err.statusCode : 500;
      return sendJson(res, status, {
        ok: false,
        code: err?.code || undefined,
        disabled: err?.disabled || undefined,
        rollbackOutcome: err?.rollbackOutcome || undefined,
        recoveryOpId: err?.recoveryOpId || undefined,
        error: err instanceof Error ? err.message : '内部服务错误'
      });
    }
  });

  server.csrfToken = csrfToken;
  server.setForceNextControlled429 = (flag = true) => {
    forceNextControlled429 = Boolean(flag);
  };
  return server;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const server = createBoardServer({ port: PORT, host: HOST });
  server.listen(PORT, HOST, () => {
    const mode = process.env.BOARD_APP_LAUNCHED === '1' ? 'app' : 'node';
    const cu = CONTROLLED_TASK_UPDATE_ENABLED ? 'on' : 'off';
    console.log(
      `[个人工作看板] listening on http://${HOST}:${PORT}/ (loopback only, identity=${mode}, controlledUpdate=${cu})`
    );
  });

  const shutdown = () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
