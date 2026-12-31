import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { REMINDERS_LIST_NAME } from './src/config.mjs'
import {
  buildNormalizedReminderTitle,
  executeReminderWrite,
  probeRemindersAuthStatus
} from './src/writes/reminders-writer.mjs'

export const PINNED_SERVER_HASH = '0fc3706ae113c8cb73933053297a2bac7c0110e5a4381cfd11ebb041b2042498'
const MAX_SERVER_BYTES = 160 * 1024 * 1024
const MAX_NODE_BYTES = 512 * 1024 * 1024
const BOOTSTRAP_LOCK_STALE_MS = 30_000

export const SAMPLE_PROJECT_NAME = '示例甲'
export const SAMPLE_TASK_FILE = 'demo-a.md'
export const SAMPLE_TASK_TITLE = '【示例任务】验证本地看板：体验新建、编辑与标记完成'
export const SAMPLE_REMINDER_TITLE = buildNormalizedReminderTitle(SAMPLE_PROJECT_NAME, SAMPLE_TASK_TITLE)
export const SAMPLE_REMINDER_BODY = '当前处理人：本人。用于演示新建、编辑与完成任务（可随时修改或标记完成）。'

const SAMPLE_TASK_MD = `# ${SAMPLE_PROJECT_NAME}

## 待办

- [ ] ${SAMPLE_TASK_TITLE}
  - 当前处理人：本人
  - 当前状态：进行中
  - 在等什么：体验点击「新建任务」或直接修改本条内容
  - 达到条件后的下一步：试试「更新任务」和「完成…」（完成后可在 10 秒内或「操作历史」撤销）
`

// Strict whitelist of packaged release files staged from verified plugin bundle into persistent ~/.workboard-live/backend
export const BACKEND_RELEASE_FILES = Object.freeze([
  'package.json',
  'pair.mjs',
  'native/PersonalWorkBoard.swift',
  'scripts/build-app.sh',
  'scripts/lint.mjs',
  'src/actions.mjs',
  'src/aggregator.mjs',
  'src/config.mjs',
  'src/identity.mjs',
  'src/public/app.css',
  'src/public/app.js',
  'src/public/index.html',
  'src/server.mjs',
  'src/sources/knowledge.mjs',
  'src/sources/obsidian.mjs',
  'src/sources/orca.mjs',
  'src/sources/pipeline-mirror.mjs',
  'src/sources/reconcile.mjs',
  'src/sources/reminders.mjs',
  'src/utils/dates.mjs',
  'src/utils/delivery-receipt.mjs',
  'src/utils/dispatch-identity.mjs',
  'src/writes/conflict-service.mjs',
  'src/writes/controlled-update-service.mjs',
  'src/writes/obsidian-writer.mjs',
  'src/writes/reminders-writer.mjs',
  'src/writes/store.mjs',
  'src/writes/task-status-service.mjs'
])

function shortHash(hex) {
  return `${hex.slice(0, 8)}…${hex.slice(-6)}`
}

function fail(code, message) {
  const err = new Error(message)
  err.code = code
  throw err
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err?.code === 'EPERM'
  }
}

function sleepSync(ms) {
  const buf = new Int32Array(new SharedArrayBuffer(4))
  Atomics.wait(buf, 0, 0, ms)
}

function ensurePrivatePairDir(home = homedir()) {
  const pairDir = join(home, '.workboard-live')
  mkdirSync(pairDir, { mode: 0o700, recursive: true })
  const dirStat = statSync(pairDir)
  if (realpathSync(pairDir) !== pairDir || !dirStat.isDirectory()) {
    fail('UNSAFE_PAIR_DIR', `配对目录必须为真实目录（非软链接）：${pairDir}`)
  }
  if (dirStat.uid !== process.getuid() || (dirStat.mode & 0o077)) {
    fail(
      'UNSAFE_PAIR_DIR',
      `配对目录权限不安全（需归当前用户所有且仅本人可访问 0700）：${pairDir}。请先运行：chmod 700 ~/.workboard-live`
    )
  }
  return pairDir
}

function writePrivateJsonAtomic(dir, fileName, data) {
  const target = join(dir, fileName)
  let existingStat = null
  try {
    existingStat = lstatSync(target)
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err
  }
  if (existingStat && (existingStat.isSymbolicLink() || existingStat.isDirectory())) {
    fail('UNSAFE_PAIR_FILE', `检测到已有路径为软链接或目录，已拒绝覆盖：${target}`)
  }
  const tmp = join(dir, `${fileName}.${randomUUID()}.tmp`)
  writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
  renameSync(tmp, target)
  return target
}

