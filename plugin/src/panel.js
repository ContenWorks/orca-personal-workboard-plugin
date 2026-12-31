'use strict'
const $ = (s) => document.querySelector(s)
const views = ['总览', '本人', '跟进', '待指派', '待决策', '已完成']
const owners = ['', 'me', 'follow', 'unassigned']
const filters = ['逾期', '今日', '阻塞', '挂起']
const tones = ['red', 'blue', 'gold', 'purple']
const quick = [
  (t) => !t.done && t.bucket === 'overdue',
  (t) => !t.done && t.bucket === 'today',
  (t) => !t.done && t.blocked,
  (t) => !t.done && t.held
]
const actionStateOptions = [
  ['keep', '保持当前状态'],
  ['active', '进行中'],
  ['follow', '跟进中'],
  ['unassigned', '待指派'],
  ['paused', '暂停 · 不催办'],
  ['held', '挂起 · 不催办'],
  ['waiting_decision', '等待确认'],
  ['blocked', '阻塞']
]
const closeoutSources = [
  ['offline', '线下沟通'],
  ['dingtalk', '钉钉'],
  ['meeting', '会议'],
  ['doc_mail', '文档·邮件'],
  ['self_check', '自验']
]

let view = 0
let filter = -1
let workspace = ''
let searchQuery = ''
let data = null
let loading = false
let caps = null
let lastErrorCode = null
let lastDiagnostic = null
let hadConnectionFailure = false
let lastSheetTrigger = null
let activeSheetCloseGuard = null
let activeSheetKind = null
let bootstrapping = false
let toastTimer = null
// Keyed by STABLE opaque `receiptKey` (survives snapshotRev rotation, refresh, and reload!)
const cardReceipts = new Map()
const closeDrafts = new Map()
const expandedCards = new Set()
const dismissedRecoveryOps = new Set()
const receiptAutoTimers = new Map()
const pausedAutoCollapseOps = new Set()
let lastVisibleReceiptKeys = new Set()
// Latest live Web (Dec 30) inline 「在等」/「下一步」 draft state & serialized save queue
const glanceDrafts = new Map() // `${receiptKey}:${field}` -> { value, error?, saving? }
let glanceQueue = Promise.resolve()
const lifetime = new AbortController()

function glanceFocused() {
  return Boolean(document.activeElement && document.activeElement.matches && document.activeElement.matches('[data-glance]'))
}

function getGlanceExplicitValue(row, field) {
  if (!row) return ''
  return (field === 'setWaitingFor' ? row.explicitWaitingFor : row.explicitNextAfterCondition) || ''
}

function findRowByReceiptKey(receiptKey) {
  if (!data || !Array.isArray(data.rows)) return null
  return data.rows.find((r) => r.receiptKey === receiptKey) || null
}

function makeClientIdem(prefix) {
  const bytes = new Uint8Array(6)
  if (window.crypto && typeof window.crypto.getRandomValues === 'function') {
    window.crypto.getRandomValues(bytes)
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256)
  }
  return `${prefix}_${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`
}

function getPanelTodayYmd() {
  const base = data?.at ? new Date(data.at) : new Date()
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(Number.isNaN(base.getTime()) ? new Date() : base)
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]))
  return `${map.year}-${map.month}-${map.day}`
}

function el(tag, props = {}, children = []) {
  const node = document.createElement(tag)
  for (const [k, v] of Object.entries(props)) {
    if (k === 'className') node.className = v
    else if (k === 'text') node.textContent = v
    else if (k.startsWith('on') && typeof v === 'function') node[k] = v
    else if (v !== undefined && v !== null && v !== false) node.setAttribute(k, v === true ? '' : String(v))
  }
  for (const c of children) {
    if (c == null || c === false) continue
    node.append(typeof c === 'string' ? document.createTextNode(c) : c)
  }
  return node
}

async function rpc(name, input, timeoutMs = 25000) {
  const safeInput = input === undefined || input === null ? null : JSON.parse(JSON.stringify(input))
  return window.orca.plugin.request(name, safeInput, { timeoutMs, signal: lifetime.signal })
}

/**
 * Copies ONLY pure plain text (e.g. pure task title or task draft) safely inside
 * Orca's sandboxed panel iframe: tries navigator.clipboard.writeText first, falls back
 * to temporary offscreen textarea + execCommand('copy'), and finally selects fallbackEl.
 */
async function copyPureText(text, { successMsg = '已复制任务名称', failMsg = '复制失败，请手动复制任务名称', fallbackEl = null } = {}) {
  const value = String(text ?? '')
  if (!value.trim()) {
    showToast('没有可复制的内容', 'warn')
    return false
  }
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(value)
      showToast(successMsg, 'ok')
      return true
    }
  } catch {
    // Fall through to execCommand('copy') fallback inside sandboxed iframe
  }
  try {
    const ta = document.createElement('textarea')
    ta.value = value
    ta.setAttribute('readonly', '')
    ta.style.position = 'fixed'
    ta.style.top = '-9999px'
    ta.style.left = '-9999px'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.focus({ preventScroll: true })
    ta.select()
    ta.setSelectionRange(0, value.length)
    const ok = typeof document.execCommand === 'function' && document.execCommand('copy')
    document.body.removeChild(ta)
    if (ok) {
      showToast(successMsg, 'ok')
      return true
    }
  } catch {
    // Fall through to visible selection fallback
  }
  try {
    const selection = window.getSelection()
    if (selection && fallbackEl && fallbackEl.isConnected) {
      selection.selectAllChildren(fallbackEl)
    }
  } catch {
    // ignore selection errors
  }
  showToast(failMsg, 'warn')
  return false
}

const belongs = (row, i) => {
  if (i === 5) return row.done === true
  if (row.done) return false
  if (i === 0) return true
  if (i === 4) return row.decision
  return row.owner === owners[i]
}

function matchesSearch(row) {
  const q = searchQuery.trim().toLowerCase()
  if (!q) return true
  const parts = [
    row.title,
    row.project,
    row.who,
    row.ownerRaw,
    row.state,
    row.stageNote,
    row.waiting,
    row.explicitWaitingFor,
    row.next,
    row.explicitNextAfterCondition,
    row.nextStep,
    row.latestProgress,
    row.blockedReason,
    row.file,
    row.latestCloseout?.text,
    row.latestCloseout?.sourceLabel,
    row.latestCloseout?.context,
    ...(row.holdReasons || []),
    ...(row.decisionReasons || [])
  ]
  return parts.filter(Boolean).join(' ').toLowerCase().includes(q)
}

function makeControls(labels, parent, choose) {
  return labels.map((label, index) => {
    const button = document.createElement('button')
    button.type = 'button'
    button.onclick = () => {
      choose(index)
      render()
    }
    button.append(label + ' ', document.createElement('b'))
    $(parent).append(button)
    return button
  })
}

const tabs = makeControls(views, '#views', (i) => {
  view = i
})
const pills = makeControls(filters, 'nav', (i) => {
  filter = i === filter ? -1 : i
})

function setNotice(text) {
  $('#notice').textContent = text || ''
}

function hideToast() {
  if (toastTimer) {
    clearTimeout(toastTimer)
    toastTimer = null
  }
  const t = $('#toast')
  t.hidden = true
  t.textContent = ''
  t.className = 'toast'
}

function showToast(text, tone = 'info', durationMs = 4500) {
  if (!text) return
  if (toastTimer) clearTimeout(toastTimer)
  const t = $('#toast')
  t.className = `toast ${tone}`
  t.textContent = text
  t.hidden = false
  toastTimer = setTimeout(() => {
    t.hidden = true
    toastTimer = null
  }, durationMs)
}
$('#toast').onclick = hideToast

function openSheet(title, triggerEl = null, { closeGuard = null, kind = null } = {}) {
  lastSheetTrigger = triggerEl || document.activeElement
  activeSheetCloseGuard = closeGuard
  activeSheetKind = kind
  const sheet = $('#sheet')
  $('#sheet-title').textContent = title
  const body = $('#sheet-body')
  body.replaceChildren()
  body.scrollTop = 0
  sheet.hidden = false
  document.body.classList.add('modal-open')
  return body
}

function getFocusableInSheet() {
  const dialog = $('#sheet .sheet')
  if (!dialog) return []
  return Array.from(
    dialog.querySelectorAll(
      'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])'
    )
  ).filter((node) => !node.hidden && !node.closest('[hidden]'))
}

function focusSheetStart() {
  const target =
    $('#sheet-body')?.querySelector('textarea:not(:disabled), select:not(:disabled), input:not(:disabled), button:not(:disabled)') ||
    $('#sheet-close')
  if (target && typeof target.focus === 'function') {
    try {
      target.focus({ preventScroll: true })
    } catch {
      target.focus()
    }
  }
}

function safeFocus(node) {
  if (!node || !node.isConnected || typeof node.focus !== 'function') return false
  try {
    node.focus({ preventScroll: true })
  } catch {
    node.focus()
  }
  return true
}

function closeSheet(force = false) {
  const sheet = $('#sheet')
  if (sheet.hidden) return
  if (!force && typeof activeSheetCloseGuard === 'function') {
    const allowed = activeSheetCloseGuard()
    if (allowed === false) return
  }
  activeSheetCloseGuard = null
  activeSheetKind = null
  sheet.hidden = true
  document.body.classList.remove('modal-open')
  $('#sheet-title').textContent = ''
  $('#sheet-body').replaceChildren()
  if (!safeFocus(lastSheetTrigger)) {
    safeFocus($('#history-btn')) || safeFocus($('#reload'))
  }
  lastSheetTrigger = null
}

$('#sheet-close').onclick = () => closeSheet(false)
$('#sheet').addEventListener('click', (event) => {
  if (event.target === $('#sheet')) closeSheet(false)
})
document.addEventListener('keydown', (event) => {
  const sheet = $('#sheet')
  if (!sheet.hidden) {
    if (event.key === 'Escape') {
      event.preventDefault()
      closeSheet(false)
      return
    }
    if (event.key === 'Tab') {
      const focusable = getFocusableInSheet()
      if (!focusable.length) {
        event.preventDefault()
        return
      }
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      const active = document.activeElement
      if (event.shiftKey) {
        if (active === first || !sheet.contains(active)) {
          event.preventDefault()
          safeFocus(last)
        }
      } else if (active === last || !sheet.contains(active)) {
        event.preventDefault()
        safeFocus(first)
      }
    }
    return
  }
  if (event.key === 'Escape') {
    const active = document.activeElement
    const receiptBox = active && active.closest ? active.closest('[data-receipt-op]') : null
    const opId = receiptBox ? receiptBox.getAttribute('data-receipt-op') : ''
    if (opId) {
      for (const [rKey, rec] of cardReceipts.entries()) {
        if (rec.opId === opId && isDismissibleReceipt(rec)) {
          event.preventDefault()
          void collapseReceipt(rKey, opId, { reason: 'manual', restoreFocusToHistory: true })
          break
        }
      }
    }
  }
})

document.addEventListener('focusout', () => {
  if (!pausedAutoCollapseOps.size) return
  setTimeout(() => {
    for (const opId of [...pausedAutoCollapseOps]) {
      if (isFocusInsideReceipt(opId)) continue
      pausedAutoCollapseOps.delete(opId)
      for (const [rKey, rec] of cardReceipts.entries()) {
        if (rec.opId === opId && isAutoCollapsibleReceipt(rec)) {
          void collapseReceipt(rKey, opId, { reason: 'auto', restoreFocusToHistory: false })
          break
        }
      }
    }
  }, 0)
})

function isDismissibleReceipt(rec) {
  return Boolean(
    rec &&
      rec.opId &&
      rec.tone === 'ok' &&
      !rec.partialFailed &&
      !rec.rolledBack &&
      !rec.retrySide &&
      !rec.canRollback
  )
}

function isAutoCollapsibleReceipt(rec) {
  return Boolean(
    isDismissibleReceipt(rec) &&
      rec.isMarkDone === true &&
      rec.writeConfirmed === true &&
      ((typeof rec.autoDismissAt === 'string' && Number.isFinite(Date.parse(rec.autoDismissAt))) ||
        (Number.isFinite(rec.visibleDeadlineMs) && rec.visibleDeadlineMs > 0) ||
        (rec.awaitingVisible === true && Number.isFinite(rec.autoDismissMs) && rec.autoDismissMs > 0))
  )
}

function markReceiptVisibleAndSchedule(receiptKey, rec) {
  if (!rec || !rec.opId || !isAutoCollapsibleReceipt(rec)) return
  if (rec.freshInSession && rec.awaitingVisible) {
    const durationMs = Number.isFinite(rec.autoDismissMs) && rec.autoDismissMs > 0 ? rec.autoDismissMs : 10_000
    rec.awaitingVisible = false
    rec.visibleDeadlineMs = Date.now() + durationMs
    clearReceiptAutoTimer(rec.opId)
    scheduleAutoCollapseTimers()
  }
}

function isFocusInsideReceipt(opId) {
  const active = document.activeElement
  if (!active || active === document.body || !opId) return false
  const box = active.closest && active.closest('[data-receipt-op]')
  return Boolean(box && box.getAttribute('data-receipt-op') === opId)
}

function clearReceiptAutoTimer(opId) {
  const timer = receiptAutoTimers.get(opId)
  if (timer) {
    clearTimeout(timer)
    receiptAutoTimers.delete(opId)
  }
  pausedAutoCollapseOps.delete(opId)
}

function clearAllReceiptAutoTimers() {
  for (const timer of receiptAutoTimers.values()) clearTimeout(timer)
  receiptAutoTimers.clear()
  pausedAutoCollapseOps.clear()
}

function updateHistoryButton() {
  const btn = $('#history-btn')
  const pill = $('#history-count')
  if (!btn || !pill) return
  const ops = Array.isArray(data?.recentWriteOps) ? data.recentWriteOps : []
  const pendingCount = ops.filter((o) => o.partialFailed && !o.undone && !o.rolledBack).length
  const totalCount = ops.length
  if (totalCount > 0) {
    pill.hidden = false
    pill.textContent = String(pendingCount > 0 ? pendingCount : totalCount)
    pill.className = `count-pill${pendingCount > 0 ? ' is-warn' : ''}`
    btn.title = pendingCount > 0 ? `操作历史（${pendingCount} 条待恢复）` : `操作历史（共 ${totalCount} 条近期记录）`
  } else {
    pill.hidden = true
    pill.textContent = ''
    pill.className = 'count-pill'
    btn.title = '查看近期写回操作历史与撤销入口'
  }
}

async function collapseReceipt(receiptKey, opId, { reason = 'auto', restoreFocusToHistory = false } = {}) {
  const rec = cardReceipts.get(receiptKey)
  if (!rec || (opId && rec.opId !== opId)) return
  if (!isDismissibleReceipt(rec)) return
  const effectiveOpId = rec.opId
  if (effectiveOpId) {
    clearReceiptAutoTimer(effectiveOpId)
    dismissedRecoveryOps.add(effectiveOpId)
  }
  cardReceipts.delete(receiptKey)

  if (data && effectiveOpId) {
    if (Array.isArray(data.activeReceipts)) {
      data.activeReceipts = data.activeReceipts.filter((item) => item.opId !== effectiveOpId)
    }
    if (Array.isArray(data.recentWriteOps)) {
      for (const item of data.recentWriteOps) {
        if (item && item.opId === effectiveOpId) item.receiptDismissed = true
      }
    }
  }

  // Update only recovery bar & affected card receipt node so unrelated focus inside <main> is NEVER stolen
  renderRecoveryBar(lastVisibleReceiptKeys)
  if (effectiveOpId) {
    const cardBoxes = document.querySelectorAll(`.card-receipt[data-receipt-op="${effectiveOpId}"]`)
    for (const box of cardBoxes) {
      box.hidden = true
      box.removeAttribute('data-receipt-op')
      box.replaceChildren()
    }
  }
  updateHistoryButton()

  if (restoreFocusToHistory) {
    safeFocus($('#history-btn')) || safeFocus($('#reload'))
  }
  if (reason === 'auto') {
    const titleHint = rec.taskTitle ? `「${rec.taskTitle.slice(0, 18)}」` : ''
    setNotice(`${titleHint}完成回执已自动收起，可在「操作历史」查看或撤销。`)
  }
  if (effectiveOpId) {
    try {
      await rpc('ops.receipt.dismiss', { opId: effectiveOpId, reason }, 8000)
    } catch {
      // Best-effort durable sync; autoDismissAt also prevents re-pop on refresh/reopen
    }
  }
}

function scheduleAutoCollapseTimers() {
  const validAutoOpIds = new Set()
  for (const [rKey, rec] of cardReceipts.entries()) {
    if (!isAutoCollapsibleReceipt(rec)) continue
    validAutoOpIds.add(rec.opId)
    // Hold timer until receipt is actually rendered visibly in DOM (slow refresh NEVER eats the 10s window!)
    if (rec.awaitingVisible) continue
    if (receiptAutoTimers.has(rec.opId) || pausedAutoCollapseOps.has(rec.opId)) continue
    const targetMs = Number.isFinite(rec.visibleDeadlineMs) ? rec.visibleDeadlineMs : Date.parse(rec.autoDismissAt)
    if (!Number.isFinite(targetMs)) continue
    const delayMs = Math.max(0, targetMs - Date.now())
    const opId = rec.opId
    const timer = setTimeout(() => {
      receiptAutoTimers.delete(opId)
      const current = cardReceipts.get(rKey)
      if (!current || current.opId !== opId || !isAutoCollapsibleReceipt(current)) return
      if (isFocusInsideReceipt(opId)) {
        pausedAutoCollapseOps.add(opId)
        return
      }
      void collapseReceipt(rKey, opId, { reason: 'auto', restoreFocusToHistory: false })
    }, delayMs)
    receiptAutoTimers.set(opId, timer)
  }
  for (const opId of [...receiptAutoTimers.keys()]) {
    if (!validAutoOpIds.has(opId)) clearReceiptAutoTimer(opId)
  }
}

function applyFastBoardUpdate(boardPayload) {
  if (!boardPayload || boardPayload.error) return false
  data = boardPayload
  syncDurableReceiptsFromBoard(data)
  renderWorkspaceOptions()
  const lost = workspace && !data.options.some((w) => w.key === workspace)
  if (lost) {
    workspace = ''
    view = 0
    filter = -1
  }
  selector.value = workspace
  $('#selection').textContent = workspace
    ? '手动 · ' + (selector.selectedOptions[0]?.textContent || '')
    : data.options.length
      ? '全局 · 可选 ' + data.options.length + ' 个已关联工作区'
      : '全局 · 暂无可核实的关联工作区'
  render()
  setNotice(`快照 · ${new Date(data.at).toLocaleString('zh-CN', { hour12: false })}`)
  return true
}

function setCardReceipt(receiptKey, receipt, { skipRender = false } = {}) {
  if (!receiptKey) return
  const prev = cardReceipts.get(receiptKey)
  if (prev?.opId && (!receipt || receipt.opId !== prev.opId)) {
    clearReceiptAutoTimer(prev.opId)
  }
  if (!receipt) cardReceipts.delete(receiptKey)
  else cardReceipts.set(receiptKey, { ...receipt, receiptKey })
  scheduleAutoCollapseTimers()
  if (!skipRender && !glanceFocused()) render()
}

function reminderLinkLabel(state) {
  if (state === 'unique') return '提醒已关联'
  if (state === 'ambiguous') return '提醒有歧义'
  if (state === 'permission_denied') return '提醒无权限'
  if (state === 'unavailable') return '提醒暂不可用'
  return '无关联提醒'
}

