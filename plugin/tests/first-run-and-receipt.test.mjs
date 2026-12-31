import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import vm from 'node:vm'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { createWorkerRuntime } from '../../worker.mjs'
import {
  ALLOWED_SERVER_HASHES,
  LEGACY_COMPAT_SERVER_HASHES,
  PINNED_PAIR_HASH,
  PINNED_SERVER_HASH,
  SHORT_SERVER_HASH,
  bootstrapAndStartLocalBackend,
  readPair,
  verifyPinnedBoardIdentity
} from '../../lib/board-bridge.mjs'
import { MARK_DONE_RECEIPT_AUTO_COLLAPSE_MS } from '../../lib/protocol.mjs'
import { createBoardAggregator } from '../../local-board-backend/src/aggregator.mjs'
import { createBoardServer } from '../../local-board-backend/src/server.mjs'
import { readObsidianTasks } from '../../local-board-backend/src/sources/obsidian.mjs'
import { createConflictService } from '../../local-board-backend/src/writes/conflict-service.mjs'
import { createControlledUpdateService } from '../../local-board-backend/src/writes/controlled-update-service.mjs'
import { createLocalStateStore } from '../../local-board-backend/src/writes/store.mjs'
import { createTaskStatusService } from '../../local-board-backend/src/writes/task-status-service.mjs'

async function startTestBoardServer({
  port = 0,
  vaultDir,
  dataDir,
  controlledUpdateEnabled = true,
  readRemindersFn,
  writeReminderFn = () => ({ ok: true }),
  requestRemindersAuthFn = () => ({ ok: true, authStatus: 3, pending: false, message: '已授权' }),
  openRemindersSettingsFn = () => ({ ok: true, message: '已打开系统设置' }),
  openTasksDirFn = () => ({ ok: true, message: '已在访达打开任务目录' })
}) {
  const tasksDir = path.join(vaultDir, 'tasks')
  const store = createLocalStateStore({ runDir: dataDir })
  const readObs = ({ now = new Date() } = {}) =>
    readObsidianTasks({ tasksDir, reminderMapPath: path.join(tasksDir, 'reminder-map.json'), now })
  const aggregator = createBoardAggregator({
    store,
    identityManager: { getIdentitySummary: async () => ({ mode: 'node', appInstalled: false }) },
    readObsidianTasks: readObs,
    readMacReminders: (opts) => readRemindersFn(opts),
    readOrcaLocal: async ({ now = new Date() } = {}) => ({
      status: { state: 'ok', label: '已连接', message: 'ok', updatedAt: now.toISOString() },
      agentRecords: [],
      sessions: [],
      worktreeSessions: [],
      workspaces: [],
      macHomeTarget: { available: false, botName: 'mac 助手', hostId: 'local' }
    }),
    readOrcaMini: async ({ now = new Date() } = {}) => ({
      status: { state: 'offline', label: '离线', message: 'offline', updatedAt: now.toISOString() },
      agentRecords: [],
      sessions: []
    }),
    readKnowledgeSummary: () => null,
    readKnowledgeDetail: () => ({ status: { state: 'offline' }, counts: {} }),
    readPipelineMirrorSummary: () => null,
    readPipelineMirrorDocument: () => ({ ok: false, statusCode: 404, error: 'disabled' })
  })
  const taskStatusService = createTaskStatusService({
    aggregator,
    store,
    tasksDir,
    reminderWriteFn: writeReminderFn,
    readObsidianTasksFn: readObs
  })
  const controlledUpdateService = createControlledUpdateService({
    aggregator,
    store,
    tasksDir,
    reminderWriteFn: writeReminderFn,
    enableControlledTaskUpdate: controlledUpdateEnabled
  })
  const conflictService = createConflictService({
    aggregator,
    store,
    tasksDir,
    reminderWriteFn: writeReminderFn,
    taskStatusService,
    controlledUpdateService
  })
  const server = createBoardServer({
    port,
    host: '127.0.0.1',
    aggregator,
    actions: {
      openTasksDir: openTasksDirFn,
      requestRemindersAuth: requestRemindersAuthFn,
      openRemindersSettings: openRemindersSettingsFn
    },
    syncDeferredSampleReminderFn: () => ({ ok: true, synced: false, state: 'not_pending' }),
    taskStatusService,
    controlledUpdateService,
    conflictService,
    enableControlledTaskUpdate: controlledUpdateEnabled
  })
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve))
  return {
    port: server.address().port,
    close: () => new Promise((resolve) => server.close(resolve))
  }
}

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const PANEL_HTML_PATH = path.join(REPO_ROOT, 'panel', 'index.html')

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex')
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.unref()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      srv.close(() => resolve(port))
    })
  })
}

async function withTempHome(fn) {
  const prevHome = process.env.HOME
  const prevVault = process.env.BOARD_VAULT_DIR
  const prevDisableRem = process.env.WORKBOARD_DISABLE_REAL_REMINDERS
  const tmpHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wb-r1-home-')))
  process.env.HOME = tmpHome
  process.env.WORKBOARD_DISABLE_REAL_REMINDERS = '1'
  delete process.env.BOARD_VAULT_DIR
  try {
    return await fn(tmpHome)
  } finally {
    if (prevHome === undefined) delete process.env.HOME
    else process.env.HOME = prevHome
    if (prevVault === undefined) delete process.env.BOARD_VAULT_DIR
    else process.env.BOARD_VAULT_DIR = prevVault
    if (prevDisableRem === undefined) delete process.env.WORKBOARD_DISABLE_REAL_REMINDERS
    else process.env.WORKBOARD_DISABLE_REAL_REMINDERS = prevDisableRem
    fs.rmSync(tmpHome, { recursive: true, force: true })
  }
}

function createMemoryStorage() {
  const store = new Map()
  return {
    async get(k) {
      return store.has(k) ? structuredClone(store.get(k)) : null
    },
    async set(k, v) {
      store.set(k, structuredClone(v))
    }
  }
}

function assertNoHostPathLeak(obj, forbiddenSubstrings) {
  const serialized = JSON.stringify(obj)
  for (const s of forbiddenSubstrings) {
    if (!s) continue
    assert.equal(serialized.includes(s), false, `Public payload leaked host path fragment: ${s}`)
  }
}

function stopPid(pid) {
  if (!pid || !Number.isInteger(pid)) return
  try {
    process.kill(pid, 'SIGTERM')
  } catch {
    // ignore already stopped
  }
}

/**
 * Interactive Panel DOM harness with real parentElement, focus/focusout tracking,
 * closest/contains, Tab/Shift+Tab/Escape keydown dispatch, and real setTimeout support.
 */
