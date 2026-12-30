import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { KNOWLEDGE_ALLOWED_DIRS, KNOWLEDGE_STATE_DIR, VAULT_DIR, VAULT_NAME } from '../config.mjs';
import { toShanghaiDate, toShanghaiDateTime, todayShanghai } from '../utils/dates.mjs';

const NON_CURRENT_DOC_STATUS = new Set([
  'superseded',
  'rejected',
  'stale',
  'completed',
  'archived',
  'needs-review'
]);

const NON_CURRENT_EVIDENCE_STATUS = new Set(['stale', 'needs-review']);

const FIXED_FAILURE_REASONS = Object.freeze({
  'dirty or staged tracked file': '受管文件有未提交更改',
  'untracked file outside inbox': '存在未授权的新文件',
  'untracked file outside checkpoint scope': '存在不在封存范围内的新文件',
  'unregistered or edited project page': '新项目页未经登记或已被手动修改',
  'daily files changed during build': '整合时日常文件发生并发修改',
  'checkpoint note failed validation': '登记页或收件校验失败',
  'staged changes present': '暂存区有其他改动',
  'vault worktree is dirty': '发布前工作区发生变化',
  'inbox note failed validation': '收件校验失败',
  'candidate exceeds the page budget': '本批超出页面预算'
});

const LAUNCHD_OUTCOME_LABELS = Object.freeze({
  published: '完成整合',
  noop: '无变更',
  failed: '失败',
  locked: '因其他作业运行跳过'
});

const KIND_LABELS = Object.freeze({
  decision: '决策',
  topic: '主题',
  howto: '方法',
  event: '验证事件',
  handoff: '交接',
  inbox: '收件',
  project: '项目页'
});

const EVIDENCE_STATUS_LABELS = Object.freeze({
  verified: '证据已核验',
  unverified: '未核验',
  'needs-review': '待复核',
  stale: '证据过期',
  inbox: '待整合收件',
  processed_inbox: '已整合收件'
});

const DOC_STATUS_LABELS = Object.freeze({
  accepted: '已接受',
  active: '有效',
  proposed: '提议中',
  unverified: '未核验',
  'needs-review': '待复核',
  stale: '已过期',
  superseded: '已替代',
  rejected: '已否决',
  completed: '已完成',
  archived: '已归档'
});

function makeKbId(relPath) {
  return `kb_${crypto.createHash('sha1').update(relPath).digest('hex').slice(0, 12)}`;
}

