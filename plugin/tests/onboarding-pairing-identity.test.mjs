import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

import { createWorkerRuntime } from '../../worker.mjs'
import {
  PINNED_SERVER_HASH,
  SHORT_SERVER_HASH,
  matchPinnedNodeCommand,
  readLoopbackBoard,
  readPair,
  verifyPinnedBoardIdentity
} from '../../lib/board-bridge.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, '../..'))
const BACKEND_ROOT = path.join(REPO_ROOT, 'local-board-backend')
const PANEL_HTML_PATH = path.join(REPO_ROOT, 'panel', 'index.html')

function sha256File(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex')
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      srv.close(() => resolve(port))
    })
    srv.on('error', reject)
  })
}

function assertStrictJsonValue(value, label = '$') {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return
  if (typeof value === 'number') {
    assert.equal(Number.isFinite(value), true, `Non-finite number at ${label}`)
    return
  }
  if (Array.isArray(value)) {
    value.forEach((v, i) => assertStrictJsonValue(v, `${label}[${i}]`))
    return
  }
  assert.equal(typeof value, 'object', `Non-JSON primitive ${typeof value} at ${label}`)
  for (const [k, v] of Object.entries(value)) {
    assert.notEqual(v, undefined, `Real Orca IPC rejects undefined value at ${label}.${k}`)
    assertStrictJsonValue(v, `${label}.${k}`)
  }
}

function assertNoHostPathLeak(payload, forbiddenSubstrings) {
  const serialized = JSON.stringify(payload)
  for (const sub of forbiddenSubstrings) {
    assert.equal(serialized.includes(sub), false, `Sanitized payload must NEVER leak host path substring: ${sub}`)
  }
}

