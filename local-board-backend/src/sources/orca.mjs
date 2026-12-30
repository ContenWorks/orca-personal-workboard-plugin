import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  MAC_BOT_NAME,
  MINI_BOT_NAME,
  ORCA_LOCAL_TIMEOUT_MS,
  ORCA_MINI_TIMEOUT_MS
} from '../config.mjs';
import { formatRelativeStamp, toShanghaiDate, toShanghaiDateTime, todayShanghai } from '../utils/dates.mjs';
import { buildDeliveryEvidence, indexWorkerDoneReceipts } from '../utils/delivery-receipt.mjs';
import { extractDeclaredItemCorrelationIds } from '../utils/dispatch-identity.mjs';

const LOCAL_INBOX_LIMIT = 100;
const MINI_INBOX_LIMIT = 60;

const execFileAsync = promisify(execFile);

function pathBase(p) {
  const s = String(p || '').replace(/\/+$/, '');
  const idx = s.lastIndexOf('/');
  return idx >= 0 ? s.slice(idx + 1) : s;
}

async function runOrcaJson(args, timeoutMs, execFn = execFileAsync) {
  const { stdout } = await execFn('orca', args, {
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024
  });
  const text = String(stdout || '').trim();
  const parsed = JSON.parse(text);
  if (parsed && parsed.ok === false) {
    const err = new Error(parsed.error?.message || parsed.error?.code || 'orca_error');
    err.orcaCode = parsed.error?.code || 'orca_error';
    throw err;
  }
  return parsed?.result ?? parsed;
}

function mapBotItemStatus(status) {
  switch (status) {
    case 'in_progress':
      return { state: 'running', label: '进行中' };
    case 'needs_you':
      return { state: 'needs_decision', label: '待你决策' };
    case 'waiting':
      return { state: 'waiting', label: '等待中' };
    case 'done':
      return { state: 'done', label: '已完成' };
    case 'cancelled':
      return { state: 'cancelled', label: '已取消' };
    default:
      return { state: status || 'unknown', label: status || '未知' };
  }
}

function mapWorkerState(worker) {
  if (worker.liveness === 'live' && (worker.state === 'ready' || worker.state === 'working' || worker.outcome === 'in_progress')) {
    return { state: 'running', label: '运行中' };
  }
  if (worker.state === 'succeeded') return { state: 'done', label: '已完成' };
  if (worker.state === 'failed') return { state: 'failed', label: '执行失败' };
  if (worker.state === 'stopped' || worker.state === 'abandoned') return { state: 'stopped', label: '已停止' };
  return { state: worker.state || 'unknown', label: worker.state || '未知' };
}

function pickLatestDispatchLink(dispatchLinks) {
  if (!dispatchLinks || !dispatchLinks.length) return null;
  const indexed = dispatchLinks.map((link, idx) => ({ link, idx }));
  const supersededRefs = new Set();
  for (const { link } of indexed) {
    if (link.latest && link.ref && link.latest !== link.ref) {
      supersededRefs.add(link.ref);
    }
  }

  const pickBest = (pool) => {
    if (!pool.length) return null;
    const nonSuperseded = pool.filter(({ link }) => !(link.ref && !link.latest && supersededRefs.has(link.ref)));
    const activePool = nonSuperseded.length ? nonSuperseded : pool;
    activePool.sort((a, b) => {
      const ta = a.link.settledAt || a.link.startedAt || 0;
      const tb = b.link.settledAt || b.link.startedAt || 0;
      if (tb !== ta) return tb - ta;
      return b.idx - a.idx;
    });
    return activePool[0].link;
  };

  // 双 working 场景：明确按未替代关系 + 最新 startedAt/settledAt（同时间取数组靠后项）决定，绝不取旧在前！
  const workingPool = indexed.filter(({ link }) => link.state === 'working');
  if (workingPool.length) {
    return pickBest(workingPool);
  }
  return pickBest(indexed);
}

