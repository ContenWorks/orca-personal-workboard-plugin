import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PROJECT_FILE_MAP, SKILL_REMINDER_MAP, TASKS_DIR, VAULT_NAME } from '../config.mjs';
import {
  formatDueBadge,
  parseNoteTimestamp,
  toShanghaiDate,
  toShanghaiDateTime,
  todayShanghai
} from '../utils/dates.mjs';
import { computeStableSourceKey } from '../utils/dispatch-identity.mjs';

// 与 WorkboardVault/_system/skills/obsidian-project-tasks/check-reminder-hold.js 口径保持一致
const USER_HOLD_RE = /(本人|用户)[^。；]{0,45}(继续挂着|同步挂起|挂起|暂缓|暂停|不再催办|不算完成|不算已完成|不算已?走完|仍不算|暂不算完成)/;
const LATEST_HOLD_RE = /(原汇报继续暂缓|继续暂缓|继续挂起|本项先挂起|先挂起|已暂停|暂缓推进|不再催办|暂不向对方催办)/;
const HOLD_PREFIX_RE = /^(?:暂停原因|挂起原因|状态)[:：].*(?:暂停|挂起|暂缓|暂不(?:向对方)?催办|不再催办)/;
const WAITING_DECISION_RE = /(待本人确认|待用户确认|等用户回答|等待用户(确认|回答|决策|决定)|等本人(确认|回答|决策|决定)|需本人(定夺|拍板|确认)|是否(算|足以)[^。；]{0,30}(待|等)(本人|用户)(确认|决定|回答)|由后续决定|汇报暂缓|未说明，待确认)/;
const REPORTED_RE = /(^|[，,。；;：:、「（(\s])(?!本人)[\u4e00-\u9fa5]{2,4}[^，,。；;：:]{0,12}?(多次|又|随后|接着)?(称|反馈|回复|说|告知|报告|提交了?|发来|交付了?)[^。；]{0,60}(已完成|完成了|已更新|更新了|更新到|已调整|调整完|已修复|修复了|已处理完|处理完了|已提交|已交付|已部署|已测完|测完了|已走完|走完了|都已补完|已补完)/;
const ACTIVE_CONTINUE_RE = /(本人|用户)[^。；]{0,25}(?:确认尚未完成[^。；]{0,16}(?:继续找|继续跟进|继续推进)|继续找|继续跟进|继续推进|恢复推进|解除挂起|解除暂停)/;
const NEGATED_CONTINUE_RE = /(?:尚未确认|未确认|不确定|待确认|暂未确认|是否(?:需要|要)?(?:恢复|继续|解除)|暂不(?:恢复|继续)|仍(?:暂停|挂起|暂缓)|未恢复推进|并未恢复|不恢复推进)/;
const SUGGEST_RE = /^(建议|不要|不把|勿)/;
const BLOCKER_RE = /(已确认离职|暂停开发|暂不立项|阻塞|卡在|审批中|未定位|权限审批|待权限|暂无权限|无法读取|尚未定位|缺少|未回复本项|未就本项回复)/;
const CLOSEOUT_BODY_RE = /^(关单记录|完成补录)(?:（([^）]*)）)?(?:[:：]\s*(.*))?$/;
const KNOWN_CLOSEOUT_SOURCE_LABELS = new Set(['线下沟通', '钉钉', '会议', '文档·邮件', '自验']);

function stripTimestampPrefix(note) {
  return String(note || '')
    .trim()
    .replace(/^\d{4}-\d{2}-\d{2}(?:\s+\d{2}:\d{2}(?:[–—-]\d{2}:\d{2})?)?(?:（[^）]*）)?[:：]?\s*/, '')
    .trim();
}

function isCloseoutNoteLine(note) {
  return CLOSEOUT_BODY_RE.test(stripTimestampPrefix(note));
}

function parseCloseoutEntry(entry) {
  if (!entry || !entry.text) return null;
  const cleanText = stripMarkdownLinks(entry.text);
  const m = cleanText.match(CLOSEOUT_BODY_RE);
  if (!m) return null;
  const kindLabel = m[1];
  const kind = kindLabel === '完成补录' ? 'backfill' : 'close';
  const metaRaw = (m[2] || '').trim();
  const body = (m[3] || '').trim();
  let sourceLabel = null;
  let context = null;
  let actualDoneDate = null;

  if (metaRaw) {
    const parts = metaRaw
      .split(/[；;]/)
      .map((s) => s.trim())
      .filter(Boolean);
    for (const part of parts) {
      const dm = part.match(/^实际完成\s+(\d{4}-\d{2}-\d{2})$/);
      if (dm) {
        actualDoneDate = dm[1];
        continue;
      }
      const sub = part
        .split(/[｜|]/)
        .map((s) => s.trim())
        .filter(Boolean);
      if (sub.length && KNOWN_CLOSEOUT_SOURCE_LABELS.has(sub[0])) {
        sourceLabel = sub[0];
        if (sub.length > 1) context = sub.slice(1).join('｜');
      } else if (part && !context) {
        context = part;
      }
    }
  }

  return {
    kind,
    kindLabel,
    recordedAt: entry.label,
    recordDate: entry.date,
    sourceLabel,
    context,
    actualDoneDate,
    text: body,
    rawText: cleanText
  };
}

function isPositiveActiveContinue(text) {
  const s = String(text || '');
  if (!ACTIVE_CONTINUE_RE.test(s)) return false;
  if (NEGATED_CONTINUE_RE.test(s)) return false;
  return true;
}

function cleanExtractedPhrase(text) {
  let s = String(text || '').replace(/\s+/g, ' ').trim();
  // 清理残余不成对的尾部括号或标点
  s = s.replace(/[，,、；;：:。]+$/g, '').trim();
  if (s.endsWith('）') && !s.includes('（')) s = s.slice(0, -1).trim();
  if (s.endsWith(')') && !s.includes('(')) s = s.slice(0, -1).trim();
  return s;
}

function truncateConcise(text, maxLen = 78) {
  const s = cleanExtractedPhrase(text);
  if (!s) return null;
  return s.length > maxLen ? `${s.slice(0, maxLen - 1)}…` : s;
}

function normalizeExplicitActionState(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  if (/^(暂停|挂起|暂缓)/.test(s)) {
    const isPause = /^暂停/.test(s);
    const label = s === '暂停' ? '暂停 · 不催办' : s === '挂起' ? '挂起 · 不催办' : s.slice(0, 18);
    return {
      code: isPause ? 'paused' : 'held',
      label,
      isHeld: true,
      explicit: true
    };
  }
  if (/^(跟进中|跟进)/.test(s)) {
    return { code: 'follow', label: s.slice(0, 18), isHeld: false, explicit: true };
  }
  if (/^(待指派)/.test(s)) {
    return { code: 'unassigned', label: s.slice(0, 18), isHeld: false, explicit: true };
  }
  if (/^(进行中|待推进|推进中|恢复推进|活跃|正常推进)/.test(s)) {
    return { code: 'active', label: s.slice(0, 18), isHeld: false, explicit: true };
  }
  if (/^(等待确认|待确认|待决策|待拍板)/.test(s)) {
    return { code: 'waiting_decision', label: s.slice(0, 18), isHeld: false, explicit: true };
  }
  if (/^(阻塞|受阻)/.test(s)) {
    return { code: 'blocked', label: s.slice(0, 18), isHeld: false, explicit: true };
  }
  return { code: 'custom', label: s.slice(0, 18), isHeld: false, explicit: true };
}

/**
 * 保守从任务自身进展行中提炼已明确写出的「在等什么」（仅基于原任务已写事实，绝不猜、不读外部回执）。
 */
function extractConservativeWaitingFromNotes(datedDesc, allNotes) {
  const latestTxt = datedDesc[0] ? stripMarkdownLinks(datedDesc[0].text) : '';
  const latestReopenedContinue = Boolean(latestTxt && isPositiveActiveContinue(latestTxt));

  if (!latestReopenedContinue) {
    for (let i = allNotes.length - 1; i >= 0; i--) {
      const clean = stripMarkdownLinks(allNotes[i]);
      const clar = clean.match(/待澄清\/阻塞[:：]\s*(.+)$/);
      if (clar) {
        const body = clar[1].trim();
        const tailWait = body.match(/([^；;。]*全部待[^；;。]+)/);
        const firstClause = body.split(/[；;。]/)[0]?.trim();
        const conciseTail = tailWait
          ? tailWait[1].replace(/（[^）]{18,}）/g, '').replace(/\([^)]{18,}\)/g, '').trim()
          : null;
        if (conciseTail && firstClause && !conciseTail.includes(firstClause.slice(0, 8))) {
          return truncateConcise(`${firstClause}；${conciseTail}`, 96);
        }
        return truncateConcise(conciseTail || firstClause || body, 96);
      }
      const holdWait = clean.match(/^(?:暂停原因|挂起原因)[:：].*?((?:待|等)[\u4e00-\u9fa5A-Za-z0-9·、]{1,22}[^。；，]{2,40})/);
      if (holdWait) {
        return truncateConcise(holdWait[1], 88);
      }
    }
  }

  // 2) 检查最新进展（若最新进展已由用户明确恢复推进，绝不回翻旧进展的过期待确认！）
  const scanDated = latestReopenedContinue ? datedDesc.slice(0, 1) : datedDesc.slice(0, 2);
  for (const entry of scanDated) {
    const txt = stripMarkdownLinks(entry.text);
    const askNoReply = txt.match(
      /请([\u4e00-\u9fa5]{2,3}?)(结合|核实|确认|判断|评估|完成|反馈|提供|处理|跟进|协助|对接|帮|就|按)([^。；]{2,42})。[^。]{0,40}(?:。[^。]{0,30})?未见(?:本次)?回复/
    );
    if (askNoReply) {
      return truncateConcise(`等${askNoReply[1]}回复（${askNoReply[2]}${askNoReply[3].trim()}）`, 76);
    }
    const waitClause = txt.match(
      /(?:待|等)([\u4e00-\u9fa5A-Za-z0-9·、]{1,22}?(?:完成[^。；，]{1,22}|意见|回复|答复|确认[^。；，]{0,18}|反馈[^。；，]{0,16}|提供[^。；，]{1,18}|对齐[^。；，]{0,16}|决定[^。；，]{0,16}|安排[^。；，]{0,18}|审批[^。；，]{0,14}))/
    );
    if (waitClause && !/待确认后再|待确认$|出处待向/.test(waitClause[0])) {
      return truncateConcise(waitClause[0], 76);
    }
    const userWait = txt.match(/(?:待|等待|需)(?:本人|用户)(?:确认|定夺|拍板|决定|回答)[^。；）)]{0,28}/);
    if (userWait) return truncateConcise(userWait[0], 76);
  }

  return null;
}