function syncDurableReceiptsFromBoard(boardData) {
  const active = Array.isArray(boardData?.activeReceipts) ? boardData.activeReceipts : []
  const activeByKey = new Map()
  for (const item of active) {
    if (!item || !item.receiptKey) continue
    if (dismissedRecoveryOps.has(item.opId) && !item.partialFailed) continue
    activeByKey.set(item.receiptKey, item)
    const existing = cardReceipts.get(item.receiptKey)
    if (!existing || !existing.opId || existing.opId === item.opId || item.partialFailed) {
      const sameOp = Boolean(existing && existing.opId === item.opId)
      const preserveLocalErr = Boolean(sameOp && !item.partialFailed && existing.tone === 'err')
      cardReceipts.set(item.receiptKey, {
        receiptKey: item.receiptKey,
        taskTitle: item.taskTitle,
        tone: preserveLocalErr ? existing.tone : item.tone || (item.partialFailed ? 'warn' : 'ok'),
        text: preserveLocalErr ? existing.text : item.text || '',
        opId: item.opId,
        isMarkDone: preserveLocalErr ? false : Boolean(item.isMarkDone),
        writeConfirmed: preserveLocalErr ? false : Boolean(item.writeConfirmed),
        autoDismissAt: preserveLocalErr ? null : item.autoDismissAt || null,
        autoDismissMs: sameOp && !preserveLocalErr ? existing.autoDismissMs || null : null,
        freshInSession: sameOp && !preserveLocalErr ? Boolean(existing.freshInSession) : false,
        awaitingVisible: sameOp && !preserveLocalErr ? Boolean(existing.awaitingVisible) : false,
        visibleDeadlineMs: sameOp && !preserveLocalErr ? existing.visibleDeadlineMs || null : null,
        partialFailed: Boolean(item.partialFailed),
        failedSide: item.failedSide || null,
        retrySide: item.canRetrySide ? { opId: item.opId, onlySide: item.failedSide || 'reminders' } : null,
        canRollback: Boolean(item.canRollback),
        canUndo: Boolean(item.canUndo)
      })
    }
  }

  for (const [rKey, rec] of [...cardReceipts.entries()]) {
    if (!rec.opId || activeByKey.has(rKey)) continue
    // Protect freshly confirmed mark-done receipts awaiting slow refresh render or still inside their 10s visible window!
    if (
      rec.freshInSession &&
      isAutoCollapsibleReceipt(rec) &&
      (rec.awaitingVisible || (Number.isFinite(rec.visibleDeadlineMs) && Date.now() < rec.visibleDeadlineMs))
    ) {
      continue
    }
    if (
      dismissedRecoveryOps.has(rec.opId) ||
      (rec.isMarkDone && rec.writeConfirmed && !rec.partialFailed)
    ) {
      clearReceiptAutoTimer(rec.opId)
      cardReceipts.delete(rKey)
      continue
    }
    if (rec.retrySide || rec.canRollback || rec.canUndo || rec.partialFailed) {
      cardReceipts.set(rKey, {
        ...rec,
        partialFailed: false,
        retrySide: null,
        canRollback: false,
        canUndo: false
      })
    }
  }
  scheduleAutoCollapseTimers()
  updateHistoryButton()
}

function buildSheetContextBox(row) {
  const metaParts = [
    row.project,
    row.state || '待推进',
    row.who || '待指派',
    row.due || '无截止日',
    reminderLinkLabel(row.reminderLinkState)
  ]
  if (row.file) metaParts.push(`${row.file}${row.lineNumber ? ':' + row.lineNumber : ''}`)

  const lines = [el('div', { className: 'sheet-context-meta', text: metaParts.filter(Boolean).join(' · ') })]
  if (row.blockedReason) {
    lines.push(
      el('div', { className: 'brief-line' }, [
        el('span', { className: 'brief-tag danger', text: '阻塞案由' }),
        el('span', { text: row.blockedReason })
      ])
    )
  }
  if (row.holdReasons?.length) {
    lines.push(
      el('div', { className: 'brief-line' }, [
        el('span', { className: 'brief-tag held', text: '挂起依据' }),
        el('span', { text: row.holdReasons.join('；') })
      ])
    )
  }
  if (row.decisionReasons?.length) {
    lines.push(
      el('div', { className: 'brief-line' }, [
        el('span', { className: 'brief-tag warn', text: '待拍板' }),
        el('span', { text: row.decisionReasons.join('；') })
      ])
    )
  }
  if (row.latestProgress) {
    lines.push(
      el('div', { className: 'brief-line' }, [
        el('span', { className: 'brief-tag info', text: '最新进展' }),
        el('span', { text: row.latestProgress })
      ])
    )
  }
  return el('div', { className: 'sheet-context' }, lines)
}

async function handleOpenSession(row, overrideHandle = null) {
  const handle = overrideHandle || row.session?.handle
  if (!handle || !data) return
  showToast('正在实时核验已关联 Orca 会话并聚焦…', 'info', 2500)
  setCardReceipt(row.receiptKey, { taskTitle: row.title, tone: 'ok', text: '正在实时核验已关联 Orca 会话并聚焦…' })
  try {
    const res = await rpc('session.open', {
      taskKey: row.taskKey,
      sessionHandle: handle,
      snapshotRev: data.snapshotRev
    })
    if (!res.ok) {
      const tone = res.code === 'session_stale' || res.code === 'focus_not_confirmed' ? 'warn' : 'err'
      const msg = `${res.error || '打开关联会话失败'}（${res.code || 'error'}）`
      showToast(msg, tone)
      setCardReceipt(row.receiptKey, { taskTitle: row.title, tone, text: msg })
      return
    }
    const tone = res.locateScope === 'workspace_only' ? 'warn' : 'ok'
    const msg = res.message || '已打开关联会话'
    showToast(msg, tone)
    setCardReceipt(row.receiptKey, { taskTitle: row.title, tone, text: msg })
  } catch (err) {
    const msg = `打开会话异常：${err?.message || err}`
    showToast(msg, 'err')
    setCardReceipt(row.receiptKey, { taskTitle: row.title, tone: 'err', text: msg })
  }
}

async function handleOpenMacHome(receiptKey = null, taskTitle = '') {
  showToast('正在定位本机「mac 助手」Home Chat…', 'info', 2500)
  try {
    const res = await rpc('macHome.open', {}, 12000)
    if (!res.ok) {
      const msg = `${res.error || '定位本机 Mac 助手 Home 失败'}（${res.code || 'error'}）`
      showToast(msg, 'err')
      if (receiptKey) setCardReceipt(receiptKey, { taskTitle, tone: 'err', text: msg })
      return false
    }
    const msg = res.message || '已定位本机「mac 助手」Home Chat（仅定位，未发送消息）'
    showToast(msg, 'info')
    if (receiptKey) setCardReceipt(receiptKey, { taskTitle, tone: 'ok', text: msg })
    return true
  } catch (err) {
    const msg = `定位 Mac 助手异常：${err?.message || err}`
    showToast(msg, 'err')
    return false
  }
}

async function handleMacHomeReadback(rowOrReceiptKey, { correlationId = null, dispatchId = null } = {}) {
  if (!data) return { ok: false, error: '看板数据尚未就绪' }
  const receiptKey = typeof rowOrReceiptKey === 'string' ? rowOrReceiptKey : rowOrReceiptKey?.receiptKey || ''
  const freshRow = (receiptKey && findRowByReceiptKey(receiptKey)) || (typeof rowOrReceiptKey === 'object' ? rowOrReceiptKey : null)
  const taskTitle = freshRow?.title || ''
  showToast('正在向本机 Mac 助手 Home 实时核验目标与投递/启动状态…', 'info', 2500)
  if (receiptKey) {
    setCardReceipt(receiptKey, {
      taskTitle,
      tone: 'ok',
      text: '正在向本机 Mac 助手 Home 实时核验目标与投递/启动状态…'
    })
  }
  try {
    const payload = {
      snapshotRev: data.snapshotRev
    }
    if (freshRow?.taskKey) payload.taskKey = freshRow.taskKey
    if (receiptKey) payload.receiptKey = receiptKey
    if (correlationId) payload.correlationId = correlationId
    if (dispatchId) payload.dispatchId = dispatchId
    const res = await rpc('macHome.readback', payload, 20000)
    if (!res.ok) {
      const msg = `${res.error || '核验投递状态失败'}（${res.code || 'error'}）`
      showToast(msg, 'err')
      if (receiptKey) setCardReceipt(receiptKey, { taskTitle, tone: 'err', text: msg })
      return res
    }
    const stage = res.readback?.deliveryStage || ''
    const tone = stage === 'started_and_verified' || stage === 'delivered_verified' ? 'ok' : 'warn'
    const msg = res.message || '已核验本机 Mac 助手投递与处理状态'
    await refresh(true)
    showToast(msg, tone)
    if (receiptKey) setCardReceipt(receiptKey, { taskTitle, tone, text: msg })
    return res
  } catch (err) {
    const msg = `核验投递状态异常：${err?.message || err}`
    showToast(msg, 'err')
    if (receiptKey) setCardReceipt(receiptKey, { taskTitle, tone: 'err', text: msg })
    return { ok: false, error: msg }
  }
}

/**
 * Default task dispatch modal: explicitly targets unique local `mac 助手` Home Chat.
 * - Shows verified target bot + Home Chat ID + correlationId + continuation/new badge.
 * - On unavailable/paused/ambiguous target or unupgraded backend: disables send and NEVER falls back.
 * - Enforces explicit resend guard on `unknown_receipt` / `sent_today` / active linked execution.
 * - Strictly requires accepted delivery + verifiable readback before counting as success.
 */
async function openMacHomeSheet(row, triggerEl = null) {
  if (!data || !row) {
    showToast('看板数据尚未就绪，请先刷新后重试。', 'warn')
    return
  }
  const body = openSheet(`发送给本机 Mac 助手 · ${row.title.slice(0, 22)}`, triggerEl)
  body.append(buildSheetContextBox(row), el('div', { className: 'hint', text: '正在核对本机 Mac 助手 Home 目标与防重台账…' }))

  let preview
  try {
    preview = await rpc('macHome.preview', {
      taskKey: row.taskKey,
      snapshotRev: data.snapshotRev
    })
  } catch (err) {
    const msg = `预览 Mac 助手投递失败：${err?.message || err}`
    body.replaceChildren(buildSheetContextBox(row), el('div', { className: 'err-text', text: msg }))
    showToast(msg, 'err')
    return
  }

  if (!preview || !preview.ok) {
    const msg = `${preview?.error || '无法生成 Mac 助手投递预览'}（${preview?.code || 'error'}）`
    body.replaceChildren(
      buildSheetContextBox(row),
      el('div', { className: 'err-text', text: msg }),
      el('div', { className: 'sheet-actions' }, [
        el('button', {
          type: 'button',
          className: 'primary',
          text: '刷新看板并重试',
          onclick: async () => {
            closeSheet(true)
            await refresh(true)
          }
        })
      ])
    )
    showToast(msg, 'err')
    focusSheetStart()
    return
  }

  const state = {
    receiptKey: row.receiptKey,
    correlationId: preview.correlationId,
    dispatchId: null,
    draft: preview.draft,
    submitting: false,
    readbackBusy: false,
    forceResendChecked: false,
    retryRequestId: preview.guard?.retryRequestId || null,
    error: null,
    unknownReceipt: false,
    verifiedDelivered: false
  }

  const target = preview.target || {}
  const targetAvailable = Boolean(preview.macHomeSupported && target.available && !preview.blockingReason)
  const needResendGuard = Boolean(preview.guard?.requiresResendConfirm)

  const targetBox = targetAvailable
    ? el('div', { className: 'target-box', id: 'mh-target-box' }, [
        el('div', { className: 'target-box-head' }, [
          el('span', { text: `投递目标：本机 ${target.botName || 'mac 助手'} · ${target.title || 'Home'} Chat` }),
          el('span', { className: 'badge', text: preview.isContinuation ? '同任务续修' : '独立新派发' })
        ]),
        el('div', {
          className: 'target-box-meta',
          text: `Bot：${target.botIdShort || '已验证'} · 会话：${target.chatIdShort || '已验证'} · 关联号：${preview.correlationId} · 节点：local`
        })
      ])
    : el('div', { className: 'target-box is-unavailable', id: 'mh-target-box' }, [
        el('div', { className: 'target-box-head' }, [
          el('span', { text: '本机 Mac 助手 Home 暂不可用' }),
          el('span', { className: 'badge danger', text: '已阻断发送' })
        ]),
        el('div', {
          className: 'target-box-meta',
          text: `${preview.blockingReason || target.reason || '本机 Mac 助手不可达'}。本版绝不静默切换到公共或普通会话；您可点下方「复制草稿」保留内容。`
        })
      ])

  const statusBox = el('div', { id: 'mh-status' })
  const draftInput = el('textarea', {
    id: 'mh-draft',
    className: 'draft-textarea',
    rows: 7,
    'aria-label': '发送给本机 Mac 助手的任务正文草稿'
  })
  draftInput.value = state.draft

  let forceCheck = null
  let guardBox = null
  if (needResendGuard) {
    const isDanger =
      preview.guard.state === 'unknown_receipt' ||
      preview.guard.state === 'linked_blocked' ||
      preview.guard.state === 'linked_ended_no_receipt'
    forceCheck = el('input', { type: 'checkbox', id: 'mh-force-resend' })
    const guardBtns = [
      el('button', {
        type: 'button',
        id: 'mh-guard-readback',
        text: '核验投递状态',
        onclick: async (ev) => {
          if (state.readbackBusy) return
          const btn = ev.currentTarget
          state.readbackBusy = true
          if (btn) btn.disabled = true
          try {
            const rb = await handleMacHomeReadback(state.receiptKey, {
              correlationId: state.correlationId,
              dispatchId: state.dispatchId
            })
            if (rb?.ok) {
              const stg = rb.readback?.deliveryStage || ''
              const isConfirmed = stg === 'started_and_verified' || stg === 'delivered_verified'
              statusBox.className = isConfirmed ? 'ok-text' : 'warn-text'
              statusBox.textContent = rb.message || '已核验投递状态'
            } else {
              statusBox.className = 'err-text'
              statusBox.textContent = `${rb?.error || '核验投递状态失败'}（${rb?.code || 'error'}）`
            }
          } finally {
            state.readbackBusy = false
            if (btn && btn.isConnected) btn.disabled = false
          }
        }
      }),
      el('button', {
        type: 'button',
        id: 'mh-guard-open-home',
        text: '定位 Home 核对 ↗',
        onclick: () => void handleOpenMacHome(row.receiptKey, row.title)
      })
    ]
    if (row.session) {
      guardBtns.push(
        el('button', {
          type: 'button',
          text: '打开关联会话 ↗',
          onclick: () => void handleOpenSession(row)
        })
      )
    }
    guardBox = el('div', { className: `resend-guard-box ${isDanger ? 'is-danger' : ''}`, id: 'mh-guard-box' }, [
      el('div', { text: `防重提示（${preview.guard.stateLabel || '已有记录'}）：${preview.guard.reason || ''}` }),
      el('div', { className: 'card-actions' }, guardBtns),
      el('label', { className: 'check-row' }, [
        forceCheck,
        el('span', { text: '我已核对 Home / 执行会话，明确确认仍要再次发送给 Mac 助手' })
      ])
    ])
  }

  const copyDraftBtn = el('button', {
    type: 'button',
    id: 'mh-copy-draft',
    text: '复制草稿',
    onclick: () =>
      void copyPureText(draftInput.value, {
        successMsg: '已复制任务草稿',
        failMsg: '复制草稿失败，请手动全选复制',
        fallbackEl: draftInput
      })
  })

  const openHomeBtn = targetAvailable
    ? el('button', {
        type: 'button',
        id: 'mh-open-home',
        text: '定位 Home ↗',
        onclick: () => void handleOpenMacHome(row.receiptKey, row.title)
      })
    : el('button', {
        type: 'button',
        id: 'mh-refresh-target',
        text: '刷新目标状态',
        onclick: async () => {
          closeSheet(true)
          await refresh(true)
        }
      })

  const confirmBtn = el('button', {
    type: 'button',
    className: 'primary',
    id: 'mh-confirm-send',
    text: needResendGuard ? '确认再次发送给 Mac 助手' : '发送给 Mac 助手'
  })

  function syncButtons() {
    const canSend = Boolean(
      targetAvailable &&
        !state.submitting &&
        !state.unknownReceipt &&
        !state.verifiedDelivered &&
        draftInput.value.trim().length > 0 &&
        (!needResendGuard || state.forceResendChecked)
    )
    confirmBtn.disabled = !canSend
    copyDraftBtn.disabled = state.submitting
    openHomeBtn.disabled = state.submitting
    confirmBtn.textContent = state.submitting
      ? '校验并投递中…'
      : state.verifiedDelivered
        ? '已核验送达（防重锁定）'
        : state.unknownReceipt
          ? '送达未知·请先核验'
          : needResendGuard
            ? '确认再次发送给 Mac 助手'
            : state.error
              ? '重试发送给 Mac 助手'
              : '发送给 Mac 助手'
  }

  if (forceCheck) {
    forceCheck.onchange = () => {
      state.forceResendChecked = Boolean(forceCheck.checked)
      syncButtons()
    }
  }
  draftInput.oninput = () => {
    state.draft = draftInput.value
    syncButtons()
  }

  confirmBtn.onclick = async () => {
    if (state.submitting) return
    const text = draftInput.value.trim()
    if (!text) {
      statusBox.className = 'err-text'
      statusBox.textContent = '请填写待发送的任务正文。'
      return
    }
    state.submitting = true
    state.error = null
    syncButtons()
    statusBox.className = ''
    statusBox.textContent = '正在实时核验本机「mac 助手」Home、投递任务正文并回读启动状态，请勿重复点击…'

    try {
      const res = await rpc(
        'macHome.send',
        {
          confirmToken: preview.confirmToken,
          confirmed: true,
          idempotencyKey: preview.idempotencyKey,
          draft: text,
          forceResendConfirmed: Boolean(state.forceResendChecked),
          retryRequestId: state.retryRequestId || null
        },
        30000
      )

      if (res && res.ok && res.delivered === true) {
        closeSheet(true)
        const rb = res.readback
        const verifiedNote =
          rb?.deliveryStage === 'started_and_verified'
            ? `已核验投递并启动（状态：${rb.liveState || 'working'} · 关联号：${res.correlationId}）`
            : rb?.deliveryStage === 'delivered_verified'
              ? `已送达本机 Mac 助手 Home 并回读确认（${res.correlationId}）`
              : res.message || `已送达本机 Mac 助手 Home（${res.correlationId}）`
        showToast(verifiedNote, 'ok')
        setCardReceipt(row.receiptKey, { taskTitle: row.title, tone: 'ok', text: verifiedNote })
        await refresh(true)
        return
      }

      state.submitting = false
      state.error = res?.error || '本机 Mac 助手未确认受理本次投递'
      state.unknownReceipt = Boolean(res?.unknownReceipt)
      if (res?.correlationId) state.correlationId = res.correlationId
      if (res?.dispatchId) state.dispatchId = res.dispatchId
      if (res?.retryRequestId) state.retryRequestId = res.retryRequestId
      const msg = `${state.error}（${res?.code || 'error'}）`
      const renderTimeoutStatus = (text, toneCls = 'warn-text', { allowReadback = true } = {}) => {
        statusBox.className = toneCls
        const readbackBtn = allowReadback
          ? el('button', {
              type: 'button',
              className: 'primary',
              id: 'mh-err-readback',
              text: '立即核验投递状态',
              onclick: async () => {
                if (state.readbackBusy) return
                state.readbackBusy = true
                readbackBtn.disabled = true
                try {
                  const rb = await handleMacHomeReadback(state.receiptKey, {
                    correlationId: state.correlationId,
                    dispatchId: state.dispatchId
                  })
                  if (!rb?.ok) {
                    renderTimeoutStatus(`${rb?.error || '核验投递状态失败'}（${rb?.code || 'error'}）`, 'err-text', {
                      allowReadback: true
                    })
                    return
                  }
                  const stg = rb.readback?.deliveryStage || ''
                  if (stg === 'started_and_verified' || stg === 'delivered_verified') {
                    state.unknownReceipt = false
                    state.verifiedDelivered = true
                    renderTimeoutStatus(rb.message || '已核验送达本机 Mac 助手 Home', 'ok-text', {
                      allowReadback: false
                    })
                    syncButtons()
                  } else {
                    renderTimeoutStatus(
                      `${rb.message || '未在近期记录发现该关联号'}；确认按钮已安全锁定，请先「定位 Home ↗」核对，如需重新发起请关闭后重开确认。`,
                      'warn-text',
                      { allowReadback: true }
                    )
                    syncButtons()
                  }
                } finally {
                  state.readbackBusy = false
                }
              }
            })
          : null
        statusBox.replaceChildren(
          ...[el('div', { text }), readbackBtn ? el('div', { className: 'sheet-actions' }, [readbackBtn]) : null].filter(
            Boolean
          )
        )
      }
      if (state.unknownReceipt) {
        renderTimeoutStatus(msg, 'warn-text', { allowReadback: true })
      } else {
        statusBox.className = 'err-text'
        statusBox.replaceChildren(el('div', { text: msg }))
      }
      showToast(msg, state.unknownReceipt ? 'warn' : 'err')
      setCardReceipt(state.receiptKey, {
        taskTitle: row.title,
        tone: state.unknownReceipt ? 'warn' : 'err',
        text: msg
      })
      if (state.unknownReceipt) await refresh(true)
      syncButtons()
    } catch (err) {
      state.submitting = false
      state.error = `投递异常：${err?.message || err}`
      statusBox.className = 'err-text'
      statusBox.textContent = state.error
      showToast(state.error, 'err')
      syncButtons()
    }
  }

  activeSheetCloseGuard = () => !state.submitting

  body.replaceChildren(
    ...[
      buildSheetContextBox(row),
      targetBox,
      guardBox,
      el('div', { className: 'field' }, [
        el('div', { className: 'field-head' }, [
          el('label', { for: 'mh-draft', text: '任务正文与关联号（确认前可微调）' }),
          el('button', {
            type: 'button',
            id: 'mh-reset-draft',
            text: '恢复默认',
            onclick: () => {
              draftInput.value = preview.draft
              state.draft = preview.draft
              syncButtons()
            }
          })
        ]),
        draftInput
      ]),
      el('div', {
        className: 'hint',
        text: '持久化台账仅保存来源身份、关联号、正文哈希与官方回执，绝不永久保存草稿正文；仅打开会话或预填文本不算送达成功。'
      }),
      statusBox,
      el('div', { className: 'sheet-actions' }, [copyDraftBtn, openHomeBtn, confirmBtn])
    ].filter(Boolean)
  )

  syncButtons()
  focusSheetStart()
}

