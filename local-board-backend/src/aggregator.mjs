import {
  AUTO_REFRESH_MS,
  CACHE_TTL_MS,
  KNOWLEDGE_CACHE_TTL_MS,
  PROJECT_FILE_MAP,
  REMINDERS_LIST_NAME,
  STALE_THRESHOLD_MS,
  TASKS_DIR,
  VAULT_DIR,
  VAULT_NAME
} from './config.mjs';
import { createIdentityManager } from './identity.mjs';
import { readKnowledgeDetail, readKnowledgeSummary } from './sources/knowledge.mjs';
import { readObsidianTasks } from './sources/obsidian.mjs';
import { readOrcaLocal, readOrcaMini } from './sources/orca.mjs';
import { readPipelineMirrorDocument, readPipelineMirrorSummary } from './sources/pipeline-mirror.mjs';
import { reconcileAll } from './sources/reconcile.mjs';
import { readMacReminders } from './sources/reminders.mjs';
import { toShanghaiDateTime } from './utils/dates.mjs';
import { sanitizeHistoryOpForPublic } from './writes/conflict-service.mjs';
import { createLocalStateStore } from './writes/store.mjs';

export function createBoardAggregator(overrides = {}) {
  const fetchers = {
    obsidian: overrides.readObsidianTasks || readObsidianTasks,
    reminders: overrides.readMacReminders || readMacReminders,
    orcaLocal: overrides.readOrcaLocal || readOrcaLocal,
    orcaMini: overrides.readOrcaMini || readOrcaMini,
    knowledgeSummary: overrides.readKnowledgeSummary || readKnowledgeSummary,
    knowledgeDetail: overrides.readKnowledgeDetail || readKnowledgeDetail,
    pipelineMirrorSummary: overrides.readPipelineMirrorSummary || readPipelineMirrorSummary,
    pipelineMirrorDocument: overrides.readPipelineMirrorDocument || readPipelineMirrorDocument
  };

  const store = overrides.store || createLocalStateStore();
  const identityManager = overrides.identityManager || createIdentityManager();
  const nowFn = typeof overrides.nowFn === 'function' ? overrides.nowFn : () => new Date();
  const cacheTtlMs = overrides.cacheTtlMs ?? CACHE_TTL_MS;
  const knowledgeCacheTtlMs = overrides.knowledgeCacheTtlMs ?? KNOWLEDGE_CACHE_TTL_MS;
  const staleThresholdMs = overrides.staleThresholdMs ?? STALE_THRESHOLD_MS;

  let lastSnapshot = null;
  let lastSnapshotAt = 0;
  let inflight = null;
  let lastIdentitySummary = null;
  let lastMiniEnvCandidate = null;
  let lastKnowledgeSummary = null;
  let lastKnowledgeDetail = null;
  let lastKnowledgeDetailAt = 0;
  let lastPipelineMirrorSummary = null;
  let lastFinalized = {
    obsidian: null,
    reminders: null,
    orcaLocal: null,
    orcaMini: null
  };

  const lastGood = {
    obsidian: null,
    reminders: null,
    orcaLocal: null,
    orcaMini: null
  };

  function finalizeSource(key, fresh, nowMs) {
    if (fresh.status.state === 'ok') {
      lastGood[key] = { ...fresh, cachedAtMs: nowMs };
      return {
        data: fresh,
        status: {
          ...fresh.status,
          stale: false,
          lastSuccessAt: new Date(nowMs).toISOString(),
          lastSuccessLabel: toShanghaiDateTime(nowMs)
        }
      };
    }

    const prev = lastGood[key];
    if (prev) {
      const ageMs = nowMs - prev.cachedAtMs;
      return {
        data: prev,
        status: {
          ...fresh.status,
          state: fresh.status.state === 'permission_denied' ? 'permission_denied' : 'stale',
          liveState: fresh.status.state,
          stale: true,
          staleAgeSeconds: Math.round(ageMs / 1000),
          lastSuccessAt: new Date(prev.cachedAtMs).toISOString(),
          lastSuccessLabel: toShanghaiDateTime(prev.cachedAtMs),
          message: `${fresh.status.message}（当前展示上次成功缓存：${toShanghaiDateTime(prev.cachedAtMs)}）`
        }
      };
    }

    return {
      data: fresh,
      status: {
        ...fresh.status,
        stale: false,
        lastSuccessAt: null,
        lastSuccessLabel: null
      }
    };
  }

  function assembleSnapshot({ obs, rem, macOrca, miniOrca, identitySummary, now, nowMs }) {
    for (const s of [obs.status, rem.status, macOrca.status, miniOrca.status]) {
      if (s.lastSuccessAt && nowMs - Date.parse(s.lastSuccessAt) > staleThresholdMs) {
        s.stale = true;
        if (s.state === 'ok') s.state = 'stale';
      }
    }

    const remindersAvailable = rem.status.state === 'ok' || (rem.status.state === 'stale' && Boolean(lastGood.reminders));
    const allAgents = [
      ...(macOrca.data.agentRecords || []),
      ...(miniOrca.data.agentRecords || [])
    ];
    const allSessions = [
      ...(macOrca.data.sessions || []),
      ...(miniOrca.data.sessions || [])
    ].sort((a, b) => (b.lastActivityAt || 0) - (a.lastActivityAt || 0));
    const worktreeSessions = macOrca.data.worktreeSessions || [];
    const workspaces = macOrca.data.workspaces || [];
    const macHomeTarget = macOrca.data.macHomeTarget || {
      available: false,
      botId: null,
      botName: 'mac 助手',
      botPaused: false,
      chatId: null,
      title: 'Home',
      agent: null,
      hostId: 'local',
      reason: '本机 Mac 助手状态尚未就绪'
    };

    const reconciled = reconcileAll({
      obsidianTasks: obs.data.tasks || [],
      exploreItems: obs.data.exploreItems || [],
      reminders: rem.data.reminders || [],
      remindersAvailable,
      remindersStatusState: rem.status.state,
      reminderMap: obs.data.reminderMap || {},
      agentRecords: allAgents,
      sessions: allSessions,
      worktreeSessions,
      workspaces,
      ignoreStore: store,
      dispatchLedger: typeof store.listDispatches === 'function' ? store.listDispatches(250) : [],
      explicitLinks: typeof store.listExplicitLinks === 'function' ? store.listExplicitLinks() : [],
      orcaReadable: macOrca.status.state === 'ok',
      now
    });

    const jumpWhitelist = {
      tasks: new Map(),
      chats: new Map(),
      sessions: new Map(),
      executions: new Map(),
      workspaces: new Map(),
      reminders: new Map(),
      remindersRaw: new Map(),
      macHomeTarget
    };

    for (const t of [...(reconciled.openTasks || []), ...(reconciled.doneTodayTasks || []), ...(reconciled.recentDoneTasks || []), ...(Object.values(reconciled.allTasksById || {})), ...(reconciled.exploreItems || [])]) {
      jumpWhitelist.tasks.set(t.id, {
        id: t.id,
        sourceKey: t.sourceKey,
        kind: t.kind || 'todo',
        title: t.title,
        formerTitles: t.formerTitles || [],
        project: t.project,
        filePath: t.filePath,
        file: t.file,
        lineNumber: t.lineNumber,
        obsidianUri: t.obsidianUri,
        done: Boolean(t.done),
        ownerDisplay: t.ownerDisplay || '待确认',
        dueDate: t.dueDate || null,
        latestProgress: t.latestProgress || null,
        nextStep: t.nextStep || null,
        blockedReason: t.blockedReason || null,
        isHeld: Boolean(t.isHeld),
        relatedSessions: t.relatedSessions || [],
        dispatchSummary: t.dispatchSummary || null,
        recommendedWorkspace: t.recommendedWorkspace || null
      });
    }
    for (const s of allSessions) {
      const entry = {
        sessionKind: 'bot_chat',
        id: s.id,
        chatId: s.id,
        node: s.node,
        botName: s.botName,
        environment: s.environment,
        title: s.title
      };
      jumpWhitelist.chats.set(`${s.node}:${s.id}`, entry);
      jumpWhitelist.sessions.set(s.id, entry);
      jumpWhitelist.executions.set(`bot_chat:${s.id}`, {
        targetKind: 'bot_chat',
        targetId: s.id,
        chatId: s.id,
        node: s.node,
        botName: s.botName,
        environment: s.environment,
        title: s.title
      });
    }
    for (const ws of worktreeSessions) {
      jumpWhitelist.sessions.set(ws.id, {
        sessionKind: 'worktree_chat',
        id: ws.id,
        worktreeId: ws.worktreeId,
        workspace: ws.workspace,
        repo: ws.repo,
        agent: ws.agent,
        title: ws.title
      });
      jumpWhitelist.executions.set(`worktree_chat:${ws.id}`, {
        targetKind: 'worktree_chat',
        targetId: ws.id,
        worktreeId: ws.worktreeId,
        workspace: ws.workspace,
        repo: ws.repo,
        nodeLabel: ws.nodeLabel,
        title: ws.title
      });
    }
    for (const a of allAgents) {
      jumpWhitelist.executions.set(`bot_item:${a.id}`, {
        targetKind: 'bot_item',
        targetId: a.id,
        itemNumber: a.itemNumber,
        dispatchId: a.dispatchId,
        taskId: a.taskId || null,
        executionSessionId: a.executionSessionId || null,
        node: a.node,
        botName: a.botName,
        environment: a.environment,
        chatId: a.chatId,
        worktreeId: a.worktreeId,
        title: a.title
      });
      if (a.chatId) {
        const entry = {
          sessionKind: 'bot_chat',
          id: a.chatId,
          chatId: a.chatId,
          node: a.node,
          botName: a.botName,
          environment: a.environment,
          title: a.chatTitle || a.title
        };
        jumpWhitelist.chats.set(`${a.node}:${a.chatId}`, entry);
        if (!jumpWhitelist.sessions.has(a.chatId)) jumpWhitelist.sessions.set(a.chatId, entry);
      }
    }
    for (const w of workspaces) {
      jumpWhitelist.workspaces.set(w.id, w);
    }
    for (const r of rem.data.reminders || []) {
      if (r.id) {
        jumpWhitelist.reminders.set(r.id, { reminderId: r.id, name: r.name });
        jumpWhitelist.remindersRaw.set(r.id, r);
      }
    }

    const effectiveTasksDir = obs.data.tasksDir || TASKS_DIR;
    const filesMap = new Map();
    for (const f of obs.data.filesRead || []) {
      if (f && f.file) filesMap.set(f.file, { file: f.file, project: f.project || PROJECT_FILE_MAP[f.file] || f.file, exists: true });
    }
    for (const [file, project] of Object.entries(PROJECT_FILE_MAP)) {
      if (!filesMap.has(file)) filesMap.set(file, { file, project, exists: false });
    }

    return {
      generatedAt: now.toISOString(),
      generatedAtLabel: toShanghaiDateTime(now),
      autoRefreshMs: AUTO_REFRESH_MS,
      identity: identitySummary,
      taskLocation: {
        vaultDir: VAULT_DIR,
        tasksDir: effectiveTasksDir,
        vaultName: VAULT_NAME,
        remindersListName: REMINDERS_LIST_NAME,
        files: Array.from(filesMap.values())
      },
      sources: {
        obsidian: obs.status,
        reminders: rem.status,
        orcaMac: macOrca.status,
        orcaMini: miniOrca.status
      },
      ...reconciled,
      knowledgeSummary: lastKnowledgeSummary,
      pipelineMirrorSummary: lastPipelineMirrorSummary,
      opsHistory: store.listHistory(30).map(sanitizeHistoryOpForPublic),
      macHomeTarget,
      sessions: allSessions,
      worktreeSessions,
      _jumpWhitelist: jumpWhitelist
    };
  }

  async function buildSnapshot({ force = false, now = nowFn() } = {}) {
    const nowMs = now.getTime();
    if (!force && lastSnapshot && nowMs - lastSnapshotAt < cacheTtlMs) {
      return lastSnapshot;
    }
    if (inflight) return inflight;

    inflight = (async () => {
      try {
        const obsFresh = fetchers.obsidian({ now });
        lastKnowledgeSummary = fetchers.knowledgeSummary({ now });
        lastPipelineMirrorSummary = fetchers.pipelineMirrorSummary({ now });
        const miniPromise = lastMiniEnvCandidate
          ? fetchers.orcaMini({ environmentName: lastMiniEnvCandidate, now })
          : null;

        const [remFresh, orcaLocalFresh, identitySummary] = await Promise.all([
          fetchers.reminders({ now }),
          fetchers.orcaLocal({ now }),
          identityManager.getIdentitySummary({ forceProbe: force })
        ]);
        if (orcaLocalFresh.miniEnvCandidate) {
          lastMiniEnvCandidate = orcaLocalFresh.miniEnvCandidate;
        }
        const orcaMiniFresh = miniPromise
          ? await miniPromise
          : await fetchers.orcaMini({
              environmentName: orcaLocalFresh.miniEnvCandidate || undefined,
              now
            });

        const obs = finalizeSource('obsidian', obsFresh, nowMs);
        const rem = finalizeSource('reminders', remFresh, nowMs);
        const macOrca = finalizeSource('orcaLocal', orcaLocalFresh, nowMs);
        const miniOrca = finalizeSource('orcaMini', orcaMiniFresh, nowMs);
        lastIdentitySummary = identitySummary;
        lastFinalized = { obsidian: obs, reminders: rem, orcaLocal: macOrca, orcaMini: miniOrca };

        const snapshot = assembleSnapshot({ obs, rem, macOrca, miniOrca, identitySummary, now, nowMs });
        lastSnapshot = snapshot;
        lastSnapshotAt = nowMs;
        return snapshot;
      } finally {
        inflight = null;
      }
    })();

    return inflight;
  }

  /**
   * 仅快速刷新 Obsidian + Mac 提醒双端并重新对账（~250ms），复用已缓存的 Orca Mac/Mini 与应用身份，
   * 彻底避免预览/写前校验/写后局部刷新被远程 Mini（~3.5s）拖慢。
   */
  async function refreshTaskSources({ now = nowFn() } = {}) {
    if (!lastFinalized.orcaLocal || !lastFinalized.orcaMini || !lastIdentitySummary) {
      return buildSnapshot({ force: true, now });
    }
    const nowMs = now.getTime();
    const obsFresh = fetchers.obsidian({ now });
    const remFresh = await fetchers.reminders({ now });
    const obs = finalizeSource('obsidian', obsFresh, nowMs);
    const rem = finalizeSource('reminders', remFresh, nowMs);
    lastFinalized.obsidian = obs;
    lastFinalized.reminders = rem;

    const snapshot = assembleSnapshot({
      obs,
      rem,
      macOrca: lastFinalized.orcaLocal,
      miniOrca: lastFinalized.orcaMini,
      identitySummary: lastIdentitySummary,
      now,
      nowMs
    });
    lastSnapshot = snapshot;
    lastSnapshotAt = nowMs;
    return snapshot;
  }

  function reassembleFromStore({ now = nowFn() } = {}) {
    if (!lastFinalized.obsidian || !lastFinalized.reminders || !lastFinalized.orcaLocal || !lastFinalized.orcaMini || !lastIdentitySummary) {
      return buildSnapshot({ force: false, now });
    }
    const nowMs = now.getTime();
    const snapshot = assembleSnapshot({
      obs: lastFinalized.obsidian,
      rem: lastFinalized.reminders,
      macOrca: lastFinalized.orcaLocal,
      miniOrca: lastFinalized.orcaMini,
      identitySummary: lastIdentitySummary,
      now,
      nowMs
    });
    lastSnapshot = snapshot;
    return Promise.resolve(snapshot);
  }

  async function getKnowledgeDetail({ force = false, now = new Date() } = {}) {
    const nowMs = now.getTime();
    if (!force && lastKnowledgeDetail && nowMs - lastKnowledgeDetailAt < knowledgeCacheTtlMs) {
      return lastKnowledgeDetail;
    }
    const detail = fetchers.knowledgeDetail({ now });
    lastKnowledgeDetail = detail;
    lastKnowledgeDetailAt = nowMs;
    // 顺手同步最新精确正式/已核验计数回首页轻量摘要，不增加额外 IO
    lastKnowledgeSummary = {
      status: detail.status,
      readAt: detail.readAt,
      readAtLabel: detail.readAtLabel,
      boardSnapshotLabel: detail.boardSnapshotLabel,
      boardExists: detail.boardExists,
      cursorAvailable: detail.cursorAvailable,
      cursorError: detail.cursorError,
      counts: {
        formalCount: detail.counts.formalCount,
        verifiedCount: detail.counts.verifiedCount,
        pendingCount: detail.counts.pendingCount,
        todayInboxCount: detail.counts.todayInboxCount
      },
      latestPendingTitles: (detail.pendingItems || []).slice(0, 3).map((x) => x.title),
      health: detail.health
    };
    return detail;
  }

  async function getPublicKnowledgeDetail(opts) {
    const detail = await getKnowledgeDetail(opts);
    const { _whitelist, ...pub } = detail;
    return pub;
  }

  function getPipelineMirrorDocument({ doc = 'board', file = null, now = nowFn() } = {}) {
    const result = fetchers.pipelineMirrorDocument({ doc, file, now });
    if (result?.ok && result.data?.summary) {
      lastPipelineMirrorSummary = result.data.summary;
    }
    return result;
  }

  function toPublicPayload(snapshot) {
    if (!snapshot) return null;
    const { _jumpWhitelist, allTasksById, ...pub } = snapshot;
    return pub;
  }

  function invalidateCache() {
    lastSnapshotAt = 0;
    lastKnowledgeDetailAt = 0;
  }

  return {
    getSnapshot: buildSnapshot,
    refreshTaskSources,
    reassembleFromStore,
    getKnowledgeDetail,
    getPublicKnowledgeDetail,
    getLastKnowledgeDetail: () => lastKnowledgeDetail,
    getPipelineMirrorDocument,
    getPublicSnapshot: async (opts) => toPublicPayload(await buildSnapshot(opts)),
    getFastPublicSnapshot: async (opts) => toPublicPayload(await refreshTaskSources(opts)),
    getStoreRefreshedPublicSnapshot: async (opts) => toPublicPayload(await reassembleFromStore(opts)),
    toPublicPayload,
    getLastSnapshot: () => lastSnapshot,
    invalidateCache,
    store,
    identityManager
  };
}
