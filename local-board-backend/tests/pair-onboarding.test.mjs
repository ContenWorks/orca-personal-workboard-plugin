import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { ensureSampleVault, inspectPairStatus, pairBackend, PINNED_SERVER_HASH } from '../pair.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const BACKEND_ROOT = fs.realpathSync(path.resolve(__dirname, '..'))
const PAIR_SCRIPT = path.join(BACKEND_ROOT, 'pair.mjs')

function sha256(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex')
}

test('pair.mjs --init-sample creates private 0700/0600 pair.json and starter 「本人」 task without overwriting existing vault', () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pair-onboard-home-')))
  const vault = path.join(home, 'CustomVault')
  try {
    // 1. Clean pairing + sample initialization
    const out1 = execFileSync(process.execPath, [PAIR_SCRIPT, '--init-sample'], {
      cwd: BACKEND_ROOT,
      env: { ...process.env, HOME: home, BOARD_VAULT_DIR: vault },
      encoding: 'utf8'
    })
    assert.match(out1, /Paired this backend and Node for the current user\./)
    assert.match(out1, /示例任务：已初始化/)
    assert.match(out1, /node src\/server\.mjs/)

    const pairDir = path.join(home, '.workboard-live')
    const pairFile = path.join(pairDir, 'pair.json')
    assert.equal(fs.statSync(pairDir).mode & 0o777, 0o700)
    assert.equal(fs.statSync(pairFile).mode & 0o777, 0o600)

    const pair = JSON.parse(fs.readFileSync(pairFile, 'utf8'))
    assert.deepEqual(pair, {
      boardDir: BACKEND_ROOT,
      nodeBin: fs.realpathSync(process.execPath),
      nodeHash: sha256(fs.realpathSync(process.execPath))
    })

    const samplePath = path.join(vault, 'tasks', 'demo-a.md')
    assert.equal(fs.existsSync(samplePath), true)
    const sampleContent = fs.readFileSync(samplePath, 'utf8')
    assert.match(sampleContent, /验证本地看板/)
    assert.match(sampleContent, /当前处理人：本人/)

    // 2. Preserve existing tasks & old config: modify vault, re-run --init-sample -> MUST NOT overwrite!
    const customTaskFile = path.join(vault, 'tasks', 'demo-b.md')
    const customContent = '# 示例乙\n## 待办\n- [ ] 既有用户任务（绝不可被覆盖）\n  - 当前处理人：本人\n'
    fs.writeFileSync(customTaskFile, customContent, 'utf8')
    fs.unlinkSync(samplePath)

    const res2 = ensureSampleVault({ env: { BOARD_VAULT_DIR: vault }, home })
    assert.equal(res2.action, 'preserved')
    assert.equal(res2.existingCount, 1)
    assert.equal(fs.existsSync(samplePath), false, 'Must not add sample when existing tasks already exist')
    assert.equal(fs.readFileSync(customTaskFile, 'utf8'), customContent)

    // 3. Read-only --status reports healthy paired state and exits 0
    const statusJson = JSON.parse(
      execFileSync(process.execPath, [PAIR_SCRIPT, '--status'], {
        cwd: BACKEND_ROOT,
        env: { ...process.env, HOME: home, BOARD_VAULT_DIR: vault },
        encoding: 'utf8'
      })
    )
    assert.equal(statusJson.serverHashMatches, true)
    assert.equal(statusJson.pairValid, true)
    assert.equal(statusJson.pairMatchesCurrent, true)
    assert.equal(statusJson.tasksDirExists, true)
    assert.equal(statusJson.taskFileCount, 1)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('pair.mjs rejects tampered server.mjs, unsafe ~/.workboard-live permissions, and symlink pair.json cleanly', () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pair-sec-')))
  const fakeBackend = path.join(tmp, 'bad-backend')
  const home = path.join(tmp, 'home')
  fs.mkdirSync(path.join(fakeBackend, 'src'), { recursive: true })
  fs.mkdirSync(home, { recursive: true })
  fs.writeFileSync(path.join(fakeBackend, 'src', 'server.mjs'), '// tampered server\n', { mode: 0o644 })

  try {
    // 1. Tampered server.mjs hash rejected
    assert.throws(
      () => pairBackend({ boardDir: fakeBackend, home }),
      (err) => err.code === 'SERVER_HASH_MISMATCH' && err.message.includes(PINNED_SERVER_HASH.slice(0, 8))
    )

    // 2. Unsafe ~/.workboard-live permissions (0755) rejected without weakening permissions
    const pairDir = path.join(home, '.workboard-live')
    fs.mkdirSync(pairDir, { mode: 0o755 })
    fs.chmodSync(pairDir, 0o755)
    assert.throws(
      () => pairBackend({ boardDir: BACKEND_ROOT, home }),
      (err) => err.code === 'UNSAFE_PAIR_DIR'
    )

    // 3. Dangling symlink at pair.json rejected
    fs.chmodSync(pairDir, 0o700)
    fs.symlinkSync(path.join(tmp, 'nonexistent-target.json'), path.join(pairDir, 'pair.json'))
    assert.throws(
      () => pairBackend({ boardDir: BACKEND_ROOT, home }),
      (err) => err.code === 'UNSAFE_PAIR_FILE'
    )

    // 4. Inspect status reports unpaired/invalid safely without modifying disk
    fs.unlinkSync(path.join(pairDir, 'pair.json'))
    const st = inspectPairStatus({ boardDir: BACKEND_ROOT, home, env: { BOARD_VAULT_DIR: path.join(tmp, 'EmptyVault') } })
    assert.equal(st.pairExists, false)
    assert.equal(st.serverHashMatches, true)
    assert.equal(st.tasksDirExists, false)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('pair.mjs supports official macOS root-owned universal /usr/local/bin/node when installed', (t) => {
  if (process.platform !== 'darwin' || !fs.existsSync('/usr/local/bin/node')) {
    t.skip('No /usr/local/bin/node present on this host')
    return
  }
  const realSysNode = fs.realpathSync('/usr/local/bin/node')
  const st = fs.statSync(realSysNode)
  if (st.mode & 0o022) {
    t.skip('/usr/local/bin/node is group/world writable on this host')
    return
  }
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pair-sysnode-')))
  try {
    const res = pairBackend({ boardDir: BACKEND_ROOT, execPath: '/usr/local/bin/node', home })
    assert.equal(res.pair.nodeBin, realSysNode)
    assert.equal(res.pair.nodeHash, sha256(realSysNode))
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('pair.mjs executes CLI cleanly when invoked through symlinked directory or symlinked script path (no silent exit)', () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pair-symlink-entry-')))
  const home = path.join(tmp, 'home')
  const vault = path.join(tmp, 'Vault')
  const dirLink = path.join(tmp, 'backend-link')
  const scriptLink = path.join(tmp, 'pair-direct-link.mjs')
  fs.mkdirSync(home, { recursive: true })
  fs.symlinkSync(BACKEND_ROOT, dirLink)
  fs.symlinkSync(PAIR_SCRIPT, scriptLink)

  try {
    // 1. Invoked via logical absolute path inside symlinked directory: `node /symlink/pair.mjs --init-sample`
    const out1 = execFileSync(process.execPath, [path.join(dirLink, 'pair.mjs'), '--init-sample'], {
      cwd: tmp,
      env: { ...process.env, HOME: home, BOARD_VAULT_DIR: vault },
      encoding: 'utf8'
    })
    assert.match(out1, /Paired this backend and Node for the current user\./)
    const pairFile = path.join(home, '.workboard-live', 'pair.json')
    assert.equal(fs.existsSync(pairFile), true, 'pair.json must be created when invoked through symlinked dir')
    const pair = JSON.parse(fs.readFileSync(pairFile, 'utf8'))
    assert.equal(pair.boardDir, BACKEND_ROOT, 'pair.json must record canonical realpath boardDir')
    assert.equal(fs.existsSync(path.join(vault, 'tasks', 'demo-a.md')), true)

    // 2. `--status` via symlinked directory also executes instead of silently exiting
    const statusRaw = execFileSync(process.execPath, [path.join(dirLink, 'pair.mjs'), '--status'], {
      cwd: tmp,
      env: { ...process.env, HOME: home, BOARD_VAULT_DIR: vault },
      encoding: 'utf8'
    })
    const status = JSON.parse(statusRaw)
    assert.equal(status.pairValid, true)
    assert.equal(status.serverHashMatches, true)

    // 3. Direct file symlink pointing to pair.mjs also executes cleanly
    fs.unlinkSync(pairFile)
    const out3 = execFileSync(process.execPath, [scriptLink], {
      cwd: tmp,
      env: { ...process.env, HOME: home, BOARD_VAULT_DIR: vault },
      encoding: 'utf8'
    })
    assert.match(out3, /Paired this backend and Node for the current user\./)
    assert.equal(fs.existsSync(pairFile), true, 'pair.json must be created when invoked via direct script symlink')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