function createInteractivePanelHarness(rpcHandler) {
  class FakeClassList {
    constructor(el) {
      this.el = el
      this.set = new Set()
    }
    add(...cls) {
      cls.forEach((c) => c && this.set.add(c))
      this._sync()
    }
    remove(...cls) {
      cls.forEach((c) => this.set.delete(c))
      this._sync()
    }
    toggle(c, force) {
      const next = force === undefined ? !this.set.has(c) : Boolean(force)
      if (next) this.set.add(c)
      else this.set.delete(c)
      this._sync()
      return next
    }
    contains(c) {
      return this.set.has(c)
    }
    _sync() {
      this.el._className = [...this.set].join(' ')
    }
    _fromString(str) {
      this.set = new Set(String(str || '').split(/\s+/).filter(Boolean))
      this.el._className = [...this.set].join(' ')
    }
  }

  const docListeners = new Map()
  const activeTimers = new Set()

  class FakeEl {
    constructor(tag) {
      this.tagName = tag.toUpperCase()
      this.parentElement = null
      this.children = []
      this.attrs = new Map()
      this.dataset = {}
      this.hidden = false
      this.disabled = false
      this.value = ''
      this.checked = false
      this._text = ''
      this._className = ''
      this.classList = new FakeClassList(this)
      this.style = { setProperty() {} }
      this.options = []
      this.listeners = new Map()
    }
    get isConnected() {
      let cur = this
      while (cur) {
        if (cur === root) return true
        cur = cur.parentElement
      }
      return false
    }
    get id() {
      return this.attrs.get('id') || ''
    }
    set id(v) {
      this.attrs.set('id', String(v))
    }
    get className() {
      return this._className
    }
    set className(v) {
      this.classList._fromString(v)
    }
    get textContent() {
      if (this.children.length === 0) return this._text
      return this.children.map((c) => (typeof c === 'string' ? c : c.textContent)).join('')
    }
    set textContent(v) {
      this.children = []
      this._text = String(v ?? '')
    }
    get selectedOptions() {
      const hit = this.options.find((o) => o.value === this.value)
      return hit ? [hit] : []
    }
    setAttribute(k, v) {
      this.attrs.set(k, String(v))
      if (k === 'id') this.id = String(v)
      if (k === 'hidden') this.hidden = true
      if (k === 'disabled') this.disabled = true
    }
    removeAttribute(k) {
      this.attrs.delete(k)
      if (k === 'hidden') this.hidden = false
      if (k === 'disabled') this.disabled = false
    }
    getAttribute(k) {
      return this.attrs.get(k) ?? null
    }
    append(...nodes) {
      for (const n of nodes) {
        if (n == null) continue
        if (typeof n === 'string') {
          this.children.push({ textContent: n, isText: true })
        } else {
          if (!n.isText) n.parentElement = this
          this.children.push(n)
          if (this.tagName === 'SELECT' && n.tagName === 'OPTION') {
            this.options.push(n)
            if (this.options.length === 1) this.value = n.value
          }
        }
      }
    }
    appendChild(n) {
      this.append(n)
      return n
    }
    removeChild(n) {
      const idx = this.children.indexOf(n)
      if (idx >= 0) {
        this.children.splice(idx, 1)
        if (!n.isText) n.parentElement = null
      }
      return n
    }
    add(opt) {
      this.append(opt)
    }
    replaceChildren(...nodes) {
      for (const c of this.children) {
        if (c && !c.isText) c.parentElement = null
      }
      this.children = []
      this._text = ''
      if (this.tagName === 'SELECT') this.options = []
      this.append(...nodes)
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, [])
      this.listeners.get(type).push(fn)
    }
    contains(other) {
      let cur = other
      while (cur) {
        if (cur === this) return true
        cur = cur.parentElement
      }
      return false
    }
    matches(sel) {
      return matchesSelector(this, sel)
    }
    closest(sel) {
      let cur = this
      while (cur) {
        if (matchesSelector(cur, sel)) return cur
        cur = cur.parentElement
      }
      return null
    }
    focus() {
      const prev = document.activeElement
      document.activeElement = this
      if (prev && prev !== this) {
        dispatchDocEvent('focusout', { target: prev, relatedTarget: this })
      }
    }
    scrollIntoView() {}
    select() {}
    setSelectionRange() {}
    cloneNode() {
      const copy = new FakeEl(this.tagName)
      copy.className = this.className
      copy.hidden = this.hidden
      copy._text = this._text
      for (const [k, v] of this.attrs.entries()) copy.attrs.set(k, v)
      for (const c of this.children) {
        copy.append(c.isText ? { ...c } : c.cloneNode(true))
      }
      return copy
    }
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null
    }
    querySelectorAll(sel) {
      const parts = sel.split(',').map((s) => s.trim()).filter(Boolean)
      const out = []
      const walk = (node) => {
        for (const c of node.children || []) {
          if (!c.isText) {
            if (parts.some((p) => matchesSelector(c, p))) out.push(c)
            walk(c)
          }
        }
      }
      walk(this)
      return out
    }
  }

  function matchesSimple(el, sel) {
    if (!el || el.isText) return false
    let rest = sel.trim()
    if (!rest) return false
    const notDisabled = rest.includes(':not(:disabled)')
    rest = rest.replace(':not(:disabled)', '')
    if (notDisabled && el.disabled) return false
    const notNegTab = rest.includes(':not([tabindex="-1"])')
    rest = rest.replace(':not([tabindex="-1"])', '')
    if (notNegTab && el.getAttribute('tabindex') === '-1') return false

    const attrMatch = rest.match(/\[([^\]=]+)(?:="([^"]*)")?\]/)
    if (attrMatch) {
      const [, attrName, attrVal] = attrMatch
      if (!el.attrs.has(attrName)) return false
      if (attrVal !== undefined && el.getAttribute(attrName) !== attrVal) return false
      rest = rest.replace(attrMatch[0], '')
    }
    if (!rest) return true
    if (rest.startsWith('#')) return el.id === rest.slice(1)
    if (rest.startsWith('.')) return el.classList.contains(rest.slice(1))
    return el.tagName.toLowerCase() === rest.toLowerCase()
  }

  function matchesSelector(el, sel) {
    const tokens = sel.trim().split(/\s+/).filter(Boolean)
    if (tokens.length === 1) return matchesSimple(el, tokens[0])
    if (!matchesSimple(el, tokens[tokens.length - 1])) return false
    let cur = el.parentElement
    let idx = tokens.length - 2
    while (cur && idx >= 0) {
      if (matchesSimple(cur, tokens[idx])) idx--
      cur = cur.parentElement
    }
    return idx < 0
  }

  function dispatchDocEvent(type, eventObj) {
    for (const fn of docListeners.get(type) || []) fn(eventObj)
  }

  const root = new FakeEl('body')
  const make = (tag, id, cls) => {
    const e = new FakeEl(tag)
    if (id) e.id = id
    if (cls) e.className = cls
    return e
  }

  const header = make('header')
  const headerActions = make('div', '', 'header-actions')
  const historyBtn = make('button', 'history-btn')
  historyBtn.textContent = '操作历史'
  historyBtn.append(make('span', 'history-count', 'count-pill'))
  headerActions.append(historyBtn, make('button', 'reload'))
  header.append(make('h1'), make('span', 'source'), headerActions)

  const ws = make('select', 'workspace')
  const nav = make('nav')
  const board = make('section', 'board')
  board.hidden = true
  const overview = make('div', 'overview')
  overview.append(make('div', 'total'), nav)
  board.append(make('div', 'task-meta-bar', 'task-meta-bar'), overview, make('div', 'views'), make('strong', 'heading'), make('button', 'clear'), make('main'))

  const sheet = make('section', 'sheet')
  sheet.hidden = true
  const sheetInner = make('div', '', 'sheet')
  sheetInner.append(make('strong', 'sheet-title'), make('button', 'sheet-close'), make('div', 'sheet-body'))
  sheet.append(sheetInner)

  const cardTpl = make('template', 'card-tpl')
  const article = make('article')
  article.append(
    make('span', '', 'project'),
    make('span', '', 'match'),
    make('span', '', 'due'),
    make('h2', '', 'card-title-text'),
    make('button', '', 'copy-title'),
    make('div', '', 'flags'),
    make('dd', '', 'dd-state'),
    make('dd', '', 'dd-waiting'),
    make('dt', '', 'dt-next'),
    make('dd', '', 'dd-next'),
    make('div', '', 'card-brief'),
    make('div', '', 'closeout-box'),
    make('div', '', 'session-box'),
    make('div', '', 'dispatch-box'),
    make('button', '', 'btn-details'),
    make('button', '', 'btn-closeout'),
    make('button', '', 'btn-backfill'),
    make('button', '', 'btn-reopen'),
    make('button', '', 'btn-open'),
    make('button', '', 'btn-dispatch'),
    make('button', '', 'btn-edit'),
    make('div', '', 'card-details'),
    make('div', '', 'card-receipt'),
    make('footer')
  )
  cardTpl.content = { firstElementChild: article }

  root.append(
    header,
    ws,
    make('button', 'reset'),
    make('input', 'search'),
    make('button', 'search-clear'),
    make('div', 'selection'),
    make('div', 'notice'),
    make('section', 'setup-guide', 'setup-guide'),
    make('section', 'reminders-bar', 'reminders-bar'),
    make('section', 'recovery-bar', 'recovery-bar'),
    board,
    sheet,
    make('div', 'toast', 'toast'),
    cardTpl
  )

  const document = {
    body: root,
    documentElement: new FakeEl('html'),
    activeElement: root,
    createElement: (tag) => new FakeEl(tag),
    createTextNode: (t) => ({ textContent: String(t), isText: true }),
    querySelector: (sel) => root.querySelector(sel),
    querySelectorAll: (sel) => root.querySelectorAll(sel),
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, [])
      docListeners.get(type).push(fn)
    },
    execCommand: () => true
  }

  function Option(text, value = '') {
    const o = new FakeEl('option')
    o.textContent = text
    o.value = value
    return o
  }

  const windowObj = {
    orca: {
      plugin: {
        request: async (name, input) => rpcHandler(name, input)
      },
      on() {}
    },
    addEventListener() {},
    getSelection: () => ({ selectAllChildren() {} }),
    crypto: { getRandomValues: (arr) => crypto.randomFillSync(arr) }
  }

  const sandbox = {
    window: windowObj,
    document,
    navigator: { clipboard: { writeText: async () => {} } },
    Option,
    AbortController,
    Uint8Array,
    Intl,
    Date,
    Error,
    JSON,
    Map,
    Set,
    Promise,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Math,
    RegExp,
    setTimeout: (fn, ms) => {
      const id = setTimeout(() => {
        activeTimers.delete(id)
        fn()
      }, ms)
      activeTimers.add(id)
      return id
    },
    clearTimeout: (id) => {
      activeTimers.delete(id)
      clearTimeout(id)
    }
  }

  const html = fs.readFileSync(PANEL_HTML_PATH, 'utf8')
  const scriptMatch = html.match(/<script>([\s\S]*)<\/script>/)
  assert.ok(scriptMatch, 'Built panel/index.html must contain inline script')
  vm.runInNewContext(scriptMatch[1], sandbox)

  return {
    document,
    dispatchKeydown(key, { shiftKey = false } = {}) {
      let prevented = false
      dispatchDocEvent('keydown', {
        key,
        shiftKey,
        preventDefault() {
          prevented = true
        }
      })
      return prevented
    },
    cleanup() {
      for (const id of activeTimers) clearTimeout(id)
      activeTimers.clear()
    }
  }
}