function openTaskEditSheet(row, triggerEl = null) {
  if (!data) {
    showToast('看板数据尚未就绪，请先刷新后重试。', 'warn')
    return
  }
  const body = openSheet(`更新任务 · ${row.title.slice(0, 26)}`, triggerEl)

  if (!row.canEdit) {
    const msg = '当前任务缺少版本校验哈希（blockHash）或非待办项，暂不支持直接写回；请先刷新看板核对。'
    showToast(msg, 'warn')
    body.append(
      buildSheetContextBox(row),
      el('div', { className: 'err-text', text: msg }),
      el('div', { className: 'sheet-actions' }, [
        el('button', {
          type: 'button',
          className: 'primary',
          text: '刷新看板并重试',
          onclick: async () => {
            closeSheet()
            await refresh(true)
          }
        })
      ])
    )
    focusSheetStart()
    return
  }

  const fullWriteEnabled = Boolean(row.canEditProgressAndOwner)
  const supportsRollback = Boolean(data.writeCapabilities?.supportsRollback)

  const progressInput = el('textarea', {
    id: 'edit-progress',
    rows: 2,
    disabled: !fullWriteEnabled,
    placeholder: fullWriteEnabled
      ? '可选：追加今日进展（保留历史进展与头行）'
      : '现役 4318 后端未开启进展直写（503）'
  })
  const stateSelect = el('select', { id: 'edit-state', 'aria-label': '动作状态', disabled: !fullWriteEnabled })
  for (const [val, label] of actionStateOptions) stateSelect.add(new Option(label, val))

  const waitInput = el('input', {
    type: 'text',
    id: 'edit-wait',
    disabled: !fullWriteEnabled,
    placeholder: row.explicitWaitingFor
      ? `当前：${row.explicitWaitingFor.slice(0, 36)}（留空不改）`
      : '可选：更新「在等什么」（留空不改）'
  })
  const clearWaitCheck = el('input', { type: 'checkbox', id: 'edit-clear-wait', disabled: !fullWriteEnabled })

  const nextInput = el('input', {
    type: 'text',
    id: 'edit-next',
    disabled: !fullWriteEnabled,
    placeholder: row.explicitNextAfterCondition
      ? `当前：${row.explicitNextAfterCondition.slice(0, 36)}（留空不改）`
      : '可选：更新「下一步」（留空不改）'
  })
  const clearNextCheck = el('input', { type: 'checkbox', id: 'edit-clear-next', disabled: !fullWriteEnabled })

  const ownerInput = el('input', {
    type: 'text',
    id: 'edit-owner',
    disabled: !fullWriteEnabled,
    placeholder: fullWriteEnabled
      ? `当前：${row.who || '待指派'}（留空不改）`
      : '现役 4318 后端未开启负责人直写'
  })

  const doneSelect = el('select', { id: 'edit-done', 'aria-label': '完成状态' })
  doneSelect.add(new Option(`保持当前完成状态（${row.done ? '已完成' : '未完成'}）`, 'keep'))
  doneSelect.add(new Option('标记完成（写入 ✅ 并同步提醒）', 'done'))
  doneSelect.add(new Option('重新打开（保留原截止并同步提醒）', 'open'))

  const rollbackCheck = supportsRollback ? el('input', { type: 'checkbox', id: 'edit-rb' }) : null
  const statusBox = el('div', { id: 'edit-status' })
  const previewContainer = el('div', { id: 'edit-preview' })

  const buildPatch = () => {
    const patch = {}
    if (fullWriteEnabled) {
      if (progressInput.value.trim()) patch.appendProgress = progressInput.value.trim()
      if (stateSelect.value !== 'keep') patch.setActionState = stateSelect.value
      if (clearWaitCheck.checked) patch.setWaitingFor = ''
      else if (waitInput.value.trim()) patch.setWaitingFor = waitInput.value.trim()
      if (clearNextCheck.checked) patch.setNextAfterCondition = ''
      else if (nextInput.value.trim()) patch.setNextAfterCondition = nextInput.value.trim()
      if (ownerInput.value.trim()) patch.setOwner = ownerInput.value.trim()
    }
    if (doneSelect.value === 'done') patch.setDone = true
    else if (doneSelect.value === 'open') patch.setDone = false
    return patch
  }

  const previewBtn = el('button', {
    type: 'button',
    className: 'primary',
    id: 'edit-preview-btn',
    text: '预览写回',
    onclick: async () => {
      previewBtn.disabled = true
      previewContainer.replaceChildren()
      const patch = buildPatch()
      if (!Object.keys(patch).length) {
        const msg = fullWriteEnabled
          ? '请至少填写进展、状态、在等、下一步、负责人或完成状态之一。'
          : '当前连接的后端仅支持修改完成状态，请选择「标记完成」或「重新打开」。'
        statusBox.className = 'err-text'
        statusBox.textContent = msg
        showToast(msg, 'warn')
        previewBtn.disabled = false
        return
      }
      statusBox.className = ''
      statusBox.textContent = '正在校验任务版本并生成预览…'
      try {
        const res = await rpc('task.update.preview', {
          taskKey: row.taskKey,
          snapshotRev: data.snapshotRev,
          patch
        })
        if (!res.ok) {
          const msg = `${res.error || '预览失败'}（${res.code || 'error'}）`
          statusBox.className = 'err-text'
          statusBox.textContent = msg
          showToast(msg, 'err')
          return
        }
        hideToast()
        statusBox.className = 'ok-text'
        statusBox.textContent = `提醒策略：${res.reminderPlan}`
        const ul = el(
          'ul',
          {},
          (res.changes || []).map((c) => el('li', { text: `${c.field}：${c.before} → ${c.after}` }))
        )
        const confirmBtn = el('button', {
          type: 'button',
          className: 'primary',
          id: 'edit-confirm-btn',
          text: '确认写回并同步',
          onclick: async () => {
            confirmBtn.disabled = true
            statusBox.className = ''
            statusBox.textContent = '正在执行写前版本复核与双端回读…'
            try {
              const ap = await rpc('task.update.apply', {
                confirmToken: res.confirmToken,
                confirmed: true,
                idempotencyKey: res.idempotencyKey,
                rollbackOnPartialFailure: Boolean(rollbackCheck && rollbackCheck.checked)
              })
              if (!ap.ok && ap.rolledBack === true && !ap.partialFailed) {
                closeSheet()
                const msg = ap.error || 'Mac 提醒失败，任务页已由后端自动安全回退'
                showToast(msg, 'warn')
                setCardReceipt(row.receiptKey, {
                  taskTitle: row.title,
                  tone: 'warn',
                  text: msg,
                  opId: null,
                  rolledBack: true,
                  partialFailed: false,
                  retrySide: null,
                  canRollback: false,
                  canUndo: false
                })
                await refresh(true)
                return
              }
              if (!ap.ok && !ap.partialFailed) {
                const extra = ap.rollbackOutcome ? ` · 回退=${ap.rollbackOutcome}` : ''
                const msg = `${ap.error || ap.message || '写回失败'}（${ap.code || 'error'}${extra}）`
                statusBox.className = 'err-text'
                statusBox.textContent = msg
                showToast(msg, 'err')
                return
              }
              closeSheet()
              if (ap.opId) dismissedRecoveryOps.delete(ap.opId)
              const msg = ap.error || ap.message || (ap.ok ? '写回成功' : '部分写回失败')
              showToast(msg, ap.ok ? 'ok' : 'warn')
              const isFreshMarkDone = Boolean(ap.ok && ap.isMarkDone && ap.writeConfirmed && !ap.partialFailed)
              setCardReceipt(
                row.receiptKey,
                {
                  taskTitle: row.title,
                  tone: ap.ok ? 'ok' : 'warn',
                  text: msg,
                  opId: ap.opId || null,
                  isMarkDone: Boolean(ap.isMarkDone),
                  writeConfirmed: Boolean(ap.writeConfirmed),
                  autoDismissAt: ap.autoDismissAt || null,
                  autoDismissMs: Number.isFinite(ap.autoDismissMs) && ap.autoDismissMs > 0 ? ap.autoDismissMs : null,
                  freshInSession: isFreshMarkDone,
                  awaitingVisible: isFreshMarkDone,
                  visibleDeadlineMs: null,
                  partialFailed: Boolean(ap.partialFailed),
                  failedSide: ap.failedSide || null,
                  retrySide: ap.retrySide || null,
                  canRollback: Boolean(ap.canRollback),
                  canUndo: Boolean(ap.canUndo)
                },
                { skipRender: true }
              )
              if (!applyFastBoardUpdate(ap.board)) {
                await refresh(true)
              }
            } catch (err) {
              const msg = `写回异常：${err?.message || err}`
              statusBox.className = 'err-text'
              statusBox.textContent = msg
              showToast(msg, 'err')
            } finally {
              confirmBtn.disabled = false
            }
          }
        })
        previewContainer.replaceChildren(
          el('div', { className: 'preview-box' }, [
            el('div', { text: `将按唯一任务身份与版本哈希写回「${res.taskTitle}」：` }),
            ul,
            el('div', { className: 'sheet-actions' }, [confirmBtn])
          ])
        )
        previewContainer.scrollIntoView({ block: 'nearest' })
      } catch (err) {
        const msg = `预览任务更新异常：${err?.message || err}`
        statusBox.className = 'err-text'
        statusBox.textContent = msg
        showToast(msg, 'err')
      } finally {
        previewBtn.disabled = false
      }
    }
  })

  const nodes = [
    buildSheetContextBox(row),
    !fullWriteEnabled
      ? el('div', {
          className: 'warn-text',
          text: '当前连接的 4318 后端仅开启完成状态写回与安全撤销；进展/负责人直写尚未在 4318 启用（单一真源原则，插件不另建写盘路径）。'
        })
      : null,
    el('div', { className: 'field' }, [el('label', { for: 'edit-progress', text: '追加今日进展' }), progressInput]),
    el('div', { className: 'field' }, [el('label', { for: 'edit-state', text: `当前状态（现为：${row.state || '待推进'}）` }), stateSelect]),
    el('div', { className: 'field' }, [
      el('label', { for: 'edit-wait', text: '在等什么' }),
      waitInput,
      el('label', { className: 'check-row' }, [clearWaitCheck, el('span', { text: '清空「在等什么」' })])
    ]),
    el('div', { className: 'field' }, [
      el('label', { for: 'edit-next', text: '下一步' }),
      nextInput,
      el('label', { className: 'check-row' }, [clearNextCheck, el('span', { text: '清空「下一步」' })])
    ]),
    el('div', { className: 'field' }, [el('label', { for: 'edit-owner', text: '更改负责人' }), ownerInput]),
    el('div', { className: 'field' }, [el('label', { for: 'edit-done', text: '更改完成状态' }), doneSelect]),
    rollbackCheck
      ? el('label', { className: 'check-row' }, [rollbackCheck, el('span', { text: '若 Mac 提醒同步失败则自动尝试条件回退任务页' })])
      : null,
    el('div', { className: 'sheet-actions' }, [previewBtn]),
    statusBox,
    previewContainer
  ].filter(Boolean)

  body.append(...nodes)
  focusSheetStart()
}