async function spawnBackend({
  nodeBin = process.execPath,
  args = ['src/server.mjs'],
  cwd,
  home,
  port,
  vaultDir,
  extraEnv = {}
}) {
  const child = spawn(nodeBin, args, {
    cwd,
    env: {
      ...process.env,
      HOME: home,
      BOARD_PORT: String(port),
      BOARD_VAULT_DIR: vaultDir,
      BOARD_PIPELINE_MIRROR_DIR: path.join(home, 'NoMirror'),
      PROJECT_MEMORY_STATE_DIR: path.join(home, 'NoMem'),
      ...extraEnv
    },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  let logs = ''
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Backend start timeout. logs=${logs}`)), 8000)
    const onData = (chunk) => {
      logs += String(chunk)
      if (logs.includes('listening on http://127.0.0.1:')) {
        clearTimeout(timer)
        resolve()
      }
    }
    child.stdout.on('data', onData)
    child.stderr.on('data', onData)
    child.once('exit', (code) => {
      clearTimeout(timer)
      reject(new Error(`Backend exited prematurely with code ${code}. logs=${logs}`))
    })
  })
  return {
    child,
    pid: child.pid,
    stop: async () => {
      if (child.exitCode !== null) return
      const exited = new Promise((resolve) => child.once('exit', resolve))
      child.kill('SIGTERM')
      await exited
    }
  }
}

function withTempHome(fn) {
  const tmpHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wb-onboard-')))
  const prevHome = process.env.HOME
  process.env.HOME = tmpHome
  return Promise.resolve()
    .then(() => fn(tmpHome))
    .finally(() => {
      if (prevHome === undefined) delete process.env.HOME
      else process.env.HOME = prevHome
      fs.rmSync(tmpHome, { recursive: true, force: true })
    })
}

test('matchPinnedNodeCommand accepts clean realpath/relative/symlink node invocations and blocks all flag/script smuggling', () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wb-cmd-')))
  const boardDir = path.join(tmp, 'my board dir')
  const entry = path.join(boardDir, 'src', 'server.mjs')
  const pinnedNode = fs.realpathSync(process.execPath)
  const symlinkNode = path.join(tmp, 'link-node', 'bin', 'node')
  const symlinkBoard = path.join(tmp, 'board-link')

  fs.mkdirSync(path.dirname(entry), { recursive: true })
  fs.writeFileSync(entry, '// entry\n')
  fs.mkdirSync(path.dirname(symlinkNode), { recursive: true })
  fs.symlinkSync(pinnedNode, symlinkNode)
  fs.symlinkSync(boardDir, symlinkBoard)

  try {
    // Valid clean invocations
    assert.equal(matchPinnedNodeCommand(`${pinnedNode} ${entry}`, { pinnedNode, boardDir, entry }), true)
    assert.equal(matchPinnedNodeCommand('node src/server.mjs', { pinnedNode, boardDir, entry }), true)
    assert.equal(matchPinnedNodeCommand('node ./src/server.mjs', { pinnedNode, boardDir, entry }), true)
    assert.equal(matchPinnedNodeCommand(`${symlinkNode} src/server.mjs`, { pinnedNode, boardDir, entry }), true)
    assert.equal(matchPinnedNodeCommand(`${symlinkNode} ${entry}`, { pinnedNode, boardDir, entry }), true)
    assert.equal(
      matchPinnedNodeCommand(`${symlinkNode} ${path.join(symlinkBoard, 'src/server.mjs')}`, { pinnedNode, boardDir, entry }),
      true
    )

    // Adversarial flag injection & wrong script smuggling MUST ALL be rejected!
    for (const bad of [
      `node --import evil.mjs src/server.mjs`,
      `node -r evil.cjs src/server.mjs`,
      `node -e "console.log(1)"`,
      `node --inspect=0.0.0.0:9229 src/server.mjs`,
      `${pinnedNode} --loader ./hook.mjs ${entry}`,
      `${pinnedNode} ${entry} --extra-arg`,
      `node src/server.mjs --extra`,
      `node src/other.mjs`,
      `/usr/bin/python3 src/server.mjs`,
      ''
    ]) {
      assert.equal(matchPinnedNodeCommand(bad, { pinnedNode, boardDir, entry }), false, `Must reject command: ${bad}`)
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('Clean Git install path end-to-end (real lsof/ps/socket + default Node mode): unpaired -> --init-sample -> stopped -> start -> 「本人」 task + write/undo -> stop -> recovery', async () => {
  await withTempHome(async (tmpHome) => {
    const backendCopy = path.join(tmpHome, 'persistent-backend')
    fs.cpSync(BACKEND_ROOT, backendCopy, { recursive: true })
    const vaultDir = path.join(tmpHome, 'WorkboardVault')
    const port = await getFreePort()

    const rt = createWorkerRuntime({
      bridgeOptions: { port } // REAL default verifyPinnedBoardIdentity + verifyPinnedSocket + default expectedIdentityMode!
    })

    // 1. Clean Git install: no pair.json yet -> structured pair_missing diagnostic, ZERO host path leak
    const rUnpaired = await rt.handlers['board.read'](null)
    assertStrictJsonValue(rUnpaired, 'board.read(unpaired)')
    assert.equal(rUnpaired.error, 'identity')
    assert.equal(rUnpaired.diagnostic.reason, 'pair_missing')
    assert.equal(rUnpaired.diagnostic.pairValid, false)
    assert.equal(rUnpaired.diagnostic.fingerprintValid, false)
    assert.equal(rUnpaired.diagnostic.serviceReachable, false)
    assert.equal(rUnpaired.diagnostic.serverHashShort, SHORT_SERVER_HASH)
    assertNoHostPathLeak(rUnpaired, [tmpHome, backendCopy])

    // 2. Shortest executable pairing + sample initialization (`node pair.mjs --init-sample`)
    execFileSync(process.execPath, [path.join(backendCopy, 'pair.mjs'), '--init-sample'], {
      cwd: backendCopy,
      env: { ...process.env, HOME: tmpHome, BOARD_VAULT_DIR: vaultDir }
    })

    // Before starting server -> structured service_not_running (pairValid=true, fingerprintValid=true!)
    const rStopped = await rt.handlers['board.read']({ force: true })
    assertStrictJsonValue(rStopped, 'board.read(stopped)')
    assert.equal(rStopped.error, 'identity')
    assert.equal(rStopped.diagnostic.reason, 'service_not_running')
    assert.equal(rStopped.diagnostic.pairValid, true)
    assert.equal(rStopped.diagnostic.fingerprintValid, true)
    assert.equal(rStopped.diagnostic.serviceReachable, false)
    assertNoHostPathLeak(rStopped, [tmpHome, backendCopy])

    // 3. Start backend via symlinked bin/node + relative `src/server.mjs` in default Node mode (NO BOARD_APP_LAUNCHED!)
    const symNode = path.join(tmpHome, 'my-node-symlink', 'bin', 'node')
    fs.mkdirSync(path.dirname(symNode), { recursive: true })
    fs.symlinkSync(process.execPath, symNode)

    let proc = await spawnBackend({
      nodeBin: symNode,
      args: ['src/server.mjs'],
      cwd: backendCopy,
      home: tmpHome,
      port,
      vaultDir
    })
    try {
      const board = await rt.handlers['board.read']({ force: true })
      assertStrictJsonValue(board, 'board.read(node-mode)')
      assert.equal(board.error, undefined)
      assert.equal(board.identityMode, 'node')
      const myTask = board.rows.find((r) => r.title === '【示例任务】验证本地看板：体验新建、编辑与标记完成')
      assert.ok(myTask, 'First-time user must see initialized starter task immediately')
      assert.equal(myTask.owner, 'me')
      assert.equal(myTask.who, '本人')
      assert.equal(myTask.waiting, '体验点击「新建任务」或直接修改本条内容')
      assert.equal(myTask.next, '试试「更新任务」和「完成…」（完成后可在 10 秒内或「操作历史」撤销）')
      assertNoHostPathLeak(board, [tmpHome, backendCopy, vaultDir])

      // Verify write + undo ALSO work in default Node mode via real postLoopbackBoardAction!
      const prevDone = await rt.handlers['task.update.preview']({
        taskKey: myTask.taskKey,
        snapshotRev: board.snapshotRev,
        patch: { setDone: true }
      })
      assert.equal(prevDone.ok, true)
      const applied = await rt.handlers['task.update.apply']({
        confirmToken: prevDone.confirmToken,
        confirmed: true,
        idempotencyKey: prevDone.idempotencyKey
      })
      assert.equal(applied.ok, true)
      const undone = await rt.handlers['task.update.undo']({ opId: applied.opId })
      assert.equal(undone.ok, true)
    } finally {
      await proc.stop()
    }

    // 4. Downtime / stop detection -> service_not_running again
    const rDown = await rt.handlers['board.read']({ force: true })
    assert.equal(rDown.error, 'identity')
    assert.equal(rDown.diagnostic.reason, 'service_not_running')
    assert.equal(rDown.diagnostic.pairValid, true)
    assert.equal(rDown.diagnostic.fingerprintValid, true)

    // 5. Restart backend without re-pairing -> seamless recovery!
    proc = await spawnBackend({
      nodeBin: process.execPath,
      args: [path.join(backendCopy, 'src', 'server.mjs')],
      cwd: backendCopy,
      home: tmpHome,
      port,
      vaultDir
    })
    try {
      const recovered = await rt.handlers['board.read']({ force: true })
      assert.equal(recovered.error, undefined)
      assert.equal(recovered.rows.some((r) => r.title === '【示例任务】验证本地看板：体验新建、编辑与标记完成' && r.owner === 'me'), true)
    } finally {
      await proc.stop()
    }
  })
})

test('Upgrade compatibility & old config preservation: legacy v0.3.7-v0.3.9 pair.json works in both app & node modes and existing vault is never overwritten', async () => {
  await withTempHome(async (tmpHome) => {
    const backendCopy = path.join(tmpHome, 'existing-backend')
    fs.cpSync(BACKEND_ROOT, backendCopy, { recursive: true })
    const vaultDir = path.join(tmpHome, 'ExistingUserVault')
    fs.mkdirSync(path.join(vaultDir, 'tasks'), { recursive: true })
    const existingMd = '# 示例乙\n\n## 待办\n\n- [ ] 老用户既有本人任务\n  - 当前处理人：本人\n  - 在等什么：保留旧配置验证\n'
    const existingFile = path.join(vaultDir, 'tasks', 'demo-b.md')
    fs.writeFileSync(existingFile, existingMd, 'utf8')

    // Pre-create exact legacy v0.3.7-v0.3.9 pair.json (3 keys, 0700/0600)
    const pairDir = path.join(tmpHome, '.workboard-live')
    fs.mkdirSync(pairDir, { mode: 0o700 })
    const realNode = fs.realpathSync(process.execPath)
    fs.writeFileSync(
      path.join(pairDir, 'pair.json'),
      JSON.stringify({ boardDir: backendCopy, nodeBin: realNode, nodeHash: sha256File(realNode) }),
      { mode: 0o600 }
    )
    assert.deepEqual(readPair(), { boardDir: backendCopy, nodeBin: realNode, nodeHash: sha256File(realNode) })

    // Running --init-sample against existing vault MUST preserve existing file untouched
    execFileSync(process.execPath, [path.join(backendCopy, 'pair.mjs'), '--init-sample'], {
      cwd: backendCopy,
      env: { ...process.env, HOME: tmpHome, BOARD_VAULT_DIR: vaultDir }
    })
    assert.equal(fs.readFileSync(existingFile, 'utf8'), existingMd)
    assert.equal(fs.existsSync(path.join(vaultDir, 'tasks', 'demo-a.md')), false)

    // Works seamlessly in legacy App identity mode (`BOARD_APP_LAUNCHED=1`) without re-pairing
    const port = await getFreePort()
    const procApp = await spawnBackend({
      cwd: backendCopy,
      home: tmpHome,
      port,
      vaultDir,
      extraEnv: { BOARD_APP_LAUNCHED: '1' }
    })
    try {
      const rt = createWorkerRuntime({ bridgeOptions: { port } })
      const boardApp = await rt.handlers['board.read']({ force: true })
      assert.equal(boardApp.identityMode, 'app')
      assert.equal(boardApp.rows.some((r) => r.title === '老用户既有本人任务' && r.owner === 'me'), true)
    } finally {
      await procApp.stop()
    }
  })
})

test('Wrong identity & security fail-closed matrix: tampered server, missing dir, unsafe pair, rogue port occupant, wrong dir, injected node flag, spoofed health, and vault_missing live recovery', async () => {
  await withTempHome(async (tmpHome) => {
    const backendA = path.join(tmpHome, 'backend-a')
    const backendB = path.join(tmpHome, 'backend-b')
    fs.cpSync(BACKEND_ROOT, backendA, { recursive: true })
    fs.cpSync(BACKEND_ROOT, backendB, { recursive: true })
    const vaultDir = path.join(tmpHome, 'Vault')
    const port = await getFreePort()

    const rt = createWorkerRuntime({ bridgeOptions: { port } })
    const pairFile = path.join(tmpHome, '.workboard-live', 'pair.json')

    // Pair backendA
    execFileSync(process.execPath, [path.join(backendA, 'pair.mjs')], {
      cwd: backendA,
      env: { ...process.env, HOME: tmpHome, BOARD_VAULT_DIR: vaultDir }
    })

    // Case 1: Unsafe pair.json permission (0644) -> pair_unsafe_permissions
    fs.chmodSync(pairFile, 0o644)
    const rPerm = await rt.handlers['board.read']({ force: true })
    assert.equal(rPerm.error, 'identity')
    assert.equal(rPerm.diagnostic.reason, 'pair_unsafe_permissions')
    assert.equal(rPerm.diagnostic.pairValid, false)
    fs.chmodSync(pairFile, 0o600)

    // Case 2: Corrupted pair.json -> pair_invalid
    const savedPairJson = fs.readFileSync(pairFile, 'utf8')
    fs.writeFileSync(pairFile, '{not-json', { mode: 0o600 })
    const rInvalid = await rt.handlers['board.read']({ force: true })
    assert.equal(rInvalid.diagnostic.reason, 'pair_invalid')
    fs.writeFileSync(pairFile, savedPairJson, { mode: 0o600 })

    // Case 3: Tampered server.mjs -> server_hash_mismatch (even when server is stopped!)
    const serverAPath = path.join(backendA, 'src', 'server.mjs')
    const origServerA = fs.readFileSync(serverAPath, 'utf8')
    fs.writeFileSync(serverAPath, origServerA + '\n// tampered\n', 'utf8')
    const rTamper = await rt.handlers['board.read']({ force: true })
    assert.equal(rTamper.error, 'identity')
    assert.equal(rTamper.diagnostic.reason, 'server_hash_mismatch')
    assert.equal(rTamper.diagnostic.pairValid, true)
    assert.equal(rTamper.diagnostic.fingerprintValid, false)
    fs.writeFileSync(serverAPath, origServerA, 'utf8')

    // Case 4: Wrong backend directory (backendB) running on port while pair.json binds backendA -> wrong_backend_dir
    const procB = await spawnBackend({
      cwd: backendB,
      home: tmpHome,
      port,
      vaultDir
    })
    try {
      const rWrongDir = await rt.handlers['board.read']({ force: true })
      assert.equal(rWrongDir.error, 'identity')
      assert.equal(rWrongDir.diagnostic.reason, 'wrong_backend_dir')
      assert.equal(rWrongDir.diagnostic.fingerprintValid, true)
      assert.equal(rWrongDir.diagnostic.serviceReachable, false)
    } finally {
      await procB.stop()
    }

    // Case 5: Rogue node -e listener in backendA cwd impersonating /api/health -> wrong_process_command!
    const rogue = spawn(
      process.execPath,
      [
        '-e',
        `const http = require('http');
         const s = http.createServer((req, res) => {
           res.writeHead(200, {'Content-Type':'application/json'});
           res.end(JSON.stringify({ok:true,pid:process.pid,appName:'个人工作看板',identityMode:'node',bind:'127.0.0.1:${port}'}));
         });
         s.listen(${port}, '127.0.0.1', () => console.log('ROGUE_READY'));`
      ],
      { cwd: backendA, stdio: ['ignore', 'pipe', 'pipe'] }
    )
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('rogue timeout')), 5000)
      rogue.stdout.on('data', (d) => {
        if (String(d).includes('ROGUE_READY')) {
          clearTimeout(t)
          resolve()
        }
      })
    })
    try {
      const rRogue = await rt.handlers['board.read']({ force: true })
      assert.equal(rRogue.error, 'identity')
      assert.equal(rRogue.diagnostic.reason, 'wrong_process_command')
      assertNoHostPathLeak(rRogue, [tmpHome, backendA])
    } finally {
      const ex = new Promise((r) => rogue.once('exit', r))
      rogue.kill('SIGTERM')
      await ex
    }

    // Case 5b: Non-loopback (0.0.0.0) listener on port -> port_occupied_other (strict loopback enforcement!)
    const nonLoopbackSrv = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
    })
    await new Promise((r) => nonLoopbackSrv.listen(port, '0.0.0.0', r))
    try {
      const rNonLoop = await rt.handlers['board.read']({ force: true })
      assert.equal(rNonLoop.error, 'identity')
      assert.equal(rNonLoop.diagnostic.reason, 'port_occupied_other')
      assertNoHostPathLeak(rNonLoop, [tmpHome, backendA])
    } finally {
      await new Promise((r) => nonLoopbackSrv.close(r))
    }

    // Case 5c: Tampered nodeHash in pair.json -> node_mismatch (even while server stopped)
    const parsedPair = JSON.parse(savedPairJson)
    fs.writeFileSync(pairFile, JSON.stringify({ ...parsedPair, nodeHash: 'f'.repeat(64) }), { mode: 0o600 })
    const rNodeHash = await rt.handlers['board.read']({ force: true })
    assert.equal(rNodeHash.error, 'identity')
    assert.equal(rNodeHash.diagnostic.reason, 'node_mismatch')
    assert.equal(rNodeHash.diagnostic.pairValid, true)
    assert.equal(rNodeHash.diagnostic.fingerprintValid, false)
    fs.writeFileSync(pairFile, savedPairJson, { mode: 0o600 })

    // Case 5d: Different Node executable listening on port (when /usr/local/bin/node differs from process.execPath) -> wrong_node_process
    if (
      process.platform === 'darwin' &&
      fs.existsSync('/usr/local/bin/node') &&
      fs.realpathSync('/usr/local/bin/node') !== fs.realpathSync(process.execPath)
    ) {
      const procAltNode = await spawnBackend({
        nodeBin: '/usr/local/bin/node',
        args: ['src/server.mjs'],
        cwd: backendA,
        home: tmpHome,
        port,
        vaultDir
      })
      try {
        const rWrongNode = await rt.handlers['board.read']({ force: true })
        assert.equal(rWrongNode.error, 'identity')
        assert.equal(rWrongNode.diagnostic.reason, 'wrong_node_process')
        assertNoHostPathLeak(rWrongNode, [tmpHome, backendA])
      } finally {
        await procAltNode.stop()
      }
    }

    // Case 6: Spoofed /api/health identityMode rejected by readLoopbackBoard
    const spoofSrv = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, pid: process.pid, appName: '个人工作看板', identityMode: 'spoofed', bind: `127.0.0.1:${spoofPort}` }))
    })
    await new Promise((r) => spoofSrv.listen(0, '127.0.0.1', r))
    const spoofPort = spoofSrv.address().port
    try {
      const rSpoof = await readLoopbackBoard(AbortSignal.timeout(3000), {
        port: spoofPort,
        verifyIdentityFn: () => process.pid,
        verifySocketFn: () => {}
      })
      assert.equal(rSpoof.error, 'identity')
      assert.equal(rSpoof.diagnostic.reason, 'health_identity_mismatch')
    } finally {
      await new Promise((r) => spoofSrv.close(r))
    }

    // Case 7: Missing vault (`vault_missing`) -> live recovery via `pair.mjs --init-sample` WITHOUT restarting backend!
    const missingVault = path.join(tmpHome, 'MissingVault')
    const procA = await spawnBackend({
      cwd: backendA,
      home: tmpHome,
      port,
      vaultDir: missingVault
    })
    try {
      assert.equal(verifyPinnedBoardIdentity({ port }), procA.pid)
      const rMissingVault = await rt.handlers['board.read']({ force: true })
      assertStrictJsonValue(rMissingVault, 'board.read(vault_missing)')
      assert.equal(rMissingVault.error, 'source')
      assert.equal(rMissingVault.diagnostic.reason, 'vault_missing')
      assert.equal(rMissingVault.diagnostic.pairValid, true)
      assert.equal(rMissingVault.diagnostic.fingerprintValid, true)
      assert.equal(rMissingVault.diagnostic.serviceReachable, true)
      assertNoHostPathLeak(rMissingVault, [tmpHome, backendA, missingVault])

      // Explicit expectedIdentityMode='app' still enforces strict mode when requested
      const rForceApp = await readLoopbackBoard(AbortSignal.timeout(3000), {
        port,
        expectedIdentityMode: 'app'
      })
      assert.equal(rForceApp.error, 'identity')
      assert.equal(rForceApp.diagnostic.reason, 'health_identity_mismatch')

      // Initialize sample vault in-place and retry -> immediate recovery!
      execFileSync(process.execPath, [path.join(backendA, 'pair.mjs'), '--init-sample'], {
        cwd: backendA,
        env: { ...process.env, HOME: tmpHome, BOARD_VAULT_DIR: missingVault }
      })
      const rRecovered = await rt.handlers['board.read']({ force: true })
      assert.equal(rRecovered.error, undefined)
      assert.equal(rRecovered.rows.some((r) => r.title === '【示例任务】验证本地看板：体验新建、编辑与标记完成' && r.owner === 'me'), true)
    } finally {
      await procA.stop()
    }

    // Case 8: Deleted paired backend directory -> pair_target_missing
    fs.rmSync(backendA, { recursive: true, force: true })
    const rGone = await rt.handlers['board.read']({ force: true })
    assert.equal(rGone.error, 'identity')
    assert.equal(rGone.diagnostic.reason, 'pair_target_missing')
  })
})

function createMinimalPanelDom() {
  class FakeClassList {
    constructor(el) { this.el = el; this.set = new Set() }
    add(...cls) { cls.forEach((c) => c && this.set.add(c)); this._sync() }
    remove(...cls) { cls.forEach((c) => this.set.delete(c)); this._sync() }
    toggle(c, force) {
      const next = force === undefined ? !this.set.has(c) : Boolean(force)
      if (next) this.set.add(c); else this.set.delete(c)
      this._sync()
      return next
    }
    contains(c) { return this.set.has(c) }
    _sync() { this.el._className = [...this.set].join(' ') }
    _fromString(str) {
      this.set = new Set(String(str || '').split(/\s+/).filter(Boolean))
      this.el._className = [...this.set].join(' ')
    }
  }

  class FakeEl {
    constructor(tag) {
      this.tagName = tag.toUpperCase()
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
      this.isConnected = true
      this.listeners = new Map()
    }
    get id() { return this.attrs.get('id') || '' }
    set id(v) { this.attrs.set('id', String(v)) }
    get className() { return this._className }
    set className(v) { this.classList._fromString(v) }
    get textContent() {
      if (this.children.length === 0) return this._text
      return this.children.map((c) => (typeof c === 'string' ? c : c.textContent)).join('')
    }
    set textContent(v) { this.children = []; this._text = String(v ?? '') }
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
    getAttribute(k) { return this.attrs.get(k) ?? null }
    append(...nodes) {
      for (const n of nodes) {
        if (n == null) continue
        if (typeof n === 'string') this.children.push({ textContent: n, isText: true })
        else {
          this.children.push(n)
          if (this.tagName === 'SELECT' && n.tagName === 'OPTION') this.options.push(n)
        }
      }
    }
    appendChild(n) {
      this.append(n)
      return n
    }
    removeChild(n) {
      const idx = this.children.indexOf(n)
      if (idx >= 0) this.children.splice(idx, 1)
      return n
    }
    add(opt) { this.append(opt) }
    replaceChildren(...nodes) {
      this.children = []
      this._text = ''
      if (this.tagName === 'SELECT') this.options = []
      this.append(...nodes)
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, [])
      this.listeners.get(type).push(fn)
    }
    matches() { return false }
    focus() {}
    select() {}
    setSelectionRange() {}
    cloneNode() {
      const copy = new FakeEl(this.tagName)
      copy.className = this.className
      copy.hidden = this.hidden
      copy._text = this._text
      for (const [k, v] of this.attrs.entries()) copy.attrs.set(k, v)
      copy.children = this.children.map((c) => (c.isText ? { ...c } : c.cloneNode(true)))
      return copy
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null }
    querySelectorAll(sel) {
      const out = []
      const matchOne = (el) => {
        if (el.isText) return false
        if (sel.startsWith('#')) return el.id === sel.slice(1)
        if (sel.startsWith('.')) return el.classList.contains(sel.slice(1))
        if (sel.startsWith('[')) {
          const attr = sel.slice(1, -1)
          return el.attrs.has(attr)
        }
        return el.tagName.toLowerCase() === sel.toLowerCase()
      }
      const walk = (node) => {
        for (const c of node.children || []) {
          if (!c.isText) {
            if (matchOne(c)) out.push(c)
            walk(c)
          }
        }
      }
      walk(this)
      return out
    }
  }

  const root = new FakeEl('body')
  const make = (tag, id, cls) => {
    const e = new FakeEl(tag)
    if (id) e.id = id
    if (cls) e.className = cls
    return e
  }

  const header = make('header')
  const historyBtn = make('button', 'history-btn')
  historyBtn.append(make('span', 'history-count', 'count-pill'))
  header.append(make('h1'), make('span', 'source'), historyBtn, make('button', 'reload'))
  const ws = make('select', 'workspace')
  const nav = make('nav')
  const board = make('section', 'board')
  board.hidden = true
  const overview = make('div', 'overview')
  overview.append(make('div', 'total'), nav)
  board.append(make('div', 'task-meta-bar', 'task-meta-bar'), overview, make('div', 'views'), make('strong', 'heading'), make('button', 'clear'), make('main'))

  const sheet = make('section', 'sheet')
  sheet.hidden = true
  sheet.append(make('strong', 'sheet-title'), make('button', 'sheet-close'), make('div', 'sheet-body'))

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
    activeElement: null,
    createElement: (tag) => new FakeEl(tag),
    createTextNode: (t) => ({ textContent: String(t), isText: true }),
    querySelector: (sel) => root.querySelector(sel),
    querySelectorAll: (sel) => root.querySelectorAll(sel),
    addEventListener() {},
    execCommand: () => true
  }
  function Option(text, value = '') {
    const o = new FakeEl('option')
    o.textContent = text
    o.value = value
    return o
  }
  return { document, Option, root }
}

test('Built panel/index.html renders per-cause onboarding guide, copyable shortest command, and interactive retry -> 「本人」 task', async () => {
  const html = fs.readFileSync(PANEL_HTML_PATH, 'utf8')
  const scriptMatch = html.match(/<script>([\s\S]*)<\/script>/)
  assert.ok(scriptMatch, 'Built panel/index.html must contain inline script')
  const panelScript = scriptMatch[1]

  const responses = [
    {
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
        retryable: true
      }
    },
    {
      error: 'identity',
      diagnostic: {
        reason: 'service_not_running',
        stage: 'service',
        pluginVersion: '0.3.12',
        serverHashShort: SHORT_SERVER_HASH,
        port: 4318,
        pairChecked: true,
        pairValid: true,
        fingerprintChecked: true,
        fingerprintValid: true,
        serviceReachable: false,
        retryable: true
      }
    },
    {
      error: 'identity',
      diagnostic: {
        reason: 'server_hash_mismatch',
        stage: 'fingerprint',
        pluginVersion: '0.3.12',
        serverHashShort: SHORT_SERVER_HASH,
        port: 4318,
        pairChecked: true,
        pairValid: true,
        fingerprintChecked: true,
        fingerprintValid: false,
        serviceReachable: false,
        retryable: true
      }
    },
    {
      error: 'source',
      diagnostic: {
        reason: 'vault_missing',
        stage: 'source',
        pluginVersion: '0.3.12',
        serverHashShort: SHORT_SERVER_HASH,
        port: 4318,
        pairChecked: true,
        pairValid: true,
        fingerprintChecked: true,
        fingerprintValid: true,
        serviceReachable: true,
        retryable: true
      }
    },
    {
      snapshotRev: 'rev_empty',
      mode: 'bridge',
      identityMode: 'node',
      writeCapabilities: { supportedFields: ['setDone'], supportsControlledUpdate: false, supportsCloseoutBackfill: false, supportsRollback: false, supportsUndo: true },
      macHomeCapabilities: { supported: true, supportsReadback: true, forbidsSilentFallback: true },
      macHomeTarget: { available: false, botName: 'mac 助手' },
      activeReceipts: [],
      rows: [],
      options: [],
      stale: false,
      at: '2026-12-30T08:00:00.000Z'
    },
    {
      snapshotRev: 'rev_recovered',
      mode: 'bridge',
      identityMode: 'node',
      writeCapabilities: { supportedFields: ['setDone'], supportsControlledUpdate: false, supportsCloseoutBackfill: false, supportsRollback: false, supportsUndo: true },
      macHomeCapabilities: { supported: true, supportsReadback: true, forbidsSilentFallback: true },
      macHomeTarget: { available: false, botName: 'mac 助手' },
      activeReceipts: [],
      rows: [
        {
          taskKey: 't_me_1',
          receiptKey: 'rcpt_me_1',
          done: false,
          completedToday: false,
          doneGroup: '',
          latestCloseout: null,
          title: '验证本地看板',
          project: '示例甲',
          file: 'demo-a.md',
          lineNumber: 5,
          updatedAt: '2026-12-30 16:00',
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
          state: '待推进',
          actionState: 'active',
          stageNote: '',
          waiting: '示例输入',
          next: '检查显示',
          explicitWaitingFor: '示例输入',
          explicitNextAfterCondition: '检查显示',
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
          canEditProgressAndOwner: false,
          canCloseoutBackfill: false,
          supportedWriteFields: ['setDone'],
          reminderLinkState: 'none',
          session: null,
          candidateCount: 0
        }
      ],
      options: [],
      stale: false,
      at: '2026-12-30T08:00:00.000Z'
    }
  ]

  let callIdx = 0
  const copied = []
  let blockClipboard = false
  const selectedNodes = []
  const { document, Option } = createMinimalPanelDom()
  document.execCommand = () => !blockClipboard

  const windowObj = {
    orca: {
      plugin: {
        request: async (name) => {
          if (name === 'health.capabilities') return { ok: true, version: '0.3.12' }
          if (name === 'board.read') {
            const next = responses[Math.min(callIdx++, responses.length - 1)]
            return structuredClone(next)
          }
          return { ok: true }
        }
      },
      on() {}
    },
    addEventListener() {},
    getSelection: () => ({
      selectAllChildren: (node) => {
        selectedNodes.push({ id: node?.id || '', hidden: Boolean(node?.hidden), text: node?.textContent || '' })
      }
    }),
    crypto: { getRandomValues: (arr) => crypto.randomFillSync(arr) }
  }
  const navigatorObj = {
    clipboard: {
      writeText: async (txt) => {
        if (blockClipboard) throw new Error('NotAllowedError')
        copied.push(txt)
      }
    }
  }

  const sandbox = {
    window: windowObj,
    document,
    navigator: navigatorObj,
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
    setTimeout: (fn) => {
      // Do not keep event loop open with toast timers
      return { fn }
    },
    clearTimeout() {}
  }

  vm.runInNewContext(panelScript, sandbox)
  const flush = () => new Promise((r) => setTimeout(r, 15))

  // 1. Initial load -> pair_missing onboarding guide with copyable shortest command
  await flush()
  const guide = document.querySelector('#setup-guide')
  assert.equal(guide.hidden, false)
  assert.equal(document.querySelector('#board').hidden, true)
  assert.equal(document.querySelector('#source').textContent, '待配对')
  assert.match(guide.textContent, /尚未完成本地后端配对/)
  assert.match(guide.textContent, /node pair\.mjs --init-sample && node src\/server\.mjs/)

  // Click Copy command button
  const copyBtn = guide.querySelector('.setup-copy-btn')
  assert.ok(copyBtn)
  copyBtn.onclick()
  await flush()
  assert.equal(copied.length, 1)
  assert.match(copied[0], /node pair\.mjs --init-sample && node src\/server\.mjs/)

  // 2. Retry -> service_not_running
  guide.querySelector('#setup-retry').onclick()
  await flush()
  assert.equal(document.querySelector('#source').textContent, '服务未启动')
  assert.match(guide.textContent, /配对与指纹均已通过，仅本地看板服务未运行/)
  assert.match(guide.textContent, /node src\/server\.mjs/)

  // 3. Retry -> server_hash_mismatch
  guide.querySelector('#setup-retry').onclick()
  await flush()
  assert.equal(document.querySelector('#source').textContent, '指纹不匹配')
  assert.match(guide.textContent, /指纹与插件 v0\.3\.12 不一致/)
  assert.match(guide.textContent, new RegExp(SHORT_SERVER_HASH.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))

  // 4. Retry -> vault_missing
  guide.querySelector('#setup-retry').onclick()
  await flush()
  assert.equal(document.querySelector('#source').textContent, '缺任务目录')
  assert.match(guide.textContent, /服务已连接，但尚未初始化任务目录/)

  // 5. Retry -> connected with 0 tasks (empty vault) shows actionable empty-state box
  guide.querySelector('#setup-retry').onclick()
  await flush()
  assert.equal(guide.hidden, true)
  assert.equal(document.querySelector('#board').hidden, false)
  assert.match(document.querySelector('main').textContent, /本地服务已连接，但任务目录里还没有待办记录/)
  assert.match(document.querySelector('main').textContent, /node pair\.mjs --init-sample/)

  // 6. Reload after adding starter task -> board shows 「本人」 task and populates #selection!
  document.querySelector('#reload').onclick()
  await flush()
  assert.equal(guide.hidden, true)
  assert.equal(document.querySelector('#board').hidden, false)
  assert.match(document.querySelector('#selection').textContent, /全局 · 暂无可核实的关联工作区/)
  assert.match(document.querySelector('#notice').textContent, /Node 模式/)
  assert.match(document.querySelector('main').textContent, /验证本地看板/)
  const viewsButtons = document.querySelector('#views').querySelectorAll('button')
  const meTab = viewsButtons[1] // '本人'
  assert.match(meTab.textContent, /本人 1/)
  meTab.onclick()
  assert.match(document.querySelector('main').textContent, /验证本地看板/)

  // 7. Disconnect after connected state -> MUST clear stale #selection text AND render visible fallback on health copy failure!
  responses.push({
    error: 'identity',
    diagnostic: {
      reason: 'service_not_running',
      stage: 'service',
      pluginVersion: '0.3.11',
      serverHashShort: SHORT_SERVER_HASH,
      port: 4318,
      pairChecked: true,
      pairValid: true,
      fingerprintChecked: true,
      fingerprintValid: true,
      serviceReachable: false,
      retryable: true
    }
  })
  responses.push({
    error: 'denied',
    diagnostic: {
      reason: 'read_busy',
      stage: 'connection',
      pluginVersion: '0.3.11',
      serverHashShort: SHORT_SERVER_HASH,
      port: 4318,
      pairChecked: true,
      pairValid: true,
      fingerprintChecked: true,
      fingerprintValid: true,
      serviceReachable: false,
      retryable: true
    }
  })

  document.querySelector('#reload').onclick()
  await flush()
  assert.equal(guide.hidden, false)
  assert.equal(document.querySelector('#board').hidden, true)
  assert.equal(document.querySelector('#selection').textContent, '', 'Disconnect must clear stale #selection text')

  // Simulate restricted sandbox blocking BOTH clipboard.writeText AND execCommand('copy')
  const healthFallback = document.querySelector('#setup-health-fallback')
  const healthCopyBtn = document.querySelector('#setup-copy-health')
  assert.ok(healthFallback && healthCopyBtn)
  assert.equal(healthFallback.hidden, true, 'Health fallback block starts hidden before copy failure')

  blockClipboard = true
  selectedNodes.length = 0
  await healthCopyBtn.onclick()
  await flush()
  assert.equal(healthFallback.hidden, false, 'Health command block must become visible when copy fails')
  const healthPre = document.querySelector('#setup-health-cmd')
  assert.ok(healthPre)
  assert.equal(healthPre.textContent, 'curl -fsS http://127.0.0.1:4318/api/health')
  assert.equal(
    selectedNodes.some((s) => s.id === 'setup-health-cmd' && s.text === 'curl -fsS http://127.0.0.1:4318/api/health'),
    true,
    'Fallback must select the visible health command node for manual copy'
  )
  assert.match(document.querySelector('#toast').textContent, /curl -fsS http:\/\/127\.0\.0\.1:4318\/api\/health/)
  blockClipboard = false

  // 8. read_busy step 3 shows neutral busy text instead of false ✗ 身份不符
  guide.querySelector('#setup-retry').onclick()
  await flush()
  assert.match(guide.textContent, /读取中·请稍候/)
  assert.doesNotMatch(guide.textContent, /✗ 身份不符/)
})

test('README step 5 defines NODE_BIN explicitly before using $NODE_BIN and resolves realpath /bin/node', () => {
  const readme = fs.readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8')
  const step5Line = readme.split(/\r?\n/).find((l) => l.startsWith('5. 提醒集成依赖'))
  assert.ok(step5Line, 'README must contain step 5 optional native app instructions')
  const defIdx = step5Line.indexOf('NODE_BIN="')
  const useIdx = step5Line.indexOf('BOARD_NODE_BIN="$NODE_BIN"')
  assert.ok(defIdx >= 0, 'README step 5 must define NODE_BIN explicitly')
  assert.ok(useIdx > defIdx, 'README step 5 must define NODE_BIN before referencing $NODE_BIN')

  const exprMatch = step5Line.match(/NODE_BIN="\$\(node -p '([^']+)'\)"/)
  assert.ok(exprMatch, 'README step 5 must provide an executable node -p realpath command')
  const resolvedNode = execFileSync(process.execPath, ['-p', exprMatch[1]], { encoding: 'utf8' }).trim()
  assert.equal(resolvedNode, fs.realpathSync(process.execPath))
  assert.equal(resolvedNode.endsWith('/bin/node'), true)
})