function extractPostConditionClausesFromExplicitNext(explicitNextStep) {
  const raw = String(explicitNextStep || '').trim();
  if (!raw) return null;
  // 仅当存在多步骤（如 1）…；2）…）且后序步骤包含明确「待/等…后…」条件后动作时，直接提炼原文核心条件后动作
  if (!/(?:^|[；;。\s])2[）).、]/.test(raw)) return null;
  const parts = raw
    .split(/[；;。]+/)
    .map((p) => p.replace(/^\s*\d+[）).、]\s*/, '').trim())
    .filter(Boolean);
  const picked = [];
  for (const part of parts) {
    const m = part.match(/((?:就[^，,]{2,26})?(?:待|等)[^，,；;。]{2,28}后(?:继续|再|先)?[^，,；;。]{2,36})/);
    if (m) {
      const phrase = cleanExtractedPhrase(m[1]);
      if (phrase && !picked.some((x) => x.includes(phrase) || phrase.includes(x))) {
        picked.push(phrase);
      }
    }
    if (picked.length >= 2) break;
  }
  return picked.length ? truncateConcise(picked.join('；'), 112) : null;
}

/**
 * 保守从任务自身进展行中提炼已明确写出的「达到条件后的下一步」（绝不凭空编造）。
 */
function extractConservativeNextAfterCondition(datedDesc) {
  for (const entry of datedDesc.slice(0, 2)) {
    const txt = stripMarkdownLinks(entry.text);
    const condNext = txt.match(/(?:待|等)[^。；，]{2,34}后[，,]?\s*(?:再|先)?[^。；，]{3,44}/);
    if (condNext) {
      return truncateConcise(condNext[0], 78);
    }
    const inlineNext = txt.match(/下一步[:：]\s*([^。；]+)/);
    if (inlineNext) {
      return truncateConcise(inlineNext[1], 78);
    }
  }
  return null;
}