function openCloseoutSheet(initialRow, { mode = 'close', triggerEl = null } = {}) {
  if (!data || !initialRow) {
    showToast('看板数据尚未就绪，请先刷新后重试。', 'warn')
    return
  }
  let row = initialRow
  const isBackfill = mode === 'backfill'
  const todayYmd = getPanelTodayYmd()
  const supportsBackfill = Boolean(data.writeCapabilities?.supportsCloseoutBackfill)
  const supportsRollback = Boolean(data.writeCapabilities?.supportsRollback)
  const saved = closeDrafts.get(row.receiptKey)
  const restored = Boolean(saved && saved.mode === mode)

  const state = {
    note: restored ? saved.note || '' : '',
    source: restored ? saved.source || '' : '',
    context: restored ? saved.context || '' : '',
    actualDoneDate: isBackfill ? '' : restored && saved.actualDoneDate ? saved.actualDoneDate : todayYmd,
    submitting: false,
    cachedPreview: null,
    guardMode: null
  }

  const isDirty = () =>
    Boolean(
      state.note.trim() ||
        state.source ||
        state.context.trim() ||
        (!isBackfill && state.actualDoneDate && state.actualDoneDate !== todayYmd)
    )

  const body = openSheet(
    isBackfill ? `补录完成说明 · ${row.title.slice(0, 22)}` : `关单并补录依据 · ${row.title.slice(0, 22)}`,
    triggerEl
  )

  if (!row.canEdit) {
    const msg = '当前任务缺少版本校验哈希（blockHash）或非待办项，暂不支持关单或补录；请先刷新看板核对。'
    showToast(msg, 'warn')
    body.append(
      buildSheetContextBox(row),
      el('div', { className: 'err-text', text: msg }),
      el('div', { className: 'sheet-actions' }, [
        el('button', {
          type: 'button',
          className: 'primary',
          text: '刷新看板并重试',
          onclick: async () => {
            closeSheet(true)
            await refresh(true)
          }
        })
      ])
    )
    focusSheetStart()
    return
  }

  const inputSignature = (skipNote) =>
    JSON.stringify({
      rev: data?.snapshotRev || '',
      taskKey: row.taskKey,
      mode,
      skipNote: Boolean(skipNote),
      note: state.note.trim(),
      source: state.source,
      context: state.context.trim(),
      actualDoneDate: state.actualDoneDate
    })

  const invalidateCachedPreview = () => {
    state.cachedPreview = null
    state.guardMode = null
    guardBox.hidden = true
    guardBox.replaceChildren()
  }

  const infoBox = el('div', {
    className: 'hint',
    text: isBackfill
      ? '仅追加原任务页完成补录行，锁定原完成日期，不改动 Mac 提醒。'
      : row.session
        ? '仅写原任务页并同步提醒；不会发消息或关闭关联会话。'
        : '先持久化完成依据到原任务页，再同步完成状态与 Mac 提醒；不会隐式发消息。'
  })

  const restoredBanner = restored
    ? el('div', { className: 'badge info', id: 'close-draft-restored', text: '已恢复未提交会话草稿（未写任务页）' })
    : null

  const noteInput = el('textarea', {
    id: 'close-note',
    rows: 3,
    maxlength: 400,
    placeholder: isBackfill
      ? '必填：补记完成依据、结论或确认背景…'
      : '可选：1–3 句写明完成依据或线下沟通结论…'
  })
  noteInput.value = state.note

  const pillsWrap = el('div', { className: 'source-pills', id: 'close-sources' })
  const pillButtons = closeoutSources.map(([code, label]) => {
    const btn = el('button', {
      type: 'button',
      className: 'source-pill',
      'data-source': code,
      'aria-pressed': String(state.source === code),
      text: label,
      onclick: () => {
        if (state.submitting) return
        state.source = state.source === code ? '' : code
        for (const [c, b] of pillButtons) b.setAttribute('aria-pressed', String(state.source === c))
        invalidateCachedPreview()
        syncActionLabels()
      }
    })
    pillsWrap.append(btn)
    return [code, btn]
  })

  const ctxInput = el('input', {
    type: 'text',
    id: 'close-context',
    maxlength: 80,
    placeholder: '可选：确认人或场景，如 李四·会后口头确认'
  })
  ctxInput.value = state.context

  const dateInput = !isBackfill
    ? el('input', {
        type: 'date',
        id: 'close-actual-date',
        max: todayYmd,
        'aria-label': '实际完成日期'
      })
    : null
  if (dateInput) dateInput.value = state.actualDoneDate

  const dateHint = el('div', {
    className: 'hint',
    id: 'close-date-hint',
    text: isBackfill
      ? `原完成日期：${row.doneDate || '已记录'}（锁定不变） · 记录时间按提交时刻生成`
      : ''
  })

  const rbCheck = !isBackfill && supportsRollback ? el('input', { type: 'checkbox', id: 'close-rb' }) : null
  const statusBox = el('div', { id: 'close-status' })
  const guardBox = el('div', { className: 'guard-box', id: 'close-guard', hidden: true })

  const saveDraftBtn = el('button', {
    type: 'button',
    id: 'close-save-draft',
    text: '暂存草稿',
    onclick: () => {
      if (state.submitting) return
      closeDrafts.set(row.receiptKey, {
        mode,
        note: state.note,
        source: state.source,
        context: state.context,
        actualDoneDate: state.actualDoneDate
      })
      closeSheet(true)
      const msg = '已暂存会话草稿（未写入任务页）'
      showToast(msg, 'info')
      setCardReceipt(row.receiptKey, { taskTitle: row.title, tone: 'ok', text: msg })
    }
  })

  const cancelBtn = el('button', {
    type: 'button',
    id: 'close-cancel',
    text: '取消',
    onclick: () => closeSheet(false)
  })

  const quickDoneBtn = !isBackfill
    ? el('button', {
        type: 'button',
        id: 'close-quick-done',
        text: '直接完成（不补录）',
        onclick: () => void runSubmit({ skipNote: true, confirmedQuickSkip: false })
      })
    : null

  const submitBtn = el('button', {
    type: 'button',
    className: 'primary',
    id: 'close-submit',
    text: isBackfill ? '保存补录说明' : '直接完成（不补录）',
    onclick: () => void runSubmit({ skipNote: false, confirmedQuickSkip: false })
  })

  function syncActionLabels() {
    const hasContent = Boolean(state.note.trim() || state.source || state.context.trim())
    const backdated = Boolean(!isBackfill && state.actualDoneDate && state.actualDoneDate !== todayYmd)
    if (!isBackfill) {
      dateHint.textContent = backdated
        ? `将写入 ✅ ${state.actualDoneDate}（归入近期完成，记录时间仍按提交时刻生成）`
        : `写入头行 ✅ ${todayYmd}（记录时间按 Asia/Shanghai 实时生成，原截止日不变）`
      if (quickDoneBtn) quickDoneBtn.hidden = !(hasContent || backdated)
      submitBtn.textContent = state.submitting
        ? '正在持久化并完成…'
        : hasContent || backdated
          ? '保存依据并完成'
          : '直接完成（不补录）'
    } else {
      submitBtn.textContent = state.submitting ? '正在保存补录…' : '保存补录说明'
      submitBtn.disabled = state.submitting || !supportsBackfill
    }
  }

  noteInput.oninput = () => {
    state.note = noteInput.value
    invalidateCachedPreview()
    syncActionLabels()
  }
  ctxInput.oninput = () => {
    state.context = ctxInput.value
    invalidateCachedPreview()
    syncActionLabels()
  }
  if (dateInput) {
    dateInput.onchange = () => {
      state.actualDoneDate = dateInput.value
      invalidateCachedPreview()
      syncActionLabels()
    }
  }

  function showCancelDirtyGuard() {
    state.guardMode = 'cancel_dirty'
    guardBox.hidden = false
    guardBox.replaceChildren(
      el('div', { text: '有未提交的补录内容，关闭前请选择：' }),
      el('div', { className: 'sheet-actions' }, [
        el('button', {
          type: 'button',
          className: 'primary',
          id: 'close-guard-save',
          text: '暂存草稿并关闭',
          onclick: () => {
            closeDrafts.set(row.receiptKey, {
              mode,
              note: state.note,
              source: state.source,
              context: state.context,
              actualDoneDate: state.actualDoneDate
            })
            closeSheet(true)
            showToast('已暂存草稿并关闭抽屉（未写入任务页）', 'info')
            render()
          }
        }),
        el('button', {
          type: 'button',
          className: 'danger-btn',
          id: 'close-guard-discard',
          text: '丢弃草稿',
          onclick: () => {
            closeDrafts.delete(row.receiptKey)
            closeSheet(true)
            showToast('已丢弃草稿', 'info', 2500)
            render()
          }
        }),
        el('button', {
          type: 'button',
          id: 'close-guard-keep',
          text: '继续编辑',
          onclick: () => {
            state.guardMode = null
            guardBox.hidden = true
            guardBox.replaceChildren()
          }
        })
      ])
    )
    guardBox.scrollIntoView({ block: 'nearest' })
  }

  function showQuickSkipGuard() {
    state.guardMode = 'quick_done_has_input'
    guardBox.hidden = false
    guardBox.replaceChildren(
      el('div', { text: '已填写的补录内容不会写入任务页（会保留为草稿），确认仍直接完成？' }),
      el('div', { className: 'sheet-actions' }, [
        el('button', {
          type: 'button',
          className: 'primary',
          id: 'close-guard-confirm-quick',
          text: '确认直接完成（不补录）',
          onclick: () => void runSubmit({ skipNote: true, confirmedQuickSkip: true })
        }),
        el('button', {
          type: 'button',
          id: 'close-guard-back',
          text: '返回保存依据',
          onclick: () => {
            state.guardMode = null
            guardBox.hidden = true
            guardBox.replaceChildren()
          }
        })
      ])
    )
    guardBox.scrollIntoView({ block: 'nearest' })
  }

  activeSheetCloseGuard = () => {
    if (state.submitting) return false
    if (isDirty()) {
      showCancelDirtyGuard()
      return false
    }
    return true
  }

  function renderStatusError(text, { showRefresh = false } = {}) {
    statusBox.className = 'err-text'
    showToast(text, 'err')
    const children = [el('div', { text })]
    if (showRefresh) {
      children.push(
        el('div', { className: 'sheet-actions' }, [
          el('button', {
            type: 'button',
            className: 'primary',
            id: 'close-refresh-keep',
            text: '刷新快照并保留草稿',
            onclick: async () => {
              await refresh(true)
              const freshRow = (data?.rows || []).find((r) => r.receiptKey === row.receiptKey)
              if (!freshRow) {
                renderStatusError('刷新后未找到该任务，可能已被移除。')
                return
              }
              row = freshRow
              state.cachedPreview = null
              hideToast()
              statusBox.className = 'ok-text'
              const okMsg = '已刷新任务快照并保留全部输入，请重新提交。'
              statusBox.textContent = okMsg
              showToast(okMsg, 'ok')
            }
          })
        ])
      )
    }
    statusBox.replaceChildren(...children)
    statusBox.scrollIntoView({ block: 'nearest' })
  }

  async function runSubmit({ skipNote = false, confirmedQuickSkip = false } = {}) {
    if (state.submitting || !data) return
    const hasContent = Boolean(state.note.trim() || state.source || state.context.trim())
    const backdated = Boolean(!isBackfill && state.actualDoneDate && state.actualDoneDate !== todayYmd)

    if (skipNote && hasContent && !confirmedQuickSkip) {
      showQuickSkipGuard()
      return
    }
    if (isBackfill && !state.note.trim()) {
      renderStatusError('请先填写完成依据或背景说明。')
      return
    }
    if (!isBackfill && !skipNote && state.actualDoneDate && state.actualDoneDate > todayYmd) {
      renderStatusError(`实际完成日期（${state.actualDoneDate}）不能晚于今日（${todayYmd}）。`)
      return
    }

    const effectiveSkip = !isBackfill && (skipNote || (!hasContent && !backdated))
    if (!supportsBackfill && !effectiveSkip) {
      renderStatusError('当前 4318 后端未开启受控关单补录，请点「直接完成（不补录）」。')
      return
    }

    state.submitting = true
    state.guardMode = null
    guardBox.hidden = true
    guardBox.replaceChildren()
    submitBtn.disabled = true
    if (quickDoneBtn) quickDoneBtn.disabled = true
    saveDraftBtn.disabled = true
    cancelBtn.disabled = true
    syncActionLabels()
    hideToast()
    statusBox.className = ''
    statusBox.textContent = '正在校验版本快照并持久化写回…'

    try {
      const sig = inputSignature(effectiveSkip)
      let previewInfo = state.cachedPreview && state.cachedPreview.signature === sig ? state.cachedPreview : null
      if (!previewInfo) {
        const patch = isBackfill
          ? {
              closeoutBackfill: {
                mode: 'backfill',
                note: state.note.trim(),
                source: state.source || '',
                context: state.context.trim()
              }
            }
          : !supportsBackfill && effectiveSkip
            ? { setDone: true }
            : effectiveSkip
              ? { setDone: true, closeoutBackfill: { mode: 'close', actualDoneDate: todayYmd } }
              : {
                  setDone: true,
                  closeoutBackfill: {
                    mode: 'close',
                    note: state.note.trim(),
                    source: state.source || '',
                    context: state.context.trim(),
                    actualDoneDate: state.actualDoneDate || todayYmd
                  }
                }
        const prev = await rpc('task.update.preview', {
          taskKey: row.taskKey,
          snapshotRev: data.snapshotRev,
          patch
        })
        if (!prev.ok) {
          const isStale = prev.code === 'stale_snapshot' || prev.code === 'SNAPSHOT_MISMATCH'
          renderStatusError(`${prev.error || '预览校验失败'}（${prev.code || 'error'}）`, { showRefresh: isStale })
          return
        }
        previewInfo = {
          signature: sig,
          confirmToken: prev.confirmToken,
          idempotencyKey: prev.idempotencyKey
        }
        state.cachedPreview = previewInfo
      }

      const ap = await rpc('task.update.apply', {
        confirmToken: previewInfo.confirmToken,
        confirmed: true,
        idempotencyKey: previewInfo.idempotencyKey,
        rollbackOnPartialFailure: Boolean(rbCheck && rbCheck.checked)
      })

      if (!ap.ok && ap.rolledBack === true && !ap.partialFailed) {
        state.cachedPreview = null
        closeSheet(true)
        const msg = ap.error || 'Mac 提醒失败，任务页已由后端自动安全回退'
        showToast(msg, 'warn')
        setCardReceipt(row.receiptKey, {
          taskTitle: row.title,
          tone: 'warn',
          text: msg,
          opId: null,
          rolledBack: true,
          partialFailed: false,
          retrySide: null,
          canRollback: false,
          canUndo: false
        })
        await refresh(true)
        return
      }

      if (!ap.ok && !ap.partialFailed) {
        const isConflict =
          ap.statusCode === 409 ||
          ap.statusCode === 404 ||
          ap.code === 'SNAPSHOT_MISMATCH' ||
          ap.code === 'stale_snapshot' ||
          ap.code === 'TASK_NOT_FOUND' ||
          ap.code === 'TASK_ALREADY_DONE' ||
          ap.code === 'TASK_NOT_DONE'
        if (isConflict || ap.code === 'invalid_confirm_token') {
          state.cachedPreview = null
        }
        renderStatusError(`${ap.error || ap.message || '写回被阻断'}（${ap.code || 'error'}）`, {
          showRefresh: isConflict
        })
        return
      }

      if (effectiveSkip && hasContent) {
        closeDrafts.set(row.receiptKey, {
          mode,
          note: state.note,
          source: state.source,
          context: state.context,
          actualDoneDate: state.actualDoneDate
        })
      } else {
        closeDrafts.delete(row.receiptKey)
      }
      state.cachedPreview = null
      closeSheet(true)
      if (ap.opId) dismissedRecoveryOps.delete(ap.opId)
      const msg = ap.error || ap.message || (ap.ok ? '已保存并完成' : '部分写回失败')
      showToast(msg, ap.ok ? 'ok' : 'warn')
      const isFreshMarkDone = Boolean(ap.ok && ap.isMarkDone && ap.writeConfirmed && !ap.partialFailed)
      setCardReceipt(
        row.receiptKey,
        {
          taskTitle: row.title,
          tone: ap.ok ? 'ok' : 'warn',
          text: msg,
          opId: ap.opId || null,
          isMarkDone: Boolean(ap.isMarkDone),
          writeConfirmed: Boolean(ap.writeConfirmed),
          autoDismissAt: ap.autoDismissAt || null,
          autoDismissMs: Number.isFinite(ap.autoDismissMs) && ap.autoDismissMs > 0 ? ap.autoDismissMs : null,
          freshInSession: isFreshMarkDone,
          awaitingVisible: isFreshMarkDone,
          visibleDeadlineMs: null,
          partialFailed: Boolean(ap.partialFailed),
          failedSide: ap.failedSide || null,
          retrySide: ap.retrySide || null,
          canRollback: Boolean(ap.canRollback),
          canUndo: Boolean(ap.canUndo)
        },
        { skipRender: true }
      )
      if (!applyFastBoardUpdate(ap.board)) {
        await refresh(true)
      }
    } catch (err) {
      renderStatusError(`写回异常：${err?.message || err}`)
    } finally {
      state.submitting = false
      submitBtn.disabled = false
      if (quickDoneBtn) quickDoneBtn.disabled = false
      saveDraftBtn.disabled = false
      cancelBtn.disabled = false
      syncActionLabels()
    }
  }

  body.append(
    ...[
      buildSheetContextBox(row),
      infoBox,
      restoredBanner,
      !supportsBackfill
        ? el('div', {
            className: 'warn-text',
            text: '当前连接的 4318 后端未开启受控关单补录（BOARD_CONTROLLED_UPDATE=0），仅可直接完成（不补录）。'
          })
        : null,
      el('div', { className: 'field' }, [
        el('label', { for: 'close-note', text: isBackfill ? '完成依据与背景（必填）' : '完成依据与背景（可选）' }),
        noteInput
      ]),
      el('div', { className: 'field' }, [el('label', { text: '来源（可选，线下沟通置首）' }), pillsWrap]),
      el('div', { className: 'field' }, [el('label', { for: 'close-context', text: '确认人 / 场景（可选）' }), ctxInput]),
      !isBackfill
        ? el('div', { className: 'field' }, [
            el('div', { className: 'date-row' }, [
              el('label', { for: 'close-actual-date', text: '实际完成日期' }),
              dateInput
            ]),
            dateHint
          ])
        : dateHint,
      rbCheck
        ? el('label', { className: 'check-row' }, [rbCheck, el('span', { text: '若 Mac 提醒同步失败则自动尝试条件回退任务页' })])
        : null,
      statusBox,
      guardBox,
      el('div', { className: 'sheet-actions' }, [saveDraftBtn, cancelBtn, quickDoneBtn, submitBtn].filter(Boolean))
    ].filter(Boolean)
  )

  syncActionLabels()
  try {
    noteInput.focus({ preventScroll: true })
  } catch {
    noteInput.focus()
  }
}

async function handleQuickReopen(row) {
  if (!data || !row) return
  if (!row.canEdit) {
    showToast('当前任务缺少版本哈希（blockHash），请刷新看板后再重新打开。', 'warn')
    return
  }
  showToast('正在校验快照并重新打开（保留全部历史关单记录）…', 'info', 2500)
  setCardReceipt(row.receiptKey, { taskTitle: row.title, tone: 'ok', text: '正在校验快照并重新打开（保留全部历史关单记录）…' })
  try {
    const prev = await rpc('task.update.preview', {
      taskKey: row.taskKey,
      snapshotRev: data.snapshotRev,
      patch: { setDone: false }
    })
    if (!prev.ok) {
      const msg = `${prev.error || '重开校验失败'}（${prev.code || 'error'}）`
      showToast(msg, 'err')
      setCardReceipt(row.receiptKey, { taskTitle: row.title, tone: 'err', text: msg })
      return
    }
    const ap = await rpc('task.update.apply', {
      confirmToken: prev.confirmToken,
      confirmed: true,
      idempotencyKey: prev.idempotencyKey
    })
    if (!ap.ok && !ap.partialFailed) {
      const msg = `${ap.error || ap.message || '重新打开失败'}（${ap.code || 'error'}）`
      showToast(msg, 'err')
      setCardReceipt(row.receiptKey, { taskTitle: row.title, tone: 'err', text: msg })
      return
    }
    if (ap.opId) dismissedRecoveryOps.delete(ap.opId)
    const msg = ap.error || ap.message || '已重新打开并保留全部历史记录'
    showToast(msg, ap.ok ? 'ok' : 'warn')
    setCardReceipt(row.receiptKey, {
      taskTitle: row.title,
      tone: ap.ok ? 'ok' : 'warn',
      text: msg,
      opId: ap.opId || null,
      partialFailed: Boolean(ap.partialFailed),
      failedSide: ap.failedSide || null,
      retrySide: ap.retrySide || null,
      canRollback: Boolean(ap.canRollback),
      canUndo: Boolean(ap.canUndo)
    })
    await refresh(true)
  } catch (err) {
    const msg = `重开异常：${err?.message || err}`
    showToast(msg, 'err')
    setCardReceipt(row.receiptKey, { taskTitle: row.title, tone: 'err', text: msg })
  }
}

async function handleReceiptAction(receiptKey, kind, receipt, { fromHistory = false } = {}) {
  showToast(
    kind === 'retry' ? '正在执行单端补写…' : kind === 'rollback' ? '正在执行条件回退…' : '正在执行安全撤销…',
    'info',
    2500
  )
  try {
    let res
    if (kind === 'retry') {
      res = await rpc('task.update.retrySide', {
        opId: receipt.opId,
        onlySide: receipt.retrySide?.onlySide || receipt.failedSide || 'reminders'
      })
    } else if (kind === 'rollback') {
      res = await rpc('task.update.rollback', { opId: receipt.opId })
    } else if (kind === 'undo') {
      res = await rpc('task.update.undo', { opId: receipt.opId })
    }
    if (!res?.ok) {
      const isPartialUndo = Boolean(res?.code === 'PARTIAL_UNDO_FAILED' || (kind === 'undo' && res?.partialFailed))
      const msg = `${res?.error || '操作失败'}（${res?.code || 'error'}）`
      showToast(msg, isPartialUndo ? 'warn' : 'err')
      setCardReceipt(receiptKey, {
        ...receipt,
        tone: isPartialUndo ? 'warn' : 'err',
        isMarkDone: false,
        writeConfirmed: false,
        autoDismissAt: null,
        autoDismissMs: null,
        freshInSession: false,
        awaitingVisible: false,
        visibleDeadlineMs: null,
        partialFailed: isPartialUndo ? true : receipt.partialFailed,
        retrySide: isPartialUndo ? null : receipt.retrySide,
        canRollback: res?.canRollback === false || isPartialUndo ? false : receipt.canRollback,
        canUndo: isPartialUndo ? Boolean(res?.canUndo !== false) : res?.canUndo === false ? false : receipt.canUndo,
        text: msg
      })
      if (isPartialUndo || res?.canRollback === false || res?.canUndo === false || fromHistory) {
        await refresh(true)
        if (activeSheetKind === 'history') renderHistorySheetBody()
      }
      return
    }
    const msg = res.message || '操作已完成'
    showToast(msg, 'ok')
    const isFreshMarkDone = Boolean(res.isMarkDone && res.writeConfirmed)
    setCardReceipt(
      receiptKey,
      {
        taskTitle: receipt.taskTitle,
        tone: 'ok',
        text: msg,
        opId: res.opId || null,
        isMarkDone: Boolean(res.isMarkDone),
        writeConfirmed: Boolean(res.writeConfirmed),
        autoDismissAt: res.autoDismissAt || null,
        autoDismissMs: Number.isFinite(res.autoDismissMs) && res.autoDismissMs > 0 ? res.autoDismissMs : null,
        freshInSession: isFreshMarkDone,
        awaitingVisible: isFreshMarkDone,
        visibleDeadlineMs: null,
        partialFailed: false,
        failedSide: null,
        canUndo: Boolean(res.canUndo),
        canRollback: false,
        retrySide: null
      },
      { skipRender: Boolean(res.board && !res.board.error) }
    )
    if (!applyFastBoardUpdate(res.board)) {
      await refresh(true)
    }
    if (activeSheetKind === 'history') renderHistorySheetBody()
  } catch (err) {
    const msg = `执行异常：${err?.message || err}`
    showToast(msg, 'err')
    setCardReceipt(receiptKey, {
      ...receipt,
      tone: 'err',
      isMarkDone: false,
      writeConfirmed: false,
      autoDismissAt: null,
      autoDismissMs: null,
      freshInSession: false,
      awaitingVisible: false,
      visibleDeadlineMs: null,
      text: msg
    })
  }
}

function formatHistoryTime(iso) {
  if (!iso) return ''
  const dt = new Date(iso)
  if (Number.isNaN(dt.getTime())) return ''
  return dt.toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
}

function buildHistoryItemNode(op) {
  let badgeCls = 'badge info'
  let badgeText = '已记录'
  if (op.partialFailed && !op.undone && !op.rolledBack) {
    badgeCls = 'badge warn'
    badgeText = '部分失败·待恢复'
  } else if (op.undone) {
    badgeCls = 'badge info'
    badgeText = '已撤销'
  } else if (op.rolledBack) {
    badgeCls = 'badge warn'
    badgeText = '已回退'
  } else if (op.actionType === 'task_create') {
    badgeCls = 'badge'
    badgeText = '已新建'
  } else if (op.status === 'succeeded' && op.receiptDismissed && op.canUndo) {
    badgeCls = 'badge'
    badgeText = '已完成·回执已收起'
  } else if (op.status === 'succeeded' && op.canUndo) {
    badgeCls = 'badge'
    badgeText = op.isMarkDone ? '已完成·可撤销' : '已写回·可撤销'
  } else if (op.status !== 'succeeded') {
    badgeCls = 'badge danger'
    badgeText = '失败'
  }

  const recLike = {
    opId: op.opId,
    receiptKey: op.receiptKey,
    taskTitle: op.taskTitle,
    partialFailed: op.partialFailed,
    failedSide: op.failedSide,
    retrySide: op.canRetrySide ? { opId: op.opId, onlySide: op.failedSide || 'reminders' } : null,
    canRollback: op.canRollback,
    canUndo: op.canUndo
  }
  const btns = []
  if (op.canRetrySide) {
    btns.push(
      el('button', {
        type: 'button',
        className: 'primary',
        text: op.failedSide === 'obsidian' ? '仅补任务页' : '仅补 Mac 提醒',
        onclick: () => void handleReceiptAction(op.receiptKey, 'retry', recLike, { fromHistory: true })
      })
    )
  }
  if (op.canRollback) {
    btns.push(
      el('button', {
        type: 'button',
        className: 'danger-btn',
        text: '安全回退任务页',
        onclick: () => void handleReceiptAction(op.receiptKey, 'rollback', recLike, { fromHistory: true })
      })
    )
  }
  if (op.canUndo) {
    btns.push(
      el('button', {
        type: 'button',
        'data-history-undo': op.opId,
        text: '安全撤销',
        onclick: () => void handleReceiptAction(op.receiptKey, 'undo', recLike, { fromHistory: true })
      })
    )
  }

  const metaParts = [op.project, op.patchSummary, formatHistoryTime(op.updatedAt || op.createdAt)].filter(Boolean)
  return el('div', { className: `history-item${op.partialFailed ? ' is-warn' : ''}`, 'data-history-op': op.opId }, [
    el('div', { className: 'history-item-head' }, [
      el('strong', { text: op.taskTitle || '未命名任务' }),
      el('span', { className: badgeCls, text: badgeText })
    ]),
    metaParts.length ? el('div', { className: 'history-item-meta', text: metaParts.join(' · ') }) : null,
    op.message ? el('div', { className: 'history-item-msg', text: op.message }) : null,
    btns.length ? el('div', { className: 'card-actions' }, btns) : null
  ])
}

