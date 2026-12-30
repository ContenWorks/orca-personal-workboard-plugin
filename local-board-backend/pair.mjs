import { homedir } from 'node:os'
import { join } from 'node:path'
import { realpathSync, writeFileSync, readFileSync, renameSync, mkdirSync, statSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'
const boardDir = realpathSync(new URL('.', import.meta.url))
const nodeBin = realpathSync(process.execPath)
assert(nodeBin.endsWith('/bin/node'))
const hash = file => {
  const s = statSync(file)
  assert(s.isFile() && realpathSync(file) === file && s.uid === process.getuid() && !(s.mode & 0o022) && s.size < 160 * 1024 * 1024)
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}
assert.equal(hash(join(boardDir,'src/server.mjs')), '1b9e1deb6ae95deeb7ce04296028ccd71040fd20e512973993c250902944a10d')
const dir = join(homedir(), '.workboard-live')
mkdirSync(dir, {mode:0o700, recursive:true})
const s = statSync(dir)
assert(realpathSync(dir) === dir && s.uid === process.getuid() && !(s.mode & 0o077))
const tmp = join(dir, randomUUID())
writeFileSync(tmp, JSON.stringify({boardDir,nodeBin,nodeHash:hash(nodeBin)}), {mode:0o600,flag:'wx'})
renameSync(tmp,join(dir,'pair.json'))
console.log('Paired this backend and Node for the current user.')