test('Marketplace first-run default auto-bootstrap (real Node + lsof/ps/loopback) initializes sample, shows safe taskLocation, creates/edits/completes, and prevents duplicates on concurrent double-open', async () => {
  assert.equal(MARK_DONE_RECEIPT_AUTO_COLLAPSE_MS, 10_000)
  assert.equal(sha256File(path.join(REPO_ROOT, 'local-board-backend', 'src', 'server.mjs')), PINNED_SERVER_HASH)
  assert.equal(sha256File(path.join(REPO_ROOT, 'local-board-backend', 'pair.mjs')), PINNED_PAIR_HASH)
  assert.equal(ALLOWED_SERVER_HASHES.includes(PINNED_SERVER_HASH), true)
  assert.equal(ALLOWED_SERVER_HASHES.includes(LEGACY_COMPAT_SERVER_HASHES[0]), true)

  await withTempHome(async (tmpHome) => {
    const port = await getFreePort()
    const storage = createMemoryStorage()
    const rt = createWorkerRuntime({
      bridgeOptions: { port },
      bootstrapOptions: {
        enabled: true,
        pluginRootDir: REPO_ROOT,
        markDoneAutoCollapseMs: 120
      },
      storageBackend: storage
    })

    let startedPid = null
    try {
      // Concurrent double-open on clean first install: board.read + board.bootstrap simultaneously!
      const [b1, b2] = await Promise.all([
        rt.handlers['board.read']({ force: true }),
        rt.handlers['board.bootstrap']({ force: true })
      ])
      assert.equal(b1.error, undefined)
      assert.equal(b2.ok, true)
      startedPid = verifyPinnedBoardIdentity({ port })
      assert.ok(startedPid > 0)

      // Verify pair.json created in private ~/.workboard-live pointing to staged ~/.workboard-live/backend
      const pair = readPair(tmpHome)
      assert.equal(pair.boardDir, fs.realpathSync(path.join(tmpHome, '.workboard-live', 'backend')))

      // Verify EXACTLY ONE eye-catching sample task and safe home-relative taskLocation without host path leak
      const sampleRows = b1.rows.filter((r) => r.title.startsWith('【示例任务】'))
      assert.equal(sampleRows.length, 1)
      assert.equal(sampleRows[0].owner, 'me')
      assert.equal(b1.taskLocation.displayPath, '~/work/WorkboardVault/tasks')
      assertNoHostPathLeak(b1, [tmpHome, pair.boardDir])

      // Demonstrate create -> edit -> mark-done via plugin RPC on the bootstrapped backend!
      const created = await rt.handlers['task.create']({
        title: '验证真实启动新建任务',
        file: 'demo-a.md',
        owner: '本人',
        waitingFor: '等待面板自验',
        nextAfterCondition: '点击标记完成',
        syncReminder: false,
        idempotencyKey: 'idem_r1_create_1'
      })
      assert.equal(created.ok, true)
      assert.ok(created.board)
      const createdRow = created.board.rows.find((r) => r.title === '验证真实启动新建任务')
      assert.ok(createdRow)

      const edited = await rt.handlers['task.glance.save']({
        taskKey: createdRow.taskKey,
        snapshotRev: created.board.snapshotRev,
        field: 'setWaitingFor',
        value: '已完成编辑验证',
        idempotencyKey: 'idem_r1_edit_1'
      })
      assert.equal(edited.ok, true)
      const editedRow = edited.board.rows.find((r) => r.title === '验证真实启动新建任务')
      assert.equal(editedRow.explicitWaitingFor, '已完成编辑验证')

      const prevDone = await rt.handlers['task.update.preview']({
        taskKey: editedRow.taskKey,
        snapshotRev: edited.board.snapshotRev,
        patch: { setDone: true }
      })
      assert.equal(prevDone.ok, true)
      const applied = await rt.handlers['task.update.apply']({
        confirmToken: prevDone.confirmToken,
        confirmed: true,
        idempotencyKey: prevDone.idempotencyKey
      })
      assert.equal(applied.ok, true)
      assert.equal(applied.isMarkDone, true)
      assert.equal(applied.writeConfirmed, true)
      assert.ok(applied.autoDismissAt)
      assert.equal(applied.autoDismissMs, 120)
    } finally {
      stopPid(startedPid)
    }
  })
})

