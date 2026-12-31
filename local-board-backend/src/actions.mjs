import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { KNOWLEDGE_ALLOWED_DIRS, MAC_BOT_NAME, TASKS_DIR, VAULT_DIR, VAULT_NAME } from './config.mjs';
import { requestMacRemindersAuth } from './sources/reminders.mjs';
import { toShanghaiDate, toShanghaiDateTime, todayShanghai } from './utils/dates.mjs';
import {
  computeStableSourceKey,
  extractFirstCorrelationId,
  generateCorrelationId,
  matchesTaskIdentity
} from './utils/dispatch-identity.mjs';

const execFileAsync = promisify(execFile);
const REMINDERS_SETTINGS_URI = 'x-apple.systempreferences:com.apple.preference.security?Privacy_Reminders';
const DUPLICATE_SEND_WINDOW_MS = 60_000;

function sha1Short(text) {
  return crypto.createHash('sha1').update(String(text || '')).digest('hex').slice(0, 16);
}

function buildObsidianTaskSearchPhrase(title) {
  const clean = String(title || '')
    .replace(/["'“”`[\]()（）]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return '';
  return clean.slice(0, 22).trim();
}

function sanitizeDraftForCli(raw) {
  // 去掉不可见控制字符（保留换行与制表符），并防止首字符 "-" 被任何 CLI 参数解析器误判为选项标志
  const cleaned = String(raw || '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .trim();
  if (!cleaned) return '';
  return cleaned.startsWith('-') ? `任务草稿：\n${cleaned}` : cleaned;
}

function copyToClipboardNative(text) {
  return new Promise((resolve) => {
    try {
      const child = execFile('/usr/bin/pbcopy', [], { timeout: 3000 }, (err) => {
        resolve(!err);
      });
      child.stdin.end(String(text || ''));
    } catch {
      resolve(false);
    }
  });
}

async function runOrcaJson(execFn, args, timeoutMs = 10_000) {
  const { stdout } = await execFn('orca', args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 });
  const text = String(stdout || '').trim();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    const err = new Error('Orca 返回了非 JSON 响应，送达结果未知');
    err.ambiguousReceipt = true;
    throw err;
  }
  if (parsed && parsed.ok === false) {
    const err = new Error(parsed.error?.message || parsed.error?.code || 'orca_error');
    err.orcaCode = parsed.error?.code || 'orca_error';
    err.orcaRequestId = parsed.result?.requestId || parsed.id || null;
    err.explicitRejection = true;
    throw err;
  }
  return parsed;
}

function isAmbiguousTransportError(err) {
  if (!err) return false;
  if (err.ambiguousReceipt) return true;
  if (err.explicitRejection) return false;
  const code = String(err.code || '').toUpperCase();
  const msg = String(err.message || err.stderr || '').toLowerCase();
  if (err.killed || code === 'ETIMEDOUT' || code === 'ECONNRESET' || code === 'EPIPE') return true;
  if (/timed?\s*out|timeout|socket hang up|econnreset|aborted|unexpected end of json/i.test(msg)) return true;
  return false;
}

/**
 * 严格白名单跳转与受控投递：
 * - 仅接受当前内存快照中已验证的任务 ID、会话 ID 或提醒 ID。
 * - 所有任务确认发送一律精确校验并投递至本机「mac 助手」Home Chat，由主 Bot 统一查重、选执行者、续历史或派 worker。
 * - 绝不新建聊天、绝不在旁路直接派 worker、绝不接受任意目标/环境、绝不静默发送、审计不含私密内容。
 */
export function createJumpActions({
  execFn = execFileAsync,
  copyFn = copyToClipboardNative,
  tasksDir = TASKS_DIR,
  vaultDir = VAULT_DIR,
  store = null,
  requestAuthFn = null
} = {}) {
  const inFlightSends = new Set();
  const recentSucceededSends = new Map(); // dedupKey -> { at, receipt }

  function assertInsideTasksDir(filePath) {
    const realRoot = fs.realpathSync(tasksDir);
    const realTarget = fs.realpathSync(filePath);
    if (!realTarget.startsWith(realRoot + path.sep)) {
      throw new Error('目标文件超出允许的只读任务目录');
    }
    return realTarget;
  }

  function assertInsideAllowedKnowledgeDir(filePath, relPath) {
    const realVault = fs.realpathSync(vaultDir);
    const lst = fs.lstatSync(filePath);
    if (lst.isSymbolicLink() || !lst.isFile()) {
      throw new Error('目标知识文档不存在或为受限符号链接');
    }
    const realTarget = fs.realpathSync(filePath);
    if (!realTarget.startsWith(realVault + path.sep)) {
      throw new Error('目标知识文档超出许可知识库范围');
    }
    const topDir = String(relPath || '').split('/')[0];
    const allowedTop = new Set([...KNOWLEDGE_ALLOWED_DIRS, 'outputs']);
    if (!allowedTop.has(topDir)) {
      throw new Error(`禁止打开非许可知识目录：${topDir}`);
    }
    return realTarget;
  }

  /**
   * 发前三重实时精确校验本机「mac 助手」Home Chat（不信任过期缓存，绝不错投远程 Mini 或其他会话）。
   */
  async function verifyLocalMacHomeTarget() {
    let botsResp;
    try {
      botsResp = await runOrcaJson(execFn, ['bot', 'list', '--json'], 8000);
    } catch (err) {
      return {
        ok: false,
        statusCode: 503,
        code: 'BOT_UNAVAILABLE',
        error: `本机 Orca 暂不可用，无法连接「${MAC_BOT_NAME}」（${String(err.message || err).slice(0, 90)}）。已保留草稿供复制，未自动转发。`
      };
    }

    const bots = botsResp?.result?.bots || [];
    const localMacBots = bots.filter((b) => b.name === MAC_BOT_NAME && !b.server);
    if (localMacBots.length !== 1) {
      return {
        ok: false,
        statusCode: 503,
        code: 'BOT_UNAVAILABLE',
        error:
          localMacBots.length === 0
            ? `本机未找到「${MAC_BOT_NAME}」主 Bot，已阻断发送并保留草稿供复制（不自动转发）。`
            : `本机存在多个同名「${MAC_BOT_NAME}」，目标不唯一已阻断发送。`
      };
    }
    const macBot = localMacBots[0];
    if (macBot.paused) {
      return {
        ok: false,
        statusCode: 503,
        code: 'BOT_PAUSED',
        error: `本机「${MAC_BOT_NAME}」当前处于暂停状态，已阻断发送并保留草稿供复制（不自动转发）。`
      };
    }
    if (!macBot.chats?.home) {
      return {
        ok: false,
        statusCode: 503,
        code: 'HOME_CHAT_NOT_FOUND',
        error: `本机「${MAC_BOT_NAME}」未检测到 Home Chat，已阻断发送并保留草稿。`
      };
    }

    let chatsResp;
    try {
      chatsResp = await runOrcaJson(execFn, ['bot', 'chats', '--bot', MAC_BOT_NAME, '--json'], 8000);
    } catch (err) {
      return {
        ok: false,
        statusCode: 503,
        code: 'BOT_UNAVAILABLE',
        error: `查询「${MAC_BOT_NAME}」会话列表失败（${String(err.message || err).slice(0, 90)}），已保留草稿供复制。`
      };
    }

    const activeHomes = (chatsResp?.result?.chats || []).filter((c) => c.home === true && !c.closed && c.id);
    if (activeHomes.length !== 1) {
      return {
        ok: false,
        statusCode: activeHomes.length === 0 ? 503 : 409,
        code: activeHomes.length === 0 ? 'HOME_CHAT_NOT_FOUND' : 'TARGET_AMBIGUOUS',
        error:
          activeHomes.length === 0
            ? `未找到「${MAC_BOT_NAME}」活跃的 Home Chat，已阻断发送并保留草稿。`
            : `检测到 ${activeHomes.length} 个「${MAC_BOT_NAME}」Home Chat，目标不唯一已阻断，避免错投。`
      };
    }
    const homeChat = activeHomes[0];
    if (!/^[A-Za-z0-9-]+$/.test(String(homeChat.id))) {
      return {
        ok: false,
        statusCode: 409,
        code: 'INVALID_HOME_CHAT_ID',
        error: 'Home Chat ID 格式异常，已阻断发送。'
      };
    }

    let showResp;
    try {
      showResp = await runOrcaJson(execFn, ['agent', 'show', homeChat.id, '--json'], 8000);
    } catch (err) {
      return {
        ok: false,
        statusCode: 503,
        code: 'TARGET_VERIFICATION_FAILED',
        error: `核验 Home Chat 会话归属失败（${String(err.message || err).slice(0, 90)}），已阻断发送并保留草稿。`
      };
    }

    const showRes = showResp?.result || {};
    const places = Array.isArray(showRes.places) ? showRes.places : [];
    const matchedLocalPlace = places.find(
      (p) => p.orcaSessionId === homeChat.id && p.workspace === MAC_BOT_NAME && p.hostId === 'local'
    );
    if (showRes.kind !== 'chat' || !matchedLocalPlace) {
      return {
        ok: false,
        statusCode: 409,
        code: 'TARGET_VERIFICATION_FAILED',
        error: `目标会话 ${homeChat.id.slice(0, 8)} 未通过本机「${MAC_BOT_NAME}」chat 归属核验，已阻断发送以防错投。`
      };
    }

    return {
      ok: true,
      botId: macBot.id || null,
      botName: MAC_BOT_NAME,
      chatId: homeChat.id,
      title: homeChat.title || 'Home',
      agent: matchedLocalPlace.agent || macBot.agent || 'codex',
      liveState: matchedLocalPlace.state || 'unknown',
      hostId: 'local'
    };
  }

  /**
   * 脱敏回读本机「mac 助手」Home Chat 的目标归属与投递/启动状态。
   * 严禁返回任何与本关联号无关的聊天正文；仅回读目标标识、会话实时状态与本关联号是否落入历史。
   */
  async function verifyMacHomeDeliveryReadback({
    chatId,
    botId = null,
    botName = MAC_BOT_NAME,
    correlationId = null,
    requestId = null,
    turnId = null
  }) {
    const verifiedAt = new Date().toISOString();
    let targetVerified = false;
    let liveState = 'unknown';
    let agent = null;
    let correlationMatched = false;
    let readSucceeded = false;
    let warning = null;

    try {
      const showResp = await runOrcaJson(execFn, ['agent', 'show', chatId, '--json'], 5000);
      const showRes = showResp?.result || {};
      const places = Array.isArray(showRes.places) ? showRes.places : [];
      const matched = places.find(
        (p) => p.orcaSessionId === chatId && p.workspace === botName && p.hostId === 'local'
      );
      if (showRes.kind === 'chat' && matched) {
        targetVerified = true;
        liveState = matched.state || 'unknown';
        agent = matched.agent || null;
      }
    } catch (err) {
      warning = `目标实时状态查询失败（${String(err?.message || err).slice(0, 70)}）`;
    }

    let hasResponseAfterCorrelation = false;

    try {
      const readResp = await runOrcaJson(
        execFn,
        ['agent', 'read', `orca_session_id:${chatId}`, '--limit', '8', '--json'],
        5000
      );
      const readRes = readResp?.result || {};
      readSucceeded = true;
      if (liveState === 'unknown' && typeof readRes.state === 'string' && readRes.state.trim()) {
        liveState = readRes.state.trim();
      }
      if (correlationId) {
        const needle = String(correlationId).toLowerCase();
        const entries = Array.isArray(readRes.entries)
          ? readRes.entries
          : Array.isArray(readRes.messages)
            ? readRes.messages
            : [];
        if (entries.length > 0) {
          let corrIdx = -1;
          for (let i = 0; i < entries.length; i++) {
            if (JSON.stringify(entries[i]).toLowerCase().includes(needle)) {
              corrIdx = i;
            }
          }
          if (corrIdx >= 0) {
            correlationMatched = true;
            for (let j = corrIdx + 1; j < entries.length; j++) {
              const role = String(entries[j]?.role || entries[j]?.sender || entries[j]?.type || '').toLowerCase();
              if (role && role !== 'user' && role !== 'system') {
                hasResponseAfterCorrelation = true;
                break;
              }
            }
          }
        } else {
          const serialized = JSON.stringify(readRes).toLowerCase();
          correlationMatched = serialized.includes(needle);
        }
      }
    } catch (err) {
      if (!warning) warning = `会话消息回读暂不可用（${String(err?.message || err).slice(0, 70)}）`;
    }

    const stateLower = String(liveState || '').toLowerCase();
    // P1-2 fix: historical `done` state without a turnId bound to THIS delivery (and without a post-correlation
    // assistant response entry) MUST NOT be misclassified as `started_and_verified`!
    const isActiveProcessing = ['working', 'running', 'waiting', 'blocked'].includes(stateLower);
    const hasConfirmedReceipt = Boolean(requestId);
    const hasConfirmedTurn = Boolean(turnId);
    const hasConfirmedStart = Boolean(
      (hasConfirmedTurn && (isActiveProcessing || stateLower === 'done' || hasResponseAfterCorrelation)) ||
        (correlationMatched && (isActiveProcessing || hasResponseAfterCorrelation))
    );
    const hasConfirmedDelivery = Boolean(correlationMatched || hasConfirmedReceipt || hasConfirmedTurn);

    // P1-1 fix: when timeout has NO confirmed acceptance receipt (`requestId: null`) and readback did NOT find
    // the correlationId in Home Chat history, explicitly report `not_found_in_readback` (NEVER `delivered_verified`).
    let deliveryStage = 'accepted_pending_readback';
    if (targetVerified && hasConfirmedStart) {
      deliveryStage = 'started_and_verified';
    } else if (targetVerified && hasConfirmedDelivery) {
      deliveryStage = 'delivered_verified';
    } else if (targetVerified && readSucceeded && !hasConfirmedDelivery) {
      deliveryStage = 'not_found_in_readback';
    } else if (!targetVerified || (!readSucceeded && !hasConfirmedDelivery)) {
      deliveryStage = 'readback_unavailable';
    }

    return {
      targetVerified,
      botId: botId || null,
      botName,
      chatId,
      hostId: 'local',
      agent,
      correlationId: correlationId || null,
      correlationMatched,
      hasResponseAfterCorrelation,
      requestId: requestId || null,
      turnId: turnId || null,
      liveState,
      deliveryStage,
      verifiedAt,
      warning
    };
  }

  async function focusWhitelistedSession(entry) {
    if (entry.sessionKind === 'worktree_chat') {
      if (!entry.worktreeId) {
        return { ok: false, statusCode: 422, error: '该历史会话缺少工作区标识，无法直接聚焦' };
      }
      await execFn('orca', ['worktree', 'activate', '--worktree', `id:${entry.worktreeId}`, '--json'], {
        timeout: 6000
      });
      return {
        ok: true,
        focusKind: 'worktree_activate',
        locateScope: 'worktree_only',
        message: `已在 Orca 激活工作区「${entry.workspace || entry.repo || '目标工作区'}」（仅支持定位工作区，Orca CLI 不支持直达单个执行会话）`
      };
    }

    const args = ['bot', 'chats', 'open', entry.chatId || entry.id, '--bot', entry.botName, '--focus', '--json'];
    if (entry.environment) {
      args.push('--environment', entry.environment);
    }
    await execFn('orca', args, { timeout: 6000 });
    return {
      ok: true,
      focusKind: 'bot_chat_open',
      locateScope: 'bot_chat',
      message: `已在 Orca 聚焦 ${entry.botName} 会话「${(entry.title || '任务会话').slice(0, 28)}」`
    };
  }

  async function openTask(snapshot, { taskId, target = 'obsidian' }) {
    const entry = snapshot?._jumpWhitelist?.tasks?.get(String(taskId || ''));
    if (!entry) {
      return { ok: false, statusCode: 404, error: '未找到对应的白名单任务条目' };
    }
    assertInsideTasksDir(entry.filePath);

    if (target === 'obsidian') {
      await execFn('open', [entry.obsidianUri], { timeout: 5000 });
      const phrase = buildObsidianTaskSearchPhrase(entry.title);
      if (phrase) {
        const query = `path:"tasks/${entry.file}" "${phrase}"`;
        const searchUri = `obsidian://search?vault=${encodeURIComponent(VAULT_NAME)}&query=${encodeURIComponent(query)}`;
        await new Promise((r) => setTimeout(r, 220));
        await execFn('open', [searchUri], { timeout: 5000 }).catch(() => {});
      }
      return {
        ok: true,
        locatedBy: phrase ? 'obsidian_open_and_search' : 'obsidian_open',
        file: entry.file,
        lineNumber: entry.lineNumber,
        searchPhrase: phrase,
        message: phrase
          ? `已在 Obsidian 打开 ${entry.file} 并定位「${phrase}」（第 ${entry.lineNumber} 行）`
          : `已在 Obsidian 打开 ${entry.file}:${entry.lineNumber}`
      };
    }

    if (target === 'orca') {
      const topSession = (entry.relatedSessions || [])[0];
      if (!topSession) {
        return {
          ok: false,
          statusCode: 404,
          code: 'NO_RELATED_SESSION',
          error: '该任务暂无已关联的 Orca 历史会话；如需推进请点「发送给 Mac 助手」。'
        };
      }
      const wl = snapshot?._jumpWhitelist?.sessions?.get(topSession.id);
      if (!wl) {
        return { ok: false, statusCode: 404, error: '关联会话已过期，请刷新看板后重试' };
      }
      try {
        return await focusWhitelistedSession(wl);
      } catch (err) {
        const msg = String((err && (err.stderr || err.message)) || err);
        return { ok: false, statusCode: 502, error: `定位 Orca 关联会话失败：${msg.slice(0, 120)}` };
      }
    }

    return { ok: false, statusCode: 400, error: '不支持的跳转目标' };
  }

  async function openSession(snapshot, { sessionId }) {
    const entry = snapshot?._jumpWhitelist?.sessions?.get(String(sessionId || ''));
    if (!entry) {
      return { ok: false, statusCode: 404, error: '未找到对应的白名单 Orca 会话' };
    }
    try {
      return await focusWhitelistedSession(entry);
    } catch (err) {
      const msg = String((err && (err.stderr || err.message)) || err);
      return { ok: false, statusCode: 502, error: `打开 Orca 会话失败：${msg.slice(0, 120)}` };
    }
  }

  async function openChat(snapshot, { node, chatId }) {
    const key = `${String(node || '')}:${String(chatId || '')}`;
    const entry = snapshot?._jumpWhitelist?.chats?.get(key) || snapshot?._jumpWhitelist?.sessions?.get(String(chatId || ''));
    if (!entry) {
      return { ok: false, statusCode: 404, error: '未找到对应的白名单 Orca 会话' };
    }
    try {
      return await focusWhitelistedSession(entry);
    } catch (err) {
      const msg = String((err && (err.stderr || err.message)) || err);
      return { ok: false, statusCode: 502, error: `打开 Orca 会话失败：${msg.slice(0, 120)}` };
    }
  }

  /**
   * 官方接口定位本机 Mac 助手 Home Chat（不发送任何消息）。
   */
  async function openMacHome(snapshot) {
    const cached = snapshot?._jumpWhitelist?.macHomeTarget;
    let chatId = cached?.available && cached?.chatId ? cached.chatId : null;
    if (!chatId) {
      const verified = await verifyLocalMacHomeTarget();
      if (!verified.ok) return verified;
      chatId = verified.chatId;
    }
    try {
      await execFn('orca', ['bot', 'chats', 'open', chatId, '--bot', MAC_BOT_NAME, '--focus', '--json'], {
        timeout: 6000
      });
      return {
        ok: true,
        chatId,
        botName: MAC_BOT_NAME,
        focusKind: 'bot_home_open',
        message: `已在 Orca 聚焦本机「${MAC_BOT_NAME}」Home Chat`
      };
    } catch (err) {
      const msg = String((err && (err.stderr || err.message)) || err);
      return { ok: false, statusCode: 502, error: `定位「${MAC_BOT_NAME}」Home Chat 失败：${msg.slice(0, 120)}` };
    }
  }

  function recordSendAudit({
    task,
    sourceKey,
    correlationId,
    targetChatId,
    draftLength,
    draftSha1,
    status,
    receipt,
    error
  }) {
    if (!store || typeof store.recordOperation !== 'function') return null;
    // 适量审计：仅记任务定位、关联号、目标、长度、哈希与官方回执，绝不写入完整草稿正文或私密内容
    return store.recordOperation({
      actionType: 'send_to_mac_home',
      sourceKey: sourceKey || task?.sourceKey || null,
      correlationId: correlationId || null,
      dispatchId: correlationId || null,
      fieldLabel: '发送给 Mac 助手',
      title: String(task?.title || '').slice(0, 120),
      project: task?.project || '',
      targetSide: 'orca_mac_home',
      targetIds: {
        taskId: task?.id || null,
        sourceKey: sourceKey || task?.sourceKey || null,
        file: task?.file || null,
        lineNumber: task?.lineNumber || null,
        botName: MAC_BOT_NAME,
        chatId: targetChatId || null
      },
      beforeText: `${task?.file || ''}:${task?.lineNumber || ''}`,
      afterText:
        status === 'succeeded'
          ? `已送达 ${MAC_BOT_NAME} Home（${receipt?.requestId || receipt?.cliId || 'accepted'}）`
          : status === 'unknown_receipt'
            ? `送达未知·待核对（${correlationId || 'unknown'}）`
            : `未送达（${String(error || 'failed').slice(0, 60)}）`,
      draftMeta: { length: draftLength, sha1: draftSha1 },
      deliveryReceipt: receipt || null,
      status,
      error: error ? String(error).slice(0, 160) : undefined,
      canUndo: false,
      undone: false
    });
  }

  /**
   * 统一受控任务发送入口：一律经三重校验投递至本机「mac 助手」Home Chat。
   * - 严禁前端指定任意 targetBot / chatId / environment / worktreeId。
   * - 必须 confirmed === true。
   * - 跨刷新/重启/改标题/超时持久化查重：进行中执行、今日已送达、未知回执默认拦截，须明确 forceResendConfirmed 才放行。
   * - 发送前写盘 pending 台账；超时或传输中断落盘 unknown_receipt（绝不静默重发、绝不当作未派发）。
   */
  async function sendTaskToMacHome(snapshot, payload = {}) {
    const {
      taskId,
      draft = '',
      confirmed = false,
      retryRequestId = null,
      allowDuplicate = false,
      forceResendConfirmed = false,
      correlationId: requestedCorrId = null,
      targetBot,
      chatId,
      environment,
      worktreeId
    } = payload;

    // 显式拒绝前端尝试覆盖投递目标或环境（防越权/错投）
    if ((targetBot && targetBot !== MAC_BOT_NAME) || chatId || environment || worktreeId) {
      return {
        ok: false,
        statusCode: 403,
        code: 'FORBIDDEN_TARGET_OVERRIDE',
        error: `不允许指定任意投递目标；任务确认发送固定走本机「${MAC_BOT_NAME}」Home Chat。`
      };
    }

    if (confirmed !== true) {
      return {
        ok: false,
        statusCode: 400,
        code: 'CONFIRMATION_REQUIRED',
        error: '必须经用户在预览弹窗点击「发送给 Mac 助手」明确确认后才能发送。'
      };
    }

    const task = snapshot?._jumpWhitelist?.tasks?.get(String(taskId || ''));
    if (!task) {
      return { ok: false, statusCode: 404, code: 'TASK_NOT_FOUND', error: '未找到对应的白名单任务条目' };
    }

    const safeDraft = sanitizeDraftForCli(draft);
    if (!safeDraft || safeDraft.length > 4000) {
      return {
        ok: false,
        statusCode: 400,
        code: 'INVALID_DRAFT',
        error: '待发送草稿为空或超过 4000 字上限，请调整后重试。'
      };
    }

    if (retryRequestId !== null && retryRequestId !== undefined && retryRequestId !== '') {
      if (!/^[A-Za-z0-9_.:-]{4,120}$/.test(String(retryRequestId))) {
        return { ok: false, statusCode: 400, code: 'INVALID_RETRY_ID', error: '无效的重试请求 ID' };
      }
    }

    const sourceKey =
      task.sourceKey ||
      computeStableSourceKey({ file: task.file, title: task.title, formerTitles: task.formerTitles || [] });
    const draftSha1 = sha1Short(safeDraft);
    const flightKey = sourceKey;
    const dedupKey = `${sourceKey}:${draftSha1}`;
    const nowMs = Date.now();
    const todayYmd = todayShanghai(nowMs);
    const forceResend = Boolean(forceResendConfirmed || allowDuplicate);

    if (inFlightSends.has(flightKey)) {
      return {
        ok: false,
        statusCode: 409,
        code: 'SEND_IN_FLIGHT',
        error: '该任务正在发送给 Mac 助手，请勿重复提交。'
      };
    }

    // 1. 内存 60 秒同稿防重（保持原有短窗精确拦截）
    const recent = recentSucceededSends.get(dedupKey);
    if (recent && nowMs - recent.at < DUPLICATE_SEND_WINDOW_MS && !forceResend && !retryRequestId) {
      return {
        ok: false,
        statusCode: 409,
        code: 'DUPLICATE_SUBMISSION',
        receipt: recent.receipt,
        error: `相同草稿刚刚已送达「${MAC_BOT_NAME}」Home Chat（回执 ${recent.receipt?.requestId || recent.receipt?.cliId || 'accepted'}），已拦截重复提交。`
      };
    }

    // 2. 跨刷新/跨重启/跨改标题/跨超时持久化查重与进行中执行保护
    const persistedDispatches =
      store && typeof store.listDispatches === 'function'
        ? store.listDispatches(250).filter((d) => matchesTaskIdentity(task, d))
        : [];
    const ds = task.dispatchSummary || null;
    const latestPersisted = persistedDispatches[0] || null;
    const latestDelivered = persistedDispatches.find((d) => d.status === 'delivered') || null;
    const latestUnknown = persistedDispatches.find(
      (d) =>
        d.status === 'unknown_receipt' ||
        (d.status === 'pending' && Date.parse(d.sentAt || 0) > 0 && nowMs - Date.parse(d.sentAt || 0) > 30_000)
    );

    // 2a. 存在未核对的未知回执（超时/中断）：严禁静默重发；仅允许带匹配 retryRequestId 幂等重试或明确 forceResendConfirmed！
    if (
      latestUnknown &&
      (!latestDelivered || Date.parse(latestUnknown.sentAt || 0) >= Date.parse(latestDelivered.sentAt || 0))
    ) {
      const isMatchingIdempotentRetry = Boolean(
        retryRequestId && latestUnknown.retryRequestId && String(retryRequestId) === String(latestUnknown.retryRequestId)
      );
      if (!forceResendConfirmed && !isMatchingIdempotentRetry) {
        return {
          ok: false,
          statusCode: 409,
          code: 'UNKNOWN_RECEIPT_PENDING',
          latestDispatch: latestUnknown,
          error: `该任务于 ${latestUnknown.sentTimeShanghai || '先前'} 存在「送达未知」记录（可能已到 Home Chat）。请先点击「定位 Home ↗」核对，确认未收到后再勾选「确认再次发送」。`
        };
      }
    }

    // 2b. 已可靠关联到进行中、阻塞或「执行结束无回执」的会话：默认引导定位核查成品/续接，须明确确认才放行再发！
    if (
      ds &&
      (ds.state === 'linked_running' || ds.state === 'linked_blocked' || ds.state === 'linked_ended_no_receipt') &&
      !forceResendConfirmed
    ) {
      const code =
        ds.state === 'linked_ended_no_receipt' ? 'ENDED_NO_RECEIPT_EXISTS' : 'ACTIVE_EXECUTION_EXISTS';
      const detailHint =
        ds.state === 'linked_ended_no_receipt'
          ? `该任务关联的执行「${ds.linkedExecution?.title || ''}」已结束但缺少回执，请先定位执行工作区检查现有成品与改动，再勾选二次确认续修或重派。`
          : `该任务已关联${ds.state === 'linked_running' ? '运行中' : '阻塞/待决策'}的执行记录「${ds.linkedExecution?.title || ''}」，默认建议先定位查看或续接；如确需再次发送请勾选二次确认。`;
      return {
        ok: false,
        statusCode: 409,
        code,
        linkedExecution: ds.linkedExecution,
        error: detailHint
      };
    }

    // 2c. 今日已确认送达过主 Bot（跨刷新/重启/标题变更后依然命中！）：须明确确认才放行再次发送！
    const todayDelivered = persistedDispatches.find(
      (d) => d.status === 'delivered' && (d.sentDateShanghai || toShanghaiDate(d.sentAt)) === todayYmd
    );
    if (todayDelivered && !forceResend && !retryRequestId) {
      return {
        ok: false,
        statusCode: 409,
        code: 'ALREADY_SENT_TODAY',
        receipt: todayDelivered.receipt || null,
        latestDispatch: todayDelivered,
        error: `该任务今日 ${String(todayDelivered.sentTimeShanghai || '').slice(11, 16) || ''} 已送达「${MAC_BOT_NAME}」Home Chat（回执 ${String(todayDelivered.receipt?.requestId || todayDelivered.dispatchId).slice(0, 14)}），已防重拦截；请先定位 Home 核对或勾选「确认再次发送」。`
      };
    }

    // 提取或生成短发送关联号（bd_xxxxxxxx）
    const existingCorrInDraft = extractFirstCorrelationId(safeDraft);
    const validReqCorr =
      requestedCorrId && /^bd_[a-f0-9]{8}$/i.test(String(requestedCorrId))
        ? String(requestedCorrId).toLowerCase()
        : null;
    const correlationId = existingCorrInDraft || validReqCorr || generateCorrelationId();
    const finalDraft = existingCorrInDraft
      ? safeDraft
      : `【关联号】${correlationId}\n${safeDraft}`;

    inFlightSends.add(flightKey);
    let ledgerEntry = null;
    try {
      const verified = await verifyLocalMacHomeTarget();
      if (!verified.ok) {
        recordSendAudit({
          task,
          sourceKey,
          correlationId,
          targetChatId: null,
          draftLength: finalDraft.length,
          draftSha1,
          status: 'failed',
          receipt: null,
          error: `${verified.code}: ${verified.error}`
        });
        return verified;
      }

      // 写前先落盘 pending 记录（含稳定来源身份、标题别名、关联号），防进程崩溃或超时后丢失状态！
      // 同任务续修复用 correlationId 时，为台账生成独立 ledgerDispatchId，避免覆盖前次送达记录。
      const sentAtIso = new Date().toISOString();
      const aliases = [...new Set([task.title, ...(task.formerTitles || [])].filter(Boolean))];
      const hasExistingSameCorr =
        store &&
        typeof store.listDispatches === 'function' &&
        store.listDispatches(250).some((d) => d.dispatchId === correlationId);
      const ledgerDispatchId = hasExistingSameCorr
        ? `${correlationId}_${crypto.randomBytes(2).toString('hex')}`
        : correlationId;
      if (store && typeof store.recordDispatch === 'function') {
        ledgerEntry = store.recordDispatch({
          dispatchId: ledgerDispatchId,
          correlationId,
          sourceKey,
          taskId: task.id,
          file: task.file,
          lineNumber: task.lineNumber,
          project: task.project,
          title: task.title,
          titleAliases: aliases,
          draftSha1,
          draftLength: finalDraft.length,
          status: 'pending',
          sentAt: sentAtIso,
          sentDateShanghai: toShanghaiDate(sentAtIso),
          sentTimeShanghai: toShanghaiDateTime(sentAtIso),
          retryRequestId: retryRequestId ? String(retryRequestId) : null,
          receipt: null,
          error: null
        });
      }

      const sendArgs = [
        'agent',
        'send',
        '--id',
        `orca_session_id:${verified.chatId}`,
        '--text',
        finalDraft,
        '--json'
      ];
      if (retryRequestId) {
        sendArgs.push('--retry-request', String(retryRequestId));
      }

      const sendResp = await runOrcaJson(execFn, sendArgs, 15_000);
      const resObj = sendResp?.result || {};
      const receiptSentAt = new Date().toISOString();
      const rawReqId = resObj.requestId || resObj.messageId || sendResp?.id || null;
      const rawTurnId = resObj.turnId || null;
      const rawStatus = resObj.status || (resObj.accepted === false ? 'rejected' : 'accepted');
      const explicitlyRejected =
        resObj.accepted === false ||
        String(rawStatus).toLowerCase() === 'rejected' ||
        String(rawStatus).toLowerCase() === 'refused' ||
        (!rawReqId && !rawTurnId);

      if (explicitlyRejected) {
        const rejectReason =
          resObj.error || resObj.reason || `本机「${MAC_BOT_NAME}」未受理该消息（status=${rawStatus}）`;
        if (ledgerEntry && store && typeof store.updateDispatch === 'function') {
          store.updateDispatch(ledgerEntry.dispatchId, {
            status: 'failed_not_sent',
            error: String(rejectReason).slice(0, 140)
          });
        }
        recordSendAudit({
          task,
          sourceKey,
          correlationId,
          targetChatId: verified.chatId,
          draftLength: finalDraft.length,
          draftSha1,
          status: 'failed',
          receipt: null,
          error: rejectReason
        });
        return {
          ok: false,
          delivered: false,
          statusCode: 502,
          code: 'DELIVERY_NOT_ACCEPTED',
          dispatchId: correlationId,
          correlationId,
          error: `本机「${MAC_BOT_NAME}」未确认受理发送正文（${String(rejectReason).slice(0, 90)}），不视为送达；已保留草稿，未切换至其他会话。`
        };
      }

      const readback = await verifyMacHomeDeliveryReadback({
        chatId: verified.chatId,
        botId: verified.botId,
        botName: verified.botName,
        correlationId,
        requestId: rawReqId,
        turnId: rawTurnId
      });

      const receipt = {
        cliId: sendResp?.id || null,
        requestId: rawReqId,
        turnId: rawTurnId,
        status: rawStatus,
        accepted: true,
        botId: verified.botId || null,
        botName: verified.botName,
        chatId: verified.chatId,
        hostId: 'local',
        sentAt: receiptSentAt,
        deliveryStage: readback.deliveryStage,
        liveState: readback.liveState,
        correlationMatched: readback.correlationMatched,
        targetVerified: readback.targetVerified
      };

      if (ledgerEntry && store && typeof store.updateDispatch === 'function') {
        store.updateDispatch(ledgerEntry.dispatchId, {
          status: 'delivered',
          sentAt: receiptSentAt,
          receipt,
          readback,
          retryRequestId: receipt.requestId || ledgerEntry.retryRequestId,
          error: null
        });
      }

      // 最佳努力聚焦主会话，不影响已送达结果
      let focused = false;
      try {
        await execFn('orca', ['bot', 'chats', 'open', verified.chatId, '--bot', MAC_BOT_NAME, '--focus', '--json'], {
          timeout: 5000
        });
        focused = true;
      } catch {
        focused = false;
      }

      const auditEntry = recordSendAudit({
        task,
        sourceKey,
        correlationId,
        targetChatId: verified.chatId,
        draftLength: finalDraft.length,
        draftSha1,
        status: 'succeeded',
        receipt
      });

      recentSucceededSends.set(dedupKey, { at: Date.now(), receipt });
      for (const [k, v] of recentSucceededSends.entries()) {
        if (Date.now() - v.at > DUPLICATE_SEND_WINDOW_MS * 2) recentSucceededSends.delete(k);
      }

      const stageSuffix =
        readback.deliveryStage === 'started_and_verified'
          ? ` · 已核验投递并启动（状态 ${readback.liveState}）`
          : readback.correlationMatched
            ? ` · 已回读到关联号（状态 ${readback.liveState}）`
            : ` · 回执 ${String(receipt.requestId || 'accepted').slice(0, 14)}`;

      return {
        ok: true,
        delivered: true,
        focused,
        dispatchId: correlationId,
        correlationId,
        sourceKey,
        opId: auditEntry?.opId || null,
        target: {
          botId: verified.botId || null,
          botName: verified.botName,
          chatId: verified.chatId,
          title: verified.title,
          agent: verified.agent,
          hostId: 'local'
        },
        receipt,
        readback,
        sentTimeShanghai: toShanghaiDateTime(receiptSentAt),
        message: `已送达本机「${MAC_BOT_NAME}」Home Chat（关联号 ${correlationId}${stageSuffix}）`
      };
    } catch (err) {
      const msg = String((err && (err.stderr || err.message)) || err).slice(0, 140);
      const retryableId = err?.orcaRequestId || retryRequestId || null;
      const ambiguous = isAmbiguousTransportError(err);

      if (ambiguous) {
        if (ledgerEntry && store && typeof store.updateDispatch === 'function') {
          store.updateDispatch(ledgerEntry.dispatchId, {
            status: 'unknown_receipt',
            retryRequestId: retryableId,
            error: msg
          });
        }
        recordSendAudit({
          task,
          sourceKey,
          correlationId,
          targetChatId: snapshot?._jumpWhitelist?.macHomeTarget?.chatId || null,
          draftLength: finalDraft.length,
          draftSha1,
          status: 'unknown_receipt',
          receipt: null,
          error: msg
        });
        return {
          ok: false,
          statusCode: 504,
          code: 'UNKNOWN_RECEIPT',
          unknownReceipt: true,
          dispatchId: correlationId,
          correlationId,
          retryRequestId: retryableId,
          error: `发送超时或连接中断（${msg}），消息可能已送达「${MAC_BOT_NAME}」Home Chat。已记为「送达未知·待核对」且不会静默重发，请先点「定位 Home ↗」确认。`
        };
      }

      if (ledgerEntry && store && typeof store.updateDispatch === 'function') {
        store.updateDispatch(ledgerEntry.dispatchId, {
          status: 'failed_not_sent',
          retryRequestId: retryableId,
          error: msg
        });
      }
      recordSendAudit({
        task,
        sourceKey,
        correlationId,
        targetChatId: snapshot?._jumpWhitelist?.macHomeTarget?.chatId || null,
        draftLength: finalDraft.length,
        draftSha1,
        status: 'failed',
        receipt: null,
        error: msg
      });
      return {
        ok: false,
        statusCode: 502,
        code: 'SEND_FAILED',
        dispatchId: correlationId,
        correlationId,
        retryRequestId: retryableId,
        error: `发送到「${MAC_BOT_NAME}」Home Chat 失败（${msg}）；已保留草稿，可重试或复制后手动发送（未自动转发）。`
      };
    } finally {
      inFlightSends.delete(flightKey);
    }
  }

  /**
   * 显式手动关联：将一条白名单任务绑定到一条白名单 Orca 执行记录（bot_item / worktree_chat / bot_chat）。
   */
  function linkExecution(snapshot, { taskId, targetKind, targetId }) {
    const task = snapshot?._jumpWhitelist?.tasks?.get(String(taskId || ''));
    if (!task) {
      return { ok: false, statusCode: 404, error: '未找到对应的白名单任务条目' };
    }
    const kind = String(targetKind || '');
    if (!['bot_item', 'worktree_chat', 'bot_chat'].includes(kind)) {
      return { ok: false, statusCode: 400, error: '不支持的关联目标类型' };
    }
    const execTarget = snapshot?._jumpWhitelist?.executions?.get(`${kind}:${String(targetId || '')}`);
    if (!execTarget) {
      return { ok: false, statusCode: 404, error: '未找到对应的白名单 Orca 执行记录，请刷新后重试' };
    }
    if (!store || typeof store.setExplicitLink !== 'function') {
      return { ok: false, statusCode: 500, error: '本地关联存储不可用' };
    }
    const sourceKey =
      task.sourceKey ||
      computeStableSourceKey({ file: task.file, title: task.title, formerTitles: task.formerTitles || [] });
    const saved = store.setExplicitLink(sourceKey, {
      sourceKey,
      taskId: task.id,
      file: task.file,
      lineNumber: task.lineNumber,
      title: task.title,
      titleAliases: [...new Set([task.title, ...(task.formerTitles || [])].filter(Boolean))],
      targetKind: kind,
      targetId: execTarget.targetId,
      itemNumber: execTarget.itemNumber ?? null,
      dispatchId: execTarget.dispatchId || null,
      node: execTarget.node || 'mac',
      botName: execTarget.botName || MAC_BOT_NAME,
      environment: execTarget.environment || null,
      chatId: execTarget.chatId || null,
      worktreeId: execTarget.worktreeId || null,
      workspace: execTarget.workspace || null,
      nodeLabel: execTarget.nodeLabel || null,
      titleSnapshot: execTarget.title || ''
    });
    return {
      ok: true,
      link: saved,
      message: `已显式关联到「${String(execTarget.title || execTarget.targetId).slice(0, 28)}」`
    };
  }

  function unlinkExecution(snapshot, { taskId }) {
    const task = snapshot?._jumpWhitelist?.tasks?.get(String(taskId || ''));
    if (!task) {
      return { ok: false, statusCode: 404, error: '未找到对应的白名单任务条目' };
    }
    if (!store || typeof store.listExplicitLinks !== 'function') {
      return { ok: false, statusCode: 500, error: '本地关联存储不可用' };
    }
    const matched = store.listExplicitLinks().filter((l) => matchesTaskIdentity(task, l));
    let removed = 0;
    for (const l of matched) {
      if (store.removeExplicitLink(l.sourceKey)) removed += 1;
    }
    if (task.sourceKey && store.removeExplicitLink(task.sourceKey)) removed += 1;
    return {
      ok: true,
      removed,
      message: removed > 0 ? '已解除该任务的手动执行关联' : '该任务当前没有手动关联记录'
    };
  }

  /**
   * 定位精确执行会话（优先定位已可靠关联的执行工作区或 Bot 会话，绝不乱跳）。
   * locateMode: 'auto'（默认优先 worktreeId 再 chatId）| 'worktree' | 'chat'
   */
  async function openExecution(snapshot, { taskId = null, targetKind = null, targetId = null, locateMode = 'auto' } = {}) {
    let target = null;
    if (targetKind && targetId) {
      target = snapshot?._jumpWhitelist?.executions?.get(`${String(targetKind)}:${String(targetId)}`) || null;
    } else if (taskId) {
      const task = snapshot?._jumpWhitelist?.tasks?.get(String(taskId));
      const linked = task?.dispatchSummary?.linkedExecution || null;
      if (linked) {
        target =
          snapshot?._jumpWhitelist?.executions?.get(`${linked.targetKind}:${linked.targetId}`) || {
            targetKind: linked.targetKind,
            targetId: linked.targetId,
            itemNumber: linked.itemNumber ?? null,
            dispatchId: linked.dispatchId || null,
            executionSessionId: linked.executionSessionId || null,
            worktreeId: linked.worktreeId,
            workspace: linked.workspace,
            chatId: linked.chatId,
            botName: linked.botName || MAC_BOT_NAME,
            environment: linked.environment || null,
            title: linked.title
          };
      }
    }

    if (!target) {
      return { ok: false, statusCode: 404, error: '未找到可定位的精确执行会话（请先关联或定位 Home Chat）' };
    }

    const mode = ['auto', 'worktree', 'chat'].includes(locateMode) ? locateMode : 'auto';
    const coordTag = [
      target.itemNumber ? `Item #${target.itemNumber}` : null,
      target.dispatchId ? target.dispatchId : null,
      target.executionSessionId ? `会话 ${String(target.executionSessionId).slice(0, 8)}` : null
    ]
      .filter(Boolean)
      .join(' · ');

    try {
      if ((mode === 'auto' || mode === 'worktree') && target.worktreeId) {
        await execFn('orca', ['worktree', 'activate', '--worktree', `id:${target.worktreeId}`, '--json'], {
          timeout: 6000
        });
        return {
          ok: true,
          focusKind: 'worktree_activate',
          locateScope: 'worktree_only',
          worktreeId: target.worktreeId,
          dispatchId: target.dispatchId || null,
          executionSessionId: target.executionSessionId || null,
          message: `已在 Orca 激活执行工作区（仅支持定位所在工作区，不支持直达单个会话；${String(target.title || target.workspace || '目标工作区').slice(0, 24)}${coordTag ? ` · ${coordTag}` : ''}）`
        };
      }
      if ((mode === 'auto' || mode === 'chat') && target.chatId) {
        const args = [
          'bot',
          'chats',
          'open',
          target.chatId,
          '--bot',
          target.botName || MAC_BOT_NAME,
          '--focus',
          '--json'
        ];
        if (target.environment) args.push('--environment', target.environment);
        await execFn('orca', args, { timeout: 6000 });
        return {
          ok: true,
          focusKind: 'bot_chat_open',
          locateScope: 'bot_chat',
          chatId: target.chatId,
          dispatchId: target.dispatchId || null,
          executionSessionId: target.executionSessionId || null,
          message: `已在 Orca 聚焦 Bot 会话「${String(target.title || 'Bot 会话').slice(0, 26)}」${coordTag ? `（${coordTag}）` : ''}`
        };
      }
      return {
        ok: false,
        statusCode: 422,
        error:
          mode === 'worktree'
            ? '该执行记录未附带工作区 ID，可点「定位 Home ↗」或关联具体工作区会话'
            : '该执行记录缺少工作区或会话 ID，可点「定位 Home ↗」查看'
      };
    } catch (err) {
      const msg = String((err && (err.stderr || err.message)) || err);
      return { ok: false, statusCode: 502, error: `定位执行会话失败：${msg.slice(0, 120)}` };
    }
  }

  async function openKnowledge(knowledgeDetail, { itemId = null, special = null } = {}) {
    const key =
      special === 'board'
        ? 'special:board'
        : special === 'workbench'
          ? 'special:workbench'
          : String(itemId || '').trim();
    if (!key) {
      return { ok: false, statusCode: 400, error: '缺少知识条目标识' };
    }
    const entry = knowledgeDetail?._whitelist?.get(key);
    if (!entry) {
      return { ok: false, statusCode: 404, error: '未找到对应的白名单知识文档，请刷新知识库后重试' };
    }
    try {
      assertInsideAllowedKnowledgeDir(entry.filePath, entry.relPath);
    } catch (err) {
      return { ok: false, statusCode: 403, error: err instanceof Error ? err.message : '路径校验失败' };
    }
    await execFn('open', [entry.obsidianUri], { timeout: 5000 });
    return {
      ok: true,
      relPath: entry.relPath,
      title: entry.title,
      message: `已在 Obsidian 打开 ${entry.relPath}`
    };
  }

  async function openReminder(snapshot, { reminderId }) {
    const entry = snapshot?._jumpWhitelist?.reminders?.get(String(reminderId || ''));
    if (!entry) {
      return { ok: false, statusCode: 404, error: '未找到对应的白名单 Mac 提醒条目' };
    }
    if (!/^x-apple-reminder:\/\/[A-Za-z0-9-]+$/.test(entry.reminderId)) {
      return { ok: false, statusCode: 400, error: '提醒标识格式无效' };
    }
    await execFn('open', [entry.reminderId], { timeout: 5000 });
    return { ok: true, message: '已在 Mac 提醒事项中定位该提醒' };
  }

  async function openTasksDir() {
    if (process.platform !== 'darwin' && execFn === execFileAsync) {
      return { ok: false, statusCode: 400, error: '当前非 macOS 环境，无法自动打开本地任务目录' };
    }
    if (!fs.existsSync(tasksDir)) {
      return { ok: false, statusCode: 404, error: '任务目录尚未创建，请先初始化或新建一条任务' };
    }
    const realRoot = fs.realpathSync(tasksDir);
    await execFn('open', [realRoot], { timeout: 5000 });
    return { ok: true, message: '已在访达中打开任务目录' };
  }

  async function requestRemindersAuth() {
    if (requestAuthFn) return requestAuthFn();
    return requestMacRemindersAuth({ execFn });
  }

  async function openRemindersSettings() {
    await execFn('open', [REMINDERS_SETTINGS_URI], { timeout: 5000 });
    return { ok: true, message: '已打开「系统设置 → 隐私与安全性 → 提醒事项」' };
  }

  /**
   * 实时回读并核验指定任务最近一次发送到本机「mac 助手」Home Chat 的目标与投递/启动状态。
   * 绝不外泄无关聊天记录；仅回读目标归属、会话实时状态、关联号匹配布尔与关联执行摘要。
   */
  async function readbackMacHomeDispatch(snapshot, { taskId = null, correlationId = null, dispatchId = null } = {}) {
    const task = taskId ? snapshot?._jumpWhitelist?.tasks?.get(String(taskId)) || null : null;
    if (taskId && !task) {
      return { ok: false, statusCode: 404, code: 'TASK_NOT_FOUND', error: '未找到对应的白名单任务条目' };
    }
    const cleanCorr =
      correlationId && /^bd_[a-f0-9]{8}$/i.test(String(correlationId))
        ? String(correlationId).toLowerCase()
        : null;
    const cleanDispId =
      dispatchId && /^[A-Za-z0-9_-]{4,64}$/.test(String(dispatchId)) ? String(dispatchId) : null;

    const allDispatches = store && typeof store.listDispatches === 'function' ? store.listDispatches(250) : [];
    const matchedRecord =
      (cleanDispId && allDispatches.find((d) => d.dispatchId === cleanDispId || d.correlationId === cleanDispId)) ||
      (cleanCorr && allDispatches.find((d) => d.correlationId === cleanCorr || d.dispatchId === cleanCorr)) ||
      (task && allDispatches.find((d) => matchesTaskIdentity(task, d))) ||
      null;

    const effectiveCorr = cleanCorr || matchedRecord?.correlationId || task?.dispatchSummary?.reusableCorrelationId || null;
    if (!matchedRecord && !effectiveCorr) {
      return {
        ok: false,
        statusCode: 404,
        code: 'DISPATCH_NOT_FOUND',
        error: '未找到该任务发送到本机 Mac 助手的派发记录，请先确认发送后再核验。'
      };
    }

    const verified = await verifyLocalMacHomeTarget();
    if (!verified.ok) return verified;

    // P1-1 fix: pass ONLY confirmed acceptance receipt.requestId (NEVER unconfirmed timeout retryRequestId!)
    const readback = await verifyMacHomeDeliveryReadback({
      chatId: verified.chatId,
      botId: verified.botId,
      botName: verified.botName,
      correlationId: effectiveCorr,
      requestId: matchedRecord?.receipt?.requestId || null,
      turnId: matchedRecord?.receipt?.turnId || null
    });

    const nextStatus = matchedRecord
      ? matchedRecord.status === 'unknown_receipt' && readback.correlationMatched
        ? 'delivered'
        : matchedRecord.status
      : readback.correlationMatched
        ? 'delivered'
        : 'unknown_receipt';

    if (matchedRecord && store && typeof store.updateDispatch === 'function') {
      store.updateDispatch(matchedRecord.dispatchId, {
        status: nextStatus,
        readback
      });
    }

    const linkedExecution = task?.dispatchSummary?.linkedExecution || null;
    const stageLabel =
      readback.deliveryStage === 'started_and_verified'
        ? `已验证送达并启动处理（状态：${readback.liveState}）`
        : readback.deliveryStage === 'delivered_verified'
          ? `已验证送达本机「${MAC_BOT_NAME}」Home（尚未确认开始处理 · 关联号匹配=${readback.correlationMatched ? '是' : '回执确认'}，状态：${readback.liveState}）`
          : readback.deliveryStage === 'not_found_in_readback'
            ? `未在 Home Chat 近期记录中发现该关联号（未确认送达，状态：${readback.liveState}，请先定位 Home 核对）`
            : readback.deliveryStage === 'readback_unavailable'
              ? `暂无法回读会话状态（${readback.warning || '请稍后重试'}）`
              : `尚未确认送达（状态：${readback.liveState}）`;

    return {
      ok: true,
      delivered: nextStatus === 'delivered',
      target: {
        botId: verified.botId || null,
        botName: verified.botName,
        chatId: verified.chatId,
        title: verified.title,
        agent: verified.agent,
        hostId: 'local'
      },
      dispatchStatus: nextStatus,
      correlationId: effectiveCorr,
      readback,
      linkedExecution: linkedExecution
        ? {
            itemNumber: linkedExecution.itemNumber ?? null,
            title: linkedExecution.title || '',
            statusLabel: linkedExecution.statusLabel || '',
            matchLabel: linkedExecution.matchLabel || ''
          }
        : null,
      message: `${stageLabel}${effectiveCorr ? ` · ${effectiveCorr}` : ''}`
    };
  }

  return {
    openTask,
    openKnowledge,
    openSession,
    openChat,
    openMacHome,
    openExecution,
    linkExecution,
    unlinkExecution,
    sendTaskToMacHome,
    readbackMacHomeDispatch,
    copyDraft: copyFn,
    openReminder,
    openTasksDir,
    requestRemindersAuth,
    openRemindersSettings
  };
}
