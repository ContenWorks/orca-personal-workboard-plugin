import fs from 'node:fs';
import path from 'node:path';
import {
  PIPELINE_MAX_FILE_BYTES,
  PIPELINE_MIRROR_DIR,
  PIPELINE_STALE_DAYS,
  PIPELINE_STALE_HOURS
} from '../config.mjs';
import { diffCalendarDays, toShanghaiDate, toShanghaiDateTime, todayShanghai } from '../utils/dates.mjs';

export const PIPELINE_BOARD_FILE = 'BOARD.md';
export const PIPELINE_INTAKE_DIR = '01-intake';

const STRICT_INTAKE_FILE_RE = /^(\d{4})-(\d{2})-(\d{2})(?:-triage)?\.md$/;
const STRICT_YMD_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const PROTOCOL_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

export function isValidCalendarDate(year, month, day) {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (year < 1970 || year > 2099 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

export function parseStrictIntakeFilename(fileName) {
  if (typeof fileName !== 'string' || !fileName) return null;
  if (
    fileName.includes('/') ||
    fileName.includes('\\') ||
    fileName.includes('\0') ||
    fileName.includes('..') ||
    fileName.includes('%') ||
    fileName.trim() !== fileName
  ) {
    return null;
  }
  const m = fileName.match(STRICT_INTAKE_FILE_RE);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (!isValidCalendarDate(year, month, day)) return null;
  return {
    file: fileName,
    date: `${m[1]}-${m[2]}-${m[3]}`
  };
}

function isValidYmdString(str) {
  const m = String(str || '').match(STRICT_YMD_RE);
  if (!m) return false;
  return isValidCalendarDate(Number(m[1]), Number(m[2]), Number(m[3]));
}

function inspectSafeDir(dirPath, expectedParentReal = null) {
  let lst;
  try {
    lst = fs.lstatSync(dirPath);
  } catch (err) {
    const code = err?.code;
    if (code === 'ENOENT') return { ok: false, reason: 'missing', code };
    if (code === 'EACCES' || code === 'EPERM') return { ok: false, reason: 'permission_denied', code };
    return { ok: false, reason: 'error', code: code || 'STAT_ERROR' };
  }

  if (lst.isSymbolicLink()) return { ok: false, reason: 'symlink_blocked' };
  if (!lst.isDirectory()) return { ok: false, reason: 'not_directory' };

  let realPath;
  try {
    realPath = fs.realpathSync(dirPath);
  } catch (err) {
    const code = err?.code;
    if (code === 'EACCES' || code === 'EPERM') return { ok: false, reason: 'permission_denied', code };
    return { ok: false, reason: 'error', code: code || 'REALPATH_ERROR' };
  }

  if (expectedParentReal) {
    if (path.dirname(realPath) !== expectedParentReal || !realPath.startsWith(expectedParentReal + path.sep)) {
      return { ok: false, reason: 'escape_blocked' };
    }
  }

  try {
    const entries = fs.readdirSync(realPath);
    return { ok: true, realPath, entries };
  } catch (err) {
    const code = err?.code;
    if (code === 'EACCES' || code === 'EPERM') return { ok: false, reason: 'permission_denied', code };
    return { ok: false, reason: 'error', code: code || 'READDIR_ERROR' };
  }
}

function readSafeFileInternal(filePath, expectedParentReal, { readContent = false, maxBytes = PIPELINE_MAX_FILE_BYTES } = {}) {
  let lst;
  try {
    lst = fs.lstatSync(filePath);
  } catch (err) {
    const code = err?.code;
    if (code === 'ENOENT') return { ok: false, reason: 'missing', code };
    if (code === 'EACCES' || code === 'EPERM') return { ok: false, reason: 'permission_denied', code };
    return { ok: false, reason: 'error', code: code || 'STAT_ERROR' };
  }

  if (lst.isSymbolicLink()) return { ok: false, reason: 'symlink_blocked' };
  if (!lst.isFile()) return { ok: false, reason: 'not_file' };

  let realPath;
  try {
    realPath = fs.realpathSync(filePath);
  } catch (err) {
    const code = err?.code;
    if (code === 'EACCES' || code === 'EPERM') return { ok: false, reason: 'permission_denied', code };
    return { ok: false, reason: 'error', code: code || 'REALPATH_ERROR' };
  }

  if (path.dirname(realPath) !== expectedParentReal || !realPath.startsWith(expectedParentReal + path.sep)) {
    return { ok: false, reason: 'escape_blocked' };
  }

  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  let fd;
  try {
    fd = fs.openSync(realPath, openFlags);
  } catch (err) {
    const code = err?.code;
    if (code === 'ELOOP' || code === 'EMLINK') return { ok: false, reason: 'symlink_blocked', code };
    if (code === 'EACCES' || code === 'EPERM') return { ok: false, reason: 'permission_denied', code };
    if (code === 'ENOENT') return { ok: false, reason: 'missing', code };
    return { ok: false, reason: 'error', code: code || 'OPEN_ERROR' };
  }

  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, reason: 'not_file' };
    if (st.size > maxBytes) {
      return { ok: false, reason: 'file_too_large', size: st.size, maxBytes };
    }
    if (!readContent) {
      return {
        ok: true,
        size: st.size,
        mtimeMs: st.mtimeMs
      };
    }

    const buf = Buffer.alloc(st.size);
    let offset = 0;
    while (offset < st.size) {
      const n = fs.readSync(fd, buf, offset, st.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    const slice = offset === st.size ? buf : buf.subarray(0, offset);
    if (slice.includes(0)) {
      return { ok: false, reason: 'binary_blocked' };
    }
    return {
      ok: true,
      size: st.size,
      mtimeMs: st.mtimeMs,
      content: slice.toString('utf8')
    };
  } catch (err) {
    const code = err?.code;
    if (code === 'EACCES' || code === 'EPERM') return { ok: false, reason: 'permission_denied', code };
    return { ok: false, reason: 'error', code: code || 'READ_ERROR' };
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore close error
    }
  }
}

function describeUnreadableReason(reason) {
  switch (reason) {
    case 'symlink_blocked':
      return '符号链接已按安全边界拦截';
    case 'escape_blocked':
      return '路径越界已按安全边界拦截';
    case 'permission_denied':
      return '文件或目录无读取权限';
    case 'not_file':
      return '目标不是常规 Markdown 文件';
    case 'not_directory':
      return '目标不是常规目录';
    case 'file_too_large':
      return '文件超过只读体积上限';
    case 'binary_blocked':
      return '检测到非文本二进制内容，已拒绝读取';
    case 'missing':
      return '目标不存在';
    default:
      return '文件读取异常';
  }
}

export function makeHeadingAnchor(text) {
  const clean = String(text || '')
    .trim()
    .toLowerCase()
    .replace(/[`*_~[\]()]/g, '')
    .replace(/\s+/g, '-')
    .replace(/[^\p{L}\p{N}_-]/gu, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return clean || 'section';
}

function safeDecodeComponent(str) {
  try {
    return decodeURIComponent(str);
  } catch {
    return null;
  }
}

export function classifyPipelineLink(rawHref, { currentDoc = 'board', boardAvailable = false, readableIntakeSet = new Set(), isWiki = false } = {}) {
  let href = String(rawHref ?? '').trim();
  if (!href) return { kind: 'blocked', reason: 'invalid_target' };
  if (/[\x00-\x1f\x7f]/.test(href)) return { kind: 'blocked', reason: 'invalid_target' };

  if (!isWiki) {
    if (href.startsWith('<')) {
      const closeIdx = href.indexOf('>');
      if (closeIdx > 0) {
        href = href.slice(1, closeIdx).trim();
      }
    } else {
      // Strip optional Markdown title: [text](path "title")
      const titleSplit = href.match(/^(\S+)(?:\s+["'(].*["')])?$/);
      if (titleSplit) href = titleSplit[1];
    }
  }

  if (!href) return { kind: 'blocked', reason: 'invalid_target' };

  // Protocol check before decoding (blocks javascript:, data:, file:, obsidian:, http:, https:, etc.)
  const compactForProto = href.replace(/\s+/g, '');
  if (PROTOCOL_RE.test(compactForProto)) {
    const scheme = compactForProto.slice(0, compactForProto.indexOf(':')).toLowerCase();
    if (scheme === 'http' || scheme === 'https') {
      return { kind: 'blocked', reason: 'out_of_scope_external' };
    }
    return { kind: 'blocked', reason: 'unsafe_protocol' };
  }
  if (href.startsWith('//')) {
    return { kind: 'blocked', reason: 'out_of_scope_external' };
  }

  // Same-document anchor jump
  if (href.startsWith('#')) {
    const decodedAnchor = safeDecodeComponent(href.slice(1));
    if (!decodedAnchor) return { kind: 'blocked', reason: 'invalid_target' };
    return { kind: 'anchor', anchor: makeHeadingAnchor(decodedAnchor), rawAnchor: decodedAnchor.trim() };
  }

  const hashIdx = href.indexOf('#');
  const rawPathPart = hashIdx >= 0 ? href.slice(0, hashIdx) : href;
  const rawAnchorPart = hashIdx >= 0 ? href.slice(hashIdx + 1) : '';

  const decodedPath = safeDecodeComponent(rawPathPart);
  if (decodedPath === null) return { kind: 'blocked', reason: 'invalid_target' };

  // Decode twice check: catch double-encoded traversal or protocol smuggling
  const doubleDecoded = safeDecodeComponent(decodedPath);
  if (doubleDecoded !== null && doubleDecoded !== decodedPath && (doubleDecoded.includes('..') || doubleDecoded.includes('\\'))) {
    return { kind: 'blocked', reason: 'path_traversal' };
  }

  if (
    !decodedPath ||
    decodedPath.includes('\0') ||
    decodedPath.includes('\\') ||
    decodedPath.startsWith('/') ||
    decodedPath.startsWith('~') ||
    /^[a-zA-Z]:/.test(decodedPath) ||
    PROTOCOL_RE.test(decodedPath)
  ) {
    return { kind: 'blocked', reason: 'path_traversal' };
  }

  let anchor = null;
  if (rawAnchorPart) {
    const decodedAnchor = safeDecodeComponent(rawAnchorPart);
    if (decodedAnchor === null) return { kind: 'blocked', reason: 'invalid_target' };
    anchor = makeHeadingAnchor(decodedAnchor);
  }

  const baseDir =
    isWiki &&
    (decodedPath === 'BOARD' ||
      decodedPath === PIPELINE_BOARD_FILE ||
      decodedPath.startsWith(`${PIPELINE_INTAKE_DIR}/`))
      ? '.'
      : currentDoc === 'intake'
        ? PIPELINE_INTAKE_DIR
        : '.';
  const normalized = path.posix.normalize(path.posix.join(baseDir, decodedPath));
  if (normalized === '..' || normalized.startsWith('../') || normalized.startsWith('/')) {
    return { kind: 'blocked', reason: 'path_traversal' };
  }

  const candidate = isWiki && !normalized.endsWith('.md') ? `${normalized}.md` : normalized;

  if (candidate === PIPELINE_BOARD_FILE) {
    return {
      kind: 'internal',
      targetDoc: 'board',
      targetFile: null,
      anchor,
      available: Boolean(boardAvailable)
    };
  }

  if (candidate.startsWith(`${PIPELINE_INTAKE_DIR}/`)) {
    const fileName = candidate.slice(PIPELINE_INTAKE_DIR.length + 1);
    const parsed = parseStrictIntakeFilename(fileName);
    if (!parsed) {
      return { kind: 'blocked', reason: 'out_of_scope' };
    }
    return {
      kind: 'internal',
      targetDoc: 'intake',
      targetFile: parsed.file,
      targetDate: parsed.date,
      anchor,
      available: readableIntakeSet.has(parsed.file)
    };
  }

  return { kind: 'blocked', reason: 'out_of_scope' };
}

/**
 * 安全解析行内 Markdown 为结构化 token 数组（零原始 HTML 透传、零危险协议 href）。
 */
export function parseInlineMarkdown(line, linkCtx) {
  const text = String(line ?? '');
  const tokens = [];
  let i = 0;
  let buf = '';

  const flushText = () => {
    if (buf) {
      tokens.push({ type: 'text', text: buf });
      buf = '';
    }
  };

  while (i < text.length) {
    // 1. Inline code `...`
    if (text[i] === '`') {
      const end = text.indexOf('`', i + 1);
      if (end > i + 1) {
        flushText();
        tokens.push({ type: 'code', text: text.slice(i + 1, end) });
        i = end + 1;
        continue;
      }
    }

    // 2. Markdown image ![alt](url) -> always neutralized (no external/local image fetch)
    if (text[i] === '!' && text[i + 1] === '[') {
      const closeBracket = text.indexOf(']', i + 2);
      if (closeBracket > i + 1 && text[closeBracket + 1] === '(') {
        const closeParen = findClosingParen(text, closeBracket + 1);
        if (closeParen > closeBracket + 1) {
          flushText();
          const alt = text.slice(i + 2, closeBracket).trim();
          tokens.push({ type: 'blocked_image', alt: alt || '图片' });
          i = closeParen + 1;
          continue;
        }
      }
    }

    // 3. Obsidian wikilink [[target|label]] or [[target]]
    if (text[i] === '[' && text[i + 1] === '[') {
      const closeWiki = text.indexOf(']]', i + 2);
      if (closeWiki > i + 2) {
        flushText();
        const inner = text.slice(i + 2, closeWiki);
        const pipeIdx = inner.indexOf('|');
        const target = (pipeIdx >= 0 ? inner.slice(0, pipeIdx) : inner).trim();
        const label = (pipeIdx >= 0 ? inner.slice(pipeIdx + 1) : target).trim();
        tokens.push(buildLinkToken(label || target, target, { ...linkCtx, isWiki: true }));
        i = closeWiki + 2;
        continue;
      }
    }

    // 4. Markdown link [label](href)
    if (text[i] === '[') {
      const closeBracket = findClosingBracket(text, i);
      if (closeBracket > i && text[closeBracket + 1] === '(') {
        const closeParen = findClosingParen(text, closeBracket + 1);
        if (closeParen > closeBracket + 1) {
          flushText();
          const label = text.slice(i + 1, closeBracket);
          const href = text.slice(closeBracket + 2, closeParen);
          tokens.push(buildLinkToken(label || href, href, { ...linkCtx, isWiki: false }));
          i = closeParen + 1;
          continue;
        }
      }
    }

    // 5. Bold **...**
    if (text[i] === '*' && text[i + 1] === '*') {
      const end = text.indexOf('**', i + 2);
      if (end > i + 2) {
        flushText();
        tokens.push({ type: 'strong', children: parseInlineMarkdown(text.slice(i + 2, end), linkCtx) });
        i = end + 2;
        continue;
      }
    }

    // 6. Strikethrough ~~...~~
    if (text[i] === '~' && text[i + 1] === '~') {
      const end = text.indexOf('~~', i + 2);
      if (end > i + 2) {
        flushText();
        tokens.push({ type: 'del', children: parseInlineMarkdown(text.slice(i + 2, end), linkCtx) });
        i = end + 2;
        continue;
      }
    }

    // 7. Italic *...* (single star, not space-adjacent)
    if (text[i] === '*' && text[i + 1] !== '*' && text[i + 1] !== ' ') {
      const end = text.indexOf('*', i + 1);
      if (end > i + 1 && text[end - 1] !== ' ') {
        flushText();
        tokens.push({ type: 'em', children: parseInlineMarkdown(text.slice(i + 1, end), linkCtx) });
        i = end + 1;
        continue;
      }
    }

    buf += text[i];
    i += 1;
  }

  flushText();
  return tokens;
}

function findClosingBracket(str, openIdx) {
  let depth = 0;
  for (let idx = openIdx; idx < str.length; idx++) {
    if (str[idx] === '\\') {
      idx += 1;
      continue;
    }
    if (str[idx] === '[') depth += 1;
    else if (str[idx] === ']') {
      depth -= 1;
      if (depth === 0) return idx;
    }
  }
  return -1;
}

function findClosingParen(str, openIdx) {
  let depth = 0;
  for (let idx = openIdx; idx < str.length; idx++) {
    if (str[idx] === '\\') {
      idx += 1;
      continue;
    }
    if (str[idx] === '(') depth += 1;
    else if (str[idx] === ')') {
      depth -= 1;
      if (depth === 0) return idx;
    }
  }
  return -1;
}

function buildLinkToken(label, rawHref, linkCtx) {
  const cls = classifyPipelineLink(rawHref, linkCtx);
  const cleanLabel = String(label || '').trim() || '链接';
  if (cls.kind === 'internal') {
    return {
      type: 'internal_link',
      text: cleanLabel,
      targetDoc: cls.targetDoc,
      targetFile: cls.targetFile || null,
      targetDate: cls.targetDate || null,
      anchor: cls.anchor || null,
      available: Boolean(cls.available)
    };
  }
  if (cls.kind === 'anchor') {
    return {
      type: 'anchor_link',
      text: cleanLabel,
      anchor: cls.anchor
    };
  }
  return {
    type: 'blocked_link',
    text: cleanLabel,
    reason: cls.reason
  };
}

function splitTableRow(line) {
  let s = String(line || '').trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|')) s = s.slice(0, -1);
  const cells = [];
  let cur = '';
  let inCode = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '\\' && i + 1 < s.length && s[i + 1] === '|') {
      cur += '|';
      i += 1;
      continue;
    }
    if (ch === '`') inCode = !inCode;
    if (ch === '|' && !inCode) {
      cells.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

function isTableSeparatorLine(line) {
  const s = String(line || '').trim();
  if (!s.includes('|')) return false;
  const cells = splitTableRow(s);
  if (!cells.length) return false;
  return cells.every((c) => /^:?-{2,}:?$/.test(c.trim()));
}

function stripFrontmatter(raw) {
  const text = String(raw || '').replace(/^\uFEFF/, '');
  const m = text.match(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/);
  return m ? text.slice(m[0].length) : text;
}

/**
 * 安全解析 Markdown 全文为块级 AST（供前端纯转义渲染，零 dangerouslySetInnerHTML / 原始 HTML 透传）。
 */
export function parseSafePipelineMarkdown(rawContent, linkCtx = {}) {
  const body = stripFrontmatter(rawContent);
  const lines = body.replace(/\r\n/g, '\n').split('\n');
  const blocks = [];
  const headings = [];
  const usedAnchors = new Map();
  let title = null;
  let internalLinkCount = 0;
  let blockedLinkCount = 0;

  const countTokens = (tokens) => {
    for (const t of tokens) {
      if (t.type === 'internal_link' || t.type === 'anchor_link') internalLinkCount += 1;
      else if (t.type === 'blocked_link') blockedLinkCount += 1;
      else if (Array.isArray(t.children)) countTokens(t.children);
    }
    return tokens;
  };

  let idx = 0;
  while (idx < lines.length) {
    const line = lines[idx];
    const trimmed = line.trim();

    if (!trimmed) {
      idx += 1;
      continue;
    }

    // 1. Fenced code block
    const fenceMatch = line.match(/^```([A-Za-z0-9_-]*)\s*$/);
    if (fenceMatch) {
      const lang = fenceMatch[1] || '';
      const codeLines = [];
      idx += 1;
      while (idx < lines.length && !/^```\s*$/.test(lines[idx])) {
        codeLines.push(lines[idx]);
        idx += 1;
      }
      if (idx < lines.length) idx += 1;
      blocks.push({ type: 'code_block', lang, text: codeLines.join('\n') });
      continue;
    }

    // 2. Horizontal rule
    if (/^(?:-{3,}|\*{3,}|_{3,})\s*$/.test(trimmed)) {
      blocks.push({ type: 'hr' });
      idx += 1;
      continue;
    }

    // 3. Heading
    const headingMatch = line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const rawText = headingMatch[2].trim();
      if (!title && level === 1) title = rawText;
      const baseAnchor = makeHeadingAnchor(rawText);
      const seenCount = usedAnchors.get(baseAnchor) || 0;
      usedAnchors.set(baseAnchor, seenCount + 1);
      const anchor = seenCount === 0 ? baseAnchor : `${baseAnchor}-${seenCount}`;
      const tokens = countTokens(parseInlineMarkdown(rawText, linkCtx));
      headings.push({ level, text: rawText, anchor });
      blocks.push({ type: 'heading', level, anchor, tokens });
      idx += 1;
      continue;
    }

    // 4. Blockquote
    if (/^>\s?/.test(trimmed)) {
      const quoteLines = [];
      while (idx < lines.length && /^>\s?/.test(lines[idx].trim())) {
        quoteLines.push(lines[idx].trim().replace(/^>\s?/, ''));
        idx += 1;
      }
      blocks.push({
        type: 'blockquote',
        lines: quoteLines.map((ql) => countTokens(parseInlineMarkdown(ql, linkCtx)))
      });
      continue;
    }

    // 5. GFM Table
    if (line.includes('|') && idx + 1 < lines.length && isTableSeparatorLine(lines[idx + 1])) {
      const headers = splitTableRow(line).map((cell) => countTokens(parseInlineMarkdown(cell, linkCtx)));
      idx += 2;
      const rows = [];
      while (idx < lines.length) {
        const rowLine = lines[idx];
        if (!rowLine.trim() || !rowLine.includes('|')) break;
        const cells = splitTableRow(rowLine).map((cell) => countTokens(parseInlineMarkdown(cell, linkCtx)));
        rows.push(cells);
        idx += 1;
      }
      blocks.push({ type: 'table', headers, rows });
      continue;
    }

    // 6. Unordered or Ordered List
    const ulMatch = line.match(/^(\s*)[-*+]\s+(.*)$/);
    const olMatch = line.match(/^(\s*)\d+\.\s+(.*)$/);
    if (ulMatch || olMatch) {
      const ordered = Boolean(olMatch && !ulMatch);
      const items = [];
      while (idx < lines.length) {
        const cur = lines[idx];
        const m = ordered ? cur.match(/^(\s*)\d+\.\s+(.*)$/) : cur.match(/^(\s*)[-*+]\s+(.*)$/);
        if (!m) break;
        const indent = Math.min(2, Math.floor(m[1].length / 2));
        let itemText = m[2];
        let checkbox = null;
        if (!ordered) {
          const cb = itemText.match(/^\[([ xX])\]\s+(.*)$/);
          if (cb) {
            checkbox = cb[1].toLowerCase() === 'x';
            itemText = cb[2];
          }
        }
        items.push({
          indent,
          checkbox,
          tokens: countTokens(parseInlineMarkdown(itemText, linkCtx))
        });
        idx += 1;
      }
      blocks.push({ type: 'list', ordered, items });
      continue;
    }

    // 7. Paragraph (collect until blank line or block starter)
    const paraLines = [];
    while (idx < lines.length) {
      const cur = lines[idx];
      const t = cur.trim();
      if (!t) break;
      if (
        /^```/.test(cur) ||
        /^#{1,6}\s+/.test(cur) ||
        /^>\s?/.test(t) ||
        /^(?:-{3,}|\*{3,}|_{3,})\s*$/.test(t) ||
        /^(\s*)[-*+]\s+/.test(cur) ||
        /^(\s*)\d+\.\s+/.test(cur) ||
        (cur.includes('|') && idx + 1 < lines.length && isTableSeparatorLine(lines[idx + 1]))
      ) {
        break;
      }
      paraLines.push(t);
      idx += 1;
    }
    if (paraLines.length) {
      blocks.push({
        type: 'paragraph',
        tokens: countTokens(parseInlineMarkdown(paraLines.join(' '), linkCtx))
      });
    } else {
      // Fallback advance if single non-blank line matched nothing
      blocks.push({
        type: 'paragraph',
        tokens: countTokens(parseInlineMarkdown(trimmed, linkCtx))
      });
      idx += 1;
    }
  }

  return {
    title,
    blocks,
    headings,
    stats: {
      internalLinkCount,
      blockedLinkCount
    }
  };
}

function extractHeaderDateHint(rawContent) {
  const headLines = String(rawContent || '').split(/\r?\n/).slice(0, 8);
  for (const line of headLines) {
    const m = line.match(/\b(\d{4}-\d{2}-\d{2})\b/);
    if (m && isValidYmdString(m[1])) return m[1];
  }
  return null;
}

function scanMirrorIndex({ mirrorDir = PIPELINE_MIRROR_DIR, now = new Date(), readBoardHeadForDate = false } = {}) {
  const started = Date.now();
  const nowMs = now.getTime();
  const readAt = now.toISOString();
  const readAtLabel = toShanghaiDateTime(now);
  const todayYmd = todayShanghai(now);

  const rootCheck = inspectSafeDir(mirrorDir);
  if (!rootCheck.ok) {
    const isMissing = rootCheck.reason === 'missing';
    return {
      rootOk: false,
      realRoot: null,
      realIntakeDir: null,
      boardCheck: { ok: false, reason: rootCheck.reason },
      intakeDirCheck: { ok: false, reason: rootCheck.reason },
      intakeFiles: [],
      readableIntakeSet: new Set(),
      summary: {
        status: {
          state: isMissing ? 'missing' : 'unreadable',
          label: isMissing ? '镜像目录缺失' : '镜像不可读',
          message: isMissing
            ? '未找到本机镜像目录（~/work/WorkboardMirror）。仅支持只读查看本地镜像，不触发同步或访问原库。'
            : `本地镜像根目录不可读：${describeUnreadableReason(rootCheck.reason)}。`,
          readAt,
          readAtLabel,
          durationMs: Date.now() - started
        },
        readAt,
        readAtLabel,
        mirrorDate: null,
        mirrorUpdatedLabel: null,
        latestIntakeDate: null,
        boardAvailable: false,
        boardEmpty: false,
        intakeCount: 0,
        unreadableIntakeCount: 0,
        blockedSymlinkCount: rootCheck.reason === 'symlink_blocked' ? 1 : 0,
        stale: false,
        staleReason: null
      }
    };
  }

  const realRoot = rootCheck.realPath;
  const boardPath = path.join(realRoot, PIPELINE_BOARD_FILE);
  const boardCheck = readSafeFileInternal(boardPath, realRoot, { readContent: readBoardHeadForDate });

  const intakePath = path.join(realRoot, PIPELINE_INTAKE_DIR);
  const intakeDirCheck = inspectSafeDir(intakePath, realRoot);

  const intakeFiles = [];
  const readableIntakeSet = new Set();
  let blockedSymlinkCount = 0;
  let unreadableIntakeCount = 0;

  if (boardCheck.reason === 'symlink_blocked' || boardCheck.reason === 'escape_blocked') {
    blockedSymlinkCount += 1;
  }
  if (intakeDirCheck.reason === 'symlink_blocked' || intakeDirCheck.reason === 'escape_blocked') {
    blockedSymlinkCount += 1;
  }

  if (intakeDirCheck.ok) {
    for (const entryName of intakeDirCheck.entries) {
      const parsed = parseStrictIntakeFilename(entryName);
      if (!parsed) continue; // Strictly ignore non-date files, subdirectories, hidden files, etc.
      const fullPath = path.join(intakeDirCheck.realPath, parsed.file);
      const st = readSafeFileInternal(fullPath, intakeDirCheck.realPath, { readContent: false });
      if (st.ok) {
        readableIntakeSet.add(parsed.file);
        intakeFiles.push({
          file: parsed.file,
          date: parsed.date,
          size: st.size,
          empty: st.size === 0,
          mtimeMs: st.mtimeMs,
          mtimeDate: toShanghaiDate(st.mtimeMs),
          mtimeLabel: toShanghaiDateTime(st.mtimeMs),
          readable: true,
          unreadableReason: null
        });
      } else if (st.reason === 'symlink_blocked' || st.reason === 'escape_blocked') {
        blockedSymlinkCount += 1;
      } else if (st.reason !== 'missing') {
        unreadableIntakeCount += 1;
        intakeFiles.push({
          file: parsed.file,
          date: parsed.date,
          size: null,
          empty: false,
          mtimeMs: null,
          mtimeDate: null,
          mtimeLabel: null,
          readable: false,
          unreadableReason: describeUnreadableReason(st.reason)
        });
      }
    }
  }

  intakeFiles.sort((a, b) => b.date.localeCompare(a.date) || b.file.localeCompare(a.file));

  const readableIntakes = intakeFiles.filter((f) => f.readable);
  const boardAvailable = boardCheck.ok;
  const boardEmpty = boardAvailable && (readBoardHeadForDate ? String(boardCheck.content || '').trim().length === 0 : boardCheck.size === 0);
  const boardUnreadable = !boardCheck.ok && boardCheck.reason !== 'missing';
  const intakeDirUnreadable = !intakeDirCheck.ok && intakeDirCheck.reason !== 'missing';

  const latestIntakeDate = readableIntakes[0]?.date || null;
  const boardHeaderDate = boardAvailable && readBoardHeadForDate ? extractHeaderDateHint(boardCheck.content) : null;
  let latestMtimeMs = boardAvailable ? boardCheck.mtimeMs : 0;
  for (const f of readableIntakes) {
    if (f.mtimeMs && f.mtimeMs > latestMtimeMs) latestMtimeMs = f.mtimeMs;
  }
  if (!latestMtimeMs) latestMtimeMs = null;

  const mirrorMtimeDate = latestMtimeMs ? toShanghaiDate(latestMtimeMs) : null;
  const mirrorUpdatedLabel = latestMtimeMs ? toShanghaiDateTime(latestMtimeMs) : null;
  const mirrorDate = mirrorMtimeDate || latestIntakeDate || boardHeaderDate || null;

  const hasAnyReadable = boardAvailable || readableIntakes.length > 0;
  const isAllBlank =
    (!boardAvailable && readableIntakes.length === 0) ||
    (boardAvailable && boardEmpty && readableIntakes.length === 0);

  let stale = false;
  let staleReason = null;
  if (hasAnyReadable && !isAllBlank) {
    const mtimeAgeHours = latestMtimeMs ? (nowMs - latestMtimeMs) / 3_600_000 : null;
    const intakeAgeDays = latestIntakeDate ? diffCalendarDays(todayYmd, latestIntakeDate) : null;
    const headerAgeDays = !latestIntakeDate && boardHeaderDate ? diffCalendarDays(todayYmd, boardHeaderDate) : null;

    if (mtimeAgeHours !== null && mtimeAgeHours > PIPELINE_STALE_HOURS) {
      stale = true;
      staleReason = `镜像文件最后更新距今已超过 ${Math.round(mtimeAgeHours)} 小时（最近文件时间 ${mirrorUpdatedLabel}）`;
    } else if (intakeAgeDays !== null && intakeAgeDays > PIPELINE_STALE_DAYS) {
      stale = true;
      staleReason = `最新分拣单日期（${latestIntakeDate}）距今已超过 ${intakeAgeDays} 天`;
    } else if (headerAgeDays !== null && headerAgeDays > PIPELINE_STALE_DAYS) {
      stale = true;
      staleReason = `BOARD 标注日期（${boardHeaderDate}）距今已超过 ${headerAgeDays} 天`;
    }
  }

  const hasReadError = boardUnreadable || intakeDirUnreadable || unreadableIntakeCount > 0 || blockedSymlinkCount > 0;

  let state = 'ok';
  let label = '镜像正常';
  let message = `仅只读展示本地镜像中的 BOARD.md 与 ${readableIntakes.length} 份 01-intake 分拣单（不读取日志或原库，不另开刷新）。`;

  if (!hasAnyReadable) {
    if (hasReadError) {
      state = 'unreadable';
      label = '镜像不可读';
      const reasons = [];
      if (boardUnreadable) reasons.push(`BOARD.md：${describeUnreadableReason(boardCheck.reason)}`);
      if (intakeDirUnreadable) reasons.push(`01-intake：${describeUnreadableReason(intakeDirCheck.reason)}`);
      if (blockedSymlinkCount > 0) reasons.push(`已拦截 ${blockedSymlinkCount} 处符号链接/越界项`);
      if (unreadableIntakeCount > 0) reasons.push(`${unreadableIntakeCount} 份分拣单不可读`);
      message = `本地镜像存在不可读项：${reasons.join('；')}。`;
    } else {
      state = 'empty';
      label = '镜像为空';
      message = '镜像目录存在，但未发现 BOARD.md 或严格日期形态的 01-intake 分拣单。';
    }
  } else if (isAllBlank) {
    state = 'empty';
    label = '镜像为空';
    message = 'BOARD.md 内容为空且 01-intake 暂无分拣单。';
  } else if (hasReadError) {
    state = 'partial_unreadable';
    label = stale ? '部分不可读·陈旧' : '部分不可读';
    const reasons = [];
    if (boardUnreadable) reasons.push(`BOARD.md ${describeUnreadableReason(boardCheck.reason)}`);
    if (intakeDirUnreadable) reasons.push(`01-intake ${describeUnreadableReason(intakeDirCheck.reason)}`);
    if (unreadableIntakeCount > 0) reasons.push(`${unreadableIntakeCount} 份分拣单不可读`);
    if (blockedSymlinkCount > 0) reasons.push(`已拦截 ${blockedSymlinkCount} 处符号链接/越界项`);
    if (staleReason) reasons.push(staleReason);
    message = `镜像可部分读取，但存在异常：${reasons.join('；')}。`;
  } else if (stale) {
    state = 'stale';
    label = '镜像陈旧';
    message = `${staleReason}。当前仅展示现有本地镜像快照，不自动触发远端同步或刷新。`;
  }

  return {
    rootOk: true,
    realRoot,
    realIntakeDir: intakeDirCheck.ok ? intakeDirCheck.realPath : null,
    boardCheck,
    intakeDirCheck,
    intakeFiles,
    readableIntakeSet,
    summary: {
      status: {
        state,
        label,
        message,
        readAt,
        readAtLabel,
        durationMs: Date.now() - started
      },
      readAt,
      readAtLabel,
      mirrorDate,
      mirrorUpdatedLabel,
      latestIntakeDate,
      boardAvailable,
      boardEmpty,
      intakeCount: readableIntakes.length,
      unreadableIntakeCount,
      blockedSymlinkCount,
      stale,
      staleReason
    }
  };
}

/**
 * 极速轻量摘要（<2ms），供 GET /api/board 顶栏状态与页签徽章使用，不读取分拣单正文。
 */
export function readPipelineMirrorSummary({ mirrorDir = PIPELINE_MIRROR_DIR, now = new Date() } = {}) {
  return scanMirrorIndex({ mirrorDir, now, readBoardHeadForDate: true }).summary;
}

/**
 * 按需只读查看镜像中的 BOARD.md 或单份严格日期形态 01-intake 分拣单。
 * 对非白名单目标、路径越界和符号链接直接返回安全拦截错误（statusCode 403/400/404）。
 */
export function readPipelineMirrorDocument({
  mirrorDir = PIPELINE_MIRROR_DIR,
  doc = 'board',
  file = null,
  now = new Date()
} = {}) {
  const docKind = String(doc || 'board').trim();
  if (docKind !== 'board' && docKind !== 'intake') {
    return {
      ok: false,
      statusCode: 400,
      code: 'INVALID_DOC_KIND',
      error: '仅允许读取 BOARD.md（doc=board）或 01-intake 分拣单（doc=intake）'
    };
  }

  const rawFile = file === null || file === undefined ? '' : String(file);
  if (docKind === 'board' && rawFile && rawFile !== PIPELINE_BOARD_FILE) {
    return {
      ok: false,
      statusCode: 403,
      code: 'NON_WHITELIST_TARGET',
      error: '仅允许访问 BOARD.md，禁止访问其他文件或目录'
    };
  }

  let requestedIntake = null;
  if (docKind === 'intake' && rawFile) {
    requestedIntake = parseStrictIntakeFilename(rawFile);
    if (!requestedIntake) {
      return {
        ok: false,
        statusCode: 403,
        code: 'NON_WHITELIST_TARGET',
        error: '仅允许访问 01-intake 下严格日期形态（YYYY-MM-DD-triage.md 或 YYYY-MM-DD.md）的分拣单'
      };
    }
  }

  const index = scanMirrorIndex({ mirrorDir, now, readBoardHeadForDate: true });
  const publicIntakeFiles = index.intakeFiles.map(({ mtimeMs: _m, ...pub }) => pub);

  if (!index.rootOk) {
    if (requestedIntake) {
      const blockedRoot = index.summary.blockedSymlinkCount > 0;
      return {
        ok: false,
        statusCode: blockedRoot ? 403 : 404,
        code: blockedRoot ? 'SYMLINK_BLOCKED' : 'MIRROR_UNAVAILABLE',
        error: index.summary.status.message
      };
    }
    return {
      ok: true,
      data: {
        summary: index.summary,
        intakeFiles: [],
        activeDoc: {
          kind: docKind,
          relPath: docKind === 'board' ? PIPELINE_BOARD_FILE : null,
          file: null,
          date: null,
          state: index.summary.status.state,
          error: index.summary.status.message,
          title: null,
          mtimeLabel: null,
          blocks: [],
          headings: [],
          stats: { internalLinkCount: 0, blockedLinkCount: 0 }
        }
      }
    };
  }

  const linkCtx = {
    currentDoc: docKind,
    boardAvailable: index.summary.boardAvailable,
    readableIntakeSet: index.readableIntakeSet
  };

  if (docKind === 'board') {
    const bc = index.boardCheck;
    if (!bc.ok) {
      const state = bc.reason === 'missing' ? (index.summary.intakeCount === 0 ? 'empty' : 'missing') : 'unreadable';
      return {
        ok: true,
        data: {
          summary: index.summary,
          intakeFiles: publicIntakeFiles,
          activeDoc: {
            kind: 'board',
            relPath: PIPELINE_BOARD_FILE,
            file: PIPELINE_BOARD_FILE,
            date: null,
            state,
            error:
              bc.reason === 'missing'
                ? '镜像中未找到 BOARD.md。'
                : `BOARD.md 不可读：${describeUnreadableReason(bc.reason)}。`,
            title: 'BOARD.md',
            mtimeLabel: null,
            blocks: [],
            headings: [],
            stats: { internalLinkCount: 0, blockedLinkCount: 0 }
          }
        }
      };
    }

    const trimmed = String(bc.content || '').trim();
    if (!trimmed) {
      return {
        ok: true,
        data: {
          summary: index.summary,
          intakeFiles: publicIntakeFiles,
          activeDoc: {
            kind: 'board',
            relPath: PIPELINE_BOARD_FILE,
            file: PIPELINE_BOARD_FILE,
            date: toShanghaiDate(bc.mtimeMs),
            state: 'empty',
            error: 'BOARD.md 内容为空。',
            title: 'BOARD.md',
            mtimeLabel: toShanghaiDateTime(bc.mtimeMs),
            blocks: [],
            headings: [],
            stats: { internalLinkCount: 0, blockedLinkCount: 0 }
          }
        }
      };
    }

    const parsed = parseSafePipelineMarkdown(bc.content, linkCtx);
    return {
      ok: true,
      data: {
        summary: index.summary,
        intakeFiles: publicIntakeFiles,
        activeDoc: {
          kind: 'board',
          relPath: PIPELINE_BOARD_FILE,
          file: PIPELINE_BOARD_FILE,
          date: toShanghaiDate(bc.mtimeMs),
          state: 'ok',
          error: null,
          title: parsed.title || 'BOARD.md',
          mtimeLabel: toShanghaiDateTime(bc.mtimeMs),
          blocks: parsed.blocks,
          headings: parsed.headings,
          stats: parsed.stats
        }
      }
    };
  }

  // docKind === 'intake'
  if (!index.intakeDirCheck.ok) {
    if (requestedIntake) {
      const isSymlink = index.intakeDirCheck.reason === 'symlink_blocked' || index.intakeDirCheck.reason === 'escape_blocked';
      return {
        ok: false,
        statusCode: isSymlink ? 403 : index.intakeDirCheck.reason === 'missing' ? 404 : 422,
        code: isSymlink ? 'SYMLINK_BLOCKED' : index.intakeDirCheck.reason === 'missing' ? 'DOC_NOT_FOUND' : 'DOC_UNREADABLE',
        error: `01-intake 不可访问：${describeUnreadableReason(index.intakeDirCheck.reason)}`
      };
    }
    return {
      ok: true,
      data: {
        summary: index.summary,
        intakeFiles: [],
        activeDoc: {
          kind: 'intake',
          relPath: null,
          file: null,
          date: null,
          state: index.intakeDirCheck.reason === 'missing' ? 'empty' : 'unreadable',
          error:
            index.intakeDirCheck.reason === 'missing'
              ? '镜像中未找到 01-intake 目录。'
              : `01-intake 目录不可读：${describeUnreadableReason(index.intakeDirCheck.reason)}。`,
          title: null,
          mtimeLabel: null,
          blocks: [],
          headings: [],
          stats: { internalLinkCount: 0, blockedLinkCount: 0 }
        }
      }
    };
  }

  let targetMeta = requestedIntake;
  if (!targetMeta) {
    const firstReadable = index.intakeFiles.find((f) => f.readable) || index.intakeFiles[0] || null;
    if (!firstReadable) {
      return {
        ok: true,
        data: {
          summary: index.summary,
          intakeFiles: publicIntakeFiles,
          activeDoc: {
            kind: 'intake',
            relPath: null,
            file: null,
            date: null,
            state: 'empty',
            error: '01-intake 目录下暂无严格日期形态的分拣单。',
            title: null,
            mtimeLabel: null,
            blocks: [],
            headings: [],
            stats: { internalLinkCount: 0, blockedLinkCount: 0 }
          }
        }
      };
    }
    targetMeta = { file: firstReadable.file, date: firstReadable.date };
  }

  const targetFullPath = path.join(index.realIntakeDir, targetMeta.file);
  const fc = readSafeFileInternal(targetFullPath, index.realIntakeDir, { readContent: true });

  if (!fc.ok) {
    if (fc.reason === 'symlink_blocked' || fc.reason === 'escape_blocked') {
      return {
        ok: false,
        statusCode: 403,
        code: 'SYMLINK_BLOCKED',
        error: `已拦截符号链接或路径越界目标：${PIPELINE_INTAKE_DIR}/${targetMeta.file}`
      };
    }
    if (fc.reason === 'missing') {
      return {
        ok: false,
        statusCode: 404,
        code: 'DOC_NOT_FOUND',
        error: `镜像中不存在分拣单：${PIPELINE_INTAKE_DIR}/${targetMeta.file}`
      };
    }
    return {
      ok: true,
      data: {
        summary: index.summary,
        intakeFiles: publicIntakeFiles,
        activeDoc: {
          kind: 'intake',
          relPath: `${PIPELINE_INTAKE_DIR}/${targetMeta.file}`,
          file: targetMeta.file,
          date: targetMeta.date,
          state: 'unreadable',
          error: `分拣单不可读：${describeUnreadableReason(fc.reason)}。`,
          title: targetMeta.file,
          mtimeLabel: null,
          blocks: [],
          headings: [],
          stats: { internalLinkCount: 0, blockedLinkCount: 0 }
        }
      }
    };
  }

  const trimmed = String(fc.content || '').trim();
  if (!trimmed) {
    return {
      ok: true,
      data: {
        summary: index.summary,
        intakeFiles: publicIntakeFiles,
        activeDoc: {
          kind: 'intake',
          relPath: `${PIPELINE_INTAKE_DIR}/${targetMeta.file}`,
          file: targetMeta.file,
          date: targetMeta.date,
          state: 'empty',
          error: '该日期分拣单内容为空。',
          title: targetMeta.file,
          mtimeLabel: toShanghaiDateTime(fc.mtimeMs),
          blocks: [],
          headings: [],
          stats: { internalLinkCount: 0, blockedLinkCount: 0 }
        }
      }
    };
  }

  const parsed = parseSafePipelineMarkdown(fc.content, linkCtx);
  return {
    ok: true,
    data: {
      summary: index.summary,
      intakeFiles: publicIntakeFiles,
      activeDoc: {
        kind: 'intake',
        relPath: `${PIPELINE_INTAKE_DIR}/${targetMeta.file}`,
        file: targetMeta.file,
        date: targetMeta.date,
        state: 'ok',
        error: null,
        title: parsed.title || targetMeta.file,
        mtimeLabel: toShanghaiDateTime(fc.mtimeMs),
        blocks: parsed.blocks,
        headings: parsed.headings,
        stats: parsed.stats
      }
    }
  };
}