test('Non-Mac fails closed without writing or spawning; tampered packaged artifact & retry after failure behave safely', async () => {
  await withTempHome(async (tmpHome) => {
    // 1. Non-Mac fails closed immediately
    let spawned = false
    const nonMac = await bootstrapAndStartLocalBackend({
      port: 4318,
      home: tmpHome,
      platform: 'linux',
      pluginRootDir: REPO_ROOT,
      spawnFn: () => {
        spawned = true
        throw new Error('must not spawn on non-Mac')
      }
    })
    assert.equal(nonMac.ok, false)
    assert.equal(nonMac.reason, 'platform_unsupported')
    assert.equal(spawned, false)
    assert.equal(fs.existsSync(path.join(tmpHome, '.workboard-live')), false)

    // 2. Missing/tampered packaged backend fails closed without network fetch
    const emptyPluginDir = path.join(tmpHome, 'no-backend-plugin')
    fs.mkdirSync(emptyPluginDir, { recursive: true })
    const noPackaged = await bootstrapAndStartLocalBackend({
      port: 4318,
      home: tmpHome,
      platform: 'darwin',
      pluginRootDir: emptyPluginDir
    })
    assert.equal(noPackaged.ok, false)
    assert.equal(noPackaged.reason, 'packaged_backend_unavailable')

    // 3. Worker retry after transient bootstrap failure succeeds cleanly on next call
    let attempts = 0
    const port = await getFreePort()
    const vaultDir = path.join(tmpHome, 'retry-vault')
    fs.mkdirSync(path.join(vaultDir, 'tasks'), { recursive: true })
    fs.writeFileSync(path.join(vaultDir, 'tasks', 'demo-a.md'), '# 示例甲\n\n## 待办\n\n- [ ] 已有任务\n  - 当前处理人：本人\n')
    const srv = await startTestBoardServer({
      port,
      vaultDir,
      dataDir: path.join(tmpHome, 'retry-data'),
      controlledUpdateEnabled: true,
      readRemindersFn: () => ({
        status: { state: 'permission_denied', label: '未授权', authStatus: 2, canRequestNativeAuth: true },
        reminders: []
      })
    })
    try {
      const rt = createWorkerRuntime({
        bridgeOptions: {
          port: srv.port,
          verifyIdentityFn: () => {
            if (attempts === 0) {
              const e = new Error('service_not_running')
              e.diagnosticReason = 'service_not_running'
              throw e
            }
            return process.pid
          },
          verifySocketFn: () => {}
        },
        bootstrapOptions: { enabled: true, pluginRootDir: REPO_ROOT },
        bootstrapFn: async () => {
          attempts++
          if (attempts === 1) return { ok: false, reason: 'bootstrap_failed', detail: 'simulated first failure' }
          return { ok: true, mode: 'started_existing_pair', started: true, sampleCreated: false }
        }
      })

      const fail1 = await rt.handlers['board.read']({ force: true })
      assert.equal(fail1.error, 'identity')
      assert.equal(fail1.diagnostic.reason, 'bootstrap_failed')
      assert.equal(fail1.diagnostic.canBootstrap, true)

      const ok2 = await rt.handlers['board.bootstrap']({ force: true })
      assert.equal(ok2.ok, true)
      assert.equal(ok2.board.remindersStatus.state, 'permission_denied')
      assert.equal(ok2.board.remindersStatus.canRequestNativeAuth, true)
      assert.equal(ok2.board.rows.length, 1)
    } finally {
      await srv.close()
    }
  })
})

