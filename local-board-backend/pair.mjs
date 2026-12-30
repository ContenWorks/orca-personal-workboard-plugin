import { createHash, randomUUID } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const PINNED_SERVER_HASH = '1b9e1deb6ae95deeb7ce04296028ccd71040fd20e512973993c250902944a10d'
const MAX_SERVER_BYTES = 160 * 1024 * 1024
const MAX_NODE_BYTES = 512 * 1024 * 1024

const SAMPLE_TASK_MD = `# 示例甲

## 待办

- [ ] 验证本地看板
  - 当前处理人：本人
  - 在等什么：示例输入
  - 达到条件后的下一步：检查显示
`

function shortHash(hex) {
  return `${hex.slice(0, 8)}…${hex.slice(-6)}`
}

function fail(code, message) {
  const err = new Error(message)
  err.code = code
  throw err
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
  const sampleFile = join(tasksDir, 'demo-a.md')
  writeFileSync(sampleFile, SAMPLE_TASK_MD, { encoding: 'utf8', mode: 0o644, flag: 'wx' })
  return {
    action: 'created_sample',
    vaultDir,
    tasksDir,
    existingCount: 0,
    sampleFile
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

function printUsage() {
  console.log(`用法：
  node pair.mjs                 为当前用户写入 ~/.workboard-live/pair.json（保留现有任务库）
  node pair.mjs --init-sample   配对并仅在任务目录为空或不存在时初始化示例「本人」任务（绝不覆盖已有文件）
  node pair.mjs --status        只读检查当前配对、后端指纹与任务目录状态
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
  const allowed = new Set(['--init-sample', '--status', '--help', '-h'])
  const unknown = args.filter((a) => !allowed.has(a))
  if (unknown.length) {
    console.error(`不支持的参数：${unknown.join(' ')}`)
    printUsage()
    process.exit(2)
  }
  if (args.includes('--help') || args.includes('-h')) {
    printUsage()
    process.exit(0)
  }

  try {
    if (args.includes('--status')) {
      const st = inspectPairStatus()
      console.log(JSON.stringify(st, null, 2))
      process.exit(st.serverHashMatches && st.pairValid ? 0 : 1)
    }

    const res = pairBackend({ initSample: args.includes('--init-sample') })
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
    console.error(`配对失败 [${err?.code || 'ERROR'}]：${err?.message || err}`)
    process.exit(1)
  }
}