function renderHistorySheetBody() {
  const body = $('#sheet-body')
  if (!body || activeSheetKind !== 'history') return
  const ops = Array.isArray(data?.recentWriteOps) ? data.recentWriteOps : []
  const intro = el('div', {
    className: 'hint',
    text: '成功且写回确认的「标记完成」回执默认约 10 秒后自动收起；刷新或重开面板不会弹回，您可随时在此查看记录或执行安全撤销。失败与部分失败提示不会自动隐藏。'
  })
  if (!ops.length) {
    body.replaceChildren(
      intro,
      el('div', { className: 'empty-state-box', text: '暂无近期写回或新建任务记录。' })
    )
    return
  }
  body.replaceChildren(
    intro,
    el('div', { className: 'history-list', id: 'history-list' }, ops.map(buildHistoryItemNode))
  )
}

function openHistorySheet(triggerEl = null) {
  openSheet('操作历史与安全撤销', triggerEl, { kind: 'history' })
  renderHistorySheetBody()
  focusSheetStart()
}

function openCreateTaskSheet(triggerEl = null) {
  if (!data) {
    showToast('看板数据尚未就绪，请先刷新后重试。', 'warn')
    return
  }
  const loc = data.taskLocation || {
    displayPath: '~/work/WorkboardVault/tasks',
    remindersListName: 'Workboard Tasks',
    files: [{ file: 'demo-a.md', project: '示例甲', exists: false }]
  }
  const body = openSheet('新建本地任务', triggerEl, { kind: 'create' })

  if (data.writeCapabilities?.supportsTaskCreate === false) {
    body.append(
      el('div', {
        className: 'warn-text',
        text: `当前连接的旧版 4318 后端未开放新建任务接口。您可直接前往 ${loc.displayPath} 编辑 Markdown 任务文件，或升级并重启后端后再试。`
      })
    )
    focusSheetStart()
    return
  }

  const files = Array.isArray(loc.files) && loc.files.length ? loc.files : [{ file: 'demo-a.md', project: '示例甲', exists: false }]
  const titleInput = el('input', {
    type: 'text',
    id: 'create-title',
    maxlength: 200,
    placeholder: '必填：例如 整理本周方案或演示新建/编辑/完成'
  })
  const fileSelect = el('select', { id: 'create-file', 'aria-label': '目标任务文件' })
  for (const f of files) {
    fileSelect.add(new Option(`${f.project || f.file}（${f.file}）`, f.file))
  }
  const ownerInput = el('input', {
    type: 'text',
    id: 'create-owner',
    maxlength: 80,
    value: '本人',
    placeholder: '默认：本人'
  })
  const dueInput = el('input', { type: 'date', id: 'create-due', 'aria-label': '截止日期' })
  const waitingInput = el('input', {
    type: 'text',
    id: 'create-waiting',
    maxlength: 200,
    placeholder: '可选：当前在等什么'
  })
  const nextInput = el('input', {
    type: 'text',
    id: 'create-next',
    maxlength: 240,
    placeholder: '可选：下一步准备做什么'
  })
  const remReady = data.remindersStatus?.state === 'ok'
  const syncRemCheck = el('input', {
    type: 'checkbox',
    id: 'create-sync-reminder',
    disabled: !remReady
  })
  const statusBox = el('div', { id: 'create-status' })
  let submitting = false

  const submitBtn = el('button', {
    type: 'button',
    className: 'primary',
    id: 'create-submit',
    text: '创建任务',
    onclick: async () => {
      if (submitting) return
      const title = titleInput.value.trim()
      if (!title) {
        statusBox.className = 'err-text'
        statusBox.textContent = '请填写任务标题。'
        safeFocus(titleInput)
        return
      }
      submitting = true
      submitBtn.disabled = true
      statusBox.className = ''
      statusBox.textContent = '正在原子写入任务文件并回读确认…'
      try {
        const selectedFile = fileSelect.value || 'demo-a.md'
        const matchedFile = files.find((f) => f.file === selectedFile)
        const payload = {
          title,
          file: selectedFile,
          project: matchedFile?.project || '',
          owner: ownerInput.value.trim() || '本人',
          dueDate: dueInput.value || '',
          waitingFor: waitingInput.value.trim(),
          nextAfterCondition: nextInput.value.trim(),
          syncReminder: Boolean(remReady && syncRemCheck.checked),
          idempotencyKey: makeClientIdem('crt')
        }
        const res = await rpc('task.create', payload, 20000)
        if (!res?.ok) {
          statusBox.className = 'err-text'
          statusBox.textContent = `${res?.error || '创建任务失败'}（${res?.code || 'error'}）`
          showToast(statusBox.textContent, 'err')
          return
        }
        closeSheet(true)
        if (res.board && !res.board.error) {
          data = res.board
          syncDurableReceiptsFromBoard(data)
          renderWorkspaceOptions()
          render()
        } else {
          await refresh(true)
        }
        showToast(res.message || '已新建任务并回读确认', 'ok')
      } catch (err) {
        statusBox.className = 'err-text'
        statusBox.textContent = `创建任务异常：${err?.message || err}`
        showToast(statusBox.textContent, 'err')
      } finally {
        submitting = false
        if (submitBtn.isConnected) submitBtn.disabled = false
      }
    }
  })

  activeSheetCloseGuard = () => !submitting

  body.append(
    el('div', { className: 'sheet-context' }, [
      el('div', { className: 'sheet-context-meta', text: `写入目录：${loc.displayPath}` }),
      el('div', { className: 'hint', text: '按现有 Markdown 任务文件格式原子追加并回读确认，不改动其他已有任务。' })
    ]),
    el('div', { className: 'field' }, [el('label', { for: 'create-title', text: '任务标题（必填）' }), titleInput]),
    el('div', { className: 'field' }, [el('label', { for: 'create-file', text: '目标项目文件' }), fileSelect]),
    el('div', { className: 'field' }, [el('label', { for: 'create-owner', text: '当前处理人' }), ownerInput]),
    el('div', { className: 'field' }, [
      el('div', { className: 'date-row' }, [el('label', { for: 'create-due', text: '截止日期（可选）' }), dueInput])
    ]),
    el('div', { className: 'field' }, [el('label', { for: 'create-waiting', text: '在等什么（可选）' }), waitingInput]),
    el('div', { className: 'field' }, [el('label', { for: 'create-next', text: '下一步（可选）' }), nextInput]),
    el('label', { className: 'check-row' }, [
      syncRemCheck,
      el('span', {
        text: remReady
          ? `同步在 Mac 提醒「${loc.remindersListName}」创建对应提醒`
          : `同步创建 Mac 提醒（当前未授权「${loc.remindersListName}」，授权后可用）`
      })
    ]),
    statusBox,
    el('div', { className: 'sheet-actions' }, [
      el('button', { type: 'button', text: '取消', onclick: () => closeSheet(false) }),
      submitBtn
    ])
  )

  safeFocus(titleInput)
}

function renderRemindersBar() {
  const bar = $('#reminders-bar')
  if (!bar) return
  const rem = data?.remindersStatus
  if (!data || !rem || rem.state === 'ok' || rem.state === 'unknown') {
    bar.hidden = true
    bar.replaceChildren()
    return
  }

  if (rem.state === 'permission_denied') {
    bar.hidden = false
    bar.className = 'reminders-bar is-warn'
    const btns = []
    if (rem.canRequestNativeAuth) {
      const authBtn = el('button', {
        type: 'button',
        id: 'rem-request-auth',
        className: 'primary',
        text: '授权 Mac 提醒事项',
        onclick: async () => {
          authBtn.disabled = true
          authBtn.textContent = '等待系统授权…'
          showToast('已发起系统提醒事项授权请求，请在系统弹窗中确认。', 'info', 4000)
          try {
            const res = await rpc('reminders.requestAuth', null, 55000)
            if (res?.ok) {
              showToast(res.message || 'Mac 提醒事项已授权，正在刷新看板…', 'ok')
              await refresh(true)
            } else {
              showToast(res?.error || '尚未获得 Mac 提醒事项授权，可继续使用看板或前往系统设置开启。', 'warn')
            }
          } catch (err) {
            showToast(`请求授权异常：${err?.message || err}`, 'err')
          } finally {
            if (authBtn.isConnected) {
              authBtn.disabled = false
              authBtn.textContent = '授权 Mac 提醒事项'
            }
          }
        }
      })
      btns.push(authBtn)
    }
    btns.push(
      el('button', {
        type: 'button',
        id: 'rem-open-settings',
        text: '打开系统设置 ↗',
        onclick: async () => {
          try {
            const res = await rpc('reminders.openSettings', null, 10000)
            showToast(res?.ok ? res.message || '已打开系统设置 → 隐私与安全性 → 提醒事项' : res?.error || '打开系统设置失败', res?.ok ? 'info' : 'err')
          } catch (err) {
            showToast(`打开系统设置失败：${err?.message || err}`, 'err')
          }
        }
      })
    )
    bar.replaceChildren(
      el('div', {
        className: 'reminders-bar-text',
        text: `Mac 提醒事项未授权（列表：${rem.listName || 'Workboard Tasks'}）：您可继续正常使用看板管理本地任务；如需与 Mac 提醒双向同步，请点击授权并由您批准系统弹窗。`
      }),
      el('div', { className: 'card-actions' }, btns)
    )
    return
  }

  bar.hidden = false
  bar.className = 'reminders-bar is-info'
  bar.replaceChildren(
    el('div', {
      className: 'reminders-bar-text',
      text: `Mac 提醒状态（${rem.label || rem.state}）：${rem.message || '暂未读取到提醒列表，不影响本地 Markdown 任务使用。'}`
    })
  )
}

function renderTaskMetaBar() {
  const bar = $('#task-meta-bar')
  if (!bar) return
  if (!data) {
    bar.hidden = true
    bar.replaceChildren()
    return
  }
  const loc = data.taskLocation || {
    displayPath: '~/work/WorkboardVault/tasks',
    remindersListName: 'Workboard Tasks',
    files: [],
    canOpenDir: false
  }
  const canCreate = data.writeCapabilities?.supportsTaskCreate !== false
  const actions = []
  if (loc.canOpenDir) {
    actions.push(
      el('button', {
        type: 'button',
        id: 'open-tasks-dir',
        text: '打开目录 ↗',
        onclick: async () => {
          try {
            const res = await rpc('task.location.open', null, 10000)
            showToast(res?.ok ? res.message || '已在访达打开任务目录' : res?.error || '打开任务目录失败', res?.ok ? 'info' : 'err')
          } catch (err) {
            showToast(`打开任务目录异常：${err?.message || err}`, 'err')
          }
        }
      })
    )
  }
  actions.push(
    el('button', {
      type: 'button',
      id: 'new-task-btn',
      className: canCreate ? 'primary' : 'is-unavailable',
      text: '+ 新建任务',
      onclick: (ev) => openCreateTaskSheet(ev.currentTarget)
    })
  )
  bar.hidden = false
  bar.replaceChildren(
    el('div', { className: 'task-meta-path' }, [
      '任务位置：',
      el('code', { id: 'task-location-path', text: loc.displayPath })
    ]),
    el('div', { className: 'task-meta-actions' }, actions)
  )
}

async function handleOneClickBootstrap() {
  if (bootstrapping || loading) return
  bootstrapping = true
  renderSetupGuide()
  $('#source').textContent = '初始化中'
  setNotice('正在核验发行版后端指纹、完成本地配对并启动受信任回环服务…')
  try {
    const res = await rpc('board.bootstrap', { force: true }, 30000)
    if (!res?.ok || !res.board || res.board.error) {
      lastErrorCode = 'identity'
      lastDiagnostic = res?.diagnostic || lastDiagnostic
      const msg = res?.error || '本地初始化或启动未完成，请按下方说明核对后重试。'
      setNotice(msg)
      showToast(msg, 'err')
      return
    }
    hadConnectionFailure = false
    lastErrorCode = null
    lastDiagnostic = null
    data = res.board
    syncDurableReceiptsFromBoard(data)
    renderWorkspaceOptions()
    selectWorkspace(workspace && data.options.some((w) => w.key === workspace) ? workspace : '')
    const fullWrite = Boolean(data.writeCapabilities?.supportsControlledUpdate)
    const macOk = Boolean(data.macHomeCapabilities?.supported && data.macHomeTarget?.available)
    $('#source').textContent = data.stale
      ? '历史快照'
      : fullWrite && macOk
        ? '单一真源·Mac助手就绪'
        : fullWrite
          ? '单一真源·全字段'
          : '单一真源·状态同步'
    const bs = res.bootstrapSummary
    const toastMsg = bs?.sampleCreated
      ? bs.sampleReminderState === 'deferred_unauthorized'
        ? '已完成首次初始化并创建示例任务；Mac 提醒待授权，可先使用看板并在上方点击授权'
        : '已完成首次初始化并创建 1 条本人示例任务'
      : `已连接本地看板（已加载 ${data.rows.length} 条任务）`
    setNotice(`本地看板已就绪 · ${new Date(data.at).toLocaleString('zh-CN', { hour12: false })}`)
    showToast(toastMsg, 'ok', 5500)
  } catch (err) {
    const msg = `初始化异常：${err?.message || err}`
    setNotice(msg)
    showToast(msg, 'err')
  } finally {
    bootstrapping = false
    if (!glanceFocused()) render()
  }
}

function renderRecoveryBar(visibleReceiptKeys) {
  lastVisibleReceiptKeys = visibleReceiptKeys instanceof Set ? new Set(visibleReceiptKeys) : new Set()
  const bar = $('#recovery-bar')
  const items = []
  for (const [rKey, rec] of cardReceipts.entries()) {
    if (!rec.opId) continue
    const dismissible = isDismissibleReceipt(rec)
    if (dismissedRecoveryOps.has(rec.opId) && dismissible) continue
    const hasAction = Boolean(rec.retrySide || rec.canRollback || rec.canUndo || !dismissible)
    if (!hasAction) continue
    if (rec.partialFailed || !lastVisibleReceiptKeys.has(rKey)) {
      items.push({ rKey, rec })
    }
  }
  if (!items.length) {
    bar.hidden = true
    bar.replaceChildren()
    return
  }

  bar.hidden = false
  bar.replaceChildren(
    ...items.map(({ rKey, rec }) => {
      markReceiptVisibleAndSchedule(rKey, rec)
      const autoCollapsible = isAutoCollapsibleReceipt(rec)
      const dismissible = isDismissibleReceipt(rec)
      const btns = []
      if (rec.retrySide && rec.opId) {
        btns.push(
          el('button', {
            type: 'button',
            className: 'primary',
            text: rec.failedSide === 'obsidian' ? '仅补任务页' : '仅补 Mac 提醒',
            onclick: () => handleReceiptAction(rKey, 'retry', rec)
          })
        )
      }
      if (rec.canRollback && rec.opId) {
        btns.push(
          el('button', {
            type: 'button',
            className: 'danger-btn',
            text: '安全回退任务页',
            onclick: () => handleReceiptAction(rKey, 'rollback', rec)
          })
        )
      }
      if (rec.canUndo && rec.opId) {
        btns.push(
          el('button', {
            type: 'button',
            text: '安全撤销',
            onclick: () => handleReceiptAction(rKey, 'undo', rec)
          })
        )
      }
      if (dismissible) {
        btns.push(
          el('button', {
            type: 'button',
            text: '收起',
            onclick: () => void collapseReceipt(rKey, rec.opId, { reason: 'manual', restoreFocusToHistory: true })
          })
        )
      }
      const badgeCls = rec.partialFailed
        ? 'badge warn'
        : rec.tone === 'err'
          ? 'badge danger'
          : rec.tone === 'warn'
            ? 'badge warn'
            : 'badge'
      const badgeText = rec.partialFailed
        ? '待恢复 · 部分失败'
        : rec.tone === 'err'
          ? '操作失败 · 待处理'
          : rec.tone === 'warn'
            ? '待核对提示'
            : rec.isMarkDone
              ? '已完成 · 可撤销'
              : '可撤销回执'
      return el('div', { className: 'recovery-item', 'data-receipt-op': rec.opId }, [
        el('div', {}, [
          el('span', { className: badgeCls, text: badgeText }),
          ' ',
          el('strong', { text: rec.taskTitle ? `${rec.taskTitle.slice(0, 28)}：` : '' }),
          el('span', { text: rec.text })
        ]),
        autoCollapsible
          ? el('div', { className: 'receipt-hint', text: '约 10 秒自动收起，收起后仍可在右上角「操作历史」撤销（焦点在回执内时暂停收起）。' })
          : null,
        btns.length ? el('div', { className: 'card-actions' }, btns) : null
      ])
    })
  )
}

function buildBriefEl(row) {
  const lines = []
  let tone = ''
  if (row.conflicts?.length) {
    tone = 'danger'
    lines.push(
      el('div', { className: 'brief-line' }, [
        el('span', { className: 'brief-tag danger', text: `冲突 ${row.conflicts.length}` }),
        el('span', { text: row.conflicts[0].summary || row.conflicts[0].fieldLabel })
      ])
    )
  }
  if (row.blockedReason) {
    if (!tone) tone = 'danger'
    lines.push(
      el('div', { className: 'brief-line' }, [
        el('span', { className: 'brief-tag danger', text: '阻塞案由' }),
        el('span', { text: row.blockedReason })
      ])
    )
  }
  if (row.holdReasons?.length) {
    if (!tone) tone = 'held'
    lines.push(
      el('div', { className: 'brief-line' }, [
        el('span', { className: 'brief-tag held', text: '挂起依据' }),
        el('span', { text: row.holdReasons.join('；') })
      ])
    )
  }
  if (row.decisionReasons?.length) {
    if (!tone) tone = 'warn'
    lines.push(
      el('div', { className: 'brief-line' }, [
        el('span', { className: 'brief-tag warn', text: '待拍板' }),
        el('span', { text: row.decisionReasons.join('；') })
      ])
    )
  }
  const latestEv = row.progressEvidence?.[0]
  if (latestEv) {
    lines.push(
      el('div', { className: 'brief-line' }, [
        el('span', { className: 'brief-tag info', text: latestEv.label || '进展' }),
        el('span', { text: latestEv.text })
      ])
    )
  } else if (row.latestProgress) {
    lines.push(
      el('div', { className: 'brief-line' }, [
        el('span', { className: 'brief-tag info', text: '最新进展' }),
        el('span', { text: row.latestProgress })
      ])
    )
  }
  return { lines, tone }
}

