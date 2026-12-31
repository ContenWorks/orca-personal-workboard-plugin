import { createHash, randomBytes } from 'node:crypto'

export const PLUGIN_VERSION = '0.3.12'
export const SCHEMA_VERSION = 2
export const MARK_DONE_RECEIPT_AUTO_COLLAPSE_MS = 10_000

export const BOARD_DIAGNOSTIC_REASONS = Object.freeze([
  'platform_unsupported',
  'node_not_found',
  'packaged_backend_unavailable',
  'bootstrap_failed',
  'pair_missing',
  'pair_unsafe_permissions',
  'pair_invalid',
  'pair_target_missing',
  'server_hash_mismatch',
  'node_mismatch',
  'service_not_running',
  'port_occupied_other',
  'wrong_backend_dir',
  'wrong_node_process',
  'wrong_process_command',
  'health_identity_mismatch',
  'socket_identity_mismatch',
  'connection_interrupted',
  'vault_missing',
  'vault_permission_denied',
  'source_invalid',
  'read_busy'
])

export const ALLOWED_RPC_METHODS = Object.freeze([
  'board.read',
  'board.bootstrap',
  'health.capabilities',
  'session.open',
  'macHome.preview',
  'macHome.send',
  'macHome.readback',
  'macHome.open',
  'task.create',
  'task.location.open',
  'task.glance.save',
  'task.update.preview',
  'task.update.apply',
  'task.update.retrySide',
  'task.update.rollback',
  'task.update.undo',
  'ops.receipt.dismiss',
  'reminders.requestAuth',
  'reminders.openSettings'
])

export const ALLOWED_GLANCE_FIELDS = Object.freeze(['setWaitingFor', 'setNextAfterCondition'])

export const ALLOWED_ACTION_STATES = Object.freeze([
  'keep',
  'active',
  'follow',
  'unassigned',
  'paused',
  'held',
  'waiting_decision',
  'blocked'
])

export const CLOSEOUT_SOURCE_LABELS = Object.freeze({
  offline: '线下沟通',
  dingtalk: '钉钉',
  meeting: '会议',
  doc_mail: '文档·邮件',
  self_check: '自验'
})

export const RESERVED_EXTENSIONS = Object.freeze({
  closeoutBackfill: Object.freeze({
    item: 106,
    supported: true,
    schemaVersion: 3,
    modes: Object.freeze(['close', 'backfill']),
    reservedFields: Object.freeze(['closeoutBackfill'])
  }),
  macHomeDispatch: Object.freeze({
    supported: true,
    targetBotName: 'mac 助手',
    forbidsSilentFallback: true
  })
})

export function isValidCalendarYmd(ymd) {
  if (typeof ymd !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return false
  const [y, m, d] = ymd.split('-').map(Number)
  if (y < 1990 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return false
  const dt = new Date(Date.UTC(y, m - 1, d))
  return dt.getUTCFullYear() === y && dt.getUTCMonth() + 1 === m && dt.getUTCDate() === d
}

export function todayShanghai(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(now)
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]))
  return `${map.year}-${map.month}-${map.day}`
}

export const CORRELATION_ID_RE = /\bbd_[a-f0-9]{8}\b/i
export const SAFE_ID_RE = /^[A-Za-z0-9_.:-]{1,160}$/
export const BLOCK_HASH_RE = /^[a-f0-9]{16}$/
export const ORCA_SESSION_PREFIX_RE = /^orca_session_id:/i
export const CHAT_PREFIX_RE = /^chat:/i
export const TERMINAL_HANDLE_RE = /^[A-Za-z0-9_.:-]{2,160}$/

export function isRealTerminalHandle(value) {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  if (!trimmed) return false
  if (ORCA_SESSION_PREFIX_RE.test(trimmed) || CHAT_PREFIX_RE.test(trimmed)) return false
  return TERMINAL_HANDLE_RE.test(trimmed)
}

export function extractOrcaSessionId(value) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed) return null
  const stripped = trimmed.replace(ORCA_SESSION_PREFIX_RE, '').replace(CHAT_PREFIX_RE, '').trim()
  return /^[A-Za-z0-9_-]{8,128}$/.test(stripped) ? stripped.toLowerCase() : null
}