function readPrivateJson(dir, fileName) {
  const target = join(dir, fileName)
  if (!existsSync(target)) return null
  const ls = lstatSync(target)
  if (ls.isSymbolicLink() || !ls.isFile()) {
    fail('UNSAFE_PAIR_FILE', `配置文件不可为软链接或目录：${target}`)
  }
  const s = statSync(target)
  if (realpathSync(target) !== target || s.uid !== process.getuid() || (s.mode & 0o077)) {
    fail('UNSAFE_PAIR_FILE', `配置文件权限不安全（需 0600 私有）：${target}`)
  }
  try {
    return JSON.parse(readFileSync(target, 'utf8'))
  } catch {
    fail('PAIR_INVALID', `配置文件 JSON 格式无效：${target}`)
  }
}

async function withBootstrapLock(pairDir, fn, { timeoutMs = 8000, staleMs = BOOTSTRAP_LOCK_STALE_MS } = {}) {
  const lockPath = join(pairDir, 'bootstrap.lock')
  const token = randomUUID()
  const deadline = Date.now() + timeoutMs
  let acquired = false

  while (Date.now() <= deadline) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600)
      try {
        writeFileSync(fd, JSON.stringify({ pid: process.pid, createdAtMs: Date.now(), token }) + '\n', 'utf8')
      } finally {
        closeSync(fd)
      }
      acquired = true
      break
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err
      let stale = false
      try {
        const st = statSync(lockPath)
        let meta = null
        try {
          meta = JSON.parse(readFileSync(lockPath, 'utf8'))
        } catch {
          meta = null
        }
        const createdMs = Number.isFinite(meta?.createdAtMs) ? meta.createdAtMs : st.mtimeMs
        const deadPid = Number.isInteger(meta?.pid) && meta.pid !== process.pid && !isPidAlive(meta.pid)
        stale = Date.now() - createdMs > staleMs || deadPid
      } catch (statErr) {
        if (statErr?.code === 'ENOENT') continue
      }
      if (stale) {
        const reclaim = `${lockPath}.reclaim.${process.pid}.${randomUUID().slice(0, 8)}`
        try {
          renameSync(lockPath, reclaim)
          try {
            unlinkSync(reclaim)
          } catch {
            // ignore
          }
          continue
        } catch {
          // lost reclaim race; wait briefly
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 40))
    }
  }

  if (!acquired) {
    fail('BOOTSTRAP_LOCK_BUSY', '另一个初始化进程正在执行中，请稍后重试')
  }

  try {
    return await fn()
  } finally {
    try {
      const cur = JSON.parse(readFileSync(lockPath, 'utf8'))
      if (cur?.token === token) unlinkSync(lockPath)
    } catch {
      // ignore cleanup errors
    }
  }
}