function buildDetailsChildren(row) {
  const dateLines = []
  if (row.dueDate) dateLines.push(`Obsidian 截止：📅 ${row.dueDate}`)
  if (row.scheduledDate) dateLines.push(`Obsidian 计划：⏳ ${row.scheduledDate}`)
  if (row.doneDate) dateLines.push(`完成日期：✅ ${row.doneDate}`)
  if (row.reminderDates) {
    dateLines.push(`Mac 提醒截止：${row.reminderDates.dueDisplay || '未设置'}`)
    if (row.reminderDates.remindDisplay) dateLines.push(`Mac 提醒闹钟：${row.reminderDates.remindDisplay}`)
  }
  if (!dateLines.length) dateLines.push('未设置截止日或提醒日')

  const sourceText = row.file
    ? `${row.project} · ${row.file}${row.lineNumber ? ':' + row.lineNumber : ''}`
    : row.project

  const nodes = [
    el('div', { className: 'detail-grid' }, [
      el('div', { className: 'detail-cell' }, [
        el('div', { className: 'detail-label', text: '当前处理人' }),
        el('div', { className: 'detail-val', text: row.ownerRaw || row.who || '待指派' })
      ]),
      el('div', { className: 'detail-cell' }, [
        el('div', { className: 'detail-label', text: '更新时间' }),
        el('div', { className: 'detail-val', text: row.updatedAt || '未记录' })
      ]),
      el('div', { className: 'detail-cell' }, [
        el('div', { className: 'detail-label', text: '来源文件' }),
        el('div', { className: 'detail-val', text: sourceText })
      ]),
      el('div', { className: 'detail-cell' }, [
        el('div', { className: 'detail-label', text: '截止与提醒日期' }),
        el(
          'div',
          { className: 'detail-val' },
          dateLines.map((line) => el('div', { text: line }))
        )
      ])
    ])
  ]

  if (row.stageNote) {
    nodes.push(
      el('div', { className: 'detail-box' }, [
        el('div', { className: 'detail-box-head' }, [el('span', { text: '当前阶段' })]),
        el('div', { className: 'detail-box-body', text: row.stageNote })
      ])
    )
  }

  for (const c of row.conflicts || []) {
    nodes.push(
      el('div', { className: 'detail-box danger' }, [
        el('div', { className: 'detail-box-head' }, [
          el('span', { text: `双端冲突 · ${c.fieldLabel}` }),
          el('span', { text: c.hasRecommended ? '有推荐方案' : '需人工核对' })
        ]),
        c.summary ? el('div', { className: 'detail-box-body', text: c.summary }) : null,
        el('div', { className: 'conflict-compare' }, [
          el('div', { className: 'conflict-side' }, [
            el('div', { className: 'detail-label', text: 'Obsidian' }),
            el('div', { className: 'detail-val', text: c.obsidianValue || '空' })
          ]),
          el('div', { className: 'conflict-side' }, [
            el('div', { className: 'detail-label', text: 'Mac 提醒' }),
            el('div', { className: 'detail-val', text: c.reminderValue || '空' })
          ])
        ])
      ])
    )
  }

  if (row.decisionReasons?.length) {
    nodes.push(
      el('div', { className: 'detail-box warn' }, [
        el('div', { className: 'detail-box-head' }, [el('span', { text: '待确认 / 拍板依据' })]),
        el('div', { className: 'detail-box-body', text: row.decisionReasons.join('；') })
      ])
    )
  }

  if (row.holdReasons?.length) {
    nodes.push(
      el('div', { className: 'detail-box held' }, [
        el('div', { className: 'detail-box-head' }, [el('span', { text: '挂起 / 暂停依据（不再催办）' })]),
        el('div', { className: 'detail-box-body', text: row.holdReasons.join('；') })
      ])
    )
  }

  if (row.blockedReason) {
    nodes.push(
      el('div', { className: 'detail-box danger' }, [
        el('div', { className: 'detail-box-head' }, [el('span', { text: '阻塞 / 风险线索' })]),
        el('div', { className: 'detail-box-body', text: row.blockedReason })
      ])
    )
  }

  let remNote = ''
  if (row.reminderLinkState === 'unique' && row.reminderDates?.shortTitle) {
    remNote = `已与 Mac 提醒「${row.reminderDates.shortTitle}」唯一去重（写回时同步两端）`
  } else if (row.reminderLinkState === 'ambiguous') {
    remNote = 'Mac 提醒关联存在歧义：写回仅更新 Obsidian 任务页，不会静默覆盖提醒'
  } else if (row.reminderLinkState === 'permission_denied') {
    remNote = 'Mac 提醒无权限：写回仅更新任务页，授权后可同步'
  } else if (row.reminderLinkState === 'none') {
    remNote = '无关联 Mac 提醒：写回仅更新任务页，绝不自动新建提醒'
  }
  if (remNote) {
    nodes.push(
      el('div', { className: row.reminderLinkState === 'ambiguous' ? 'detail-box warn' : 'detail-box' }, [
        el('div', { className: 'detail-box-head' }, [el('span', { text: '提醒同步口径' })]),
        el('div', { className: 'detail-box-body', text: remNote })
      ])
    )
  }

  const evs = row.progressEvidence || []
  nodes.push(
    el('div', { className: 'detail-box' }, [
      el('div', { className: 'detail-box-head' }, [
        el('span', { text: '进度证据（事实记录，不猜百分比）' }),
        el('span', { text: `${evs.length} 条` })
      ]),
      evs.length
        ? el(
            'ul',
            { className: 'evidence-list' },
            evs.map((ev) =>
              el('li', { className: 'evidence-item' }, [
                ev.label ? el('span', { className: 'evidence-date', text: ev.label }) : null,
                el('span', { text: ev.text })
              ])
            )
          )
        : el('div', { className: 'detail-box-body', text: row.latestProgress || '任务页暂无带日期进展记录' })
    ])
  )

  nodes.push(
    el('div', { className: 'detail-box' }, [
      el('div', { className: 'detail-box-head' }, [el('span', { text: '任务页下一步' })]),
      el('div', {
        className: 'detail-box-body',
        text: row.nextStep || row.next || '任务页未单独写明下一步，请结合上方最新进展判断'
      })
    ])
  )

  if (row.dispatchDetail && (row.dispatchDetail.linked || row.dispatchDetail.latestSentLabel || row.dispatchDetail.stateLabel)) {
    const dd = row.dispatchDetail
    const dLines = []
    if (dd.latestSentLabel) {
      dLines.push(
        `最近派发：${dd.latestSentLabel}${dd.todaySentCount > 1 ? `（今日 ${dd.todaySentCount} 次）` : ''}`
      )
    }
    if (dd.linked) {
      const itemPrefix = dd.linked.itemNumber ? `Item #${dd.linked.itemNumber} · ` : ''
      dLines.push(
        `关联执行：${itemPrefix}${dd.linked.title}（${[dd.linked.statusLabel, dd.linked.matchLabel, dd.linked.updatedAt].filter(Boolean).join(' · ')}）`
      )
      if (dd.linked.delivery) {
        const dlv = dd.linked.delivery
        dLines.push(
          `验收/一致/复验：${[dlv.acceptanceLabel || '未知', dlv.buildRuntimeConsistentLabel || '未知', dlv.independentReviewLabel || '未知'].join(' / ')}`
        )
        if (dlv.artifactCount > 0) dLines.push(`结构化成品：${dlv.artifactCount} 项`)
        if (dlv.verification) dLines.push(`验证：${dlv.verification}`)
        if (dlv.remaining) dLines.push(`剩余项：${dlv.remaining}`)
      }
    }
    if (dLines.length) {
      nodes.push(
        el('div', { className: 'detail-box' }, [
          el('div', { className: 'detail-box-head' }, [
            el('span', { text: '派发与交付证据' }),
            el('span', { text: dd.stateLabel || '' })
          ]),
          el(
            'div',
            { className: 'detail-box-body' },
            dLines.map((line) => el('div', { text: line }))
          )
        ])
      )
    }
  }

  return nodes
}

/**
 * Latest live Web (Dec 30) inline glance cell for 「在等」 / 「下一步」:
 * - Only editable when `!row.done && row.canEditProgressAndOwner && supportedFields.includes(field)`.
 * - Binds strictly to explicit field (`explicitWaitingFor` / `explicitNextAfterCondition`).
 * - Shows `参考：<summary>` placeholder when explicit is empty but inferred summary exists; else `点击填写`.
 * - IME guard (`isComposing || keyCode === 229`), `Escape` cancel, `Enter`/blur serialized save,
 *   200/240-char + markdown-link guard, 409/network draft preservation with retry, and undo receipt!
 */
function buildGlanceFieldNode(row, field, label, summary) {
  const supported =
    !row.done &&
    row.canEditProgressAndOwner &&
    Array.isArray(data?.writeCapabilities?.supportedFields) &&
    data.writeCapabilities.supportedFields.includes(field)

  if (!supported) {
    return el('span', {
      className: `glance-v${summary ? '' : ' is-unrecorded'}`,
      text: summary || '未记录'
    })
  }

  const key = `${row.receiptKey}:${field}`
  const draft = glanceDrafts.get(key)
  const baseValue = getGlanceExplicitValue(row, field)
  const hint = !baseValue && summary ? `参考：${summary}` : '点击填写'
  const statusText = draft?.error
    ? `${draft.error} · 当前值：${baseValue || '空'} · 回车重试，Esc 放弃`
    : draft?.saving
      ? '保存中…'
      : ''

  const ta = el('textarea', {
    rows: 1,
    'data-glance': field,
    'data-receipt-key': row.receiptKey,
    'data-base': baseValue,
    'aria-label': label,
    placeholder: hint,
    title: '失焦或回车保存，Esc 取消'
  })
  ta.value = draft ? draft.value : baseValue

  const statusEl = el('small', { role: 'status', text: statusText })
  const wrap = el(
    'div',
    { className: `glance-edit${draft?.error ? ' is-error' : ''}` },
    [ta, statusEl]
  )
  return wrap
}

function handleGlanceKeydown(e) {
  const input = e.target
  if (!input || !input.matches || !input.matches('[data-glance]')) return
  if (e.isComposing || e.keyCode === 229) return
  if (e.key !== 'Escape' && e.key !== 'Enter') return
  if (e.key === 'Enter' && e.shiftKey) return
  e.preventDefault()
  const key = `${input.dataset.receiptKey}:${input.dataset.glance}`
  if (e.key === 'Escape') {
    if (glanceDrafts.get(key)?.error) glanceDrafts.delete(key)
    input.dataset.cancel = '1'
  } else {
    input.dataset.retry = '1'
  }
  input.blur()
}

