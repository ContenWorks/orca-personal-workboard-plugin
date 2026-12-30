import crypto from 'node:crypto';

export const CORRELATION_ID_RE = /\bbd_[a-f0-9]{8}\b/i;
export const CORRELATION_ID_GLOBAL_RE = /\bbd_[a-f0-9]{8}\b/gi;

function sha1Hex(text, len = 12) {
  return crypto.createHash('sha1').update(String(text || '')).digest('hex').slice(0, len);
}

export function normalizeTitleCore(title) {
  return String(title || '')
    .replace(/[\s，。、：:；;（）()「」『』“”"'｜|,.\/\\\-—_·!?！？]/g, '')
    .toLowerCase()
    .trim();
}

/**
 * 稳定来源身份：基于「文件名 + 最早可追溯标题（优先 formerTitles 末尾/原始标题，否则当前规范标题）」生成。
 * 即使任务标题后续微调（或登记了「原标题」），仍可结合别名表与同行相似度追踪到同一底层任务。
 */
export function computeStableSourceKey({ file, title, formerTitles = [] }) {
  const cleanFile = String(file || '').trim();
  const anchorTitle =
    Array.isArray(formerTitles) && formerTitles.length
      ? formerTitles[formerTitles.length - 1]
      : title;
  const norm = normalizeTitleCore(anchorTitle || title);
  return `src_${sha1Hex(`${cleanFile}::${norm}`, 12)}`;
}

export function generateCorrelationId() {
  return `bd_${crypto.randomBytes(4).toString('hex')}`;
}

export function extractCorrelationIds(text) {
  const matches = String(text || '').match(CORRELATION_ID_GLOBAL_RE) || [];
  return [...new Set(matches.map((m) => m.toLowerCase()))];
}

export function extractFirstCorrelationId(text) {
  const m = String(text || '').match(CORRELATION_ID_RE);
  return m ? m[0].toLowerCase() : null;
}

/**
 * 仅从 Orca Item 明确声明字段（description / title）按约定独立行或显式前缀提取关联号。
 * 绝不从回执正文、派发报告、closeNote 或其他会话引用中提取，防止后发报告提及旧关联号时抢占归属！
 */
export function extractDeclaredItemCorrelationIds({ title = '', description = '' } = {}) {
  const found = new Set();

  // 1) description 按行解析：支持独立行「【关联号】bd_xxxxxxxx」、「看板关联号 bd_xxxxxxxx」或纯关联号行
  if (description) {
    const lines = String(description).replace(/\r\n?/g, '\n').split('\n');
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      let m = line.match(/^【关联号】\s*(bd_[a-f0-9]{8})\b/i);
      if (m) {
        found.add(m[1].toLowerCase());
        continue;
      }
      m = line.match(/^看板关联号[：:\s]+(bd_[a-f0-9]{8})\b/i);
      if (m) {
        found.add(m[1].toLowerCase());
        continue;
      }
      m = line.match(/^(bd_[a-f0-9]{8})$/i);
      if (m) {
        found.add(m[1].toLowerCase());
      }
    }
  }

  // 2) title 仅接受显式「【关联号】bd_xxxxxxxx」或「看板关联号 bd_xxxxxxxx」标记
  if (title) {
    const titleStr = String(title);
    const re = /(?:【关联号】|看板关联号[：:\s]+)\s*(bd_[a-f0-9]{8})\b/gi;
    for (const m of titleStr.matchAll(re)) {
      found.add(m[1].toLowerCase());
    }
  }

  return [...found];
}

function bigramOverlap(a, b) {
  const na = normalizeTitleCore(a);
  const nb = normalizeTitleCore(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  if (na.includes(nb) || nb.includes(na)) {
    return 0.85 + (0.15 * Math.min(na.length, nb.length)) / Math.max(na.length, nb.length);
  }
  const setA = new Set();
  for (let i = 0; i + 1 < na.length; i++) setA.add(na.slice(i, i + 2));
  const setB = new Set();
  for (let i = 0; i + 1 < nb.length; i++) setB.add(nb.slice(i, i + 2));
  let inter = 0;
  for (const k of setA) if (setB.has(k)) inter++;
  return setA.size + setB.size ? (2 * inter) / (setA.size + setB.size) : 0;
}

/**
 * 判断一条持久化的派发记录或显式关联是否归属于当前任务：
 * 1) 精确 taskId 或 sourceKey 命中；
 * 2) 同文件 + formerTitles 与历史标题/别名精确命中（支持改标题后留存「原标题」）；
 * 3) 同文件 + 相同行号且标题核心相似度 >= 0.55（支持同行小幅改词，防止行号漂移误匹配其他任务）。
 */
export function matchesTaskIdentity(task, record) {
  if (!task || !record) return false;
  if (record.taskId && task.id && record.taskId === task.id) return true;
  if (record.sourceKey && task.sourceKey && record.sourceKey === task.sourceKey) return true;

  const taskFile = String(task.file || '').trim();
  const recFile = String(record.file || '').trim();
  if (!taskFile || !recFile || taskFile !== recFile) return false;

  const taskNormSet = new Set(
    [task.title, ...(task.formerTitles || [])].map(normalizeTitleCore).filter(Boolean)
  );
  const recNormSet = new Set(
    [record.title, ...(record.titleAliases || [])].map(normalizeTitleCore).filter(Boolean)
  );
  for (const n of taskNormSet) {
    if (recNormSet.has(n)) return true;
  }

  if (
    record.lineNumber &&
    task.lineNumber &&
    Number(record.lineNumber) === Number(task.lineNumber)
  ) {
    for (const rt of [record.title, ...(record.titleAliases || [])].filter(Boolean)) {
      if (bigramOverlap(task.title, rt) >= 0.55) return true;
    }
  }

  // 同文件标题小幅改写（行号也因上方增删偏移时），仅在极高相似度 >= 0.78 时仍识别为同一来源任务
  for (const rt of [record.title, ...(record.titleAliases || [])].filter(Boolean)) {
    if (bigramOverlap(task.title, rt) >= 0.78) return true;
  }

  return false;
}