function hashPinnedFile(filePath, { label, allowRootOwner = false, maxBytes = MAX_SERVER_BYTES } = {}) {
  let s
  try {
    s = statSync(filePath)
  } catch {
    fail('FILE_MISSING', `${label} 不存在：${filePath}`)
  }
  const real = realpathSync(filePath)
  if (real !== filePath) {
    fail('SYMLINK_REJECTED', `${label} 必须为真实路径（非软链接）：${filePath}`)
  }
  if (!s.isFile()) {
    fail('NOT_A_FILE', `${label} 不是普通文件：${filePath}`)
  }
  const uid = process.getuid()
  const ownerOk = s.uid === uid || (allowRootOwner && s.uid === 0)
  if (!ownerOk) {
    fail(
      'BAD_OWNER',
      `${label} 所有者不符合安全要求（uid=${s.uid}，期望当前用户 ${uid}${allowRootOwner ? ' 或 root(0)' : ''}）：${filePath}`
    )
  }
  if (s.mode & 0o022) {
    fail(
      'UNSAFE_PERMISSIONS',
      `${label} 不可由组或其他用户写入（当前权限 ${(s.mode & 0o777).toString(8)}）；请执行 chmod go-w 后重试：${filePath}`
    )
  }
  if (s.size >= maxBytes) {
    fail('FILE_TOO_LARGE', `${label} 文件大小超出限制（${s.size} >= ${maxBytes}）：${filePath}`)
  }
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

export function resolveVaultPaths(env = process.env, home = homedir()) {
  const vaultDir = resolve(env.BOARD_VAULT_DIR || join(home, 'work', 'WorkboardVault'))
  const tasksDir = join(vaultDir, 'tasks')
  return { vaultDir, tasksDir }
}

function listTaskMarkdownFiles(tasksDir) {
  if (!existsSync(tasksDir)) return []
  return readdirSync(tasksDir)
    .filter((f) => /\.md$/i.test(f) && f !== 'README.md' && f !== 'project-task-context.md')
    .sort()
}

function ensureSampleReminderMapping(tasksDir, reminderName = SAMPLE_REMINDER_TITLE, taskTitle = SAMPLE_TASK_TITLE) {
  const mapPath = join(tasksDir, 'reminder-map.json')
  let mapObj = {}
  if (existsSync(mapPath)) {
    try {
      const ls = lstatSync(mapPath)
      if (ls.isSymbolicLink() || !ls.isFile()) return false
      const parsed = JSON.parse(readFileSync(mapPath, 'utf8'))
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        mapObj = parsed
      }
    } catch {
      return false
    }
  }
  if (Object.prototype.hasOwnProperty.call(mapObj, reminderName)) {
    return false
  }
  mapObj[reminderName] = taskTitle
  const tmp = `${mapPath}.${randomUUID()}.tmp`
  writeFileSync(tmp, JSON.stringify(mapObj, null, 2) + '\n', { encoding: 'utf8', mode: 0o644, flag: 'wx' })
  renameSync(tmp, mapPath)
  return true
}

/**
 * Initializes `tasks/demo-a.md` ONLY when the vault tasks directory does not exist
 * or contains zero task markdown files. Uses atomic `wx` flag so existing tasks/config
 * are NEVER overwritten.
 */
export function ensureSampleVault({ env = process.env, home = homedir() } = {}) {
  const { vaultDir, tasksDir } = resolveVaultPaths(env, home)
  mkdirSync(tasksDir, { recursive: true })
  const existing = listTaskMarkdownFiles(tasksDir)
  if (existing.length > 0) {
    return {
      action: 'preserved',
      vaultDir,
      tasksDir,
      existingCount: existing.length,
      sampleFile: null
    }
  }
  const sampleFile = join(tasksDir, SAMPLE_TASK_FILE)
  writeFileSync(sampleFile, SAMPLE_TASK_MD, { encoding: 'utf8', mode: 0o644, flag: 'wx' })
  return {
    action: 'created_sample',
    vaultDir,
    tasksDir,
    existingCount: 0,
    sampleFile,
    sampleTitle: SAMPLE_TASK_TITLE
  }
}

/**
 * Copies ONLY the whitelisted release files from the verified plugin package's bundled
 * `local-board-backend/` into a user-private persistent directory (`~/.workboard-live/backend`),
 * verifying `src/server.mjs` SHA-256 both before and after staging and preserving any `.run/` data.
 */