function handleGlanceFocusout(e) {
  const input = e.target
  if (!input || !input.matches || !input.matches('[data-glance]')) return
  const receiptKey = input.dataset.receiptKey
  const field = input.dataset.glance
  const key = `${receiptKey}:${field}`
  const wrap = input.closest('.glance-edit')
  const statusEl = input.nextElementSibling
  const old = glanceDrafts.get(key)
  const value = input.value.replace(/[\u0000-\u001f\u007f\s]+/g, ' ').trim()

  const cancel = input.dataset.cancel
  const retry = input.dataset.retry
  delete input.dataset.cancel
  delete input.dataset.retry

  const redraw = () => {
    if (!glanceFocused()) render()
  }

  if (
    cancel ||
    (old?.error && !retry) ||
    (value === (old?.value ?? input.dataset.base) && !old?.error)
  ) {
    if (old?.error) old.value = value
    input.value = old?.value ?? input.dataset.base
    if (cancel && wrap) {
      wrap.classList.remove('is-error', 'is-saved')
      if (statusEl) statusEl.textContent = ''
    }
    if (cancel || old?.error || (statusEl && statusEl.textContent)) setTimeout(redraw, 150)
    return
  }

  const draft = { value, saving: true, error: null }
  glanceDrafts.set(key, draft)
  if (wrap) wrap.classList.remove('is-error', 'is-saved')
  if (statusEl) statusEl.textContent = '保存中…'
  const base = old && !old.error ? old.value : input.dataset.base

  glanceQueue = glanceQueue.then(async () => {
    try {
      const max = field === 'setWaitingFor' ? 200 : 240
      if (value.length > max) throw new Error(`最多 ${max} 字，请缩短`)
      if (/\[\[|\]\(/.test(value)) throw new Error('请填写纯文本或直接粘贴网址')
      const freshRow = findRowByReceiptKey(receiptKey)
      if (!freshRow || freshRow.done || !freshRow.canEditProgressAndOwner) {
        throw new Error('任务已变化，请核对')
      }
      const currentVal = getGlanceExplicitValue(freshRow, field)
      if (!old?.error && currentVal !== base) {
        throw new Error('任务已变化，请核对')
      }
      const res = await rpc('task.glance.save', {
        taskKey: freshRow.taskKey,
        snapshotRev: data.snapshotRev,
        field,
        value,
        idempotencyKey: makeClientIdem('glc')
      })
      if (!res || !res.ok) {
        throw new Error(res?.error || '保存失败')
      }
      if (res.board && !res.board.error) {
        data = res.board
        syncDurableReceiptsFromBoard(data)
      }
      const verifiedRow = findRowByReceiptKey(receiptKey)
      if (!verifiedRow || getGlanceExplicitValue(verifiedRow, field) !== value) {
        throw new Error('未确认写回，请刷新核对')
      }
      if (glanceDrafts.get(key) === draft) glanceDrafts.delete(key)
      input.dataset.base = value
      if (res.opId) dismissedRecoveryOps.delete(res.opId)
      setCardReceipt(
        receiptKey,
        {
          taskTitle: verifiedRow.title,
          tone: 'ok',
          text: res.message || '已保存到任务页',
          opId: res.opId || null,
          partialFailed: false,
          failedSide: null,
          retrySide: null,
          canRollback: false,
          canUndo: Boolean(res.canUndo)
        },
        { skipRender: true }
      )
      showToast('已保存到任务页', 'ok')
      if (input.isConnected && !glanceDrafts.has(key)) {
        if (wrap) {
          wrap.classList.remove('is-error')
          wrap.classList.add('is-saved')
        }
        if (statusEl) statusEl.textContent = '已保存'
      }
    } catch (err) {
      draft.saving = false
      draft.error = err?.message || '保存失败'
      showToast('未确认保存，已保留草稿', 'err')
      if (input.isConnected && glanceDrafts.get(key) === draft) {
        const curRow = findRowByReceiptKey(receiptKey)
        const curBase = curRow ? getGlanceExplicitValue(curRow, field) : base
        if (wrap) {
          wrap.classList.remove('is-saved')
          wrap.classList.add('is-error')
        }
        if (statusEl) statusEl.textContent = `${draft.error} · 当前值：${curBase || '空'} · 回车重试，Esc 放弃`
      }
    } finally {
      redraw()
    }
  })
}

function buildCard(row) {
  const cardEl = $('#card-tpl').content.firstElementChild.cloneNode(true)
  cardEl.dataset.receiptKey = row.receiptKey || ''
  const put = (sel, val) => {
    cardEl.querySelector(sel).textContent = val
  }
  const titleEl = cardEl.querySelector('.card-title-text')
  titleEl.textContent = row.title
  const copyBtn = cardEl.querySelector('.copy-title')
  copyBtn.onclick = (event) => {
    event.stopPropagation()
    void copyPureText(row.title, {
      successMsg: '已复制任务名称',
      failMsg: '复制失败，请手动复制任务名称',
      fallbackEl: titleEl
    })
  }

  put('.project', row.project)
  put('.due', row.due || '无截止日')
  const ownerLabel = views[owners.indexOf(row.owner)] || ''
  const remLabel = reminderLinkLabel(row.reminderLinkState)
  const footerParts = [...new Set([ownerLabel, row.who, remLabel, row.updatedAt ? `更新 ${row.updatedAt}` : ''].filter(Boolean))]
  put('footer', footerParts.join(' · '))

  const isSampleTask = typeof row.title === 'string' && row.title.startsWith('【示例任务】')
  const flagBadges = []
  if (isSampleTask && !row.done) flagBadges.push(el('span', { className: 'badge sample', text: '示例引导' }))
  if (row.done) flagBadges.push(el('span', { className: 'badge', text: '已完成' }))
  if (row.conflicts?.length) flagBadges.push(el('span', { className: 'badge danger', text: `冲突 ${row.conflicts.length}` }))
  if (row.blocked) flagBadges.push(el('span', { className: 'badge danger', text: '阻塞' }))
  if (row.held) flagBadges.push(el('span', { className: 'badge held', text: '挂起' }))
  if (row.decision) flagBadges.push(el('span', { className: 'badge warn', text: '待决策' }))
  if (row.scheduledDate && row.scheduledDate !== row.dueDate) {
    flagBadges.push(el('span', { className: 'badge info', text: `计划 ${row.scheduledDate.slice(5)}` }))
  }
  cardEl.querySelector('.flags').replaceChildren(...flagBadges)

  cardEl.classList.toggle('sample-card', Boolean(isSampleTask && !row.done))
  cardEl.classList.toggle('linked', Boolean(workspace && row.group === workspace))
  cardEl.classList.toggle('done-card', Boolean(row.done))
  cardEl.querySelector('.match').hidden = !Boolean(workspace && row.group === workspace)
  cardEl.style.setProperty(
    '--tone',
    row.done ? 'var(--green)' : row.bucket === 'overdue' ? 'var(--red)' : row.bucket === 'today' ? 'var(--blue)' : 'var(--quiet)'
  )

  const nextLabel = row.held || row.waiting ? '条件后' : '下一步'
  cardEl.querySelector('.dt-next').textContent = nextLabel
  cardEl.querySelector('.dd-state').textContent = row.state || '未记录'
  cardEl.querySelector('.dd-waiting').replaceChildren(
    buildGlanceFieldNode(row, 'setWaitingFor', '在等', row.waiting)
  )
  cardEl.querySelector('.dd-next').replaceChildren(
    buildGlanceFieldNode(row, 'setNextAfterCondition', nextLabel, row.next || row.nextStep || '')
  )

  const briefEl = cardEl.querySelector('.card-brief')
  const { lines: briefLines, tone: briefTone } = buildBriefEl(row)
  const isExpanded = expandedCards.has(row.receiptKey)
  if (briefLines.length && !isExpanded) {
    briefEl.hidden = false
    briefEl.className = `card-brief ${briefTone}`
    briefEl.replaceChildren(...briefLines)
  }

  const detailsEl = cardEl.querySelector('.card-details')
  const detailsBtn = cardEl.querySelector('.btn-details')
  detailsBtn.setAttribute('aria-expanded', String(isExpanded))
  detailsBtn.textContent = isExpanded ? '收起详情 ▴' : '详情 ▾'
  if (isExpanded) {
    detailsEl.hidden = false
    detailsEl.replaceChildren(...buildDetailsChildren(row))
  }
  detailsBtn.onclick = () => {
    if (expandedCards.has(row.receiptKey)) expandedCards.delete(row.receiptKey)
    else expandedCards.add(row.receiptKey)
    render()
  }

  const closeoutBox = cardEl.querySelector('.closeout-box')
  if (row.done && closeoutBox) {
    closeoutBox.hidden = false
    if (row.latestCloseout) {
      const lc = row.latestCloseout
      closeoutBox.className = 'closeout-box'
      const headerParts = [
        lc.sourceLabel ? el('span', { className: 'badge', text: lc.sourceLabel }) : null,
        lc.sourceLabel ? ' ' : null,
        el('strong', { text: `${lc.kindLabel || '关单记录'}${lc.context ? ` · ${lc.context}` : ''}` }),
        lc.recordedAt ? ` · 记录 ${lc.recordedAt}` : null,
        lc.actualDoneDate ? ` · 实际完成 ${lc.actualDoneDate}` : null
      ].filter(Boolean)
      closeoutBox.replaceChildren(
        ...[el('div', {}, headerParts), lc.text ? el('div', { text: lc.text }) : null].filter(Boolean)
      )
    } else {
      closeoutBox.className = 'closeout-box empty'
      closeoutBox.replaceChildren(el('span', { text: '未补录关单依据（可点「补录说明」事后追补）' }))
    }
  }

  // Feature 1 (Preserved): Verified existing associated Orca session entry
  const sessBox = cardEl.querySelector('.session-box')
  const openBtn = cardEl.querySelector('.btn-open')
  if (row.session) {
    sessBox.hidden = false
    const scopeText =
      row.session.locateScope === 'terminal_pane'
        ? '终端窗格'
        : row.session.locateScope === 'bot_chat_tab'
          ? 'Bot 会话'
          : '工作区定位'
    sessBox.replaceChildren(
      el('span', { className: 'badge info', text: scopeText }),
      ' ',
      el('span', { text: `${row.session.label}${row.session.statusLabel ? ' · ' + row.session.statusLabel : ''}` })
    )
    openBtn.hidden = false
    openBtn.textContent = '打开关联会话'
    openBtn.onclick = () => void handleOpenSession(row)
  } else if (row.candidateCount > 0) {
    sessBox.hidden = false
    sessBox.replaceChildren(
      el('span', { className: 'badge warn', text: `疑似候选 ${row.candidateCount}` }),
      ' ',
      el('span', { text: '未精确关联，禁止自动打开' })
    )
    openBtn.hidden = true
  }

  // Feature 2 (0.3.7): Local Mac Assistant Home verifiable delivery & readback status box
  const dispBox = cardEl.querySelector('.dispatch-box')
  if (row.macDispatch) {
    const md = row.macDispatch
    dispBox.hidden = false
    const isNotFound = md.deliveryStage === 'not_found_in_readback'
    const isUnknown = isNotFound || md.state === 'unknown_receipt' || md.needsReadback
    const isStarted = !isUnknown && (md.deliveryStage === 'started_and_verified' || md.state === 'started_and_verified')
    const isDelivered = !isUnknown && !isStarted && (md.deliveryStage === 'delivered_verified' || md.state === 'delivered')
    dispBox.className = `dispatch-box${isUnknown ? ' is-unknown' : isStarted || isDelivered ? ' is-verified' : ''}`
    const badgeCls = isUnknown ? 'badge danger' : isStarted ? 'badge' : isDelivered ? 'badge info' : 'badge warn'
    const badgeText = isNotFound
      ? '未在近期记录发现·待核对'
      : isUnknown
        ? '送达未知·待核对'
        : isStarted
          ? '已核验投递并启动'
          : isDelivered
            ? '已核验送达'
            : `状态 ${md.state}`
    const metaParts = [
      `本机 ${md.targetBotName || 'mac 助手'} Home`,
      md.targetChatIdShort ? `会话 ${md.targetChatIdShort}` : null,
      md.correlationId,
      md.liveState ? `实时状态：${md.liveState}` : null,
      md.correlationMatched
        ? '关联号已回读'
        : !isUnknown && md.requestIdShort
          ? `回执 ${md.requestIdShort}`
          : null
    ].filter(Boolean)

    dispBox.replaceChildren(
      ...[
        el('div', {}, [
          el('span', { className: badgeCls, text: badgeText }),
          ' ',
          el('span', { text: md.correlationId })
        ]),
        el('div', { className: 'dispatch-meta', text: metaParts.join(' · ') }),
        md.errorMessage ? el('div', { className: 'err-text', text: md.errorMessage }) : null,
        el('div', { className: 'card-actions' }, [
          el('button', {
            type: 'button',
            className: 'btn-readback-mac',
            text: '核验投递状态',
            onclick: () => void handleMacHomeReadback(row.receiptKey, { correlationId: md.correlationId, dispatchId: md.dispatchId })
          }),
          el('button', {
            type: 'button',
            className: 'btn-open-mac-home',
            text: '定位 Home ↗',
            onclick: () => void handleOpenMacHome(row.receiptKey, row.title)
          })
        ])
      ].filter(Boolean)
    )
  }

  // Item 106 closeout / backfill / reopen buttons
  const closeoutBtn = cardEl.querySelector('.btn-closeout')
  const backfillBtn = cardEl.querySelector('.btn-backfill')
  const reopenBtn = cardEl.querySelector('.btn-reopen')
  if (!row.done) {
    closeoutBtn.hidden = false
    closeoutBtn.classList.toggle('is-unavailable', !row.canEdit)
    closeoutBtn.textContent = closeDrafts.has(row.receiptKey) ? '完成… · 草稿' : '完成…'
    closeoutBtn.onclick = () => openCloseoutSheet(row, { mode: 'close', triggerEl: closeoutBtn })
    backfillBtn.hidden = true
    reopenBtn.hidden = true
  } else {
    closeoutBtn.hidden = true
    backfillBtn.hidden = false
    backfillBtn.classList.toggle('is-unavailable', !row.canCloseoutBackfill)
    backfillBtn.onclick = () => openCloseoutSheet(row, { mode: 'backfill', triggerEl: backfillBtn })
    reopenBtn.hidden = false
    reopenBtn.classList.toggle('is-unavailable', !row.canEdit)
    reopenBtn.onclick = () => void handleQuickReopen(row)
  }

  // Default explicit Mac Assistant dispatch button (NEVER opens public/ordinary session!)
  const dispBtn = cardEl.querySelector('.btn-dispatch')
  const macReady = Boolean(data.macHomeCapabilities?.supported && data.macHomeTarget?.available)
  const needsGuard = Boolean(row.dispatchDetail?.requiresResendConfirm || row.macDispatch?.needsReadback)
  dispBtn.textContent = needsGuard ? '核对 / 再发 Mac 助手' : '发送 Mac 助手'
  dispBtn.classList.toggle('is-unavailable', !macReady)
  dispBtn.onclick = () => void openMacHomeSheet(row, dispBtn)

  const editBtn = cardEl.querySelector('.btn-edit')
  editBtn.classList.toggle('is-unavailable', !row.canEdit)
  editBtn.onclick = () => openTaskEditSheet(row, editBtn)

  const receipt = cardReceipts.get(row.receiptKey)
  const recEl = cardEl.querySelector('.card-receipt')
  if (receipt) {
    markReceiptVisibleAndSchedule(row.receiptKey, receipt)
    recEl.hidden = false
    recEl.className = `card-receipt ${receipt.tone || 'ok'}`
    if (receipt.opId) recEl.setAttribute('data-receipt-op', receipt.opId)
    else recEl.removeAttribute('data-receipt-op')
    const autoCollapsible = isAutoCollapsibleReceipt(receipt)
    const btns = []
    if (receipt.retrySide && receipt.opId) {
      btns.push(
        el('button', {
          type: 'button',
          text: receipt.failedSide === 'obsidian' ? '仅补任务页' : '仅补 Mac 提醒',
          onclick: () => handleReceiptAction(row.receiptKey, 'retry', receipt)
        })
      )
    }
    if (receipt.canRollback && receipt.opId) {
      btns.push(
        el('button', {
          type: 'button',
          className: 'danger-btn',
          text: '安全回退任务页',
          onclick: () => handleReceiptAction(row.receiptKey, 'rollback', receipt)
        })
      )
    }
    if (receipt.canUndo && receipt.opId) {
      btns.push(
        el('button', {
          type: 'button',
          text: '安全撤销',
          onclick: () => handleReceiptAction(row.receiptKey, 'undo', receipt)
        })
      )
    }
    if (isDismissibleReceipt(receipt)) {
      btns.push(
        el('button', {
          type: 'button',
          text: '收起',
          onclick: () => void collapseReceipt(row.receiptKey, receipt.opId, { reason: 'manual', restoreFocusToHistory: true })
        })
      )
    }
    recEl.replaceChildren(
      ...[
        el('div', { text: receipt.text }),
        autoCollapsible
          ? el('div', { className: 'receipt-hint', text: '约 10 秒自动收起，收起后仍可在「操作历史」撤销（焦点在回执内时暂停收起）。' })
          : null,
        btns.length ? el('div', { className: 'card-actions' }, btns) : null
      ].filter(Boolean)
    )
  }

  return cardEl
}

function buildDiagnosticGuide(errCode, diag) {
  const reason = diag && typeof diag.reason === 'string' ? diag.reason : ''
  const ver = (diag && diag.pluginVersion) || '0.3.12'
  const hashShort = (diag && diag.serverHashShort) || '0fc3706a…042498'
  const port = (diag && Number.isInteger(diag.port) && diag.port > 0) ? diag.port : 4318
  const healthCmd = `curl -fsS http://127.0.0.1:${port}/api/health`
  const cloneAndRunCmd =
    `git clone --depth 1 --branch v${ver} https://github.com/ContenWorks/orca-personal-workboard-plugin.git ~/work/workboard-backend && ` +
    'cd ~/work/workboard-backend/local-board-backend && node pair.mjs --init-sample && node src/server.mjs'
  const localDirRunCmd = 'cd <后端目录>/local-board-backend && node pair.mjs --init-sample && node src/server.mjs'
  const repairPairCmd = 'cd <后端目录>/local-board-backend && node pair.mjs && node src/server.mjs'

  switch (reason) {
    case 'node_not_found':
      return {
        tone: 'warn',
        badge: '缺少受信任 Node 20+',
        sourceLabel: '缺少 Node',
        notice: '未在本机找到受信任的 Node.js 20+（/bin/node），插件不会在后台下载运行环境。',
        title: '本机未找到受信任的 Node.js 20+',
        summary:
          '受信任本地启动仅使用已安装在标准路径的 Node.js 20+（real /bin/node、归当前用户或 root 所有且不可写），绝不在后台拉取代码或安装未知运行环境。',
        commands: [{ label: '使用 Homebrew 安装 Node.js（安装后点击下方重新检测）', cmd: 'brew install node' }],
        note: '安装完成后直接点下方「重新检测并连接」，插件会自动从随包校验过的发行制品初始化并连接。',
        healthCmd
      }
    case 'packaged_backend_unavailable':
      return {
        tone: 'warn',
        badge: '未附带发行制品',
        sourceLabel: '待手动配对',
        notice: '当前插件目录未附带匹配指纹的本地发行制品，插件不会后台拉取源码。',
        title: '未找到随插件校验通过的发行版后端制品',
        summary:
          `安全约束要求仅从与插件 v${ver} 匹配的已验证发行制品启动（指纹 ${hashShort}），不会后台下载源码或执行任意脚本。请手动准备对应版本的 local-board-backend 并配对。`,
        commands: [
          { label: '方式 A · 使用匹配版本发布源码配对并启动', cmd: cloneAndRunCmd },
          { label: '方式 B · 已有本地匹配目录（最短 1 行）', cmd: localDirRunCmd }
        ],
        note: '保留原有 ~/.workboard-live 配置、任务目录与 Mac 提醒；完成后点下方「重新检测并连接」。',
        healthCmd
      }
    case 'bootstrap_failed':
      return {
        tone: 'warn',
        badge: '本地初始化未完成',
        sourceLabel: '初始化失败',
        notice: '自动本地初始化或启动回环服务未完成，您可点击「一键初始化并连接」重试或按下方手动步骤排查。',
        title: '本地初始化或启动未完成',
        summary:
          '插件尝试从随包校验通过的发行制品执行本地初始化并启动 127.0.0.1 服务，但等待回环健康检查未就绪。绝不覆盖既有任务与提醒。',
        bootstrapLabel: '一键重试初始化并连接',
        commands: [{ label: '手动校验并启动已部署本地后端', cmd: 'cd ~/.workboard-live/backend && node pair.mjs --init-sample && node src/server.mjs' }],
        note: '如端口被占用或目录权限受限，请先排查后重试；完成后点击「重新检测并连接」。',
        healthCmd
      }
    case 'pair_missing':
      return {
        tone: 'warn',
        badge: '首次配置 · 未配对',
        sourceLabel: '待配对',
        notice: diag?.canBootstrap
          ? '尚未完成本地配对：可点击「一键初始化并连接」从随包校验制品自动完成配对、创建示例并连接，或使用下方手动命令。'
          : '首次安装尚未完成本地配对：请按下方最短步骤配对并启动本地看板服务后点击重试。',
        title: '尚未完成本地后端配对（首次配置）',
        summary: diag?.canBootstrap
          ? `未检测到 ~/.workboard-live/pair.json。点击下方「一键初始化并连接」即可仅从随插件校验通过的发行制品（${hashShort}）部署到 ~/.workboard-live/backend、生成配对并启动本地服务；仅在任务目录为空时创建 1 条本人示例。`
          : '插件已加载，但未找到当前用户的 ~/.workboard-live/pair.json。为保障安全，插件不会自动启动未确认程序；请在终端执行最短配对并启动本地服务，完成后点下方「重新检测并连接」。',
        bootstrapLabel: '一键初始化并连接',
        commands: [
          { label: '方式 A · 干净 Git 安装（尚未准备持久后端目录 · 最短可执行）', cmd: cloneAndRunCmd },
          { label: '方式 B · 已有本地源码或发布目录（最短 1 行）', cmd: localDirRunCmd }
        ],
        note:
          '不后台拉源码、不执行任意 shell。仅在首次启用且任务目录为空时写入 1 条示例「本人」任务，绝不覆盖旧配置、旧任务或既有 Mac 提醒。',
        healthCmd
      }
    case 'service_not_running':
      return {
        tone: 'warn',
        badge: '服务未启动',
        sourceLabel: '服务未启动',
        notice: diag?.canBootstrap
          ? `已完成配对且指纹通过，仅 127.0.0.1:${port} 服务未运行；可点「一键启动并连接」或手动启动。`
          : `已完成配对且指纹通过，仅 127.0.0.1:${port} 本地服务未启动；请手动启动后端后点击重试。`,
        title: '配对与指纹均已通过，仅本地看板服务未运行',
        summary:
          `检测到 ~/.workboard-live/pair.json 有效且后端指纹（${hashShort}）匹配，当前仅 127.0.0.1:${port} 无监听。将完整保留既有配置、目录、任务与提醒。`,
        bootstrapLabel: '一键启动并连接',
        commands: [
          { label: '在已配对的 local-board-backend 目录直接启动（无需重配对）', cmd: 'node src/server.mjs' },
          { label: '如需开启全字段受控写回（可选）', cmd: 'BOARD_CONTROLLED_UPDATE=1 node src/server.mjs' }
        ],
        note: `终端出现 listening on http://127.0.0.1:${port}/ 后，直接点击下方「重新检测并连接」即可恢复。`,
        healthCmd
      }
    case 'server_hash_mismatch':
      return {
        tone: 'danger',
        badge: '指纹不匹配',
        sourceLabel: '指纹不匹配',
        notice: `安全拦截：已配对后端 src/server.mjs 指纹与插件 v${ver}（期望 ${hashShort}）不匹配。`,
        title: `已配对后端指纹与插件 v${ver} 不一致`,
        summary:
          `已配对目录的 src/server.mjs 未通过固定 SHA-256 指纹校验（期望 ${hashShort}），或文件权限/软链接不合要求。常见于插件与后端版本不配套，插件不会降低指纹校验。`,
        commands: [
          { label: '在匹配版本的 local-board-backend 目录重新配对并启动（保留旧任务与 .run 台账）', cmd: repairPairCmd }
        ],
        note: '如仅为文件权限问题，请确认 src/server.mjs 归当前用户所有且不可由组/其他用户写入（chmod go-w）。',
        healthCmd
      }
    case 'pair_target_missing':
      return {
        tone: 'warn',
        badge: '配对路径失效',
        sourceLabel: '路径失效',
        notice: '已配对的后端目录或 Node 路径不存在（可能已移动或删除），请重新配对。',
        title: '旧配对指向的后端目录或 Node 路径已失效',
        summary:
          '~/.workboard-live/pair.json 仍然存在，但记录的后端目录或 Node 可执行文件已找不到了。在新位置重跑配对即可恢复，不会影响既有任务库。',
        commands: [{ label: '进入当前后端目录重新配对并启动', cmd: repairPairCmd }],
        note: '如迁移后端目录，请先保留原 .run/ 台账后再在新目录执行 node pair.mjs。',
        healthCmd
      }
    case 'node_mismatch':
      return {
        tone: 'warn',
        badge: 'Node 指纹变化',
        sourceLabel: 'Node 不匹配',
        notice: '已配对的 Node 指纹或权限已变化，请用当前 Node 重跑配对并重启后端。',
        title: '已配对的 Node 二进制指纹或权限不符合要求',
        summary:
          '常见于升级了本机 Node.js，或二进制权限不合规（须为真实 /bin/node 路径、归当前用户或 root 所有且不可由组/其他用户写入）。',
        commands: [{ label: '使用当前 Node 更新配对并启动后端', cmd: repairPairCmd }],
        note: '更新配对仅刷新 ~/.workboard-live/pair.json，不改动既有任务或历史台账。',
        healthCmd
      }
    case 'pair_unsafe_permissions':
      return {
        tone: 'danger',
        badge: '配对权限不安全',
        sourceLabel: '权限异常',
        notice: '安全拦截：~/.workboard-live 或 pair.json 的权限/软链接不符合 0700/0600 私有要求。',
        title: '配对目录或 pair.json 权限不符合安全要求',
        summary:
          '~/.workboard-live 必须为当前用户私有真实目录（0700），pair.json 必须为普通文件（0600，非软链接）。安全校验已拒绝读取不安全配置。',
        commands: [
          {
            label: '收紧权限并安全重建配对文件',
            cmd: 'chmod 700 ~/.workboard-live && rm -f ~/.workboard-live/pair.json && cd <后端目录>/local-board-backend && node pair.mjs'
          }
        ],
        note: '重建 pair.json 不会修改任务库或 .run/ 台账。',
        healthCmd
      }
    case 'pair_invalid':
      return {
        tone: 'danger',
        badge: '配对文件损坏',
        sourceLabel: '配对损坏',
        notice: '~/.workboard-live/pair.json 内容无效或字段缺失，请重跑 node pair.mjs 重建。',
        title: '~/.workboard-live/pair.json 格式无效',
        summary: '配对文件 JSON 无法解析或缺少合法的 boardDir / nodeBin / nodeHash 字段。',
        commands: [{ label: '原子重建配对文件并启动服务', cmd: repairPairCmd }],
        note: '重跑 node pair.mjs 会安全替换损坏文件，不改动任务数据。',
        healthCmd
      }
    case 'port_occupied_other':
      return {
        tone: 'danger',
        badge: '端口冲突 / 错误身份',
        sourceLabel: '端口冲突',
        notice: `安全拦截：端口 ${port} 被其他非看板进程占用（或非本机回环/当前用户监听）。`,
        title: `端口 127.0.0.1:${port} 被非受信任进程占用`,
        summary:
          `检测到端口 ${port} 上监听的不是当前用户的 127.0.0.1 Node 看板进程。为防止连入错误服务，已阻断全部读写请求。`,
        commands: [
          { label: `只读排查占用 ${port} 端口的进程`, cmd: `lsof -nP -iTCP:${port} -sTCP:LISTEN` }
        ],
        note: '请停掉占用端口的非看板进程，再在已配对目录运行 node src/server.mjs 后重试。',
        healthCmd
      }
    case 'wrong_backend_dir':
      return {
        tone: 'danger',
        badge: '错误身份 · 目录不符',
        sourceLabel: '目录不符',
        notice: `安全拦截：端口 ${port} 运行的是其他目录的后端，与 ~/.workboard-live/pair.json 不一致。`,
        title: `端口 ${port} 运行的后端目录与配对记录不一致`,
        summary:
          '当前监听进程的运行目录与配对文件绑定的目录不同，已拒绝连接以避免误写旧副本或测试副本。',
        commands: [
          { label: '如需切换到该目录，请在目标目录重跑配对', cmd: 'cd <目标后端目录>/local-board-backend && node pair.mjs' }
        ],
        note: '若要继续使用原配对目录，请停止端口上的旧进程并回到原配对目录运行 node src/server.mjs。',
        healthCmd
      }
    case 'wrong_node_process':
      return {
        tone: 'danger',
        badge: '错误身份 · Node 不符',
        sourceLabel: 'Node 不符',
        notice: `安全拦截：端口 ${port} 服务使用的 Node 可执行文件与已配对 Node 不一致。`,
        title: `端口 ${port} 服务的 Node 程序与已配对记录不符`,
        summary:
          '监听进程实际加载的 Node 二进制路径与 ~/.workboard-live/pair.json 中的 nodeBin 不一致，已拒绝连接。',
        commands: [{ label: '用当前 Node 重新配对并重启后端', cmd: repairPairCmd }],
        note: '或改用配对时同一个 Node 启动后端服务后点击重试。',
        healthCmd
      }
    case 'wrong_process_command':
      return {
        tone: 'danger',
        badge: '错误身份 · 参数异常',
        sourceLabel: '参数异常',
        notice: `安全拦截：端口 ${port} 上 Node 进程的启动参数不在安全白名单内。`,
        title: `端口 ${port} 进程启动参数未通过白名单校验`,
        summary:
          '仅允许直接运行已配对目录的 src/server.mjs，拒绝附加额外 Node 参数（如 --import / -r / -e / --inspect）或非预期脚本。',
        commands: [{ label: '停止异常进程后按标准方式启动', cmd: 'cd <后端目录>/local-board-backend && node src/server.mjs' }],
        note: '请确认未注入未授权脚本后再点击「重新检测并连接」。',
        healthCmd
      }
    case 'health_identity_mismatch':
    case 'socket_identity_mismatch':
      return {
        tone: 'danger',
        badge: '身份核验未通过',
        sourceLabel: '身份异常',
        notice: `端口 ${port} 服务未通过 /api/health 或回环连接身份核验，已拒绝读取。`,
        title: '本地服务健康检查或连接核验失败',
        summary:
          `端口 ${port} 进程的 /api/health 响应未通过 PID、应用名、绑定地址或身份模式（node/app）核验，或连接在核验期间中断。`,
        commands: [{ label: '检查本地服务健康响应', cmd: healthCmd }],
        note: '确认返回 ok:true 且 appName 为「个人工作看板」后点击重试。',
        healthCmd
      }
    case 'vault_missing':
      return {
        tone: 'warn',
        badge: '服务已通 · 缺任务目录',
        sourceLabel: '缺任务目录',
        notice: '本地服务与身份核验已通过，但未找到任务目录（默认 ~/work/WorkboardVault/tasks）。',
        title: '服务已连接，但尚未初始化任务目录',
        summary:
          '配对、指纹与 127.0.0.1 服务均已验证通过，但后端配置的任务库尚未创建 tasks 目录。可初始化 1 条示例「本人」任务，或指向您的既有任务库。',
        commands: [
          {
            label: '初始化默认示例「本人」任务（不覆盖任何已有文件）',
            cmd: 'cd <后端目录>/local-board-backend && node pair.mjs --init-sample'
          },
          {
            label: '或指向既有任务库重启后端',
            cmd: 'BOARD_VAULT_DIR=/你的任务库目录 node src/server.mjs'
          }
        ],
        note: '若使用默认 ~/work/WorkboardVault，执行 --init-sample 后无需重启后端，直接点下方「重新检测并连接」即可显示本人任务。',
        healthCmd
      }
    case 'vault_permission_denied':
      return {
        tone: 'danger',
        badge: '任务目录无权限',
        sourceLabel: '目录无权限',
        notice: '本地服务已连接，但后端无权限读取任务目录，请检查目录权限后重试。',
        title: '无权限读取任务库目录',
        summary: '后端服务读取任务 Markdown 目录时被系统拒绝（EACCES/EPERM）。请检查文件夹权限及 macOS 隐私授权。',
        commands: [],
        note: '修复目录权限后点击「重新检测并连接」。',
        healthCmd
      }
    case 'connection_interrupted':
      return {
        tone: 'warn',
        badge: '连接中断',
        sourceLabel: '连接中断',
        notice: '已通过身份核验，但读取看板数据时连接中断或响应超限，请确认后端正常后重试。',
        title: '读取看板数据时连接中断',
        summary: '身份核验已通过，但在读取 /api/board 时连接断开或响应不符合限制。',
        commands: [{ label: '核对本地服务状态', cmd: healthCmd }],
        note: '确认后端终端仍在运行且未报错后点击「重新检测并连接」。',
        healthCmd
      }
    case 'platform_unsupported':
      return {
        tone: 'danger',
        badge: '系统不支持',
        sourceLabel: '仅限 macOS',
        notice: '当前环境非 macOS，插件本地进程身份核验仅支持 macOS。',
        title: '仅支持 macOS 运行环境',
        summary: '本插件依赖 macOS 原生工具核验本地回环服务身份，当前平台无法连接。',
        commands: [],
        note: '',
        healthCmd: ''
      }
    case 'read_busy':
      return {
        tone: 'info',
        badge: '读取忙',
        sourceLabel: '读取忙',
        notice: '上一次看板读取尚未结束，请稍候片刻再点击重试。',
        title: '看板正在读取中',
        summary: '检测到并发读取请求已避让，请等待 1~2 秒后点击「重新检测并连接」。',
        commands: [],
        note: '',
        healthCmd: ''
      }
    default:
      return {
        tone: errCode === 'offline' || errCode === 'source' ? 'warn' : 'danger',
        badge: errCode === 'source' ? '任务源异常' : errCode === 'offline' ? '连接中断' : '核验失败',
        sourceLabel: '不可用',
        notice: errors[errCode] || '无法读取，请检查本机服务或插件权限后刷新重试。',
        title: errCode === 'source' ? '任务源不可用或数据格式不符' : '本地看板连接未就绪',
        summary: errors[errCode] || '无法连接到本机看板服务，请核对配对文件、版本指纹与后端进程后点击重试。',
        commands: [{ label: '最短配对并启动本地后端', cmd: localDirRunCmd }],
        note: '插件不会自动启动未确认程序，也不会覆盖您的既有任务库或配置。',
        healthCmd
      }
  }
}

function renderSetupGuide() {
  const box = $('#setup-guide')
  if (!box) return
  if (data || !lastErrorCode) {
    box.hidden = true
    box.replaceChildren()
    return
  }
  const guide = buildDiagnosticGuide(lastErrorCode, lastDiagnostic)
  const diag = lastDiagnostic
  box.hidden = false
  box.className = `setup-guide is-${guide.tone}`

  const stepNodes = []
  if (diag && typeof diag === 'object') {
    const stepItems = [
      {
        label: '1. 配对配置',
        cls: !diag.pairChecked ? '' : diag.pairValid ? 'is-ok' : 'is-fail',
        val: !diag.pairChecked ? '未检查' : diag.pairValid ? '✓ 已通过' : '✗ 未就绪'
      },
      {
        label: `2. 版本指纹 (${diag.serverHashShort || ''})`,
        cls: !diag.fingerprintChecked ? '' : diag.fingerprintValid ? 'is-ok' : 'is-fail',
        val: !diag.fingerprintChecked ? '待配对后核验' : diag.fingerprintValid ? '✓ 一致' : '✗ 不匹配'
      },
      {
        label: `3. 本地服务 (127.0.0.1:${diag.port || 4318})`,
        cls: !diag.fingerprintValid || diag.reason === 'read_busy' ? '' : diag.serviceReachable ? 'is-ok' : 'is-fail',
        val: !diag.fingerprintValid
          ? '待指纹通过后连接'
          : diag.reason === 'read_busy'
            ? '读取中·请稍候'
            : diag.serviceReachable
              ? '✓ 已验证'
              : diag.reason === 'service_not_running'
                ? '✗ 未启动'
                : '✗ 身份不符'
      }
    ]
    for (const s of stepItems) {
      stepNodes.push(
        el('div', { className: `setup-step ${s.cls}`.trim() }, [
          el('div', { className: 'setup-step-label', text: s.label }),
          el('div', { className: 'setup-step-val', text: s.val })
        ])
      )
    }
  }

  const cmdNodes = (guide.commands || []).map((item, idx) => {
    const preEl = el('pre', { className: 'setup-cmd-pre', id: `setup-cmd-${idx}` }, [
      el('code', { text: item.cmd })
    ])
    const copyBtn = el('button', {
      type: 'button',
      className: 'setup-copy-btn',
      text: '复制命令',
      onclick: () =>
        void copyPureText(item.cmd, {
          successMsg: '已复制可执行终端命令',
          failMsg: '复制失败，请手动选中命令复制',
          fallbackEl: preEl
        })
    })
    return el('div', { className: 'setup-cmd-block' }, [
      el('div', { className: 'setup-cmd-head' }, [el('span', { text: item.label }), copyBtn]),
      preEl
    ])
  })

  const actionBtns = []
  if (diag && diag.canBootstrap === true) {
    actionBtns.push(
      el('button', {
        type: 'button',
        id: 'setup-bootstrap',
        className: 'primary',
        disabled: loading || bootstrapping,
        text: bootstrapping ? '正在初始化并连接…' : guide.bootstrapLabel || '一键初始化并连接',
        onclick: () => void handleOneClickBootstrap()
      })
    )
  }
  if (!diag || diag.retryable !== false) {
    actionBtns.push(
      el('button', {
        type: 'button',
        id: 'setup-retry',
        className: diag && diag.canBootstrap === true ? '' : 'primary',
        disabled: loading || bootstrapping,
        text: loading ? '正在重新检测…' : '重新检测并连接',
        onclick: () => void refresh(true)
      })
    )
  }
  let healthFallbackBox = null
  if (guide.healthCmd && !(guide.commands || []).some((c) => c.cmd === guide.healthCmd)) {
    const healthPreEl = el('pre', { className: 'setup-cmd-pre', id: 'setup-health-cmd' }, [
      el('code', { text: guide.healthCmd })
    ])
    healthFallbackBox = el('div', { className: 'setup-cmd-block', id: 'setup-health-fallback', hidden: true }, [
      el('div', { className: 'setup-cmd-head' }, [el('span', { text: '健康自检命令（请手动复制）' })]),
      healthPreEl
    ])
    actionBtns.push(
      el('button', {
        type: 'button',
        id: 'setup-copy-health',
        text: '复制健康自检命令',
        onclick: async () => {
          const ok = await copyPureText(guide.healthCmd, {
            successMsg: '已复制健康自检命令',
            failMsg: `复制失败，请手动复制健康自检命令：${guide.healthCmd}`,
            fallbackEl: healthPreEl
          })
          if (!ok && healthFallbackBox) {
            healthFallbackBox.hidden = false
            try {
              const selection = window.getSelection()
              if (selection && healthPreEl.isConnected) {
                selection.selectAllChildren(healthPreEl)
              }
            } catch {
              // ignore selection errors
            }
          }
        }
      })
    )
  }

  const badgeCls = guide.tone === 'danger' ? 'badge danger' : guide.tone === 'warn' ? 'badge warn' : 'badge info'
  box.replaceChildren(
    ...[
      el('div', { className: 'setup-head' }, [
        el('strong', { className: 'setup-title', text: guide.title }),
        el('span', { className: badgeCls, text: guide.badge })
      ]),
      el('p', { className: 'setup-summary', text: guide.summary }),
      stepNodes.length ? el('div', { className: 'setup-steps' }, stepNodes) : null,
      ...cmdNodes,
      healthFallbackBox,
      guide.note ? el('div', { className: 'setup-note', text: guide.note }) : null,
      actionBtns.length ? el('div', { className: 'setup-actions' }, actionBtns) : null
    ].filter(Boolean)
  )
}

function render() {
  renderSetupGuide()
  renderRemindersBar()
  renderTaskMetaBar()
  updateHistoryButton()
  $('#board').hidden = !data
  const mainEl = $('main')
  mainEl.replaceChildren()
  if (!data) {
    $('#selection').textContent = ''
    $('#recovery-bar').hidden = true
    return
  }
  const scope = data.rows.filter((r) => !workspace || r.group === workspace)
  const openScope = scope.filter((r) => !r.done)
  const group = scope.filter((r) => belongs(r, view))
  const list = group.filter((r) => (filter < 0 || quick[filter](r)) && matchesSearch(r))
  const visibleReceiptKeys = new Set(list.map((r) => r.receiptKey))

  renderRecoveryBar(visibleReceiptKeys)

  const count = document.createElement('b')
  count.textContent = '未完成 ' + openScope.length
  $('#total').replaceChildren(count, workspace ? '手动选择' : '全局')
  tabs.forEach((b, i) => {
    b.querySelector('b').textContent = scope.filter((r) => belongs(r, i)).length
    b.setAttribute('aria-pressed', String(i === view))
  })
  pills.forEach((b, i) => {
    b.style.setProperty('--tone', 'var(--' + tones[i] + ')')
    b.querySelector('b').textContent = group.filter(quick[i]).length
    b.setAttribute('aria-pressed', String(i === filter))
  })
  const searchTag = searchQuery.trim() ? `搜索“${searchQuery.trim().slice(0, 12)}”` : ''
  $('#heading').textContent = [views[view], filters[filter], searchTag, String(list.length)].filter(Boolean).join(' · ')
  mainEl.append(...list.map(buildCard))
  if (!list.length) {
    if (!data.rows.length) {
      const sampleCmd = 'node pair.mjs --init-sample'
      const locPath = data.taskLocation?.displayPath || '~/work/WorkboardVault/tasks'
      const canCreate = data.writeCapabilities?.supportsTaskCreate !== false
      const emptyBtns = []
      if (canCreate) {
        emptyBtns.push(
          el('button', {
            type: 'button',
            className: 'primary',
            id: 'empty-new-task',
            text: '+ 新建第一条任务',
            onclick: (ev) => openCreateTaskSheet(ev.currentTarget)
          })
        )
      }
      emptyBtns.push(
        el('button', {
          type: 'button',
          text: '复制初始化示例命令',
          onclick: () =>
            void copyPureText(sampleCmd, {
              successMsg: '已复制初始化命令',
              failMsg: '复制失败，请手动运行 node pair.mjs --init-sample'
            })
        }),
        el('button', {
          type: 'button',
          text: '重新检测',
          onclick: () => void refresh(true)
        })
      )
      mainEl.append(
        el('div', { className: 'empty-state-box' }, [
          el('strong', { text: '本地服务已连接，但任务目录里还没有待办记录' }),
          el('div', {
            text: `当前任务位置：${locPath}。可直接点下方「+ 新建第一条任务」，或在任务文件添加带「- 当前处理人：本人」的 Markdown 待办，或在后端目录运行 node pair.mjs --init-sample 生成示例。`
          }),
          el('div', { className: 'setup-actions' }, emptyBtns)
        ])
      )
    } else {
      mainEl.textContent = !scope.length
        ? '所选工作区暂无可确认的关联任务。'
        : '没有符合条件的任务，可清除筛选。'
    }
  }
}

$('main').addEventListener('keydown', handleGlanceKeydown)
$('main').addEventListener('focusout', handleGlanceFocusout)
window.addEventListener('beforeunload', (event) => {
  const focusedDiff =
    glanceFocused() && document.activeElement.value !== (document.activeElement.dataset.base || '')
  if (glanceDrafts.size > 0 || focusedDiff) {
    event.preventDefault()
    event.returnValue = ''
  }
})

const errors = {
  identity: '本地看板未启动或身份核验失败，请检查本机看板及版本。',
  offline: '连接中断或响应不符合限制，请稍后刷新。',
  source: '任务源不可用或数据格式不符，请检查看板。',
  denied: '读取忙或请求被拒绝，请稍后刷新。'
}

const selector = $('#workspace')
const searchInput = $('#search')
const searchClear = $('#search-clear')

function syncSearchUi() {
  searchInput.value = searchQuery
  searchClear.hidden = !searchQuery
}

searchInput.addEventListener('input', () => {
  searchQuery = searchInput.value
  searchClear.hidden = !searchQuery
  render()
})
searchClear.onclick = () => {
  searchQuery = ''
  syncSearchUi()
  render()
}

function selectWorkspace(key) {
  workspace = key
  selector.value = key
  view = 0
  filter = -1
  $('#selection').textContent = !data
    ? ''
    : key
      ? '手动 · ' + (selector.selectedOptions[0]?.textContent || '')
      : data.options.length
        ? '全局 · 可选 ' + data.options.length + ' 个已关联工作区'
        : '全局 · 暂无可核实的关联工作区'
  render()
}

function renderWorkspaceOptions() {
  selector.replaceChildren(new Option('全局 · 全部任务', ''))
  for (const item of data?.options || []) {
    const duplicate = data.options.some((other) => other !== item && other.label === item.label)
    const suffix = duplicate ? ' · ' + item.key.slice(0, 8) : ''
    selector.add(new Option(item.label + suffix + '（' + item.count + '）', item.key))
  }
  selector.disabled = !data?.options?.length
}

selector.onchange = () => selectWorkspace(selector.value)
$('#reset').onclick = () => {
  searchQuery = ''
  syncSearchUi()
  selectWorkspace('')
}
$('#clear').onclick = () => {
  searchQuery = ''
  syncSearchUi()
  selectWorkspace(workspace)
}

async function refresh(force = false) {
  if (loading) return
  loading = true
  $('#reload').disabled = true
  const retryBtn = $('#setup-retry')
  if (retryBtn) {
    retryBtn.disabled = true
    retryBtn.textContent = '正在重新检测…'
  }
  $('#source').textContent = '读取中'
  setNotice('正在核对配对文件、版本指纹与本机看板服务…')
  try {
    try {
      caps = await rpc('health.capabilities', null, 8000)
    } catch {
      caps = null
    }
    const result = await rpc('board.read', force === true ? { force: true } : null, 20000)
    if (result && result.error) {
      const err = new Error(result.error)
      err.diagnostic = result.diagnostic || null
      throw err
    }
    const recovered = hadConnectionFailure
    hadConnectionFailure = false
    lastErrorCode = null
    lastDiagnostic = null
    data = result
    syncDurableReceiptsFromBoard(data)
    renderWorkspaceOptions()
    const lost = workspace && !data.options.some((w) => w.key === workspace)
    if (lost) workspace = ''
    const prevView = view
    const prevFilter = filter
    selectWorkspace(workspace)
    if (!lost) {
      view = prevView
      filter = prevFilter
    }
    const fullWrite = Boolean(data.writeCapabilities?.supportsControlledUpdate)
    const macOk = Boolean(data.macHomeCapabilities?.supported && data.macHomeTarget?.available)
    const modeTag = data.identityMode === 'app' ? '独立应用' : data.identityMode === 'node' ? 'Node' : ''
    $('#source').textContent = data.stale
      ? '历史快照'
      : fullWrite && macOk
        ? '单一真源·Mac助手就绪'
        : fullWrite
          ? '单一真源·全字段'
          : '单一真源·状态同步'
    setNotice(
      (lost ? '原关联已失效，已回到全局。' : '') +
        (modeTag ? `${modeTag} 模式 · ` : '') +
        (data.stale ? '任务源未更新，显示旧数据 · ' : '快照 · ') +
        new Date(data.at).toLocaleString('zh-CN', { hour12: false })
    )
    if (result.bootstrapSummary?.sampleCreated) {
      const remState = result.bootstrapSummary.sampleReminderState
      showToast(
        remState === 'deferred_unauthorized'
          ? '已完成首次初始化并创建示例任务；Mac 提醒待授权，可先使用看板并在上方点击授权'
          : '已完成首次初始化并创建 1 条本人示例任务及对应 Mac 提醒',
        'ok',
        5500
      )
    } else if (result.bootstrapSummary?.started) {
      showToast(`已自动启动本地看板并连接（已加载 ${data.rows.length} 条任务）`, 'ok')
    } else if (recovered) {
      showToast(`已连接本地看板（已加载 ${data.rows.length} 条任务）`, 'ok')
    }
  } catch (e) {
    data = null
    hadConnectionFailure = true
    lastErrorCode = (e && typeof e.message === 'string' && e.message) ? e.message : 'offline'
    lastDiagnostic = (e && e.diagnostic && typeof e.diagnostic === 'object') ? e.diagnostic : null
    renderWorkspaceOptions()
    $('#selection').textContent = ''
    const guide = buildDiagnosticGuide(lastErrorCode, lastDiagnostic)
    $('#source').textContent = guide.sourceLabel || '不可用'
    setNotice(guide.notice)
    showToast(guide.notice, guide.tone === 'warn' ? 'warn' : 'err')
  } finally {
    loading = false
    $('#reload').disabled = false
    if (!glanceFocused()) render()
  }
}

$('#reload').onclick = () => refresh(true)
if ($('#history-btn')) $('#history-btn').onclick = (ev) => openHistorySheet(ev.currentTarget)
if (window.orca && typeof window.orca.on === 'function') {
  window.orca.on('theme', (t) => {
    document.documentElement.className = t && t.colorScheme === 'dark' ? 'dark' : 'light'
  })
}
window.addEventListener('pagehide', (event) => {
  clearAllReceiptAutoTimers()
  if (!event.persisted) lifetime.abort()
})
void refresh()