function normalizeItemsAndWorkers({
  nodeKey,
  nodeLabel,
  botName,
  environment,
  itemsRaw,
  workersRaw,
  chatsRaw,
  inboxMessagesRaw,
  inboxReadable = false,
  inboxLimit = LOCAL_INBOX_LIMIT,
  taskMap,
  now
}) {
  const todayYmd = todayShanghai(now);
  const chatById = new Map((chatsRaw || []).map((c) => [c.id, c]));
  const workerByDispatch = new Map((workersRaw || []).map((w) => [w.dispatchId, w]));
  const { byDispatch: receiptByDispatch, oldestMs: inboxOldestMs } = indexWorkerDoneReceipts(inboxMessagesRaw || []);
  const inboxTruncated = Boolean(inboxReadable && Array.isArray(inboxMessagesRaw) && inboxMessagesRaw.length >= inboxLimit);
  const linkedDispatches = new Set();

  const agentRecords = [];

  for (const item of itemsRaw || []) {
    const mapped = mapBotItemStatus(item.status);
    const links = Array.isArray(item.links) ? item.links : [];
    const dispatchLinks = links.filter((l) => l.kind === 'dispatch');
    for (const l of dispatchLinks) {
      if (l.ref) linkedDispatches.add(l.ref);
      if (l.latest) linkedDispatches.add(l.latest);
    }

    const activeLink = pickLatestDispatchLink(dispatchLinks);
    const isResumedNewDispatch = Boolean(activeLink?.latest && activeLink.ref && activeLink.latest !== activeLink.ref);
    const effectiveDispatchId = activeLink?.latest || activeLink?.ref || null;

    // 续派新轮次（ref=ctx_old / latest=ctx_new）严禁回退查询旧 ref 的 worker 或 receipt！
    const liveWorker = effectiveDispatchId ? workerByDispatch.get(effectiveDispatchId) || null : null;
    const doneReceipt = effectiveDispatchId ? receiptByDispatch.get(effectiveDispatchId) || null : null;
    const previousReceipt = isResumedNewDispatch && activeLink?.ref ? receiptByDispatch.get(activeLink.ref) || null : null;

    const delivery = buildDeliveryEvidence({
      kind: 'bot_item',
      item,
      activeLink,
      allLinks: links,
      worker: liveWorker,
      receipt: doneReceipt,
      previousReceipt,
      inboxReadable,
      inboxTruncated,
      inboxOldestMs
    });

    const chatId = item.chat?.id || null;
    const chatInfo = chatId ? chatById.get(chatId) : null;

    const updatedMs = item.updatedAt || item.lastActivityAt || item.createdAt || null;
    const closedDate = item.closedAt ? toShanghaiDate(item.closedAt) : null;
    const completedToday = Boolean(item.status === 'done' && closedDate === todayYmd);

    let latestEvidence = null;
    if (delivery.subject) {
      latestEvidence = `${delivery.subject}${delivery.bodyPreview ? `：${delivery.bodyPreview.slice(0, 140)}` : ''}`;
    } else if (activeLink?.reason) {
      latestEvidence = activeLink.reason.slice(0, 160);
    } else if (item.closeNote) {
      latestEvidence = item.closeNote;
    } else if (item.doneMeans) {
      latestEvidence = `完成口径：${item.doneMeans}`;
    }

    const linkBlobs = dispatchLinks
      .map((l) => [l.ref, l.latest, l.title, l.reason, l.report?.subject, l.report?.body].filter(Boolean).join(' '))
      .join(' ');
    const searchBlob = [
      item.title,
      item.description,
      item.doneMeans,
      item.closeNote,
      item.question,
      linkBlobs,
      doneReceipt?.subject,
      doneReceipt?.body
    ]
      .filter(Boolean)
      .join(' ');
    // 仅从 Item 明确关联声明字段（description / title 约定声明）提取可信关联号，绝不从回执/正文引用提取！
    const correlationIds = extractDeclaredItemCorrelationIds({
      title: item.title,
      description: item.description
    });

    agentRecords.push({
      id: `item_${nodeKey}_${item.number}`,
      kind: 'bot_item',
      node: nodeKey,
      nodeLabel,
      botName,
      environment: environment || null,
      itemNumber: item.number,
      itemUid: item.uid,
      title: item.title || `Item #${item.number}`,
      description: item.description || null,
      searchBlob,
      correlationIds,
      status: mapped.state,
      statusLabel: mapped.label,
      rawStatus: item.status,
      needsDecision: item.status === 'needs_you' || Boolean(item.question),
      question: item.question || null,
      doneMeans: item.doneMeans || null,
      latestEvidence,
      chatId,
      chatTitle: item.chat?.title || chatInfo?.title || (item.chat?.kind === 'home' ? 'Home' : '任务会话'),
      dispatchId: delivery.dispatchId,
      originalDispatchId: delivery.originalDispatchId,
      latestDispatchId: delivery.latestDispatchId,
      taskId: delivery.taskId,
      executionSessionId: delivery.executionSessionId,
      worktreeId: delivery.worktreeId,
      terminalId: delivery.terminalId,
      workerAgent: liveWorker?.agent || activeLink?.agent || null,
      workerLiveness: delivery.workerLiveness,
      workerState: delivery.workerState,
      delivery,
      linkCount: dispatchLinks.length,
      failedLinkCount: dispatchLinks.filter((l) => l.state === 'failed').length,
      createdAtMs: item.createdAt || null,
      updatedAtMs: updatedMs,
      updatedAt: updatedMs ? formatRelativeStamp(updatedMs, now) : '未知',
      updatedAtExact: updatedMs ? toShanghaiDateTime(updatedMs) : null,
      closedDate,
      completedToday,
      isActive: item.status === 'in_progress' || item.status === 'needs_you' || item.status === 'waiting'
    });
  }

  // Add recent live or notable unlinked workers (not already attached to a Bot Item)
  for (const w of workersRaw || []) {
    if (linkedDispatches.has(w.dispatchId)) continue;
    const mapped = mapWorkerState(w);
    const taskInfo = taskMap.get(w.taskId);
    const doneReceipt = receiptByDispatch.get(w.dispatchId) || null;
    const delivery = buildDeliveryEvidence({
      kind: 'worker',
      worker: w,
      receipt: doneReceipt,
      inboxReadable,
      inboxTruncated,
      inboxOldestMs
    });
    const isLive = w.liveness === 'live';
    const isFailed = w.state === 'failed';
    if (!isLive && !isFailed && !taskInfo && !doneReceipt) continue;

    const searchBlob = [taskInfo?.title, taskInfo?.runObjective, w.dispatchId, w.taskId, doneReceipt?.subject, doneReceipt?.body]
      .filter(Boolean)
      .join(' ');
    // 未挂载到 Item 的独立 Worker 没有显式 Item 关联声明，绝不从回执正文自动抢占关联号！
    const correlationIds = [];

    agentRecords.push({
      id: `worker_${nodeKey}_${w.dispatchId}`,
      kind: 'worker',
      node: nodeKey,
      nodeLabel,
      botName,
      environment: environment || null,
      itemNumber: null,
      title: taskInfo?.title || doneReceipt?.subject || `Worker ${w.dispatchId}`,
      searchBlob,
      correlationIds,
      status: mapped.state,
      statusLabel: mapped.label,
      rawStatus: w.state,
      needsDecision: false,
      question: null,
      doneMeans: null,
      latestEvidence: delivery.subject
        ? `${delivery.subject}${delivery.bodyPreview ? `：${delivery.bodyPreview.slice(0, 120)}` : ''}`
        : isFailed
          ? `派发 ${w.dispatchId} 执行失败（${w.agent || 'worker'}）`
          : isLive
            ? `派发 ${w.dispatchId} 正在活跃执行（${w.agent || 'worker'}）`
            : `派发 ${w.dispatchId} 状态：${mapped.label}`,
      chatId: null,
      chatTitle: taskInfo?.runObjective ? taskInfo.runObjective.slice(0, 32) : '编排任务',
      dispatchId: w.dispatchId,
      originalDispatchId: w.dispatchId,
      latestDispatchId: null,
      taskId: w.taskId,
      executionSessionId: delivery.executionSessionId,
      worktreeId: w.workspace || null,
      terminalId: w.terminal || null,
      workerAgent: w.agent || null,
      workerLiveness: w.liveness || null,
      workerState: w.state || null,
      delivery,
      linkCount: 0,
      failedLinkCount: isFailed ? 1 : 0,
      updatedAtMs: doneReceipt?.createdAtMs || null,
      updatedAt: isLive ? '活跃中' : doneReceipt?.createdAtMs ? formatRelativeStamp(doneReceipt.createdAtMs, now) : '已退出',
      updatedAtExact: doneReceipt?.createdAtMs ? toShanghaiDateTime(doneReceipt.createdAtMs) : null,
      closedDate: null,
      completedToday: false,
      isActive: isLive
    });
  }

  // Recent bot chats across sessions (for cross-session visibility and jumps)
  const sessions = (chatsRaw || [])
    .filter((c) => !c.closed || (c.lastActivityAt && now.getTime() - c.lastActivityAt < 48 * 3_600_000))
    .slice(0, 12)
    .map((c) => ({
      id: c.id,
      node: nodeKey,
      nodeLabel,
      botName,
      environment: environment || null,
      title: c.title || (c.home ? 'Home' : '未命名会话'),
      home: Boolean(c.home),
      closed: Boolean(c.closed),
      lastActivityAt: c.lastActivityAt || null,
      lastActivityLabel: c.lastActivityAt ? formatRelativeStamp(c.lastActivityAt, now) : '未知',
      lastAsked: c.lastAsked ? String(c.lastAsked).slice(0, 110) : null,
      lastSaid: c.lastSaid ? String(c.lastSaid).slice(0, 140) : null
    }));

  // Sort: active/needs_decision first, then newest updatedAtMs
  agentRecords.sort((a, b) => {
    const pa = a.needsDecision ? 0 : a.isActive ? 1 : a.status === 'failed' ? 2 : 3;
    const pb = b.needsDecision ? 0 : b.isActive ? 1 : b.status === 'failed' ? 2 : 3;
    if (pa !== pb) return pa - pb;
    return (b.updatedAtMs || 0) - (a.updatedAtMs || 0);
  });

  return { agentRecords, sessions };
}