function isSafeRegularFile(filePath, allowedRoot = null) {
  try {
    const lst = fs.lstatSync(filePath);
    if (lst.isSymbolicLink() || !lst.isFile()) return false;
    if (allowedRoot) {
      const real = fs.realpathSync(filePath);
      if (real !== allowedRoot && !real.startsWith(allowedRoot + path.sep)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function isSafeDirectory(dirPath, allowedRoot = null) {
  try {
    const lst = fs.lstatSync(dirPath);
    if (lst.isSymbolicLink() || !lst.isDirectory()) return false;
    if (allowedRoot) {
      const real = fs.realpathSync(dirPath);
      if (real !== allowedRoot && !real.startsWith(allowedRoot + path.sep)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function parseYamlScalar(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (s === 'null' || s === '~') return null;
  if ((s.startsWith('[') && s.endsWith(']')) || (s.startsWith('{') && s.endsWith('}'))) {
    try {
      return JSON.parse(s);
    } catch {
      if (s.startsWith('[') && s.endsWith(']')) {
        return s
          .slice(1, -1)
          .split(',')
          .map((x) => x.trim().replace(/^["']|["']$/g, ''))
          .filter(Boolean);
      }
      return s;
    }
  }
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    try {
      if (s.startsWith('"')) return JSON.parse(s);
    } catch {
      // fallback strip
    }
    return s.slice(1, -1);
  }
  return s;
}

/**
 * 解析 WorkboardVault 标准 YAML Frontmatter 及安全截断正文摘要（纯只读、无代码执行）。
 */
export function parseKnowledgeMarkdown(rawContent) {
  const text = String(rawContent || '');
  const meta = {};
  let body = text;

  const fmMatch = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (fmMatch) {
    const fmLines = fmMatch[1].split(/\r?\n/);
    let curArrayKey = null;
    for (const line of fmLines) {
      if (curArrayKey && /^\s+-\s+/.test(line)) {
        const val = parseYamlScalar(line.replace(/^\s+-\s+/, ''));
        if (!Array.isArray(meta[curArrayKey])) meta[curArrayKey] = [];
        if (val !== '') meta[curArrayKey].push(val);
        continue;
      }
      curArrayKey = null;
      const kv = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
      if (!kv) continue;
      const key = kv[1];
      const valStr = kv[2].trim();
      if (valStr === '') {
        meta[key] = [];
        curArrayKey = key;
      } else {
        meta[key] = parseYamlScalar(valStr);
      }
    }
    body = text.slice(fmMatch[0].length);
  }

  // 移除自动生成的索引区、HTML 注释、block anchor 与重复 H1 标题
  const cleanBody = body
    .replace(/<!--\s*memory:index\s*-->[\s\S]*?<!--\s*\/memory:index\s*-->/g, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/^\^[A-Za-z0-9_-]+\s*$/gm, '')
    .replace(/^#\s+.*$/m, '')
    .replace(/\[([^\]]+)\]\((?:<[^>]+>|[^)]+)\)/g, '$1')
    .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2')
    .replace(/\[\[([^\]]+)\]\]/g, '$1')
    .replace(/\r?\n{2,}/g, '\n')
    .trim();

  const lines = cleanBody
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !/^#{1,6}\s*$/.test(l));

  const summary = lines.join(' ').replace(/\s+/g, ' ').slice(0, 260);
  const excerptLines = lines.slice(0, 6).map((l) => l.slice(0, 160));

  return { meta, summary, excerptLines };
}

function readJsonTailLines(filePath, maxBytes = 65536) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const stat = fs.fstatSync(fd);
    const size = stat.size;
    const start = Math.max(0, size - maxBytes);
    const len = size - start;
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, start);
    return buf.toString('utf8').split(/\r?\n/);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * 读取 WorkboardVault 官方整合健康状态（口径严格对齐 _system/memory.py 与 _system/dashboard.py）。
 * 仅展示官方固定错误码对应的中文说明，不回显原始日志正文。
 */
export function readIntegrationHealth({ stateDir = KNOWLEDGE_STATE_DIR, now = new Date() } = {}) {
  const nowMs = now.getTime();
  const base = {
    state: 'missing', // ok | warn_launchd | stale | failed | missing
    label: '缺少整合记录',
    lastSuccessAt: null,
    lastSuccessLabel: null,
    lastSuccessTrigger: null,
    lastSuccessTriggerLabel: null,
    ageHours: null,
    stale48h: true,
    deferredCount: 0,
    waitingEvidenceCount: 0,
    consecutiveFailures: 0,
    latestFailureReason: null,
    lastLaunchdAt: null,
    lastLaunchdLabel: null,
    lastLaunchdOutcome: null,
    lastLaunchdOutcomeLabel: null,
    message: '未找到本机整合状态记录（health.json 缺失）。仅反映本机整理状态，不代表其他设备在线或云端同步成功。'
  };

  if (!isSafeDirectory(stateDir)) {
    return base;
  }

  const realStateDir = fs.realpathSync(stateDir);
  const healthPath = path.join(realStateDir, 'health.json');
  let hasValidHealth = false;

  if (isSafeRegularFile(healthPath, realStateDir)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(healthPath, 'utf8'));
      const last = parsed && typeof parsed === 'object' ? parsed.last_success : null;
      const ms = last ? Date.parse(String(last)) : NaN;
      if (Number.isFinite(ms)) {
        hasValidHealth = true;
        const ageHours = Number(((nowMs - ms) / 3_600_000).toFixed(1));
        base.lastSuccessAt = new Date(ms).toISOString();
        base.lastSuccessLabel = toShanghaiDateTime(ms);
        base.lastSuccessTrigger = parsed.trigger || null;
        base.lastSuccessTriggerLabel =
          parsed.trigger === 'launchd' ? 'launchd' : parsed.trigger === 'manual' ? '手动' : '来源未知';
        base.ageHours = ageHours;
        base.stale48h = ageHours > 48;
        if (parsed.result && typeof parsed.result === 'object') {
          if (typeof parsed.result.deferred === 'number') base.deferredCount = parsed.result.deferred;
          if (typeof parsed.result.waiting_evidence === 'number') {
            base.waitingEvidenceCount = parsed.result.waiting_evidence;
          }
        }
      }
    } catch {
      base.state = 'missing';
      base.label = '健康记录损坏';
      base.message = '本机 health.json 解析失败，请运行 memory.py health 核查。';
    }
  }

  // 读取最近 2 个月 runs/YYYY-MM.jsonl（非软链接，仅取尾部 64KB）
  const runsDir = path.join(realStateDir, 'runs');
  const recentFailures = [];
  let stopFailureScan = false;
  let lastLaunchd = null;

  if (isSafeDirectory(runsDir, realStateDir)) {
    const files = fs
      .readdirSync(runsDir)
      .filter((f) => /^\d{4}-\d{2}\.jsonl$/.test(f))
      .sort()
      .reverse()
      .slice(0, 2);

    for (const f of files) {
      const full = path.join(runsDir, f);
      if (!isSafeRegularFile(full, realStateDir)) continue;
      let lines;
      try {
        lines = readJsonTailLines(full, 65536);
      } catch {
        continue;
      }
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i].trim();
        if (!line) continue;
        let row;
        try {
          row = JSON.parse(line);
        } catch {
          continue;
        }
        if (!row || typeof row !== 'object') continue;

        if (!stopFailureScan) {
          if (row.outcome === 'published' || row.outcome === 'noop') {
            stopFailureScan = true;
          } else if (row.outcome === 'failed') {
            recentFailures.push(row.error ? String(row.error) : 'unknown');
          }
        }

        if (!lastLaunchd && row.trigger === 'launchd' && row.finished_at) {
          const lms = Date.parse(String(row.finished_at));
          if (Number.isFinite(lms)) {
            lastLaunchd = {
              at: new Date(lms).toISOString(),
              label: toShanghaiDateTime(lms),
              outcome: row.outcome || 'unknown',
              error: row.error ? String(row.error) : null
            };
          }
        }
      }
    }
  }

  base.consecutiveFailures = recentFailures.length;
  if (recentFailures.length > 0) {
    base.latestFailureReason = FIXED_FAILURE_REASONS[recentFailures[0]] || '请运行 memory.py health 核对本机 runs 日志';
  }
  if (lastLaunchd) {
    base.lastLaunchdAt = lastLaunchd.at;
    base.lastLaunchdLabel = lastLaunchd.label;
    base.lastLaunchdOutcome = lastLaunchd.outcome;
    base.lastLaunchdOutcomeLabel = LAUNCHD_OUTCOME_LABELS[lastLaunchd.outcome] || '未知';
    if (lastLaunchd.outcome === 'failed' && !base.latestFailureReason && lastLaunchd.error) {
      base.latestFailureReason = FIXED_FAILURE_REASONS[lastLaunchd.error] || '请运行 memory.py health 核对本机 runs 日志';
    }
  }

  if (!hasValidHealth) {
    if (base.consecutiveFailures > 0) {
      base.state = 'failed';
      base.label = `连续失败 ${base.consecutiveFailures} 次`;
      base.message = `尚无可用成功记录且最近连续失败 ${base.consecutiveFailures} 次（${base.latestFailureReason}），请运行 memory.py health 核查。`;
    }
    return base;
  }

  if (base.consecutiveFailures > 0) {
    base.state = 'failed';
    base.label = `连续失败 ${base.consecutiveFailures} 次`;
    base.message = `最近成功：${base.lastSuccessLabel}（${base.lastSuccessTriggerLabel}）；但随后整理连续失败 ${base.consecutiveFailures} 次（原因：${base.latestFailureReason}），请运行 memory.py health 核查。`;
  } else if (base.stale48h) {
    base.state = 'stale';
    base.label = `过期 ${Math.round(base.ageHours)}h`;
    base.message = `本机整理最近成功：${base.lastSuccessLabel}（${base.lastSuccessTriggerLabel}），已超过 48 小时未成功，正式页与快照可能滞后。`;
  } else if (base.lastLaunchdOutcome === 'failed' && base.lastSuccessTrigger === 'manual') {
    base.state = 'warn_launchd';
    base.label = '定时曾失败';
    base.message = `最近成功：${base.lastSuccessLabel}（手动，距今 ${base.ageHours}h）；但最近 launchd 定时作业（${base.lastLaunchdLabel}）失败（${base.latestFailureReason || '见 runs'}），手动恢复不代表定时已恢复。`;
  } else {
    base.state = 'ok';
    base.label = '整合正常';
    base.message = `本机整理最近成功：${base.lastSuccessLabel}（${base.lastSuccessTriggerLabel}，距今 ${base.ageHours}h）。仅反映本机快照，不代表其他设备在线或云端同步成功。`;
  }

  return base;
}

function readProcessedCursor(realVault) {
  const statePath = path.join(realVault, '_system', 'state.json');
  if (!isSafeRegularFile(statePath, realVault)) {
    return { ok: false, processedSet: null, error: '_system/state.json 缺失或不可读' };
  }
  try {
    const data = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    if (!data || !Array.isArray(data.processed)) {
      return { ok: false, processedSet: null, error: '整合游标 processed 字段格式异常' };
    }
    return { ok: true, processedSet: new Set(data.processed.map(String)), error: null };
  } catch (err) {
    return { ok: false, processedSet: null, error: `整合游标解析失败：${err instanceof Error ? err.message : String(err)}` };
  }
}

function readBoardSnapshotMeta(realVault) {
  const boardPath = path.join(realVault, 'outputs', 'BOARD.md');
  if (!isSafeRegularFile(boardPath, realVault)) {
    return { exists: false, snapshotLabel: null, formalCount: null, verifiedCount: null };
  }
  try {
    const head = fs.readFileSync(boardPath, 'utf8').slice(0, 1400);
    const snapMatch = head.match(/^>\s*(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2})\s*北京时间/m);
    const rowMatch = head.match(/\|\s*(\d+)\s*\|\s*(\d+)\s*\|\s*(\d+)\s*\|\s*(\d+)\s*\|/);
    return {
      exists: true,
      snapshotLabel: snapMatch ? snapMatch[1] : null,
      boardTodayInbox: rowMatch ? Number(rowMatch[1]) : null,
      boardPending: rowMatch ? Number(rowMatch[2]) : null,
      formalCount: rowMatch ? Number(rowMatch[3]) : null,
      verifiedCount: rowMatch ? Number(rowMatch[4]) : null
    };
  } catch {
    return { exists: false, snapshotLabel: null, formalCount: null, verifiedCount: null };
  }
}

function readProjectTitleMap(realVault) {
  const map = new Map();
  const dir = path.join(realVault, 'projects');
  if (!isSafeDirectory(dir, realVault)) return map;
  for (const f of fs.readdirSync(dir)) {
    if (!/\.md$/i.test(f)) continue;
    const full = path.join(dir, f);
    if (!isSafeRegularFile(full, realVault)) continue;
    const slug = f.replace(/\.md$/i, '');
    try {
      const fd = fs.openSync(full, 'r');
      const buf = Buffer.alloc(1024);
      const n = fs.readSync(fd, buf, 0, 1024, 0);
      fs.closeSync(fd);
      const { meta } = parseKnowledgeMarkdown(buf.toString('utf8', 0, n));
      map.set(slug, String(meta.title || slug));
    } catch {
      map.set(slug, slug);
    }
  }
  return map;
}

function isCurrentFormalNote(meta) {
  const status = String(meta.status || '');
  const evStatus = String(meta.evidence_status || '');
  if (NON_CURRENT_DOC_STATUS.has(status)) return false;
  if (NON_CURRENT_EVIDENCE_STATUS.has(evStatus)) return false;
  return true;
}

function buildItemTimestampInfo(meta, mtimeMs) {
  const rawCreated = meta.created ? String(meta.created) : null;
  const rawUpdated = meta.updated ? String(meta.updated) : null;
  let sortMs = mtimeMs || 0;
  let createdLabel = null;
  let createdDate = null;
  if (rawCreated) {
    const cms = Date.parse(rawCreated);
    if (Number.isFinite(cms)) {
      sortMs = cms;
      createdLabel = toShanghaiDateTime(cms);
      createdDate = toShanghaiDate(cms);
    }
  }
  let updatedLabel = rawUpdated || null;
  if (rawUpdated && /^\d{4}-\d{2}-\d{2}$/.test(rawUpdated)) {
    const ums = Date.parse(`${rawUpdated}T00:00:00+08:00`);
    if (Number.isFinite(ums) && !rawCreated) sortMs = ums;
  } else if (rawUpdated) {
    const ums = Date.parse(rawUpdated);
    if (Number.isFinite(ums)) {
      updatedLabel = toShanghaiDateTime(ums);
      if (ums > sortMs) sortMs = ums;
    }
  }
  return {
    sortMs,
    createdAt: rawCreated,
    createdLabel,
    createdDate,
    updatedLabel: updatedLabel || (mtimeMs ? toShanghaiDate(mtimeMs) : null)
  };
}

function readSingleNoteFile(realVault, folder, fileName, { processedSet, projectMap }) {
  const full = path.join(realVault, folder, fileName);
  if (!isSafeRegularFile(full, realVault)) return null;
  const stat = fs.statSync(full);
  const raw = fs.readFileSync(full, 'utf8');
  const { meta, summary, excerptLines } = parseKnowledgeMarkdown(raw);
  const slug = fileName.replace(/\.md$/i, '');
  const relPath = `${folder}/${fileName}`;
  const isInbox = folder === 'inbox';
  const isPending = isInbox ? (processedSet ? !processedSet.has(slug) : null) : false;
  const isCurrent = isInbox ? true : isCurrentFormalNote(meta);

  const kind = isInbox ? String(meta.kind || 'inbox') : String(meta.type || folder.replace(/s$/, ''));
  const kindLabel = KIND_LABELS[kind] || kind;
  const rawProjects = Array.isArray(meta.projects)
    ? meta.projects.map(String).filter(Boolean)
    : meta.projects
      ? [String(meta.projects)]
      : [];
  const projectSlugs = rawProjects.length ? rawProjects : ['shared-context'];
  const projectLabels = projectSlugs.map((s) => projectMap.get(s) || s);

  const docStatus = isInbox ? (meta.confirmed === true ? 'confirmed' : 'draft') : String(meta.status || 'unverified');
  const docStatusLabel = isInbox
    ? meta.confirmed === true
      ? '用户已确认'
      : '待整合收件'
    : DOC_STATUS_LABELS[docStatus] || docStatus;

  const evidenceStatus = isInbox
    ? isPending === false
      ? 'processed_inbox'
      : 'inbox'
    : String(meta.evidence_status || 'unverified');
  const evidenceStatusLabel = EVIDENCE_STATUS_LABELS[evidenceStatus] || evidenceStatus;

  const evidenceList = Array.isArray(meta.evidence) ? meta.evidence.map(String).filter(Boolean) : [];
  const tsInfo = buildItemTimestampInfo(meta, stat.mtimeMs);
  const baseFileForUri = relPath.replace(/\.md$/i, '');

  return {
    id: makeKbId(relPath),
    slug,
    recordKind: isInbox ? 'inbox' : 'formal',
    folder,
    relPath,
    filePath: full,
    obsidianUri: `obsidian://open?vault=${encodeURIComponent(VAULT_NAME)}&file=${encodeURIComponent(baseFileForUri)}`,
    title: String(meta.title || slug),
    kind,
    kindLabel,
    projects: projectSlugs,
    projectLabels,
    primaryProject: projectLabels[0] || '共享上下文',
    primaryProjectSlug: projectSlugs[0] || 'shared-context',
    docStatus,
    docStatusLabel,
    evidenceStatus,
    evidenceStatusLabel,
    basis: meta.basis ? String(meta.basis) : null,
    confirmed: Boolean(meta.confirmed === true),
    isPending,
    isCurrent,
    thread: meta.thread ? String(meta.thread) : null,
    evidenceCount: evidenceList.length,
    evidencePreview: evidenceList.slice(0, 3),
    summary: summary || '（正文暂无可提取摘要，可在 Obsidian 中查看原文）',
    excerptLines,
    createdAt: tsInfo.createdAt,
    createdLabel: tsInfo.createdLabel,
    createdDate: tsInfo.createdDate,
    updatedLabel: tsInfo.updatedLabel,
    sortMs: tsInfo.sortMs
  };
}

/**
 * 极速只读摘要（<5ms），供 GET /api/board 首页知识入口卡与顶栏健康条使用，不扫描正式页正文、不拖慢首页与任务写入。
 */
export function readKnowledgeSummary({
  vaultDir = VAULT_DIR,
  stateDir = KNOWLEDGE_STATE_DIR,
  now = new Date()
} = {}) {
  const started = Date.now();
  const readAt = now.toISOString();
  const readAtLabel = toShanghaiDateTime(now);
  const todayYmd = todayShanghai(now);
  const health = readIntegrationHealth({ stateDir, now });

  if (!isSafeDirectory(vaultDir)) {
    return {
      status: {
        state: 'missing',
        label: '知识库目录不可达',
        message: `未找到可读知识库目录：${vaultDir}`,
        readAt,
        readAtLabel,
        durationMs: Date.now() - started
      },
      readAt,
      readAtLabel,
      boardSnapshotLabel: null,
      cursorAvailable: false,
      counts: {
        formalCount: null,
        verifiedCount: null,
        pendingCount: null,
        todayInboxCount: null
      },
      latestPendingTitles: [],
      health
    };
  }

  const realVault = fs.realpathSync(vaultDir);
  const cursor = readProcessedCursor(realVault);
  const boardMeta = readBoardSnapshotMeta(realVault);
  const inboxDir = path.join(realVault, 'inbox');

  let pendingCount = null;
  let todayInboxCount = null;
  const latestPendingTitles = [];

  if (isSafeDirectory(inboxDir, realVault)) {
    const inboxFiles = fs.readdirSync(inboxDir).filter((f) => /\.md$/i.test(f));
    const todayPrefix = `in-${todayYmd.replace(/-/g, '')}`;
    let todayHits = 0;
    const pendingFiles = [];

    for (const f of inboxFiles) {
      const full = path.join(inboxDir, f);
      if (!isSafeRegularFile(full, realVault)) continue;
      const slug = f.replace(/\.md$/i, '');
      if (slug.startsWith(todayPrefix)) todayHits += 1;
      if (cursor.ok && !cursor.processedSet.has(slug)) {
        pendingFiles.push(f);
      }
    }
    todayInboxCount = todayHits;

    if (cursor.ok) {
      pendingCount = pendingFiles.length;
      // 仅读取最多 3 条最新待整合收件的标题（极速）
      pendingFiles.sort().reverse();
      for (const f of pendingFiles.slice(0, 3)) {
        const full = path.join(inboxDir, f);
        if (!isSafeRegularFile(full, realVault)) continue;
        try {
          const fd = fs.openSync(full, 'r');
          const buf = Buffer.alloc(1024);
          const n = fs.readSync(fd, buf, 0, 1024, 0);
          fs.closeSync(fd);
          const { meta } = parseKnowledgeMarkdown(buf.toString('utf8', 0, n));
          if (meta.title) latestPendingTitles.push(String(meta.title));
        } catch {
          // ignore single unreadable draft
        }
      }
    }
  }

  const state =
    !cursor.ok
      ? 'degraded'
      : health.state === 'failed'
        ? 'failed'
        : health.state === 'stale' || health.state === 'missing'
          ? 'stale'
          : health.state === 'warn_launchd'
            ? 'warn'
            : 'ok';

  return {
    status: {
      state,
      label: !cursor.ok ? '游标异常' : health.label,
      message: !cursor.ok ? cursor.error : health.message,
      readAt,
      readAtLabel,
      durationMs: Date.now() - started
    },
    readAt,
    readAtLabel,
    boardSnapshotLabel: boardMeta.snapshotLabel,
    boardExists: boardMeta.exists,
    cursorAvailable: cursor.ok,
    cursorError: cursor.error,
    counts: {
      formalCount: boardMeta.formalCount,
      verifiedCount: boardMeta.verifiedCount,
      pendingCount,
      todayInboxCount
    },
    latestPendingTitles,
    health
  };
}

/**
 * 按需全量只读索引（仅在用户打开「知识库」页签调用 GET /api/knowledge 时执行，绝不阻塞首页与任务写入）。
 * 严格限制在 WorkboardVault 许可子目录（inbox/decisions/topics/howtos/events/projects），排除 raw/_system/tasks/journal/openspec。
 */
export function readKnowledgeDetail({
  vaultDir = VAULT_DIR,
  stateDir = KNOWLEDGE_STATE_DIR,
  now = new Date()
} = {}) {
  const started = Date.now();
  const summary = readKnowledgeSummary({ vaultDir, stateDir, now });

  if (!isSafeDirectory(vaultDir)) {
    return {
      ...summary,
      projects: [],
      items: [],
      counts: summary.counts,
      _whitelist: new Map()
    };
  }

  const realVault = fs.realpathSync(vaultDir);
  const cursor = readProcessedCursor(realVault);
  const projectMap = readProjectTitleMap(realVault);
  const whitelist = new Map();

  // 允许的白名单只读快捷定位项（BOARD.md 与五页工作台知识资产页）
  const boardPath = path.join(realVault, 'outputs', 'BOARD.md');
  if (isSafeRegularFile(boardPath, realVault)) {
    whitelist.set('special:board', {
      id: 'special:board',
      relPath: 'outputs/BOARD.md',
      filePath: boardPath,
      title: '个人知识库 · 运营看板',
      obsidianUri: `obsidian://open?vault=${encodeURIComponent(VAULT_NAME)}&file=${encodeURIComponent('outputs/BOARD')}`
    });
  }
  const workbenchPath = path.join(realVault, 'outputs', 'dashboard', '知识资产.md');
  if (isSafeRegularFile(workbenchPath, realVault)) {
    whitelist.set('special:workbench', {
      id: 'special:workbench',
      relPath: 'outputs/dashboard/知识资产.md',
      filePath: workbenchPath,
      title: '五页工作台 · 知识资产',
      obsidianUri: `obsidian://open?vault=${encodeURIComponent(VAULT_NAME)}&file=${encodeURIComponent('outputs/dashboard/知识资产')}`
    });
  }

  const pendingInbox = [];
  const recentInbox = [];
  const formalCurrent = [];
  const formalVerified = [];
  const formalNeedsReview = [];

  // 1. 扫描 inbox/（全部未整合待整理 + 最近 25 条已收录收件）
  const inboxDir = path.join(realVault, 'inbox');
  if (isSafeDirectory(inboxDir, realVault)) {
    const inboxFiles = fs
      .readdirSync(inboxDir)
      .filter((f) => /\.md$/i.test(f))
      .sort()
      .reverse();

    let processedTaken = 0;
    for (const f of inboxFiles) {
      const slug = f.replace(/\.md$/i, '');
      const isPending = cursor.ok ? !cursor.processedSet.has(slug) : true;
      if (!isPending && processedTaken >= 20) continue;
      const item = readSingleNoteFile(realVault, 'inbox', f, {
        processedSet: cursor.ok ? cursor.processedSet : null,
        projectMap
      });
      if (!item) continue;
      if (item.isPending === true || !cursor.ok) pendingInbox.push(item);
      else processedTaken += 1;
      recentInbox.push(item);
      whitelist.set(item.id, {
        id: item.id,
        relPath: item.relPath,
        filePath: item.filePath,
        title: item.title,
        obsidianUri: item.obsidianUri
      });
    }
  }

  // 2. 扫描正式知识目录（decisions / topics / howtos / events，严格排除 projects/tasks/raw/_system/journal/openspec）
  const formalFolders = KNOWLEDGE_ALLOWED_DIRS.filter((d) => d !== 'inbox' && d !== 'projects');
  for (const folder of formalFolders) {
    const dir = path.join(realVault, folder);
    if (!isSafeDirectory(dir, realVault)) continue;
    for (const f of fs.readdirSync(dir)) {
      if (!/\.md$/i.test(f)) continue;
      const item = readSingleNoteFile(realVault, folder, f, {
        processedSet: cursor.ok ? cursor.processedSet : null,
        projectMap
      });
      if (!item) continue;
      if (item.isCurrent) {
        formalCurrent.push(item);
        if (item.evidenceStatus === 'verified') formalVerified.push(item);
      } else if (item.docStatus === 'needs-review' || item.evidenceStatus === 'needs-review') {
        formalNeedsReview.push(item);
      }
      whitelist.set(item.id, {
        id: item.id,
        relPath: item.relPath,
        filePath: item.filePath,
        title: item.title,
        obsidianUri: item.obsidianUri
      });
    }
  }

  pendingInbox.sort((a, b) => b.sortMs - a.sortMs);
  recentInbox.sort((a, b) => b.sortMs - a.sortMs);
  formalCurrent.sort((a, b) => b.sortMs - a.sortMs);
  formalVerified.sort((a, b) => b.sortMs - a.sortMs);

  // 剥离内部 filePath，仅暴露安全的相对路径与只读元信息
  const stripInternal = ({ filePath: _fp, ...pub }) => pub;

  const recentCombined = [...pendingInbox, ...recentInbox.filter((x) => !x.isPending).slice(0, 12), ...formalCurrent.slice(0, 35)]
    .sort((a, b) => b.sortMs - a.sortMs);
  const seenRecent = new Set();
  const dedupRecent = [];
  for (const it of recentCombined) {
    if (seenRecent.has(it.id)) continue;
    seenRecent.add(it.id);
    dedupRecent.push(it);
  }

  const projects = [...projectMap.entries()]
    .map(([slug, title]) => ({ slug, title }))
    .sort((a, b) => a.title.localeCompare(b.title, 'zh-CN'));

  const counts = {
    formalCount: formalCurrent.length,
    verifiedCount: formalVerified.length,
    pendingCount: cursor.ok ? pendingInbox.length : null,
    todayInboxCount: summary.counts.todayInboxCount,
    needsReviewCount: formalNeedsReview.length,
    recentCount: dedupRecent.length
  };

  return {
    status: {
      ...summary.status,
      durationMs: Date.now() - started
    },
    readAt: summary.readAt,
    readAtLabel: summary.readAtLabel,
    boardSnapshotLabel: summary.boardSnapshotLabel,
    boardExists: summary.boardExists,
    workbenchExists: whitelist.has('special:workbench'),
    cursorAvailable: cursor.ok,
    cursorError: cursor.error,
    health: summary.health,
    counts,
    projects,
    recentItems: dedupRecent.slice(0, 60).map(stripInternal),
    pendingItems: pendingInbox.map(stripInternal),
    verifiedItems: formalVerified.map(stripInternal),
    formalItems: formalCurrent.map(stripInternal),
    _whitelist: whitelist
  };
}
