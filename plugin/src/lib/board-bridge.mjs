import { Agent, get as httpGet, request as httpRequest } from 'node:http'
import { execFile, execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { createConnection } from 'node:net'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import {
  BOARD_DIAGNOSTIC_REASONS,
  ORCA_SESSION_PREFIX_RE,
  PLUGIN_VERSION,
  computeStableReceiptKey,
  extractOrcaSessionId,
  generateOpaqueId,
  isRealTerminalHandle,
  makeCodedError,
  safeTruncateDisplay,
  sha256Hex
} from './protocol.mjs'

const execFileAsync = promisify(execFile)

// Paired pinned loopback board identity (matches local-board-backend/src/server.mjs & pair.mjs SHA-256)
export const PINNED_BOARD_ADDRESS = '127.0.0.1:4318'
export const PINNED_SERVER_HASH = '0fc3706ae113c8cb73933053297a2bac7c0110e5a4381cfd11ebb041b2042498'
// Preserves seamless upgrade compatibility for existing user-paired v0.3.7-v0.3.11 backends
export const LEGACY_COMPAT_SERVER_HASHES = Object.freeze([
  '1b9e1deb6ae95deeb7ce04296028ccd71040fd20e512973993c250902944a10d'
])
export const ALLOWED_SERVER_HASHES = Object.freeze([PINNED_SERVER_HASH, ...LEGACY_COMPAT_SERVER_HASHES])
export const PINNED_PAIR_HASH = '9d11c5854c26ed2995ed0ec31a8b185c54d4a13f39122dc9bb4c16f24b5f27d2'
export const SHORT_SERVER_HASH = `${PINNED_SERVER_HASH.slice(0, 8)}…${PINNED_SERVER_HASH.slice(-6)}`
export const ALLOWED_IDENTITY_MODES = Object.freeze(['node', 'app'])

const MAX_SERVER_FILE_BYTES = 160 * 1024 * 1024
const MAX_NODE_FILE_BYTES = 512 * 1024 * 1024
const DIAGNOSTIC_REASON_SET = new Set(BOARD_DIAGNOSTIC_REASONS)

const DIAGNOSTIC_STAGE_BY_REASON = Object.freeze({
  platform_unsupported: 'pair',
  node_not_found: 'pair',
  packaged_backend_unavailable: 'pair',
  bootstrap_failed: 'service',
  pair_missing: 'pair',
  pair_unsafe_permissions: 'pair',
  pair_invalid: 'pair',
  pair_target_missing: 'fingerprint',
  server_hash_mismatch: 'fingerprint',
  node_mismatch: 'fingerprint',
  service_not_running: 'service',
  port_occupied_other: 'identity',
  wrong_backend_dir: 'identity',
  wrong_node_process: 'identity',
  wrong_process_command: 'identity',
  health_identity_mismatch: 'identity',
  socket_identity_mismatch: 'identity',
  connection_interrupted: 'connection',
  vault_missing: 'source',
  vault_permission_denied: 'source',
  source_invalid: 'source',
  read_busy: 'connection'
})

/**
 * Builds a strictly sanitized, zero-path-leakage diagnostic payload for the panel UI.
 * Never exposes host filesystem paths, home directory, username, or raw stderr.
 */
export function buildPublicDiagnostic(reason, { port = 4318, canBootstrap = false } = {}) {
  const safeReason = DIAGNOSTIC_REASON_SET.has(reason) ? reason : 'health_identity_mismatch'
  const stage = DIAGNOSTIC_STAGE_BY_REASON[safeReason] || 'identity'
  const pairChecked = !['platform_unsupported', 'node_not_found', 'packaged_backend_unavailable'].includes(safeReason)
  const pairValid =
    pairChecked &&
    !['pair_missing', 'pair_unsafe_permissions', 'pair_invalid', 'bootstrap_failed'].includes(safeReason)
  const fingerprintChecked = pairValid
  const fingerprintValid =
    fingerprintChecked &&
    !['pair_target_missing', 'server_hash_mismatch', 'node_mismatch'].includes(safeReason)
  const serviceReachable = ['connection_interrupted', 'vault_missing', 'vault_permission_denied', 'source_invalid'].includes(
    safeReason
  )
  return {
    reason: safeReason,
    stage,
    pluginVersion: PLUGIN_VERSION,
    serverHashShort: SHORT_SERVER_HASH,
    port: Number.isInteger(port) && port > 0 ? port : 4318,
    pairChecked,
    pairValid,
    fingerprintChecked,
    fingerprintValid,
    serviceReachable,
    canBootstrap: Boolean(
      canBootstrap &&
        ['pair_missing', 'service_not_running', 'bootstrap_failed'].includes(safeReason)
    ),
    retryable: safeReason !== 'platform_unsupported'
  }
}

function failIdentity(diagnosticReason) {
  throw makeCodedError('identity', diagnosticReason, { diagnosticReason })
}

export function readPair(home = homedir()) {
  const dir = join(home, '.workboard-live')
  const file = join(dir, 'pair.json')
  for (const item of [dir, file]) {
    let ls
    try {
      ls = lstatSync(item)
    } catch (err) {
      if (err?.code === 'ENOENT') failIdentity('pair_missing')
      failIdentity('pair_unsafe_permissions')
    }
    if (ls.isSymbolicLink()) failIdentity('pair_unsafe_permissions')
    let s
    try {
      s = statSync(item)
    } catch (err) {
      if (err?.code === 'ENOENT') failIdentity('pair_missing')
      failIdentity('pair_unsafe_permissions')
    }
    let real
    try {
      real = realpathSync(item)
    } catch {
      failIdentity('pair_unsafe_permissions')
    }
    if (
      real !== item ||
      s.uid !== process.getuid() ||
      (s.mode & 0o077) ||
      !(item === dir ? s.isDirectory() : s.isFile() && s.size < 16384)
    ) {
      failIdentity('pair_unsafe_permissions')
    }
  }
  let pair
  try {
    pair = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    failIdentity('pair_invalid')
  }
  if (
    !pair ||
    typeof pair !== 'object' ||
    !isAbsolute(pair.boardDir || '') ||
    !isAbsolute(pair.nodeBin || '') ||
    !/^[a-f0-9]{64}$/.test(pair.nodeHash || '')
  ) {
    failIdentity('pair_invalid')
  }
  return pair
}

const ALLOWED_POST_PATHS = new Set([
  '/api/tasks/create',
  '/api/tasks/status',
  '/api/tasks/update',
  '/api/ops/undo',
  '/api/ops/rollback',
  '/api/tasks/send-to-mac-home',
  '/api/tasks/mac-home-readback',
  '/api/open/mac-home',
  '/api/open/chat',
  '/api/open/execution',
  '/api/open/tasks-dir',
  '/api/open/reminders-auth',
  '/api/open/reminders-settings'
])

function requireOK(ok, code = 'rejected', diagnosticReason = null) {
  if (!ok) {
    throw makeCodedError(
      code,
      diagnosticReason || code,
      diagnosticReason ? { diagnosticReason } : {}
    )
  }
}

function runSystemTool(file, args) {
  return execFileSync(file, args, {
    encoding: 'utf8',
    timeout: 1500,
    maxBuffer: 65536,
    env: { LC_ALL: 'en_US.UTF-8', PATH: '/usr/bin:/bin:/usr/sbin' }
  }).trim()
}

function queryPortListener(port) {
  try {
    return runSystemTool('/usr/sbin/lsof', ['-nP', '-a', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fpcun'])
  } catch (err) {
    const out = String(err?.stdout || '').trim()
    const stderr = String(err?.stderr || '').trim()
    if (err?.status === 1 && !out && !stderr) {
      failIdentity('service_not_running')
    }
    failIdentity('port_occupied_other')
  }
}

export function verifyPinnedFile(
  filePath,
  expectedSha256,
  {
    allowRootOwner = false,
    maxBytes = MAX_SERVER_FILE_BYTES,
    missingReason = 'pair_target_missing',
    mismatchReason = 'server_hash_mismatch'
  } = {}
) {
  let info
  try {
    info = statSync(filePath)
  } catch (err) {
    if (err?.code === 'ENOENT') failIdentity(missingReason)
    failIdentity(mismatchReason)
  }
  let real
  try {
    real = realpathSync(filePath)
  } catch {
    failIdentity(mismatchReason)
  }
  const ownerOk = info.uid === process.getuid() || (allowRootOwner && info.uid === 0)
  if (
    real !== filePath ||
    !info.isFile() ||
    !ownerOk ||
    (info.mode & 0o022) ||
    info.size >= maxBytes
  ) {
    failIdentity(mismatchReason)
  }
  const digest = createHash('sha256').update(readFileSync(filePath)).digest('hex')
  const allowedHashes =
    typeof expectedSha256 === 'string'
      ? [expectedSha256]
      : Array.isArray(expectedSha256)
        ? expectedSha256
        : []
  if (!allowedHashes.includes(digest)) {
    failIdentity(mismatchReason)
  }
  return digest
}

function isValidNodeArgv0(argv0, pinnedNode) {
  if (!argv0) return false
  if (argv0 === pinnedNode || argv0 === 'node') return true
  if (isAbsolute(argv0) && argv0.endsWith('/bin/node')) {
    try {
      return realpathSync(argv0) === pinnedNode
    } catch {
      return false
    }
  }
  return false
}

function isValidServerEntryArg(entryArg, boardDir, entry) {
  if (!entryArg || entryArg.startsWith('-')) return false
  if (entryArg === entry || entryArg === 'src/server.mjs' || entryArg === './src/server.mjs') {
    return true
  }
  try {
    return realpathSync(resolve(boardDir, entryArg)) === entry
  } catch {
    return false
  }
}

/**
 * Verifies `ps -ww -p <pid> -o command=` matches the exact pinned Node + server.mjs invocation
 * with ZERO injected Node flags (`-e`, `-r`, `--import`, `--inspect`, etc.) or extra arguments.
 * Supports direct realpath invocation, `node src/server.mjs` / `npm start`, and symlinked Node/boardDir
 * paths because kernel `lsof -d txt` and `lsof -d cwd` independently pin the real binary & directory.
 */
export function matchPinnedNodeCommand(cmd, { pinnedNode, boardDir, entry }) {
  if (typeof cmd !== 'string' || !cmd) return false
  if (cmd.startsWith(`${pinnedNode} `)) {
    return isValidServerEntryArg(cmd.slice(pinnedNode.length + 1), boardDir, entry)
  }
  if (cmd.startsWith('node ')) {
    return isValidServerEntryArg(cmd.slice(5), boardDir, entry)
  }
  for (const suffix of [` ${entry}`, ' src/server.mjs', ' ./src/server.mjs']) {
    if (cmd.endsWith(suffix)) {
      const argv0 = cmd.slice(0, -suffix.length)
      if (isValidNodeArgv0(argv0, pinnedNode)) return true
    }
  }
  // Symlinked argv0 + symlinked argv1 (e.g. /opt/homebrew/bin/node /tmp/board/src/server.mjs)
  const marker = '/bin/node '
  let searchFrom = 0
  while (searchFrom < cmd.length) {
    const idx = cmd.indexOf(marker, searchFrom)
    if (idx < 0) break
    const splitAt = idx + '/bin/node'.length
    const argv0 = cmd.slice(0, splitAt)
    const entryArg = cmd.slice(splitAt + 1)
    if (isValidNodeArgv0(argv0, pinnedNode) && isValidServerEntryArg(entryArg, boardDir, entry)) {
      return true
    }
    searchFrom = splitAt + 1
  }
  return false
}

export function verifyPinnedBoardIdentity({ port = 4318 } = {}) {
  requireOK(process.platform === 'darwin', 'identity', 'platform_unsupported')
  const { boardDir, nodeBin: pinnedNode, nodeHash } = readPair()
  if (!pinnedNode.endsWith('/bin/node')) {
    failIdentity('node_mismatch')
  }
  const serverHashes = ALLOWED_SERVER_HASHES
  const entry = `${boardDir}/src/server.mjs`

  // Pre-verify pinned files on disk so version/fingerprint mismatch is surfaced clearly even when stopped
  verifyPinnedFile(entry, serverHashes, {
    allowRootOwner: false,
    maxBytes: MAX_SERVER_FILE_BYTES,
    missingReason: 'pair_target_missing',
    mismatchReason: 'server_hash_mismatch'
  })
  verifyPinnedFile(pinnedNode, nodeHash, {
    allowRootOwner: true,
    maxBytes: MAX_NODE_FILE_BYTES,
    missingReason: 'pair_target_missing',
    mismatchReason: 'node_mismatch'
  })

  const listener = queryPortListener(port)
  if (!listener) failIdentity('service_not_running')
  const match = new RegExp(`^p([1-9]\\d*)\\ncnode\\nu(\\d+)\\nf\\d+\\nn127\\.0\\.0\\.1:${port}$`).exec(listener)
  requireOK(match && Number(match[2]) === process.getuid(), 'identity', 'port_occupied_other')
  const pid = match[1]

  let cwd = ''
  try {
    cwd = runSystemTool('/usr/sbin/lsof', ['-a', '-p', pid, '-d', 'cwd', '-Ffn'])
  } catch {
    failIdentity('wrong_backend_dir')
  }
  requireOK(cwd === `p${pid}\nfcwd\nn${boardDir}`, 'identity', 'wrong_backend_dir')

  let image = []
  try {
    image = runSystemTool('/usr/sbin/lsof', ['-a', '-p', pid, '-d', 'txt', '-Ffn']).split('\n')
  } catch {
    failIdentity('wrong_node_process')
  }
  requireOK(image[1] === 'ftxt' && image[2] === `n${pinnedNode}`, 'identity', 'wrong_node_process')

  let cmd = ''
  try {
    cmd = runSystemTool('/bin/ps', ['-ww', '-p', pid, '-o', 'command='])
  } catch {
    failIdentity('wrong_process_command')
  }
  requireOK(matchPinnedNodeCommand(cmd, { pinnedNode, boardDir, entry }), 'identity', 'wrong_process_command')

  // Defense-in-depth re-verification after process checks
  verifyPinnedFile(entry, serverHashes, {
    allowRootOwner: false,
    maxBytes: MAX_SERVER_FILE_BYTES,
    missingReason: 'pair_target_missing',
    mismatchReason: 'server_hash_mismatch'
  })
  verifyPinnedFile(pinnedNode, nodeHash, {
    allowRootOwner: true,
    maxBytes: MAX_NODE_FILE_BYTES,
    missingReason: 'pair_target_missing',
    mismatchReason: 'node_mismatch'
  })
  return Number(pid)
}

function assertValidHealth(h, { pid, port, expectedIdentityMode }) {
  const modeOk =
    expectedIdentityMode === null
      ? true
      : typeof expectedIdentityMode === 'string'
        ? h?.identityMode === expectedIdentityMode
        : Array.isArray(expectedIdentityMode)
          ? expectedIdentityMode.includes(h?.identityMode)
          : ALLOWED_IDENTITY_MODES.includes(h?.identityMode)
  requireOK(
    h?.ok === true &&
      h.pid === pid &&
      h.appName === '个人工作看板' &&
      modeOk &&
      h.bind === `127.0.0.1:${port}`,
    'identity',
    'health_identity_mismatch'
  )
}

function verifyPinnedSocket(pid, socket, port = 4318) {
  requireOK(
    socket.remoteAddress === '127.0.0.1' && socket.remotePort === port && socket.localAddress === '127.0.0.1',
    'identity',
    'socket_identity_mismatch'
  )
  let connections = []
  try {
    connections = runSystemTool('/usr/sbin/lsof', ['-nP', '-a', '-p', String(pid), `-iTCP:${port}`, '-Ffn']).split('\n')
  } catch {
    failIdentity('socket_identity_mismatch')
  }
  requireOK(
    connections[0] === `p${pid}` && connections.includes(`n127.0.0.1:${port}->127.0.0.1:${socket.localPort}`),
    'identity',
    'socket_identity_mismatch'
  )
}

function loopbackGetJson(agent, { port, path, limit, signal, previousSocket = null }) {
  return new Promise((resolve, reject) => {
    const req = httpGet(
      {
        agent,
        host: '127.0.0.1',
        port,
        path,
        signal,
        maxHeaderSize: 8192,
        headers: { Accept: 'application/json' }
      },
      (res) => {
        const socket = res.socket
        const chunks = []
        let size = 0
        const fail = (msg = 'invalid response') => {
          reject(makeCodedError('offline', msg))
          res.destroy()
        }
        res.on('error', reject)
        if (
          res.statusCode !== 200 ||
          res.headers.location ||
          res.headers['content-encoding'] ||
          !/^application\/json(;\s*charset=utf-8)?$/i.test(res.headers['content-type'] || '') ||
          Number(res.headers['content-length']) > limit ||
          (previousSocket && socket !== previousSocket)
        ) {
          return fail()
        }
        res.on('data', (chunk) => {
          size += chunk.length
          if (size > limit) return fail('payload too large')
          chunks.push(chunk)
        })
        res.on('end', () => {
          try {
            resolve({ socket, json: JSON.parse(Buffer.concat(chunks).toString('utf8')) })
          } catch {
            reject(makeCodedError('offline', 'invalid JSON'))
          }
        })
      }
    )
    req.on('error', reject)
  })
}

export function normalizeBackendWriteCapabilities(healthJson) {
  const wc = healthJson?.writeCapabilities
  if (wc && typeof wc === 'object' && Array.isArray(wc.supportedFields)) {
    const allowed = new Set([
      'appendProgress',
      'setActionState',
      'setWaitingFor',
      'setNextAfterCondition',
      'setOwner',
      'setDone',
      'closeoutBackfill'
    ])
    const fields = wc.supportedFields.filter((f) => typeof f === 'string' && allowed.has(f))
    return {
      supportedFields: fields.length ? fields : ['setDone'],
      supportsControlledUpdate: Boolean(wc.supportsControlledUpdate === true),
      supportsCloseoutBackfill: Boolean(wc.supportsCloseoutBackfill === true && fields.includes('closeoutBackfill')),
      supportsTaskCreate: Boolean(wc.supportsTaskCreate === true),
      supportsRollback: Boolean(wc.supportsRollback === true),
      supportsUndo: wc.supportsUndo !== false
    }
  }
  return {
    supportedFields: ['setDone'],
    supportsControlledUpdate: false,
    supportsCloseoutBackfill: false,
    supportsTaskCreate: false,
    supportsRollback: false,
    supportsUndo: true
  }
}

export function normalizeBackendMacHomeCapabilities(healthJson) {
  const mc = healthJson?.macHomeCapabilities
  if (mc && typeof mc === 'object') {
    return {
      supported: Boolean(mc.supported === true),
      supportsReadback: Boolean(mc.supportsReadback === true),
      readbackContractVersion: Number.isFinite(mc.readbackContractVersion) ? mc.readbackContractVersion : 1,
      strictUnconfirmedTimeout: Boolean(mc.strictUnconfirmedTimeout === true),
      targetBotName: typeof mc.targetBotName === 'string' && mc.targetBotName ? mc.targetBotName.slice(0, 64) : 'mac 助手',
      forbidsSilentFallback: true
    }
  }
  return {
    supported: false,
    supportsReadback: false,
    readbackContractVersion: 0,
    strictUnconfirmedTimeout: false,
    targetBotName: 'mac 助手',
    forbidsSilentFallback: true
  }
}

export async function readLoopbackBoard(
  signal,
  {
    port = 4318,
    verifyIdentityFn = verifyPinnedBoardIdentity,
    verifySocketFn = verifyPinnedSocket,
    expectedIdentityMode = undefined,
    forceRefresh = false
  } = {}
) {
  const agent = new Agent({ keepAlive: true, maxSockets: 1 })
  let reason = 'identity'
  let fallbackDiagnostic = 'health_identity_mismatch'
  try {
    const pid = verifyIdentityFn({ port })
    fallbackDiagnostic = 'health_identity_mismatch'
    const health = await loopbackGetJson(agent, { port, path: '/api/health', limit: 4096, signal })
    const h = health.json
    assertValidHealth(h, { pid, port, expectedIdentityMode })
    fallbackDiagnostic = 'socket_identity_mismatch'
    verifySocketFn(pid, health.socket, port)
    agent.createConnection = (_options, callback) => {
      callback(Error('connection lost'))
    }
    reason = 'offline'
    fallbackDiagnostic = 'connection_interrupted'
    const boardPath = forceRefresh ? '/api/board?refresh=1' : '/api/board'
    const board = await loopbackGetJson(agent, {
      port,
      path: boardPath,
      limit: 4 * 1024 * 1024,
      signal,
      previousSocket: health.socket
    })
    reason = 'source'
    fallbackDiagnostic = 'source_invalid'
    return {
      ...board.json,
      _backendIdentityMode: typeof h?.identityMode === 'string' ? h.identityMode : null,
      _backendWriteCapabilities: normalizeBackendWriteCapabilities(h),
      _backendMacHomeCapabilities: normalizeBackendMacHomeCapabilities(h)
    }
  } catch (err) {
    const diagReason = err?.diagnosticReason || fallbackDiagnostic
    return {
      error: reason,
      detail: err?.message || reason,
      diagnostic: buildPublicDiagnostic(diagReason, { port })
    }
  } finally {
    agent.destroy()
  }
}

/**
 * Posts a structured write/retry/rollback/undo/mac-home/open action to the pinned single-source-of-truth
 * loopback board backend, keeping the CSRF token strictly inside worker memory and
 * preserving 200 / 207 / 409 / 429 / 501 / 502 / 503 / 504 status codes and JSON error codes.
 */
export async function postLoopbackBoardAction(
  {
    port = 4318,
    verifyIdentityFn = verifyPinnedBoardIdentity,
    verifySocketFn = verifyPinnedSocket,
    expectedIdentityMode = undefined
  } = {},
  { pathname, payload, signal }
) {
  if (!ALLOWED_POST_PATHS.has(pathname)) {
    throw makeCodedError('invalid_params', `禁止调用未在白名单中的桥接端点：${pathname}`)
  }

  const agent = new Agent({ keepAlive: true, maxSockets: 1 })
  let stage = 'identity'
  try {
    const pid = verifyIdentityFn({ port })
    const health = await loopbackGetJson(agent, { port, path: '/api/health', limit: 4096, signal })
    const h = health.json
    assertValidHealth(h, { pid, port, expectedIdentityMode })
    verifySocketFn(pid, health.socket, port)
    agent.createConnection = (_options, callback) => callback(Error('connection lost'))

    stage = 'offline'
    const board = await loopbackGetJson(agent, {
      port,
      path: '/api/board',
      limit: 4 * 1024 * 1024,
      signal,
      previousSocket: health.socket
    })
    const csrfToken = board.json?.csrfToken
    if (typeof csrfToken !== 'string' || csrfToken.length < 16) {
      throw makeCodedError('offline', '未能获取有效桥接防伪令牌')
    }

    const bodyText = JSON.stringify(payload ?? {})
    const postRes = await new Promise((resolve, reject) => {
      const req = httpRequest(
        {
          agent,
          method: 'POST',
          host: '127.0.0.1',
          port,
          path: pathname,
          signal,
          maxHeaderSize: 8192,
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(bodyText),
            'X-Local-Board-Action': '1',
            'X-Local-Board-Token': csrfToken
          }
        },
        (res) => {
          if (res.socket !== health.socket) {
            res.destroy()
            return reject(makeCodedError('offline', 'connection changed'))
          }
          if (
            res.headers.location ||
            res.headers['content-encoding'] ||
            !/^application\/json(;\s*charset=utf-8)?$/i.test(res.headers['content-type'] || '')
          ) {
            res.destroy()
            return reject(makeCodedError('offline', 'invalid response headers'))
          }
          const chunks = []
          let size = 0
          res.on('data', (c) => {
            size += c.length
            if (size > 4 * 1024 * 1024) {
              res.destroy()
              return reject(makeCodedError('offline', 'response too large'))
            }
            chunks.push(c)
          })
          res.on('end', () => {
            try {
              const retryAfterRaw = res.headers['retry-after']
              const retryAfterSec = retryAfterRaw ? Number(retryAfterRaw) : NaN
              resolve({
                statusCode: res.statusCode,
                retryAfterMs: Number.isFinite(retryAfterSec) && retryAfterSec > 0 ? retryAfterSec * 1000 : null,
                json: JSON.parse(Buffer.concat(chunks).toString('utf8'))
              })
            } catch {
              reject(makeCodedError('offline', 'invalid JSON'))
            }
          })
          res.on('error', reject)
        }
      )
      req.on('error', reject)
      req.end(bodyText)
    })
    return postRes
  } catch (err) {
    if (err?.code === 'identity' || err?.code === 'offline' || err?.code === 'invalid_params') {
      throw err
    }
    throw makeCodedError(stage === 'identity' ? 'identity' : 'service_offline', err?.message || '本机看板服务不可达')
  } finally {
    agent.destroy()
  }
}

export function postLoopbackTaskStatus(bridgeOptions, payload, signal) {
  return postLoopbackBoardAction(bridgeOptions, { pathname: '/api/tasks/status', payload, signal })
}

/**
 * Resolves a verified local Node.js >= 20 binary (`/bin/node`, realpath, owned by current user or root,
 * not group/other writable, < 512 MiB). Works inside packaged Orca AOT workers where `process.execPath`
 * is `orca-runtime` rather than `/bin/node`.
 */
export function resolveVerifiedNodeBinary({
  env = process.env,
  execPath = process.execPath,
  home = homedir(),
  execFileSyncFn = execFileSync
} = {}) {
  const candidates = []
  if (typeof execPath === 'string' && execPath.endsWith('/bin/node')) {
    candidates.push(execPath)
  }
  const pathDirs = String(env.PATH || '')
    .split(':')
    .map((p) => p.trim())
    .filter(Boolean)
  for (const dir of pathDirs) {
    candidates.push(join(dir, 'node'))
  }
  candidates.push(
    join(home, '.local', 'node', 'current', 'bin', 'node'),
    '/opt/homebrew/bin/node',
    '/usr/local/bin/node',
    '/usr/bin/node'
  )

  const seen = new Set()
  for (const cand of candidates) {
    if (!cand || seen.has(cand)) continue
    seen.add(cand)
    let real
    try {
      if (!existsSync(cand)) continue
      real = realpathSync(cand)
    } catch {
      continue
    }
    if (seen.has(real) && real !== cand) continue
    seen.add(real)
    if (!real.endsWith('/bin/node')) continue
    let info
    try {
      info = statSync(real)
    } catch {
      continue
    }
    const ownerOk = info.uid === process.getuid() || info.uid === 0
    if (!info.isFile() || !ownerOk || (info.mode & 0o022) || info.size >= MAX_NODE_FILE_BYTES) {
      continue
    }
    let versionStr = ''
    try {
      versionStr = String(
        execFileSyncFn(real, ['-v'], {
          encoding: 'utf8',
          timeout: 2000,
          maxBuffer: 4096,
          env: { LC_ALL: 'en_US.UTF-8', PATH: '/usr/bin:/bin' }
        })
      ).trim()
    } catch {
      continue
    }
    const m = /^v(\d+)\./.exec(versionStr)
    if (!m || Number(m[1]) < 20) continue
    const nodeHash = createHash('sha256').update(readFileSync(real)).digest('hex')
    return { nodeBin: real, nodeHash, version: versionStr }
  }
  return null
}

/**
 * Locates and cryptographically verifies the plugin's bundled `local-board-backend/` release artifact
 * (`src/server.mjs` === PINNED_SERVER_HASH and `pair.mjs` === PINNED_PAIR_HASH, zero symlinks).
 * Never fetches source from the internet or runs arbitrary paths.
 */
export function resolvePackagedBackendDir(pluginRootDir = null) {
  const root = pluginRootDir
    ? resolve(pluginRootDir)
    : resolve(fileURLToPath(new URL('..', import.meta.url)))
  let realBackendDir
  try {
    const candidate = join(root, 'local-board-backend')
    const ls = lstatSync(candidate)
    if (ls.isSymbolicLink() || !ls.isDirectory()) return null
    realBackendDir = realpathSync(candidate)
  } catch {
    return null
  }
  try {
    const serverPath = join(realBackendDir, 'src', 'server.mjs')
    const pairPath = join(realBackendDir, 'pair.mjs')
    verifyPinnedFile(serverPath, PINNED_SERVER_HASH, {
      allowRootOwner: false,
      maxBytes: MAX_SERVER_FILE_BYTES,
      missingReason: 'packaged_backend_unavailable',
      mismatchReason: 'packaged_backend_unavailable'
    })
    verifyPinnedFile(pairPath, PINNED_PAIR_HASH, {
      allowRootOwner: false,
      maxBytes: MAX_SERVER_FILE_BYTES,
      missingReason: 'packaged_backend_unavailable',
      mismatchReason: 'packaged_backend_unavailable'
    })
    return {
      backendDir: realBackendDir,
      serverPath,
      pairPath
    }
  } catch {
    return null
  }
}

function buildSanitizedBackendEnv(env, { port, home, isManagedBackend }) {
  const out = {}
  const allow = [
    'PATH',
    'HOME',
    'USER',
    'LOGNAME',
    'LANG',
    'LC_ALL',
    'LC_CTYPE',
    'TZ',
    'TMPDIR',
    'ORCA_CLI_COMMAND',
    'ORCA_USER_DATA_PATH',
    'BOARD_VAULT_DIR',
    'BOARD_PIPELINE_MIRROR_DIR',
    'PROJECT_MEMORY_STATE_DIR',
    'BOARD_CONTROLLED_UPDATE',
    'WORKBOARD_DISABLE_REAL_REMINDERS'
  ]
  for (const k of allow) {
    if (env[k] !== undefined) out[k] = String(env[k])
  }
  out.HOME = home
  out.BOARD_PORT = String(port)
  if (isManagedBackend && out.BOARD_CONTROLLED_UPDATE === undefined) {
    out.BOARD_CONTROLLED_UPDATE = '1'
  }
  return out
}

/**
 * Lightweight preflight check BEFORE any first-run disk write:
 * detects whether any process (same-user via lsof or other-user via loopback TCP probe)
 * already occupies the target port so heterogeneous port conflicts fail closed with ZERO side effects.
 */
export async function probeLoopbackPortOccupied(port, { timeoutMs = 200 } = {}) {
  try {
    const listener = queryPortListener(port)
    if (listener) return { occupied: true, via: 'lsof' }
  } catch (err) {
    if (err?.diagnosticReason !== 'service_not_running') {
      return { occupied: true, via: 'lsof_error' }
    }
  }
  return new Promise((resolveProbe) => {
    let settled = false
    const finish = (res) => {
      if (settled) return
      settled = true
      resolveProbe(res)
    }
    const sock = createConnection({ host: '127.0.0.1', port })
    sock.setTimeout(timeoutMs)
    sock.once('connect', () => {
      sock.destroy()
      finish({ occupied: true, via: 'tcp_probe' })
    })
    sock.once('timeout', () => {
      sock.destroy()
      finish({ occupied: false })
    })
    sock.once('error', () => {
      sock.destroy()
      finish({ occupied: false })
    })
  })
}

/**
 * Trusted-worker first-run & stopped-service bootstrap:
 * - Strictly macOS-only (`darwin`); non-Mac fails closed with `platform_unsupported`.
 * - If unpaired (`pair_missing`): verifies bundled release artifact (`PINNED_SERVER_HASH` & `PINNED_PAIR_HASH`),
 *   resolves verified `/bin/node >= 20`, preflight-checks that the target port is NOT already occupied by a
 *   heterogeneous process (failing closed with ZERO disk writes before invoking `pair.mjs`), then invokes
 *   `pair.mjs --bootstrap --source-dir <bundled> --json` (shell: false) to stage into `~/.workboard-live/backend`,
 *   create `pair.json`, and initialize ONE first-run sample task + reminder ONLY when first-run and task directory is empty.
 * - If paired and only stopped (`service_not_running`): preserves existing `pair.json`, directory, tasks, and reminders;
 *   verifies `server.mjs` (against `ALLOWED_SERVER_HASHES`) and `nodeBin` (against `nodeHash`), then starts detached
 *   `pair.nodeBin [pair.boardDir/src/server.mjs]` (shell: false) and waits for verified loopback `/api/health`.
 */
export async function bootstrapAndStartLocalBackend({
  port = 4318,
  pluginRootDir = null,
  env = process.env,
  home = homedir(),
  platform = process.platform,
  resolveNodeFn = resolveVerifiedNodeBinary,
  resolvePackagedFn = resolvePackagedBackendDir,
  readPairFn = readPair,
  verifyIdentityFn = verifyPinnedBoardIdentity,
  checkPortOccupiedFn = probeLoopbackPortOccupied,
  execFileFn = execFileAsync,
  spawnFn = spawn,
  waitTimeoutMs = 5500,
  signal = null
} = {}) {
  if (platform !== 'darwin') {
    return { ok: false, reason: 'platform_unsupported', detail: '仅支持 macOS 运行环境' }
  }

  let pair = null
  let pairMissing = false
  try {
    pair = readPairFn === readPair ? readPairFn(home) : readPairFn()
  } catch (err) {
    if (err?.diagnosticReason === 'pair_missing') {
      pairMissing = true
    } else {
      return {
        ok: false,
        reason: err?.diagnosticReason || 'pair_invalid',
        detail: err?.message || '配对文件校验未通过'
      }
    }
  }

  let bootstrapResult = null
  let packaged = null
  let resolvedNode = null
  if (pairMissing) {
    packaged = resolvePackagedFn(pluginRootDir)
    if (!packaged) {
      return {
        ok: false,
        reason: 'packaged_backend_unavailable',
        detail: '当前插件目录未附带已验证的发行版后端制品，未从外部拉取源码'
      }
    }
    resolvedNode = resolveNodeFn({ env, home })
    if (!resolvedNode) {
      return {
        ok: false,
        reason: 'node_not_found',
        detail: '未在本机找到受信任的 Node.js 20+（/bin/node）可执行文件'
      }
    }

    // Preflight port check BEFORE any disk write (backend staging / pair.json / sample task / reminder)!
    const preflight = await checkPortOccupiedFn(port)
    if (preflight?.occupied) {
      // Re-check pair.json once in case a racing sibling worker just paired & started the verified backend
      let racedPair = null
      try {
        racedPair = readPairFn === readPair ? readPairFn(home) : readPairFn()
      } catch (reErr) {
        if (reErr?.diagnosticReason === 'pair_missing') {
          return {
            ok: false,
            reason: 'port_occupied_other',
            detail: `端口 127.0.0.1:${port} 已被其他非看板进程占用，已在初始化写盘前安全拦截（零磁盘副作用）`
          }
        }
        return {
          ok: false,
          reason: reErr?.diagnosticReason || 'pair_invalid',
          detail: reErr?.message || '配对文件校验未通过'
        }
      }
      pair = racedPair
      pairMissing = false
    }
  }

  if (pairMissing) {
    const childEnv = buildSanitizedBackendEnv(env, { port, home, isManagedBackend: true })
    try {
      const { stdout } = await execFileFn(
        resolvedNode.nodeBin,
        [packaged.pairPath, '--bootstrap', '--source-dir', packaged.backendDir, '--json'],
        {
          cwd: packaged.backendDir,
          env: childEnv,
          timeout: 15_000,
          maxBuffer: 512 * 1024,
          windowsHide: true
        }
      )
      bootstrapResult = JSON.parse(String(stdout || '').trim())
      if (!bootstrapResult?.ok) {
        return {
          ok: false,
          reason: 'bootstrap_failed',
          detail: bootstrapResult?.error || '本地初始化未完成'
        }
      }
    } catch (err) {
      let parsedErr = null
      try {
        parsedErr = JSON.parse(String(err?.stdout || '').trim())
      } catch {
        parsedErr = null
      }
      const code = parsedErr?.code || err?.code || ''
      const mappedReason =
        code === 'UNSAFE_PAIR_DIR' || code === 'UNSAFE_PAIR_FILE'
          ? 'pair_unsafe_permissions'
          : code === 'PAIR_INVALID'
            ? 'pair_invalid'
            : code === 'SERVER_HASH_MISMATCH'
              ? 'server_hash_mismatch'
              : 'bootstrap_failed'
      return {
        ok: false,
        reason: mappedReason,
        detail: parsedErr?.error || String(err?.message || err).slice(0, 140)
      }
    }

    try {
      pair = readPairFn === readPair ? readPairFn(home) : readPairFn()
    } catch (err) {
      return {
        ok: false,
        reason: err?.diagnosticReason || 'pair_invalid',
        detail: err?.message || '初始化后读取配对文件失败'
      }
    }
  }

  // Re-verify paired server.mjs & nodeBin before spawning or connecting
  const serverEntry = join(pair.boardDir, 'src', 'server.mjs')
  try {
    verifyPinnedFile(serverEntry, ALLOWED_SERVER_HASHES, {
      allowRootOwner: false,
      maxBytes: MAX_SERVER_FILE_BYTES,
      missingReason: 'pair_target_missing',
      mismatchReason: 'server_hash_mismatch'
    })
    verifyPinnedFile(pair.nodeBin, pair.nodeHash, {
      allowRootOwner: true,
      maxBytes: MAX_NODE_FILE_BYTES,
      missingReason: 'pair_target_missing',
      mismatchReason: 'node_mismatch'
    })
  } catch (err) {
    return {
      ok: false,
      reason: err?.diagnosticReason || 'server_hash_mismatch',
      detail: err?.message || '配对文件指纹校验未通过'
    }
  }

  // Check if already listening and verified (handles concurrent double-open & already-running upgrades!)
  let needSpawn = false
  try {
    verifyIdentityFn({ port })
    needSpawn = false
  } catch (err) {
    if (err?.diagnosticReason === 'service_not_running') {
      needSpawn = true
    } else {
      return {
        ok: false,
        reason: err?.diagnosticReason || 'port_occupied_other',
        detail: err?.message || '端口已被非配对进程占用'
      }
    }
  }

  const managedDir = join(home, '.workboard-live', 'backend')
  let isManagedBackend = false
  try {
    isManagedBackend = existsSync(managedDir) && realpathSync(managedDir) === pair.boardDir
  } catch {
    isManagedBackend = false
  }

  if (needSpawn) {
    const childEnv = buildSanitizedBackendEnv(env, { port, home, isManagedBackend })
    try {
      const child = spawnFn(pair.nodeBin, [serverEntry], {
        cwd: pair.boardDir,
        env: childEnv,
        detached: true,
        stdio: 'ignore',
        shell: false
      })
      if (child && typeof child.unref === 'function') child.unref()
    } catch (err) {
      return {
        ok: false,
        reason: 'bootstrap_failed',
        detail: `启动受信任本地后端失败：${String(err?.message || err).slice(0, 120)}`
      }
    }

    // Wait for the verified loopback backend to finish binding & pass /api/health
    const deadline = Date.now() + waitTimeoutMs
    let lastReason = 'service_not_running'
    let ready = false
    while (Date.now() < deadline) {
      if (signal?.aborted) {
        return { ok: false, reason: 'connection_interrupted', detail: '初始化已取消' }
      }
      await new Promise((r) => setTimeout(r, 150))
      try {
        const pid = verifyIdentityFn({ port })
        const agent = new Agent({ keepAlive: false, maxSockets: 1 })
        try {
          const health = await loopbackGetJson(agent, {
            port,
            path: '/api/health',
            limit: 4096,
            signal: AbortSignal.timeout(1500)
          })
          assertValidHealth(health.json, { pid, port, expectedIdentityMode: undefined })
          ready = true
          break
        } finally {
          agent.destroy()
        }
      } catch (err) {
        lastReason = err?.diagnosticReason || lastReason
      }
    }
    if (!ready) {
      return {
        ok: false,
        reason: lastReason === 'service_not_running' ? 'bootstrap_failed' : lastReason,
        detail: '已尝试启动本地看板服务，但等待回环健康检查超时'
      }
    }
  }

  return {
    ok: true,
    mode: bootstrapResult?.mode || (needSpawn ? 'started_existing_pair' : 'already_running'),
    started: needSpawn,
    sampleCreated: Boolean(bootstrapResult?.sampleCreated),
    sampleReminderState: bootstrapResult?.sampleReminderState || null,
    remindersAuthStatus: bootstrapResult?.remindersAuthStatus ?? null
  }
}

function isAutoCollapsedMarkDone(op, nowMs) {
  if (!op || op.partialFailed || op.status !== 'succeeded') return false
  if (!op.isMarkDone || !op.writeConfirmed || !op.receiptAutoDismissAt) return false
  const dismissMs = Date.parse(op.receiptAutoDismissAt)
  return Number.isFinite(dismissMs) && nowMs >= dismissMs
}

function summarizeActiveReceipts(writeOps, nowMs = Date.now()) {
  if (!Array.isArray(writeOps) || !writeOps.length) return []
  const out = []
  const seen = new Set()

  for (const op of writeOps) {
    if (!op || !op.opId || !op.receiptKey) continue
    if (op.partialFailed && !op.undone && !op.rolledBack) {
      seen.add(op.opId)
      const displayText =
        op.errorMessage && op.errorMessage.trim()
          ? op.errorMessage
          : op.message || '部分写回失败，请按提示重试或撤销'
      out.push({
        opId: op.opId,
        receiptKey: op.receiptKey,
        taskTitle: safeTruncateDisplay(op.taskTitle || '', 80),
        actionType: op.actionType || 'task_update',
        isMarkDone: Boolean(op.isMarkDone),
        writeConfirmed: false,
        autoDismissAt: null,
        status: op.status,
        partialFailed: true,
        failedSide: op.failedSide || 'reminders',
        canRetrySide: Boolean(op.retrySidePayload),
        canRollback: Boolean(op.canRollback),
        canUndo: Boolean(op.canUndo),
        tone: 'warn',
        text: safeTruncateDisplay(displayText, 220),
        createdAt: op.createdAt,
        updatedAt: op.updatedAt
      })
    }
  }

  let undoCount = 0
  for (const op of writeOps) {
    if (!op || !op.opId || !op.receiptKey || seen.has(op.opId)) continue
    if (op.status === 'succeeded' && op.canUndo && !op.undone && !op.rolledBack) {
      if (op.receiptDismissed || isAutoCollapsedMarkDone(op, nowMs)) continue
      if (out.some((x) => x.receiptKey === op.receiptKey)) continue
      seen.add(op.opId)
      out.push({
        opId: op.opId,
        receiptKey: op.receiptKey,
        taskTitle: safeTruncateDisplay(op.taskTitle || '', 80),
        actionType: op.actionType || 'task_update',
        isMarkDone: Boolean(op.isMarkDone),
        writeConfirmed: Boolean(op.writeConfirmed),
        autoDismissAt: op.isMarkDone && op.writeConfirmed ? op.receiptAutoDismissAt || null : null,
        status: op.status,
        partialFailed: false,
        failedSide: null,
        canRetrySide: false,
        canRollback: false,
        canUndo: true,
        tone: 'ok',
        text: safeTruncateDisplay(op.message || '写回已完成并回读确认', 220),
        createdAt: op.createdAt,
        updatedAt: op.updatedAt
      })
      undoCount++
      if (undoCount >= 8) break
    }
  }

  return out.slice(0, 16)
}

function summarizeRecentWriteOps(writeOps, nowMs = Date.now()) {
  if (!Array.isArray(writeOps) || !writeOps.length) return []
  return writeOps
    .filter((op) => op && op.opId)
    .slice(0, 20)
    .map((op) => ({
      opId: op.opId,
      receiptKey: op.receiptKey || '',
      taskTitle: safeTruncateDisplay(op.taskTitle || '', 80),
      project: safeTruncateDisplay(op.project || '', 48),
      actionType: op.actionType || 'task_update',
      patchSummary: safeTruncateDisplay(op.patchSummary || '', 120),
      isMarkDone: Boolean(op.isMarkDone),
      writeConfirmed: Boolean(op.writeConfirmed),
      status: op.status || 'succeeded',
      partialFailed: Boolean(op.partialFailed),
      failedSide: op.failedSide || null,
      canRetrySide: Boolean(op.partialFailed && op.retrySidePayload && !op.undone && !op.rolledBack),
      canRollback: Boolean(op.partialFailed && op.canRollback && !op.undone && !op.rolledBack),
      canUndo: Boolean(op.canUndo && !op.undone && !op.rolledBack),
      undone: Boolean(op.undone),
      rolledBack: Boolean(op.rolledBack),
      receiptDismissed: Boolean(op.receiptDismissed || isAutoCollapsedMarkDone(op, nowMs)),
      message: safeTruncateDisplay(op.errorMessage || op.message || '', 200),
      createdAt: op.createdAt || null,
      updatedAt: op.updatedAt || null
    }))
}

function formatSafeDisplayPath(rawTasksDir, vaultName = 'WorkboardVault', home = homedir()) {
  if (typeof rawTasksDir !== 'string' || !rawTasksDir.trim()) {
    return `${safeTruncateDisplay(vaultName || 'WorkboardVault', 48)}/tasks`
  }
  const abs = resolve(rawTasksDir)
  const realHome = (() => {
    try {
      return realpathSync(home)
    } catch {
      return resolve(home)
    }
  })()
  const realAbs = (() => {
    try {
      return realpathSync(abs)
    } catch {
      return abs
    }
  })()
  if (realAbs === realHome) return '~'
  if (realAbs.startsWith(realHome + sep)) {
    const rel = relative(realHome, realAbs).split(sep).join('/')
    return `~/${rel}`
  }
  return `${safeTruncateDisplay(vaultName || 'WorkboardVault', 48)}/tasks`
}

function projectTaskLocationForPanel(rawLoc, home = homedir()) {
  if (!rawLoc || typeof rawLoc !== 'object') {
    return {
      displayPath: '~/work/WorkboardVault/tasks',
      vaultName: 'WorkboardVault',
      remindersListName: 'Workboard Tasks',
      files: [{ file: 'demo-a.md', project: '示例甲', exists: false }],
      canOpenDir: process.platform === 'darwin'
    }
  }
  const vaultName = safeTruncateDisplay(rawLoc.vaultName || 'WorkboardVault', 48)
  const files = Array.isArray(rawLoc.files)
    ? rawLoc.files
        .filter((f) => f && typeof f.file === 'string' && /\.md$/i.test(f.file))
        .slice(0, 20)
        .map((f) => ({
          file: safeTruncateDisplay(f.file.split(/[\\/]/).pop() || '', 80),
          project: safeTruncateDisplay(f.project || '', 60),
          exists: Boolean(f.exists)
        }))
    : []
  return {
    displayPath: formatSafeDisplayPath(rawLoc.tasksDir, vaultName, home),
    vaultName,
    remindersListName: safeTruncateDisplay(rawLoc.remindersListName || 'Workboard Tasks', 64),
    files: files.length ? files : [{ file: 'demo-a.md', project: '示例甲', exists: false }],
    canOpenDir: process.platform === 'darwin'
  }
}

function projectRemindersStatusForPanel(rawRem, listName = 'Workboard Tasks') {
  if (!rawRem || typeof rawRem !== 'object') {
    return {
      state: 'unknown',
      label: '未检测',
      authStatus: null,
      canRequestNativeAuth: false,
      listName: safeTruncateDisplay(listName, 64),
      message: '',
      openCount: 0,
      totalCount: 0
    }
  }
  return {
    state: safeTruncateDisplay(rawRem.state || 'unknown', 32),
    label: safeTruncateDisplay(rawRem.label || '', 32),
    authStatus: typeof rawRem.authStatus === 'number' && Number.isInteger(rawRem.authStatus) ? rawRem.authStatus : null,
    canRequestNativeAuth: Boolean(rawRem.canRequestNativeAuth === true),
    listName: safeTruncateDisplay(listName, 64),
    message: safeTruncateDisplay(rawRem.message || '', 220),
    openCount: Number.isFinite(rawRem.openCount) ? Math.max(0, Math.floor(rawRem.openCount)) : 0,
    totalCount: Number.isFinite(rawRem.totalCount) ? Math.max(0, Math.floor(rawRem.totalCount)) : 0
  }
}

function projectMacHomeTargetForPanel(rawTarget) {
  if (!rawTarget || typeof rawTarget !== 'object') {
    return {
      available: false,
      botName: 'mac 助手',
      botIdShort: null,
      botPaused: false,
      chatIdShort: null,
      title: 'Home',
      agent: null,
      hostId: 'local',
      reason: '本机 Mac 助手状态尚未就绪'
    }
  }
  return {
    available: Boolean(rawTarget.available === true && rawTarget.chatId),
    botName: safeTruncateDisplay(rawTarget.botName || 'mac 助手', 64),
    botIdShort: typeof rawTarget.botId === 'string' && rawTarget.botId ? `${rawTarget.botId.slice(0, 8)}…` : null,
    botPaused: Boolean(rawTarget.botPaused),
    chatIdShort: typeof rawTarget.chatId === 'string' && rawTarget.chatId ? `${rawTarget.chatId.slice(0, 8)}…` : null,
    title: safeTruncateDisplay(rawTarget.title || 'Home', 64),
    agent: typeof rawTarget.agent === 'string' ? rawTarget.agent.slice(0, 32) : null,
    hostId: 'local',
    reason: rawTarget.reason ? safeTruncateDisplay(rawTarget.reason, 220) : null
  }
}

/**
 * Projects raw single-source-of-truth board data into:
 * 1) `publicBoard`: strictly sanitized payload for the HTML panel (ZERO raw IDs, paths, or CSRF tokens!)
 * 2) `snapshotState`: worker-private opaque handle tables bound to `snapshotRev`
 */
export function projectBoardSnapshot(
  snapshot,
  {
    dispatches = [],
    writeOps = [],
    backendWriteCapabilities = null,
    backendMacHomeCapabilities = null,
    liveLocalWorkspaces = [],
    nowMs = Date.now(),
    home = homedir()
  } = {}
) {
  const data = snapshot?.data
  const obsStatus = data?.sources?.obsidian
  const obsState = obsStatus?.state
  if (snapshot?.ok === true && obsState === 'error' && obsStatus?.label === '任务目录不存在') {
    throw makeCodedError('source', 'vault_missing', { diagnosticReason: 'vault_missing' })
  }
  if (snapshot?.ok === true && obsState === 'permission_denied') {
    throw makeCodedError('source', 'vault_permission_denied', { diagnosticReason: 'vault_permission_denied' })
  }
  requireOK(
    snapshot?.ok === true &&
      ['ok', 'stale'].includes(obsState) &&
      Array.isArray(data.openTasks) &&
      data.openTasks.length <= 500,
    'source',
    'source_invalid'
  )
  requireOK(Array.isArray(data.decisionItems) && Number.isFinite(Date.parse(data.generatedAt)), 'source', 'source_invalid')

  const writeCaps =
    backendWriteCapabilities ||
    snapshot._backendWriteCapabilities ||
    normalizeBackendWriteCapabilities(snapshot)

  const macHomeCaps =
    backendMacHomeCapabilities ||
    snapshot._backendMacHomeCapabilities ||
    normalizeBackendMacHomeCapabilities(snapshot)

  const rawMacHomeTarget =
    data.macHomeTarget && typeof data.macHomeTarget === 'object'
      ? data.macHomeTarget
      : {
          available: false,
          botId: null,
          botName: 'mac 助手',
          botPaused: false,
          chatId: null,
          title: 'Home',
          agent: null,
          hostId: 'local',
          reason: '本机 Mac 助手状态尚未就绪'
        }
  const publicMacHomeTarget = projectMacHomeTargetForPanel(rawMacHomeTarget)

  const snapshotRev = generateOpaqueId('rev', 6)
  const decisions = new Set(data.decisionItems.filter((d) => d.kind === 'obsidian_task').map((d) => d.refId))

  const workspaceRoster = new Map()
  for (const w of Array.isArray(data.workspaces) ? data.workspaces : []) {
    if (typeof w?.id !== 'string' || !w.id.trim() || w.id.length > 4096) continue
    workspaceRoster.set(w.id, workspaceRoster.has(w.id) ? null : w)
  }
  const liveSeen = new Set()
  for (const w of Array.isArray(liveLocalWorkspaces) ? liveLocalWorkspaces : []) {
    if (typeof w?.id !== 'string' || !w.id.trim() || w.id.length > 4096) continue
    if (w.hostId && w.hostId !== 'local') continue
    if (liveSeen.has(w.id)) {
      workspaceRoster.set(w.id, null)
      continue
    }
    liveSeen.add(w.id)
    if (!workspaceRoster.has(w.id)) {
      workspaceRoster.set(w.id, w)
    }
  }

  const filterChoices = new Map()
  const tasksByKey = new Map()
  const sessionsByHandle = new Map()

  const latestMacDispatchBySource = new Map()
  for (const d of dispatches) {
    if (!d || d.kind !== 'mac_home' || !d.sourceKey) continue
    if (!latestMacDispatchBySource.has(d.sourceKey)) {
      latestMacDispatchBySource.set(d.sourceKey, d)
    }
  }

  const doneToday = Array.isArray(data.doneTodayTasks) ? data.doneTodayTasks.slice(0, 100) : []
  const doneTodayIds = new Set(doneToday.map((t) => t?.id).filter(Boolean))
  const recentDone = (Array.isArray(data.recentDoneTasks) ? data.recentDoneTasks : [])
    .filter((t) => t && !doneTodayIds.has(t.id))
    .slice(0, 30)
  const combinedTasks = [
    ...data.openTasks.map((t) => ({ ...t, _listGroup: 'open' })),
    ...doneToday.map((t) => ({ ...t, _listGroup: 'done_today' })),
    ...recentDone.map((t) => ({ ...t, _listGroup: 'done_recent' }))
  ]

  function registerSessionTarget(taskKey, spec) {
    const handle = sha256Hex(
      JSON.stringify({
        rev: snapshotRev,
        taskKey,
        kind: spec.sessionKind,
        terminalId: spec.terminalId || null,
        chatId: spec.chatId || null,
        orcaSessionId: spec.orcaSessionId || null,
        worktreeId: spec.worktreeId || null,
        origin: spec.origin || 'board'
      }),
      24
    )
    sessionsByHandle.set(handle, {
      handle,
      taskKey,
      ...spec
    })
    return handle
  }

  function resolveVerifiedSession(task, taskKey) {
    const ds = task.dispatchSummary
    const link = ds?.linkedExecution
    if (
      ds?.orcaReadable !== true ||
      link?.liveFound !== true ||
      link.node !== 'mac' ||
      !['correlation_id', 'explicit_link'].includes(link.matchMode)
    ) {
      return { groupKey: '', sessionPublic: null, sessionHandle: null }
    }

    let groupKey = ''
    let wsKind = 'worktree'
    if (typeof link.worktreeId === 'string' && link.worktreeId.trim()) {
      const w = workspaceRoster.get(link.worktreeId)
      if (w) {
        wsKind = w.kind === 'folder' || w.workspaceKind === 'folder-workspace' ? 'folder' : 'worktree'
        const wKey = sha256Hex(JSON.stringify(link.worktreeId))
        if (!filterChoices.has(link.worktreeId)) {
          const parts = [w.repo || w.project, w.name]
            .filter((v) => typeof v === 'string' && v.trim())
            .map((v) => v.trim().slice(0, 100))
          filterChoices.set(link.worktreeId, {
            key: wKey,
            label: [...new Set(parts)].join(' / ') || '未命名工作区',
            count: 0
          })
        }
        if (!task.done) filterChoices.get(link.worktreeId).count++
        groupKey = wKey
      }
    }

    const worktreeId = typeof link.worktreeId === 'string' && link.worktreeId.trim() ? link.worktreeId.trim() : null
    const chatId = typeof link.chatId === 'string' && link.chatId.trim() ? link.chatId.trim() : null
    const rawTerminal = typeof link.terminalId === 'string' ? link.terminalId.trim() : ''

    const hasRealTerminal = isRealTerminalHandle(rawTerminal) && Boolean(worktreeId)
    const structuredFromTerminal = ORCA_SESSION_PREFIX_RE.test(rawTerminal) ? extractOrcaSessionId(rawTerminal) : null
    const structuredFromExec = !hasRealTerminal ? extractOrcaSessionId(link.executionSessionId) : null
    const structuredFromTarget = link.targetKind === 'worktree_chat' ? extractOrcaSessionId(link.targetId) : null

    const isWorktreeChat =
      !hasRealTerminal &&
      ((link.targetKind === 'worktree_chat' && Boolean(structuredFromTarget) && Boolean(worktreeId)) ||
        (link.targetKind === 'bot_item' && Boolean(structuredFromTerminal || structuredFromExec)))

    const isWorkspaceOnly = !hasRealTerminal && !isWorktreeChat && link.targetKind === 'bot_item' && Boolean(worktreeId)

    const isBotChat =
      !hasRealTerminal &&
      !isWorktreeChat &&
      !isWorkspaceOnly &&
      Boolean(chatId) &&
      (link.targetKind === 'bot_chat' || link.targetKind === 'bot_item')

    if (!hasRealTerminal && !isWorktreeChat && !isWorkspaceOnly && !isBotChat) {
      return { groupKey, sessionPublic: null, sessionHandle: null }
    }

    const sessionKind = hasRealTerminal
      ? 'terminal'
      : isWorktreeChat
        ? 'worktree_chat'
        : isWorkspaceOnly
          ? 'workspace'
          : 'bot_chat'
    const locateScope =
      sessionKind === 'terminal'
        ? 'terminal_pane'
        : sessionKind === 'bot_chat'
          ? 'bot_chat_tab'
          : 'workspace_only'

    const safeTitle = safeTruncateDisplay(link.title || '', 160)
    const handle = registerSessionTarget(taskKey, {
      origin: 'board',
      sessionKind,
      targetKind: link.targetKind,
      terminalId: hasRealTerminal ? rawTerminal : null,
      expectedNativeSessionId: null,
      expectedAgent: typeof link.workerAgent === 'string' && link.workerAgent.trim() ? link.workerAgent.trim() : null,
      requireLiveAgent: hasRealTerminal && link.workerLiveness === 'live',
      orcaSessionId: isWorktreeChat ? structuredFromTarget || structuredFromTerminal || structuredFromExec : null,
      chatId: isBotChat ? chatId : null,
      botName: typeof link.botName === 'string' && link.botName.trim() ? link.botName.trim() : 'mac 助手',
      worktreeId,
      workspaceKind: wsKind,
      title: safeTitle,
      matchMode: link.matchMode,
      correlationId: typeof link.correlationId === 'string' ? link.correlationId : null
    })

    return {
      groupKey,
      sessionHandle: handle,
      sessionPublic: {
        handle,
        kind: sessionKind,
        locateScope,
        requiresCliBridge: false,
        label: safeTruncateDisplay(link.title || '关联会话', 80),
        statusLabel: safeTruncateDisplay(link.statusLabel || '', 40),
        matchMode: link.matchMode,
        correlationId: typeof link.correlationId === 'string' ? link.correlationId : null
      }
    }
  }

  const rows = []
  for (const t of combinedTasks) {
    requireOK(
      typeof t.done === 'boolean' &&
        typeof t.id === 'string' &&
        t.id.length > 0 &&
        t.id.length <= 512 &&
        typeof t.title === 'string' &&
        t.title.trim().length > 0 &&
        t.title.length <= 4096 &&
        typeof t.project === 'string' &&
        t.project.trim().length > 0 &&
        t.project.length <= 200,
      'source'
    )
    requireOK(
      ['me', 'follow', 'unassigned'].includes(t.ownerType) &&
        typeof t.blocked === 'boolean' &&
        typeof t.isHeld === 'boolean',
      'source'
    )

    const sourceKey = typeof t.sourceKey === 'string' && t.sourceKey ? t.sourceKey : t.id
    const receiptKey = computeStableReceiptKey(sourceKey)
    const taskKey = sha256Hex(
      JSON.stringify({ rev: snapshotRev, id: t.id, file: t.file || '', line: t.lineNumber || 0 }),
      20
    )

    const { groupKey, sessionPublic, sessionHandle } = resolveVerifiedSession(t, taskKey)
    const recMacDispatch = latestMacDispatchBySource.get(sourceKey) || null

    const allowedSessionHandles = new Set()
    if (sessionHandle) allowedSessionHandles.add(sessionHandle)

    const safeTitle = safeTruncateDisplay(t.title, 240)
    const safeProject = safeTruncateDisplay(t.project, 80)
    const safeOwnerDisplay = safeTruncateDisplay(t.ownerDisplay, 100)
    const safeOwnerRaw = safeTruncateDisplay(t.ownerRaw || t.ownerDisplay, 140)
    const safeWaiting = safeTruncateDisplay(t.waitingFor, 240)
    const safeNext = safeTruncateDisplay(t.nextAfterCondition, 240)
    const safeExplicitWaiting =
      typeof t.explicitWaitingFor === 'string' ? safeTruncateDisplay(t.explicitWaitingFor, 200) : ''
    const safeExplicitNext =
      typeof t.explicitNextAfterCondition === 'string' ? safeTruncateDisplay(t.explicitNextAfterCondition, 240) : ''
    const safeNextStep = safeTruncateDisplay(t.nextStep, 220)
    const safeStageNote = safeTruncateDisplay(t.stage || t.stageNote, 100)
    const safeLatestProgress = safeTruncateDisplay(t.latestProgress, 240)
    const safeBlockedReason = safeTruncateDisplay(t.blockedReason, 200)
    const safeUpdatedAt = safeTruncateDisplay(t.updatedAt, 60)
    const rawFileBase = typeof t.file === 'string' ? t.file.split(/[\\/]/).pop() || '' : ''
    const safeFile = safeTruncateDisplay(rawFileBase, 80)
    const safeLineNumber = Number.isInteger(t.lineNumber) && t.lineNumber > 0 ? t.lineNumber : null
    const safeDueDate = safeTruncateDisplay(t.dueDate, 24)
    const safeScheduledDate = safeTruncateDisplay(t.scheduledDate, 24)
    const safeDoneDate = safeTruncateDisplay(t.doneDate, 24)
    const safeDedupState = safeTruncateDisplay(t.dedupState || '', 32)
    const safeHoldReasons = Array.isArray(t.holdReasons)
      ? t.holdReasons
          .filter((x) => typeof x === 'string' && x.trim())
          .slice(0, 2)
          .map((x) => safeTruncateDisplay(x, 160))
      : []
    const safeDecisionReasons = Array.isArray(t.decisionReasons)
      ? t.decisionReasons
          .filter((x) => typeof x === 'string' && x.trim())
          .slice(0, 2)
          .map((x) => safeTruncateDisplay(x, 160))
      : []
    const safeProgressEvidence = Array.isArray(t.progressEvidence)
      ? t.progressEvidence
          .filter((ev) => ev && typeof ev.text === 'string' && ev.text.trim())
          .slice(0, 4)
          .map((ev) => ({
            label: safeTruncateDisplay(ev.label || ev.date || '', 40),
            text: safeTruncateDisplay(ev.text, 200)
          }))
      : []
    const safeConflicts = Array.isArray(t.conflicts)
      ? t.conflicts
          .filter((c) => c && !c.ignored)
          .slice(0, 3)
          .map((c) => ({
            fieldLabel: safeTruncateDisplay(c.fieldLabel || '字段', 40),
            summary: safeTruncateDisplay(c.summary || '', 160),
            obsidianValue: safeTruncateDisplay(c.obsidianValue || '', 100),
            reminderValue: safeTruncateDisplay(c.reminderValue || '', 100),
            hasRecommended: Boolean(c.recommendedAction)
          }))
      : []
    const safeReminderDates =
      t.linkedReminder && typeof t.linkedReminder === 'object'
        ? {
            shortTitle: safeTruncateDisplay(t.linkedReminder.shortTitle || t.linkedReminder.name || '', 100),
            dueDisplay: safeTruncateDisplay(t.linkedReminder.dueDisplay || t.linkedReminder.dueDate || '', 48),
            remindDisplay: t.linkedReminder.hasSeparateRemindTime
              ? safeTruncateDisplay(t.linkedReminder.remindDisplay || '', 48)
              : '',
            modifiedAt: safeTruncateDisplay(t.linkedReminder.modifiedAt || '', 40)
          }
        : null
    const ds = t.dispatchSummary && typeof t.dispatchSummary === 'object' ? t.dispatchSummary : null
    const le = ds?.linkedExecution && typeof ds.linkedExecution === 'object' ? ds.linkedExecution : null
    const dlv = le?.delivery && typeof le.delivery === 'object' ? le.delivery : null
    const backendLatest = ds?.latestDispatch && typeof ds.latestDispatch === 'object' ? ds.latestDispatch : null
    const safeDispatchDetail = ds
      ? {
          state: safeTruncateDisplay(ds.state || '', 40),
          stateLabel: safeTruncateDisplay(ds.stateLabel || '', 60),
          reusableCorrelationId:
            typeof ds.reusableCorrelationId === 'string' ? safeTruncateDisplay(ds.reusableCorrelationId, 32) : null,
          requiresResendConfirm: Boolean(ds.requiresResendConfirm),
          latestSentLabel: safeTruncateDisplay(ds.latestSentLabel || '', 48),
          latestDeliveredLabel: safeTruncateDisplay(ds.latestDeliveredLabel || '', 48),
          todaySentCount: Number.isFinite(ds.todaySentCount) ? Math.max(0, Math.floor(ds.todaySentCount)) : 0,
          orcaReadable: Boolean(ds.orcaReadable),
          linked: le
            ? {
                itemNumber: Number.isFinite(le.itemNumber) ? le.itemNumber : null,
                title: safeTruncateDisplay(le.title || '', 100),
                statusLabel: safeTruncateDisplay(le.statusLabel || '', 48),
                matchLabel: safeTruncateDisplay(le.matchLabel || '', 48),
                updatedAt: safeTruncateDisplay(le.updatedAt || '', 40),
                delivery: dlv
                  ? {
                      acceptanceLabel: safeTruncateDisplay(dlv.acceptanceLabel || '', 48),
                      buildRuntimeConsistentLabel: safeTruncateDisplay(dlv.buildRuntimeConsistentLabel || '', 48),
                      independentReviewLabel: safeTruncateDisplay(dlv.independentReviewLabel || '', 48),
                      artifactCount: Array.isArray(dlv.artifacts) ? dlv.artifacts.length : 0,
                      verification: safeTruncateDisplay(dlv.verification || '', 140),
                      remaining: safeTruncateDisplay(dlv.remaining || '', 140),
                      endedWithoutReceipt: Boolean(dlv.endedWithoutReceipt)
                    }
                  : null
              }
            : null
        }
      : null

    // Unified Mac Assistant dispatch badge/readback status for card UI (merges backend ledger + worker journal)
    const sameCorr = Boolean(
      recMacDispatch &&
        backendLatest &&
        recMacDispatch.correlationId &&
        backendLatest.correlationId &&
        recMacDispatch.correlationId.toLowerCase() === backendLatest.correlationId.toLowerCase()
    )
    const backendRb = backendLatest?.readback && typeof backendLatest.readback === 'object' ? backendLatest.readback : null
    const workerRb = recMacDispatch?.readback && typeof recMacDispatch.readback === 'object' ? recMacDispatch.readback : null
    const preferWorker = Boolean(
      recMacDispatch &&
        (!backendLatest ||
          (sameCorr && workerRb && !backendRb) ||
          Date.parse(recMacDispatch.updatedAt || 0) >= Date.parse(backendLatest.updatedAt || backendLatest.sentAt || 0))
    )
    const mergedSource = preferWorker ? recMacDispatch : null
    const mergedRb = sameCorr
      ? (backendRb?.deliveryStage === 'started_and_verified' ? backendRb : workerRb || backendRb)
      : mergedSource
        ? workerRb
        : backendRb
    const macDispatch = mergedSource
      ? {
          dispatchId: mergedSource.dispatchId,
          correlationId: mergedSource.correlationId,
          state:
            mergedRb?.deliveryStage === 'started_and_verified'
              ? 'started_and_verified'
              : mergedSource.state,
          targetBotName: safeTruncateDisplay(mergedSource.targetBotName || 'mac 助手', 64),
          targetBotIdShort: mergedSource.targetBotId ? `${mergedSource.targetBotId.slice(0, 8)}…` : null,
          targetChatIdShort: mergedSource.targetChatId ? `${mergedSource.targetChatId.slice(0, 8)}…` : null,
          deliveryStage: mergedRb?.deliveryStage || null,
          liveState: mergedRb?.liveState || null,
          correlationMatched: Boolean(mergedRb?.correlationMatched),
          targetVerified: Boolean(mergedRb?.targetVerified),
          verifiedAt: mergedRb?.verifiedAt || mergedSource.updatedAt || null,
          requestIdShort: mergedSource.requestId ? `${mergedSource.requestId.slice(0, 14)}…` : null,
          turnIdShort: mergedSource.turnId ? `${mergedSource.turnId.slice(0, 14)}…` : null,
          needsReadback:
            (mergedSource.state === 'unknown_receipt' || mergedRb?.deliveryStage === 'not_found_in_readback') &&
            !mergedRb?.correlationMatched,
          errorMessage: mergedSource.errorMessage ? safeTruncateDisplay(mergedSource.errorMessage, 180) : null
        }
      : backendLatest && backendLatest.correlationId
        ? {
            dispatchId: backendLatest.dispatchId || backendLatest.correlationId,
            correlationId: backendLatest.correlationId,
            state:
              mergedRb?.deliveryStage === 'started_and_verified'
                ? 'started_and_verified'
                : backendLatest.status || 'delivered',
            targetBotName: safeTruncateDisplay(backendLatest.botName || backendLatest.targetBotName || 'mac 助手', 64),
            targetBotIdShort:
              backendLatest.botId || mergedRb?.botId
                ? `${String(backendLatest.botId || mergedRb.botId).slice(0, 8)}…`
                : publicMacHomeTarget.botIdShort,
            targetChatIdShort:
              backendLatest.chatId || backendLatest.targetChatId || mergedRb?.chatId
                ? `${String(backendLatest.chatId || backendLatest.targetChatId || mergedRb.chatId).slice(0, 8)}…`
                : publicMacHomeTarget.chatIdShort,
            deliveryStage: mergedRb?.deliveryStage || null,
            liveState: mergedRb?.liveState || null,
            correlationMatched: Boolean(mergedRb?.correlationMatched),
            targetVerified: Boolean(mergedRb?.targetVerified),
            verifiedAt: mergedRb?.verifiedAt || backendLatest.updatedAt || backendLatest.sentAt || null,
            requestIdShort:
              backendLatest.requestId || backendLatest.receipt?.requestId
                ? `${String(backendLatest.requestId || backendLatest.receipt.requestId).slice(0, 14)}…`
                : null,
            turnIdShort:
              backendLatest.turnId || backendLatest.receipt?.turnId
                ? `${String(backendLatest.turnId || backendLatest.receipt.turnId).slice(0, 14)}…`
                : null,
            needsReadback:
              (backendLatest.status === 'unknown_receipt' || mergedRb?.deliveryStage === 'not_found_in_readback') &&
              !mergedRb?.correlationMatched,
            errorMessage: backendLatest.error ? safeTruncateDisplay(backendLatest.error, 180) : null
          }
        : null

    tasksByKey.set(taskKey, {
      taskKey,
      receiptKey,
      id: t.id,
      sourceKey,
      kind: t.kind || 'todo',
      file: safeFile,
      lineNumber: safeLineNumber,
      title: t.title,
      formerTitles: Array.isArray(t.formerTitles) ? t.formerTitles : [],
      project: t.project,
      done: Boolean(t.done),
      isHeld: Boolean(t.isHeld),
      doneDate: typeof t.doneDate === 'string' ? t.doneDate : null,
      dueDate: typeof t.dueDate === 'string' ? t.dueDate : null,
      ownerDisplay: safeOwnerDisplay,
      owners: Array.isArray(t.owners) ? t.owners : [],
      blockHash: typeof t.blockHash === 'string' ? t.blockHash : null,
      fileHash: typeof t.fileHash === 'string' ? t.fileHash : null,
      actionState: typeof t.actionState === 'string' ? t.actionState : 'active',
      actionStateLabel: safeTruncateDisplay(t.actionStateLabel, 80),
      waitingFor: safeWaiting,
      nextAfterCondition: safeNext,
      explicitWaitingFor: safeExplicitWaiting,
      explicitNextAfterCondition: safeExplicitNext,
      nextStep: safeNextStep,
      latestProgress: safeLatestProgress,
      blockedReason: safeBlockedReason,
      holdReasons: safeHoldReasons,
      decisionReasons: safeDecisionReasons,
      reminderLinkState: typeof t.reminderLinkState === 'string' ? t.reminderLinkState : 'none',
      linkedReminderId: typeof t.linkedReminder?.id === 'string' ? t.linkedReminder.id : null,
      linkedReminderHash: typeof t.linkedReminderHash === 'string' ? t.linkedReminderHash : null,
      dispatchSummary: ds,
      sessionHandle: sessionHandle || null,
      allowedSessionHandles
    })

    const rawCloseout = t.latestCloseout && typeof t.latestCloseout === 'object' ? t.latestCloseout : null
    const safeLatestCloseout = rawCloseout
      ? {
          kind: rawCloseout.kind === 'backfill' ? 'backfill' : 'close',
          kindLabel: safeTruncateDisplay(rawCloseout.kindLabel || '关单记录', 24),
          recordedAt: safeTruncateDisplay(rawCloseout.recordedAt || '', 32),
          sourceLabel: safeTruncateDisplay(rawCloseout.sourceLabel || '', 24),
          context: safeTruncateDisplay(rawCloseout.context || '', 80),
          actualDoneDate: safeTruncateDisplay(rawCloseout.actualDoneDate || '', 20),
          text: safeTruncateDisplay(rawCloseout.text || rawCloseout.rawText || '', 240)
        }
      : null

    rows.push({
      taskKey,
      receiptKey,
      done: Boolean(t.done),
      completedToday: Boolean(t.completedToday),
      doneGroup: t._listGroup === 'done_recent' ? 'recent' : t._listGroup === 'done_today' ? 'today' : '',
      latestCloseout: safeLatestCloseout,
      title: safeTitle,
      project: safeProject,
      file: safeFile,
      lineNumber: safeLineNumber,
      updatedAt: safeUpdatedAt,
      owner: t.ownerType,
      who: safeOwnerDisplay,
      ownerRaw: safeOwnerRaw,
      due: safeTruncateDisplay(t.dueLabel, 80),
      dueDate: safeDueDate,
      scheduledDate: safeScheduledDate,
      doneDate: safeDoneDate,
      bucket: safeTruncateDisplay(t.dueBucket, 40),
      blocked: t.blocked,
      blockedReason: safeBlockedReason,
      held: t.isHeld,
      holdReasons: safeHoldReasons,
      decision: decisions.has(t.id),
      decisionReasons: safeDecisionReasons,
      state: safeTruncateDisplay(t.actionStateLabel, 80),
      actionState: safeTruncateDisplay(t.actionState || 'active', 40),
      stageNote: safeStageNote,
      waiting: safeWaiting,
      next: safeNext,
      explicitWaitingFor: safeExplicitWaiting,
      explicitNextAfterCondition: safeExplicitNext,
      nextStep: safeNextStep,
      latestProgress: safeLatestProgress,
      progressEvidence: safeProgressEvidence,
      dedupState: safeDedupState,
      reminderDates: safeReminderDates,
      conflicts: safeConflicts,
      dispatchDetail: safeDispatchDetail,
      macDispatch,
      group: groupKey,
      canEdit: (t.kind || 'todo') === 'todo' && Boolean(t.blockHash),
      canEditProgressAndOwner:
        writeCaps.supportsControlledUpdate === true && (t.kind || 'todo') === 'todo' && Boolean(t.blockHash),
      canCloseoutBackfill:
        writeCaps.supportsCloseoutBackfill === true && (t.kind || 'todo') === 'todo' && Boolean(t.blockHash),
      supportedWriteFields: writeCaps.supportedFields,
      reminderLinkState: safeTruncateDisplay(t.reminderLinkState || 'none', 40),
      session: sessionPublic,
      candidateCount: Array.isArray(t.dispatchSummary?.candidateExecutions)
        ? t.dispatchSummary.candidateExecutions.length
        : 0
    })
  }

  const options = [...filterChoices.values()]
    .filter((o) => o.count > 0)
    .sort((a, b) => a.label.localeCompare(b.label, 'zh-CN') || a.key.localeCompare(b.key))
  requireOK(new Set(options.map((w) => w.key)).size === options.length, 'source')

  const taskLocation = projectTaskLocationForPanel(data.taskLocation, home)
  const remindersStatus = projectRemindersStatusForPanel(data.sources?.reminders, taskLocation.remindersListName)

  const publicBoard = {
    snapshotRev,
    mode: 'bridge',
    identityMode:
      typeof snapshot?._backendIdentityMode === 'string' && ALLOWED_IDENTITY_MODES.includes(snapshot._backendIdentityMode)
        ? snapshot._backendIdentityMode
        : null,
    writeCapabilities: writeCaps,
    macHomeCapabilities: macHomeCaps,
    macHomeTarget: publicMacHomeTarget,
    taskLocation,
    remindersStatus,
    activeReceipts: summarizeActiveReceipts(writeOps, nowMs),
    recentWriteOps: summarizeRecentWriteOps(writeOps, nowMs),
    rows,
    options,
    stale: obsState === 'stale',
    at: new Date(data.generatedAt).toISOString()
  }
  requireOK(Buffer.byteLength(JSON.stringify(publicBoard)) < 768 * 1024, 'source')

  return {
    publicBoard,
    snapshotState: {
      snapshotRev,
      createdAt: Date.now(),
      backendWriteCapabilities: writeCaps,
      backendMacHomeCapabilities: macHomeCaps,
      macHomeTarget: rawMacHomeTarget,
      tasksByKey,
      sessionsByHandle
    }
  }
}