export function sha256Hex(value, length = 64) {
  return createHash('sha256').update(String(value ?? '')).digest('hex').slice(0, length)
}

export function computeStableReceiptKey(sourceKey) {
  return `rcpt_${sha256Hex(`receipt::${String(sourceKey || '')}`, 20)}`
}

export function generateOpaqueId(prefix, byteLen = 8) {
  return `${prefix}_${randomBytes(byteLen).toString('hex')}`
}

export function generateCorrelationId() {
  return `bd_${randomBytes(4).toString('hex')}`
}

export function makeCodedError(code, message, extra = {}) {
  const err = new Error(message || code)
  err.code = code
  Object.assign(err, extra)
  return err
}

export function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

export function assertAllowedKeys(input, allowedKeys, label = 'input') {
  if (!isPlainObject(input)) {
    throw makeCodedError('invalid_params', `${label} 必须为结构化对象`)
  }
  const allowed = new Set(allowedKeys)
  for (const key of Object.keys(input)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype' || !allowed.has(key)) {
      throw makeCodedError('invalid_params', `${label} 包含未授权字段：${key}`)
    }
  }
  return input
}

export function assertBoundedString(value, { name = 'field', min = 1, max = 240, pattern = null } = {}) {
  if (typeof value !== 'string') {
    throw makeCodedError('invalid_params', `${name} 必须为字符串`)
  }
  if (value.length < min || value.length > max) {
    throw makeCodedError('invalid_params', `${name} 长度超出限制（${min}..${max}）`)
  }
  if (pattern && !pattern.test(value)) {
    throw makeCodedError('invalid_params', `${name} 格式非法`)
  }
  return value
}

export function sanitizeSingleLine(raw, maxLen = 240) {
  return String(raw ?? '')
    .replace(/[\u0000-\u001F\u007F]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen)
}

/**
 * Latest live Web (Dec 30) inline glance validation for 「在等」 / 「下一步」:
 * - Normalizes whitespace and control chars to single line.
 * - Rejects over-length (200 for setWaitingFor, 240 for setNextAfterCondition) instead of silently truncating.
 * - Rejects Obsidian wiki-links `[[` and Markdown links `](` to protect Markdown syntax.
 * - Empty string `""` is valid and clears the explicit line cleanly.
 */
export function validateGlanceFieldValue(field, rawValue) {
  if (!ALLOWED_GLANCE_FIELDS.includes(field)) {
    throw makeCodedError('invalid_params', `不支持的内联字段：${field}`, { statusCode: 400 })
  }
  if (rawValue !== null && rawValue !== undefined && typeof rawValue !== 'string') {
    throw makeCodedError('invalid_params', `${field} 必须为字符串或空`, { statusCode: 400 })
  }
  const normalized = String(rawValue ?? '')
    .replace(/[\u0000-\u001f\u007f\s]+/g, ' ')
    .trim()
  const max = field === 'setWaitingFor' ? 200 : 240
  if (normalized.length > max) {
    throw makeCodedError('GLANCE_TOO_LONG', `最多 ${max} 字，请缩短`, { statusCode: 400 })
  }
  if (/\[\[|\]\(/.test(normalized)) {
    throw makeCodedError('GLANCE_MARKDOWN_LINK', '请填写纯文本或直接粘贴网址', { statusCode: 400 })
  }
  return normalized
}

export function safeTruncateDisplay(value, maxLen = 240) {
  if (value == null) return ''
  if (typeof value !== 'string') {
    throw makeCodedError('source', '看板文本字段类型非法')
  }
  const cleaned = value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]+/g, ' ').trim()
  if (cleaned.length <= maxLen) return cleaned
  return `${cleaned.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`
}