export function stageVerifiedBackend({
  sourceDir = realpathSync(new URL('.', import.meta.url)),
  targetDir
} = {}) {
  if (!targetDir) fail('INVALID_TARGET', '缺少目标后端目录')
  const realSource = realpathSync(sourceDir)
  const srcServerPath = join(realSource, 'src', 'server.mjs')
  const srcServerHash = hashPinnedFile(srcServerPath, {
    label: '发行包后端入口 src/server.mjs',
    allowRootOwner: false,
    maxBytes: MAX_SERVER_BYTES
  })
  if (srcServerHash !== PINNED_SERVER_HASH) {
    fail(
      'SERVER_HASH_MISMATCH',
      `发行包后端指纹不匹配（当前 ${shortHash(srcServerHash)}，期望 ${shortHash(PINNED_SERVER_HASH)}）`
    )
  }

  mkdirSync(targetDir, { mode: 0o700, recursive: true })
  const realTarget = realpathSync(targetDir)
  const targetStat = statSync(realTarget)
  if (!targetStat.isDirectory() || targetStat.uid !== process.getuid() || (targetStat.mode & 0o077)) {
    fail('UNSAFE_BACKEND_DIR', `持久化后端目录权限不安全（需当前用户 0700）：${realTarget}`)
  }

  for (const rel of BACKEND_RELEASE_FILES) {
    const srcFile = join(realSource, rel)
    const ls = lstatSync(srcFile)
    if (ls.isSymbolicLink() || !ls.isFile()) {
      fail('SYMLINK_REJECTED', `发行包文件不可为软链接：${rel}`)
    }
    const dstFile = join(realTarget, rel)
    mkdirSync(dirname(dstFile), { mode: 0o700, recursive: true })
    try {
      const dstLs = lstatSync(dstFile)
      if (dstLs.isSymbolicLink() || dstLs.isDirectory()) {
        fail('UNSAFE_BACKEND_DIR', `目标路径为软链接或目录，已拒绝覆盖：${dstFile}`)
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err
    }
    const tmp = `${dstFile}.${randomUUID().slice(0, 8)}.tmp`
    copyFileSync(srcFile, tmp)
    renameSync(tmp, dstFile)
  }

  const dstServerHash = hashPinnedFile(join(realTarget, 'src', 'server.mjs'), {
    label: '持久化后端入口 src/server.mjs',
    allowRootOwner: false,
    maxBytes: MAX_SERVER_BYTES
  })
  if (dstServerHash !== PINNED_SERVER_HASH) {
    fail('SERVER_HASH_MISMATCH', '持久化后端写后指纹校验失败')
  }

  return {
    boardDir: realTarget,
    serverHash: dstServerHash,
    fileCount: BACKEND_RELEASE_FILES.length
  }
}

export function inspectPairStatus({
  boardDir = realpathSync(new URL('.', import.meta.url)),
  execPath = process.execPath,
  env = process.env,
  home = homedir()
} = {}) {
  const pairDir = join(home, '.workboard-live')
  const pairFile = join(pairDir, 'pair.json')
  const firstRunFile = join(pairDir, 'first-run.json')
  const serverPath = join(boardDir, 'src', 'server.mjs')
  const { vaultDir, tasksDir } = resolveVaultPaths(env, home)

  let serverHash = null
  let serverHashMatches = false
  let serverError = null
  try {
    serverHash = hashPinnedFile(serverPath, { label: '后端入口 src/server.mjs', maxBytes: MAX_SERVER_BYTES })
    serverHashMatches = serverHash === PINNED_SERVER_HASH
  } catch (err) {
    serverError = err.message
  }

  let pairExists = false
  let pairValid = false
  let pairMatchesCurrent = false
  let pairError = null
  let currentPair = null
  if (existsSync(pairFile)) {
    pairExists = true
    try {
      for (const item of [pairDir, pairFile]) {
        const s = statSync(item)
        if (realpathSync(item) !== item || s.uid !== process.getuid() || (s.mode & 0o077)) {
          fail('UNSAFE_PAIR_FILE', `配对文件权限或软链接不合规：${item}`)
        }
      }
      currentPair = JSON.parse(readFileSync(pairFile, 'utf8'))
      pairValid = Boolean(
        currentPair &&
          typeof currentPair.boardDir === 'string' &&
          typeof currentPair.nodeBin === 'string' &&
          /^[a-f0-9]{64}$/.test(currentPair.nodeHash || '')
      )
      const realNode = realpathSync(execPath)
      pairMatchesCurrent = Boolean(pairValid && currentPair.boardDir === boardDir && currentPair.nodeBin === realNode)
    } catch (err) {
      pairError = err.message
    }
  }

  let firstRun = null
  if (existsSync(firstRunFile)) {
    try {
      firstRun = readPrivateJson(pairDir, 'first-run.json')
    } catch {
      firstRun = null
    }
  }

  const tasksDirExists = existsSync(tasksDir)
  const taskFiles = listTaskMarkdownFiles(tasksDir)

  return {
    boardDir,
    nodeBin: realpathSync(execPath),
    serverHash,
    expectedServerHash: PINNED_SERVER_HASH,
    serverHashMatches,
    serverError,
    pairFile,
    pairExists,
    pairValid,
    pairMatchesCurrent,
    pairError,
    firstRun,
    vaultDir,
    tasksDir,
    tasksDirExists,
    taskFileCount: taskFiles.length
  }
}

export function pairBackend({
  boardDir = realpathSync(new URL('.', import.meta.url)),
  execPath = process.execPath,
  initSample = false,
  env = process.env,
  home = homedir()
} = {}) {
  const realBoardDir = realpathSync(boardDir)
  const nodeBin = realpathSync(execPath)
  if (!nodeBin.endsWith('/bin/node')) {
    fail('INVALID_NODE_PATH', `Node 真实路径必须以 /bin/node 结尾，当前为：${nodeBin}`)
  }

  const serverPath = join(realBoardDir, 'src', 'server.mjs')
  const serverHash = hashPinnedFile(serverPath, {
    label: '后端入口 src/server.mjs',
    allowRootOwner: false,
    maxBytes: MAX_SERVER_BYTES
  })
  if (serverHash !== PINNED_SERVER_HASH) {
    fail(
      'SERVER_HASH_MISMATCH',
      `后端 src/server.mjs 指纹不匹配（当前 ${shortHash(serverHash)}，期望 ${shortHash(PINNED_SERVER_HASH)}）。请确认后端与插件来自同一发布版本且未被修改。`
    )
  }

  const nodeHash = hashPinnedFile(nodeBin, {
    label: 'Node 可执行文件',
    allowRootOwner: true,
    maxBytes: MAX_NODE_BYTES
  })

  const pairDir = ensurePrivatePairDir(home)
  const pairFile = join(pairDir, 'pair.json')
  let existingStat = null
  try {
    existingStat = lstatSync(pairFile)
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err
  }
  if (existingStat && (existingStat.isSymbolicLink() || existingStat.isDirectory())) {
    fail('UNSAFE_PAIR_FILE', `检测到已有配对路径为软链接或目录，已拒绝覆盖：${pairFile}。请手动检查并清理后重试。`)
  }

  const payload = { boardDir: realBoardDir, nodeBin, nodeHash }
  const tmp = join(pairDir, randomUUID())
  writeFileSync(tmp, JSON.stringify(payload), { mode: 0o600, flag: 'wx' })
  renameSync(tmp, pairFile)

  let vaultResult = null
  if (initSample) {
    vaultResult = ensureSampleVault({ env, home })
  } else {
    const { vaultDir, tasksDir } = resolveVaultPaths(env, home)
    const exists = existsSync(tasksDir)
    const existing = listTaskMarkdownFiles(tasksDir)
    vaultResult = {
      action: exists ? 'existing' : 'missing',
      vaultDir,
      tasksDir,
      existingCount: existing.length,
      sampleFile: null
    }
  }

  const looksManagedByOrca = /[/\\](plugins-installed|Application Support\/orca\/plugins)[/\\]/i.test(realBoardDir)

  return {
    pairFile,
    pair: payload,
    serverHash,
    vaultResult,
    looksManagedByOrca
  }
}

async function tryCreateSampleReminderOnce({
  tasksDir,
  remindersListName = REMINDERS_LIST_NAME,
  reminderProbeFn = probeRemindersAuthStatus,
  reminderCreateFn = executeReminderWrite,
  platform = process.platform
} = {}) {
  if (platform !== 'darwin') {
    return {
      state: 'skipped_non_mac',
      authStatus: null,
      reminderId: null,
      message: '当前非 macOS 环境，跳过 Mac 提醒事项创建'
    }
  }

  const probe = await reminderProbeFn()
  if (!probe || !probe.authorized || probe.authStatus !== 3) {
    return {
      state: 'deferred_unauthorized',
      authStatus: probe?.authStatus ?? null,
      reminderId: null,
      message: 'Mac 提醒事项尚未授权，已保留 Markdown 示例任务并在看板提供授权入口'
    }
  }

  try {
    const res = await reminderCreateFn(
      {
        listName: remindersListName,
        op: 'create',
        setName: SAMPLE_REMINDER_TITLE,
        setBody: SAMPLE_REMINDER_BODY,
        createListIfMissing: true,
        idempotent: true
      },
      { allowedListName: remindersListName }
    )
    ensureSampleReminderMapping(tasksDir, SAMPLE_REMINDER_TITLE, SAMPLE_TASK_TITLE)
    return {
      state: res.alreadyExists ? 'already_exists' : 'created',
      authStatus: 3,
      reminderId: res.after?.id || null,
      message: res.alreadyExists
        ? '对应示例 Mac 提醒已存在（去重复用，未重复创建）'
        : '已同步创建 1 条与示例任务唯一对应的 Mac 提醒'
    }
  } catch (err) {
    if (err?.code === 'permission_denied') {
      return {
        state: 'deferred_unauthorized',
        authStatus: 2,
        reminderId: null,
        message: 'Mac 提醒事项权限不足，可继续使用看板并在面板点击授权入口'
      }
    }
    return {
      state: 'failed',
      authStatus: probe?.authStatus ?? null,
      reminderId: null,
      message: `创建示例 Mac 提醒失败（不影响看板使用）：${err?.message || err}`
    }
  }
}

/**
 * Idempotent, concurrency-safe first-run bootstrap executed from verified packaged release artifacts:
 * - Preserves existing `pair.json`, backend directory, tasks, and reminders (upgrade / repeat-open safe).
 * - Stages verified release files to `~/.workboard-live/backend` and pairs via `pairBackend` ONLY when unpaired.
 * - Creates ONE eye-catching「本人」sample task (+ 1 matching Mac Reminder if authorized) ONLY when first-run
 *   has never initialized AND the tasks directory is empty.
 */
export async function bootstrapFirstRun({
  sourceDir = realpathSync(new URL('.', import.meta.url)),
  execPath = process.execPath,
  env = process.env,
  home = homedir(),
  platform = process.platform,
  remindersListName = REMINDERS_LIST_NAME,
  reminderProbeFn = probeRemindersAuthStatus,
  reminderCreateFn = executeReminderWrite
} = {}) {
  if (platform !== 'darwin') {
    fail('PLATFORM_UNSUPPORTED', '仅支持 macOS 运行环境')
  }

  const pairDir = ensurePrivatePairDir(home)
  return withBootstrapLock(pairDir, async () => {
    const pairFile = join(pairDir, 'pair.json')
    const existingFirstRun = readPrivateJson(pairDir, 'first-run.json')
    const { vaultDir, tasksDir } = resolveVaultPaths(env, home)

    // 1. Existing pair.json -> preserve old config, directory, tasks, and reminders untouched!
    if (existsSync(pairFile)) {
      const existingPair = readPrivateJson(pairDir, 'pair.json')
      if (
        !existingPair ||
        typeof existingPair.boardDir !== 'string' ||
        typeof existingPair.nodeBin !== 'string' ||
        !/^[a-f0-9]{64}$/.test(existingPair.nodeHash || '')
      ) {
        fail('PAIR_INVALID', '现有 ~/.workboard-live/pair.json 格式无效，已停止自动初始化以保护旧配置')
      }
      if (!existingFirstRun) {
        writePrivateJsonAtomic(pairDir, 'first-run.json', {
          schemaVersion: 1,
          initialized: true,
          mode: 'existing_pair_preserved',
          sampleCreated: false,
          sampleReminderState: 'skipped_existing_pair',
          initializedAt: new Date().toISOString()
        })
      }
      return {
        ok: true,
        mode: 'existing_pair_preserved',
        pair: existingPair,
        sampleCreated: false,
        sampleReminderState: existingFirstRun?.sampleReminderState || 'skipped_existing_pair',
        vaultDir,
        tasksDir
      }
    }

    // 2. Clean first-run -> stage verified packaged backend into ~/.workboard-live/backend & pair
    const staged = stageVerifiedBackend({
      sourceDir,
      targetDir: join(pairDir, 'backend')
    })
    const paired = pairBackend({
      boardDir: staged.boardDir,
      execPath,
      initSample: false,
      env,
      home
    })

    // 3. First-run sample creation: ONLY if never initialized before AND tasksDir is empty!
    mkdirSync(tasksDir, { recursive: true })
    const existingTaskFiles = listTaskMarkdownFiles(tasksDir)
    let sampleCreated = false
    let sampleFile = null
    let sampleReminder = {
      state: 'skipped_existing_vault',
      authStatus: null,
      reminderId: null,
      message: '检测到既有任务或历史初始化记录，已原样保留，未重复创建示例'
    }

    if (!existingFirstRun?.initialized && existingTaskFiles.length === 0) {
      const vaultRes = ensureSampleVault({ env, home })
      if (vaultRes.action === 'created_sample') {
        sampleCreated = true
        sampleFile = vaultRes.sampleFile
        sampleReminder = await tryCreateSampleReminderOnce({
          tasksDir,
          remindersListName,
          reminderProbeFn,
          reminderCreateFn,
          platform
        })
      }
      writePrivateJsonAtomic(pairDir, 'first-run.json', {
        schemaVersion: 1,
        initialized: true,
        mode: sampleCreated ? 'clean_first_run_sample' : 'existing_vault_preserved',
        sampleCreated,
        sampleFile: sampleCreated ? SAMPLE_TASK_FILE : null,
        sampleTitle: sampleCreated ? SAMPLE_TASK_TITLE : null,
        sampleReminderTitle: sampleCreated ? SAMPLE_REMINDER_TITLE : null,
        sampleReminderState: sampleReminder.state,
        sampleReminderId: sampleReminder.reminderId || null,
        remindersAuthStatus: sampleReminder.authStatus,
        initializedAt: new Date().toISOString()
      })
    } else if (!existingFirstRun) {
      writePrivateJsonAtomic(pairDir, 'first-run.json', {
        schemaVersion: 1,
        initialized: true,
        mode: 'existing_vault_preserved',
        sampleCreated: false,
        existingTaskFileCount: existingTaskFiles.length,
        sampleReminderState: 'skipped_existing_vault',
        initializedAt: new Date().toISOString()
      })
    } else {
      sampleReminder = {
        state: existingFirstRun.sampleReminderState || 'skipped_already_initialized',
        authStatus: existingFirstRun.remindersAuthStatus ?? null,
        reminderId: existingFirstRun.sampleReminderId || null,
        message: '此前已完成首次初始化，不重复创建示例'
      }
    }

    return {
      ok: true,
      mode: sampleCreated ? 'clean_first_run_sample' : 'bootstrapped_preserved_vault',
      pair: paired.pair,
      serverHash: paired.serverHash,
      sampleCreated,
      sampleFile,
      sampleReminderState: sampleReminder.state,
      sampleReminderMessage: sampleReminder.message,
      remindersAuthStatus: sampleReminder.authStatus,
      vaultDir,
      tasksDir
    }
  })
}

/**
 * Called ONLY after the installer explicitly grants macOS Reminders permission.
 * Creates the single deferred first-run sample reminder ONCE (never on upgrades,
 * never if sample was already synced/removed/completed, never duplicates).
 */
export async function syncDeferredSampleReminder({
  env = process.env,
  home = homedir(),
  platform = process.platform,
  remindersListName = REMINDERS_LIST_NAME,
  reminderProbeFn = probeRemindersAuthStatus,
  reminderCreateFn = executeReminderWrite
} = {}) {
  const pairDir = join(home, '.workboard-live')
  if (!existsSync(join(pairDir, 'first-run.json'))) {
    return { synced: false, reason: 'no_first_run_record' }
  }
  const safePairDir = ensurePrivatePairDir(home)
  const quickRec = readPrivateJson(safePairDir, 'first-run.json')
  if (!quickRec || quickRec.sampleCreated !== true || quickRec.sampleReminderState !== 'deferred_unauthorized') {
    return { synced: false, reason: quickRec?.sampleReminderState || 'not_deferred' }
  }
  return withBootstrapLock(safePairDir, async () => {
    const rec = readPrivateJson(safePairDir, 'first-run.json')
    if (!rec || rec.sampleCreated !== true || rec.sampleReminderState !== 'deferred_unauthorized') {
      return { synced: false, reason: rec?.sampleReminderState || 'not_deferred' }
    }
    const { tasksDir } = resolveVaultPaths(env, home)
    const samplePath = join(tasksDir, rec.sampleFile || SAMPLE_TASK_FILE)
    if (!existsSync(samplePath)) {
      writePrivateJsonAtomic(safePairDir, 'first-run.json', {
        ...rec,
        sampleReminderState: 'skipped_sample_removed',
        updatedAt: new Date().toISOString()
      })
      return { synced: false, reason: 'sample_removed' }
    }
    const content = readFileSync(samplePath, 'utf8')
    const titleToCheck = rec.sampleTitle || SAMPLE_TASK_TITLE
    if (!content.includes(`- [ ] ${titleToCheck}`)) {
      writePrivateJsonAtomic(safePairDir, 'first-run.json', {
        ...rec,
        sampleReminderState: 'skipped_sample_changed',
        updatedAt: new Date().toISOString()
      })
      return { synced: false, reason: 'sample_completed_or_modified' }
    }
    const rem = await tryCreateSampleReminderOnce({
      tasksDir,
      remindersListName,
      reminderProbeFn,
      reminderCreateFn,
      platform
    })
    if (rem.state === 'created' || rem.state === 'already_exists') {
      writePrivateJsonAtomic(safePairDir, 'first-run.json', {
        ...rec,
        sampleReminderState: rem.state,
        sampleReminderId: rem.reminderId || null,
        remindersAuthStatus: 3,
        updatedAt: new Date().toISOString()
      })
      return { synced: true, state: rem.state, reminderId: rem.reminderId, message: rem.message }
    }
    return { synced: false, state: rem.state, message: rem.message }
  })
}

function printUsage() {
  console.log(`用法：
  node pair.mjs                                  为当前用户写入 ~/.workboard-live/pair.json（保留现有任务库）
  node pair.mjs --init-sample                    配对并仅在任务目录为空或不存在时初始化示例「本人」任务（绝不覆盖已有文件）
  node pair.mjs --bootstrap --source-dir <目录>  从已验证发行包幂等初始化持久后端、配对与首次空库示例（支持 --json）
  node pair.mjs --status                         只读检查当前配对、后端指纹与任务目录状态
`)
}

function isSameFilePath(a, b) {
  if (!a || !b) return false
  const absA = resolve(a)
  const absB = resolve(b)
  if (absA === absB) return true
  try {
    return realpathSync(absA) === realpathSync(absB)
  } catch {
    return false
  }
}

const isMain = isSameFilePath(process.argv[1], fileURLToPath(import.meta.url))
if (isMain) {
  const args = process.argv.slice(2)
  const flags = new Set()
  let sourceDirArg = null
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '--source-dir') {
      if (i + 1 >= args.length) {
        console.error('缺少 --source-dir 参数值')
        process.exit(2)
      }
      sourceDirArg = args[++i]
      continue
    }
    if (['--init-sample', '--status', '--bootstrap', '--json', '--help', '-h'].includes(a)) {
      flags.add(a)
      continue
    }
    console.error(`不支持的参数：${a}`)
    printUsage()
    process.exit(2)
  }
  if (flags.has('--help') || flags.has('-h')) {
    printUsage()
    process.exit(0)
  }

  ;(async () => {
    try {
      if (flags.has('--status')) {
        const st = inspectPairStatus()
        console.log(JSON.stringify(st, null, 2))
        process.exit(st.serverHashMatches && st.pairValid ? 0 : 1)
      }

      if (flags.has('--bootstrap')) {
        const res = await bootstrapFirstRun({
          sourceDir: sourceDirArg ? resolve(sourceDirArg) : realpathSync(new URL('.', import.meta.url))
        })
        if (flags.has('--json')) {
          console.log(JSON.stringify(res))
        } else {
          console.log(`Bootstrap completed (${res.mode}).`)
        }
        process.exit(0)
      }

      const res = pairBackend({ initSample: flags.has('--init-sample') })
      console.log('Paired this backend and Node for the current user.')
      console.log(`  配对文件：${res.pairFile}`)
      console.log(`  后端目录：${res.pair.boardDir}`)
      console.log(`  Node 路径：${res.pair.nodeBin}`)
      console.log(`  服务指纹：${shortHash(res.serverHash)}`)

      if (res.looksManagedByOrca) {
        console.warn('警告：当前目录看起来位于 Orca 管理的插件目录内；建议将后端复制到独立持久目录后再配对运行，避免插件升级覆盖 .run/ 台账。')
      }

      if (res.vaultResult.action === 'created_sample') {
        console.log(`  示例任务：已初始化 ${res.vaultResult.sampleFile}（含「本人」待办）`)
      } else if (res.vaultResult.action === 'preserved' || res.vaultResult.action === 'existing') {
        console.log(`  任务目录：已保留 ${res.vaultResult.tasksDir}（现有 ${res.vaultResult.existingCount} 份任务页，未覆盖）`)
      } else {
        console.log(`  任务目录：尚未创建 ${res.vaultResult.tasksDir}（可运行 node pair.mjs --init-sample 初始化示例，或用 BOARD_VAULT_DIR 指定已有任务库）`)
      }
      console.log('  下一步启动：node src/server.mjs')
    } catch (err) {
      if (flags.has('--json')) {
        console.log(JSON.stringify({ ok: false, code: err?.code || 'ERROR', error: err?.message || String(err) }))
      } else {
        console.error(`配对失败 [${err?.code || 'ERROR'}]：${err?.message || err}`)
      }
      process.exit(1)
    }
  })()
}
