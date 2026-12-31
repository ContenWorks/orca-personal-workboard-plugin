import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'

const boardDir = realpathSync(new URL('../local-board-backend/', import.meta.url))
const hash = file => createHash('sha256').update(readFileSync(file)).digest('hex')
import assert from 'node:assert/strict'
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Script } from 'node:vm'

const srcDir = new URL('./src/', import.meta.url)
const readSrc = (rel) => readFileSync(new URL(rel, srcDir), 'utf8')
assert.equal(hash(join(boardDir, 'src/server.mjs')), '0fc3706ae113c8cb73933053297a2bac7c0110e5a4381cfd11ebb041b2042498')
assert.equal(hash(join(boardDir, 'pair.mjs')), '9d11c5854c26ed2995ed0ec31a8b185c54d4a13f39122dc9bb4c16f24b5f27d2')
const outDir = process.argv[2] || 'workboard-live'

// 1. Validate Panel JS syntax & strict sandbox boundaries
//    Note: explicit clipboard / execCommand('copy') is allowed ONLY for pure task title / draft copy;
//    all network/eval/HTML-injection/storage APIs remain strictly forbidden.
const panelJs = readSrc('panel.js')
new Script(panelJs)
assert.doesNotMatch(
  panelJs,
  /\bfetch\s*\(|innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\s*\(|new\s+Function|localStorage|sessionStorage|WebSocket/
)
assert.doesNotMatch(panelJs, /execCommand\s*\(\s*['"](?!copy['"])/)
assert.match(panelJs, /JSON\.parse\(JSON\.stringify\(input\)\)/, 'Panel rpc() must sanitize outgoing payloads to strict JsonValue (no undefined keys)')
assert.doesNotMatch(panelJs, /\|\|\s*undefined\b/, 'Panel must never pass `|| undefined` into strict JsonValue IPC objects')

// 2. Validate Worker + Lib security boundaries & single-source-of-truth minimalism
const libFiles = readdirSync(new URL('./src/lib/', import.meta.url)).filter((f) => f.endsWith('.mjs')).sort()
assert.deepEqual(
  libFiles,
  ['board-bridge.mjs', 'mac-home-dispatcher.mjs', 'orca-adapter.mjs', 'protocol.mjs', 'session-opener.mjs', 'storage-journal.mjs'],
  'Plugin package must ship ONLY minimal 0.3.6 single-source-of-truth modules (no legacy terminal session-dispatcher!)'
)

const workerSources = [['worker.mjs', readSrc('worker.mjs')], ...libFiles.map((f) => [`lib/${f}`, readSrc(`lib/${f}`)])]
for (const [name, content] of workerSources) {
  assert.doesNotMatch(
    content,
    /\beval\s*\(|new\s+Function|shell\s*:\s*true|child_process['"]\s*\)\.exec\b|\bexecSync\s*\(|writeFileSync|renameSync|unlinkSync|osascript|EKEventStore|orca\.settings|agent\.launch|terminal\.read/,
    `Forbidden construct in packaged plugin module ${name}`
  )
}
// Ensure orca-adapter.mjs has ZERO child_process imports (zero CLI bypass path!)
assert.doesNotMatch(readSrc('lib/orca-adapter.mjs'), /child_process|execFile/, 'orca-adapter.mjs must be pure Host API')

// 3. Validate manifest contract: 4 minimal capabilities (agent:launch & terminal:read & settings:own REMOVED!)
const manifest = JSON.parse(readSrc('orca-plugin.json'))
assert.equal(manifest.manifestVersion, 2)
assert.equal(manifest.id, 'workboard-live')
assert.equal(Object.hasOwn(manifest, 'publisher'), false, 'Use the source-derived Orca publisher')
assert.equal(manifest.version, '0.3.12')
assert.equal(manifest.execution, 'trusted-worker')
assert.deepEqual(
  manifest.capabilities.map((c) => c.kind).sort(),
  [
    'agent:read',
    'storage:own',
    'workspace:read',
    'workspace:write'
  ],
  'Manifest must declare strictly 4 minimal capabilities (shrunk from 6 -> 4!)'
)
assert.equal(
  manifest.capabilities.some((c) =>
    ['agent:launch', 'terminal:read', 'settings:own', 'terminal:send', 'workspace:create', 'automation:write', 'secrets:own', 'appearance:write'].includes(c.kind)
  ),
  false
)
assert.equal(manifest.contributes.settings, undefined, 'contributes.settings must be removed')

// Ensure paired PINNED_SERVER_HASH & PINNED_PAIR_HASH match current local-board-backend release artifacts
assert.match(
  readSrc('lib/board-bridge.mjs'),
  /PINNED_SERVER_HASH\s*=\s*'0fc3706ae113c8cb73933053297a2bac7c0110e5a4381cfd11ebb041b2042498'/,
  'PINNED_SERVER_HASH must match current local-board-backend/src/server.mjs SHA-256'
)
assert.match(
  readSrc('lib/board-bridge.mjs'),
  /PINNED_PAIR_HASH\s*=\s*'9d11c5854c26ed2995ed0ec31a8b185c54d4a13f39122dc9bb4c16f24b5f27d2'/,
  'PINNED_PAIR_HASH must match current local-board-backend/pair.mjs SHA-256'
)

// 4. Clean deterministic build output
rmSync(outDir, { recursive: true, force: true })
mkdirSync(join(outDir, 'panel'), { recursive: true })
mkdirSync(join(outDir, 'lib'), { recursive: true })

writeFileSync(join(outDir, 'orca-plugin.json'), readSrc('orca-plugin.json'))
writeFileSync(join(outDir, 'worker.mjs'), readSrc('worker.mjs'))
for (const f of libFiles) {
  const code = readSrc(`lib/${f}`)
  writeFileSync(join(outDir, 'lib', f), code)
}

const builtHtml = readSrc('index.html')
  .replace('@style', () => readSrc('panel.css'))
  .replace('@script', () => panelJs)
writeFileSync(join(outDir, 'panel/index.html'), builtHtml)

console.log(`Built ${outDir} cleanly (${libFiles.length + 3} files).`)