test('Built panel/index.html: 10s mark-done receipt auto-collapse, focus pause/no-steal, refresh/reopen persistence, History undo, failure/partial/pending retention, keyboard trap, Reminders auth & Create Task', async () => {
  const tmpVault = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wb-panel-vault-')))
  const tmpData = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wb-panel-data-')))
  fs.mkdirSync(path.join(tmpVault, 'tasks'), { recursive: true })
  fs.writeFileSync(
    path.join(tmpVault, 'tasks', 'demo-a.md'),
    '# 示例甲\n\n## 待办\n\n- [ ] 【示例任务】验证本地看板：体验新建、编辑与标记完成\n  - 当前处理人：本人\n  - 在等什么：体验编辑\n- [ ] 关联提醒任务：测试部分失败\n  - 当前处理人：本人\n',
    'utf8'
  )
  fs.writeFileSync(
    path.join(tmpVault, 'tasks', 'reminder-map.json'),
    JSON.stringify({ '示例甲｜关联提醒任务：测试部分失败': '关联提醒任务：测试部分失败' }, null, 2),
    'utf8'
  )

  let reminderWriteShouldFail = false
  let remindersAuthorized = false
  const reminders = [
    {
      id: 'x-apple-reminder://REM-PARTIAL-1',
      name: '示例甲｜关联提醒任务：测试部分失败',
      completed: false,
      completedDate: null,
      dueDate: null,
      body: '当前处理人：本人。合成隔离测试提醒。',
      owners: ['本人'],
      projectHint: '示例甲',
      remindMeDate: null,
      modificationDate: '2026-12-31T01:00:00.000Z'
    }
  ]

  const srv = await startTestBoardServer({
    port: 0,
    vaultDir: tmpVault,
    dataDir: tmpData,
    controlledUpdateEnabled: true,
    readRemindersFn: () =>
      remindersAuthorized
        ? {
            status: { state: 'ok', label: '已同步', authStatus: 3, canRequestNativeAuth: false, openCount: 1, totalCount: 1, updatedAt: new Date().toISOString() },
            reminders: reminders.map((r) => structuredClone(r))
          }
        : {
            status: {
              state: 'permission_denied',
              label: '未授权',
              authStatus: 2,
              canRequestNativeAuth: true,
              message: 'Mac 提醒事项未授权',
              openCount: 0,
              totalCount: 0,
              updatedAt: new Date().toISOString()
            },
            reminders: []
          },
    requestRemindersAuthFn: () => {
      remindersAuthorized = true
      return { ok: true, authStatus: 3, pending: false, message: 'Mac 提醒事项已授权' }
    },
    writeReminderFn: async (patch) => {
      if (reminderWriteShouldFail) {
        throw Object.assign(new Error('模拟提醒写入失败'), { code: 'REMINDERS_WRITE_FAILED' })
      }
      const cur = reminders.find((r) => r.id === patch.id)
      if (!cur) return { ok: true, op: patch.op || 'update', before: null, after: {} }
      const before = structuredClone(cur)
      if (typeof patch.setCompleted === 'boolean') cur.completed = patch.setCompleted
      if (typeof patch.setBody === 'string') cur.body = patch.setBody
      return { ok: true, op: 'update', before, after: structuredClone(cur) }
    }
  })

  const storage = createMemoryStorage()
  let nowOffsetMs = 0
  const rt = createWorkerRuntime({
    bridgeOptions: {
      port: srv.port,
      verifyIdentityFn: () => process.pid,
      verifySocketFn: () => {}
    },
    bootstrapOptions: {
      enabled: false,
      markDoneAutoCollapseMs: 140
    },
    storageBackend: storage,
    nowFn: () => new Date(Date.now() + nowOffsetMs)
  })

  const flush = (ms = 35) => new Promise((r) => setTimeout(r, ms))
  let panel1 = null
  let panel2 = null

  try {
    panel1 = createInteractivePanelHarness((name, input) => rt.handlers[name](input))
    await flush(60)

    // 1. Unauthorized Reminders shows #reminders-bar while board remains fully usable + shows taskLocation & Create Task
    const remBar = panel1.document.querySelector('#reminders-bar')
    assert.equal(remBar.hidden, false)
    assert.match(remBar.textContent, /Mac 提醒事项未授权/)
    assert.ok(panel1.document.querySelector('#rem-request-auth'))
    assert.equal(panel1.document.querySelector('#board').hidden, false)
    assert.ok(panel1.document.querySelector('#task-location-path').textContent.includes('/tasks'))
    assert.ok(panel1.document.querySelector('#new-task-btn'))
    assert.match(panel1.document.querySelector('main').textContent, /示例引导/)

    // 2. Create Task via Panel UI modal + keyboard focus trap (Tab / Shift+Tab / Escape)
    const newTaskBtn = panel1.document.querySelector('#new-task-btn')
    newTaskBtn.focus()
    newTaskBtn.onclick({ currentTarget: newTaskBtn })
    await flush(20)
    assert.equal(panel1.document.querySelector('#sheet').hidden, false)
    assert.equal(panel1.document.activeElement.id, 'create-title')

    // Shift+Tab on first focusable wraps cleanly inside modal
    const closeBtn = panel1.document.querySelector('#sheet-close')
    closeBtn.focus()
    panel1.dispatchKeydown('Tab', { shiftKey: true })
    assert.equal(panel1.document.activeElement.id, 'create-submit')
    panel1.dispatchKeydown('Tab', { shiftKey: false })
    assert.equal(panel1.document.activeElement.id, 'sheet-close')

    // Fill title and submit Create Task
    panel1.document.querySelector('#create-title').value = '面板新建的演示任务'
    await panel1.document.querySelector('#create-submit').onclick()
    await flush(60)
    assert.equal(panel1.document.querySelector('#sheet').hidden, true)
    assert.match(panel1.document.querySelector('main').textContent, /面板新建的演示任务/)

    // 3. Grant Reminders auth via banner button -> banner hides & reminder links up!
    await panel1.document.querySelector('#rem-request-auth').onclick()
    await flush(60)
    assert.equal(panel1.document.querySelector('#reminders-bar').hidden, true)

    // 4. Mark sample task done -> immediately completes, receipt appears, pauses while focused inside, collapses after blur without stealing focus!
    const sampleCard = panel1.document.querySelectorAll('article').find((a) => a.textContent.includes('【示例任务】'))
    assert.ok(sampleCard)
    const closeoutBtn = sampleCard.querySelector('.btn-closeout')
    closeoutBtn.onclick()
    await flush(20)
    await panel1.document.querySelector('#close-submit').onclick()
    await flush(50)

    // Completion took effect immediately (sample task left open list, moved to 已完成 tab)
    assert.equal(
      panel1.document.querySelectorAll('article').some((a) => a.textContent.includes('【示例任务】')),
      false
    )
    const recBar = panel1.document.querySelector('#recovery-bar')
    assert.equal(recBar.hidden, false)
    assert.match(recBar.textContent, /约 10 秒自动收起/)
    const undoBtnInBar = recBar.querySelectorAll('button').find((b) => b.textContent === '安全撤销')
    assert.ok(undoBtnInBar)

    // Focus INSIDE receipt BEFORE 140ms timer expires -> auto-collapse MUST PAUSE!
    undoBtnInBar.focus()
    await flush(200)
    assert.equal(recBar.hidden, false, 'Auto-collapse MUST pause while focus is inside the receipt')

    // Move focus to #search outside receipt -> collapses cleanly WITHOUT stealing focus from #search!
    const searchInput = panel1.document.querySelector('#search')
    searchInput.focus()
    await flush(50)
    assert.equal(recBar.hidden, true, 'Receipt must auto-collapse after focus leaves')
    assert.equal(panel1.document.activeElement, searchInput, 'Auto-collapse must NOT steal focus from another control')

    // 5. Refresh AND panel reopen (brand-new panel VM against same storage) MUST NOT pop collapsed receipt back!
    await panel1.document.querySelector('#reload').onclick()
    await flush(50)
    assert.equal(panel1.document.querySelector('#recovery-bar').hidden, true)

    panel2 = createInteractivePanelHarness((name, input) => rt.handlers[name](input))
    await flush(60)
    assert.equal(panel2.document.querySelector('#recovery-bar').hidden, true, 'Reopened panel must NOT pop auto-collapsed receipt back')

    // 6. Operation History entry (#history-btn) still retains the collapsed mark-done op and lets user Undo it!
    const historyBtn2 = panel2.document.querySelector('#history-btn')
    historyBtn2.focus()
    historyBtn2.onclick({ currentTarget: historyBtn2 })
    await flush(20)
    const historyList = panel2.document.querySelector('#history-list')
    assert.ok(historyList)
    assert.match(historyList.textContent, /已完成·回执已收起/)
    const histUndoBtn = historyList.querySelectorAll('button').find((b) => b.textContent === '安全撤销')
    assert.ok(histUndoBtn)
    await histUndoBtn.onclick()
    await flush(60)

    // Escape closes History modal and restores focus to #history-btn
    panel2.dispatchKeydown('Escape')
    assert.equal(panel2.document.querySelector('#sheet').hidden, true)
    assert.equal(panel2.document.activeElement, historyBtn2)
    // Sample task is back in open list!
    assert.equal(
      panel2.document.querySelectorAll('article').some((a) => a.textContent.includes('【示例任务】')),
      true
    )

    // 7. Partial failure (HTTP 207: Obsidian ok, Reminders failed) MUST NEVER auto-hide or be dismissible!
    reminderWriteShouldFail = true
    const linkedCard = panel2.document.querySelectorAll('article').find((a) => a.textContent.includes('关联提醒任务：测试部分失败'))
    assert.ok(linkedCard)
    assert.match(linkedCard.textContent, /提醒已关联/, 'Linked reminder task must be uniquely matched before partial-failure test')
    linkedCard.querySelector('.btn-closeout').onclick()
    await flush(20)
    await panel2.document.querySelector('#close-submit').onclick()
    await flush(220) // Wait well past 140ms auto-collapse window!

    const recBar2 = panel2.document.querySelector('#recovery-bar')
    assert.equal(recBar2.hidden, false, 'Partial failure 207 receipt MUST NEVER auto-hide')
    assert.match(recBar2.textContent, /待恢复 · 部分失败/)
    const partialOpId = recBar2.querySelector('.recovery-item').getAttribute('data-receipt-op')
    assert.ok(partialOpId)

    // Worker strictly rejects dismissing a partialFailed op!
    const rejectDismiss = await rt.handlers['ops.receipt.dismiss']({ opId: partialOpId, reason: 'auto' })
    assert.equal(rejectDismiss.ok, false)
    assert.equal(rejectDismiss.code, 'PARTIAL_FAILURE_NOT_DISMISSIBLE')

    // Escape while focused inside partialFailed receipt does NOT dismiss it!
    const retryBtn = recBar2.querySelectorAll('button').find((b) => b.textContent === '仅补 Mac 提醒')
    retryBtn.focus()
    panel2.dispatchKeydown('Escape')
    assert.equal(recBar2.hidden, false)

    // 8. Manual Escape/dismiss on a succeeded non-partial receipt moves focus cleanly to #history-btn
    reminderWriteShouldFail = false
    const demoCard2 = panel2.document.querySelectorAll('article').find((a) => a.textContent.includes('面板新建的演示任务'))
    assert.ok(demoCard2)
    demoCard2.querySelector('.btn-edit').onclick()
    await flush(20)
    panel2.document.querySelector('#edit-progress').value = '普通进展更新不自动收起'
    await panel2.document.querySelector('#edit-preview-btn').onclick()
    await flush(30)
    await panel2.document.querySelector('#edit-confirm-btn').onclick()
    await flush(220) // Well past 140ms: non-mark-done receipt MUST stay visible!

    const demoCardAfter = panel2.document.querySelectorAll('article').find((a) => a.textContent.includes('面板新建的演示任务'))
    const cardRec = demoCardAfter.querySelector('.card-receipt')
    assert.equal(cardRec.hidden, false, 'Non-mark-done write receipt must NOT auto-collapse')
    const manualCollapseBtn = cardRec.querySelectorAll('button').find((b) => b.textContent === '收起')
    assert.ok(manualCollapseBtn)
    manualCollapseBtn.focus()
    await manualCollapseBtn.onclick()
    await flush(30)
    assert.equal(cardRec.hidden, true)
    assert.equal(panel2.document.activeElement, historyBtn2, 'Manual dismiss must move focus cleanly to #history-btn')
  } finally {
    if (panel1) panel1.cleanup()
    if (panel2) panel2.cleanup()
    await srv.close()
    fs.rmSync(tmpVault, { recursive: true, force: true })
    fs.rmSync(tmpData, { recursive: true, force: true })
  }
})