function makeId(prefix, key) {
  return `${prefix}_${crypto.createHash('sha1').update(key).digest('hex').slice(0, 10)}`;
}

function stripMarkdownLinks(text) {
  return String(text || '')
    .replace(/\[([^\]]+)\]\((?:<[^>]+>|[^)]+)\)/g, '$1')
    .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2')
    .replace(/\[\[([^\]]+)\]\]/g, '$1')
    .trim();
}

export function cleanTaskTitle(line) {
  return String(line || '')
    .replace(/^- \[[ xX]\]\s*/, '')
    .replace(/📅\s*\d{4}-\d{2}-\d{2}/g, '')
    .replace(/✅\s*\d{4}-\d{2}-\d{2}/g, '')
    .replace(/⏳\s*\d{4}-\d{2}-\d{2}/g, '')
    .replace(/🛫\s*\d{4}-\d{2}-\d{2}/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function splitOwnerNames(raw) {
  const cleaned = String(raw || '')
    .replace(/（[^）]*）/g, '')
    .replace(/\([^)]*\)/g, '')
    .split(/[。；;，,]/)[0];
  return cleaned
    .split(/[、/]|和|与/)
    .map((x) => x.replace(/本人.*$/, '本人').trim())
    .filter((x) => x && !/^(未指定|待确认|待定|待指派|结合当前实测)$/.test(x));
}

function classifyOwner(ownerLine, notes) {
  if (ownerLine) {
    const raw = ownerLine.trim();
    if (/^(待指派|待确认|未指定|待定)/.test(raw)) {
      return { ownerType: 'unassigned', owners: [], ownerDisplay: '待指派', ownerRaw: raw };
    }
    const primaryPart = raw.split(/[。；;]/)[0];
    if (/本人/.test(primaryPart)) {
      const counterpart = raw.match(/对接人[:：]\s*([^。；;\s]+)/);
      return {
        ownerType: 'me',
        owners: ['本人'],
        ownerDisplay: counterpart ? `本人（对接 ${counterpart[1]}）` : '本人',
        ownerRaw: raw
      };
    }
    const names = splitOwnerNames(raw);
    if (names.length > 0) {
      return {
        ownerType: 'follow',
        owners: names,
        ownerDisplay: names.join('、'),
        ownerRaw: raw
      };
    }
  }

  // Fallback: inspect notes when no explicit 处理人 line exists (e.g. "2026-11-26：本人处理中")
  for (let i = notes.length - 1; i >= 0; i--) {
    const n = notes[i];
    if (/本人(?:处理中|负责|本人)/.test(n)) {
      return { ownerType: 'me', owners: ['本人'], ownerDisplay: '本人', ownerRaw: '本人（正文标注）' };
    }
    const m = n.match(/(?:交给|指定|由)([\u4e00-\u9fa5]{2,4})(?:负责|处理)/);
    if (m && m[1] !== '本人') {
      return { ownerType: 'follow', owners: [m[1]], ownerDisplay: m[1], ownerRaw: `${m[1]}（正文标注）` };
    }
  }
  return { ownerType: 'unassigned', owners: [], ownerDisplay: '待指派', ownerRaw: '未标注处理人' };
}

function extractProgressAndSignals(notes, fileMtimeIso, { done = false, ownerType = 'me' } = {}) {
  const datedEntries = [];
  let explicitActionStateRaw = null;
  let explicitWaitingFor = null;
  let explicitNextAfterCondition = null;
  let explicitNextStep = null;
  let nextStep = null;
  let stageNote = null;
  const formerTitles = [];
  let explicitHold = false;
  const holdReasons = [];
  let waitingDecision = false;
  const decisionReasons = [];
  let reportedDone = false;
  let blockedReason = null;

  for (const rawNote of notes) {
    const note = rawNote.trim();
    if (!note) continue;

    const fm = note.match(/原标题[:：]\s*(.+)$/);
    if (fm) formerTitles.push(fm[1].trim());

    const st = note.match(/^(?:当前)?阶段[:：]\s*(.+)$/);
    if (st) stageNote = st[1].trim();

    const actSt = note.match(/^(?:当前状态|任务状态)[:：]\s*(.+)$/);
    if (actSt) explicitActionStateRaw = actSt[1].trim();

    const waitF = note.match(/^(?:在等什么|等待条件|挂起条件|恢复条件|等待事项)[:：]\s*(.+)$/);
    if (waitF) explicitWaitingFor = stripMarkdownLinks(waitF[1].trim());

    const nextCond = note.match(/^(?:达到条件后的下一步|条件达成后下一步|恢复后下一步)[:：]\s*(.+)$/);
    if (nextCond) explicitNextAfterCondition = stripMarkdownLinks(nextCond[1].trim());

    const ns = note.match(/^(?:建议)?(?:下一步(?:（[^）]*）)?(?:最小动作)?|下次处理)[:：]\s*(.+)$/);
    if (ns) {
      explicitNextStep = stripMarkdownLinks(ns[1].trim());
      nextStep = explicitNextStep;
    }

    const ts = parseNoteTimestamp(note);
    if (ts) {
      const body = note
        .replace(/^\d{4}-\d{2}-\d{2}(?:\s+\d{2}:\d{2}(?:[–—-]\d{2}:\d{2})?)?(?:（[^）]*）)?[:：]?\s*/, '')
        .trim();
      datedEntries.push({
        date: ts.date,
        time: ts.time,
        label: ts.label,
        ms: ts.ms,
        text: body || note
      });
    }
  }

  // Sort chronological ascending to track state transitions accurately
  const datedAsc = datedEntries.slice().sort((a, b) => a.ms - b.ms);
  const orderedScan = notes.slice();

  for (const note of orderedScan) {
    if (SUGGEST_RE.test(note) || isCloseoutNoteLine(note)) continue;
    if (USER_HOLD_RE.test(note) || LATEST_HOLD_RE.test(note) || HOLD_PREFIX_RE.test(note)) {
      explicitHold = true;
      holdReasons.push(note.slice(0, 110));
    }
    if (WAITING_DECISION_RE.test(note)) {
      waitingDecision = true;
      decisionReasons.push(note.slice(0, 110));
    }
    if (REPORTED_RE.test(note)) {
      reportedDone = true;
    }
    if (isPositiveActiveContinue(note)) {
      // Later explicit user confirmation to continue overrides prior waiting-for-confirm hold
      waitingDecision = false;
      explicitHold = false;
    }
    if (!blockedReason && BLOCKER_RE.test(note) && !/无技术堵点|暂未发现/.test(note)) {
      blockedReason = note.slice(0, 140);
    }
  }

  // Re-check latest dated entry (excluding historical closeout/backfill notes so reopened tasks are never polluted)
  const datedDesc = datedAsc.slice().reverse();
  const nonCloseoutDatedDesc = datedDesc.filter((e) => !CLOSEOUT_BODY_RE.test(stripMarkdownLinks(e.text)));
  const nonCloseoutNotes = notes.filter((n) => !isCloseoutNoteLine(n));
  const latest = datedDesc[0] || null;
  const latestSignal = nonCloseoutDatedDesc[0] || null;
  if (latestSignal) {
    if (USER_HOLD_RE.test(latestSignal.text) || LATEST_HOLD_RE.test(latestSignal.text)) {
      explicitHold = true;
      if (!holdReasons.length) holdReasons.push(latestSignal.text.slice(0, 110));
    }
    if (/未经本人确认|需本人定夺|暂缓|待确认后再提供|等待本人/.test(latestSignal.text)) {
      waitingDecision = true;
      if (!decisionReasons.length) decisionReasons.push(latestSignal.text.slice(0, 110));
    }
    if (!nextStep) {
      const inlineNext = latestSignal.text.match(/下一步[：:]?\s*([^。]+)/);
      if (inlineNext) nextStep = inlineNext[1].trim();
    }
  }

  // 显式「当前状态：暂停/挂起/进行中/阻塞/待决策」优先级最高，普通进展不会覆盖它！
  const explicitStateParsed = normalizeExplicitActionState(explicitActionStateRaw);
  if (explicitStateParsed) {
    if (explicitStateParsed.isHeld) {
      explicitHold = true;
      if (!holdReasons.length) holdReasons.push(`显式标注当前状态：${explicitStateParsed.label}`);
    } else if (explicitStateParsed.code === 'active') {
      explicitHold = false;
    }
  }

  if (!nextStep) {
    const startHint = notes.find((n) => /^(?:材料与起步|建议起步|建议交付\/验收|完成标准|交付与验收)[:：]/.test(n));
    if (startHint) {
      nextStep = stripMarkdownLinks(startHint.replace(/^[^：:]+[:：]\s*/, '')).slice(0, 140);
    }
  } else {
    nextStep = stripMarkdownLinks(nextStep);
  }

  // 提炼标题下默认一眼可读的 3 项确定性摘要（仅基于原任务已写事实，无明确条件一律留空/显示未记录）
  let actionState;
  let actionStateLabel;
  let actionStateSource;
  if (done) {
    actionState = 'done';
    actionStateLabel = '已完成';
    actionStateSource = 'checkbox';
  } else if (explicitStateParsed) {
    actionState = explicitStateParsed.code;
    actionStateLabel = explicitStateParsed.label;
    actionStateSource = 'explicit';
  } else if (explicitHold) {
    const holdTextPool = `${latestSignal ? latestSignal.text : ''} ${nonCloseoutNotes.join(' ')}`;
    const hasExplicitHang = /先挂起|挂起|继续挂着|同步挂起/.test(holdTextPool);
    const hasExplicitPause = /暂停|暂缓/.test(holdTextPool);
    const usePause = hasExplicitPause && !hasExplicitHang;
    actionState = usePause ? 'paused' : 'held';
    actionStateLabel = usePause ? '暂停 · 不催办' : '挂起 · 不催办';
    actionStateSource = 'note';
  } else if (waitingDecision) {
    actionState = 'waiting_decision';
    actionStateLabel = '待决策';
    actionStateSource = 'note';
  } else if (blockedReason) {
    actionState = 'blocked';
    actionStateLabel = '阻塞';
    actionStateSource = 'note';
  } else if (ownerType === 'unassigned') {
    actionState = 'unassigned';
    actionStateLabel = '待指派';
    actionStateSource = 'default';
  } else if (ownerType === 'follow') {
    actionState = 'follow';
    actionStateLabel = '跟进中';
    actionStateSource = 'default';
  } else {
    actionState = 'active';
    actionStateLabel = '待推进';
    actionStateSource = 'default';
  }

  let waitingFor = null;
  let waitingForSource = 'none';
  if (explicitWaitingFor) {
    waitingFor = truncateConcise(explicitWaitingFor, 90);
    waitingForSource = 'explicit';
  } else {
    const fromNote = extractConservativeWaitingFromNotes(nonCloseoutDatedDesc, nonCloseoutNotes);
    if (fromNote) {
      waitingFor = fromNote;
      waitingForSource = 'note';
    }
  }

  let nextAfterCondition = null;
  let nextAfterSource = 'none';
  if (explicitNextAfterCondition) {
    nextAfterCondition = truncateConcise(explicitNextAfterCondition, 112);
    nextAfterSource = 'explicit';
  } else {
    const condFromNote = extractConservativeNextAfterCondition(nonCloseoutDatedDesc);
    if (condFromNote) {
      nextAfterCondition = condFromNote;
      nextAfterSource = 'note';
    } else if (explicitNextStep) {
      const postCond =
        explicitHold || waitingFor ? extractPostConditionClausesFromExplicitNext(explicitNextStep) : null;
      nextAfterCondition = postCond || truncateConcise(explicitNextStep, 112);
      nextAfterSource = 'explicit_next';
    }
  }

  const closeoutEvidence = datedDesc.map(parseCloseoutEntry).filter(Boolean).slice(0, 8);
  const latestCloseout = closeoutEvidence[0] || null;
  const latestUpdatedMs = latest ? latest.ms : Date.parse(fileMtimeIso);
  const latestUpdatedLabel = latest ? latest.label : `${toShanghaiDateTime(fileMtimeIso)}（文件修改）`;

  return {
    formerTitles,
    stageNote,
    nextStep,
    actionState,
    actionStateLabel,
    actionStateSource,
    explicitActionStateRaw,
    waitingFor,
    waitingForSource,
    explicitWaitingFor,
    nextAfterCondition,
    nextAfterSource,
    explicitNextAfterCondition,
    progressEvidence: datedDesc.slice(0, 6).map((e) => ({ ...e, text: stripMarkdownLinks(e.text) })),
    closeoutEvidence,
    latestCloseout,
    latestProgress: latest ? stripMarkdownLinks(latest.text) : (notes[0] ? stripMarkdownLinks(notes[0]) : null),
    updatedAt: latestUpdatedLabel,
    updatedAtMs: latestUpdatedMs,
    isHeld: explicitHold,
    holdReasons: [...new Set(holdReasons)].slice(0, 2),
    waitingDecision,
    decisionReasons: [...new Set(decisionReasons)].slice(0, 2),
    reportedDone,
    blocked: Boolean(blockedReason),
    blockedReason
  };
}

function parseExploreItem(item, project, file, filePath) {
  const fields = {
    coreQuestion: null,
    stage: null,
    nextStep: null,
    nextReviewDate: null,
    sourceNote: null
  };
  for (const n of item.notes) {
    const mQ = n.match(/^核心问题[:：]\s*(.+)$/);
    if (mQ) fields.coreQuestion = mQ[1].trim();
    const mS = n.match(/^当前阶段[:：]\s*(.+)$/);
    if (mS) fields.stage = mS[1].trim();
    const mN = n.match(/^下一步最小动作[:：]\s*(.+)$/);
    if (mN) fields.nextStep = mN[1].trim();
    const mR = n.match(/^下次复盘日[:：]\s*(\d{4}-\d{2}-\d{2})/);
    if (mR) fields.nextReviewDate = mR[1];
    const mSrc = n.match(/^来源[:：]\s*(.+)$/);
    if (mSrc) fields.sourceNote = mSrc[1].trim();
  }
  const baseName = file.replace(/\.md$/i, '');
  return {
    id: makeId('exp', `${file}:${item.title}`),
    sourceKey: computeStableSourceKey({ file, title: item.title }),
    kind: 'explore',
    file,
    filePath,
    lineNumber: item.lineNumber,
    obsidianUri: `obsidian://open?vault=${encodeURIComponent(VAULT_NAME)}&file=${encodeURIComponent(`tasks/${baseName}`)}`,
    project,
    title: item.title,
    ...fields,
    notes: item.notes
  };
}

export function parseTaskMarkdown(content, { file, filePath, mtimeIso, todayYmd }) {
  const fileHash = crypto.createHash('sha1').update(String(content || '')).digest('hex').slice(0, 16);
  const lines = content.split(/\r?\n/);
  const h1 = lines.find((l) => /^#\s+/.test(l));
  const project =
    PROJECT_FILE_MAP[file] ||
    (h1 ? h1.replace(/^#\s+/, '').replace(/(?:项目)?待办.*$/, '').trim() : file.replace(/\.md$/, ''));

  const baseName = file.replace(/\.md$/i, '');
  const obsidianUri = `obsidian://open?vault=${encodeURIComponent(VAULT_NAME)}&file=${encodeURIComponent(`tasks/${baseName}`)}`;

  const rawTodos = [];
  const rawExplores = [];
  let inExplore = false;
  let currentStage = null;
  let cur = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineNo = i + 1;

    const h2 = line.match(/^##\s+(.*)$/);
    if (h2) {
      inExplore = /^探索研究/.test(h2[1].trim());
      currentStage = null;
      cur = null;
      continue;
    }

    const h3 = line.match(/^###\s+(.*)$/);
    if (h3) {
      currentStage = h3[1].trim();
      cur = null;
      continue;
    }

    if (inExplore) {
      const em = line.match(/^- (?:\[([ xX])\]\s+)?(.*)$/);
      if (em) {
        const title = em[2].replace(/^\*\*(.+?)\*\*$/, '$1').trim();
        cur = { kind: 'explore', lineNumber: lineNo, title, notes: [] };
        rawExplores.push(cur);
        continue;
      }
      if (cur && /^\s+- /.test(line)) {
        cur.notes.push(line.trim().replace(/^- /, ''));
        continue;
      }
      if (/^\S/.test(line)) cur = null;
      continue;
    }

    const tm = line.match(/^- \[([ xX])\]\s+(.+)$/);
    if (tm) {
      let endIdx = i;
      for (let j = i + 1; j < lines.length; j++) {
        const sub = lines[j];
        if (/^\s+- /.test(sub) || /^\s{2,}\S/.test(sub)) {
          endIdx = j;
        } else {
          break;
        }
      }
      const blockHash = crypto
        .createHash('sha1')
        .update(lines.slice(i, endIdx + 1).join('\n'))
        .digest('hex')
        .slice(0, 16);
      cur = {
        kind: 'todo',
        done: tm[1] !== ' ',
        rawLine: line,
        lineNumber: lineNo,
        blockHash,
        stage: currentStage,
        ownerLine: null,
        notes: []
      };
      rawTodos.push(cur);
      continue;
    }

    if (cur && /^\s+- /.test(line)) {
      const bullet = line.trim().replace(/^- /, '');
      const om = bullet.match(/^(?:当前)?(?:处理人|负责人)[:：]\s*(.+)$/);
      if (om) cur.ownerLine = om[1].trim();
      else cur.notes.push(bullet);
      continue;
    }

    if (cur && /^\s{4,}- /.test(line)) {
      cur.notes.push(line.trim().replace(/^- /, ''));
      continue;
    }

    if (/^\S/.test(line) && line.trim()) {
      cur = null;
    }
  }

  const tasks = rawTodos.map((item) => {
    const title = cleanTaskTitle(item.rawLine);
    const dueDate = (item.rawLine.match(/📅\s*(\d{4}-\d{2}-\d{2})/) || [])[1] || null;
    const scheduledDate = (item.rawLine.match(/⏳\s*(\d{4}-\d{2}-\d{2})/) || [])[1] || null;
    const startDate = (item.rawLine.match(/🛫\s*(\d{4}-\d{2}-\d{2})/) || [])[1] || null;
    const doneDate = (item.rawLine.match(/✅\s*(\d{4}-\d{2}-\d{2})/) || [])[1] || null;

    const ownerInfo = classifyOwner(item.ownerLine, item.notes);
    const sig = extractProgressAndSignals(item.notes, mtimeIso, {
      done: item.done,
      ownerType: ownerInfo.ownerType
    });
    const dueBadge = item.done
      ? { bucket: 'done', label: doneDate ? `${doneDate} 完成` : '已完成', diffDays: null }
      : formatDueBadge(dueDate, todayYmd);

    return {
      id: makeId('obs', `${file}:${title}`),
      sourceKey: computeStableSourceKey({ file, title, formerTitles: sig.formerTitles }),
      kind: 'todo',
      file,
      filePath,
      lineNumber: item.lineNumber,
      blockHash: item.blockHash,
      fileHash,
      obsidianUri,
      project,
      stage: sig.stageNote || item.stage || null,
      title,
      formerTitles: sig.formerTitles,
      done: item.done,
      completedToday: Boolean(item.done && doneDate === todayYmd),
      doneDate,
      dueDate,
      scheduledDate,
      startDate,
      dueBucket: dueBadge.bucket,
      dueLabel: dueBadge.label,
      dueDiffDays: dueBadge.diffDays,
      ownerType: ownerInfo.ownerType,
      owners: ownerInfo.owners,
      ownerDisplay: ownerInfo.ownerDisplay,
      ownerRaw: ownerInfo.ownerRaw,
      isHeld: sig.isHeld,
      holdReasons: sig.holdReasons,
      waitingDecision: sig.waitingDecision,
      decisionReasons: sig.decisionReasons,
      reportedDone: sig.reportedDone,
      blocked: sig.blocked,
      blockedReason: sig.blockedReason,
      actionState: sig.actionState,
      actionStateLabel: sig.actionStateLabel,
      actionStateSource: sig.actionStateSource,
      explicitActionStateRaw: sig.explicitActionStateRaw,
      waitingFor: sig.waitingFor,
      waitingForSource: sig.waitingForSource,
      explicitWaitingFor: sig.explicitWaitingFor,
      nextAfterCondition: sig.nextAfterCondition,
      nextAfterSource: sig.nextAfterSource,
      explicitNextAfterCondition: sig.explicitNextAfterCondition,
      latestProgress: sig.latestProgress,
      progressEvidence: sig.progressEvidence,
      closeoutEvidence: sig.closeoutEvidence,
      latestCloseout: sig.latestCloseout,
      nextStep: sig.nextStep,
      updatedAt: sig.updatedAt,
      updatedAtMs: sig.updatedAtMs,
      fileMtime: toShanghaiDateTime(mtimeIso),
      fileMtimeDate: toShanghaiDate(mtimeIso)
    };
  });

  const exploreItems = rawExplores.map((e) => parseExploreItem(e, project, file, filePath));
  return { project, tasks, exploreItems };
}

export function loadReminderMap(tasksDir = TASKS_DIR, skillMapPath = SKILL_REMINDER_MAP) {
  const merged = {};
  const candidates = [skillMapPath, path.join(tasksDir, 'reminder-map.json')];
  for (const p of candidates) {
    try {
      if (p && fs.existsSync(p)) {
        const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
        if (parsed && typeof parsed === 'object') {
          Object.assign(merged, parsed);
        }
      }
    } catch {
      // Ignore malformed optional map without breaking read
    }
  }
  return merged;
}

export function readObsidianTasks({ tasksDir = TASKS_DIR, now = new Date() } = {}) {
  const started = Date.now();
  const todayYmd = todayShanghai(now);
  try {
    if (!fs.existsSync(tasksDir)) {
      return {
        status: {
          state: 'error',
          label: '任务目录不存在',
          message: `未找到只读目录：${tasksDir}`,
          updatedAt: now.toISOString(),
          durationMs: Date.now() - started
        },
        tasksDir: path.resolve(tasksDir),
        tasks: [],
        exploreItems: [],
        reminderMap: {},
        filesRead: []
      };
    }

    const realRoot = fs.realpathSync(tasksDir);
    const entries = fs.readdirSync(realRoot).sort();
    const tasks = [];
    const exploreItems = [];
    const filesRead = [];
    let latestMtimeMs = 0;

    for (const file of entries) {
      if (!/\.md$/i.test(file) || file === 'README.md' || file === 'project-task-context.md') continue;
      const fullPath = path.join(realRoot, file);
      const realFile = fs.realpathSync(fullPath);
      if (!realFile.startsWith(realRoot + path.sep)) {
        continue; // 严格拦截软链接越界
      }
      const stat = fs.statSync(realFile);
      if (!stat.isFile()) continue;
      if (stat.mtimeMs > latestMtimeMs) latestMtimeMs = stat.mtimeMs;

      const content = fs.readFileSync(realFile, 'utf8');
      const parsed = parseTaskMarkdown(content, {
        file,
        filePath: realFile,
        mtimeIso: stat.mtime.toISOString(),
        todayYmd
      });
      tasks.push(...parsed.tasks);
      exploreItems.push(...parsed.exploreItems);
      filesRead.push({ file, path: realFile, project: parsed.project, mtime: toShanghaiDateTime(stat.mtime) });
    }

    const reminderMap = loadReminderMap(realRoot);
    return {
      status: {
        state: 'ok',
        label: '已同步',
        message: `已只读解析 ${filesRead.length} 份项目任务页`,
        updatedAt: now.toISOString(),
        latestFileMtime: latestMtimeMs ? toShanghaiDateTime(latestMtimeMs) : null,
        durationMs: Date.now() - started,
        fileCount: filesRead.length
      },
      tasksDir: realRoot,
      tasks,
      exploreItems,
      reminderMap,
      filesRead
    };
  } catch (err) {
    const code = err && err.code;
    const isPerm = code === 'EACCES' || code === 'EPERM';
    return {
      status: {
        state: isPerm ? 'permission_denied' : 'error',
        label: isPerm ? '权限不足' : '读取失败',
        message: err instanceof Error ? err.message : String(err),
        updatedAt: now.toISOString(),
        durationMs: Date.now() - started
      },
      tasksDir: path.resolve(tasksDir),
      tasks: [],
      exploreItems: [],
      reminderMap: {},
      filesRead: []
    };
  }
}
