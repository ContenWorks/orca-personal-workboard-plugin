import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const errors = [];

const ALLOWED_FS_WRITE_MODULES = new Set([
  'src/writes/store.mjs',
  'src/writes/obsidian-writer.mjs',
  'src/identity.mjs'
]);

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', '.run', 'screenshots', 'app'].includes(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

const files = walk(ROOT);
const jsFiles = files.filter((f) => /\.(m?js)$/.test(f));

for (const f of jsFiles) {
  try {
    execFileSync(process.execPath, ['--check', f], { stdio: 'pipe' });
  } catch (err) {
    errors.push(`Syntax error in ${path.relative(ROOT, f)}: ${err.stderr?.toString() || err.message}`);
  }
}

const srcFiles = files.filter((f) => f.startsWith(path.join(ROOT, 'src') + path.sep));
for (const f of srcFiles) {
  const rel = path.relative(ROOT, f).split(path.sep).join('/');
  const text = fs.readFileSync(f, 'utf8');

  if (/\b(execSync|exec)\s*\(/.test(text) && !/execFile/.test(text.match(/.{0,20}\bexec\s*\(/)?.[0] || '')) {
    errors.push(`Forbidden shell exec in ${rel}`);
  }
  if (/shell\s*:\s*true/.test(text)) {
    errors.push(`Forbidden shell:true in ${rel}`);
  }
  if (/0\.0\.0\.0/.test(text)) {
    errors.push(`Forbidden non-loopback bind 0.0.0.0 in ${rel}`);
  }
  if (/\b(removeReminder|deleteReminder)\b/.test(text)) {
    errors.push(`Forbidden reminder deletion API in ${rel}`);
  }
  if (
    !ALLOWED_FS_WRITE_MODULES.has(rel) &&
    /\b(writeFileSync|writeFile|appendFileSync|unlinkSync|rmSync|renameSync)\b/.test(text)
  ) {
    errors.push(`Forbidden filesystem write outside write whitelist in ${rel}`);
  }
  if (/模拟数据|重置模拟|createInitialTasks|mockChat/.test(text)) {
    errors.push(`Forbidden mock data/controls in production src file ${rel}`);
  }
  if (rel.startsWith('src/public/')) {
    if (/https?:\/\/(?!127\.0\.0\.1|localhost|www\.w3\.org\/2000\/svg)/.test(text)) {
      errors.push(`Forbidden external URL in public asset ${rel}`);
    }
    if (/<progress\b|aria-valuenow/.test(text)) {
      errors.push(`Forbidden progress bar widget in ${rel}`);
    }
  }
}

if (errors.length) {
  console.error('Lint failed:\n' + errors.map((e) => `  - ${e}`).join('\n'));
  process.exit(1);
}

console.log(`Lint passed: ${jsFiles.length} JS/MJS files syntax-checked, ${srcFiles.length} src files verified for write whitelist & security boundaries.`);