test('Panel one-click bootstrap, pending-reconciliation (unknown_receipt) & failed/rolled-back notices NEVER auto-hide, and legacy upgrade preserves old pair.json', async () => {
  const flush = (ms = 35) => new Promise((r) => setTimeout(r, ms))
  let bootCalled = 0
  let panel = null
  const bootedBoardPayload = {
    snapshotRev: 'rev_boot_1',
    mode: 'bridge',
    identityMode: 'node',
    writeCapabilities: {
      supportedFields: ['setDone', 'appendProgress', 'setWaitingFor', 'setNextAfterCondition', 'setOwner', 'setActionState', 'closeoutBackfill'],
      supportsControlledUpdate: true,
      supportsCloseoutBackfill: true,
      supportsTaskCreate: true,
      supportsRollback: true,
      supportsUndo: true
    },
    macHomeCapabilities: { supported: true, supportsReadback: true, forbidsSilentFallback: true },
    macHomeTarget: { available: true, botName: 'mac 助手' },
    taskLocation: {
      displayPath: '~/work/WorkboardVault/tasks',
      vaultName: 'WorkboardVault',
      remindersListName: 'Workboard Tasks',
      files: [{ file: 'demo-a.md', project: '示例甲', exists: true }],
      canOpenDir: true
    },
    remindersStatus: { state: 'ok', label: '已同步', authStatus: 3, canRequestNativeAuth: false, listName: 'Workboard Tasks', openCount: 1, totalCount: 1 },
    activeReceipts: [],
    recentWriteOps: [],
    rows: [
      {
        taskKey: 't_recon_1',
        receiptKey: 'rcpt_recon_1',
        done: false,
        completedToday: false,
        doneGroup: '',
        latestCloseout: null,
        title: '待对账任务：测试送达未知不自动隐藏',
        project: '示例甲',
        file: 'demo-a.md',
        lineNumber: 5,
        updatedAt: '2026-12-31 12:00',
        owner: 'me',
        who: '本人',
        ownerRaw: '本人',
        due: '无截止日',
        dueDate: '',
        scheduledDate: '',
        doneDate: '',
        bucket: 'none',
        blocked: false,
        blockedReason: '',
        held: false,
        holdReasons: [],
        decision: false,
        decisionReasons: [],
        state: '进行中',
        actionState: 'active',
        stageNote: '',
        waiting: '',
        next: '',
        explicitWaitingFor: '',
        explicitNextAfterCondition: '',
        nextStep: '',
        latestProgress: '',
        progressEvidence: [],
        dedupState: '',
        reminderDates: null,
        conflicts: [],
        dispatchDetail: { state: 'unknown_receipt', stateLabel: '送达未知', requiresResendConfirm: true },
        macDispatch: {
          dispatchId: 'disp_unk_1',
          correlationId: 'bd_deadbeef',
          state: 'unknown_receipt',
          targetBotName: 'mac 助手',
          deliveryStage: 'unknown_receipt',
          needsReadback: true,
          errorMessage: '本机 Mac 助手响应超时，送达未知，请先核验投递状态'
        },
        group: '',
        canEdit: true,
        canEditProgressAndOwner: true,
        canCloseoutBackfill: true,
        supportedWriteFields: ['setDone'],
        reminderLinkState: 'none',
        session: null,
        candidateCount: 0
      }
    ],
    options: [],
    stale: false,
    at: '2026-12-31T08:00:00.000Z'
  }
  try {
    panel = createInteractivePanelHarness(async (name, input) => {
      if (name === 'health.capabilities') return { ok: true, version: '0.3.12' }
      if (name === 'board.read' && bootCalled === 0) {
        return {
          error: 'identity',
          diagnostic: {
            reason: 'pair_missing',
            stage: 'pair',
            pluginVersion: '0.3.12',
            serverHashShort: SHORT_SERVER_HASH,
            port: 4318,
            pairChecked: true,
            pairValid: false,
            fingerprintChecked: false,
            fingerprintValid: false,
            serviceReachable: false,
            canBootstrap: true,
            retryable: true
          }
        }
      }
      if (name === 'board.read' && bootCalled > 0) {
        return structuredClone(bootedBoardPayload)
      }
      if (name === 'board.bootstrap') {
        bootCalled++
        return {
          ok: true,
          bootstrapSummary: { mode: 'bootstrapped', started: true, sampleCreated: true, sampleReminderState: 'created' },
          board: structuredClone(bootedBoardPayload)
        }
      }
      if (name === 'task.update.preview') {
        return {
          ok: true,
          confirmToken: 'tcfm_fail_1',
          idempotencyKey: 'tidem_fail_1',
          taskTitle: '待对账任务：测试送达未知不自动隐藏',
          changes: [{ field: '完成状态', before: '未完成', after: '已完成' }],
          reminderPlan: '仅写任务页'
        }
      }
      if (name === 'task.update.apply') {
        // Simulate auto-rolled-back warning receipt (MUST NOT auto-hide)
        return {
          ok: false,
          statusCode: 409,
          code: 'REMINDERS_FAILED_ROLLED_BACK',
          rolledBack: true,
          partialFailed: false,
          error: 'Mac 提醒失败，任务页已自动安全回退'
        }
      }
      return { ok: true }
    })

    await flush(50)
    // 1. One-click bootstrap button renders on pair_missing when canBootstrap=true
    const bootBtn = panel.document.querySelector('#setup-bootstrap')
    assert.ok(bootBtn, 'Must show one-click bootstrap button when canBootstrap=true')
    assert.match(bootBtn.textContent, /一键初始化并连接/)
    await bootBtn.onclick()
    await flush(50)
    assert.equal(bootCalled, 1)
    assert.equal(panel.document.querySelector('#board').hidden, false)
    assert.equal(panel.document.querySelector('#task-location-path').textContent, '~/work/WorkboardVault/tasks')

    // 2. Pending reconciliation (`unknown_receipt`) dispatch box stays visible
    const dispBox = panel.document.querySelector('.dispatch-box')
    assert.equal(dispBox.hidden, false)
    assert.match(dispBox.textContent, /送达未知·待核对/)

    // 3. Rolled-back warning receipt stays visible and NEVER auto-hides
    panel.document.querySelector('.btn-closeout').onclick()
    await flush(20)
    await panel.document.querySelector('#close-submit').onclick()
    await flush(200)
    const cardRec = panel.document.querySelector('.card-receipt')
    assert.equal(cardRec.hidden, false, 'Rolled-back warning receipt must NEVER auto-hide')
    assert.match(cardRec.textContent, /自动安全回退/)
    assert.equal(panel.document.querySelector('.dispatch-box').hidden, false, 'Pending-reconciliation box must NEVER auto-hide')
  } finally {
    if (panel) panel.cleanup()
  }

  // 4. Legacy upgrade compatibility: existing pair.json + existing vault stays untouched and skips sample creation
  await withTempHome(async (tmpHome) => {
    const existingBackend = path.join(tmpHome, 'existing-user-backend')
    fs.cpSync(path.join(REPO_ROOT, 'local-board-backend'), existingBackend, { recursive: true })
    const existingVault = path.join(tmpHome, 'work', 'WorkboardVault')
    fs.mkdirSync(path.join(existingVault, 'tasks'), { recursive: true })
    const oldContent = '# 示例乙\n\n## 待办\n\n- [ ] 老版本既有任务\n  - 当前处理人：本人\n'
    const oldFile = path.join(existingVault, 'tasks', 'demo-b.md')
    fs.writeFileSync(oldFile, oldContent, 'utf8')

    const pairDir = path.join(tmpHome, '.workboard-live')
    fs.mkdirSync(pairDir, { mode: 0o700 })
    const realNode = fs.realpathSync(process.execPath)
    const oldPair = { boardDir: existingBackend, nodeBin: realNode, nodeHash: sha256File(realNode) }
    fs.writeFileSync(path.join(pairDir, 'pair.json'), JSON.stringify(oldPair), { mode: 0o600 })

    const port = await getFreePort()
    let pid = null
    try {
      const boot = await bootstrapAndStartLocalBackend({
        port,
        home: tmpHome,
        platform: 'darwin',
        pluginRootDir: REPO_ROOT
      })
      assert.equal(boot.ok, true)
      assert.equal(boot.mode, 'started_existing_pair')
      assert.equal(boot.started, true)
      assert.equal(boot.sampleCreated, false)
      pid = verifyPinnedBoardIdentity({ port })
      assert.deepEqual(readPair(tmpHome), oldPair)
      assert.equal(fs.readFileSync(oldFile, 'utf8'), oldContent)
      assert.equal(fs.existsSync(path.join(existingVault, 'tasks', 'demo-a.md')), false)
    } finally {
      stopPid(pid)
    }
  })
})