async function fetchTaskMap(envArgs, timeoutMs, execFn) {
  const map = new Map();
  try {
    const runsRes = await runOrcaJson(['orchestration', 'run-list', ...envArgs, '--json'], timeoutMs, execFn);
    const runs = (runsRes?.runs || []).filter((r) => r.id && !r.legacy && r.id !== 'run_unbound').slice(0, 4);
    await Promise.all(
      runs.map(async (run) => {
        try {
          const tRes = await runOrcaJson(
            ['orchestration', 'task-list', '--run', run.id, ...envArgs, '--json'],
            timeoutMs,
            execFn
          );
          for (const t of tRes?.tasks || []) {
            map.set(t.id, { ...t, runId: run.id, runObjective: run.objective });
          }
        } catch {
          // Single run failure does not break overall read
        }
      })
    );
  } catch {
    // Non-fatal
  }
  return map;
}

export async function readOrcaLocal({ timeoutMs = ORCA_LOCAL_TIMEOUT_MS, execFn = execFileAsync, now = new Date() } = {}) {
  const started = Date.now();
  try {
    const statusRes = await runOrcaJson(['status', '--json'], timeoutMs, execFn);
    if (!statusRes?.runtime?.reachable) {
      return {
        status: {
          state: 'offline',
          label: 'Orca 未连接',
          message: '本机 Orca 运行时不可达',
          updatedAt: now.toISOString(),
          durationMs: Date.now() - started
        },
        agentRecords: [],
        sessions: [],
        worktreeSessions: [],
        workspaces: [],
        macHomeTarget: {
          available: false,
          botName: MAC_BOT_NAME,
          botPaused: false,
          chatId: null,
          title: 'Home',
          agent: null,
          hostId: 'local',
          reason: '本机 Orca 运行时当前不可达'
        },
        miniEnvCandidate: null
      };
    }

    const [botsRes, itemsRes, chatsRes, workersRes, inboxRes, taskMap, agentsRes, worktreesRes] = await Promise.all([
      runOrcaJson(['bot', 'list', '--json'], timeoutMs, execFn).catch(() => ({ bots: [] })),
      runOrcaJson(['bot', 'item', 'list', '--bot', MAC_BOT_NAME, '--all', '--json'], timeoutMs, execFn).catch(() => ({
        items: []
      })),
      runOrcaJson(['bot', 'chats', '--bot', MAC_BOT_NAME, '--all', '--json'], timeoutMs, execFn).catch(() => ({
        chats: []
      })),
      runOrcaJson(['orchestration', 'worker-list', '--json'], timeoutMs, execFn).catch(() => ({ workers: [] })),
      runOrcaJson(['orchestration', 'inbox', '--limit', String(LOCAL_INBOX_LIMIT), '--full', '--json'], timeoutMs, execFn).catch(() => null),
      fetchTaskMap([], timeoutMs, execFn),
      runOrcaJson(['agent', 'list', '--json'], timeoutMs, execFn).catch(() => ({ agents: [] })),
      runOrcaJson(['worktree', 'list', '--json'], timeoutMs, execFn).catch(() => ({ worktrees: [] }))
    ]);

    const miniBot = (botsRes?.bots || []).find((b) => b.name === MINI_BOT_NAME || b.server?.name);
    const miniEnvCandidate = miniBot?.server?.name || miniBot?.server?.on || null;

    const normalized = normalizeItemsAndWorkers({
      nodeKey: 'mac',
      nodeLabel: 'Mac 助手',
      botName: MAC_BOT_NAME,
      environment: null,
      itemsRaw: itemsRes?.items || [],
      workersRaw: workersRes?.workers || [],
      chatsRaw: chatsRes?.chats || [],
      inboxMessagesRaw: inboxRes?.messages || [],
      inboxReadable: Boolean(inboxRes && Array.isArray(inboxRes.messages)),
      inboxLimit: LOCAL_INBOX_LIMIT,
      taskMap,
      now
    });

    const botChatIds = new Set(normalized.sessions.map((s) => s.id));
    const worktreeSessions = (agentsRes?.agents || [])
      .filter((a) => a.orcaSessionId && a.kind === 'chat' && !botChatIds.has(a.orcaSessionId) && a.workspace !== MAC_BOT_NAME)
      .map((a) => ({
        id: a.orcaSessionId,
        kind: 'worktree_chat',
        node: 'mac',
        nodeLabel: a.repo ? `${a.repo} · ${a.workspace || '工作区'}` : a.workspace || 'Orca 工作区',
        agent: a.agent || 'codex',
        state: a.state || 'done',
        worktreeId: a.worktreeId || null,
        workspace: a.workspace || null,
        repo: a.repo || null,
        title: a.title || a.workspace || '历史会话',
        lastAssistantMessage: a.lastAssistantMessage ? String(a.lastAssistantMessage).slice(0, 220) : null,
        updatedAtMs: a.updatedAt || null,
        updatedAtLabel: a.updatedAt ? formatRelativeStamp(a.updatedAt, now) : '未知'
      }))
      .sort((a, b) => (b.updatedAtMs || 0) - (a.updatedAtMs || 0));

    const workspaces = (worktreesRes?.worktrees || [])
      .filter((w) => w.id && w.path && !w.isArchived && w.workspaceKind !== 'folder-workspace' && w.repo !== 'Bots')
      .map((w) => {
        const repoName = w.repo || w.repoName || pathBase(w.path);
        return {
          id: w.id,
          name: w.displayName || w.name || repoName,
          repo: repoName,
          path: w.path,
          kind: w.workspaceKind || w.kind || 'git'
        };
      });

    const localMacBots = (botsRes?.bots || []).filter((b) => b.name === MAC_BOT_NAME && !b.server);
    const macBot = localMacBots.length === 1 ? localMacBots[0] : null;
    const homeChats = (chatsRes?.chats || []).filter((c) => c.home === true && !c.closed);
    let macHomeTarget;
    if (localMacBots.length === 0) {
      macHomeTarget = {
        available: false,
        botId: null,
        botName: MAC_BOT_NAME,
        botPaused: false,
        chatId: null,
        title: 'Home',
        agent: null,
        hostId: 'local',
        reason: `本机未找到「${MAC_BOT_NAME}」主 Bot`
      };
    } else if (localMacBots.length > 1) {
      macHomeTarget = {
        available: false,
        botId: null,
        botName: MAC_BOT_NAME,
        botPaused: false,
        chatId: null,
        title: 'Home',
        agent: null,
        hostId: 'local',
        reason: `本机检测到 ${localMacBots.length} 个同名「${MAC_BOT_NAME}」，目标不唯一已阻断`
      };
    } else if (macBot.paused) {
      macHomeTarget = {
        available: false,
        botId: macBot.id || null,
        botName: MAC_BOT_NAME,
        botPaused: true,
        chatId: homeChats[0]?.id || null,
        title: homeChats[0]?.title || 'Home',
        agent: macBot.agent || null,
        hostId: 'local',
        reason: `「${MAC_BOT_NAME}」当前已暂停，请先恢复后再发送`
      };
    } else if (homeChats.length !== 1) {
      macHomeTarget = {
        available: false,
        botId: macBot.id || null,
        botName: MAC_BOT_NAME,
        botPaused: false,
        chatId: null,
        title: 'Home',
        agent: macBot.agent || null,
        hostId: 'local',
        reason: homeChats.length === 0 ? `未找到「${MAC_BOT_NAME}」活跃的 Home Chat` : `检测到 ${homeChats.length} 个 Home Chat，目标不唯一已阻断`
      };
    } else {
      macHomeTarget = {
        available: true,
        botId: macBot.id || null,
        botName: MAC_BOT_NAME,
        botPaused: false,
        chatId: homeChats[0].id,
        title: homeChats[0].title || 'Home',
        agent: macBot.agent || 'codex',
        hostId: 'local',
        reason: null
      };
    }

    const activeCount = normalized.agentRecords.filter((r) => r.isActive).length;
    return {
      status: {
        state: 'ok',
        label: '已连接',
        message: `Items ${(itemsRes?.items || []).length} · 活跃 ${activeCount} · 跨会话 ${normalized.sessions.length + worktreeSessions.length}`,
        updatedAt: now.toISOString(),
        durationMs: Date.now() - started,
        activeCount,
        totalItems: (itemsRes?.items || []).length,
        sessionCount: normalized.sessions.length + worktreeSessions.length
      },
      agentRecords: normalized.agentRecords,
      sessions: normalized.sessions,
      worktreeSessions,
      workspaces,
      macHomeTarget,
      miniEnvCandidate
    };
  } catch (err) {
    const msg = String((err && (err.stderr || err.message)) || err);
    const isPerm = /runtime_access_denied|permission|denied/i.test(msg);
    return {
      status: {
        state: isPerm ? 'permission_denied' : 'offline',
        label: isPerm ? '无访问权限' : 'Orca 不可达',
        message: isPerm ? '无权限访问本机 Orca 运行时' : `本机 Orca 读取失败：${msg.slice(0, 140)}`,
        updatedAt: now.toISOString(),
        durationMs: Date.now() - started
      },
      agentRecords: [],
      sessions: [],
      worktreeSessions: [],
      workspaces: [],
      macHomeTarget: {
        available: false,
        botName: MAC_BOT_NAME,
        botPaused: false,
        chatId: null,
        title: 'Home',
        agent: null,
        hostId: 'local',
        reason: isPerm ? '无权限访问本机 Orca 运行时' : '本机 Orca 当前不可达'
      },
      miniEnvCandidate: null
    };
  }
}