export function sanitizePromptText(raw, maxLen = 4000) {
  const cleaned = String(raw ?? '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .trim()
    .slice(0, maxLen)
  if (!cleaned) return ''
  return cleaned.startsWith('-') ? `任务说明：\n${cleaned}` : cleaned
}

export function validateCloseoutBackfill(raw) {
  assertAllowedKeys(raw, ['mode', 'note', 'source', 'context', 'actualDoneDate'], 'task.update.closeoutBackfill')
  const mode = raw.mode === 'backfill' ? 'backfill' : raw.mode === 'close' ? 'close' : null
  if (!mode) {
    throw makeCodedError('INVALID_CLOSEOUT_BACKFILL', 'closeoutBackfill.mode 必须为 close 或 backfill', { statusCode: 400 })
  }

  let note = ''
  if (raw.note !== undefined && raw.note !== null) {
    if (typeof raw.note !== 'string') {
      throw makeCodedError('INVALID_CLOSEOUT_BACKFILL', '完成依据必须为字符串', { statusCode: 400 })
    }
    note = sanitizeSingleLine(raw.note, 400)
  }

  let source = ''
  if (raw.source !== undefined && raw.source !== null) {
    if (typeof raw.source !== 'string') {
      throw makeCodedError('INVALID_CLOSEOUT_SOURCE', '确认来源必须为字符串', { statusCode: 400 })
    }
    source = raw.source.trim()
    if (source && !Object.prototype.hasOwnProperty.call(CLOSEOUT_SOURCE_LABELS, source)) {
      throw makeCodedError('INVALID_CLOSEOUT_SOURCE', `不支持的完成依据来源：${source}`, { statusCode: 400 })
    }
  }

  let context = ''
  if (raw.context !== undefined && raw.context !== null) {
    if (typeof raw.context !== 'string') {
      throw makeCodedError('INVALID_CLOSEOUT_BACKFILL', '确认人/场景必须为字符串', { statusCode: 400 })
    }
    context = sanitizeSingleLine(raw.context, 80)
  }

  let actualDoneDate = ''
  if (raw.actualDoneDate !== undefined && raw.actualDoneDate !== null && String(raw.actualDoneDate).trim() !== '') {
    if (mode === 'backfill') {
      throw makeCodedError('BACKFILL_DATE_LOCKED', '事后补录锁定原完成日期，不支持修改 actualDoneDate', { statusCode: 400 })
    }
    const ymd = String(raw.actualDoneDate).trim()
    if (!isValidCalendarYmd(ymd)) {
      throw makeCodedError('INVALID_ACTUAL_DONE_DATE', '实际完成日期格式无效，必须为有效 YYYY-MM-DD', { statusCode: 400 })
    }
    actualDoneDate = ymd
  }

  if (mode === 'backfill' && !note) {
    throw makeCodedError('EMPTY_CLOSEOUT_NOTE', '事后补录必须填写完成依据或背景说明', { statusCode: 400 })
  }

  const out = { mode }
  if (note) out.note = note
  if (source) out.source = source
  if (context) out.context = context
  if (actualDoneDate) out.actualDoneDate = actualDoneDate
  return out
}

export function validateTaskUpdatePatch(patch) {
  assertAllowedKeys(
    patch,
    [
      'appendProgress',
      'setActionState',
      'setWaitingFor',
      'setNextAfterCondition',
      'setOwner',
      'setDone',
      'closeoutBackfill'
    ],
    'task.update.patch'
  )

  const clean = {}
  if (patch.closeoutBackfill !== undefined) {
    clean.closeoutBackfill = validateCloseoutBackfill(patch.closeoutBackfill)
  }
  if (patch.appendProgress !== undefined) {
    if (typeof patch.appendProgress !== 'string') {
      throw makeCodedError('invalid_params', 'appendProgress 必须为字符串')
    }
    const text = sanitizeSingleLine(patch.appendProgress, 600)
    if (!text) throw makeCodedError('invalid_params', '进展内容不能为空')
    clean.appendProgress = text
  }

  let requestedKeepState = false
  if (patch.setActionState !== undefined) {
    const state = assertBoundedString(patch.setActionState, { name: 'setActionState', min: 2, max: 32 })
    if (!ALLOWED_ACTION_STATES.includes(state)) {
      throw makeCodedError('invalid_params', `不支持的动作状态：${state}`)
    }
    if (state === 'keep') {
      requestedKeepState = true
    } else {
      clean.setActionState = state
    }
  }

  if (patch.setWaitingFor !== undefined) {
    clean.setWaitingFor = validateGlanceFieldValue('setWaitingFor', patch.setWaitingFor)
  }

  if (patch.setNextAfterCondition !== undefined) {
    clean.setNextAfterCondition = validateGlanceFieldValue('setNextAfterCondition', patch.setNextAfterCondition)
  }

  if (patch.setOwner !== undefined) {
    if (typeof patch.setOwner !== 'string') {
      throw makeCodedError('invalid_params', 'setOwner 必须为字符串')
    }
    const owner = sanitizeSingleLine(patch.setOwner, 80)
    if (!owner) throw makeCodedError('invalid_params', '负责人不能为空')
    clean.setOwner = owner
  }

  if (patch.setDone !== undefined) {
    if (typeof patch.setDone !== 'boolean') {
      throw makeCodedError('invalid_params', 'setDone 必须为布尔值')
    }
    clean.setDone = patch.setDone
  }

  if (clean.closeoutBackfill) {
    if (clean.closeoutBackfill.mode === 'backfill') {
      const otherKeys = Object.keys(clean).filter((k) => k !== 'closeoutBackfill')
      if (otherKeys.length > 0 || requestedKeepState) {
        throw makeCodedError('INVALID_CLOSEOUT_BACKFILL', '事后补录仅允许追加说明，不得同时修改头行、负责人或其他字段', {
          statusCode: 400
        })
      }
    } else if (clean.closeoutBackfill.mode === 'close') {
      if (clean.setDone === false) {
        throw makeCodedError('INVALID_CLOSEOUT_BACKFILL', '关单补录模式与 setDone=false 冲突', { statusCode: 400 })
      }
      clean.setDone = true
    }
  }

  if (Object.keys(clean).length === 0) {
    throw makeCodedError('EMPTY_PATCH', '请至少修改一项进展、状态、负责人、关单补录或完成状态')
  }

  if (requestedKeepState && clean.setActionState === undefined) {
    clean.setActionState = 'keep'
  }
  return clean
}

export function validateTaskCreateInput(input) {
  assertAllowedKeys(
    input,
    ['title', 'file', 'project', 'owner', 'dueDate', 'waitingFor', 'nextAfterCondition', 'syncReminder', 'idempotencyKey'],
    'task.create'
  )
  const title = sanitizeSingleLine(input.title, 200)
  if (!title) {
    throw makeCodedError('EMPTY_TITLE', '请填写任务标题', { statusCode: 400 })
  }
  if (/\[\[|\]\(/.test(title)) {
    throw makeCodedError('INVALID_TITLE', '任务标题请填写纯文本，不要包含 Markdown 链接语法', { statusCode: 400 })
  }
  const fileRaw = input.file === undefined || input.file === null || input.file === '' ? 'demo-a.md' : String(input.file).trim()
  if (!/^[A-Za-z0-9._\u4e00-\u9fa5-]{1,80}\.md$/i.test(fileRaw) || fileRaw === 'README.md' || fileRaw === 'project-task-context.md' || fileRaw.includes('..')) {
    throw makeCodedError('INVALID_FILE', '目标任务文件名无效', { statusCode: 400 })
  }
  const project = input.project ? sanitizeSingleLine(input.project, 80) : ''
  const owner = input.owner ? sanitizeSingleLine(input.owner, 80) : '本人'
  let dueDate = null
  if (input.dueDate !== undefined && input.dueDate !== null && String(input.dueDate).trim() !== '') {
    const ymd = String(input.dueDate).trim()
    if (!isValidCalendarYmd(ymd)) {
      throw makeCodedError('INVALID_DUE_DATE', '截止日期格式无效，须为有效 YYYY-MM-DD', { statusCode: 400 })
    }
    dueDate = ymd
  }
  const waitingFor = input.waitingFor ? validateGlanceFieldValue('setWaitingFor', input.waitingFor) : ''
  const nextAfterCondition = input.nextAfterCondition
    ? validateGlanceFieldValue('setNextAfterCondition', input.nextAfterCondition)
    : ''
  const syncReminder = Boolean(input.syncReminder === true)
  const idempotencyKey = input.idempotencyKey
    ? assertBoundedString(input.idempotencyKey, { name: 'idempotencyKey', min: 6, max: 64, pattern: SAFE_ID_RE })
    : generateOpaqueId('tcr', 8)

  return {
    title,
    file: fileRaw,
    project,
    owner: owner || '本人',
    dueDate,
    waitingFor,
    nextAfterCondition,
    syncReminder,
    idempotencyKey
  }
}