test('R2 Fix 3 (P2-3): Heterogeneous process occupying port on unpaired fresh HOME is rejected BEFORE any disk write (zero side effects), then succeeds once port is freed', async () => {
  await withTempHome(async (tmpHome) => {
    const port = await getFreePort()
    const rogueServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' })
      res.end('rogue service')
    })
    await new Promise((resolve) => rogueServer.listen(port, '127.0.0.1', resolve))

    let execCalled = 0
    let spawnCalled = 0
    try {
      const rejected = await bootstrapAndStartLocalBackend({
        port,
        home: tmpHome,
        platform: 'darwin',
        pluginRootDir: REPO_ROOT,
        execFileFn: async () => {
          execCalled++
          throw new Error('must never invoke pair.mjs when port is already occupied')
        },
        spawnFn: () => {
          spawnCalled++
          throw new Error('must never spawn server when port is already occupied')
        }
      })
      assert.equal(rejected.ok, false)
      assert.equal(rejected.reason, 'port_occupied_other')
      assert.equal(execCalled, 0)
      assert.equal(spawnCalled, 0)

      // Strict ZERO filesystem side-effect verification!
      assert.equal(fs.existsSync(path.join(tmpHome, '.workboard-live')), false, 'Must NOT create ~/.workboard-live')
      assert.equal(fs.existsSync(path.join(tmpHome, '.workboard-live', 'backend')), false, 'Must NOT stage backend')
      assert.equal(fs.existsSync(path.join(tmpHome, '.workboard-live', 'pair.json')), false, 'Must NOT create pair.json')
      assert.equal(fs.existsSync(path.join(tmpHome, '.workboard-live', 'first-run.json')), false, 'Must NOT create first-run.json')
      assert.equal(fs.existsSync(path.join(tmpHome, 'work', 'WorkboardVault', 'tasks', 'demo-a.md')), false, 'Must NOT create sample task')
    } finally {
      await new Promise((resolve) => rogueServer.close(resolve))
    }

    // Adjacent positive case: once heterogeneous process stops, retrying bootstrap succeeds cleanly!
    let startedPid = null
    try {
      const okRes = await bootstrapAndStartLocalBackend({
        port,
        home: tmpHome,
        platform: 'darwin',
        pluginRootDir: REPO_ROOT
      })
      assert.equal(okRes.ok, true)
      assert.equal(okRes.sampleCreated, true)
      startedPid = verifyPinnedBoardIdentity({ port })
      assert.ok(startedPid > 0)
      assert.equal(fs.existsSync(path.join(tmpHome, '.workboard-live', 'pair.json')), true)
      assert.equal(fs.existsSync(path.join(tmpHome, 'work', 'WorkboardVault', 'tasks', 'demo-a.md')), true)
    } finally {
      stopPid(startedPid)
    }
  })
})