export async function readOrcaMini({
  environmentName,
  timeoutMs = ORCA_MINI_TIMEOUT_MS,
  execFn = execFileAsync,
  now = new Date()
} = {}) {
  const started = Date.now();
  let envName = environmentName || null;

  try {
    if (!envName) {
      const envRes = await runOrcaJson(['environment', 'list', '--json'], timeoutMs, execFn);
      const firstEnv = (envRes?.environments || [])[0];
      envName = firstEnv?.name || firstEnv?.id || null;
    }

    if (!envName) {
      return {
        status: {
          state: 'offline',
          label: '未配对 Mini',
          message: '未发现已配对的 Mac Mini Orca 环境',
          updatedAt: now.toISOString(),
          durationMs: Date.now() - started,
          environment: null
        },
        agentRecords: [],
        sessions: []
      };
    }

    const envArgs = ['--environment', envName];
    const miniStatus = await runOrcaJson(['status', ...envArgs, '--json'], timeoutMs, execFn);
    if (!miniStatus?.runtime?.reachable) {
      return {
        status: {
          state: 'offline',
          label: 'Mini 离线',
          message: `远程 Mini (${envName}) 当前不可达`,
          updatedAt: now.toISOString(),
          durationMs: Date.now() - started,
          environment: envName
        },
        agentRecords: [],
        sessions: []
      };
    }

    const [itemsRes, chatsRes, workersRes, inboxRes, taskMap] = await Promise.all([
      runOrcaJson(['bot', 'item', 'list', '--bot', MINI_BOT_NAME, ...envArgs, '--all', '--json'], timeoutMs, execFn).catch(
        () => ({ items: [] })
      ),
      runOrcaJson(['bot', 'chats', '--bot', MINI_BOT_NAME, ...envArgs, '--all', '--json'], timeoutMs, execFn).catch(
        () => ({ chats: [] })
      ),
      runOrcaJson(['orchestration', 'worker-list', ...envArgs, '--json'], timeoutMs, execFn).catch(() => ({
        workers: []
      })),
      runOrcaJson(['orchestration', 'inbox', '--limit', String(MINI_INBOX_LIMIT), '--full', ...envArgs, '--json'], timeoutMs, execFn).catch(
        () => null
      ),
      fetchTaskMap(envArgs, timeoutMs, execFn)
    ]);

    const normalized = normalizeItemsAndWorkers({
      nodeKey: 'mini',
      nodeLabel: `Mini (${envName})`,
      botName: MINI_BOT_NAME,
      environment: envName,
      itemsRaw: itemsRes?.items || [],
      workersRaw: workersRes?.workers || [],
      chatsRaw: chatsRes?.chats || [],
      inboxMessagesRaw: inboxRes?.messages || [],
      inboxReadable: Boolean(inboxRes && Array.isArray(inboxRes.messages)),
      inboxLimit: MINI_INBOX_LIMIT,
      taskMap,
      now
    });

    const activeCount = normalized.agentRecords.filter((r) => r.isActive).length;
    return {
      status: {
        state: 'ok',
        label: 'Mini 在线',
        message: `远程 ${envName} 已连接 · Items ${(itemsRes?.items || []).length} · 活跃 ${activeCount}`,
        updatedAt: now.toISOString(),
        durationMs: Date.now() - started,
        environment: envName,
        activeCount,
        totalItems: (itemsRes?.items || []).length,
        sessionCount: normalized.sessions.length
      },
      agentRecords: normalized.agentRecords,
      sessions: normalized.sessions
    };
  } catch (err) {
    const msg = String((err && (err.stderr || err.message)) || err);
    const isTimeout = Boolean(err && (err.killed || err.code === 'ETIMEDOUT' || /timed out/i.test(msg)));
    return {
      status: {
        state: 'offline',
        label: isTimeout ? 'Mini 超时/离线' : 'Mini 离线',
        message: isTimeout
          ? `连接 Mini (${envName || '未指定'}) 超时，节点可能离线或网络不可达`
          : `Mini (${envName || '未指定'}) 不可达：${msg.slice(0, 120)}`,
        updatedAt: now.toISOString(),
        durationMs: Date.now() - started,
        environment: envName
      },
      agentRecords: [],
      sessions: []
    };
  }
}
