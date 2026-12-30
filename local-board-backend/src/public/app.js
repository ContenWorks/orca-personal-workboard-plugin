(function () {
  'use strict';

  const CLOSEOUT_DRAFT_STORAGE_KEY = 'workboard.closeDrafts.v1';
  const CLOSEOUT_DRAFT_TTL_MS = 14 * 24 * 60 * 60 * 1000;
  const CLOSEOUT_SOURCES = [
    ['offline', '线下沟通'],
    ['dingtalk', '钉钉'],
    ['meeting', '会议'],
    ['doc_mail', '文档·邮件'],
    ['self_check', '自验']
  ];

  const ui = {
    data: null,
    csrfToken: null,
    writeCapabilities: null,
    loading: false,
    loadError: null,
    autoRefresh: true,
    autoTimer: null,
    tab: 'all', // all | decision | knowledge | me | follow | agent | explore | conflicts | done | pipeline
    ownerSubFilter: null,
    quickFilter: null,
    project: 'all',
    due: 'all',
    search: '',
    searchOpen: false,
    // On-demand Knowledge Base tab state (never fetched during initial Home load!)
    kbData: null,
    kbLoading: false,
    kbError: null,
    kbSubView: 'recent', // recent | pending | verified | formal
    kbProject: 'all',
    kbEvidence: 'all',
    kbSearch: '',
    kbExpandedIds: new Set(),
    // On-demand Inference Pipeline Mini-Mirror tab state (strictly read-only, passive fetch only)
    plData: null,
    plLoading: false,
    plError: null,
    plDoc: 'board', // board | intake
    plFile: null,
    plPendingAnchor: null,
    diagOpen: false,
    authRequesting: false,
    appAuthRequesting: false,
    appSwitching: false,
    expandedIds: new Set(),
    // Conflict batch selection: conflictId -> { id, action, expectedFingerprint }
    selectedConflicts: new Map(),
    macOnlyProjectPick: new Map(), // macOnlyId -> selectedProject
    previewLoadingIds: new Set(), // immediate feedback while fetching preview
    inFlightItems: new Map(), // id -> { action, label, startedAt }
    settledItems: new Map(), // id -> { id, kind, itemSnapshot, status, action, opId, canUndo, undone, message, error, code, beforeText, afterText, timingMs, settledAt, retryRequest }
    conflictOrderSnapshot: [], // keeps handled items in exact visual slot so next item never jumps up
    undoingOpIds: new Set(),
    showHistory: false,
    showIgnored: false,
    pendingPreview: null, // { items: [...], itemSnapshots: Map }
    applyingPreview: false,
    startTaskSheet: null, // { task, draft, submitting, error, retryRequestId }
    closeoutSheet: null, // { task, mode, note, source, context, actualDoneDate, restoredDraft, submitting, error, errorCode, confirmGuard, idempotencyKey, groupKey, tabKey }
    taskDispatches: new Map(), // taskId -> { status: 'sending'|'succeeded'|'failed', receipt, message, error, draft, retryRequestId, updatedAt }
    taskStatusInFlight: new Map(), // taskId -> { targetDone, onlySide, label, startedAt }
    settledTaskStatus: new Map(), // taskId -> { taskId, tab, groupKey, status, partialFailed, ... }
    taskGroupSnapshots: new Map() // `${tab}:${groupKey}` -> string[] of taskIds for in-place slot stability
  };

  const el = {
    livePill: document.getElementById('livePill'),
    lastRefreshText: document.getElementById('lastRefreshText'),
    btnAutoRefresh: document.getElementById('btnAutoRefresh'),
    autoDot: document.getElementById('autoDot'),
    btnManualRefresh: document.getElementById('btnManualRefresh'),
    btnSearchToggle: document.getElementById('btnSearchToggle'),
    btnThemeToggle: document.getElementById('btnThemeToggle'),
    healthItems: document.getElementById('healthItems'),
    btnDiagToggle: document.getElementById('btnDiagToggle'),
    diagPanel: document.getElementById('diagPanel'),
    kpiTotal: document.getElementById('kpiTotal'),
    kpiBreakdown: document.getElementById('kpiBreakdown'),
    kpiNote: document.getElementById('kpiNote'),
    quickPills: document.getElementById('quickPills'),
    tabGrid: document.getElementById('tabGrid'),
    projectFilter: document.getElementById('projectFilter'),
    dueFilter: document.getElementById('dueFilter'),
    btnExpandToggle: document.getElementById('btnExpandToggle'),
    searchBoxWrap: document.getElementById('searchBoxWrap'),
    searchInput: document.getElementById('searchInput'),
    btnSearchClear: document.getElementById('btnSearchClear'),
    activeFiltersBar: document.getElementById('activeFiltersBar'),
    activeFiltersText: document.getElementById('activeFiltersText'),
    btnClearFilters: document.getElementById('btnClearFilters'),
    bannerSlot: document.getElementById('bannerSlot'),
    taskList: document.getElementById('taskList'),
    footerCount: document.getElementById('footerCount'),
    previewBackdrop: document.getElementById('previewBackdrop'),
    previewTitle: document.getElementById('previewTitle'),
    previewDesc: document.getElementById('previewDesc'),
    previewList: document.getElementById('previewList'),
    btnPreviewClose: document.getElementById('btnPreviewClose'),
    btnPreviewCancel: document.getElementById('btnPreviewCancel'),
    btnPreviewConfirm: document.getElementById('btnPreviewConfirm'),
    startTaskBackdrop: document.getElementById('startTaskBackdrop'),
    startTaskTitle: document.getElementById('startTaskTitle'),
    startTaskDesc: document.getElementById('startTaskDesc'),
    startTaskBody: document.getElementById('startTaskBody'),
    startTaskFoot: document.getElementById('startTaskFoot'),
    btnStartTaskClose: document.getElementById('btnStartTaskClose'),
    closeoutBackdrop: document.getElementById('closeoutBackdrop'),
    closeoutTitle: document.getElementById('closeoutTitle'),
    closeoutDesc: document.getElementById('closeoutDesc'),
    closeoutBody: document.getElementById('closeoutBody'),
    closeoutFoot: document.getElementById('closeoutFoot'),
    btnCloseoutClose: document.getElementById('btnCloseoutClose'),
    toast: document.getElementById('toast')
  };

  function preserveScroll(renderFn) {
    const prevY = window.scrollY;
    const anchorEl = Array.from(el.taskList.querySelectorAll('[data-conflict-id],[data-card-id],[data-maconly-id]')).find((node) => {
      const r = node.getBoundingClientRect();
      return r.bottom > 80 && r.top < window.innerHeight;
    });
    const anchorAttr = anchorEl
      ? anchorEl.hasAttribute('data-conflict-id')
        ? ['data-conflict-id', anchorEl.getAttribute('data-conflict-id')]
        : anchorEl.hasAttribute('data-maconly-id')
          ? ['data-maconly-id', anchorEl.getAttribute('data-maconly-id')]
          : ['data-card-id', anchorEl.getAttribute('data-card-id')]
      : null;
    const anchorTopBefore = anchorEl ? anchorEl.getBoundingClientRect().top : null;

    renderFn();

    if (anchorAttr && anchorTopBefore !== null) {
      const nextNode = el.taskList.querySelector(`[${anchorAttr[0]}="${CSS.escape(anchorAttr[1])}"]`);
      if (nextNode) {
        const delta = nextNode.getBoundingClientRect().top - anchorTopBefore;
        if (Math.abs(delta) > 1) {
          window.scrollTo({ top: Math.max(0, prevY + delta), behavior: 'instant' });
          return;
        }
      }
    }
    if (Math.abs(window.scrollY - prevY) > 1) {
      window.scrollTo({ top: prevY, behavior: 'instant' });
    }
  }

  let toastTimer = null;
  function showToast(msg) {
    el.toast.textContent = msg;
    el.toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.toast.classList.remove('show'), 2800);
  }

  function esc(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function fmtTimeShort(iso) {
    if (!iso) return '--:--';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '--:--';
    return new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Shanghai',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    }).format(d);
  }

  function sourceChipClass(state) {
    if (state === 'ok') return 'is-ok';
    if (state === 'permission_denied' || state === 'error') return 'is-danger';
    if (state === 'stale' || state === 'timeout') return 'is-warn';
    return 'is-offline';
  }

  function sourceDotClass(state) {
    if (state === 'ok') return 'dot-ok';
    if (state === 'permission_denied' || state === 'error') return 'dot-danger';
    if (state === 'stale' || state === 'timeout') return 'dot-warn';
    return 'dot-offline';
  }

  // =========================================================================
  // API Calls (strict CSRF + same-origin headers)
  // =========================================================================
  async function apiPost(endpoint, payload, { needToken = false } = {}) {
    const headers = {
      'Content-Type': 'application/json',
      'X-Local-Board-Action': '1'
    };
    if (needToken) {
      headers['X-Local-Board-Token'] = ui.csrfToken || '';
    }
    const resp = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload || {})
    });
    const json = await resp.json();
    return { status: resp.status, ok: resp.ok && json.ok !== false, json };
  }

  async function fetchBoard({ force = false, silent = false } = {}) {
    if (ui.loading || glanceFocused() || [...glanceDrafts.values()].some(d => !d.error)) return;
    const revision = glanceRevision;
    ui.loading = true;
    el.btnManualRefresh.classList.add('spinning');
    if (!silent && !ui.data) el.livePill.textContent = '读取中';
    try {
      const resp = await fetch(`/api/board${force ? '?refresh=1' : ''}`, {
        cache: 'no-store',
        headers: { Accept: 'application/json' }
      });
      const json = await resp.json();
      if (!resp.ok || !json.ok) throw new Error(json.error || `HTTP ${resp.status}`);
      if (revision !== glanceRevision || glanceFocused()) return;
      ui.csrfToken = json.csrfToken || ui.csrfToken;
      if (json.writeCapabilities) ui.writeCapabilities = json.writeCapabilities;
      applyFreshBoardData(json.data);
      ui.loadError = null;
      preserveScroll(() => render());
      if (force) showToast(`已刷新（${fmtTimeShort(ui.data.generatedAt)}）`);
    } catch (err) {
      ui.loadError = err instanceof Error ? err.message : String(err);
      preserveScroll(() => render());
      if (force) showToast(`刷新失败：${ui.loadError}`);
    } finally {
      ui.loading = false;
      el.btnManualRefresh.classList.remove('spinning');
    }
  }

  async function fetchKnowledge({ force = false } = {}) {
    if (ui.kbLoading) return;
    if (!force && ui.kbData) return;
    ui.kbLoading = true;
    ui.kbError = null;
    if (ui.tab === 'knowledge') renderList();
    try {
      const resp = await fetch(`/api/knowledge${force ? '?refresh=1' : ''}`, { cache: 'no-store' });
      const json = await resp.json();
      if (!resp.ok || !json.ok) throw new Error(json.error || `HTTP ${resp.status}`);
      ui.kbData = json.data;
      ui.kbError = null;
      if (force) showToast(`知识库已刷新（读取 ${fmtTimeShort(json.data.readAt)}）`);
    } catch (err) {
      ui.kbError = err instanceof Error ? err.message : String(err);
      showToast(`读取知识库失败：${ui.kbError}`);
    } finally {
      ui.kbLoading = false;
      render();
    }
  }

  function openKnowledgeTab(subView = 'recent') {
    ui.tab = 'knowledge';
    ui.kbSubView = subView;
    ui.ownerSubFilter = null;
    ui.quickFilter = null;
    render();
    fetchKnowledge({ force: false });
  }

  function scrollToPipelineAnchor(anchor) {
    if (!anchor) return false;
    const node = el.taskList.querySelector(`[data-pl-anchor="${CSS.escape(anchor)}"]`);
    if (!node) return false;
    node.scrollIntoView({ behavior: 'smooth', block: 'start' });
    node.classList.add('is-anchor-hit');
    setTimeout(() => node.classList.remove('is-anchor-hit'), 1500);
    return true;
  }

  async function fetchPipelineMirror({ doc = ui.plDoc, file = ui.plFile, anchor = null } = {}) {
    const targetDoc = doc === 'intake' ? 'intake' : 'board';
    const targetFile = targetDoc === 'intake' ? file || null : null;
    ui.plDoc = targetDoc;
    ui.plFile = targetFile;
    ui.plPendingAnchor = anchor || null;
    ui.plLoading = true;
    ui.plError = null;
    if (ui.tab === 'pipeline') renderList();

    try {
      const qs = new URLSearchParams();
      qs.set('doc', targetDoc);
      if (targetFile) qs.set('file', targetFile);
      const resp = await fetch(`/api/pipeline-mirror?${qs.toString()}`, {
        cache: 'no-store',
        headers: { Accept: 'application/json' }
      });
      const json = await resp.json();
      if (!resp.ok || !json.ok) {
        throw new Error(json.error || `HTTP ${resp.status}`);
      }
      ui.plData = json.data;
      if (json.data?.activeDoc?.kind === 'intake' && json.data.activeDoc.file) {
        ui.plFile = json.data.activeDoc.file;
      }
      if (ui.data && json.data?.summary) {
        ui.data.pipelineMirrorSummary = json.data.summary;
      }
      ui.plError = null;
    } catch (err) {
      ui.plError = err instanceof Error ? err.message : String(err);
      showToast(`读取流水线镜像失败：${ui.plError}`);
    } finally {
      ui.plLoading = false;
      render();
      if (ui.tab === 'pipeline' && ui.plPendingAnchor) {
        const targetAnchor = ui.plPendingAnchor;
        ui.plPendingAnchor = null;
        requestAnimationFrame(() => scrollToPipelineAnchor(targetAnchor));
      }
    }
  }

  function openPipelineTab({ doc = 'board', file = null, anchor = null } = {}) {
    ui.tab = 'pipeline';
    ui.ownerSubFilter = null;
    ui.quickFilter = null;
    render();
    fetchPipelineMirror({ doc, file, anchor });
  }

  function applyFreshBoardData(nextData) {
    ui.data = nextData;
    const validIds = new Set((ui.data.conflicts || []).map((c) => c.id));
    for (const k of ui.selectedConflicts.keys()) {
      if (!validIds.has(k)) ui.selectedConflicts.delete(k);
    }
    // 维护稳定的冲突卡顺序快照：保留仍在位或刚处理完的卡片槽位，新增项追加在末尾，防止下一项上顶
    const nextLiveIds = (ui.data.conflicts || []).map((c) => c.id);
    const keep = ui.conflictOrderSnapshot.filter((id) => validIds.has(id) || ui.settledItems.has(id) || ui.inFlightItems.has(id));
    for (const id of nextLiveIds) {
      if (!keep.includes(id)) keep.push(id);
    }
    ui.conflictOrderSnapshot = keep;
  }

  function scheduleAutoRefresh() {
    if (ui.autoTimer) clearInterval(ui.autoTimer);
    if (!ui.autoRefresh) return;
    const interval = ui.data?.autoRefreshMs || 45000;
    ui.autoTimer = setInterval(() => {
      if (
        document.visibilityState === 'visible' &&
        !ui.pendingPreview &&
        !ui.startTaskSheet &&
        !ui.closeoutSheet &&
        ui.inFlightItems.size === 0
      ) {
        fetchBoard({ force: false, silent: true });
      }
    }, interval);
  }

  async function postJump(endpoint, payload) {
    try {
      const { ok, json } = await apiPost(endpoint, payload, { needToken: false });
      showToast(ok ? json.message || '已打开目标' : json.error || '跳转失败');
    } catch (err) {
      showToast(`请求失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // =========================================================================
  // Preview -> Explicit Confirm -> Per-Item Async Apply (ZERO silent writes, ZERO scroll jump)
  // =========================================================================
  function captureItemSnapshot(id) {
    const c = (ui.data?.conflicts || []).find((x) => x.id === id);
    if (c) return { kind: 'conflict', item: c };
    const r = (ui.data?.macOnlyReminders || []).find((x) => x.id === id);
    if (r) return { kind: 'mac_only', item: r };
    const t = (ui.data?.openTasks || []).find((x) => x.id === id);
    if (t) return { kind: 'obsidian_only', item: t };
    return null;
  }

  async function openConfirmPreview(items) {
    if (!items.length) {
      showToast('请先选择待处理项');
      return;
    }
    // 防止对正在执行中的条目重复触发预览/提交
    const busyItem = items.find((it) => ui.inFlightItems.has(it.id) || ui.previewLoadingIds.has(it.id));
    if (busyItem) {
      showToast('该条目正在处理中，请稍候…');
      return;
    }

    const snapshots = new Map();
    items.forEach((it) => {
      ui.previewLoadingIds.add(it.id);
      const snap = captureItemSnapshot(it.id);
      if (snap) snapshots.set(it.id, snap);
    });
    preserveScroll(() => renderList());

    try {
      const { ok, json } = await apiPost('/api/conflicts/preview', { items }, { needToken: true });
      if (!ok) {
        showToast(json.error || '生成变更预览失败');
        return;
      }
      ui.pendingPreview = { items: json.items, rawRequests: items, snapshots, previewMs: json.previewMs ?? null };
      renderPreviewSheet();
    } catch (err) {
      showToast(`预览失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      items.forEach((it) => ui.previewLoadingIds.delete(it.id));
      preserveScroll(() => renderList());
    }
  }

  function closePreviewSheet() {
    ui.pendingPreview = null;
    ui.applyingPreview = false;
    el.previewBackdrop.classList.remove('open');
  }

  function renderPreviewSheet() {
    if (!ui.pendingPreview) {
      el.previewBackdrop.classList.remove('open');
      return;
    }
    const items = ui.pendingPreview.items;
    const msNote = ui.pendingPreview.previewMs != null ? `（快照核对 ${ui.pendingPreview.previewMs}ms）` : '';
    el.previewTitle.textContent = `确认写入变更（共 ${items.length} 项）`;
    el.previewDesc.textContent =
      `写入前会自动重读两端最新快照，若发现并发变更将立即阻断；确认后按条异步执行并保留原位结果，不抢滚动。${msNote}`;
    el.previewList.innerHTML = items
      .map(
        (it) => `
      <div class="preview-item">
        <div class="preview-item-title">${esc(it.title)}</div>
        <div class="preview-item-meta">${esc(it.project)} · ${esc(it.fieldLabel)} → ${esc(it.targetDesc)}</div>
        <div class="preview-arrow">
          <div class="preview-val">${esc(it.beforeText)}</div>
          <span>→</span>
          <div class="preview-val after">${esc(it.afterText)}</div>
        </div>
        <div class="preview-item-meta">${esc(it.nonTouchedNote)}</div>
      </div>`
      )
      .join('');
    el.btnPreviewConfirm.disabled = ui.applyingPreview;
    el.btnPreviewConfirm.textContent = ui.applyingPreview ? '正在提交…' : `确认应用（${items.length} 项）`;
    el.previewBackdrop.classList.add('open');
  }

  function actionDisplayLabel(action) {
    if (action === 'apply_obsidian') return '采用 Obsidian';
    if (action === 'apply_mac') return '采用 Mac';
    if (action === 'import_mac_to_obsidian') return '导入 Obsidian';
    if (action === 'create_mac_from_obsidian') return '补建 Mac 提醒';
    return action || '写入';
  }

  async function confirmAndApplyPreview() {
    if (!ui.pendingPreview || ui.applyingPreview) return;
    const previewState = ui.pendingPreview;
    const requests = previewState.items.map((it) => ({
      id: it.id,
      action: it.action,
      expectedFingerprint: it.expectedFingerprint,
      targetProject: it.targetProject || undefined
    }));
    const startedAt = Date.now();

    // 立即关闭预览并把目标条目标记为按条异步执行中（立即反馈 + 防重复提交 + 原位不跳动）
    closePreviewSheet();
    previewState.items.forEach((it) => {
      ui.selectedConflicts.delete(it.id);
      ui.settledItems.delete(it.id);
      ui.inFlightItems.set(it.id, {
        action: it.action,
        label: actionDisplayLabel(it.action),
        startedAt
      });
    });
    preserveScroll(() => render());

    try {
      const { json } = await apiPost('/api/conflicts/apply', { items: requests, confirmed: true }, { needToken: true });
      const totalClientMs = Date.now() - startedAt;
      const resultsById = new Map((json.results || []).map((r) => [r.id, r]));

      previewState.items.forEach((it) => {
        ui.inFlightItems.delete(it.id);
        const r = resultsById.get(it.id);
        const snap = previewState.snapshots?.get(it.id) || null;
        if (r && r.ok) {
          ui.settledItems.set(it.id, {
            id: it.id,
            kind: snap?.kind || 'conflict',
            itemSnapshot: snap?.item || null,
            status: 'succeeded',
            action: it.action,
            opId: r.opId,
            canUndo: Boolean(r.canUndo),
            undone: false,
            title: r.title || it.title,
            project: r.project || it.project,
            fieldLabel: r.fieldLabel || it.fieldLabel,
            beforeText: r.beforeText || it.beforeText,
            afterText: r.afterText || it.afterText,
            message: r.message || '已写入并回读确认',
            timingMs: r.writeAndReadbackMs ?? totalClientMs,
            settledAt: new Date().toISOString()
          });
        } else {
          ui.settledItems.set(it.id, {
            id: it.id,
            kind: snap?.kind || 'conflict',
            itemSnapshot: snap?.item || null,
            status: 'failed',
            action: it.action,
            title: it.title,
            project: it.project,
            fieldLabel: it.fieldLabel,
            beforeText: it.beforeText,
            afterText: it.afterText,
            code: r?.code || 'APPLY_FAILED',
            error: r?.error || json.error || '写入失败或被并发保护阻断',
            timingMs: r?.writeAndReadbackMs ?? totalClientMs,
            settledAt: new Date().toISOString(),
            retryRequest: {
              id: it.id,
              action: it.action,
              targetProject: it.targetProject || undefined
            }
          });
        }
      });

      if (json.boardData) {
        applyFreshBoardData(json.boardData);
      }
      preserveScroll(() => render());

      if (json.ok) {
        showToast(`已完成 ${json.appliedCount} 项写入并回读校验（${totalClientMs}ms），结果保留在原位`);
      } else if (json.partialFailed) {
        showToast(`部分完成：成功 ${json.appliedCount} 项，失败 ${json.failedCount} 项（可原位重试）`);
      } else {
        const firstErr = (json.results || []).find((r) => !r.ok)?.error || json.error || '已阻断';
        showToast(`未写入：${firstErr}`);
      }
    } catch (err) {
      previewState.items.forEach((it) => {
        ui.inFlightItems.delete(it.id);
        const snap = previewState.snapshots?.get(it.id) || null;
        ui.settledItems.set(it.id, {
          id: it.id,
          kind: snap?.kind || 'conflict',
          itemSnapshot: snap?.item || null,
          status: 'failed',
          action: it.action,
          title: it.title,
          project: it.project,
          fieldLabel: it.fieldLabel,
          error: err instanceof Error ? err.message : String(err),
          settledAt: new Date().toISOString(),
          retryRequest: { id: it.id, action: it.action, targetProject: it.targetProject || undefined }
        });
      });
      preserveScroll(() => render());
      showToast(`执行失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function handleIgnore(id, restore = false) {
    if (ui.inFlightItems.has(id)) return;
    ui.inFlightItems.set(id, { action: restore ? 'unignore' : 'ignore', label: restore ? '恢复提示' : '暂忽略', startedAt: Date.now() });
    preserveScroll(() => renderList());
    try {
      const endpoint = restore ? '/api/conflicts/unignore' : '/api/conflicts/ignore';
      const { ok, json } = await apiPost(endpoint, { id }, { needToken: true });
      showToast(ok ? json.message : json.error || '操作失败');
      if (ok) {
        ui.selectedConflicts.delete(id);
        ui.settledItems.delete(id);
        if (json.boardData) {
          applyFreshBoardData(json.boardData);
        }
      }
    } catch (err) {
      showToast(`操作失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      ui.inFlightItems.delete(id);
      preserveScroll(() => render());
    }
  }

  async function handleUndo(opId, settledItemId = null, settledTaskId = null) {
    if (ui.undoingOpIds.has(opId)) return;
    ui.undoingOpIds.add(opId);
    preserveScroll(() => renderList());
    try {
      const { ok, status, json } = await apiPost('/api/ops/undo', { opId }, { needToken: true });
      const isPartialUndo = status === 207 || json.code === 'PARTIAL_UNDO_FAILED';
      showToast(ok ? json.message : json.error || '撤销被阻断');
      if (ok && settledItemId && ui.settledItems.has(settledItemId)) {
        const cur = ui.settledItems.get(settledItemId);
        ui.settledItems.set(settledItemId, {
          ...cur,
          undone: true,
          canUndo: false,
          message: '已安全撤销并恢复原值（原冲突已重新出现）'
        });
      }
      if (ok && settledTaskId && ui.settledTaskStatus.has(settledTaskId)) {
        // 原任务已恢复到列表原位，清除暂留卡避免重复展示
        ui.settledTaskStatus.delete(settledTaskId);
      } else if (isPartialUndo && settledTaskId && ui.settledTaskStatus.has(settledTaskId)) {
        const cur = ui.settledTaskStatus.get(settledTaskId);
        ui.settledTaskStatus.set(settledTaskId, {
          ...cur,
          status: 'partial_failed',
          partialFailed: true,
          retrySide: null,
          canRollback: false,
          canUndo: json.canUndo !== false,
          message: json.error || '部分撤销：任务页已还原，Mac 提醒还原失败，可再次点安全撤销'
        });
      }
      if (json.boardData) {
        applyFreshBoardData(json.boardData);
      }
    } catch (err) {
      showToast(`撤销失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      ui.undoingOpIds.delete(opId);
      preserveScroll(() => render());
    }
  }

  function readCloseoutDrafts() {
    try {
      const raw = localStorage.getItem(CLOSEOUT_DRAFT_STORAGE_KEY);
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return {};
      const nowMs = Date.now();
      let changed = false;
      for (const [k, v] of Object.entries(parsed)) {
        if (!v || typeof v !== 'object' || (v.savedAtMs && nowMs - v.savedAtMs > CLOSEOUT_DRAFT_TTL_MS)) {
          delete parsed[k];
          changed = true;
        }
      }
      if (changed) localStorage.setItem(CLOSEOUT_DRAFT_STORAGE_KEY, JSON.stringify(parsed));
      return parsed;
    } catch {
      return {};
    }
  }

  function getCloseoutDraft(sourceKey) {
    if (!sourceKey) return null;
    const all = readCloseoutDrafts();
    return all[sourceKey] || null;
  }

  function saveCloseoutDraft(sourceKey, draft) {
    if (!sourceKey) return;
    try {
      const all = readCloseoutDrafts();
      all[sourceKey] = {
        mode: draft.mode || 'close',
        note: String(draft.note || ''),
        source: String(draft.source || ''),
        context: String(draft.context || ''),
        actualDoneDate: String(draft.actualDoneDate || ''),
        savedAtMs: Date.now()
      };
      localStorage.setItem(CLOSEOUT_DRAFT_STORAGE_KEY, JSON.stringify(all));
    } catch {
      // ignore localStorage quota errors
    }
  }

  function clearCloseoutDraft(sourceKey) {
    if (!sourceKey) return;
    try {
      const all = readCloseoutDrafts();
      if (Object.prototype.hasOwnProperty.call(all, sourceKey)) {
        delete all[sourceKey];
        localStorage.setItem(CLOSEOUT_DRAFT_STORAGE_KEY, JSON.stringify(all));
      }
    } catch {
      // ignore
    }
  }

  function makeClientIdemKey() {
    if (window.crypto?.getRandomValues) {
      const bytes = new Uint8Array(8);
      window.crypto.getRandomValues(bytes);
      return `cidem_${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
    }
    return `cidem_${Date.now().toString(16)}_${Math.random().toString(16).slice(2, 10)}`;
  }

  function getBoardTodayYmd() {
    if (ui.data?.metrics?.todayYmd) return ui.data.metrics.todayYmd;
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(new Date());
  }

  function isCloseoutSheetDirty(s) {
    if (!s) return false;
    const todayYmd = getBoardTodayYmd();
    return Boolean(
      (s.note && s.note.trim()) ||
        s.source ||
        (s.context && s.context.trim()) ||
        (s.mode === 'close' && s.actualDoneDate && s.actualDoneDate !== todayYmd)
    );
  }

  function openCloseoutSheet(taskId, { mode = 'close' } = {}) {
    const task = findTaskById(taskId);
    if (!task || task.kind !== 'todo') {
      showToast('未找到可操作的项目待办任务');
      return;
    }
    if (ui.taskStatusInFlight.has(taskId)) {
      showToast('该任务正在更新中，请勿重复操作');
      return;
    }
    const todayYmd = getBoardTodayYmd();
    const saved = getCloseoutDraft(task.sourceKey);
    const useSaved = Boolean(saved && saved.mode === mode);
    ui.closeoutSheet = {
      task,
      mode,
      note: useSaved ? saved.note || '' : '',
      source: useSaved ? saved.source || '' : '',
      context: useSaved ? saved.context || '' : '',
      actualDoneDate: mode === 'close' ? (useSaved && saved.actualDoneDate ? saved.actualDoneDate : todayYmd) : '',
      restoredDraft: useSaved,
      submitting: false,
      error: null,
      errorCode: null,
      confirmGuard: null, // null | 'cancel_dirty' | 'quick_done_has_input'
      idempotencyKey: makeClientIdemKey(),
      groupKey: findTaskGroupKeyInCurrentTab(task),
      tabKey: ui.tab
    };
    renderCloseoutSheet();
    requestAnimationFrame(() => {
      const ta = document.getElementById('closeoutNoteInput');
      if (ta) ta.focus();
    });
  }

  function closeCloseoutSheetNow() {
    ui.closeoutSheet = null;
    if (el.closeoutBackdrop) el.closeoutBackdrop.classList.remove('open');
  }

  function requestCloseCloseoutSheet() {
    const s = ui.closeoutSheet;
    if (!s || s.submitting) return;
    if (isCloseoutSheetDirty(s)) {
      s.confirmGuard = 'cancel_dirty';
      renderCloseoutSheet();
      return;
    }
    closeCloseoutSheetNow();
  }

  function renderCloseoutSheet() {
    const s = ui.closeoutSheet;
    if (!el.closeoutBackdrop) return;
    if (!s) {
      el.closeoutBackdrop.classList.remove('open');
      return;
    }
    const todayYmd = getBoardTodayYmd();
    const isBackfill = s.mode === 'backfill';
    const supportsBackfill = Boolean(ui.writeCapabilities?.supportsCloseoutBackfill);
    const hasTextOrSource = Boolean(s.note.trim() || s.source || s.context.trim());
    const isBackdated = !isBackfill && s.actualDoneDate && s.actualDoneDate !== todayYmd;
    const hasLinkedExec = Boolean(s.task.dispatchSummary?.linkedExecution?.liveFound);

    el.closeoutTitle.textContent = isBackfill
      ? `补录完成说明 · ${s.task.title.slice(0, 22)}`
      : `关单并补录依据 · ${s.task.title.slice(0, 22)}`;
    el.closeoutDesc.textContent = isBackfill
      ? '仅向原任务页追加带当前记录时间的完成补录行，锁定原完成日期且不改动 Mac 提醒。'
      : '先安全持久化完成依据到原任务页，再同步完成状态与 Mac 提醒；绝不发消息或关闭关联会话。';

    const pillsHtml = CLOSEOUT_SOURCES.map(
      ([code, label]) =>
        `<button type="button" class="closeout-pill ${s.source === code ? 'active' : ''}" data-closeout-source="${esc(code)}" aria-pressed="${s.source === code ? 'true' : 'false'}" ${s.submitting ? 'disabled' : ''}>${esc(label)}</button>`
    ).join('');

    let guardHtml = '';
    if (s.confirmGuard === 'cancel_dirty') {
      guardHtml = `
        <div class="closeout-confirm-bar" data-closeout-guard="cancel_dirty">
          <span>你有尚未提交的补录内容，关闭前请选择：</span>
          <div class="closeout-confirm-actions">
            <button type="button" class="action-btn primary" id="btnCloseoutGuardSaveDraft">暂存草稿并关闭</button>
            <button type="button" class="action-btn danger" id="btnCloseoutGuardDiscard">丢弃草稿</button>
            <button type="button" class="action-btn" id="btnCloseoutGuardKeepEditing">继续编辑</button>
          </div>
        </div>`;
    } else if (s.confirmGuard === 'quick_done_has_input') {
      guardHtml = `
        <div class="closeout-confirm-bar" data-closeout-guard="quick_done_has_input">
          <span>已填写的补录内容不会写入任务页（可保留为草稿），确认仍直接完成？</span>
          <div class="closeout-confirm-actions">
            <button type="button" class="action-btn primary" id="btnCloseoutGuardConfirmQuick">确认直接完成（不补录）</button>
            <button type="button" class="action-btn" id="btnCloseoutGuardBackToSave">返回保存依据</button>
          </div>
        </div>`;
    }

    el.closeoutBody.innerHTML = `
      ${
        s.restoredDraft
          ? '<div class="async-status-bar is-ok"><span>已自动恢复上次暂存的本地草稿（未写入任务页）</span></div>'
          : ''
      }
      ${
        hasLinkedExec
          ? '<div class="dedup-note"><span>提示：该任务存在关联 Orca 执行会话，关单仅更新任务页与提醒，不会自动关闭或通知该会话。</span></div>'
          : ''
      }
      ${
        !supportsBackfill
          ? '<div class="async-status-bar is-fail"><span>当前后端未开启受控关单补录（BOARD_CONTROLLED_UPDATE=0），仅可直接完成（不补录）。</span></div>'
          : ''
      }
      <div class="start-field">
        <label class="start-field-label" for="closeoutNoteInput">
          <span>${isBackfill ? '完成依据 / 背景说明（必填）' : '完成依据 / 背景说明（可选，1–3 句）'}</span>
          <span class="start-hint-note">${s.note.length}/400</span>
        </label>
        <textarea id="closeoutNoteInput" class="progress-textarea" maxlength="400" placeholder="${
          isBackfill ? '例：补记当时线下确认结论与落地范围…' : '例：与同事线下确认方案已落地，无需再跟进…'
        }" ${s.submitting ? 'disabled' : ''}>${esc(s.note)}</textarea>
      </div>
      <div class="start-field">
        <div class="start-field-label"><span>确认来源（可选）</span></div>
        <div class="closeout-source-pills">${pillsHtml}</div>
      </div>
      <div class="start-field">
        <label class="start-field-label" for="closeoutContextInput"><span>确认人 / 场景（可选）</span></label>
        <input id="closeoutContextInput" class="progress-input" type="text" maxlength="80" placeholder="例：李四·评审会后" value="${esc(s.context)}" ${s.submitting ? 'disabled' : ''} />
      </div>
      ${
        !isBackfill
          ? `<div class="start-field">
              <div class="closeout-date-row">
                <label class="start-field-label" for="closeoutActualDateInput"><span>实际完成日期</span></label>
                <span class="closeout-record-stamp">记录时间：提交时按 Asia/Shanghai 实时生成</span>
              </div>
              <input id="closeoutActualDateInput" class="closeout-date-input" type="date" max="${esc(todayYmd)}" value="${esc(s.actualDoneDate || todayYmd)}" ${s.submitting ? 'disabled' : ''} />
              ${
                isBackdated
                  ? `<div class="start-hint-note">将写入 ✅ ${esc(s.actualDoneDate)} 并归入「近期已完成归档」（不会计入今日完成）。</div>`
                  : `<div class="start-hint-note">写入任务头行 ✅ ${esc(todayYmd)}，原截止日与计划日保持不变。</div>`
              }
            </div>`
          : `<div class="start-hint-note">原完成日期：${esc(s.task.doneDate || '已记录')}（保持不变）；记录时间按提交时刻生成。</div>`
      }
      ${
        s.error
          ? `<div class="async-status-bar is-fail" data-closeout-error="1">
              <span>⚠ ${esc(s.error)}</span>
              ${
                ['SNAPSHOT_MISMATCH', 'TASK_NOT_FOUND', 'TASK_ALREADY_DONE', 'TASK_NOT_DONE'].includes(s.errorCode)
                  ? '<button type="button" class="clear-filter-btn" id="btnCloseoutRefreshSnapshot">刷新最新快照并保留草稿</button>'
                  : ''
              }
            </div>`
          : ''
      }
      ${guardHtml}
    `;

    if (isBackfill) {
      el.closeoutFoot.innerHTML = `
        <button type="button" class="action-btn" id="btnCloseoutSaveDraft" ${s.submitting ? 'disabled' : ''}>暂存草稿</button>
        <button type="button" class="action-btn" id="btnCloseoutCancel" ${s.submitting ? 'disabled' : ''}>取消</button>
        <button type="button" class="action-btn primary" id="btnCloseoutSubmit" ${s.submitting || !supportsBackfill ? 'disabled' : ''}>${
          s.submitting ? '保存中…' : '保存补录说明'
        }</button>
      `;
    } else {
      const primaryLabel = s.submitting
        ? '保存并关单中…'
        : hasTextOrSource || isBackdated
          ? '保存依据并完成'
          : '直接完成（不补录）';
      el.closeoutFoot.innerHTML = `
        <button type="button" class="action-btn" id="btnCloseoutSaveDraft" ${s.submitting ? 'disabled' : ''}>暂存草稿</button>
        <button type="button" class="action-btn" id="btnCloseoutCancel" ${s.submitting ? 'disabled' : ''}>取消</button>
        ${
          hasTextOrSource || isBackdated
            ? `<button type="button" class="action-btn" id="btnCloseoutQuickDone" ${s.submitting ? 'disabled' : ''}>直接完成（不补录）</button>`
            : ''
        }
        <button type="button" class="action-btn primary" id="btnCloseoutSubmit" ${s.submitting ? 'disabled' : ''}>${primaryLabel}</button>
      `;
    }

    el.closeoutBackdrop.classList.add('open');
  }

  async function refreshCloseoutSnapshotKeepDraft() {
    const s = ui.closeoutSheet;
    if (!s || s.submitting) return;
    await fetchBoard({ force: true, silent: true });
    const freshTask = findTaskById(s.task.id);
    if (!freshTask) {
      s.error = '刷新后未找到该任务，可能已被移动或删除';
      renderCloseoutSheet();
      return;
    }
    s.task = freshTask;
    s.error = null;
    s.errorCode = null;
    s.idempotencyKey = makeClientIdemKey();
    renderCloseoutSheet();
    showToast('已刷新任务快照并保留你的输入，可重新提交');
  }

  async function submitCloseoutSheet({ skipNote = false, confirmedQuickSkip = false } = {}) {
    const s = ui.closeoutSheet;
    if (!s || s.submitting) return;
    const todayYmd = getBoardTodayYmd();
    const isBackfill = s.mode === 'backfill';
    const supportsBackfill = Boolean(ui.writeCapabilities?.supportsCloseoutBackfill);
    const hasTextOrSource = Boolean(s.note.trim() || s.source || s.context.trim());
    const isBackdated = !isBackfill && s.actualDoneDate && s.actualDoneDate !== todayYmd;

    if (skipNote && hasTextOrSource && !confirmedQuickSkip) {
      s.confirmGuard = 'quick_done_has_input';
      renderCloseoutSheet();
      return;
    }

    if (isBackfill && !s.note.trim()) {
      s.error = '请先填写完成依据或背景说明';
      s.errorCode = 'EMPTY_CLOSEOUT_NOTE';
      renderCloseoutSheet();
      return;
    }

    if (!isBackfill && !skipNote && s.actualDoneDate && s.actualDoneDate > todayYmd) {
      s.error = `实际完成日期（${s.actualDoneDate}）不能晚于今日（${todayYmd}）`;
      s.errorCode = 'FUTURE_ACTUAL_DONE_DATE';
      renderCloseoutSheet();
      return;
    }

    // If user clicked primary submit with empty note/source/context and today date -> treat as quick direct complete
    const effectiveSkip = !isBackfill && (skipNote || (!hasTextOrSource && !isBackdated));
    if (!supportsBackfill && !effectiveSkip) {
      s.error = '当前后端未开启受控关单补录，请点「直接完成（不补录）」';
      renderCloseoutSheet();
      return;
    }

    s.submitting = true;
    s.error = null;
    s.errorCode = null;
    s.confirmGuard = null;
    renderCloseoutSheet();

    const task = s.task;
    const groupKey = s.groupKey;
    const tabKey = s.tabKey;
    captureVisibleGroupSlots(groupKey);
    const startedAt = Date.now();

    try {
      let resp;
      if (!supportsBackfill && effectiveSkip) {
        resp = await apiPost(
          '/api/tasks/status',
          {
            taskId: task.id,
            targetDone: true,
            expectedBlockHash: task.blockHash || undefined,
            expectedReminderId: task.linkedReminder?.id || undefined,
            expectedReminderHash: task.linkedReminderHash || undefined,
            expectedLinkState: task.reminderLinkState || undefined
          },
          { needToken: true }
        );
      } else {
        const closeoutBackfill = isBackfill
          ? {
              mode: 'backfill',
              note: s.note.trim(),
              source: s.source || '',
              context: s.context.trim()
            }
          : effectiveSkip
            ? {
                mode: 'close',
                actualDoneDate: todayYmd
              }
            : {
                mode: 'close',
                note: s.note.trim(),
                source: s.source || '',
                context: s.context.trim(),
                actualDoneDate: s.actualDoneDate || todayYmd
              };
        const patch = isBackfill ? { closeoutBackfill } : { setDone: true, closeoutBackfill };
        resp = await apiPost(
          '/api/tasks/update',
          {
            taskId: task.id,
            expectedBlockHash: task.blockHash || undefined,
            expectedFileHash: task.fileHash || undefined,
            expectedLinkState: task.reminderLinkState || undefined,
            expectedReminderId: task.linkedReminder?.id || undefined,
            expectedReminderHash: task.linkedReminderHash || undefined,
            idempotencyKey: s.idempotencyKey,
            patch
          },
          { needToken: true }
        );
      }

      const { ok, status, json } = resp;
      const totalClientMs = Date.now() - startedAt;

      if (!ok && !json.partialFailed) {
        s.submitting = false;
        s.error = json.error || json.message || `写回被阻断（HTTP ${status}）`;
        s.errorCode = json.code || `HTTP_${status}`;
        renderCloseoutSheet();
        return;
      }

      if (effectiveSkip && hasTextOrSource) {
        saveCloseoutDraft(task.sourceKey, s);
      } else {
        clearCloseoutDraft(task.sourceKey);
      }
      closeCloseoutSheetNow();

      ui.settledTaskStatus.set(task.id, {
        taskId: task.id,
        tab: tabKey,
        groupKey,
        title: task.title,
        project: task.project,
        ownerDisplay: task.ownerDisplay || '待确认',
        dueDate: task.dueDate || null,
        scheduledDate: task.scheduledDate || null,
        doneDate: json.doneDate || (isBackfill ? task.doneDate : s.actualDoneDate || todayYmd),
        targetDone: true,
        isControlled: supportsBackfill,
        isBackfill,
        status: ok ? 'succeeded' : 'partial_failed',
        partialFailed: Boolean(json.partialFailed),
        opId: json.opId || null,
        canUndo: Boolean(json.canUndo),
        canRollback: Boolean(json.canRollback),
        undone: false,
        reminderLinkState: task.reminderLinkState || 'none',
        perSide: json.perSide || null,
        succeededSide: json.succeededSide || null,
        failedSide: json.failedSide || null,
        retrySide: json.retrySide || null,
        message: json.message || (ok ? '已保存并回读确认' : '部分端写入失败'),
        timingMs: totalClientMs,
        settledAt: new Date().toISOString()
      });

      if (json.boardData) {
        applyFreshBoardData(json.boardData);
      }
      showToast(json.message || '已完成更新');
      preserveScroll(() => render());
    } catch (err) {
      s.submitting = false;
      s.error = err instanceof Error ? err.message : String(err);
      s.errorCode = 'NETWORK_ERROR';
      renderCloseoutSheet();
    }
  }

  async function handleRollbackTaskOp(taskId, opId) {
    if (!opId || ui.taskStatusInFlight.has(taskId)) return;
    ui.taskStatusInFlight.set(taskId, { targetDone: false, onlySide: null, label: '正在校验写后哈希并安全回退…', startedAt: Date.now() });
    preserveScroll(() => renderList());
    try {
      const { ok, json } = await apiPost('/api/ops/rollback', { opId }, { needToken: true });
      showToast(ok ? json.message || '已安全回退任务页' : json.error || '回退被阻断');
      if (ok) {
        ui.settledTaskStatus.delete(taskId);
      }
      if (json.boardData) {
        applyFreshBoardData(json.boardData);
      }
    } catch (err) {
      showToast(`安全回退失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      ui.taskStatusInFlight.delete(taskId);
      preserveScroll(() => render());
    }
  }

  function findTaskGroupKeyInCurrentTab(task) {
    if (!task) return 'default';
    if (ui.tab === 'done') return task.completedToday ? 'done_today' : 'done_recent';
    if (ui.tab === 'decision') return 'decision_tasks';
    if (ui.tab === 'conflicts') return 'obsidian_only';
    if (task.dueBucket === 'overdue') return 'overdue';
    if (task.dueBucket === 'today') return 'today';
    if (task.dueBucket === 'week') return 'week';
    if (task.dueBucket === 'later') return 'later';
    if (task.isHeld) return 'held';
    return 'none';
  }

  function captureVisibleGroupSlots(groupKey) {
    const mapKey = `${ui.tab}:${groupKey}`;
    const groupEl = el.taskList.querySelector(`[data-group-key="${CSS.escape(groupKey)}"]`);
    if (!groupEl) return;
    const ids = Array.from(groupEl.querySelectorAll('[data-card-id]'))
      .map((n) => n.getAttribute('data-card-id'))
      .filter(Boolean);
    if (ids.length) ui.taskGroupSnapshots.set(mapKey, ids);
  }

  async function handleTaskStatusUpdate(taskId, targetDone, { onlySide = null, retrySidePayload = null, useControlled = false } = {}) {
    if (ui.taskStatusInFlight.has(taskId)) {
      showToast('该任务正在更新状态，请勿重复点击');
      return;
    }

    const liveTask = findTaskById(taskId);
    const prevSettled = ui.settledTaskStatus.get(taskId);
    if (!liveTask && !prevSettled) {
      showToast('未找到对应任务，请刷新后重试');
      return;
    }

    const groupKey = onlySide
      ? prevSettled?.groupKey || findTaskGroupKeyInCurrentTab(liveTask)
      : findTaskGroupKeyInCurrentTab(liveTask);
    const tabKey = onlySide ? prevSettled?.tab || ui.tab : ui.tab;
    captureVisibleGroupSlots(groupKey);

    const startedAt = Date.now();
    const label = onlySide
      ? `正在仅补 ${onlySide === 'reminders' ? 'Mac 提醒' : 'Obsidian'}并回读…`
      : targetDone
        ? '正在双端校验并标记完成…'
        : '正在双端校验并重新打开…';

    ui.taskStatusInFlight.set(taskId, { targetDone, onlySide, label, startedAt });
    preserveScroll(() => renderList());

    const endpoint = useControlled || (onlySide && prevSettled?.isControlled) ? '/api/tasks/update' : '/api/tasks/status';
    const payload =
      endpoint === '/api/tasks/update'
        ? retrySidePayload
          ? {
              ...retrySidePayload,
              onlySide: retrySidePayload.onlySide || onlySide
            }
          : {
              taskId,
              expectedBlockHash: liveTask?.blockHash || undefined,
              expectedFileHash: liveTask?.fileHash || undefined,
              expectedLinkState: liveTask?.reminderLinkState || undefined,
              expectedReminderId: liveTask?.linkedReminder?.id || undefined,
              expectedReminderHash: liveTask?.linkedReminderHash || undefined,
              patch: { setDone: targetDone }
            }
        : retrySidePayload
          ? {
              taskId,
              targetDone,
              onlySide: retrySidePayload.onlySide,
              expectedBlockHash: retrySidePayload.expectedBlockHash || undefined,
              expectedReminderId: retrySidePayload.expectedReminderId || undefined,
              expectedReminderHash: retrySidePayload.expectedReminderHash || undefined,
              retryOfOpId: retrySidePayload.retryOfOpId || undefined
            }
          : {
              taskId,
              targetDone,
              expectedBlockHash: liveTask?.blockHash || undefined,
              expectedReminderId: liveTask?.linkedReminder?.id || undefined,
              expectedReminderHash: liveTask?.linkedReminderHash || undefined,
              expectedLinkState: liveTask?.reminderLinkState || undefined
            };

    try {
      const { ok, status, json } = await apiPost(endpoint, payload, { needToken: true });
      const totalClientMs = Date.now() - startedAt;

      if (ok || json.partialFailed) {
        ui.settledTaskStatus.set(taskId, {
          taskId,
          tab: tabKey,
          groupKey,
          title: json.title || liveTask?.title || prevSettled?.title || '',
          project: json.project || liveTask?.project || prevSettled?.project || '',
          ownerDisplay: json.ownerDisplay || liveTask?.ownerDisplay || prevSettled?.ownerDisplay || '待确认',
          dueDate: json.dueDate ?? liveTask?.dueDate ?? prevSettled?.dueDate ?? null,
          scheduledDate: json.scheduledDate ?? liveTask?.scheduledDate ?? prevSettled?.scheduledDate ?? null,
          doneDate: json.doneDate ?? null,
          targetDone,
          isControlled: endpoint === '/api/tasks/update',
          status: ok ? 'succeeded' : 'partial_failed',
          partialFailed: Boolean(json.partialFailed),
          opId: json.opId || prevSettled?.opId || null,
          canUndo: Boolean(json.canUndo),
          canRollback: Boolean(json.canRollback),
          undone: false,
          reminderLinkState: json.reminderLinkState || liveTask?.reminderLinkState || 'none',
          perSide: json.perSide || null,
          succeededSide: json.succeededSide || null,
          failedSide: json.failedSide || null,
          retrySide: json.retrySide || null,
          beforeText: json.beforeText || '',
          afterText: json.afterText || '',
          message: json.message || (ok ? '状态已更新并回读确认' : '部分端写入失败'),
          timingMs: json.timing?.writeAndReadbackMs ?? totalClientMs,
          settledAt: new Date().toISOString()
        });
      } else {
        // 完全未写入（如 409 并发漂移阻断）：保留在原活卡片显示失败原因与刷新按钮
        ui.settledTaskStatus.set(taskId, {
          taskId,
          tab: tabKey,
          groupKey,
          title: liveTask?.title || prevSettled?.title || '',
          project: liveTask?.project || prevSettled?.project || '',
          targetDone,
          status: 'failed',
          partialFailed: false,
          code: json.code || `HTTP_${status}`,
          error: json.error || '写入被阻断，请刷新后重试',
          settledAt: new Date().toISOString()
        });
      }

      if (json.boardData) {
        applyFreshBoardData(json.boardData);
      }
      showToast(json.message || json.error || (ok ? '状态已更新' : '更新失败'));
    } catch (err) {
      ui.settledTaskStatus.set(taskId, {
        taskId,
        tab: tabKey,
        groupKey,
        title: liveTask?.title || prevSettled?.title || '',
        project: liveTask?.project || prevSettled?.project || '',
        targetDone,
        status: 'failed',
        partialFailed: false,
        error: err instanceof Error ? err.message : String(err),
        settledAt: new Date().toISOString()
      });
      showToast(`状态更新失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      ui.taskStatusInFlight.delete(taskId);
      preserveScroll(() => render());
    }
  }

  // =========================================================================
  // Default Task Dispatch -> Local Mac 助手 Home Chat (Verified Target, Persistent Dedup, Zero Bypass)
  // =========================================================================
  function makePreviewCorrelationId() {
    const bytes = new Uint8Array(4);
    if (window.crypto?.getRandomValues) {
      window.crypto.getRandomValues(bytes);
    } else {
      for (let i = 0; i < 4; i++) bytes[i] = Math.floor(Math.random() * 256);
    }
    return `bd_${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
  }

  function buildMacHomeTaskDraft(task, correlationId, { isContinuation = false } = {}) {
    const cid = correlationId || makePreviewCorrelationId();
    const ds = task.dispatchSummary;
    const lines = [
      `【关联号】${cid}`,
      `【任务】${task.title}`,
      `【来源】WorkboardVault/tasks/${task.file}:${task.lineNumber}（项目：${task.project}｜处理人：${task.ownerDisplay || '待确认'}${task.dueDate ? `｜截止：${task.dueDate}` : ''}）`
    ];
    const bgParts = [];
    if (task.latestProgress) bgParts.push(task.latestProgress);
    if (task.blockedReason) bgParts.push(`阻塞线索：${task.blockedReason}`);
    if (task.isHeld) bgParts.push('注：任务页当前标为挂起，先核对是否恢复推进。');
    lines.push(`【当前背景】${bgParts.length ? bgParts.join('；') : '请先核对来源任务页上下文后再推进。'}`);
    if (task.nextStep) {
      lines.push(`【建议下一步】${task.nextStep}`);
    }
    if (ds?.linkedExecution) {
      const le = ds.linkedExecution;
      const itemTag = le.itemNumber ? `Item #${le.itemNumber} · ` : '';
      const dispTag = le.dispatchId ? `（${le.dispatchId}）` : '';
      if (ds.state === 'linked_ended_no_receipt') {
        lines.push(
          `【异常恢复】${itemTag}${le.title}${dispTag} 已结束但缺少回执，请先核查现有成品与工作区改动，再决定续接原会话或带交接另派，勿盲目重做。`
        );
      } else {
        lines.push(
          `【已关联执行】${itemTag}${le.title}${dispTag}（${ds.stateLabel}，同任务请沿用原 Item 并优先续接原会话）。`
        );
      }
    } else if (ds?.candidateExecutions?.length) {
      const top = ds.candidateExecutions[0];
      lines.push(`【近似候选】${top.locationLabel} · ${top.title}（仅标题近似，未自动关联，由你核对决定）。`);
    }
    const modeNote = isContinuation
      ? `同任务续修，请沿用原 Item 与关联号 ${cid}；`
      : `建 Item 说明请原样保留关联号 ${cid}，独立任务分开会话；`;
    lines.push(
      `【请主 Bot 处理】${modeNote}先查重与现有成品，再定执行者或续接会话；回执请传 --files-modified/--report-path 标明成品，并写清验证与剩余项（代码任务另标【构建实跑一致】与【独立复验】）；执行交付不自动勾业务完成，外发或改外部系统前先经我确认。`
    );
    return lines.join('\n');
  }

  function findTaskById(taskId) {
    if (!ui.data) return null;
    return (
      (ui.data.openTasks || []).find((t) => t.id === taskId) ||
      (ui.data.exploreItems || []).find((t) => t.id === taskId) ||
      (ui.data.doneTodayTasks || []).find((t) => t.id === taskId) ||
      (ui.data.recentDoneTasks || []).find((t) => t.id === taskId) ||
      null
    );
  }

  function openSendToMacHomeSheet(taskId, { presetDraft = null, retryRequestId = null } = {}) {
    const existing = ui.taskDispatches.get(taskId);
    if (existing?.status === 'sending') {
      showToast('该任务正在发送给 Mac 助手，请勿重复提交');
      return;
    }
    const task = findTaskById(taskId);
    if (!task) {
      showToast('未找到对应任务');
      return;
    }
    const reusableCid = task.dispatchSummary?.reusableCorrelationId || null;
    const isContinuation = Boolean(reusableCid);
    const correlationId = reusableCid || makePreviewCorrelationId();
    ui.startTaskSheet = {
      task,
      correlationId,
      isContinuation,
      draft: presetDraft || buildMacHomeTaskDraft(task, correlationId, { isContinuation }),
      submitting: false,
      error: null,
      retryRequestId: retryRequestId || null,
      forceResendChecked: false
    };
    renderStartTaskSheet();
  }

  function closeStartTaskSheet() {
    ui.startTaskSheet = null;
    el.startTaskBackdrop.classList.remove('open');
  }

  function renderStartTaskSheet() {
    const st = ui.startTaskSheet;
    if (!st) {
      el.startTaskBackdrop.classList.remove('open');
      return;
    }
    const task = findTaskById(st.task.id) || st.task;
    st.task = task;
    const ds = task.dispatchSummary || null;
    const home = ui.data?.macHomeTarget || {
      available: false,
      botName: 'mac 助手',
      chatId: null,
      reason: '本机 Mac 助手状态尚未就绪'
    };
    const needResendGuard = Boolean(ds?.requiresResendConfirm);
    const canSend = Boolean(home.available && !st.submitting && (!needResendGuard || st.forceResendChecked));
    const shortId = home.chatId ? `${home.chatId.slice(0, 8)}…` : '未就绪';

    el.startTaskTitle.textContent = needResendGuard ? '核对状态 / 再次发送给 Mac 助手' : '发送给 Mac 助手 · 确认预览';
    el.startTaskDesc.textContent = `任务来源：${task.project} · ${task.file}:${task.lineNumber}。确认后直接发送到本机 Mac 助手主会话（Home Chat），由主 Bot 统一查重、选执行者、续历史或派 worker。`;

    const targetBoxHtml = home.available
      ? `<div class="target-preview-box">
          <div class="target-preview-head">
            <span>投递目标：本机 ${esc(home.botName)} · Home Chat</span>
            <span class="micro-badge ok">${st.isContinuation ? '同任务续修' : '独立新派发'}</span>
          </div>
          <div class="target-preview-meta">
            会话 ID：${esc(shortId)} · 关联号：<strong>${esc(st.correlationId)}</strong>${st.isContinuation ? '（沿用原关联号续接）' : '（独立关联号隔离）'} · 节点：local
          </div>
        </div>`
      : `<div class="target-preview-box is-unavailable">
          <div class="target-preview-head">
            <span>Mac 助手 Home 暂不可用</span>
            <span class="micro-badge danger">已阻断发送</span>
          </div>
          <div class="target-preview-meta">
            ${esc(home.reason || '本机 Mac 助手当前不可达')}。不会自动转发到其他会话或节点；您可点下方「复制草稿」保留内容。
          </div>
        </div>`;

    let guardBoxHtml = '';
    if (needResendGuard && ds) {
      const isDanger =
        ds.state === 'unknown_receipt' || ds.state === 'linked_blocked' || ds.state === 'linked_ended_no_receipt';
      let guardReason = '';
      if (ds.state === 'unknown_receipt') {
        guardReason = `该任务于 ${ds.latestDispatch?.sentTimeShanghai || '先前'} 存在「送达未知」记录（超时或连接中断，可能已到 Home Chat）。请先点下方「定位 Home ↗」核对，绝不静默重发。`;
      } else if (ds.state === 'linked_ended_no_receipt') {
        guardReason = `该任务关联的执行「${ds.linkedExecution?.title || ''}」已结束但未查到正式回执。请先定位执行工作区检查现有成品与改动，再确认是否续修或带交接重派（避免盲目重做）。`;
      } else if (ds.state === 'linked_running' || ds.state === 'linked_blocked') {
        guardReason = `该任务已可靠关联${ds.state === 'linked_running' ? '运行中' : '阻塞/待决策'}的执行「${ds.linkedExecution?.title || ''}」（${ds.linkedExecution?.matchLabel || ''}）。默认建议直接定位查看或续接，避免重复派发。`;
      } else {
        guardReason = `该任务于 ${ds.latestDeliveredLabel || '今日'} 已送达本机 Mac 助手 Home（回执 ${String(ds.latestDispatch?.requestId || '').slice(0, 14) || '已记录'}）。建议先点「定位 Home ↗」查看进展，避免重复派发。`;
      }
      guardBoxHtml = `<div class="resend-guard-box ${isDanger ? 'is-danger' : ''}">
        <div><strong>防重提示（${esc(ds.stateLabel)}）：</strong>${esc(guardReason)}</div>
        <div class="card-actions">
          ${
            ds.linkedExecution?.canLocateExecution
              ? `<button class="action-btn primary" id="btnGuardLocateExec">${
                  ds.linkedExecution.canLocateWorktree ? '定位执行工作区 ↗' : '定位 Bot 会话 ↗'
                }</button>`
              : ''
          }
          <button class="action-btn ${ds.linkedExecution?.canLocateExecution ? '' : 'primary'}" id="btnGuardLocateHome">定位 Home 核对 ↗</button>
        </div>
        <label class="resend-confirm-label">
          <input type="checkbox" id="chkForceResend" ${st.forceResendChecked ? 'checked' : ''} />
          <span>我已核对 Home / 执行会话，明确确认仍要再次发送给 Mac 助手</span>
        </label>
      </div>`;
    }

    const errHtml = st.error
      ? `<div class="async-status-bar is-fail"><span>⚠ ${esc(st.error)}</span></div>`
      : '';

    el.startTaskBody.innerHTML = `
      ${targetBoxHtml}
      ${guardBoxHtml}
      ${errHtml}
      <div class="start-field">
        <div class="start-field-label">
          <span>任务上下文草稿（发送前可微调）</span>
          <button class="clear-filter-btn" id="btnResetDraft">恢复默认</button>
        </div>
        <textarea class="draft-textarea" id="startDraftInput">${esc(st.draft)}</textarea>
      </div>
      <div class="start-hint-note">
        持久化台账与审计：仅保存任务来源身份、关联号、草稿长度/哈希与官方回执，不保存草稿正文或私密内容；刷新/重启/改标题与超时后仍持续查重。
      </div>
    `;

    el.startTaskFoot.innerHTML = `
      <button class="action-btn" id="btnCopyDraftOnly" ${st.submitting ? 'disabled' : ''}>复制草稿</button>
      ${
        home.available
          ? `<button class="action-btn" id="btnFocusMacHome" ${st.submitting ? 'disabled' : ''}>定位 Home ↗</button>`
          : ''
      }
      <button class="action-btn primary" id="btnConfirmSendMacHome" ${canSend ? '' : 'disabled'}>${
        st.submitting
          ? '校验并发送中…'
          : needResendGuard
            ? '确认再次发送给 Mac 助手'
            : st.error
              ? '重试发送给 Mac 助手'
              : '发送给 Mac 助手'
      }</button>
    `;

    el.startTaskBackdrop.classList.add('open');
  }

  async function executeSendToMacHome() {
    const st = ui.startTaskSheet;
    if (!st || st.submitting) return;
    const taskId = st.task.id;
    const draft = String(st.draft || '').trim();
    if (!draft) {
      showToast('请填写待发送的任务草稿');
      return;
    }

    st.submitting = true;
    st.error = null;
    ui.taskDispatches.set(taskId, {
      status: 'sending',
      draft,
      updatedAt: new Date().toISOString()
    });
    renderStartTaskSheet();
    preserveScroll(() => renderList());

    try {
      const { ok, json } = await apiPost(
        '/api/tasks/send-to-mac-home',
        {
          taskId,
          draft,
          confirmed: true,
          correlationId: st.correlationId,
          forceResendConfirmed: Boolean(st.forceResendChecked),
          retryRequestId: st.retryRequestId || undefined
        },
        { needToken: true }
      );

      if (json.boardData) {
        applyFreshBoardData(json.boardData);
      }

      if (ok && json.delivered) {
        ui.taskDispatches.set(taskId, {
          status: 'succeeded',
          receipt: json.receipt || null,
          correlationId: json.correlationId || st.correlationId,
          message: json.message || '已送达本机 Mac 助手 Home Chat',
          draft,
          updatedAt: new Date().toISOString()
        });
        closeStartTaskSheet();
        preserveScroll(() => render());
        showToast(json.message || '已送达 Mac 助手 Home Chat');
      } else {
        const errMsg = json.error || '发送到 Mac 助手失败';
        st.submitting = false;
        st.error = errMsg;
        if (json.retryRequestId) st.retryRequestId = json.retryRequestId;
        ui.taskDispatches.set(taskId, {
          status: json.unknownReceipt ? 'unknown_receipt' : 'failed',
          error: errMsg,
          draft,
          retryRequestId: json.retryRequestId || st.retryRequestId || null,
          updatedAt: new Date().toISOString()
        });
        renderStartTaskSheet();
        preserveScroll(() => render());
        showToast(errMsg);
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      st.submitting = false;
      st.error = `网络或服务异常：${errMsg}（送达结果未知，请先定位 Home 核对后再决定是否重发）`;
      ui.taskDispatches.set(taskId, {
        status: 'unknown_receipt',
        error: st.error,
        draft,
        retryRequestId: st.retryRequestId || null,
        updatedAt: new Date().toISOString()
      });
      renderStartTaskSheet();
      preserveScroll(() => renderList());
      showToast(st.error);
    }
  }

  async function handleExplicitLink(taskId, targetKind, targetId) {
    try {
      const { ok, json } = await apiPost(
        '/api/tasks/link-execution',
        { taskId, targetKind, targetId },
        { needToken: true }
      );
      if (json.boardData) applyFreshBoardData(json.boardData);
      preserveScroll(() => render());
      showToast(ok ? json.message || '已显式关联执行会话' : json.error || '关联失败');
    } catch (err) {
      showToast(`关联失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function handleExplicitUnlink(taskId) {
    try {
      const { ok, json } = await apiPost('/api/tasks/unlink-execution', { taskId }, { needToken: true });
      if (json.boardData) applyFreshBoardData(json.boardData);
      preserveScroll(() => render());
      showToast(ok ? json.message || '已解除手动关联' : json.error || '解除关联失败');
    } catch (err) {
      showToast(`解除关联失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // =========================================================================
  // Auth & Independent App Identity Controls
  // =========================================================================
  async function handleRemindersAuthRequest() {
    if (ui.authRequesting) return;
    ui.authRequesting = true;
    renderHeader();
    renderBanners();
    showToast('正在向系统请求提醒事项权限，请在 macOS 弹窗中点击允许…');
    try {
      const { ok, json } = await apiPost('/api/open/reminders-auth', {}, { needToken: false });
      showToast(ok ? json.message || '授权已通过' : json.error || '未获得授权');
    } catch (err) {
      showToast(`请求授权失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      ui.authRequesting = false;
      await fetchBoard({ force: true, silent: true });
    }
  }

  async function handleAppIdentityAuth() {
    if (ui.appAuthRequesting) return;
    ui.appAuthRequesting = true;
    renderHeader();
    renderBanners();
    showToast('正在以「个人工作看板」身份发起原生提醒授权，请在弹窗点击允许…');
    try {
      const { ok, json } = await apiPost('/api/identity/auth-app', {}, { needToken: true });
      showToast(ok ? json.message : json.error || '新身份尚未获得授权');
    } catch (err) {
      showToast(`触发失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      ui.appAuthRequesting = false;
      await fetchBoard({ force: true, silent: true });
    }
  }

  async function handleSwitchIdentityToApp() {
    if (ui.appSwitching) return;
    ui.appSwitching = true;
    renderHeader();
    renderBanners();
    try {
      const { ok, json } = await apiPost('/api/identity/switch-to-app', {}, { needToken: true });
      showToast(ok ? json.message : json.error || '切换失败');
      if (ok) {
        setTimeout(() => fetchBoard({ force: true, silent: true }), 2500);
      }
    } catch (err) {
      showToast(`切换失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      ui.appSwitching = false;
      renderHeader();
      renderBanners();
    }
  }

  // =========================================================================
  // Filtering Helpers
  // =========================================================================
  function matchesSearch(haystack) {
    const q = ui.search.trim().toLowerCase();
    if (!q) return true;
    return haystack.toLowerCase().includes(q);
  }

  function filterOpenTasks(list) {
    let out = list.slice();
    if (ui.tab === 'me') out = out.filter((t) => t.ownerType === 'me');
    else if (ui.tab === 'follow') out = out.filter((t) => t.ownerType === 'follow');
    else if (ui.tab === 'decision') {
      const decIds = new Set(
        (ui.data.decisionItems || []).filter((d) => d.kind === 'obsidian_task').map((d) => d.refId)
      );
      out = out.filter((t) => decIds.has(t.id));
    }
    if (ui.ownerSubFilter === 'unassigned') out = out.filter((t) => t.ownerType === 'unassigned');
    if (ui.quickFilter === 'overdue') out = out.filter((t) => t.dueBucket === 'overdue');
    else if (ui.quickFilter === 'today') out = out.filter((t) => t.dueBucket === 'today');
    else if (ui.quickFilter === 'blocked') out = out.filter((t) => t.blocked);
    else if (ui.quickFilter === 'held') out = out.filter((t) => t.isHeld);
    if (ui.project !== 'all') out = out.filter((t) => t.project === ui.project);
    if (ui.due === 'scheduled') out = out.filter((t) => Boolean(t.scheduledDate));
    else if (ui.due !== 'all') out = out.filter((t) => t.dueBucket === ui.due);
    if (ui.search.trim()) {
      out = out.filter((t) =>
        matchesSearch(
          [
            t.title,
            t.project,
            t.ownerDisplay,
            t.actionStateLabel,
            t.waitingFor,
            t.nextAfterCondition,
            t.latestProgress,
            t.nextStep,
            t.file
          ].join(' ')
        )
      );
    }
    return out;
  }

  // =========================================================================
  // Rendering
  // =========================================================================
  function renderRemindersAuthButtons(remStatus) {
    if (!remStatus || remStatus.state !== 'permission_denied') return '';
    const canAsk = remStatus.authStatus === 0 || remStatus.canRequestNativeAuth;
    const busy = ui.authRequesting;
    return `
      <div class="banner-actions">
        ${
          canAsk
            ? `<button class="action-btn primary" data-request-reminders-auth="1" ${busy ? 'disabled' : ''}>${
                busy ? '等待系统弹窗确认…' : '请求提醒授权'
              }</button>`
            : ''
        }
        <button class="action-btn ${canAsk ? '' : 'primary'}" data-open-reminders-settings="1">打开系统设置·提醒事项 ↗</button>
      </div>
    `;
  }

  function renderIdentityDiagRow(idInfo) {
    if (!idInfo) return '';
    const isApp = idInfo.currentMode === 'app';
    let actions = '';
    if (!isApp && idInfo.bundleInstalled) {
      actions = `
        <div class="banner-actions mt-sm">
          ${
            !idInfo.appAuthorized
              ? `<button class="action-btn primary" data-auth-app-identity="1" ${ui.appAuthRequesting ? 'disabled' : ''}>${
                  ui.appAuthRequesting ? '等待「个人工作看板」授权弹窗…' : '授权「个人工作看板」提醒权限'
                }</button>`
              : `<button class="action-btn primary" data-switch-app-identity="1" ${ui.appSwitching ? 'disabled' : ''}>${
                  ui.appSwitching ? '正在平滑切换…' : '切换后台自启为「个人工作看板」'
                }</button>`
          }
          <button class="action-btn" data-open-reminders-settings="1">系统设置·提醒事项 ↗</button>
        </div>`;
    }
    return `
      <div class="diag-row">
        <div>
          <div class="diag-name"><span class="dot ${isApp ? 'dot-ok' : 'dot-warn'}"></span>应用身份（${esc(idInfo.currentDisplayName)}）</div>
          <div class="diag-desc">${esc(idInfo.note)}（Bundle ID: ${esc(idInfo.bundleId)}）</div>
          ${actions}
        </div>
        <div class="diag-meta">
          <div>${isApp ? '已切换' : idInfo.appAuthorized ? '可切换' : '待授权'}</div>
          <div class="diag-meta-sub">端口 4318</div>
        </div>
      </div>`;
  }

  function renderHeader() {
    el.autoDot.classList.toggle('paused', !ui.autoRefresh);
    el.btnAutoRefresh.classList.toggle('active', ui.autoRefresh);

    if (!ui.data) {
      el.livePill.textContent = ui.loadError ? '连接失败' : '加载中';
      el.livePill.className = `live-pill ${ui.loadError ? 'is-danger' : 'is-warn'}`;
      el.lastRefreshText.textContent = '--:--';
      el.healthItems.innerHTML = `<span class="health-chip is-danger">${esc(ui.loadError || '正在读取本地数据源…')}</span>`;
      return;
    }

    const s = ui.data.sources;
    const m = ui.data.metrics;
    const states = [s.obsidian.state, s.reminders.state, s.orcaMac.state, s.orcaMini.state];
    const hasHardFail = states.some((x) => x === 'permission_denied' || x === 'error');
    const hasWarn = states.some((x) => x === 'offline' || x === 'stale' || x === 'timeout');

    if (ui.loadError || hasHardFail) {
      el.livePill.textContent = '部分异常';
      el.livePill.className = 'live-pill is-danger';
    } else if (hasWarn) {
      el.livePill.textContent = '部分降级';
      el.livePill.className = 'live-pill is-warn';
    } else {
      el.livePill.textContent = '实时同步';
      el.livePill.className = 'live-pill';
    }

    el.lastRefreshText.textContent = `更新 ${fmtTimeShort(ui.data.generatedAt)}`;

    const obsChip = `<button class="health-chip ${sourceChipClass(s.obsidian.state)}" data-health="diag">
      <span class="dot ${sourceDotClass(s.obsidian.state)}"></span>Obsidian ${s.obsidian.state === 'ok' ? fmtTimeShort(s.obsidian.updatedAt) : esc(s.obsidian.label)}
    </button>`;

    let remChip = '';
    if (s.reminders.state === 'ok' || s.reminders.state === 'stale') {
      const cCount = m.conflictCount ?? 0;
      const uCount = m.macOnlyCount ?? 0;
      const cls = cCount > 0 ? 'is-danger' : s.reminders.state === 'stale' ? 'is-warn' : 'is-ok';
      remChip = `<button class="health-chip ${cls}" data-health="conflicts" title="查看提醒去重、冲突与独有项">
        <span class="dot ${cCount > 0 ? 'dot-danger' : sourceDotClass(s.reminders.state)}"></span>提醒${s.reminders.state === 'stale' ? '(过期)' : ''} 冲突 ${cCount}·独有 ${uCount}
      </button>`;
    } else {
      remChip = `<button class="health-chip ${sourceChipClass(s.reminders.state)}" data-health="diag">
        <span class="dot ${sourceDotClass(s.reminders.state)}"></span>提醒 ${esc(s.reminders.label)}
      </button>`;
    }

    const macChip = `<button class="health-chip ${sourceChipClass(s.orcaMac.state)}" data-health="agent">
      <span class="dot ${s.orcaMac.state === 'ok' ? 'dot-agent' : sourceDotClass(s.orcaMac.state)}"></span>Orca ${s.orcaMac.state === 'ok' ? `活跃 ${s.orcaMac.activeCount ?? 0}` : esc(s.orcaMac.label)}
    </button>`;

    const miniChip = `<button class="health-chip ${sourceChipClass(s.orcaMini.state)}" data-health="diag">
      <span class="dot ${sourceDotClass(s.orcaMini.state)}"></span>${esc(s.orcaMini.label)}
    </button>`;

    const ks = ui.data.knowledgeSummary;
    let kbChip = '';
    if (ks) {
      const kst = ks.status?.state || 'missing';
      const kChipCls =
        kst === 'failed' || kst === 'missing'
          ? 'is-danger'
          : kst === 'stale' || kst === 'warn' || kst === 'degraded'
            ? 'is-warn'
            : 'is-ok';
      const kDotCls =
        kst === 'failed' || kst === 'missing'
          ? 'dot-danger'
          : kst === 'stale' || kst === 'warn' || kst === 'degraded'
            ? 'dot-warn'
            : 'dot-ok';
      kbChip = `<button class="health-chip ${kChipCls}" data-health="knowledge" title="点击按需打开知识库页签">
        <span class="dot ${kDotCls}"></span>知识库 ${esc(ks.status?.label || '未知')}
      </button>`;
    }

    const ps = ui.data.pipelineMirrorSummary;
    let plChip = '';
    if (ps) {
      const pst = ps.status?.state || 'missing';
      const pChipCls =
        pst === 'unreadable' || pst === 'missing'
          ? 'is-danger'
          : pst === 'stale' || pst === 'partial_unreadable' || pst === 'empty'
            ? 'is-warn'
            : 'is-ok';
      const pDotCls =
        pst === 'unreadable' || pst === 'missing'
          ? 'dot-danger'
          : pst === 'stale' || pst === 'partial_unreadable' || pst === 'empty'
            ? 'dot-warn'
            : 'dot-ok';
      const pLabel =
        pst === 'ok' && ps.mirrorDate
          ? ps.mirrorDate.slice(5)
          : ps.status?.label || '未知';
      plChip = `<button class="health-chip ${pChipCls}" data-health="pipeline" title="点击只读查看本地流水线 Mini 镜像">
        <span class="dot ${pDotCls}"></span>流水线 ${esc(pLabel)}
      </button>`;
    }

    el.healthItems.innerHTML = obsChip + remChip + macChip + miniChip + kbChip + plChip;
    el.btnDiagToggle.textContent = ui.diagOpen ? '诊断 ▴' : '诊断 ▾';
    el.btnDiagToggle.setAttribute('aria-expanded', String(ui.diagOpen));
    el.diagPanel.classList.toggle('open', ui.diagOpen);

    const rows = [
      { key: 'obsidian', title: 'Obsidian 主任务库', st: s.obsidian },
      { key: 'reminders', title: 'Mac 提醒（Workboard Tasks）', st: s.reminders },
      { key: 'orcaMac', title: 'Orca 本机（mac 助手 Items/Workers）', st: s.orcaMac },
      { key: 'orcaMini', title: 'Mac Mini 远程节点（mini 助手）', st: s.orcaMini }
    ];
    if (ks) {
      rows.push({
        key: 'knowledge',
        title: '知识库（WorkboardVault 只读）',
        st: {
          state:
            ks.status?.state === 'ok'
              ? 'ok'
              : ks.status?.state === 'failed' || ks.status?.state === 'missing'
                ? 'error'
                : 'stale',
          label: ks.status?.label || '未知',
          message: `${ks.status?.message || ''}${ks.boardSnapshotLabel ? `（BOARD 快照 ${ks.boardSnapshotLabel} · 实时读取 ${ks.readAtLabel}）` : ''}`,
          lastSuccessLabel: ks.health?.lastSuccessLabel || null
        }
      });
    }
    if (ps) {
      rows.push({
        key: 'pipeline',
        title: '本地流水线（Mini 镜像只读）',
        st: {
          state:
            ps.status?.state === 'ok'
              ? 'ok'
              : ps.status?.state === 'unreadable' || ps.status?.state === 'missing'
                ? 'error'
                : 'stale',
          label: ps.status?.label || '未知',
          message: `${ps.status?.message || ''}（镜像日期：${ps.mirrorDate || '未知'} · 分拣单 ${ps.intakeCount ?? 0} 份）`,
          lastSuccessLabel: ps.mirrorUpdatedLabel || null
        }
      });
    }
    el.diagPanel.innerHTML =
      renderIdentityDiagRow(ui.data.identity) +
      rows
        .map(({ key, title, st }) => {
          const extraActions =
            key === 'reminders' && st.state === 'permission_denied' ? renderRemindersAuthButtons(st) : '';
          return `
        <div class="diag-row">
          <div>
            <div class="diag-name"><span class="dot ${sourceDotClass(st.state)}"></span>${esc(title)}</div>
            <div class="diag-desc">${esc(st.message || st.label)}</div>
            ${extraActions}
          </div>
          <div class="diag-meta">
            <div>${esc(st.label)}</div>
            <div class="diag-meta-sub">${st.lastSuccessLabel ? esc(st.lastSuccessLabel.slice(5)) : '无成功记录'}</div>
          </div>
        </div>`;
        })
        .join('');
  }

  function renderKPI() {
    if (!ui.data) {
      el.kpiTotal.textContent = '--';
      el.kpiBreakdown.innerHTML = '';
      el.kpiNote.textContent = '';
      el.quickPills.innerHTML = '';
      return;
    }

    const s = ui.data.sources;
    const m = ui.data.metrics;
    const obsReady = s.obsidian.state === 'ok' || s.obsidian.state === 'stale';

    el.kpiTotal.textContent = obsReady ? String(m.openTotal) : '不可用';
    if (obsReady) {
      el.kpiBreakdown.innerHTML = `
        <button class="breakdown-link ${ui.tab === 'me' ? 'active' : ''}" data-owner-jump="me">本人 <strong>${m.meCount}</strong></button>
        <span>·</span>
        <button class="breakdown-link ${ui.tab === 'follow' ? 'active' : ''}" data-owner-jump="follow">跟进 <strong>${m.followCount}</strong></button>
        <span>·</span>
        <button class="breakdown-link ${ui.ownerSubFilter === 'unassigned' ? 'active' : ''}" data-owner-jump="unassigned">待指派 <strong>${m.unassignedCount}</strong></button>
      `;
    } else {
      el.kpiBreakdown.innerHTML = `<span class="text-danger-bold">Obsidian 读取失败，不显示伪零值</span>`;
    }

    const agentNote =
      s.orcaMac.state === 'ok' || s.orcaMini.state === 'ok'
        ? `智能体活跃 ${m.agentActiveCount} / 共 ${m.agentTotalCount}（关联不重复计数）`
        : 'Orca 状态不可达';
    const remNote = m.dedupCount !== null ? `已去重 ${m.dedupCount}` : `提醒：${s.reminders.label}`;
    el.kpiNote.textContent = `${agentNote} · ${remNote} · 探索 ${m.exploreCount} · 今日完成 ${m.doneTodayCount}`;

    el.quickPills.innerHTML = `
      <button class="quick-pill is-overdue ${ui.quickFilter === 'overdue' ? 'active' : ''}" data-quick="overdue">
        <span>逾期</span><span class="q-num">${obsReady ? m.overdueCount : '-'}</span>
      </button>
      <button class="quick-pill is-today ${ui.quickFilter === 'today' ? 'active' : ''}" data-quick="today">
        <span>今日</span><span class="q-num">${obsReady ? m.todayCount : '-'}</span>
      </button>
      <button class="quick-pill is-blocked ${ui.quickFilter === 'blocked' ? 'active' : ''}" data-quick="blocked">
        <span>阻塞</span><span class="q-num">${obsReady ? m.blockedCount : '-'}</span>
      </button>
      <button class="quick-pill is-held ${ui.quickFilter === 'held' ? 'active' : ''}" data-quick="held">
        <span>挂起</span><span class="q-num">${obsReady ? m.heldCount : '-'}</span>
      </button>
    `;
  }

  function renderTabsAndFilters() {
    if (!ui.data) return;
    const m = ui.data.metrics;
    const s = ui.data.sources;
    const obsReady = s.obsidian.state === 'ok' || s.obsidian.state === 'stale';
    const conflictBadge =
      m.conflictCount === null ? '!' : String((m.conflictCount || 0) + (m.macOnlyCount || 0));

    const ks = ui.data.knowledgeSummary;
    const kbBadge = !ks
      ? '-'
      : ks.status?.state === 'failed' || ks.status?.state === 'missing' || !ks.cursorAvailable
        ? '!'
        : ks.counts?.pendingCount !== null && ks.counts?.pendingCount !== undefined
          ? String(ks.counts.pendingCount)
          : '-';

    const ps = ui.data.pipelineMirrorSummary;
    const plBadge = !ps
      ? '-'
      : ps.status?.state === 'missing' || ps.status?.state === 'unreadable'
        ? '!'
        : ps.status?.state === 'empty'
          ? '空'
          : ps.status?.state === 'partial_unreadable'
            ? '异常'
            : ps.status?.state === 'stale'
              ? `${ps.mirrorDate ? ps.mirrorDate.slice(5) : ''}·旧`.replace(/^·/, '')
              : ps.mirrorDate
                ? ps.mirrorDate.slice(5)
                : `${ps.intakeCount ?? 0}单`;

    const tabs = [
      { id: 'all', label: '总览', count: obsReady ? m.openTotal : '!' },
      { id: 'decision', label: '待决策', count: m.decisionCount },
      { id: 'knowledge', label: '知识库', count: kbBadge },
      { id: 'me', label: '本人', count: obsReady ? m.meCount : '!' },
      { id: 'follow', label: '跟进', count: obsReady ? m.followCount : '!' },
      { id: 'agent', label: '智能体', count: m.agentTotalCount },
      { id: 'explore', label: '探索', count: m.exploreCount },
      { id: 'conflicts', label: '冲突', count: conflictBadge },
      { id: 'done', label: '今完', count: m.doneTodayCount },
      { id: 'pipeline', label: '本地流水线', count: plBadge, fullRow: true }
    ];

    el.tabGrid.innerHTML = tabs
      .map(
        (t) => `
      <button class="tab-btn ${t.fullRow ? 'tab-btn-full' : ''} ${ui.tab === t.id ? 'active' : ''}" data-tab="${t.id}" role="tab" aria-selected="${ui.tab === t.id}">
        <span>${t.label}</span><span class="tab-count">${esc(t.count)}</span>
      </button>`
      )
      .join('');

    const filterRowEl = el.projectFilter.closest('.filter-row');
    if (ui.tab === 'pipeline') {
      if (filterRowEl) filterRowEl.hidden = true;
      el.searchBoxWrap.classList.remove('open');
      el.activeFiltersBar.classList.remove('show');
      el.btnSearchToggle.classList.remove('active');
      return;
    }
    if (filterRowEl) filterRowEl.hidden = false;

    if (ui.tab === 'knowledge') {
      const kbProjects = ui.kbData?.projects || [];
      el.projectFilter.innerHTML =
        `<option value="all">全部项目 (${kbProjects.length})</option>` +
        kbProjects
          .map(
            (p) =>
              `<option value="${esc(p.slug)}" ${ui.kbProject === p.slug ? 'selected' : ''}>${esc(p.title)}</option>`
          )
          .join('');

      el.dueFilter.disabled = false;
      el.dueFilter.setAttribute('aria-label', '按证据状态筛选知识');
      el.dueFilter.innerHTML = `
        <option value="all" ${ui.kbEvidence === 'all' ? 'selected' : ''}>全部证据状态</option>
        <option value="verified" ${ui.kbEvidence === 'verified' ? 'selected' : ''}>证据已核验 (verified)</option>
        <option value="inbox" ${ui.kbEvidence === 'inbox' ? 'selected' : ''}>待整合收件 (inbox)</option>
        <option value="unverified" ${ui.kbEvidence === 'unverified' ? 'selected' : ''}>未核验 (unverified)</option>
        <option value="processed_inbox" ${ui.kbEvidence === 'processed_inbox' ? 'selected' : ''}>已整合收件</option>
        <option value="proposed" ${ui.kbEvidence === 'proposed' ? 'selected' : ''}>提议中 (proposed)</option>
      `;

      el.searchBoxWrap.classList.add('open');
      el.searchInput.placeholder = '按关键词搜索知识标题、结论、主题键或路径…';
      if (el.searchInput.value !== ui.kbSearch) el.searchInput.value = ui.kbSearch;
      el.btnSearchToggle.classList.toggle('active', Boolean(ui.kbSearch.trim()));

      const activeParts = [];
      if (ui.kbProject !== 'all') {
        const pObj = kbProjects.find((p) => p.slug === ui.kbProject);
        activeParts.push(`项目：${pObj ? pObj.title : ui.kbProject}`);
      }
      if (ui.kbEvidence !== 'all') activeParts.push(`证据/状态：${ui.kbEvidence}`);
      if (ui.kbSearch.trim()) activeParts.push(`关键词：“${ui.kbSearch.trim()}”`);
      el.activeFiltersBar.classList.toggle('show', activeParts.length > 0);
      el.activeFiltersText.textContent = activeParts.join(' · ');
      return;
    }

    el.dueFilter.setAttribute('aria-label', '按期限筛选');
    el.searchInput.placeholder = '搜索任务标题、处理人、进展、智能体...';
    if (el.searchInput.value !== ui.search) el.searchInput.value = ui.search;

    const projects = ui.data.projects || [];
    el.projectFilter.innerHTML =
      `<option value="all">全部项目 (${projects.length})</option>` +
      projects.map((p) => `<option value="${esc(p)}" ${ui.project === p ? 'selected' : ''}>${esc(p)}</option>`).join('');

    el.dueFilter.innerHTML = `
      <option value="all" ${ui.due === 'all' ? 'selected' : ''}>全部期限</option>
      <option value="overdue" ${ui.due === 'overdue' ? 'selected' : ''}>逾期 (${m.overdueCount})</option>
      <option value="today" ${ui.due === 'today' ? 'selected' : ''}>今日 (${m.todayCount})</option>
      <option value="week" ${ui.due === 'week' ? 'selected' : ''}>近7日 (${m.weekCount})</option>
      <option value="later" ${ui.due === 'later' ? 'selected' : ''}>后续 (${m.laterCount})</option>
      <option value="none" ${ui.due === 'none' ? 'selected' : ''}>无截止日 (${m.noDueCount})</option>
      <option value="scheduled" ${ui.due === 'scheduled' ? 'selected' : ''}>含计划日 ⏳</option>
    `;

    el.dueFilter.disabled = ['agent', 'explore', 'conflicts', 'done'].includes(ui.tab);
    el.searchBoxWrap.classList.toggle('open', ui.searchOpen);
    el.btnSearchToggle.classList.toggle('active', ui.searchOpen || Boolean(ui.search.trim()));

    const activeParts = [];
    if (ui.ownerSubFilter === 'unassigned') activeParts.push('归属：待指派');
    if (ui.quickFilter) {
      const qMap = { overdue: '逾期', today: '今日', blocked: '阻塞', held: '挂起' };
      activeParts.push(`聚焦：${qMap[ui.quickFilter]}`);
    }
    if (ui.project !== 'all') activeParts.push(`项目：${ui.project}`);
    if (ui.due !== 'all') activeParts.push('期限筛选中');
    if (ui.search.trim()) activeParts.push(`搜索：“${ui.search.trim()}”`);

    el.activeFiltersBar.classList.toggle('show', activeParts.length > 0);
    el.activeFiltersText.textContent = activeParts.join(' · ');
  }

  function renderBanners() {
    if (!ui.data) {
      el.bannerSlot.innerHTML = ui.loadError
        ? `<div class="banner-stack"><div class="context-banner danger"><span>本地服务连接失败：${esc(ui.loadError)}（不回退占位数据）</span></div></div>`
        : '';
      return;
    }

    const banners = [];
    const s = ui.data.sources;
    const m = ui.data.metrics;
    const idInfo = ui.data.identity;

    if (idInfo && idInfo.currentMode === 'node' && idInfo.bundleInstalled && ui.tab === 'all') {
      if (idInfo.canSwitchToApp) {
        banners.push({
          cls: 'ok',
          text: '「个人工作看板」已获提醒权限，可平滑切换后台自启身份（切换后不再显示 node）：',
          actionsHtml: `<div class="banner-actions">
            <button class="action-btn primary" data-switch-app-identity="1" ${ui.appSwitching ? 'disabled' : ''}>${
              ui.appSwitching ? '正在平滑切换…' : '切换后台自启为「个人工作看板」'
            }</button>
          </div>`
        });
      } else {
        banners.push({
          cls: 'warn',
          text: `后台暂以 node 过渡运行以保持提醒读取可用；「个人工作看板」尚未获 macOS 提醒授权（状态码 ${idInfo.appAuthStatus ?? '未知'}）。点下方按钮将触发原生弹窗：`,
          actionsHtml: `<div class="banner-actions">
            <button class="action-btn primary" data-auth-app-identity="1" ${ui.appAuthRequesting ? 'disabled' : ''}>${
              ui.appAuthRequesting ? '等待「个人工作看板」授权弹窗…' : '授权「个人工作看板」提醒权限'
            }</button>
            <button class="action-btn" data-open-reminders-settings="1">系统设置·提醒事项 ↗</button>
          </div>`
        });
      }
    }

    if (s.obsidian.state !== 'ok') {
      banners.push({ cls: 'danger', text: `Obsidian 主任务库【${s.obsidian.label}】：${s.obsidian.message}` });
    }
    if (s.reminders.state !== 'ok') {
      banners.push({
        cls: s.reminders.state === 'permission_denied' ? 'danger' : 'warn',
        text: `Mac 提醒【${s.reminders.label}】：${s.reminders.message}（去重/冲突暂缺真实核对，不冒充 0）`,
        actionsHtml: s.reminders.state === 'permission_denied' ? renderRemindersAuthButtons(s.reminders) : ''
      });
    }
    if (s.orcaMac.state !== 'ok') {
      banners.push({ cls: 'warn', text: `Orca 本机【${s.orcaMac.label}】：${s.orcaMac.message}` });
    }
    if (s.orcaMini.state !== 'ok' && (ui.tab === 'agent' || ui.tab === 'all')) {
      banners.push({ cls: 'warn', text: `Mac Mini【${s.orcaMini.label}】：${s.orcaMini.message}` });
    }

    if (ui.tab === 'agent') {
      banners.push({
        cls: 'agent',
        text: `跨会话智能体视图（Mac + Mini）：活跃 ${m.agentActiveCount} · 共 ${m.agentTotalCount} 条；关联到主任务的记录不重复计入顶部未完成数。`,
        actionsHtml: ui.data.macHomeTarget?.available
          ? '<div class="banner-actions"><button class="action-btn primary" data-open-mac-home="1">定位 Mac 助手 Home ↗</button></div>'
          : ''
      });
    } else if (ui.tab === 'explore') {
      banners.push({
        cls: 'explore',
        text: `探索研究分区（${m.exploreCount} 项）：方向待收敛，不设截止日、不对外催办、不计入未完成待办，仅按复盘日提醒本人。`
      });
    } else if (ui.tab === 'conflicts') {
      banners.push({
        cls: m.conflictCount ? 'warn' : 'ok',
        text:
          m.conflictCount === null
            ? '提醒事项源不可用，无法执行双端去重与冲突比对。'
            : `双端冲突 ${m.conflictCount}（含推荐 ${m.recommendedConflictCount}）· Mac 独有 ${m.macOnlyCount} · 仅 Obsidian ${m.obsidianOnlyCount}。所有变更均需预览确认后写入，支持安全撤销。`
      });
    } else if (ui.tab === 'decision') {
      banners.push({
        cls: 'warn',
        text: `待决策聚合（${m.decisionCount}）：汇总任务页待确认/待指派、高危冲突与 Orca Needs you 项，均来自真实记录依据。`
      });
    } else if (ui.tab === 'done') {
      banners.push({
        cls: 'ok',
        text: `今日（${m.todayYmd}）完成：任务页 ${m.doneTodayCount} 项 · 智能体 ${m.doneTodayAgentCount} 项；下方附近期已完成归档。`
      });
    }

    el.bannerSlot.innerHTML = banners.length
      ? `<div class="banner-stack">${banners
          .map((b) => `<div class="context-banner ${b.cls}"><span>${esc(b.text)}</span>${b.actionsHtml || ''}</div>`)
          .join('')}</div>`
      : '';
  }

  function cardSeverity(t) {
    if (t.done) return 'sev-ok';
    if (t.isHeld) return 'sev-held';
    if (t.conflicts?.some((c) => !c.ignored) || t.blocked || t.dueBucket === 'overdue') return 'sev-danger';
    if (t.waitingDecision || t.dueBucket === 'today' || t.ownerType === 'unassigned') return 'sev-warn';
    if (t.linkedAgents?.length) return 'sev-agent';
    return '';
  }

  function renderDispatchTopStrip(ds) {
    if (!ds) return '';
    const le = ds.linkedExecution;
    const itemRef = le?.itemNumber ? `#${le.itemNumber} ` : '';
    if (ds.state === 'linked_running') {
      return `<div class="dispatch-strip is-running">
        <span class="dispatch-strip-left"><span class="dot dot-agent"></span><span>运行中 · ${esc(itemRef)}${esc(le?.title || '已关联执行')}</span></span>
        <span class="agent-strip-time">${esc(ds.latestSentLabel || le?.updatedAt || '已关联')}</span>
      </div>`;
    }
    if (ds.state === 'linked_blocked') {
      return `<div class="dispatch-strip is-blocked">
        <span class="dispatch-strip-left"><span class="dot dot-danger"></span><span>阻塞/待决策 · ${esc(itemRef)}${esc(le?.title || '已关联执行')}</span></span>
        <span class="agent-strip-time">${esc(ds.latestSentLabel || le?.updatedAt || '需处理')}</span>
      </div>`;
    }
    if (ds.state === 'linked_ended_no_receipt') {
      return `<div class="dispatch-strip is-no-receipt">
        <span class="dispatch-strip-left"><span class="dot dot-danger"></span><span>执行结束无回执 · ${esc(itemRef)}${esc(le?.title || '')}</span></span>
        <span class="agent-strip-time">先查成品</span>
      </div>`;
    }
    if (ds.state === 'linked_accepted') {
      return `<div class="dispatch-strip is-accepted-exec">
        <span class="dispatch-strip-left"><span class="dot dot-ok"></span><span>已验收(业务未完) · ${esc(itemRef)}${esc(le?.title || '')}</span></span>
        <span class="agent-strip-time">${esc(le?.updatedAt || ds.latestSentLabel || '')}</span>
      </div>`;
    }
    if (ds.state === 'linked_delivered') {
      const artCnt = le?.delivery?.artifacts?.length || 0;
      return `<div class="dispatch-strip is-delivered-exec">
        <span class="dispatch-strip-left"><span class="dot dot-ok"></span><span>已交付(业务未完) · ${esc(itemRef)}${esc(le?.title || '')}</span></span>
        <span class="agent-strip-time">${artCnt ? `成品 ${artCnt}` : esc(le?.updatedAt || ds.latestSentLabel || '待验收')}</span>
      </div>`;
    }
    if (ds.state === 'linked_finished') {
      return `<div class="dispatch-strip is-finished">
        <span class="dispatch-strip-left"><span class="dot dot-offline"></span><span>执行结束(回执未知·业务未完) · ${esc(itemRef)}${esc(le?.title || '')}</span></span>
        <span class="agent-strip-time">${esc(ds.latestSentLabel || le?.updatedAt || '')}</span>
      </div>`;
    }
    if (ds.state === 'unknown_receipt') {
      return `<div class="dispatch-strip is-unknown">
        <span class="dispatch-strip-left"><span class="dot dot-danger"></span><span>送达未知 · 请先定位 Home 核对</span></span>
        <span class="agent-strip-time">${esc(ds.latestSentLabel || '待核对')}</span>
      </div>`;
    }
    if (ds.state === 'delivered_to_bot') {
      return `<div class="dispatch-strip is-delivered">
        <span class="dispatch-strip-left"><span class="dot dot-warn"></span><span>${ds.sentToday ? '今日已发送主 Bot' : '历史已发送主 Bot'} · 未关联执行</span></span>
        <span class="agent-strip-time">${esc(ds.latestDeliveredLabel || ds.latestSentLabel || '')}</span>
      </div>`;
    }
    if (ds.state === 'unknown_history' && !ds.orcaReadable) {
      return `<div class="dispatch-strip">
        <span class="dispatch-strip-left"><span class="dot dot-offline"></span><span>无本机回执 · Orca 离线（状态未知）</span></span>
        <span class="agent-strip-time">未知</span>
      </div>`;
    }
    if (ds.state === 'todo_completed' && (ds.latestDeliveredLabel || le)) {
      return `<div class="dispatch-strip is-accepted-exec">
        <span class="dispatch-strip-left"><span class="dot dot-ok"></span><span>业务任务已完成${le?.itemNumber ? ` · 关联 Item #${le.itemNumber}` : ' · 曾发主 Bot'}</span></span>
        <span class="agent-strip-time">${esc(ds.latestDeliveredLabel || le?.updatedAt || '')}</span>
      </div>`;
    }
    return '';
  }

  function renderDeliveryEvidenceBlock(dlv, { isTodoDone = false, showHeader = true } = {}) {
    if (!dlv) return '';
    const artifacts = dlv.artifacts || [];
    const artHtml = artifacts.length
      ? `<div class="artifact-chips">${artifacts
          .slice(0, 6)
          .map((a) => `<span class="artifact-chip" title="${esc(a.value)}">${esc(a.label)}</span>`)
          .join('')}${artifacts.length > 6 ? `<span class="artifact-chip">+${artifacts.length - 6} 项</span>` : ''}</div>`
      : '<div class="delivery-kv-val is-unknown">未知（未传 --files-modified / --report-path 或成品链接）</div>';

    const consCls =
      dlv.buildRuntimeConsistent === 'consistent'
        ? 'is-ok'
        : dlv.buildRuntimeConsistent === 'inconsistent'
          ? 'is-danger'
          : 'is-unknown';
    const revCls =
      dlv.independentReview === 'passed'
        ? 'is-ok'
        : dlv.independentReview === 'failed'
          ? 'is-danger'
          : dlv.independentReview === 'not_run'
            ? 'is-warn'
            : 'is-unknown';
    const accCls = dlv.acceptanceState === 'accepted' ? 'is-ok' : 'is-unknown';

    const recoveryHtml = dlv.endedWithoutReceipt
      ? `<div class="recovery-guide-box">
          <strong>执行结束无回执：</strong>${esc(dlv.noReceiptReason || '执行会话已退出但缺少正式回执')}。请先点「定位工作区 ↗」核查现有成品与改动，再决定续接原会话或带交接重派。
        </div>`
      : '';

    const rawReportHtml =
      dlv.hasReceipt && (dlv.subject || dlv.bodyPreview)
        ? `<div class="receipt-preview-box">
            <strong>正式回执摘要${dlv.receiptMessageId ? `（${esc(dlv.receiptMessageId)}）` : ''}：</strong>${esc(dlv.subject || '')}${dlv.bodyPreview ? ` — ${esc(dlv.bodyPreview)}` : ''}
          </div>`
        : '';

    return `
      ${recoveryHtml}
      <div class="delivery-kv-grid">
        <div class="delivery-kv-cell">
          <div class="delivery-kv-label">正式验收状态</div>
          <div class="delivery-kv-val ${accCls}">${esc(dlv.acceptanceLabel || '未知')}</div>
        </div>
        <div class="delivery-kv-cell">
          <div class="delivery-kv-label">底层业务待办</div>
          <div class="delivery-kv-val ${isTodoDone ? 'is-ok' : 'is-warn'}">${isTodoDone ? '业务已完成（Obsidian）' : '业务未完（交付不自动勾）'}</div>
        </div>
        <div class="delivery-kv-cell">
          <div class="delivery-kv-label">构建 / 实跑一致</div>
          <div class="delivery-kv-val ${consCls}">${esc(dlv.buildRuntimeConsistentLabel || '未知')}</div>
        </div>
        <div class="delivery-kv-cell">
          <div class="delivery-kv-label">独立复验</div>
          <div class="delivery-kv-val ${revCls}">${esc(dlv.independentReviewLabel || '未知')}</div>
        </div>
      </div>
      <div class="delivery-kv-cell mt-sm">
        <div class="delivery-kv-label">${showHeader ? `结构化成品（${artifacts.length}）` : '成品'}</div>
        ${artHtml}
      </div>
      <div class="delivery-kv-grid">
        <div class="delivery-kv-cell">
          <div class="delivery-kv-label">结构化验证</div>
          <div class="delivery-kv-val ${dlv.verification ? '' : 'is-unknown'}">${esc(dlv.verification || '未知（接口无结构化字段）')}</div>
        </div>
        <div class="delivery-kv-cell">
          <div class="delivery-kv-label">结构化剩余项</div>
          <div class="delivery-kv-val ${dlv.remaining ? '' : 'is-unknown'}">${esc(dlv.remaining || '未知（未填受控剩余项）')}</div>
        </div>
      </div>
      ${rawReportHtml}
    `;
  }

  function renderDispatchDetailBox(t) {
    const ds = t.dispatchSummary;
    if (!ds) return '';
    const ld = ds.latestDispatch;
    const le = ds.linkedExecution;
    const cands = ds.candidateExecutions || [];

    const boxCls =
      ds.state === 'unknown_receipt' || ds.state === 'linked_blocked' || ds.state === 'linked_ended_no_receipt'
        ? 'is-danger'
        : ds.state === 'linked_running'
          ? 'is-agent'
          : ds.state === 'delivered_to_bot'
            ? 'is-warn'
            : '';

    let receiptSummary = '';
    if (ld && ld.status === 'delivered') {
      const reqShort = ld.requestId ? ` · 回执 ${ld.requestId.slice(0, 12)}…` : '';
      const corrShort = ld.correlationId ? ` · 关联号 ${ld.correlationId}` : '';
      const recTag = ld.recoveredFromOps ? '（从历史回执恢复）' : '';
      receiptSummary = `最近发送（北京时间）：<strong>${esc(ld.sentTimeShanghai || ld.sentLabel || '')}</strong>${ds.todaySentCount > 1 ? `（今日共 ${ds.todaySentCount} 次）` : ''}${esc(corrShort)}${esc(reqShort)}${esc(recTag)}`;
    } else if (ld && (ld.status === 'unknown_receipt' || ld.status === 'pending')) {
      receiptSummary = `<strong>送达结果未知</strong>（${esc(ld.sentTimeShanghai || '')}${ld.correlationId ? ` · ${esc(ld.correlationId)}` : ''}）：${esc(ld.error || '请求超时或中断，消息可能已到 Home Chat')}。请先定位 Home 核对，切勿静默重发。`;
    } else {
      receiptSummary = ds.orcaReadable
        ? '本机派发台账无记录（旧历史或 Home 直接派发的任务不计为失败，状态以可核证据为准）。'
        : '本机无派发回执且 Orca 当前离线，是否已派发状态未知。';
    }

    const chainParts = [];
    if (le?.correlationId) chainParts.push(`关联号 ${le.correlationId}`);
    if (le?.itemNumber) chainParts.push(`Item #${le.itemNumber}`);
    if (le?.dispatchId) chainParts.push(`派发 ${le.dispatchId}`);
    if (le?.executionSessionId) chainParts.push(`会话 ${le.executionSessionId.slice(0, 8)}…`);
    const chainHtml =
      le && chainParts.length
        ? `<div class="delivery-chain-line mt-sm">贯通链路：${esc(chainParts.join(' → '))}${le.canLocateWorktree ? '（按钮仅激活工作区，不含单会话直达）' : ''}</div>`
        : '';

    const linkedHtml = le
      ? `<div class="related-session-row mt-sm">
          <div class="candidate-info">
            <div class="candidate-title" title="${esc(le.title)}">${esc(le.nodeLabel || 'Mac 助手')}${le.itemNumber ? ` · Item #${le.itemNumber}` : ''} · ${esc(le.title)}</div>
            <div class="candidate-sub">${esc(le.statusLabel)} · ${esc(le.matchLabel)} · 更新 ${esc(le.updatedAt)}</div>
          </div>
          <div class="candidate-btns">
            ${
              le.canLocateWorktree
                ? `<button class="action-btn primary" data-open-execution-task="${esc(t.id)}" data-locate-mode="worktree" title="仅激活所在工作区，Orca CLI 不支持直达单会话">定位工作区 ↗</button>`
                : le.canLocateExecution
                  ? `<button class="action-btn primary" data-open-execution-task="${esc(t.id)}" data-locate-mode="chat">定位 Bot 会话 ↗</button>`
                  : ''
            }
            ${le.isExplicit ? `<button class="action-btn" data-unlink-execution="${esc(t.id)}">解绑</button>` : ''}
          </div>
        </div>
        ${chainHtml}
        ${le.delivery ? renderDeliveryEvidenceBlock(le.delivery, { isTodoDone: Boolean(t.done) }) : ''}`
      : `<div class="dispatch-meta-line mt-sm">执行关联：<strong>未关联可靠执行</strong>${cands.length ? '（下方为标题近似候选，需人工确认后绑定）' : ''}</div>`;

    const candsHtml =
      !le && cands.length
        ? `<div class="related-sessions-list mt-sm">
            ${cands
              .map(
                (c) => `<div class="candidate-row">
                  <div class="candidate-info">
                    <div class="candidate-title" title="${esc(c.title)}">${esc(c.locationLabel)} · ${esc(c.title)}</div>
                    <div class="candidate-sub">${esc(c.statusLabel)} · ${esc(c.matchBasis)}</div>
                  </div>
                  <div class="candidate-btns">
                    <button class="action-btn" data-open-execution-kind="${esc(c.targetKind)}" data-open-execution-id="${esc(c.targetId)}">${
                      c.targetKind === 'worktree_chat' || c.worktreeId ? '开工作区 ↗' : '开会话 ↗'
                    }</button>
                    <button class="action-btn primary" data-link-execution-task="${esc(t.id)}" data-link-execution-kind="${esc(c.targetKind)}" data-link-execution-id="${esc(c.targetId)}">关联</button>
                  </div>
                </div>`
              )
              .join('')}
          </div>`
        : '';

    return `<div class="detail-box ${boxCls}">
      <div class="detail-box-head">
        <span>派发、交付与验收证据</span>
        <span>${esc(ds.stateLabel)}</span>
      </div>
      <div class="dispatch-meta-line">${receiptSummary}</div>
      ${linkedHtml}
      ${candsHtml}
    </div>`;
  }

  function renderTaskDispatchStatus(taskId) {
    const d = ui.taskDispatches.get(taskId);
    if (!d) return '';
    if (d.status === 'sending') {
      return '<div class="async-status-bar is-running"><span>⏳ 正在校验并发送给 Mac 助手 Home…</span></div>';
    }
    if (d.status === 'succeeded') {
      const rid = d.receipt?.requestId || d.receipt?.cliId || 'accepted';
      return `<div class="async-status-bar is-ok">
        <span>✓ 已送达 Mac 助手 Home${d.correlationId ? ` · ${esc(d.correlationId)}` : ''} · 回执 ${esc(String(rid).slice(0, 12))}</span>
        <span class="nowrap">${esc(fmtTimeShort(d.updatedAt))}</span>
      </div>
      <div class="card-actions">
        <button class="action-btn" data-open-mac-home="1">定位 Home ↗</button>
        <button class="action-btn" data-dismiss-dispatch="${esc(taskId)}">收起回执</button>
      </div>`;
    }
    if (d.status === 'unknown_receipt') {
      return `<div class="async-status-bar is-fail">
        <span>⚠ 送达未知（切勿静默重发）：${esc(d.error || '超时或连接中断')}</span>
      </div>
      <div class="card-actions">
        <button class="action-btn primary" data-open-mac-home="1">先定位 Home 核对 ↗</button>
        <button class="action-btn" data-copy-dispatch-draft="${esc(taskId)}">复制草稿</button>
        <button class="action-btn" data-dismiss-dispatch="${esc(taskId)}">收起</button>
      </div>`;
    }
    return `<div class="async-status-bar is-fail">
      <span>⚠ 未送达：${esc(d.error || '发送失败')}</span>
    </div>
    <div class="card-actions">
      <button class="action-btn primary" data-retry-dispatch="${esc(taskId)}">重试发送</button>
      <button class="action-btn" data-copy-dispatch-draft="${esc(taskId)}">复制草稿</button>
      <button class="action-btn" data-dismiss-dispatch="${esc(taskId)}">收起</button>
    </div>`;
  }

  const copyTitleButton = `
    <button type="button" class="icon-btn copy-title" data-copy-title aria-label="复制任务名称" title="复制任务名称">
      <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
        <rect x="8" y="8" width="13" height="13" rx="2"/>
        <path d="M15 5V4a1 1 0 0 0-1-1H5a2 2 0 0 0-2 2v9a1 1 0 0 0 1 1h1"/>
      </svg>
    </button>`;

  async function copyTaskTitle(button) {
    const title = button.closest('.task-card').querySelector('.card-summary .card-title');
    if (!title?.textContent.trim()) return showToast('没有可复制的任务名称');
    try {
      await navigator.clipboard.writeText(title.textContent);
      showToast('已复制任务名称');
    } catch {
      const selection = window.getSelection();
      if (selection && title.isConnected) selection.selectAllChildren(title);
      showToast('复制失败，请手动复制任务名称');
    }
  }

  const glanceDrafts = new Map();
  let glanceQueue = Promise.resolve();
  let glanceRevision = 0;
  const glanceFocused = () => document.activeElement?.matches('[data-glance]');
  const glanceValue = (task, field) =>
    (field === 'setWaitingFor' ? task.explicitWaitingFor : task.explicitNextAfterCondition) || '';

  function glanceField(t, field, label, summary) {
    if (t.done || t.kind !== 'todo' || !t.blockHash || !ui.writeCapabilities?.supportsControlledUpdate ||
        !ui.writeCapabilities.supportedFields?.includes(field)) {
      return `<span class="glance-v ${summary ? '' : 'is-unrecorded'}">${esc(summary || '未记录')}</span>`;
    }
    const key = t.id + ':' + field;
    const draft = glanceDrafts.get(key);
    const value = glanceValue(t, field);
    const hint = !value && summary ? '参考：' + summary : '点击填写';
    return `<div class="glance-edit"><textarea rows="1" data-glance="${field}" data-base="${esc(value)}"
      aria-label="${label}" placeholder="${esc(hint)}" title="失焦或回车保存，Esc 取消">${esc(draft?.value ?? value)}</textarea>
      <small role="status">${draft?.error ? esc(draft.error) + ' · 当前值：' + esc(value || '空') + ' · 回车重试，Esc 放弃' : draft ? '保存中…' : ''}</small></div>`;
  }

  function editInfo(input) {
    const id = input.closest('[data-card-id]').dataset.cardId;
    const field = input.dataset.glance;
    return { id, field, key: id + ':' + field };
  }

  el.taskList.addEventListener('keydown', e => {
    const input = e.target;
    if (!input.matches('[data-glance]') || e.isComposing || e.keyCode === 229) return;
    if (e.key !== 'Escape' && e.key !== 'Enter') return;
    e.preventDefault();
    const { key } = editInfo(input);
    if (e.key === 'Escape') {
      if (glanceDrafts.get(key)?.error) glanceDrafts.delete(key);
      input.dataset.cancel = '1';
    } else input.dataset.retry = '1';
    input.blur();
  });

  el.taskList.addEventListener('focusout', e => {
    const input = e.target;
    if (!input.matches('[data-glance]')) return;
    const { id, field, key } = editInfo(input);
    const old = glanceDrafts.get(key);
    const value = input.value.replace(/[\u0000-\u001f\u007f\s]+/g, ' ').trim();
    const redraw = () => {
      if (!glanceFocused()) preserveScroll(() => render());
    };
    const cancel = input.dataset.cancel;
    const retry = input.dataset.retry;
    delete input.dataset.cancel;
    delete input.dataset.retry;
    if (cancel || (old?.error && !retry) ||
        (value === (old?.value ?? input.dataset.base) && !old?.error)) {
      if (old?.error) old.value = value;
      input.value = old?.value ?? input.dataset.base;
      if (cancel || old?.error || input.nextElementSibling.textContent) setTimeout(redraw, 150);
      return;
    }
    const draft = { value };
    glanceDrafts.set(key, draft);
    input.nextElementSibling.textContent = '保存中…';
    const base = old && !old.error ? old.value : input.dataset.base;
    glanceRevision++;
    glanceQueue = glanceQueue.then(async () => {
      try {
        const max = field === 'setWaitingFor' ? 200 : 240;
        if (value.length > max) throw new Error('最多 ' + max + ' 字，请缩短');
        if (/\[\[|\]\(/.test(value)) throw new Error('请填写纯文本或直接粘贴网址');
        const task = findTaskById(id);
        if (!task?.blockHash || task.done || glanceValue(task, field) !== base)
          throw new Error('任务已变化，请核对');
        const { ok, json } = await apiPost('/api/tasks/update', {
          taskId: id, expectedBlockHash: task.blockHash, expectedFileHash: task.fileHash,
          patch: { [field]: value }
        }, { needToken: true });
        if (json.boardData) applyFreshBoardData(json.boardData);
        if (!ok) throw new Error(json.error || json.message || '保存失败');
        const fresh = findTaskById(id);
        if (!json.boardData || !fresh || glanceValue(fresh, field) !== value)
          throw new Error('未确认写回，请刷新核对');
        if (glanceDrafts.get(key) === draft) glanceDrafts.delete(key);
        input.dataset.base = value;
        showToast('已保存到任务页');
      } catch (err) {
        draft.error = err.message || '保存失败';
        showToast('未确认保存，已保留草稿');
      } finally {
        glanceRevision++;
        if (input.isConnected && (!glanceDrafts.has(key) || glanceDrafts.get(key) === draft))
          input.nextElementSibling.textContent = draft.error || '已保存';
        redraw();
      }
    });
  });

  window.addEventListener('beforeunload', e => {
    if (glanceDrafts.size || (glanceFocused() && document.activeElement.value !== document.activeElement.dataset.base)) {
      e.preventDefault();
      e.returnValue = '';
    }
  });

  function renderObsidianTaskCard(t, { showCreateMacBtn = false } = {}) {
    const isExpanded = ui.expandedIds.has(t.id);
    const dispatchSt = ui.taskDispatches.get(t.id);
    const sendingToHome = dispatchSt?.status === 'sending';
    const statusInFlight = ui.taskStatusInFlight.get(t.id);
    const statusBusy = Boolean(statusInFlight);
    const statusFail = !statusBusy && ui.settledTaskStatus.get(t.id)?.status === 'failed' ? ui.settledTaskStatus.get(t.id) : null;
    const sev = cardSeverity(t);
    const activeConfs = (t.conflicts || []).filter((c) => !c.ignored);

    const badges = [];
    if (t.isHeld) badges.push('<span class="micro-badge offline">挂起</span>');
    if (activeConfs.length) badges.push(`<span class="micro-badge danger">冲突 ${activeConfs.length}</span>`);
    if (t.blocked) badges.push('<span class="micro-badge danger">阻塞</span>');
    if (t.waitingDecision) badges.push('<span class="micro-badge warn">待决策</span>');
    if (t.scheduledDate && t.scheduledDate !== t.dueDate) {
      badges.push(`<span class="micro-badge neutral">计划 ${t.scheduledDate.slice(5)}</span>`);
    }
    if (t.dedupState === 'deduped' && badges.length < 2) {
      badges.push('<span class="micro-badge neutral">已去重</span>');
    } else if (t.dedupState === 'obsidian_only' && !t.done && badges.length < 2) {
      badges.push('<span class="micro-badge neutral">仅Obsidian</span>');
    }

    const linkedAgentStrip = renderDispatchTopStrip(t.dispatchSummary);

    const dateLines = [];
    if (t.dueDate) dateLines.push(`Obsidian 截止：📅 ${t.dueDate}`);
    if (t.scheduledDate) dateLines.push(`Obsidian 计划：⏳ ${t.scheduledDate}`);
    if (t.doneDate) dateLines.push(`完成日期：✅ ${t.doneDate}`);
    if (t.linkedReminder) {
      dateLines.push(`Mac 提醒截止：${t.linkedReminder.dueDisplay || '未设置'}`);
      if (t.linkedReminder.hasSeparateRemindTime) {
        dateLines.push(`Mac 提醒闹钟：${t.linkedReminder.remindDisplay}`);
      }
    }
    if (!dateLines.length) dateLines.push('未设置截止日或提醒日');

    const conflictBoxes = activeConfs
      .map(
        (c) => `
      <div class="detail-box is-danger">
        <div class="detail-box-head"><span>双端冲突 · ${esc(c.fieldLabel)}</span><span>${c.recommendedAction ? '有推荐' : '需人工选择'}</span></div>
        <div class="detail-box-body">${esc(c.summary)}</div>
        <div class="conflict-compare">
          <div class="conflict-side"><div class="conflict-side-label">Obsidian</div><div class="conflict-side-val">${esc(c.obsidianValue)}</div></div>
          <div class="conflict-side"><div class="conflict-side-label">Mac 提醒</div><div class="conflict-side-val">${esc(c.reminderValue)}</div></div>
        </div>
      </div>`
      )
      .join('');

    const holdBox = t.isHeld
      ? `<div class="detail-box is-held">
          <div class="detail-box-head"><span>挂起依据（不再催办）</span></div>
          <div class="detail-box-body">${esc(t.holdReasons.join('；') || '用户已确认继续挂起')}</div>
        </div>`
      : '';

    const blockBox = t.blockedReason
      ? `<div class="detail-box is-danger">
          <div class="detail-box-head"><span>阻塞/风险线索</span></div>
          <div class="detail-box-body">${esc(t.blockedReason)}</div>
        </div>`
      : '';

    const decisionBox =
      t.waitingDecision && t.decisionReasons?.length
        ? `<div class="detail-box is-warn">
            <div class="detail-box-head"><span>待确认/拍板依据</span></div>
            <div class="detail-box-body">${esc(t.decisionReasons.join('；'))}</div>
          </div>`
        : '';

    const linkState = t.reminderLinkState || (t.linkedReminder ? 'unique' : 'none');
    let dedupLine = '';
    if (linkState === 'ambiguous') {
      dedupLine = `<div class="detail-box is-warn">
        <div class="detail-box-head"><span>Mac 提醒关联存在歧义</span><span>未自动同步</span></div>
        <div class="detail-box-body">检测到多条候选或重复提醒；标记完成/重开仅更新 Obsidian 任务页，不会静默覆盖 Mac 提醒，请到冲突页核对。</div>
      </div>`;
    } else if (linkState === 'unique' && t.linkedReminder && !activeConfs.length) {
      dedupLine = `<div class="dedup-note">
        <span>已与 Mac 提醒「${esc(t.linkedReminder.shortTitle || t.linkedReminder.name)}」唯一去重（状态同步两端）</span>
        <span class="nowrap">${esc(t.linkedReminder.modifiedAt ? t.linkedReminder.modifiedAt.slice(5) : '')}</span>
      </div>`;
    } else if (linkState === 'none') {
      dedupLine = '<div class="dedup-note"><span>无关联 Mac 提醒（标记完成/重开仅更新任务页，不自动新建提醒）</span></div>';
    } else if (linkState === 'permission_denied') {
      dedupLine = '<div class="dedup-note"><span>Mac 提醒无权限（标记完成/重开仅更新任务页，授权后可同步）</span></div>';
    } else if (linkState === 'unavailable') {
      dedupLine = '<div class="dedup-note"><span>Mac 提醒暂不可用（标记完成/重开仅更新任务页）</span></div>';
    }

    const evidenceHtml =
      t.progressEvidence && t.progressEvidence.length
        ? `<ul class="evidence-list">${t.progressEvidence
            .slice(0, 3)
            .map(
              (ev) => `<li class="evidence-item"><span class="evidence-date">${esc(ev.label)}</span>${esc(ev.text)}</li>`
            )
            .join('')}</ul>`
        : `<div class="detail-box-body">${esc(t.latestProgress || '任务页暂无带日期进展记录')}</div>`;

    const actionState = t.actionState || (t.done ? 'done' : t.isHeld ? 'held' : t.ownerType === 'follow' ? 'follow' : 'active');
    const actionStateLabel =
      t.actionStateLabel || (t.done ? '已完成' : t.isHeld ? '挂起 · 不催办' : t.ownerType === 'follow' ? '跟进中' : '待推进');
    const glanceCls = t.isHeld
      ? 'is-paused'
      : actionState === 'blocked'
        ? 'is-blocked'
        : actionState === 'waiting_decision' || actionState === 'unassigned'
          ? 'is-warn'
          : actionState === 'active'
            ? 'is-active'
            : '';
    const actionSubHint = t.done
      ? '业务已完成'
      : t.isHeld
        ? '暂不行动'
        : actionState === 'waiting_decision'
          ? '待你拍板'
          : actionState === 'blocked'
            ? '有阻塞'
            : '可推进/跟进';
    const nextRowLabel = t.isHeld || t.waitingFor ? '条件后' : '下一步';
    const hasDraft = Boolean(!t.done && getCloseoutDraft(t.sourceKey));
    const closeoutHighlightHtml = t.done
      ? t.latestCloseout
        ? `<div class="closeout-evidence-box" data-closeout-highlight="1">
            <div class="closeout-evidence-head">
              ${t.latestCloseout.sourceLabel ? `<span class="closeout-source-tag">${esc(t.latestCloseout.sourceLabel)}</span>` : ''}
              <span>${esc(t.latestCloseout.kindLabel || '关单记录')}${t.latestCloseout.context ? ` · ${esc(t.latestCloseout.context)}` : ''}</span>
              <span>记录 ${esc(t.latestCloseout.recordedAt)}</span>
              ${t.latestCloseout.actualDoneDate ? `<span>实际完成 ${esc(t.latestCloseout.actualDoneDate)}</span>` : ''}
            </div>
            <div>${esc(t.latestCloseout.text || t.latestCloseout.rawText)}</div>
          </div>`
        : '<div class="closeout-evidence-box is-empty" data-closeout-empty="1">未补录关单依据（展开可点「补录说明」事后追补）</div>'
      : '';

    return `
      <article class="task-card ${sev} ${isExpanded ? 'expanded' : ''} ${t.done ? 'is-done' : ''} ${statusBusy ? 'is-applying' : ''}" data-card-id="${esc(t.id)}">
        <div class="card-head-with-check">
          <div class="task-tools">
            <button
              class="task-check-btn ${t.done ? 'is-done' : ''} ${statusBusy ? 'is-busy' : ''}"
              data-task-toggle-done="${esc(t.id)}"
              data-target-done="${t.done ? '0' : '1'}"
              ${statusBusy ? 'disabled' : ''}
              aria-label="${t.done ? '重新打开任务' : '标记任务完成'}"
              title="${t.done ? '重新打开（保留原处理人与到期日）' : '点击打开关单补录（按住 Shift 直接完成）'}"
            >${statusBusy ? '…' : t.done ? '✓' : ''}</button>
            ${copyTitleButton}
          </div>
          <div class="card-summary card-summary-flex"><button class="glance-heading" data-toggle-card="${esc(t.id)}" aria-expanded="${isExpanded}">
            ${linkedAgentStrip}
            <div class="card-row-1">
              <div class="card-title">${esc(t.title)}</div>
              <div class="card-right-badges">
                <span class="due-tag ${esc(t.dueBucket)}">${esc(t.dueLabel)}</span>
                <svg class="chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"></polyline></svg>
              </div>
            </div>
            <div class="card-row-2">
              <span class="meta-owner ${t.ownerType === 'unassigned' ? 'unassigned' : ''}">${esc(t.ownerType === 'follow' ? `跟进·${t.ownerDisplay}` : t.ownerDisplay)}</span>
              <span class="meta-sep">·</span>
              <span>${esc(t.project)}</span>
              ${hasDraft ? '<span class="micro-badge draft" data-draft-badge="1">有草稿</span>' : ''}
              ${t.dueDate && t.isHeld ? '<span class="micro-badge neutral">截止与恢复条件独立</span>' : ''}
              ${badges.join('')}
            </div>
            ${closeoutHighlightHtml}
          </button>
            <div class="card-glance ${glanceCls}">
              <div class="glance-row">
                <span class="glance-k">状态</span>
                <span class="glance-v is-single">
                  <span class="state-pill ${esc(actionState)}">${esc(actionStateLabel)}</span>
                  <span class="state-sub-note">${esc(actionSubHint)}</span>
                </span>
              </div>
              <div class="glance-row">
                <span class="glance-k">在等</span>
                ${glanceField(t, "setWaitingFor", "在等", t.waitingFor)}
              </div>
              <div class="glance-row">
                <span class="glance-k">${nextRowLabel}</span>
                ${glanceField(t, "setNextAfterCondition", nextRowLabel, t.nextAfterCondition)}
              </div>
            </div>
          </div>
        </div>
        ${
          statusInFlight
            ? `<div class="async-status-bar is-running task-status-inline"><span>⏳ ${esc(statusInFlight.label)}</span></div>`
            : statusFail
              ? `<div class="async-status-bar is-fail task-status-inline">
                  <span>⚠ ${esc(statusFail.error)}</span>
                  <button class="clear-filter-btn" data-dismiss-task-status="${esc(t.id)}">关闭</button>
                </div>`
              : ''
        }

        <div class="card-details">
          <div class="detail-grid">
            <div class="detail-cell"><div class="detail-label">当前处理人</div><div class="detail-val">${esc(t.ownerRaw || t.ownerDisplay)}</div></div>
            <div class="detail-cell"><div class="detail-label">更新时间</div><div class="detail-val">${esc(t.updatedAt)}</div></div>
            <div class="detail-cell"><div class="detail-label">来源文件</div><div class="detail-val">${esc(t.project)} · ${esc(t.file)}:${t.lineNumber}</div></div>
            <div class="detail-cell"><div class="detail-label">截止与提醒日期</div><div class="detail-val">${dateLines.map(esc).join('<br />')}</div></div>
          </div>
          ${conflictBoxes}
          ${decisionBox}
          ${holdBox}
          ${blockBox}
          ${dedupLine}
          <div class="detail-box">
            <div class="detail-box-head"><span>进度证据（事实记录，不猜百分比）</span><span>${t.progressEvidence?.length || 0} 条</span></div>
            ${evidenceHtml}
          </div>
          <div class="detail-box">
            <div class="detail-box-head"><span>下一步</span></div>
            <div class="detail-box-body"><strong>${esc(t.nextStep || '任务页未单独写明下一步，请结合上方最新进展判断')}</strong></div>
          </div>
          ${renderDispatchDetailBox(t)}
          ${renderTaskDispatchStatus(t.id)}
          ${
            !t.done
              ? '<div class="dedup-note" data-progress-readonly-hint="1"><span>如需更新进展、状态或恢复条件，请点下方「Obsidian 定位 ↗」在原任务页维护（看板内进展直写已安全停用，看板将自动同步只读摘要）。</span></div>'
              : ''
          }
          <div class="card-actions">
            ${
              !t.done
                ? `<button class="action-btn is-ok-btn" data-task-toggle-done="${esc(t.id)}" data-target-done="1" ${statusBusy ? 'disabled' : ''} title="确定性双端写前校验并标记完成">${
                    statusBusy ? '更新中…' : '标记完成'
                  }</button>
                  ${
                    t.dispatchSummary?.recommendedPrimaryAction === 'locate_execution' && t.dispatchSummary?.linkedExecution?.canLocateExecution
                      ? `<button class="action-btn primary" data-open-execution-task="${esc(t.id)}" data-locate-mode="${
                          t.dispatchSummary.linkedExecution.canLocateWorktree ? 'worktree' : 'chat'
                        }">${
                          t.dispatchSummary.linkedExecution.canLocateWorktree ? '定位执行工作区 ↗' : '定位 Bot 会话 ↗'
                        }</button>
                         <button class="action-btn" data-send-mac-home="${esc(t.id)}" ${sendingToHome ? 'disabled' : ''}>${
                           sendingToHome ? '发送中…' : '再次发送…'
                         }</button>`
                      : t.dispatchSummary?.recommendedPrimaryAction === 'check_home'
                        ? `<button class="action-btn primary" data-open-mac-home="1">定位 Home 核对 ↗</button>
                           <button class="action-btn" data-send-mac-home="${esc(t.id)}" ${sendingToHome ? 'disabled' : ''}>${
                             sendingToHome ? '发送中…' : '再次发送…'
                           }</button>`
                        : `<button class="action-btn primary" data-send-mac-home="${esc(t.id)}" ${sendingToHome ? 'disabled' : ''} title="预览并确认后直接发送到本机 Mac 助手 Home Chat">${
                            sendingToHome ? '发送中…' : '发送给 Mac 助手 ▸'
                          }</button>`
                  }`
                : `<button class="action-btn is-ok-btn" data-open-backfill="${esc(t.id)}" ${statusBusy ? 'disabled' : ''} title="向原任务页追加完成说明（不改完成日期与提醒）">补录说明</button>
                  <button class="action-btn primary" data-task-toggle-done="${esc(t.id)}" data-target-done="0" ${statusBusy ? 'disabled' : ''} title="重新打开任务，保留原处理人、到期日与历史关单记录">${
                    statusBusy ? '重开中…' : '重新打开'
                  }</button>`
            }
            <button class="action-btn" data-open-obsidian="${esc(t.id)}" title="打开原任务文件并定位到第 ${t.lineNumber} 行">Obsidian 定位 ↗</button>
            ${
              t.dispatchSummary?.latestDispatch?.status === 'delivered' && t.dispatchSummary?.recommendedPrimaryAction !== 'check_home'
                ? '<button class="action-btn" data-open-mac-home="1">定位 Home ↗</button>'
                : ''
            }
            ${showCreateMacBtn ? `<button class="action-btn" data-create-mac-from-obs="${esc(t.id)}">补建 Mac 提醒</button>` : ''}
            ${t.linkedReminder ? `<button class="action-btn" data-open-reminder="${esc(t.linkedReminder.id)}">提醒 ↗</button>` : ''}
          </div>
        </div>
      </article>
    `;
  }

  function renderExploreCard(item) {
    const isExpanded = ui.expandedIds.has(item.id);
    const dispatchSt = ui.taskDispatches.get(item.id);
    const sendingToHome = dispatchSt?.status === 'sending';
    return `
      <article class="task-card sev-explore ${isExpanded ? 'expanded' : ''}" data-card-id="${esc(item.id)}">
        <div class="card-head-with-check">
          ${copyTitleButton}
          <button class="card-summary card-summary-flex" data-toggle-card="${esc(item.id)}" aria-expanded="${isExpanded}">
            ${renderDispatchTopStrip(item.dispatchSummary)}
            <div class="card-row-1">
              <div class="card-title">${esc(item.title)}</div>
              <div class="card-right-badges">
                <span class="due-tag explore">${item.nextReviewDate ? `复盘 ${item.nextReviewDate.slice(5)}` : '探索研究'}</span>
                <svg class="chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"></polyline></svg>
              </div>
            </div>
            <div class="card-row-2">
              <span class="meta-owner">${esc(item.project)}</span>
              <span class="meta-sep">·</span>
              <span class="micro-badge explore">${esc(item.stage || '待收敛')}</span>
              <span class="micro-badge neutral">不设截止 · 不催办</span>
            </div>
            ${!isExpanded ? `<div class="card-next-preview"><strong>最小动作</strong>${esc(item.nextStep || item.coreQuestion || '展开查看')}</div>` : ''}
          </button>
        </div>
        <div class="card-details">
          ${item.coreQuestion ? `<div class="detail-box"><div class="detail-box-head"><span>核心问题</span></div><div class="detail-box-body">${esc(item.coreQuestion)}</div></div>` : ''}
          ${item.nextStep ? `<div class="detail-box"><div class="detail-box-head"><span>下一步最小动作</span></div><div class="detail-box-body"><strong>${esc(item.nextStep)}</strong></div></div>` : ''}
          ${item.sourceNote ? `<div class="detail-box"><div class="detail-box-head"><span>来源与背景</span></div><div class="detail-box-body">${esc(item.sourceNote)}</div></div>` : ''}
          ${renderDispatchDetailBox(item)}
          ${renderTaskDispatchStatus(item.id)}
          <div class="card-actions">
            <button class="action-btn primary" data-send-mac-home="${esc(item.id)}" ${sendingToHome ? 'disabled' : ''}>${
              sendingToHome ? '发送中…' : '发送给 Mac 助手 ▸'
            }</button>
            <button class="action-btn" data-open-obsidian="${esc(item.id)}">Obsidian 定位 ↗</button>
            ${
              item.relatedSessions && item.relatedSessions.length
                ? `<button class="action-btn" data-open-orca-session="${esc(item.id)}">${
                    item.relatedSessions[0].sessionKind === 'worktree_chat' ? '定位相关工作区 ↗' : '定位 Bot 会话 ↗'
                  }</button>`
                : ''
            }
          </div>
        </div>
      </article>
    `;
  }

  function renderAgentCard(ag) {
    const isExpanded = ui.expandedIds.has(ag.id);
    const dlv = ag.delivery || null;
    const isNoRec = Boolean(dlv?.endedWithoutReceipt);
    const isAccepted = dlv?.acceptanceState === 'accepted';
    const isDelivered = Boolean(!ag.isActive && !isNoRec && dlv?.hasReceipt && dlv?.receiptOutcome !== 'failed');
    const phaseBadge = isNoRec
      ? '<span class="micro-badge danger">执行结束无回执</span>'
      : isAccepted
        ? '<span class="micro-badge ok">已验收</span>'
        : isDelivered
          ? '<span class="micro-badge explore">已交付·待验收</span>'
          : '';
    const corrBadge =
      Array.isArray(ag.correlationIds) && ag.correlationIds.length
        ? `<span class="micro-badge agent">${esc(ag.correlationIds[0])}</span>`
        : '';
    const stripCls = ag.needsDecision
      ? 'is-decision'
      : ag.status === 'failed' || isNoRec
        ? 'is-danger'
        : ag.isActive
          ? ''
          : 'is-offline';
    const sev = ag.needsDecision
      ? 'sev-warn'
      : ag.status === 'failed' || isNoRec
        ? 'sev-danger'
        : ag.isActive
          ? 'sev-agent'
          : '';
    return `
      <article class="task-card ${sev} ${isExpanded ? 'expanded' : ''}" data-card-id="${esc(ag.id)}">
        <button class="card-summary" data-toggle-card="${esc(ag.id)}" aria-expanded="${isExpanded}">
          <div class="card-agent-strip ${stripCls}">
            <span class="agent-strip-left">
              <span class="dot ${ag.needsDecision ? 'dot-warn' : ag.status === 'failed' || isNoRec ? 'dot-danger' : ag.isActive ? 'dot-agent' : 'dot-offline'}"></span>
              <span>${esc(ag.nodeLabel)} · ${ag.itemNumber ? `Item #${ag.itemNumber}` : esc(ag.dispatchId || 'Worker')}</span>
            </span>
            <span class="agent-strip-time">${esc(ag.statusLabel)} · ${esc(ag.updatedAt)}</span>
          </div>
          <div class="card-row-1">
            <div class="card-title">${esc(ag.title)}</div>
            <div class="card-right-badges">
              <svg class="chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"></polyline></svg>
            </div>
          </div>
          <div class="card-row-2">
            <span>会话：${esc(ag.chatTitle)}</span>
            ${ag.workerAgent ? `<span class="meta-sep">·</span><span class="micro-badge neutral">${esc(ag.workerAgent)}</span>` : ''}
            ${phaseBadge}
            ${corrBadge}
            ${ag.linkedTaskTitle ? '<span class="micro-badge agent">已归并主任务</span>' : ''}
            ${ag.failedLinkCount ? `<span class="micro-badge danger">失败尝试 ${ag.failedLinkCount}</span>` : ''}
          </div>
          ${!isExpanded ? `<div class="card-next-preview"><strong>状态</strong>${esc(ag.question || ag.latestEvidence || ag.doneMeans || '展开查看详情')}</div>` : ''}
        </button>
        <div class="card-details">
          <div class="detail-grid">
            <div class="detail-cell"><div class="detail-label">执行节点</div><div class="detail-val">${esc(ag.nodeLabel)}</div></div>
            <div class="detail-cell"><div class="detail-label">最后更新</div><div class="detail-val">${esc(ag.updatedAtExact || ag.updatedAt)}</div></div>
            <div class="detail-cell"><div class="detail-label">最新派发 / 会话</div><div class="detail-val">${esc(ag.dispatchId || '无')}${ag.executionSessionId ? ` · ${esc(ag.executionSessionId.slice(0, 8))}…` : ''}</div></div>
            <div class="detail-cell"><div class="detail-label">关联主任务</div><div class="detail-val">${esc(ag.linkedTaskTitle || '独立智能体记录')}</div></div>
          </div>
          ${ag.question ? `<div class="detail-box is-warn"><div class="detail-box-head"><span>待你拍板</span></div><div class="detail-box-body">${esc(ag.question)}</div></div>` : ''}
          ${ag.doneMeans ? `<div class="detail-box"><div class="detail-box-head"><span>完成标准</span></div><div class="detail-box-body">${esc(ag.doneMeans)}</div></div>` : ''}
          ${dlv ? `<div class="detail-box ${isNoRec ? 'is-danger' : ''}"><div class="detail-box-head"><span>交付与验收证据</span><span>${esc(dlv.receiptSource || 'none')}</span></div>${renderDeliveryEvidenceBlock(dlv, { isTodoDone: false, showHeader: true })}</div>` : ag.latestEvidence ? `<div class="detail-box"><div class="detail-box-head"><span>最新证据/回执</span></div><div class="detail-box-body">${esc(ag.latestEvidence)}</div></div>` : ''}
          <div class="card-actions">
            ${ag.worktreeId ? `<button class="action-btn primary" data-open-execution-kind="bot_item" data-open-execution-id="${esc(ag.id)}" data-locate-mode="worktree">定位执行工作区 ↗</button>` : ''}
            ${ag.chatId ? `<button class="action-btn ${ag.worktreeId ? '' : 'primary'}" data-open-chat-node="${esc(ag.node)}" data-open-chat-id="${esc(ag.chatId)}">打开 Orca 会话 ↗</button>` : ''}
            ${ag.linkedTaskId ? `<button class="action-btn" data-open-obsidian="${esc(ag.linkedTaskId)}">打开关联任务 ↗</button>` : ''}
          </div>
        </div>
      </article>
    `;
  }

  function renderSessionCard(s) {
    return `
      <article class="task-card">
        <div class="card-summary is-static">
          <div class="card-row-1">
            <div class="card-title">${esc(s.title)}</div>
            <div class="card-right-badges"><span class="due-tag none">${esc(s.lastActivityLabel)}</span></div>
          </div>
          <div class="card-row-2">
            <span class="meta-owner">${esc(s.nodeLabel)}</span>
            ${s.home ? '<span class="micro-badge agent">Home</span>' : ''}
            ${s.closed ? '<span class="micro-badge neutral">已关闭</span>' : '<span class="micro-badge ok">活跃标签</span>'}
          </div>
          ${s.lastSaid ? `<div class="card-next-preview"><strong>最近</strong>${esc(s.lastSaid)}</div>` : ''}
          <div class="card-actions mt-sm">
            <button class="action-btn" data-open-chat-node="${esc(s.node)}" data-open-chat-id="${esc(s.id)}">在 Orca 打开会话 ↗</button>
          </div>
        </div>
      </article>
    `;
  }

  function renderSettledConflictCard(s) {
    const isOk = s.status === 'succeeded';
    const undoing = s.opId && ui.undoingOpIds.has(s.opId);
    const msText = s.timingMs != null ? `${s.timingMs}ms` : '';
    return `
      <article class="task-card ${isOk ? 'is-settled-ok' : 'is-settled-fail'}" data-conflict-id="${esc(s.id)}">
        <div class="card-summary is-static">
          <div class="card-row-1">
            <div class="card-title">${esc(s.title)}</div>
            <div class="card-right-badges">
              <span class="due-tag ${isOk ? 'done' : 'overdue'}">${s.undone ? '已撤销' : isOk ? '已处理' : '未写入'}</span>
            </div>
          </div>
          <div class="card-row-2">
            <span>${esc(s.project || '')}</span>
            <span class="meta-sep">·</span>
            <span>${esc(s.fieldLabel || actionDisplayLabel(s.action))}</span>
            ${msText ? `<span class="meta-sep">·</span><span>${esc(msText)}</span>` : ''}
          </div>
          <div class="async-status-bar ${isOk ? 'is-ok' : 'is-fail'}">
            <span>${isOk ? `✓ ${esc(s.message)}` : `⚠ ${esc(s.error)}`}</span>
            <span class="nowrap">${esc(fmtTimeShort(s.settledAt))}</span>
          </div>
          ${
            s.beforeText && s.afterText
              ? `<div class="history-diff">${esc(s.beforeText)} → <strong>${esc(s.afterText)}</strong></div>`
              : ''
          }
          <div class="card-actions mt-sm">
            ${
              isOk && s.canUndo && !s.undone && s.opId
                ? `<button class="action-btn" data-undo-op="${esc(s.opId)}" data-undo-settled="${esc(s.id)}" ${undoing ? 'disabled' : ''}>${
                    undoing ? '校验并撤销中…' : '安全撤销'
                  }</button>`
                : ''
            }
            ${
              !isOk && s.retryRequest
                ? `<button class="action-btn primary" data-retry-settled="${esc(s.id)}">重新预览并重试</button>`
                : ''
            }
            <button class="action-btn" data-dismiss-settled="${esc(s.id)}">收起结果</button>
          </div>
        </div>
      </article>
    `;
  }

  function renderConflictCard(c, { isIgnored = false } = {}) {
    const checked = ui.selectedConflicts.has(c.id);
    const inFlight = ui.inFlightItems.get(c.id);
    const previewing = ui.previewLoadingIds.has(c.id);
    const busy = Boolean(inFlight || previewing);
    const canBatch = !isIgnored && Boolean(c.recommendedAction) && !busy;
    const canObs = (c.availableActions || []).includes('apply_obsidian');
    const canMac = (c.availableActions || []).includes('apply_mac');
    const settledFail = !inFlight ? ui.settledItems.get(c.id) : null;

    return `
      <article class="task-card ${inFlight ? 'is-applying' : isIgnored ? 'sev-held' : c.severity === 'danger' ? 'sev-danger' : 'sev-warn'}" data-conflict-id="${esc(c.id)}">
        <div class="card-summary is-static">
          <div class="conflict-check-row">
            ${
              !isIgnored && Boolean(c.recommendedAction)
                ? `<input type="checkbox" class="conflict-checkbox" data-select-conflict="${esc(c.id)}" ${checked ? 'checked' : ''} ${canBatch ? '' : 'disabled'} aria-label="勾选加入批量预览" />`
                : ''
            }
            <div class="conflict-head-main">
              <div class="card-row-1">
                <div class="card-title">${esc(c.title)}</div>
                <div class="card-right-badges">
                  <span class="due-tag ${c.severity === 'danger' ? 'overdue' : 'today'}">${esc(c.fieldLabel || '冲突')}</span>
                </div>
              </div>
              <div class="card-row-2">
                <span>${esc(c.project)}</span>
                ${c.recommendedAction ? '<span class="micro-badge ok">推荐·采用 Obsidian</span>' : '<span class="micro-badge warn">需人工选择</span>'}
                ${c.resurfaced ? '<span class="micro-badge danger">差异已变化·重新提示</span>' : ''}
              </div>
            </div>
          </div>

          <div class="conflict-compare">
            <div class="conflict-side"><div class="conflict-side-label">Obsidian（${esc(c.fieldLabel)}）</div><div class="conflict-side-val">${esc(c.obsidianValue)}</div></div>
            <div class="conflict-side"><div class="conflict-side-label">Mac 提醒（${esc(c.fieldLabel)}）</div><div class="conflict-side-val">${esc(c.reminderValue)}</div></div>
          </div>

          ${
            inFlight
              ? `<div class="async-status-bar is-running"><span>⏳ 正在执行「${esc(inFlight.label)}」并回读校验…（已防重复提交）</span></div>`
              : settledFail && settledFail.status === 'failed'
                ? `<div class="async-status-bar is-fail"><span>⚠ 上次未写入：${esc(settledFail.error)}</span></div>`
                : ''
          }

          ${
            c.recommendedAction && c.recommendationReason
              ? `<div class="rec-box is-rec"><strong>推荐理由：</strong>${esc(c.recommendationReason)}</div>`
              : c.manualReason
                ? `<div class="rec-box is-manual"><strong>人工确认：</strong>${esc(c.manualReason)}</div>`
                : ''
          }

          <div class="card-actions mt-sm">
            ${
              !isIgnored
                ? `
                  ${
                    canObs
                      ? `<button class="action-btn ${c.recommendedAction === 'apply_obsidian' ? 'primary' : ''}" data-single-apply="${esc(c.id)}" data-apply-action="apply_obsidian" ${busy ? 'disabled' : ''}>${
                          inFlight?.action === 'apply_obsidian' ? '写入中…' : previewing ? '核对中…' : '采用 Obsidian'
                        }</button>`
                      : ''
                  }
                  ${
                    canMac
                      ? `<button class="action-btn" data-single-apply="${esc(c.id)}" data-apply-action="apply_mac" ${busy ? 'disabled' : ''}>${
                          inFlight?.action === 'apply_mac' ? '写入中…' : previewing ? '核对中…' : '采用 Mac'
                        }</button>`
                      : ''
                  }
                  <button class="action-btn" data-ignore-item="${esc(c.id)}" ${busy ? 'disabled' : ''}>暂忽略</button>
                `
                : `<button class="action-btn primary" data-unignore-item="${esc(c.id)}" ${busy ? 'disabled' : ''}>恢复提示</button>`
            }
            ${c.taskId ? `<button class="action-btn" data-open-obsidian="${esc(c.taskId)}">Obsidian ↗</button>` : ''}
            ${c.reminderId ? `<button class="action-btn" data-open-reminder="${esc(c.reminderId)}">提醒 ↗</button>` : ''}
          </div>
        </div>
      </article>
    `;
  }

  function renderMacOnlyCard(r, { isIgnored = false } = {}) {
    const picked = ui.macOnlyProjectPick.has(r.id) ? ui.macOnlyProjectPick.get(r.id) : r.suggestedProject || '';
    const opts = (r.availableProjects || [])
      .map((p) => `<option value="${esc(p)}" ${picked === p ? 'selected' : ''}>${esc(p)}</option>`)
      .join('');

    return `
      <article class="task-card ${isIgnored ? 'sev-held' : 'sev-warn'}" data-maconly-id="${esc(r.id)}">
        <div class="card-summary is-static">
          <div class="card-row-1">
            <div class="card-title">${esc(r.title)}</div>
            <div class="card-right-badges"><span class="due-tag ${esc(r.dueBucket)}">${esc(r.dueLabel)}</span></div>
          </div>
          <div class="card-row-2">
            <span class="meta-owner">${esc(r.ownerDisplay)}</span>
            <span class="meta-sep">·</span>
            <span>${esc(r.project)}</span>
            <span class="micro-badge warn">仅 Mac 提醒</span>
            ${r.resurfaced ? '<span class="micro-badge danger">已变化·重提</span>' : ''}
          </div>
          <div class="rec-box is-manual">${esc(r.reason)}</div>
          ${r.body ? `<div class="history-diff">原备注：${esc(r.body.slice(0, 140))}</div>` : ''}
          ${
            !isIgnored
              ? `
            <div class="import-row">
              <select class="filter-select" data-maconly-project="${esc(r.id)}" aria-label="确认导入目标项目">
                <option value="">请选择目标项目…</option>
                ${opts}
              </select>
              <button class="action-btn primary" data-import-maconly="${esc(r.id)}">确认项目并导入</button>
            </div>
            <div class="card-actions mt-sm">
              <button class="action-btn" data-ignore-item="${esc(r.id)}">仅保留 Mac（暂忽略）</button>
              <button class="action-btn" data-open-reminder="${esc(r.reminderId)}">打开 Mac 提醒 ↗</button>
            </div>`
              : `
            <div class="card-actions mt-sm">
              <button class="action-btn primary" data-unignore-item="${esc(r.id)}">恢复提示</button>
              <button class="action-btn" data-open-reminder="${esc(r.reminderId)}">打开 Mac 提醒 ↗</button>
            </div>`
          }
        </div>
      </article>
    `;
  }

  function renderHistorySection(ops) {
    if (!ops || !ops.length) {
      return '<div class="empty-state">暂无本地操作记录</div>';
    }
    return ops
      .slice(0, 20)
      .map(
        (op) => `
      <div class="history-card">
        <div class="card-row-1">
          <div class="card-title">${esc(op.title || op.actionType)}</div>
          <span class="due-tag ${op.status === 'succeeded' ? 'done' : 'overdue'}">${op.undone ? '已撤销' : op.status === 'succeeded' ? '已回读确认' : '已阻断/失败'}</span>
        </div>
        <div class="card-row-2">
          <span>${esc(op.fieldLabel || op.actionType)}</span>
          <span class="meta-sep">·</span>
          <span>${esc(fmtTimeShort(op.timestamp))}</span>
          ${op.project ? `<span class="meta-sep">·</span><span>${esc(op.project)}</span>` : ''}
        </div>
        ${
          op.beforeText || op.afterText
            ? `<div class="history-diff">${esc(op.beforeText || '')} → <strong>${esc(op.afterText || '')}</strong></div>`
            : op.error
              ? `<div class="history-diff">${esc(op.error)}</div>`
              : ''
        }
        ${
          op.progressUndoDisabled || String(op.actionType || '').startsWith('task_progress_')
            ? `<div class="card-actions mt-sm">
                <span class="diag-meta-sub">历史进展记录不支持自动撤销，请按需在原任务页核对</span>
                ${
                  op.targetIds?.taskId
                    ? `<button class="action-btn" data-open-obsidian="${esc(op.targetIds.taskId)}">Obsidian 定位 ↗</button>`
                    : ''
                }
              </div>`
            : op.canUndo && !op.undone
              ? `<div class="card-actions mt-sm"><button class="action-btn" data-undo-op="${esc(op.opId)}">安全撤销（校验防覆盖）</button></div>`
              : ''
        }
      </div>`
      )
      .join('');
  }

  function renderSettledTaskStatusCard(s) {
    const isOk = s.status === 'succeeded';
    const isPartial = s.status === 'partial_failed';
    const inFlight = ui.taskStatusInFlight.get(s.taskId);
    const undoing = s.opId && ui.undoingOpIds.has(s.opId);
    const obsSide = s.perSide?.obsidian;
    const remSide = s.perSide?.reminders;
    const obsCls = obsSide?.ok ? 'is-ok' : 'is-fail';
    const remCls = !remSide
      ? ''
      : !remSide.ok
        ? 'is-fail'
        : remSide.status === 'skipped'
          ? 'is-warn'
          : 'is-ok';

    const tagText = s.undone
      ? '已撤销'
      : isPartial
        ? '部分完成'
        : s.targetDone
          ? `已完成${s.doneDate ? ` ${s.doneDate.slice(5)}` : ''}`
          : '已重开';

    const preservedMeta = [
      s.project,
      s.ownerDisplay ? `处理人：${s.ownerDisplay}` : null,
      s.dueDate ? `保留截止 ${s.dueDate}` : null,
      s.scheduledDate && s.scheduledDate !== s.dueDate ? `计划 ${s.scheduledDate}` : null,
      s.timingMs != null ? `${s.timingMs}ms` : null
    ]
      .filter(Boolean)
      .join(' · ');

    const retryLabel =
      s.retrySide?.onlySide === 'reminders'
        ? '仅补 Mac 提醒'
        : s.retrySide?.onlySide === 'obsidian'
          ? '仅补 Obsidian'
          : '重试失败端';

    return `
      <article class="task-card ${isOk ? 'is-settled-ok' : 'is-settled-fail'}" data-card-id="${esc(s.taskId)}">
        <div class="card-summary is-static">
          <div class="card-row-1">
            <div class="card-title">${esc(s.title)}</div>
            <div class="card-right-badges">
              <span class="due-tag ${isOk ? 'done' : 'overdue'}">${esc(tagText)}</span>
            </div>
          </div>
          <div class="card-row-2">
            <span>${esc(preservedMeta)}</span>
          </div>
          ${
            inFlight
              ? `<div class="async-status-bar is-running"><span>⏳ ${esc(inFlight.label)}</span></div>`
              : `<div class="async-status-bar ${isOk ? 'is-ok' : 'is-fail'}">
                  <span>${isOk ? `✓ ${esc(s.message)}` : `⚠ ${esc(s.message)}`}</span>
                  <span class="nowrap">${esc(fmtTimeShort(s.settledAt))}</span>
                </div>`
          }
          <div class="side-status-grid">
            ${
              obsSide
                ? `<div class="side-status-row ${obsCls}"><span class="side-status-tag">Obsidian</span><span>${esc(obsSide.message)}</span></div>`
                : ''
            }
            ${
              remSide
                ? `<div class="side-status-row ${remCls}"><span class="side-status-tag">Mac 提醒</span><span>${esc(remSide.message)}</span></div>`
                : ''
            }
          </div>
          <div class="card-actions mt-sm">
            ${
              isPartial && s.retrySide
                ? `<button class="action-btn primary" data-retry-task-side="${esc(s.taskId)}" ${inFlight ? 'disabled' : ''}>${
                    inFlight ? '补写中…' : retryLabel
                  }</button>`
                : ''
            }
            ${
              isPartial && s.canRollback && s.opId
                ? `<button class="action-btn danger" data-rollback-task-op="${esc(s.opId)}" data-rollback-task-id="${esc(s.taskId)}" ${inFlight ? 'disabled' : ''}>安全回退任务页</button>`
                : ''
            }
            ${
              s.canUndo && !s.undone && s.opId
                ? `<button class="action-btn" data-undo-op="${esc(s.opId)}" data-undo-task-status="${esc(s.taskId)}" ${undoing || inFlight ? 'disabled' : ''}>${
                    undoing ? '校验并撤销中…' : '安全撤销'
                  }</button>`
                : ''
            }
            ${
              s.reminderLinkState === 'ambiguous'
                ? '<button class="action-btn" data-jump-conflicts="1">去冲突页核对 ↗</button>'
                : ''
            }
            <button class="action-btn" data-dismiss-task-status="${esc(s.taskId)}" ${inFlight ? 'disabled' : ''}>收起结果</button>
          </div>
        </div>
      </article>
    `;
  }

  function renderTaskGroupWithSettled(title, tone, groupKey, liveTasks, cardOpts = {}) {
    const mapKey = `${ui.tab}:${groupKey}`;
    const settledInGroup = Array.from(ui.settledTaskStatus.values()).filter(
      (s) => s.tab === ui.tab && s.groupKey === groupKey && (s.status === 'succeeded' || s.status === 'partial_failed')
    );
    const liveById = new Map(liveTasks.map((t) => [t.id, t]));
    const settledById = new Map(settledInGroup.map((s) => [s.taskId, s]));
    const orderSnap = ui.taskGroupSnapshots.get(mapKey) || [];

    const slots = [];
    const seen = new Set();

    for (const id of orderSnap) {
      if (settledById.has(id) && !liveById.has(id)) {
        slots.push({ mode: 'settled', item: settledById.get(id) });
        seen.add(id);
      } else if (liveById.has(id)) {
        slots.push({ mode: 'live', item: liveById.get(id) });
        seen.add(id);
      }
    }
    for (const t of liveTasks) {
      if (!seen.has(t.id)) {
        slots.push({ mode: 'live', item: t });
        seen.add(t.id);
      }
    }
    for (const s of settledInGroup) {
      if (!seen.has(s.taskId) && !liveById.has(s.taskId)) {
        slots.push({ mode: 'settled', item: s });
        seen.add(s.taskId);
      }
    }

    if (!slots.length) return '';
    const cardsHtml = slots
      .map((slot) =>
        slot.mode === 'settled'
          ? renderSettledTaskStatusCard(slot.item)
          : renderObsidianTaskCard(slot.item, cardOpts)
      )
      .join('');
    return `
      <div class="group-section" data-group-key="${esc(groupKey)}">
        <div class="group-header ${tone}"><span>${esc(title)}</span><span>${liveTasks.length}</span></div>
        ${cardsHtml}
      </div>
    `;
  }

  function renderHomeKnowledgeEntry(ks) {
    if (!ks) return '';
    const st = ks.status?.state || 'missing';
    const toneCls = st === 'failed' || st === 'missing' ? 'is-danger' : st === 'stale' || st === 'warn' || st === 'degraded' ? 'is-warn' : '';
    const badgeCls = st === 'failed' || st === 'missing' ? 'danger' : st === 'stale' || st === 'warn' || st === 'degraded' ? 'warn' : 'ok';
    const dotCls = st === 'failed' || st === 'missing' ? 'dot-danger' : st === 'stale' || st === 'warn' || st === 'degraded' ? 'dot-warn' : 'dot-explore';

    const c = ks.counts || {};
    const pendingText = c.pendingCount !== null && c.pendingCount !== undefined ? String(c.pendingCount) : '未知';
    const todayText = c.todayInboxCount !== null && c.todayInboxCount !== undefined ? String(c.todayInboxCount) : '-';
    const formalText =
      c.verifiedCount !== null && c.formalCount !== null
        ? `${c.verifiedCount} / ${c.formalCount}`
        : c.formalCount !== null
          ? String(c.formalCount)
          : '待按需加载';

    const latestNote =
      st === 'ok' && ks.latestPendingTitles?.length
        ? `最近整合 ${ks.health?.lastSuccessLabel || '未知'}（${ks.health?.lastSuccessTriggerLabel || ''}）· 最新待整合：${ks.latestPendingTitles[0]}`
        : `${ks.status?.message || ''}`;

    return `
      <section class="kb-entry-card ${toneCls}" aria-label="首页知识库入口">
        <div class="kb-entry-head">
          <div class="kb-entry-title">
            <span class="dot ${dotCls}"></span>
            <span>知识库入口 · WorkboardVault</span>
          </div>
          <span class="micro-badge ${badgeCls}">${esc(ks.status?.label || '未知')}</span>
        </div>
        <div class="kb-entry-metrics">
          <button class="kb-metric-tile" data-open-kb-view="recent">
            <span class="kb-metric-label">今日收件</span>
            <span class="kb-metric-val">${esc(todayText)}</span>
          </button>
          <button class="kb-metric-tile" data-open-kb-view="pending">
            <span class="kb-metric-label">待整合 Inbox</span>
            <span class="kb-metric-val ${c.pendingCount > 0 ? 'is-warn' : ''}">${esc(pendingText)}</span>
          </button>
          <button class="kb-metric-tile" data-open-kb-view="verified">
            <span class="kb-metric-label">已核验 / 正式</span>
            <span class="kb-metric-val is-ok">${esc(formalText)}</span>
          </button>
        </div>
        <div class="kb-entry-alert ${toneCls}">${esc(latestNote)}</div>
        <div class="card-actions">
          <button class="action-btn kb-primary" data-open-kb-view="recent">打开知识库 ▸</button>
          <button class="action-btn" data-open-kb-view="pending">查待整合 (${esc(pendingText)})</button>
          <button class="action-btn" data-open-kb-view="verified">已核验成果</button>
        </div>
      </section>
    `;
  }

  function renderKnowledgeItemCard(item) {
    const isExpanded = ui.kbExpandedIds.has(item.id);
    const isInbox = item.recordKind === 'inbox';
    const sevCls =
      item.evidenceStatus === 'verified'
        ? 'sev-ok'
        : item.evidenceStatus === 'inbox'
          ? 'sev-explore'
          : item.evidenceStatus === 'needs-review' || item.evidenceStatus === 'stale'
            ? 'sev-danger'
            : item.docStatus === 'proposed'
              ? 'sev-agent'
              : '';
    const evBadgeCls =
      item.evidenceStatus === 'verified'
        ? 'ok'
        : item.evidenceStatus === 'inbox'
          ? 'explore'
          : item.evidenceStatus === 'needs-review' || item.evidenceStatus === 'stale'
            ? 'danger'
            : 'neutral';
    const timeLabel = isInbox
      ? `收录 ${(item.createdLabel || item.updatedLabel || '').slice(5)}`
      : `更新 ${(item.updatedLabel || '').slice(0, 16)}`;

    const showDistinctDocStatus = !isInbox && item.docStatus && item.docStatus !== item.evidenceStatus;

    return `
      <article class="task-card ${sevCls} ${isExpanded ? 'expanded' : ''}" data-kb-id="${esc(item.id)}">
        <button class="card-summary" data-toggle-kb="${esc(item.id)}" aria-expanded="${isExpanded}">
          <div class="card-row-1">
            <div class="card-title">${esc(item.title)}</div>
            <div class="card-right-badges">
              <span class="micro-badge neutral">${esc(item.kindLabel)}</span>
              <svg class="chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"></polyline></svg>
            </div>
          </div>
          <div class="card-row-2">
            <span class="meta-owner">${esc(item.primaryProject)}</span>
            <span class="meta-sep">·</span>
            <span class="micro-badge ${isInbox ? 'explore' : 'neutral'}">${isInbox ? '收件 inbox' : '正式页'}</span>
            <span class="micro-badge ${evBadgeCls}">${esc(item.evidenceStatusLabel)}</span>
            ${showDistinctDocStatus ? `<span class="micro-badge agent">状态:${esc(item.docStatusLabel)}</span>` : ''}
            <span class="meta-sep">·</span>
            <span>${esc(timeLabel)}</span>
          </div>
          ${!isExpanded ? `<div class="card-next-preview"><strong>摘要</strong>${esc(item.summary)}</div>` : ''}
        </button>

        <div class="card-details">
          <div class="detail-grid">
            <div class="detail-cell">
              <div class="detail-label">来源类型与主题键 (--thread)</div>
              <div class="detail-val">${isInbox ? '收件箱 inbox' : '正式知识页'} · ${esc(item.kind)}${item.thread ? ` · ${esc(item.thread)}` : ''}</div>
            </div>
            <div class="detail-cell">
              <div class="detail-label">收录 / 更新时间（北京时间）</div>
              <div class="detail-val">${item.createdLabel ? `收录 ${esc(item.createdLabel)}` : '收录时间未标'}<br/>${item.updatedLabel ? `更新 ${esc(item.updatedLabel)}` : ''}</div>
            </div>
            <div class="detail-cell">
              <div class="detail-label">证据状态 vs 记录状态</div>
              <div class="detail-val">证据：${esc(item.evidenceStatusLabel)} (${esc(item.evidenceStatus)})<br/>状态：${esc(item.docStatusLabel)} (${esc(item.docStatus)})</div>
            </div>
            <div class="detail-cell">
              <div class="detail-label">原文路径（只读许可范围）</div>
              <div class="detail-val">${esc(item.relPath)}</div>
            </div>
          </div>

          <div class="detail-box">
            <div class="detail-box-head"><span>正文摘要（只读安全截断）</span><span>${esc(item.projectLabels.join('、'))}</span></div>
            <div class="detail-box-body">${esc(item.summary)}</div>
          </div>

          <div class="detail-box ${item.evidenceStatus === 'verified' ? 'is-ok' : isInbox ? 'is-agent' : ''}">
            <div class="detail-box-head">
              <span>证据口径与引用（${item.evidenceCount || 0} 条）</span>
              <span>${item.basis ? `basis: ${esc(item.basis)}` : ''}</span>
            </div>
            <div class="detail-box-body">
              ${
                item.evidenceStatus === 'verified'
                  ? '当前正式页标为证据已核验（verified），仅代表已有核验依据，不代表业务已验收。'
                  : isInbox
                    ? item.isPending
                      ? '该条目位于 inbox/ 尚未进入正式页整合游标（待整合），请勿直接当成正式已定稿结论。'
                      : '该收件已进入整合游标，正式结论请以归并后的正式页为准。'
                    : '该正式页当前为未核验或待复核状态，引用时需核对一手证据。'
              }
              ${
                item.evidencePreview?.length
                  ? `<br/>引用片段：${item.evidencePreview.map((ev) => esc(ev.slice(0, 90))).join('；')}`
                  : ''
              }
            </div>
          </div>

          <div class="card-actions">
            <button class="action-btn kb-primary" data-open-kb-obsidian="${esc(item.id)}">在 Obsidian 打开原文 ↗</button>
            <button class="action-btn" data-copy-kb-path="${esc(item.relPath)}">复制相对路径</button>
          </div>
        </div>
      </article>
    `;
  }

  function renderKnowledgeTab() {
    if (ui.kbLoading && !ui.kbData) {
      el.footerCount.textContent = '按需加载知识库中…';
      return '<div class="empty-state">正在按需只读读取本机 WorkboardVault 正式页与收件箱…</div>';
    }
    if (ui.kbError && !ui.kbData) {
      el.footerCount.textContent = '知识库读取失败';
      return `<div class="empty-state"><div>读取知识库失败：${esc(ui.kbError)}</div><button class="mini-action-btn" data-refresh-kb="1">重试读取</button></div>`;
    }
    const kd = ui.kbData;
    if (!kd) {
      el.footerCount.textContent = '--';
      return '<div class="empty-state"><button class="mini-action-btn" data-refresh-kb="1">加载本机知识库</button></div>';
    }

    const h = kd.health || {};
    const st = kd.status?.state || 'missing';
    const bannerCls = st === 'failed' || st === 'missing' ? 'is-danger' : st === 'stale' || st === 'warn' || st === 'degraded' ? 'is-warn' : '';
    const badgeCls = st === 'failed' || st === 'missing' ? 'danger' : st === 'stale' || st === 'warn' || st === 'degraded' ? 'warn' : 'ok';

    const healthBannerHtml = `
      <section class="kb-health-banner ${bannerCls}" aria-label="知识库整合健康状态">
        <div class="kb-health-head">
          <span>WorkboardVault · ${esc(kd.status?.label || '状态未知')}</span>
          <span class="micro-badge ${badgeCls}">${esc(h.label || '未知')}</span>
        </div>
        <div class="kb-health-meta">
          最近成功整合：<strong>${esc(h.lastSuccessLabel || '无可用记录')}</strong>${h.lastSuccessTriggerLabel ? `（${esc(h.lastSuccessTriggerLabel)}${h.ageHours != null ? ` · 距今 ${h.ageHours}h` : ''}）` : ''}<br/>
          ${h.lastLaunchdLabel ? `最近 launchd 定时：${esc(h.lastLaunchdLabel)} · ${esc(h.lastLaunchdOutcomeLabel || '未知')}${h.consecutiveFailures ? `（连续失败 ${h.consecutiveFailures} 次）` : ''}<br/>` : ''}
          快照 vs 读取：BOARD 快照 ${esc(kd.boardSnapshotLabel || '无')} · 本次实时读取 ${esc(kd.readAtLabel)}（耗时 ${kd.status?.durationMs ?? 0}ms）<br/>
          ${esc(kd.status?.message || '')}
          ${!kd.cursorAvailable ? `<br/><strong>⚠ 游标异常：</strong>${esc(kd.cursorError || '无法确认待整合计数，不冒充 0')}` : ''}
        </div>
        <div class="card-actions">
          <button class="action-btn" data-refresh-kb="1" ${ui.kbLoading ? 'disabled' : ''}>${ui.kbLoading ? '刷新中…' : '刷新知识库'}</button>
          ${kd.boardExists ? '<button class="action-btn" data-open-kb-special="board">定位 BOARD.md ↗</button>' : ''}
          ${kd.workbenchExists ? '<button class="action-btn" data-open-kb-special="workbench">五页工作台 ↗</button>' : ''}
        </div>
      </section>
    `;

    const c = kd.counts || {};
    const workbenchStripHtml = `
      <div class="kb-workbench-strip" aria-label="知识资产官方口径">
        <button class="kb-stat-box ${ui.kbSubView === 'formal' ? 'active' : ''}" data-kb-sub="formal">
          <span class="kb-stat-num">${c.formalCount ?? '-'}</span>
          <span class="kb-stat-lbl">当前正式页</span>
        </button>
        <button class="kb-stat-box ${ui.kbSubView === 'verified' ? 'active' : ''}" data-kb-sub="verified">
          <span class="kb-stat-num">${c.verifiedCount ?? '-'}</span>
          <span class="kb-stat-lbl">已核验子集</span>
        </button>
        <button class="kb-stat-box ${ui.kbSubView === 'pending' ? 'active' : ''}" data-kb-sub="pending">
          <span class="kb-stat-num">${c.pendingCount !== null && c.pendingCount !== undefined ? c.pendingCount : '?'}</span>
          <span class="kb-stat-lbl">待整合 Inbox</span>
        </button>
        <button class="kb-stat-box ${ui.kbSubView === 'recent' ? 'active' : ''}" data-kb-sub="recent">
          <span class="kb-stat-num">${c.todayInboxCount ?? '-'}</span>
          <span class="kb-stat-lbl">今日收件</span>
        </button>
      </div>
    `;

    const segHtml = `
      <div class="kb-seg-switch" role="tablist" aria-label="知识库子视图切换">
        <button class="kb-seg-btn ${ui.kbSubView === 'recent' ? 'active' : ''}" data-kb-sub="recent" role="tab">
          <span>最近收录</span><span class="kb-seg-count">${(kd.recentItems || []).length}</span>
        </button>
        <button class="kb-seg-btn ${ui.kbSubView === 'pending' ? 'active' : ''}" data-kb-sub="pending" role="tab">
          <span>待整合</span><span class="kb-seg-count">${c.pendingCount !== null && c.pendingCount !== undefined ? c.pendingCount : '!'}</span>
        </button>
        <button class="kb-seg-btn ${ui.kbSubView === 'verified' ? 'active' : ''}" data-kb-sub="verified" role="tab">
          <span>已核验</span><span class="kb-seg-count">${(kd.verifiedItems || []).length}</span>
        </button>
        <button class="kb-seg-btn ${ui.kbSubView === 'formal' ? 'active' : ''}" data-kb-sub="formal" role="tab">
          <span>正式页</span><span class="kb-seg-count">${(kd.formalItems || []).length}</span>
        </button>
      </div>
    `;

    const pool =
      ui.kbSubView === 'pending'
        ? kd.pendingItems || []
        : ui.kbSubView === 'verified'
          ? kd.verifiedItems || []
          : ui.kbSubView === 'formal'
            ? kd.formalItems || []
            : kd.recentItems || [];

    const q = ui.kbSearch.trim().toLowerCase();
    const filtered = pool.filter((item) => {
      if (ui.kbProject !== 'all' && !(item.projects || []).includes(ui.kbProject)) return false;
      if (ui.kbEvidence !== 'all') {
        if (ui.kbEvidence === 'proposed') {
          if (item.docStatus !== 'proposed') return false;
        } else if (item.evidenceStatus !== ui.kbEvidence) {
          return false;
        }
      }
      if (q) {
        const hay = [
          item.title,
          item.summary,
          item.relPath,
          item.thread || '',
          item.kindLabel,
          item.evidenceStatusLabel,
          item.docStatusLabel,
          ...(item.projectLabels || [])
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    const displayed = filtered.slice(0, 60);
    const groupTitle =
      ui.kbSubView === 'pending'
        ? '待整合收件（inbox/ 与 state.json 游标实时比对）'
        : ui.kbSubView === 'verified'
          ? '证据已核验正式页（仅代表有核验依据，不代表业务已验收）'
          : ui.kbSubView === 'formal'
            ? '当前有效正式知识页（按最近更新倒序，最多展示 60 条）'
            : '最近收录与更新（区分收件 inbox 与正式页）';

    const listHtml = displayed.length
      ? renderGroup(
          groupTitle,
          ui.kbSubView === 'pending' ? 'is-warn' : ui.kbSubView === 'verified' ? 'is-ok' : 'is-explore',
          displayed.map(renderKnowledgeItemCard).join(''),
          filtered.length
        )
      : '<div class="empty-state"><div>当前筛选条件下暂无匹配的知识条目</div><button class="mini-action-btn" data-clear-all="1">清除筛选</button></div>';

    el.footerCount.textContent = `知识库显示 ${displayed.length} / 命中 ${filtered.length} 条`;
    return healthBannerHtml + workbenchStripHtml + segHtml + listHtml;
  }

  function pipelineToneForState(state) {
    if (state === 'unreadable' || state === 'missing') return { card: 'is-danger', badge: 'danger', dot: 'dot-danger' };
    if (state === 'stale' || state === 'partial_unreadable' || state === 'empty') {
      return { card: 'is-warn', badge: 'warn', dot: 'dot-warn' };
    }
    return { card: '', badge: 'ok', dot: 'dot-ok' };
  }

  function renderHomePipelineEntry(ps) {
    if (!ps) return '';
    const st = ps.status?.state || 'missing';
    const tone = pipelineToneForState(st);
    const dateText = ps.mirrorDate || '无日期';
    const intakeText = `${ps.intakeCount ?? 0} 份`;
    const latestIntakeText = ps.latestIntakeDate || '无';
    const note =
      st === 'stale' && ps.staleReason
        ? `${ps.staleReason}（仅展示本地镜像，不另开刷新）`
        : ps.status?.message || '';

    return `
      <section class="pl-entry-card ${tone.card}" aria-label="本地流水线镜像入口">
        <div class="kb-entry-head">
          <div class="kb-entry-title">
            <span class="dot ${tone.dot}"></span>
            <span>本地流水线 · Mini 镜像</span>
          </div>
          <span class="micro-badge ${tone.badge}">${esc(ps.status?.label || '未知')}</span>
        </div>
        <div class="pl-entry-meta">
          <span>镜像日期：<strong>${esc(dateText)}</strong></span>
          <span class="meta-sep">·</span>
          <span>01-intake：<strong>${esc(intakeText)}</strong></span>
          <span class="meta-sep">·</span>
          <span>最新分拣：${esc(latestIntakeText)}</span>
        </div>
        ${st !== 'ok' ? `<div class="kb-entry-alert ${tone.card}">${esc(note)}</div>` : ''}
        <div class="card-actions">
          <button class="action-btn pl-primary" data-open-pipeline="board">查看 BOARD.md</button>
          <button class="action-btn" data-open-pipeline="intake">按日期看分拣单 (${ps.intakeCount ?? 0})</button>
        </div>
      </section>
    `;
  }

  function blockedLinkTag(reason) {
    if (reason === 'unsafe_protocol') return '协议已拦截';
    if (reason === 'path_traversal') return '越界已拦截';
    if (reason === 'out_of_scope_external') return '外链已屏蔽';
    return '范围外';
  }

  function renderPipelineTokens(tokens) {
    if (!Array.isArray(tokens)) return '';
    return tokens
      .map((tok) => {
        if (!tok) return '';
        switch (tok.type) {
          case 'text':
            return esc(tok.text);
          case 'code':
            return `<code class="pl-inline-code">${esc(tok.text)}</code>`;
          case 'strong':
            return `<strong>${renderPipelineTokens(tok.children)}</strong>`;
          case 'em':
            return `<em>${renderPipelineTokens(tok.children)}</em>`;
          case 'del':
            return `<del>${renderPipelineTokens(tok.children)}</del>`;
          case 'anchor_link':
            return `<button type="button" class="pl-link-internal pl-link-anchor" data-pl-jump-anchor="${esc(tok.anchor)}">${esc(tok.text)} ↓</button>`;
          case 'internal_link':
            if (tok.available) {
              return `<button type="button" class="pl-link-internal" data-pl-jump-doc="${esc(tok.targetDoc)}" data-pl-jump-file="${esc(tok.targetFile || '')}" data-pl-jump-anchor="${esc(tok.anchor || '')}">${esc(tok.text)} ↗</button>`;
            }
            return `<span class="pl-link-missing" data-pl-link-state="missing" title="目标在当前本地镜像中缺失或不可读">${esc(tok.text)}<span class="pl-link-tag">镜像缺失</span></span>`;
          case 'blocked_link':
            return `<span class="pl-link-blocked" data-pl-link-blocked="${esc(tok.reason || 'out_of_scope')}" title="仅允许跳转至镜像内 BOARD.md 与严格日期 01-intake 分拣单">${esc(tok.text)}<span class="pl-link-tag">${esc(blockedLinkTag(tok.reason))}</span></span>`;
          case 'blocked_image':
            return `<span class="pl-link-blocked" data-pl-link-blocked="image">[图片已屏蔽：${esc(tok.alt || '图片')}]</span>`;
          default:
            return '';
        }
      })
      .join('');
  }

  function renderPipelineBlocks(blocks) {
    if (!Array.isArray(blocks) || !blocks.length) return '';
    return blocks
      .map((b) => {
        switch (b.type) {
          case 'heading': {
            const lvl = Math.max(1, Math.min(6, Number(b.level) || 2));
            const tag = `h${Math.min(4, lvl + 1)}`;
            return `<${tag} class="pl-h pl-h-${lvl}" data-pl-anchor="${esc(b.anchor)}">${renderPipelineTokens(b.tokens)}</${tag}>`;
          }
          case 'paragraph':
            return `<p class="pl-p">${renderPipelineTokens(b.tokens)}</p>`;
          case 'blockquote':
            return `<blockquote class="pl-quote">${(b.lines || [])
              .map((lineTokens) => `<div class="pl-quote-line">${renderPipelineTokens(lineTokens)}</div>`)
              .join('')}</blockquote>`;
          case 'hr':
            return '<hr class="pl-hr" />';
          case 'code_block':
            return `<pre class="pl-code"><code>${esc(b.text)}</code></pre>`;
          case 'table':
            return `
              <div class="pl-table-wrap">
                <table class="pl-table">
                  <thead><tr>${(b.headers || []).map((cell) => `<th>${renderPipelineTokens(cell)}</th>`).join('')}</tr></thead>
                  <tbody>${(b.rows || [])
                    .map((row) => `<tr>${row.map((cell) => `<td>${renderPipelineTokens(cell)}</td>`).join('')}</tr>`)
                    .join('')}</tbody>
                </table>
              </div>`;
          case 'list': {
            const tag = b.ordered ? 'ol' : 'ul';
            const cls = b.ordered ? 'pl-list is-ordered' : 'pl-list';
            return `<${tag} class="${cls}">${(b.items || [])
              .map((it) => {
                const indentCls = it.indent ? ` is-indent-${Math.min(2, it.indent)}` : '';
                const cbHtml =
                  it.checkbox === true
                    ? '<span class="pl-cb is-done" aria-label="已勾选">☑</span>'
                    : it.checkbox === false
                      ? '<span class="pl-cb" aria-label="未勾选">☐</span>'
                      : '';
                return `<li class="pl-li${indentCls}">${cbHtml}<span class="pl-li-body">${renderPipelineTokens(it.tokens)}</span></li>`;
              })
              .join('')}</${tag}>`;
          }
          default:
            return '';
        }
      })
      .join('');
  }

  function renderPipelineTab() {
    if (ui.plLoading && !ui.plData) {
      el.footerCount.textContent = '正在只读加载流水线镜像…';
      return '<div class="empty-state">正在只读读取本地本地流水线 Mini 镜像…</div>';
    }
    if (ui.plError && !ui.plData) {
      el.footerCount.textContent = '流水线镜像读取异常';
      return `<div class="empty-state"><div>读取本地镜像失败：${esc(ui.plError)}</div><button class="mini-action-btn" data-pl-view="board">重试查看 BOARD.md</button></div>`;
    }

    const pd = ui.plData;
    if (!pd) {
      el.footerCount.textContent = '--';
      return '<div class="empty-state"><button class="mini-action-btn" data-pl-view="board">查看本地流水线镜像</button></div>';
    }

    const summary = pd.summary || {};
    const st = summary.status?.state || 'missing';
    const tone = pipelineToneForState(st);
    const intakeFiles = pd.intakeFiles || [];
    const readableIntakes = intakeFiles.filter((f) => f.readable);
    const activeDoc = pd.activeDoc || {};
    const activeKind = activeDoc.kind || ui.plDoc || 'board';
    const selectedFile = activeKind === 'intake' ? activeDoc.file || ui.plFile || readableIntakes[0]?.file || '' : ui.plFile || readableIntakes[0]?.file || '';

    const currentIdx = readableIntakes.findIndex((f) => f.file === selectedFile);
    const newerItem = currentIdx > 0 ? readableIntakes[currentIdx - 1] : null;
    const olderItem = currentIdx >= 0 && currentIdx < readableIntakes.length - 1 ? readableIntakes[currentIdx + 1] : null;

    const statusBannerHtml = `
      <section class="pl-status-card ${tone.card}" aria-label="流水线镜像状态与日期">
        <div class="pl-status-head">
          <div class="pl-status-title">
            <span class="dot ${tone.dot}"></span>
            <span>本地流水线 · Mini 镜像</span>
          </div>
          <span class="micro-badge ${tone.badge}">${esc(summary.status?.label || '未知')}</span>
        </div>
        <div class="pl-meta-grid">
          <div class="pl-meta-cell">
            <span class="pl-meta-label">镜像日期</span>
            <span class="pl-meta-val">${esc(summary.mirrorDate || '未知')}</span>
          </div>
          <div class="pl-meta-cell">
            <span class="pl-meta-label">最新分拣单</span>
            <span class="pl-meta-val">${esc(summary.latestIntakeDate || '暂无')}</span>
          </div>
          <div class="pl-meta-cell">
            <span class="pl-meta-label">可读分拣单</span>
            <span class="pl-meta-val">${summary.intakeCount ?? 0} 份</span>
          </div>
        </div>
        <div class="pl-status-note">
          ${summary.mirrorUpdatedLabel ? `镜像文件时间：${esc(summary.mirrorUpdatedLabel)} · ` : ''}本次读取：${esc(summary.readAtLabel || '--')}（只读白名单：BOARD.md 与 01-intake 严格日期分拣单，不读原库/日志、不另开刷新）
        </div>
        ${
          st !== 'ok'
            ? `<div class="pl-alert-box ${tone.card}">${esc(summary.status?.message || '')}</div>`
            : ''
        }
        ${ui.plError ? `<div class="pl-alert-box is-danger">${esc(ui.plError)}</div>` : ''}
      </section>
    `;

    const segHtml = `
      <div class="pl-seg-switch" role="tablist" aria-label="流水线文档切换">
        <button type="button" class="pl-seg-btn ${activeKind === 'board' ? 'active' : ''}" data-pl-view="board" role="tab" aria-selected="${activeKind === 'board'}">
          <span>总看板 BOARD.md</span>
        </button>
        <button type="button" class="pl-seg-btn ${activeKind === 'intake' ? 'active' : ''}" data-pl-view="intake" role="tab" aria-selected="${activeKind === 'intake'}">
          <span>分拣单 01-intake</span>
          <span class="kb-seg-count">${summary.intakeCount ?? 0}</span>
        </button>
      </div>
    `;

    let dateNavHtml = '';
    if (intakeFiles.length > 0) {
      const optionsHtml = intakeFiles
        .map((f) => {
          const suffix = !f.readable ? '（不可读）' : f.empty ? '（空）' : '';
          return `<option value="${esc(f.file)}" ${f.file === selectedFile ? 'selected' : ''}>${esc(f.date)} · ${esc(f.file)}${suffix}</option>`;
        })
        .join('');
      const quickDatesHtml = intakeFiles
        .slice(0, 8)
        .map((f) => {
          const isAct = activeKind === 'intake' && f.file === selectedFile;
          const badCls = !f.readable ? 'is-unreadable' : '';
          return `<button type="button" class="pl-date-chip ${isAct ? 'active' : ''} ${badCls}" data-pl-select-file="${esc(f.file)}">${esc(f.date.slice(5))}${!f.readable ? '!' : ''}</button>`;
        })
        .join('');
      dateNavHtml = `
        <section class="pl-date-bar" aria-label="按日期浏览分拣单">
          <div class="pl-date-row">
            <select class="pl-date-select" data-pl-date-select="1" aria-label="按日期选择 01-intake 分拣单">${optionsHtml}</select>
            ${
              activeKind === 'intake'
                ? `<div class="pl-date-steppers">
                    <button type="button" class="mini-action-btn" data-pl-select-file="${esc(olderItem?.file || '')}" ${olderItem ? '' : 'disabled'}>较早</button>
                    <button type="button" class="mini-action-btn" data-pl-select-file="${esc(newerItem?.file || '')}" ${newerItem ? '' : 'disabled'}>较新</button>
                  </div>`
                : ''
            }
          </div>
          <div class="pl-date-chips">${quickDatesHtml}</div>
        </section>
      `;
    } else if (activeKind === 'intake') {
      dateNavHtml = `<div class="pl-date-empty">01-intake 暂无可按日期浏览的严格日期分拣单。</div>`;
    }

    let docBodyHtml = '';
    if (ui.plLoading) {
      docBodyHtml = '<div class="pl-state-box">正在读取目标文档…</div>';
    } else if (activeDoc.state !== 'ok') {
      const boxTone = activeDoc.state === 'unreadable' || activeDoc.state === 'missing' ? 'is-danger' : 'is-warn';
      docBodyHtml = `
        <div class="pl-state-box ${boxTone}" data-pl-doc-state="${esc(activeDoc.state || 'empty')}">
          <div class="pl-state-title">${
            activeDoc.state === 'missing'
              ? '目标文件缺失'
              : activeDoc.state === 'unreadable'
                ? '目标文件不可读'
                : '暂无可展示内容'
          }</div>
          <div class="pl-state-desc">${esc(activeDoc.error || summary.status?.message || '当前文档无内容。')}</div>
        </div>
      `;
    } else {
      docBodyHtml = `<div class="pl-md-body" data-pl-doc-state="ok">${renderPipelineBlocks(activeDoc.blocks)}</div>`;
    }

    const docCardHtml = `
      <article class="pl-doc-card" aria-label="流水线文档只读正文">
        <div class="pl-doc-head">
          <div class="pl-doc-path-group">
            <span class="pl-doc-path">${esc(activeDoc.relPath || (activeKind === 'board' ? 'BOARD.md' : '01-intake'))}</span>
            ${activeDoc.mtimeLabel ? `<span class="pl-doc-time">${esc(activeDoc.mtimeLabel.slice(5))}</span>` : ''}
          </div>
          <div class="pl-doc-head-actions">
            ${
              activeDoc.stats?.blockedLinkCount
                ? `<span class="micro-badge neutral">已屏蔽范围外 ${activeDoc.stats.blockedLinkCount}</span>`
                : ''
            }
            ${
              activeKind === 'intake'
                ? '<button type="button" class="mini-action-btn" data-pl-view="board">← BOARD.md</button>'
                : ''
            }
          </div>
        </div>
        ${docBodyHtml}
      </article>
    `;

    el.footerCount.textContent = `流水线镜像 · ${activeDoc.relPath || '只读'} · 分拣单 ${summary.intakeCount ?? 0} 份`;
    return statusBannerHtml + segHtml + dateNavHtml + docCardHtml;
  }

  function renderGroup(title, tone, cardsHtml, count) {
    return `
      <div class="group-section">
        <div class="group-header ${tone}"><span>${esc(title)}</span><span>${count}</span></div>
        ${cardsHtml}
      </div>
    `;
  }

  function renderList() {
    // Replacing the list during composition would lose the user's unsaved input.
    if (glanceFocused()) return;
    if (!ui.data) {
      el.taskList.innerHTML = `<div class="empty-state">${ui.loadError ? '数据加载失败，请点击右上角刷新重试' : '正在读取本地真实数据…'}</div>`;
      el.footerCount.textContent = '--';
      return;
    }

    const d = ui.data;
    let html = '';
    let shown = 0;

    if (ui.tab === 'knowledge') {
      html = renderKnowledgeTab();
    } else if (ui.tab === 'pipeline') {
      html = renderPipelineTab();
    } else if (ui.tab === 'explore') {
      const items = (d.exploreItems || []).filter(
        (x) =>
          (ui.project === 'all' || x.project === ui.project) &&
          matchesSearch([x.title, x.project, x.coreQuestion, x.nextStep].join(' '))
      );
      shown = items.length;
      html = items.length
        ? renderGroup('探索研究（仅本人定期复盘）', 'is-explore', items.map(renderExploreCard).join(''), items.length)
        : '<div class="empty-state">暂无探索研究项</div>';
      el.footerCount.textContent = `显示 ${shown} / ${d.exploreItems.length}`;
    } else if (ui.tab === 'agent') {
      const agents = (d.agentRecords || []).filter((a) =>
        matchesSearch([a.title, a.nodeLabel, a.chatTitle, a.latestEvidence, a.workerAgent].join(' '))
      );
      const active = agents.filter((a) => a.isActive || a.needsDecision);
      const finished = agents.filter((a) => !a.isActive && !a.needsDecision);
      const sessions = (d.sessions || []).filter((s) =>
        matchesSearch([s.title, s.nodeLabel, s.lastAsked, s.lastSaid].join(' '))
      );
      shown = agents.length;
      if (active.length) html += renderGroup('进行中 / 待决策', 'is-agent', active.map(renderAgentCard).join(''), active.length);
      if (finished.length) html += renderGroup('近期完成 / 失败记录', '', finished.map(renderAgentCard).join(''), finished.length);
      if (sessions.length) html += renderGroup('跨会话入口（Mac / Mini）', '', sessions.map(renderSessionCard).join(''), sessions.length);
      if (!html) html = '<div class="empty-state">当前无可读智能体或会话记录</div>';
      el.footerCount.textContent = `智能体 ${shown} · 会话 ${sessions.length}`;
    } else if (ui.tab === 'conflicts') {
      const confs = (d.conflicts || []).filter(
        (c) => (ui.project === 'all' || c.project === ui.project) && matchesSearch([c.title, c.summary, c.project, c.fieldLabel].join(' '))
      );
      const macOnly = (d.macOnlyReminders || []).filter((r) =>
        matchesSearch([r.title, r.project, r.ownerDisplay, r.body].join(' '))
      );
      const obsOnlySet = new Set(d.obsidianOnlyIds || []);
      const obsOnly = (d.openTasks || []).filter(
        (t) => obsOnlySet.has(t.id) && (ui.project === 'all' || t.project === ui.project) && matchesSearch([t.title, t.project].join(' '))
      );
      const ignoredConfs = d.ignoredConflicts || [];
      const ignoredMac = d.ignoredMacOnlyReminders || [];
      const ignoredTotal = ignoredConfs.length + ignoredMac.length;
      const recConfs = confs.filter((c) => Boolean(c.recommendedAction));
      const ops = d.opsHistory || [];

      const toolbarHtml = `
        <div class="conflict-toolbar">
          <div class="conflict-toolbar-left">
            <button class="action-btn" data-select-all-rec="1" ${recConfs.length ? '' : 'disabled'}>勾选全部推荐 (${recConfs.length})</button>
            <button class="action-btn primary" data-preview-batch="1" ${ui.selectedConflicts.size ? '' : 'disabled'}>预览所选 (${ui.selectedConflicts.size})</button>
          </div>
          <div class="conflict-toolbar-right">
            <button class="action-btn ${ui.showIgnored ? 'primary' : ''}" data-toggle-ignored="1">已忽略 (${ignoredTotal})</button>
            <button class="action-btn ${ui.showHistory ? 'primary' : ''}" data-toggle-history="1">记录 (${ops.length})</button>
          </div>
        </div>
      `;

      html += toolbarHtml;

      if (ui.showHistory) {
        html += renderGroup('本地操作记录（含前后值与安全撤销）', '', renderHistorySection(ops), ops.length);
      }
      if (ui.showIgnored && ignoredTotal > 0) {
        const igCards =
          ignoredConfs.map((c) => renderConflictCard(c, { isIgnored: true })).join('') +
          ignoredMac.map((r) => renderMacOnlyCard(r, { isIgnored: true })).join('');
        html += renderGroup('已暂时忽略（任一端差异变化自动重新提示）', '', igCards, ignoredTotal);
      }

      const liveConfById = new Map(confs.map((c) => [c.id, c]));
      const orderedConflictSlots = [];
      const seenSlots = new Set();
      for (const id of ui.conflictOrderSnapshot) {
        if (liveConfById.has(id)) {
          orderedConflictSlots.push({ mode: 'live', item: liveConfById.get(id) });
          seenSlots.add(id);
        } else if (ui.settledItems.has(id) && ui.settledItems.get(id).kind === 'conflict') {
          orderedConflictSlots.push({ mode: 'settled', item: ui.settledItems.get(id) });
          seenSlots.add(id);
        }
      }
      for (const c of confs) {
        if (!seenSlots.has(c.id)) {
          orderedConflictSlots.push({ mode: 'live', item: c });
          seenSlots.add(c.id);
        }
      }
      for (const s of ui.settledItems.values()) {
        if (s.kind === 'conflict' && !seenSlots.has(s.id)) {
          orderedConflictSlots.push({ mode: 'settled', item: s });
          seenSlots.add(s.id);
        }
      }

      shown = confs.length + macOnly.length + obsOnly.length;
      if (orderedConflictSlots.length) {
        const cardsHtml = orderedConflictSlots
          .map((slot) => (slot.mode === 'settled' ? renderSettledConflictCard(slot.item) : renderConflictCard(slot.item)))
          .join('');
        html += renderGroup('待处理双端冲突（按字段对比·原位留结果）', 'is-urgent', cardsHtml, confs.length);
      }
      const settledMacOnly = Array.from(ui.settledItems.values()).filter((s) => s.kind === 'mac_only');
      if (macOnly.length || settledMacOnly.length) {
        const macHtml =
          macOnly.map((r) => renderMacOnlyCard(r)).join('') +
          settledMacOnly.map((s) => renderSettledConflictCard(s)).join('');
        html += renderGroup('仅 Mac 提醒独有（需确认项目后导入或保留）', 'is-warn', macHtml, macOnly.length);
      }
      if (obsOnly.length || Array.from(ui.settledTaskStatus.values()).some((s) => s.tab === 'conflicts' && s.groupKey === 'obsidian_only')) {
        html += renderTaskGroupWithSettled(
          '仅 Obsidian 未完成（可选择补建提醒或保留）',
          '',
          'obsidian_only',
          obsOnly,
          { showCreateMacBtn: true }
        );
      }
      if (!shown && !ui.showHistory && !ui.showIgnored) {
        html += '<div class="empty-state">双端已对齐，暂无待处理冲突或独有项</div>';
      }
      el.footerCount.textContent = `冲突 ${confs.length} · Mac独有 ${macOnly.length} · 记录 ${ops.length}`;
    } else if (ui.tab === 'done') {
      const doneSearchFields = (t) =>
        [
          t.title,
          t.project,
          t.ownerDisplay,
          t.latestCloseout?.sourceLabel,
          t.latestCloseout?.context,
          t.latestCloseout?.text
        ]
          .filter(Boolean)
          .join(' ');
      const todayObs = (d.doneTodayTasks || []).filter(
        (t) => (ui.project === 'all' || t.project === ui.project) && matchesSearch(doneSearchFields(t))
      );
      const todayAg = (d.agentRecords || []).filter(
        (a) => a.completedToday && matchesSearch([a.title, a.nodeLabel].join(' '))
      );
      const recent = (d.recentDoneTasks || []).filter(
        (t) => (ui.project === 'all' || t.project === ui.project) && matchesSearch(doneSearchFields(t))
      );
      shown = todayObs.length + todayAg.length;
      const todayGroupHtml = renderTaskGroupWithSettled(`今日完成任务（${d.metrics.todayYmd}）`, 'is-ok', 'done_today', todayObs);
      html += todayGroupHtml || `<div class="empty-state">今日（${esc(d.metrics.todayYmd)}）尚无已勾选完成的 Obsidian 任务</div>`;
      if (todayAg.length) html += renderGroup('今日完成智能体 Item', 'is-agent', todayAg.map(renderAgentCard).join(''), todayAg.length);
      html += renderTaskGroupWithSettled('近期已完成归档', '', 'done_recent', recent);
      el.footerCount.textContent = `今日完成 ${shown} · 近期归档 ${recent.length}`;
    } else {
      const list = filterOpenTasks(d.openTasks || []);
      const decisionAgents =
        ui.tab === 'decision'
          ? (d.agentRecords || []).filter((a) => a.needsDecision && matchesSearch([a.title, a.question || ''].join(' ')))
          : [];
      shown = list.length + decisionAgents.length;

      if (ui.tab === 'decision') {
        if (decisionAgents.length) html += renderGroup('Orca 智能体待你拍板', 'is-warn', decisionAgents.map(renderAgentCard).join(''), decisionAgents.length);
        html += renderTaskGroupWithSettled('任务页待确认 / 冲突 / 待指派', 'is-warn', 'decision_tasks', list);
      } else {
        // 仅在默认总览（无二次聚焦过滤）时于顶部展示轻量「知识库入口卡」与「本地流水线镜像入口卡」，不干扰聚焦筛选与任务操作
        if (ui.tab === 'all' && !ui.quickFilter && !ui.ownerSubFilter && ui.project === 'all' && ui.due === 'all' && !ui.search.trim()) {
          html += renderHomeKnowledgeEntry(d.knowledgeSummary);
          html += renderHomePipelineEntry(d.pipelineMirrorSummary);
        }
        const gOverdue = list.filter((t) => t.dueBucket === 'overdue');
        const gToday = list.filter((t) => t.dueBucket === 'today');
        const gWeek = list.filter((t) => t.dueBucket === 'week');
        const gLater = list.filter((t) => t.dueBucket === 'later');
        const gNone = list.filter((t) => t.dueBucket === 'none' && !t.isHeld);
        const gHeld = list.filter((t) => t.dueBucket === 'none' && t.isHeld);

        html += renderTaskGroupWithSettled('逾期优先处理', 'is-urgent', 'overdue', gOverdue);
        html += renderTaskGroupWithSettled('今日行动', 'is-warn', 'today', gToday);
        html += renderTaskGroupWithSettled('近 7 日推进', '', 'week', gWeek);
        html += renderTaskGroupWithSettled('后续排期', '', 'later', gLater);
        html += renderTaskGroupWithSettled('无明确截止日', '', 'none', gNone);
        html += renderTaskGroupWithSettled('已挂起（不再催办）', '', 'held', gHeld);
      }
      if (!html) {
        html = '<div class="empty-state"><div>当前筛选下暂无任务</div><button class="mini-action-btn" data-clear-all="1">清除筛选</button></div>';
      }
      el.footerCount.textContent = `显示 ${shown} / ${d.metrics.openTotal}`;
    }

    el.taskList.innerHTML = html;
    const anyExp = el.taskList.querySelector('.task-card.expanded');
    el.btnExpandToggle.textContent = anyExp ? '全部折叠' : '展开首项';
  }

  function render() {
    renderHeader();
    renderKPI();
    renderTabsAndFilters();
    renderBanners();
    renderList();
  }

  function clearFilters() {
    if (ui.tab === 'knowledge') {
      ui.kbProject = 'all';
      ui.kbEvidence = 'all';
      ui.kbSearch = '';
      el.searchInput.value = '';
      render();
      return;
    }
    ui.ownerSubFilter = null;
    ui.quickFilter = null;
    ui.project = 'all';
    ui.due = 'all';
    ui.search = '';
    el.searchInput.value = '';
    render();
  }

  // =========================================================================
  // Event Listeners
  // =========================================================================
  el.btnDiagToggle.addEventListener('click', () => {
    ui.diagOpen = !ui.diagOpen;
    renderHeader();
  });

  el.healthItems.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-health]');
    if (!btn) return;
    const h = btn.dataset.health;
    if (h === 'diag') {
      ui.diagOpen = !ui.diagOpen;
      renderHeader();
    } else if (h === 'conflicts') {
      ui.tab = 'conflicts';
      render();
    } else if (h === 'agent') {
      ui.tab = 'agent';
      render();
    } else if (h === 'knowledge') {
      openKnowledgeTab('recent');
    } else if (h === 'pipeline') {
      openPipelineTab({ doc: 'board' });
    }
  });

  el.btnManualRefresh.addEventListener('click', () => {
    fetchBoard({ force: true });
    if (ui.tab === 'knowledge' || ui.kbData) fetchKnowledge({ force: true });
    if (ui.tab === 'pipeline') fetchPipelineMirror({ doc: ui.plDoc, file: ui.plFile });
  });
  el.btnAutoRefresh.addEventListener('click', () => {
    ui.autoRefresh = !ui.autoRefresh;
    scheduleAutoRefresh();
    renderHeader();
    showToast(ui.autoRefresh ? '已开启 45 秒自动刷新' : '已暂停自动刷新');
  });

  el.btnSearchToggle.addEventListener('click', () => {
    ui.searchOpen = !ui.searchOpen;
    renderTabsAndFilters();
    if (ui.searchOpen) el.searchInput.focus();
  });

  el.searchInput.addEventListener('input', (e) => {
    if (ui.tab === 'knowledge') {
      ui.kbSearch = e.target.value;
    } else {
      ui.search = e.target.value;
    }
    render();
  });

  el.btnSearchClear.addEventListener('click', () => {
    if (ui.tab === 'knowledge') ui.kbSearch = '';
    else ui.search = '';
    el.searchInput.value = '';
    render();
  });

  el.btnThemeToggle.addEventListener('click', () => {
    const html = document.documentElement;
    const next = html.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
    html.setAttribute('data-theme', next);
    try { localStorage.setItem('orca-local-board-theme', next); } catch { /* ignore */ }
  });

  el.kpiBreakdown.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-owner-jump]');
    if (!btn) return;
    const target = btn.dataset.ownerJump;
    if (target === 'me') { ui.tab = 'me'; ui.ownerSubFilter = null; }
    else if (target === 'follow') { ui.tab = 'follow'; ui.ownerSubFilter = null; }
    else if (target === 'unassigned') {
      ui.tab = 'all';
      ui.ownerSubFilter = ui.ownerSubFilter === 'unassigned' ? null : 'unassigned';
    }
    render();
  });

  el.quickPills.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-quick]');
    if (!btn) return;
    const q = btn.dataset.quick;
    if (['agent', 'explore', 'conflicts', 'done'].includes(ui.tab)) ui.tab = 'all';
    ui.quickFilter = ui.quickFilter === q ? null : q;
    render();
  });

  el.tabGrid.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-tab]');
    if (!btn) return;
    const nextTab = btn.dataset.tab;
    ui.tab = nextTab;
    ui.ownerSubFilter = null;
    if (['agent', 'explore', 'conflicts', 'done', 'knowledge', 'pipeline'].includes(ui.tab)) ui.quickFilter = null;
    render();
    if (nextTab === 'knowledge') fetchKnowledge({ force: false });
    if (nextTab === 'pipeline') fetchPipelineMirror({ doc: ui.plDoc || 'board', file: ui.plFile || null });
  });

  el.projectFilter.addEventListener('change', (e) => {
    if (ui.tab === 'knowledge') ui.kbProject = e.target.value;
    else ui.project = e.target.value;
    render();
  });
  el.dueFilter.addEventListener('change', (e) => {
    if (ui.tab === 'knowledge') ui.kbEvidence = e.target.value;
    else ui.due = e.target.value;
    render();
  });
  el.btnClearFilters.addEventListener('click', clearFilters);

  el.btnExpandToggle.addEventListener('click', () => {
    if (ui.tab === 'knowledge') {
      const anyExp = el.taskList.querySelector('.task-card.expanded');
      if (anyExp) ui.kbExpandedIds.clear();
      else {
        const first = el.taskList.querySelector('[data-toggle-kb]');
        if (first) ui.kbExpandedIds.add(first.dataset.toggleKb);
      }
      renderList();
      return;
    }
    const anyExp = el.taskList.querySelector('.task-card.expanded');
    if (anyExp) ui.expandedIds.clear();
    else {
      const first = el.taskList.querySelector('[data-toggle-card]');
      if (first) ui.expandedIds.add(first.dataset.toggleCard);
    }
    renderList();
  });

  // Preview sheet controls
  el.btnPreviewClose.addEventListener('click', closePreviewSheet);
  el.btnPreviewCancel.addEventListener('click', closePreviewSheet);
  el.btnPreviewConfirm.addEventListener('click', confirmAndApplyPreview);
  el.previewBackdrop.addEventListener('click', (e) => {
    if (e.target === el.previewBackdrop) closePreviewSheet();
  });

  // Send-to-Mac-Home sheet controls
  el.btnStartTaskClose.addEventListener('click', closeStartTaskSheet);
  el.startTaskBackdrop.addEventListener('click', (e) => {
    if (e.target === el.startTaskBackdrop) closeStartTaskSheet();
  });
  el.startTaskBody.addEventListener('click', (e) => {
    if (!ui.startTaskSheet) return;
    if (e.target.closest('#btnResetDraft')) {
      ui.startTaskSheet.draft = buildMacHomeTaskDraft(ui.startTaskSheet.task, ui.startTaskSheet.correlationId, {
        isContinuation: ui.startTaskSheet.isContinuation
      });
      ui.startTaskSheet.error = null;
      renderStartTaskSheet();
      return;
    }
    if (e.target.closest('#btnGuardLocateHome')) {
      postJump('/api/open/mac-home', {});
      return;
    }
    if (e.target.closest('#btnGuardLocateExec')) {
      postJump('/api/open/execution', { taskId: ui.startTaskSheet.task.id });
    }
  });
  el.startTaskBody.addEventListener('change', (e) => {
    if (ui.startTaskSheet && e.target.id === 'chkForceResend') {
      ui.startTaskSheet.forceResendChecked = Boolean(e.target.checked);
      renderStartTaskSheet();
    }
  });
  el.startTaskBody.addEventListener('input', (e) => {
    if (ui.startTaskSheet && e.target.id === 'startDraftInput') {
      ui.startTaskSheet.draft = e.target.value;
    }
  });
  el.startTaskFoot.addEventListener('click', async (e) => {
    if (!ui.startTaskSheet) return;
    if (e.target.closest('#btnCopyDraftOnly')) {
      try {
        if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(ui.startTaskSheet.draft);
        showToast('已复制任务草稿到剪贴板');
      } catch {
        showToast('请手动全选上方草稿复制');
      }
      return;
    }
    if (e.target.closest('#btnFocusMacHome')) {
      postJump('/api/open/mac-home', {});
      return;
    }
    if (e.target.closest('#btnConfirmSendMacHome')) {
      executeSendToMacHome();
    }
  });

  // Delegated changes (checkboxes & Mac-only project dropdown)
  el.taskList.addEventListener('change', (e) => {
    const cb = e.target.closest('[data-select-conflict]');
    if (cb) {
      const id = cb.dataset.selectConflict;
      const c = (ui.data?.conflicts || []).find((x) => x.id === id);
      if (cb.checked && c && c.recommendedAction) {
        ui.selectedConflicts.set(id, { id, action: c.recommendedAction, expectedFingerprint: c.fingerprint });
      } else {
        ui.selectedConflicts.delete(id);
      }
      renderList();
      return;
    }
    const sel = e.target.closest('[data-maconly-project]');
    if (sel) {
      ui.macOnlyProjectPick.set(sel.dataset.maconlyProject, sel.value);
      return;
    }
    const plDateSel = e.target.closest('[data-pl-date-select]');
    if (plDateSel && plDateSel.value) {
      fetchPipelineMirror({ doc: 'intake', file: plDateSel.value });
    }
  });

  el.taskList.addEventListener('click', (e) => {
    const copyTitle = e.target.closest('[data-copy-title]');
    if (copyTitle) {
      e.stopPropagation();
      return copyTaskTitle(copyTitle);
    }

    if (e.target.closest('[data-clear-all]')) { clearFilters(); return; }

    const openKbView = e.target.closest('[data-open-kb-view]');
    if (openKbView) {
      e.stopPropagation();
      openKnowledgeTab(openKbView.dataset.openKbView || 'recent');
      return;
    }

    const openPlEntry = e.target.closest('[data-open-pipeline]');
    if (openPlEntry) {
      e.stopPropagation();
      openPipelineTab({ doc: openPlEntry.dataset.openPipeline || 'board' });
      return;
    }

    const plViewBtn = e.target.closest('[data-pl-view]');
    if (plViewBtn) {
      e.stopPropagation();
      const targetDoc = plViewBtn.dataset.plView === 'intake' ? 'intake' : 'board';
      fetchPipelineMirror({ doc: targetDoc, file: targetDoc === 'intake' ? ui.plFile : null });
      return;
    }

    const plSelectFileBtn = e.target.closest('[data-pl-select-file]');
    if (plSelectFileBtn && !plSelectFileBtn.disabled && plSelectFileBtn.dataset.plSelectFile) {
      e.stopPropagation();
      fetchPipelineMirror({ doc: 'intake', file: plSelectFileBtn.dataset.plSelectFile });
      return;
    }

    const plJumpDocBtn = e.target.closest('[data-pl-jump-doc]');
    if (plJumpDocBtn) {
      e.stopPropagation();
      const targetDoc = plJumpDocBtn.dataset.plJumpDoc === 'intake' ? 'intake' : 'board';
      const targetFile = plJumpDocBtn.dataset.plJumpFile || null;
      const targetAnchor = plJumpDocBtn.dataset.plJumpAnchor || null;
      fetchPipelineMirror({ doc: targetDoc, file: targetFile, anchor: targetAnchor });
      return;
    }

    const plJumpAnchorBtn = e.target.closest('[data-pl-jump-anchor]');
    if (plJumpAnchorBtn) {
      e.stopPropagation();
      const hit = scrollToPipelineAnchor(plJumpAnchorBtn.dataset.plJumpAnchor);
      if (!hit) showToast('当前文档内未找到对应小节锚点');
      return;
    }

    const kbSub = e.target.closest('[data-kb-sub]');
    if (kbSub) {
      e.stopPropagation();
      ui.kbSubView = kbSub.dataset.kbSub;
      renderList();
      return;
    }

    if (e.target.closest('[data-refresh-kb]')) {
      e.stopPropagation();
      fetchKnowledge({ force: true });
      return;
    }

    const openKbObs = e.target.closest('[data-open-kb-obsidian]');
    if (openKbObs) {
      e.stopPropagation();
      postJump('/api/open/knowledge', { itemId: openKbObs.dataset.openKbObsidian });
      return;
    }

    const openKbSpecial = e.target.closest('[data-open-kb-special]');
    if (openKbSpecial) {
      e.stopPropagation();
      postJump('/api/open/knowledge', { special: openKbSpecial.dataset.openKbSpecial });
      return;
    }

    const copyKbPath = e.target.closest('[data-copy-kb-path]');
    if (copyKbPath) {
      e.stopPropagation();
      const p = copyKbPath.dataset.copyKbPath;
      if (navigator.clipboard?.writeText) {
        navigator.clipboard.writeText(p).then(() => showToast(`已复制相对路径：${p}`)).catch(() => showToast(p));
      } else {
        showToast(p);
      }
      return;
    }

    const toggleKb = e.target.closest('[data-toggle-kb]');
    if (toggleKb) {
      const id = toggleKb.dataset.toggleKb;
      if (ui.kbExpandedIds.has(id)) ui.kbExpandedIds.delete(id);
      else ui.kbExpandedIds.add(id);
      renderList();
      return;
    }

    if (e.target.closest('[data-select-all-rec]')) {
      const recs = (ui.data?.conflicts || []).filter(
        (c) => Boolean(c.recommendedAction) && (ui.project === 'all' || c.project === ui.project)
      );
      const allSelected = recs.length > 0 && recs.every((c) => ui.selectedConflicts.has(c.id));
      if (allSelected) {
        recs.forEach((c) => ui.selectedConflicts.delete(c.id));
      } else {
        recs.forEach((c) =>
          ui.selectedConflicts.set(c.id, { id: c.id, action: c.recommendedAction, expectedFingerprint: c.fingerprint })
        );
      }
      renderList();
      return;
    }

    if (e.target.closest('[data-preview-batch]')) {
      openConfirmPreview(Array.from(ui.selectedConflicts.values()));
      return;
    }

    if (e.target.closest('[data-toggle-history]')) {
      ui.showHistory = !ui.showHistory;
      renderList();
      return;
    }

    if (e.target.closest('[data-toggle-ignored]')) {
      ui.showIgnored = !ui.showIgnored;
      renderList();
      return;
    }

    const singleApply = e.target.closest('[data-single-apply]');
    if (singleApply) {
      const id = singleApply.dataset.singleApply;
      const action = singleApply.dataset.applyAction;
      const c = (ui.data?.conflicts || []).find((x) => x.id === id);
      if (c) openConfirmPreview([{ id, action, expectedFingerprint: c.fingerprint }]);
      return;
    }

    const importBtn = e.target.closest('[data-import-maconly]');
    if (importBtn) {
      const id = importBtn.dataset.importMaconly;
      const r = (ui.data?.macOnlyReminders || []).find((x) => x.id === id);
      const targetProject = ui.macOnlyProjectPick.has(id)
        ? ui.macOnlyProjectPick.get(id)
        : r?.suggestedProject || '';
      if (!targetProject) {
        showToast('请先在下拉框中明确选择目标项目');
        return;
      }
      openConfirmPreview([{ id, action: 'import_mac_to_obsidian', targetProject, expectedFingerprint: r?.fingerprint }]);
      return;
    }

    const createMacBtn = e.target.closest('[data-create-mac-from-obs]');
    if (createMacBtn) {
      e.stopPropagation();
      openConfirmPreview([{ id: createMacBtn.dataset.createMacFromObs, action: 'create_mac_from_obsidian' }]);
      return;
    }

    const ignoreBtn = e.target.closest('[data-ignore-item]');
    if (ignoreBtn) { handleIgnore(ignoreBtn.dataset.ignoreItem, false); return; }

    const unignoreBtn = e.target.closest('[data-unignore-item]');
    if (unignoreBtn) { handleIgnore(unignoreBtn.dataset.unignoreItem, true); return; }

    const undoBtn = e.target.closest('[data-undo-op]');
    if (undoBtn) {
      handleUndo(undoBtn.dataset.undoOp, undoBtn.dataset.undoSettled || null, undoBtn.dataset.undoTaskStatus || null);
      return;
    }

    const toggleTaskDoneBtn = e.target.closest('[data-task-toggle-done]');
    if (toggleTaskDoneBtn) {
      e.stopPropagation();
      const targetId = toggleTaskDoneBtn.dataset.taskToggleDone;
      const targetDone = toggleTaskDoneBtn.dataset.targetDone === '1';
      if (targetDone && !e.shiftKey && ui.writeCapabilities?.supportsCloseoutBackfill) {
        openCloseoutSheet(targetId, { mode: 'close' });
      } else {
        handleTaskStatusUpdate(targetId, targetDone, {
          useControlled: Boolean(!targetDone && ui.writeCapabilities?.supportsControlledUpdate)
        });
      }
      return;
    }

    const backfillBtn = e.target.closest('[data-open-backfill]');
    if (backfillBtn) {
      e.stopPropagation();
      openCloseoutSheet(backfillBtn.dataset.openBackfill, { mode: 'backfill' });
      return;
    }

    const rollbackTaskBtn = e.target.closest('[data-rollback-task-op]');
    if (rollbackTaskBtn) {
      e.stopPropagation();
      handleRollbackTaskOp(rollbackTaskBtn.dataset.rollbackTaskId, rollbackTaskBtn.dataset.rollbackTaskOp);
      return;
    }

    const retryTaskSideBtn = e.target.closest('[data-retry-task-side]');
    if (retryTaskSideBtn) {
      e.stopPropagation();
      const s = ui.settledTaskStatus.get(retryTaskSideBtn.dataset.retryTaskSide);
      if (s?.retrySide) {
        handleTaskStatusUpdate(s.taskId, s.targetDone, {
          onlySide: s.retrySide.onlySide,
          retrySidePayload: s.retrySide
        });
      }
      return;
    }

    const dismissTaskStatusBtn = e.target.closest('[data-dismiss-task-status]');
    if (dismissTaskStatusBtn) {
      e.stopPropagation();
      ui.settledTaskStatus.delete(dismissTaskStatusBtn.dataset.dismissTaskStatus);
      preserveScroll(() => renderList());
      return;
    }

    if (e.target.closest('[data-jump-conflicts]')) {
      e.stopPropagation();
      ui.tab = 'conflicts';
      render();
      return;
    }

    const dismissBtn = e.target.closest('[data-dismiss-settled]');
    if (dismissBtn) {
      ui.settledItems.delete(dismissBtn.dataset.dismissSettled);
      preserveScroll(() => renderList());
      return;
    }

    const retryBtn = e.target.closest('[data-retry-settled]');
    if (retryBtn) {
      const s = ui.settledItems.get(retryBtn.dataset.retrySettled);
      if (s?.retryRequest) {
        ui.settledItems.delete(s.id);
        openConfirmPreview([s.retryRequest]);
      }
      return;
    }

    const obsBtn = e.target.closest('[data-open-obsidian]');
    if (obsBtn) { e.stopPropagation(); postJump('/api/open/task', { taskId: obsBtn.dataset.openObsidian, target: 'obsidian' }); return; }

    const orcaSessBtn = e.target.closest('[data-open-orca-session]');
    if (orcaSessBtn) { e.stopPropagation(); postJump('/api/open/task', { taskId: orcaSessBtn.dataset.openOrcaSession, target: 'orca' }); return; }

    const directSessBtn = e.target.closest('[data-open-session-id]');
    if (directSessBtn) { e.stopPropagation(); postJump('/api/open/session', { sessionId: directSessBtn.dataset.openSessionId }); return; }

    const sendHomeBtn = e.target.closest('[data-send-mac-home]');
    if (sendHomeBtn) { e.stopPropagation(); openSendToMacHomeSheet(sendHomeBtn.dataset.sendMacHome); return; }

    const openExecTaskBtn = e.target.closest('[data-open-execution-task]');
    if (openExecTaskBtn) {
      e.stopPropagation();
      postJump('/api/open/execution', {
        taskId: openExecTaskBtn.dataset.openExecutionTask,
        locateMode: openExecTaskBtn.dataset.locateMode || 'auto'
      });
      return;
    }

    const openExecTargetBtn = e.target.closest('[data-open-execution-kind]');
    if (openExecTargetBtn) {
      e.stopPropagation();
      postJump('/api/open/execution', {
        targetKind: openExecTargetBtn.dataset.openExecutionKind,
        targetId: openExecTargetBtn.dataset.openExecutionId,
        locateMode: openExecTargetBtn.dataset.locateMode || 'auto'
      });
      return;
    }

    const linkExecBtn = e.target.closest('[data-link-execution-task]');
    if (linkExecBtn) {
      e.stopPropagation();
      handleExplicitLink(
        linkExecBtn.dataset.linkExecutionTask,
        linkExecBtn.dataset.linkExecutionKind,
        linkExecBtn.dataset.linkExecutionId
      );
      return;
    }

    const unlinkExecBtn = e.target.closest('[data-unlink-execution]');
    if (unlinkExecBtn) {
      e.stopPropagation();
      handleExplicitUnlink(unlinkExecBtn.dataset.unlinkExecution);
      return;
    }

    const retryDispatchBtn = e.target.closest('[data-retry-dispatch]');
    if (retryDispatchBtn) {
      e.stopPropagation();
      const tid = retryDispatchBtn.dataset.retryDispatch;
      const d = ui.taskDispatches.get(tid);
      openSendToMacHomeSheet(tid, { presetDraft: d?.draft || null, retryRequestId: d?.retryRequestId || null });
      return;
    }

    const copyDispatchBtn = e.target.closest('[data-copy-dispatch-draft]');
    if (copyDispatchBtn) {
      e.stopPropagation();
      const d = ui.taskDispatches.get(copyDispatchBtn.dataset.copyDispatchDraft);
      if (d?.draft && navigator.clipboard?.writeText) {
        navigator.clipboard.writeText(d.draft).then(() => showToast('已复制草稿到剪贴板')).catch(() => showToast('复制失败'));
      }
      return;
    }

    const dismissDispatchBtn = e.target.closest('[data-dismiss-dispatch]');
    if (dismissDispatchBtn) {
      e.stopPropagation();
      ui.taskDispatches.delete(dismissDispatchBtn.dataset.dismissDispatch);
      preserveScroll(() => renderList());
      return;
    }

    const remBtn = e.target.closest('[data-open-reminder]');
    if (remBtn) { e.stopPropagation(); postJump('/api/open/reminder', { reminderId: remBtn.dataset.openReminder }); return; }

    const chatBtn = e.target.closest('[data-open-chat-id]');
    if (chatBtn) {
      e.stopPropagation();
      postJump('/api/open/chat', { node: chatBtn.dataset.openChatNode, chatId: chatBtn.dataset.openChatId });
      return;
    }

    const toggle = e.target.closest('[data-toggle-card]');
    if (toggle) {
      const id = toggle.dataset.toggleCard;
      if (ui.expandedIds.has(id)) ui.expandedIds.delete(id);
      else ui.expandedIds.add(id);
      renderList();
    }
  });

  document.addEventListener('click', (e) => {
    if (e.target.closest('[data-open-mac-home]')) { e.stopPropagation(); postJump('/api/open/mac-home', {}); return; }
    if (e.target.closest('[data-request-reminders-auth]')) { handleRemindersAuthRequest(); return; }
    if (e.target.closest('[data-open-reminders-settings]')) { postJump('/api/open/reminders-settings', {}); return; }
    if (e.target.closest('[data-auth-app-identity]')) { handleAppIdentityAuth(); return; }
    if (e.target.closest('[data-switch-app-identity]')) { handleSwitchIdentityToApp(); }
  });

  if (el.btnCloseoutClose) {
    el.btnCloseoutClose.addEventListener('click', requestCloseCloseoutSheet);
  }
  if (el.closeoutBackdrop) {
    el.closeoutBackdrop.addEventListener('click', (e) => {
      if (e.target === el.closeoutBackdrop) requestCloseCloseoutSheet();
    });
  }
  if (el.closeoutBody) {
    el.closeoutBody.addEventListener('input', (e) => {
      const s = ui.closeoutSheet;
      if (!s) return;
      if (e.target.id === 'closeoutNoteInput') {
        s.note = e.target.value;
        s.idempotencyKey = makeClientIdemKey();
        s.confirmGuard = null;
        const counter = el.closeoutBody.querySelector('.start-field-label .start-hint-note');
        if (counter) counter.textContent = `${s.note.length}/400`;
        const subBtn = document.getElementById('btnCloseoutSubmit');
        if (subBtn && s.mode === 'close' && !s.submitting) {
          const todayYmd = getBoardTodayYmd();
          const hasAny = Boolean(s.note.trim() || s.source || s.context.trim() || (s.actualDoneDate && s.actualDoneDate !== todayYmd));
          subBtn.textContent = hasAny ? '保存依据并完成' : '直接完成（不补录）';
        }
      } else if (e.target.id === 'closeoutContextInput') {
        s.context = e.target.value;
        s.idempotencyKey = makeClientIdemKey();
        s.confirmGuard = null;
      } else if (e.target.id === 'closeoutActualDateInput') {
        s.actualDoneDate = e.target.value;
        s.idempotencyKey = makeClientIdemKey();
        s.confirmGuard = null;
        renderCloseoutSheet();
      }
    });
    el.closeoutBody.addEventListener('click', (e) => {
      const s = ui.closeoutSheet;
      if (!s) return;
      const srcBtn = e.target.closest('[data-closeout-source]');
      if (srcBtn) {
        const code = srcBtn.dataset.closeoutSource;
        s.source = s.source === code ? '' : code;
        s.idempotencyKey = makeClientIdemKey();
        s.confirmGuard = null;
        renderCloseoutSheet();
        return;
      }
      if (e.target.id === 'btnCloseoutRefreshSnapshot') {
        refreshCloseoutSnapshotKeepDraft();
        return;
      }
      if (e.target.id === 'btnCloseoutGuardSaveDraft') {
        saveCloseoutDraft(s.task.sourceKey, s);
        closeCloseoutSheetNow();
        showToast('已暂存关单草稿（未写入任务页）');
        preserveScroll(() => renderList());
        return;
      }
      if (e.target.id === 'btnCloseoutGuardDiscard') {
        clearCloseoutDraft(s.task.sourceKey);
        closeCloseoutSheetNow();
        showToast('已丢弃草稿');
        preserveScroll(() => renderList());
        return;
      }
      if (e.target.id === 'btnCloseoutGuardKeepEditing' || e.target.id === 'btnCloseoutGuardBackToSave') {
        s.confirmGuard = null;
        renderCloseoutSheet();
        return;
      }
      if (e.target.id === 'btnCloseoutGuardConfirmQuick') {
        submitCloseoutSheet({ skipNote: true, confirmedQuickSkip: true });
      }
    });
  }
  if (el.closeoutFoot) {
    el.closeoutFoot.addEventListener('click', (e) => {
      const s = ui.closeoutSheet;
      if (!s) return;
      if (e.target.id === 'btnCloseoutSaveDraft') {
        saveCloseoutDraft(s.task.sourceKey, s);
        closeCloseoutSheetNow();
        showToast('已暂存关单草稿（未写入任务页）');
        preserveScroll(() => renderList());
        return;
      }
      if (e.target.id === 'btnCloseoutCancel') {
        requestCloseCloseoutSheet();
        return;
      }
      if (e.target.id === 'btnCloseoutQuickDone') {
        submitCloseoutSheet({ skipNote: true, confirmedQuickSkip: false });
        return;
      }
      if (e.target.id === 'btnCloseoutSubmit') {
        submitCloseoutSheet({ skipNote: false });
      }
    });
  }
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && ui.closeoutSheet) {
      e.preventDefault();
      requestCloseCloseoutSheet();
    }
  });

  try {
    const saved = localStorage.getItem('orca-local-board-theme');
    if (saved === 'dark' || saved === 'light') document.documentElement.setAttribute('data-theme', saved);
  } catch { /* ignore */ }

  fetchBoard({ force: false });
  scheduleAutoRefresh();
})();