test('R2 Fix 4 (P2-4) & Fix 5 (P3-5): Mark-done receipt keeps full visible duration even after slow refresh, and Esc/collapse NEVER hides failed/err/warning receipts', async () => {
  const flush = (ms = 35) => new Promise((r) => setTimeout(r, ms))
  const dismissCalls = []
  let taskDone = false
  const makeBoard = () => ({
    snapshotRev: taskDone ? 'rev_done_2' : 'rev_open_1',
    mode: 'bridge',
    identityMode: 'node',
    writeCapabilities: {
      supportedFields: ['setDone', 'appendProgress', 'setWaitingFor', 'setNextAfterCondition', 'setOwner', 'setActionState', 'closeoutBackfill'],
      supportsControlledUpdate: true,
      supportsCloseoutBackfill: true,
      supportsTaskCreate: true,
      supportsRollback: true,
      supportsUndo: true
    },
    macHomeCapabilities: { supported: true, supportsReadback: true, forbidsSilentFallback: true },
    macHomeTarget: { available: false, botName: 'mac 助手' },
    taskLocation: {
      displayPath: '~/work/WorkboardVault/tasks',
      vaultName: 'WorkboardVault',
      remindersListName: 'Workboard Tasks',
      files: [{ file: 'demo-a.md', project: '示例甲', exists: true }],
      canOpenDir: true
    },
    remindersStatus: { state: 'ok', label: '已同步', authStatus: 3, canRequestNativeAuth: false, listName: 'Workboard Tasks', openCount: 0, totalCount: 0 },
    // Simulate expired backend activeReceipts after slow refresh (> autoDismissMs)
    activeReceipts: [],
    recentWriteOps: taskDone
      ? [{ opId: 'op_slow_done_1', receiptKey: 'rcpt_slow_1', taskTitle: '慢刷新与错误保护验证任务', project: '示例甲', isMarkDone: true, writeConfirmed: true, status: 'succeeded', partialFailed: false, canUndo: true, undone: false, rolledBack: false, receiptDismissed: false, message: '已完成' }]
      : [],
    rows: [
      {
        taskKey: taskDone ? 't_slow_2' : 't_slow_1',
        receiptKey: 'rcpt_slow_1',
        done: taskDone,
        completedToday: taskDone,
        doneGroup: taskDone ? 'today' : '',
        latestCloseout: null,
        title: '慢刷新与错误保护验证任务',
        project: '示例甲',
        file: 'demo-a.md',
        lineNumber: 5,
        updatedAt: '2026-12-31 16:00',
        owner: 'me',
        who: '本人',
        ownerRaw: '本人',
        due: '无截止日',
        dueDate: '',
        scheduledDate: '',
        doneDate: taskDone ? '2026-12-31' : '',
        bucket: 'none',
        blocked: false,
        blockedReason: '',
        held: false,
        holdReasons: [],
        decision: false,
        decisionReasons: [],
        state: taskDone ? '已完成' : '进行中',
        actionState: 'active',
        stageNote: '',
        waiting: '',
        next: '',
        explicitWaitingFor: '',
        explicitNextAfterCondition: '',
        nextStep: '',
        latestProgress: '',
        progressEvidence: [],
        dedupState: '',
        reminderDates: null,
        conflicts: [],
        dispatchDetail: null,
        macDispatch: null,
        group: '',
        canEdit: true,
        canEditProgressAndOwner: true,
        canCloseoutBackfill: true,
        supportedWriteFields: ['setDone', 'appendProgress', 'closeoutBackfill'],
        reminderLinkState: 'none',
        session: null,
        candidateCount: 0
      }
    ],
    options: [],
    stale: false,
    at: '2026-12-31T08:00:00.000Z'
  })

  let slowNextBoardReadMs = 0
  let failUndo = true
  let panel = null
  try {
    panel = createInteractivePanelHarness(async (name, input) => {
      if (name === 'health.capabilities') return { ok: true, version: '0.3.12' }
      if (name === 'board.read') {
        if (slowNextBoardReadMs > 0) {
          const wait = slowNextBoardReadMs
          slowNextBoardReadMs = 0
          await flush(wait)
        }
        return makeBoard()
      }
      if (name === 'task.update.preview') {
        return {
          ok: true,
          confirmToken: 'tcfm_slow_1',
          idempotencyKey: 'tidem_slow_1',
          taskTitle: '慢刷新与错误保护验证任务',
          changes: [{ field: '完成状态', before: '未完成', after: '已完成' }],
          reminderPlan: '仅写任务页'
        }
      }
      if (name === 'task.update.apply') {
        taskDone = true
        // Deliberately omit `board` to exercise slow refresh(true) path where refresh (360ms) > autoDismissMs (260ms)!
        return {
          ok: true,
          statusCode: 200,
          opId: 'op_slow_done_1',
          receiptKey: 'rcpt_slow_1',
          isMarkDone: true,
          writeConfirmed: true,
          autoDismissAt: new Date(Date.now() + 260).toISOString(),
          autoDismissMs: 260,
          partialFailed: false,
          canUndo: true,
          canRollback: false,
          message: '已完成并回读确认'
        }
      }
      if (name === 'task.update.undo') {
        if (failUndo) {
          return {
            ok: false,
            statusCode: 500,
            code: 'TRANSIENT_ERR',
            canUndo: true,
            error: '模拟撤销失败（不可因 Esc 或收起误隐藏）'
          }
        }
        taskDone = false
        return { ok: true, opId: 'op_slow_done_1', canUndo: false, message: '已撤销' }
      }
      if (name === 'ops.receipt.dismiss') {
        dismissCalls.push(input)
        return { ok: true, opId: input.opId, receiptDismissed: true }
      }
      return { ok: true }
    })

    await flush(50)

    // --- Test R2 Fix 4: Slow refresh (360ms) > autoDismissMs (260ms) MUST NOT eat the visible window! ---
    slowNextBoardReadMs = 360
    panel.document.querySelector('.btn-closeout').onclick()
    await flush(20)
    panel.document.querySelector('#close-submit').onclick()
    await flush(420)
    // Right after slow refresh finishes (360ms elapsed > 260ms!), receipt MUST BE VISIBLE!
    const recBar = panel.document.querySelector('#recovery-bar')
    assert.equal(recBar.hidden, false, 'Receipt MUST become visible after slow refresh instead of expiring during refresh')

    // At +130ms AFTER becoming visible (~half of 260ms), receipt MUST STILL be visible!
    await flush(100)
    assert.equal(recBar.hidden, false, 'Receipt must keep its full visible countdown from actual visibility')

    // --- Test R2 Fix 5: Failed undo (tone=err, partialFailed=false) in #recovery-bar MUST NOT have 收起 and Esc MUST NOT hide it! ---
    const undoBtn = recBar.querySelectorAll('button').find((b) => b.textContent === '安全撤销')
    assert.ok(undoBtn)
    await undoBtn.onclick()
    await flush(40)
    assert.equal(recBar.hidden, false)
    assert.match(recBar.textContent, /操作失败 · 待处理/)
    assert.match(recBar.textContent, /模拟撤销失败/)
    assert.equal(
      recBar.querySelectorAll('button').some((b) => b.textContent === '收起'),
      false,
      'Failed error receipt MUST NOT render a dismiss button'
    )

    // Pressing Escape while focused inside the failed receipt MUST NOT hide it or call ops.receipt.dismiss!
    const retryUndoBtn = recBar.querySelectorAll('button').find((b) => b.textContent === '安全撤销')
    assert.ok(retryUndoBtn)
    retryUndoBtn.focus()
    panel.dispatchKeydown('Escape')
    await flush(320) // Wait well past 260ms too!
    assert.equal(recBar.hidden, false, 'Escape MUST NOT hide a failed (tone=err) receipt in #recovery-bar')
    assert.equal(dismissCalls.length, 0, 'Must NEVER call ops.receipt.dismiss on a failed receipt')

    // Adjacent positive case: verify auto-collapse still fires cleanly after visible window when NOT failed
    failUndo = false
    await retryUndoBtn.onclick()
    await flush(40)
    // Task reopened cleanly; mark done again without error and verify full visible duration -> auto-collapse!
    slowNextBoardReadMs = 360
    panel.document.querySelector('.btn-closeout').onclick()
    await flush(20)
    panel.document.querySelector('#close-submit').onclick()
    await flush(410)
    assert.equal(recBar.hidden, false, 'Second mark-done visible right after slow refresh')
    await flush(100)
    assert.equal(recBar.hidden, false, 'Still visible halfway through visible window')
    await flush(240)
    assert.equal(recBar.hidden, true, 'Auto-collapsed cleanly after full visible window elapsed')
    assert.equal(dismissCalls.length, 1)
    assert.equal(dismissCalls[0].reason, 'auto')
  } finally {
    if (panel) panel.cleanup()
  }
})
