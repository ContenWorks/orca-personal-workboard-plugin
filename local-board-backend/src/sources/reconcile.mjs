import crypto from 'node:crypto';
import { PROJECT_TO_FILE } from '../config.mjs';
import { formatDueBadge, toShanghaiDate, toShanghaiDateTime, todayShanghai } from '../utils/dates.mjs';
import { computeStableSourceKey, extractDeclaredItemCorrelationIds, matchesTaskIdentity } from '../utils/dispatch-identity.mjs';
import { buildNormalizedReminderTitle, updateReminderBodyOwner } from '../writes/reminders-writer.mjs';

function sha1(val) {
  return crypto.createHash('sha1').update(typeof val === 'string' ? val : JSON.stringify(val)).digest('hex').slice(0, 16);
}

export function normalizeText(s) {
  return String(s || '')
    .replace(/[\s，。、：:；;（）()「」『』“”"'｜|,.\/\\\-—_·]/g, '')
    .toLowerCase();
}

function bigrams(s) {
  const set = new Set();
  for (let i = 0; i + 1 < s.length; i++) set.add(s.slice(i, i + 2));
  return set;
}

export function textSimilarity(a, b) {
  const na = normalizeText(a);
  const nb = normalizeText(b);
  if (!na || !nb) return 0;
  if (na.includes(nb) || nb.includes(na)) {
    return 0.9 + (0.1 * Math.min(na.length, nb.length)) / Math.max(na.length, nb.length);
  }
  const A = bigrams(na);
  const B = bigrams(nb);
  let inter = 0;
  for (const k of A) if (B.has(k)) inter++;
  return A.size + B.size ? (2 * inter) / (A.size + B.size) : 0;
}

function projectMatches(reminderPrefix, taskProject) {
  if (!reminderPrefix || !taskProject) return false;
  const a = normalizeText(reminderPrefix);
  const b = normalizeText(taskProject);
  if (a === b || a.includes(b) || b.includes(a)) return true;
  if (a.includes('跨项目') && b.includes('跨项目')) return true;
  if (a.includes('推理') && b.includes('推理')) return true;
  if (a.includes('路由') && b.includes('路由')) return true;
  if (a.includes('安全') && b.includes('安全')) return true;
  return false;
}

function guessProjectFromPrefix(prefix) {
  if (!prefix) return '';
  for (const proj of Object.keys(PROJECT_TO_FILE)) {
    if (projectMatches(prefix, proj)) return proj;
  }
  return '';
}

function sameOwnerSets(a, b) {
  if (a.length !== b.length) return false;
  return a.slice().sort().join('|') === b.slice().sort().join('|');
}

export function reminderSnapshotHash(r) {
  if (!r) return null;
  return sha1({
    id: r.id,
    name: r.name,
    completed: r.completed,
    dueDate: r.dueDate || null,
    owners: r.owners || [],
    body: r.body || ''
  });
}

function makeConflictSnapshot(task, reminder) {
  return {
    taskId: task?.id || null,
    taskFile: task?.file || null,
    lineNumber: task?.lineNumber || null,
    taskTitle: task?.title || null,
    taskDone: task ? Boolean(task.done) : null,
    taskDueDate: task?.dueDate || null,
    taskOwners: task?.owners || [],
    reminderId: reminder?.id || null,
    reminderName: reminder?.name || null,
    reminderCompleted: reminder ? Boolean(reminder.completed) : null,
    reminderDueDate: reminder?.dueDate || null,
    reminderOwners: reminder?.owners || [],
    reminderHash: reminderSnapshotHash(reminder)
  };
}

/**
 * 项目 + 标题 + 阶段 + reminder-map 去重，产出带字段级对比、严格推荐策略、差异指纹与忽略状态的完整冲突模型。
 */
export function reconcileAll({
  obsidianTasks,
  exploreItems,
  reminders,
  remindersAvailable,
  remindersStatusState = null,
  reminderMap,
  agentRecords,
  sessions = [],
  worktreeSessions = [],
  workspaces = [],
  ignoreStore = null,
  dispatchLedger = [],
  explicitLinks = [],
  orcaReadable = true,
  now = new Date()
}) {
  const todayYmd = todayShanghai(now);
  const nowMs = now.getTime();
  const PENDING_TIMEOUT_MS = 30_000;
  const mapObj = reminderMap || {};
  const availableProjects = Object.keys(PROJECT_TO_FILE);
  const initialRemLinkState = remindersAvailable
    ? 'none'
    : remindersStatusState === 'permission_denied'
      ? 'permission_denied'
      : 'unavailable';

  const tasks = (obsidianTasks || []).map((t) => ({
    ...t,
    linkedReminder: null,
    linkedReminderHash: null,
    reminderLinkState: initialRemLinkState,
    reminderMatchCount: 0,
    dedupState: remindersAvailable ? 'obsidian_only' : 'reminders_unavailable',
    conflicts: [],
    linkedAgents: []
  }));
  const ambiguousTaskIndices = new Set();

  const rawConflicts = [];
  const rawMacOnly = [];
  const ignoredDoneReminders = [];

  function decorateIgnore(id, fingerprint) {
    if (!ignoreStore) return { ignored: false, resurfaced: false, ignoredAt: null };
    return ignoreStore.evaluateIgnoreState(id, fingerprint);
  }

  if (remindersAvailable && Array.isArray(reminders)) {
    const assign = new Map();
    const pairs = [];
    const explicitlyNull = new Set();

    reminders.forEach((r, ri) => {
      const rn = r.name || '';
      const mapped = mapObj[rn] !== undefined ? mapObj[rn] : mapObj[rn.replace(/\n/g, '\\n')];

      if (mapped === null) {
        explicitlyNull.add(ri);
        if (!r.completed) {
          const badge = formatDueBadge(r.dueDate, todayYmd);
          const id = `maconly_${sha1(r.id || rn)}`;
          const fp = sha1({ kind: 'maconly', r: reminderSnapshotHash(r) });
          const ig = decorateIgnore(id, fp);
          rawMacOnly.push({
            id,
            reminderId: r.id,
            title: r.shortTitle || r.name,
            fullName: r.name,
            project: r.projectPrefix || 'Mac 提醒独有',
            suggestedProject: guessProjectFromPrefix(r.projectPrefix),
            availableProjects,
            owners: r.owners,
            ownerDisplay: r.owners.length ? r.owners.join('、') : '未标处理人',
            dueDate: r.dueDate,
            dueDisplay: r.dueDisplay,
            dueBucket: badge.bucket,
            dueLabel: badge.label,
            remindDisplay: r.hasSeparateRemindTime ? r.remindDisplay : null,
            body: r.body,
            modifiedAt: r.modifiedAt,
            reason: '在 reminder-map.json 标为无对应任务页，但提醒仍未完成；需人工确认归属项目后导入或保留。',
            fingerprint: fp,
            snapshot: makeConflictSnapshot(null, r),
            ...ig
          });
        } else {
          ignoredDoneReminders.push(r.name);
        }
        return;
      }

      if (typeof mapped === 'string' && mapped.trim()) {
        const hits = tasks
          .map((t, ti) => ({ t, ti }))
          .filter(({ t }) => t.title.includes(mapped) || (t.formerTitles || []).some((f) => f.includes(mapped)));
        if (hits.length === 1) {
          assign.set(ri, hits[0].ti);
        } else {
          hits.forEach(({ ti }) => ambiguousTaskIndices.add(ti));
          const id = `conf_map_${sha1(r.id || rn)}`;
          const fp = sha1({ type: 'ambiguous_match', mapped, hits: hits.length, r: reminderSnapshotHash(r) });
          rawConflicts.push({
            id,
            type: 'ambiguous_match',
            field: 'mapping',
            fieldLabel: '匹配关系',
            severity: 'warn',
            uniqueMatch: false,
            title: r.shortTitle || r.name,
            project: r.projectPrefix || '未归类',
            summary: `映射「${mapped}」匹配到 ${hits.length} 项 Obsidian 任务，需人工核对。`,
            obsidianValue: `命中 ${hits.length} 项`,
            reminderValue: r.name.slice(0, 60),
            recommendedAction: null,
            recommendationReason: null,
            manualReason: '匹配不唯一，禁止自动推荐或批量应用。',
            availableActions: ['ignore'],
            taskId: null,
            reminderId: r.id,
            fingerprint: fp,
            snapshot: makeConflictSnapshot(null, r),
            ...decorateIgnore(id, fp)
          });
        }
        return;
      }

      tasks.forEach((t, ti) => {
        let sc = Math.max(
          textSimilarity(r.shortTitle, t.title),
          ...(t.formerTitles || []).map((f) => textSimilarity(r.shortTitle, f)),
          0
        );
        if (r.projectPrefix && projectMatches(r.projectPrefix, t.project)) {
          sc = Math.min(1, sc + 0.06);
        } else if (r.projectPrefix && !projectMatches(r.projectPrefix, t.project)) {
          sc = Math.max(0, sc - 0.12);
        }
        if (t.stage && r.body && normalizeText(r.body).includes(normalizeText(t.stage))) {
          sc = Math.min(1, sc + 0.04);
        }
        if (sc >= 0.24) {
          pairs.push({ ri, ti, sc });
        }
      });
    });

    pairs.sort((a, b) => b.sc - a.sc);
    const takenTasks = new Set(Array.from(assign.values()).filter((v) => v !== null));

    for (const p of pairs) {
      if (assign.has(p.ri)) continue;
      if (takenTasks.has(p.ti)) {
        if (p.sc >= 0.65) {
          assign.set(p.ri, p.ti);
        }
        continue;
      }
      const rival = pairs.find(
        (q) => q.ri === p.ri && q.ti !== p.ti && !takenTasks.has(q.ti) && q.sc >= p.sc - 0.05
      );
      if (rival) {
        ambiguousTaskIndices.add(p.ti);
        ambiguousTaskIndices.add(rival.ti);
        const r = reminders[p.ri];
        const id = `conf_ambig_${sha1(r.id || r.name)}`;
        const fp = sha1({ type: 'ambiguous_match', t1: tasks[p.ti].id, t2: tasks[rival.ti].id, r: reminderSnapshotHash(r) });
        rawConflicts.push({
          id,
          type: 'ambiguous_match',
          field: 'mapping',
          fieldLabel: '匹配关系',
          severity: 'warn',
          uniqueMatch: false,
          title: r.shortTitle || r.name,
          project: r.projectPrefix || tasks[p.ti].project,
          summary: `候选存在歧义：「${tasks[p.ti].title.slice(0, 22)}」与「${tasks[rival.ti].title.slice(0, 22)}」`,
          obsidianValue: '存在 2 个相近候选',
          reminderValue: r.name.slice(0, 60),
          recommendedAction: null,
          recommendationReason: null,
          manualReason: '存在多个相近候选，禁止自动推荐，请人工核对或在 reminder-map.json 指定。',
          availableActions: ['ignore'],
          taskId: tasks[p.ti].id,
          reminderId: r.id,
          fingerprint: fp,
          snapshot: makeConflictSnapshot(tasks[p.ti], r),
          ...decorateIgnore(id, fp)
        });
        assign.set(p.ri, null);
        continue;
      }
      assign.set(p.ri, p.ti);
      takenTasks.add(p.ti);
    }

    // 先统计每个 Obsidian 任务匹配到的提醒总数，判定是否严格唯一（uniqueMatch）
    const taskMatchTotal = new Map();
    reminders.forEach((_, ri) => {
      if (explicitlyNull.has(ri)) return;
      const ti = assign.get(ri);
      if (ti != null) taskMatchTotal.set(ti, (taskMatchTotal.get(ti) || 0) + 1);
    });

    const taskMatchSeen = new Map();

    reminders.forEach((r, ri) => {
      if (explicitlyNull.has(ri)) return;

      const ti = assign.get(ri);
      const matchedTask = ti != null ? tasks[ti] : null;
      const isUnique = Boolean(matchedTask && (taskMatchTotal.get(ti) || 0) === 1);

      // 0. 提醒标题异常（仅唯一无歧义匹配时推荐规范为「项目｜标题」）
      if (r.titleAbnormal) {
        const normalizedTitle = matchedTask ? buildNormalizedReminderTitle(matchedTask.project, matchedTask.title) : null;
        const id = `conf_title_${sha1(r.id || r.name)}`;
        const fp = sha1({ type: 'title_abnormal', name: r.name, norm: normalizedTitle });
        const c = {
          id,
          type: 'title_abnormal',
          field: 'title',
          fieldLabel: '提醒标题',
          severity: 'warn',
          uniqueMatch: isUnique,
          title: matchedTask ? matchedTask.title : r.name.replace(/\n/g, '⏎').slice(0, 48),
          project: matchedTask ? matchedTask.project : r.projectPrefix || 'Mac 提醒',
          summary: 'Mac 提醒标题异常（含换行或超 80 字，疑似正文或重复前缀写入标题）',
          obsidianValue: normalizedTitle || '规范单行标题',
          reminderValue: `${r.name.replace(/\n/g, '⏎').slice(0, 44)}…（${r.name.length} 字）`,
          recommendedAction: isUnique ? 'apply_obsidian' : null,
          recommendationReason: isUnique
            ? `与唯一 Obsidian 任务无歧义匹配，推荐将 Mac 提醒标题规范为「${normalizedTitle}」（保留原备注与其他字段）。`
            : null,
          manualReason: isUnique ? null : '未形成唯一无歧义任务匹配，需人工处理。',
          availableActions: isUnique ? ['apply_obsidian', 'ignore'] : ['ignore'],
          proposedObsidianToMac: isUnique
            ? {
                targetSide: 'reminders',
                field: '提醒标题',
                before: `${r.name.slice(0, 44)}…（${r.name.length} 字）`,
                after: normalizedTitle
              }
            : null,
          proposedMacToObsidian: null,
          taskId: matchedTask ? matchedTask.id : null,
          reminderId: r.id,
          fingerprint: fp,
          snapshot: makeConflictSnapshot(matchedTask, r),
          ...decorateIgnore(id, fp)
        };
        if (matchedTask) matchedTask.conflicts.push(c);
        rawConflicts.push(c);
      }

      if (ti === undefined) {
        if (!r.completed) {
          const badge = formatDueBadge(r.dueDate, todayYmd);
          const id = `maconly_${sha1(r.id || r.name)}`;
          const fp = sha1({ kind: 'maconly', r: reminderSnapshotHash(r) });
          const ig = decorateIgnore(id, fp);
          rawMacOnly.push({
            id,
            reminderId: r.id,
            title: r.shortTitle || r.name,
            fullName: r.name,
            project: r.projectPrefix || 'Mac 提醒独有',
            suggestedProject: guessProjectFromPrefix(r.projectPrefix),
            availableProjects,
            owners: r.owners,
            ownerDisplay: r.owners.length ? r.owners.join('、') : '未标处理人',
            dueDate: r.dueDate,
            dueDisplay: r.dueDisplay,
            dueBucket: badge.bucket,
            dueLabel: badge.label,
            remindDisplay: r.hasSeparateRemindTime ? r.remindDisplay : null,
            body: r.body,
            modifiedAt: r.modifiedAt,
            reason: '仅存在于 Mac 提醒事项，未在 Obsidian 项目任务页找到对应项；需人工确认归属项目后导入或保留。',
            fingerprint: fp,
            snapshot: makeConflictSnapshot(null, r),
            ...ig
          });
        }
        return;
      }
      if (ti === null) return;

      const t = tasks[ti];
      const matchTotal = taskMatchTotal.get(ti) || 0;
      const prevCount = taskMatchSeen.get(ti) || 0;
      taskMatchSeen.set(ti, prevCount + 1);
      t.reminderMatchCount = matchTotal;
      if (prevCount >= 1) {
        ambiguousTaskIndices.add(ti);
        const id = `conf_dup_${t.id}_${sha1(r.id || r.name)}`;
        const fp = sha1({ type: 'duplicate_reminders', t: t.id, r: reminderSnapshotHash(r) });
        rawConflicts.push({
          id,
          type: 'duplicate_reminders',
          field: 'mapping',
          fieldLabel: '重复提醒',
          severity: 'danger',
          uniqueMatch: false,
          title: t.title,
          project: t.project,
          summary: '同一 Obsidian 任务匹配到多条 Mac 提醒（严禁自动删除，请人工确认）',
          obsidianValue: '1 项主任务',
          reminderValue: `第 ${prevCount + 1} 条：${r.name.slice(0, 40)}`,
          recommendedAction: null,
          recommendationReason: null,
          manualReason: '多条提醒冲突禁止静默合并或删除，请人工打开提醒核对。',
          availableActions: ['ignore'],
          taskId: t.id,
          reminderId: r.id,
          fingerprint: fp,
          snapshot: makeConflictSnapshot(t, r),
          ...decorateIgnore(id, fp)
        });
      }

      if (matchTotal === 1 && !ambiguousTaskIndices.has(ti)) {
        t.linkedReminder = r;
        t.linkedReminderHash = reminderSnapshotHash(r);
        t.reminderLinkState = 'unique';
      } else {
        t.linkedReminder = t.linkedReminder || r;
        t.linkedReminderHash = null;
        t.reminderLinkState = 'ambiguous';
      }
      t.dedupState = 'deduped';

      // 1. 完成状态不一致：仅「Obsidian 已完成 -> Mac 未完成」且唯一匹配时自动推荐；反向完成强制人工选择！
      if (r.completed !== t.done) {
        const isDoneToMac = Boolean(t.done && !r.completed);
        const id = `conf_status_${t.id}`;
        const obsVal = t.done ? `已完成${t.doneDate ? ` (${t.doneDate})` : ''}` : '未完成';
        const remVal = r.completed ? `已完成${r.completedDate ? ` (${r.completedDate})` : ''}` : '未完成';
        const fp = sha1({ type: 'completion_mismatch', obsDone: t.done, remDone: r.completed, obsDate: t.doneDate, remDate: r.completedDate });
        const c = {
          id,
          type: 'completion_mismatch',
          field: 'status',
          fieldLabel: '完成状态',
          severity: 'danger',
          uniqueMatch: isUnique,
          title: t.title,
          project: t.project,
          summary: `完成状态不一致（Obsidian ${t.done ? '已完成' : '未完成'} vs Mac 提醒${r.completed ? '已完成' : '未完成'}）`,
          obsidianValue: obsVal,
          reminderValue: remVal,
          recommendedAction: isDoneToMac && isUnique ? 'apply_obsidian' : null,
          recommendationReason:
            isDoneToMac && isUnique
              ? 'Obsidian 主任务已勾选完成，且与该 Mac 提醒唯一无歧义匹配，推荐将 Mac 提醒同步标记为已完成。'
              : null,
          manualReason: isDoneToMac
            ? (isUnique ? null : '存在多条关联提醒，需人工确认。')
            : '反向完成（任务页未完成但提醒已完成）：不自动猜测是否真正完成，需人工选择采用 Obsidian 重开提醒或采用 Mac 勾选任务页。',
          availableActions: isUnique ? ['apply_obsidian', 'apply_mac', 'ignore'] : ['ignore'],
          proposedObsidianToMac: isUnique
            ? {
                targetSide: 'reminders',
                field: '完成状态',
                before: remVal,
                after: t.done ? '已完成' : '未完成（重新打开）'
              }
            : null,
          proposedMacToObsidian: isUnique
            ? {
                targetSide: 'obsidian',
                field: '完成状态',
                before: obsVal,
                after: r.completed ? `已完成 (✅ ${r.completedDate || todayYmd})` : '未完成 (- [ ])'
              }
            : null,
          taskId: t.id,
          reminderId: r.id,
          fingerprint: fp,
          snapshot: makeConflictSnapshot(t, r),
          ...decorateIgnore(id, fp)
        };
        t.conflicts.push(c);
        rawConflicts.push(c);
      }

      // 2. 当前处理人/姓名差异：绝不自动推荐，强制人工确认正确姓名！
      if (!t.done && t.owners.length > 0 && r.owners.length > 0 && !sameOwnerSets(t.owners, r.owners)) {
        const obsOwner = t.owners.join('、');
        const remOwner = r.owners.join('、');
        const id = `conf_owner_${t.id}`;
        const fp = sha1({ type: 'owner_mismatch', obsOwner, remOwner });
        const c = {
          id,
          type: 'owner_mismatch',
          field: 'owner',
          fieldLabel: '当前处理人',
          severity: 'warn',
          uniqueMatch: isUnique,
          title: t.title,
          project: t.project,
          summary: `当前处理人不一致（Obsidian：${obsOwner} vs Mac 提醒：${remOwner}）`,
          obsidianValue: obsOwner,
          reminderValue: remOwner,
          recommendedAction: null,
          recommendationReason: null,
          manualReason: '姓名或处理人差异需人工核实准确人名，不自动推荐覆盖。',
          availableActions: isUnique ? ['apply_obsidian', 'apply_mac', 'ignore'] : ['ignore'],
          proposedObsidianToMac: isUnique
            ? {
                targetSide: 'reminders',
                field: '提醒备注·处理人',
                before: remOwner,
                after: obsOwner,
                previewBody: updateReminderBodyOwner(r.body, obsOwner).slice(0, 120)
              }
            : null,
          proposedMacToObsidian: isUnique
            ? {
                targetSide: 'obsidian',
                field: '任务页·当前处理人',
                before: obsOwner,
                after: remOwner
              }
            : null,
          taskId: t.id,
          reminderId: r.id,
          fingerprint: fp,
          snapshot: makeConflictSnapshot(t, r),
          ...decorateIgnore(id, fp)
        };
        t.conflicts.push(c);
        rawConflicts.push(c);
      }

      // 3. 截止日期差异：仅「明确挂起清截止（Obsidian isHeld && 无 📅，Mac 仍有旧截止日）」且唯一匹配时推荐；其余强制人工选择！
      if (!t.done) {
        const obsDate = t.dueDate || null;
        const remDate = r.dueDate || null;
        const hasDateDiff =
          (obsDate && remDate && obsDate !== remDate) ||
          (!obsDate && remDate && !t.scheduledDate) ||
          (obsDate && !remDate);

        if (hasDateDiff) {
          const isHeldClearDue = Boolean(t.isHeld && !obsDate && remDate);
          const id = `conf_due_${t.id}`;
          const obsVal = obsDate ? `📅 ${obsDate}` : t.isHeld ? '无截止日（已挂起）' : '无截止日';
          const remVal = remDate ? r.dueDisplay : '未设置日期';
          const fp = sha1({ type: 'due_date_mismatch', obsDate, remDate, isHeld: t.isHeld });
          const c = {
            id,
            type: 'due_date_mismatch',
            field: 'due_date',
            fieldLabel: '截止日期',
            severity: obsDate && remDate ? 'danger' : 'warn',
            uniqueMatch: isUnique,
            title: t.title,
            project: t.project,
            summary: isHeldClearDue
              ? `Obsidian 已明确挂起且无截止日，但 Mac 提醒仍保留旧截止日 ${remVal}`
              : obsDate && remDate
                ? `截止日期不一致（Obsidian 📅 ${obsDate} vs Mac 提醒 ${remVal}）`
                : obsDate
                  ? `Obsidian 有截止日 📅 ${obsDate}，但 Mac 提醒未设置日期`
                  : `Obsidian 无截止日，但 Mac 提醒设为 ${remVal}`,
            obsidianValue: obsVal,
            reminderValue: remVal,
            recommendedAction: isHeldClearDue && isUnique ? 'apply_obsidian' : null,
            recommendationReason:
              isHeldClearDue && isUnique
                ? '任务页已明确记录用户确认挂起/取消原截止日，且唯一匹配，推荐清除 Mac 提醒残留的旧截止日（保持未完成、不删提醒）。'
                : null,
            manualReason:
              isHeldClearDue && isUnique
                ? null
                : '涉及日期改期或补录，按待办规则需人工确认以哪端日期为准，不自动推荐。',
            availableActions: isUnique ? ['apply_obsidian', 'apply_mac', 'ignore'] : ['ignore'],
            proposedObsidianToMac: isUnique
              ? {
                  targetSide: 'reminders',
                  field: 'Mac 提醒截止日',
                  before: remVal,
                  after: obsDate ? obsDate : '清空截止日（保留未完成提醒）'
                }
              : null,
            proposedMacToObsidian: isUnique
              ? {
                  targetSide: 'obsidian',
                  field: 'Obsidian 截止日 📅',
                  before: obsVal,
                  after: remDate ? `📅 ${remDate}` : '清空 📅 截止日'
                }
              : null,
            taskId: t.id,
            reminderId: r.id,
            fingerprint: fp,
            snapshot: makeConflictSnapshot(t, r),
            ...decorateIgnore(id, fp)
          };
          t.conflicts.push(c);
          rawConflicts.push(c);
        }
      }

      if (t.conflicts.some((c) => !c.ignored)) {
        t.dedupState = 'conflict';
      }
    });

    // 确保所有命中过歧义映射/多候选的任务均显式标为 ambiguous，禁止自动写提醒
    for (const ti of ambiguousTaskIndices) {
      if (tasks[ti]) {
        tasks[ti].reminderLinkState = 'ambiguous';
        tasks[ti].linkedReminderHash = null;
      }
    }
  }

  // 分离活跃冲突 vs 已暂时忽略冲突
  const conflicts = rawConflicts.filter((c) => !c.ignored);
  const ignoredConflicts = rawConflicts.filter((c) => c.ignored);
  const macOnlyReminders = rawMacOnly.filter((r) => !r.ignored);
  const ignoredMacOnlyReminders = rawMacOnly.filter((r) => r.ignored);

  // 智能体归并（不重复计数）+ 关联历史会话与推荐工作区匹配
  const openTasks = tasks.filter((t) => !t.done);
  const enrichedAgents = (agentRecords || []).map((ag) => {
    let bestTask = null;
    let bestScore = 0;
    for (const t of openTasks) {
      const sc = textSimilarity(ag.title, t.title);
      if (sc > bestScore) {
        bestScore = sc;
        bestTask = t;
      }
    }
    if (bestTask && bestScore >= 0.42) {
      if (ag.isActive || ag.needsDecision || ag.status === 'failed') {
        bestTask.linkedAgents.push({
          id: ag.id,
          node: ag.node,
          nodeLabel: ag.nodeLabel,
          title: ag.title,
          status: ag.status,
          statusLabel: ag.statusLabel,
          updatedAt: ag.updatedAt,
          chatId: ag.chatId,
          botName: ag.botName,
          environment: ag.environment,
          dispatchId: ag.dispatchId
        });
      }
      return { ...ag, linkedTaskId: bestTask.id, linkedTaskTitle: bestTask.title, linkedTaskProject: bestTask.project };
    }
    return { ...ag, linkedTaskId: null, linkedTaskTitle: null, linkedTaskProject: null };
  });

  function extractDistinctTokens(text, projectName = '') {
    const raw = String(text || '');
    const stop = new Set([
      '项目', '任务', '推进', '完成', '输出', '整理', '核实', '确认', '更新', '沟通', '提供', '目前',
      '已经', '继续', '处理', '相关', '以及', '需要', '进行', '问题', '方案', '测试', '部署', '支持',
      '工作', '待办', '计划', '记录', '评估', '交付', '现场', '开发', '平台', '优化', '性能', '研究',
      '能力', '工具', '菜单', '客户', '范围', '确定', '持续', '抽象', '结果', '设计', '模型', '推理',
      '加速', '示例丙', '示例甲', '智能', '路由', '大模型', '示例乙', '安全', '跨项目', '待办'
    ]);
    const projNorm = normalizeText(projectName);
    const tokens = new Set();
    const asciiMatches = raw.match(/[A-Za-z][A-Za-z0-9._-]{2,}/g) || [];
    for (const w of asciiMatches) {
      const lw = w.toLowerCase();
      if (!['the', 'and', 'for', 'with', 'from', 'this', 'that', 'http', 'https', 'maas', 'agent'].includes(lw)) {
        tokens.add(lw);
      }
    }
    const zhChunks = raw.match(/[\u4e00-\u9fa5]{2,}/g) || [];
    for (const chunk of zhChunks) {
      for (let len = 3; len <= 4; len++) {
        for (let i = 0; i + len <= chunk.length; i++) {
          const sub = chunk.slice(i, i + len);
          if (stop.has(sub)) continue;
          if (projNorm && (projNorm.includes(sub) || sub.includes(projNorm))) continue;
          if (/^(推进|完成|输出|整理|核实|确认|更新|测试|部署|开发|持续|确定|研究|盘点|汇总)/.test(sub)) continue;
          tokens.add(sub);
        }
      }
    }
    return [...tokens];
  }

  function matchRelatedSessionsForItem(item) {
    const taskTitle = item.title || '';
    const taskText = [taskTitle, ...(item.formerTitles || []), item.latestProgress || '', item.nextStep || ''].join(' ');
    const taskTokens = extractDistinctTokens(taskTitle, item.project);
    const taskNorm = normalizeText(taskTitle);
    const candidates = [];

    // 1. Worktree historical execution sessions (only match real session title + assistant content, never repo name!)
    for (const ws of worktreeSessions || []) {
      const hayTitle = ws.title || '';
      const hayContent = [hayTitle, ws.lastAssistantMessage || ''].join(' ');
      const hayNorm = normalizeText(hayContent);
      let score = Math.max(
        textSimilarity(taskTitle, hayTitle),
        textSimilarity(taskTitle, ws.lastAssistantMessage || '') * 0.72
      );
      const matchedTokens = taskTokens.filter((tok) => hayNorm.includes(normalizeText(tok)));
      if (matchedTokens.length >= 2) {
        score = Math.max(score, Math.min(0.92, 0.44 + matchedTokens.length * 0.1));
      } else if (matchedTokens.length === 1 && matchedTokens[0].length >= 4) {
        score = Math.max(score, 0.48);
      }
      if (score >= 0.45 && ws.repo && projectMatches(ws.repo, item.project)) {
        score = Math.min(0.99, score + 0.06);
      }
      if (score >= 0.48) {
        candidates.push({
          sessionKind: 'worktree_chat',
          id: ws.id,
          title: hayTitle.slice(0, 60),
          locationLabel: ws.nodeLabel,
          workspace: ws.workspace,
          worktreeId: ws.worktreeId,
          repo: ws.repo,
          agent: ws.agent,
          state: ws.state,
          updatedAt: ws.updatedAtLabel,
          updatedAtMs: ws.updatedAtMs || 0,
          score: Number(score.toFixed(2)),
          matchBasis: matchedTokens.length >= 2 ? `关键词命中：${matchedTokens.slice(0, 2).join('、')}` : '标题与执行记录强匹配'
        });
      }
    }

    // 2. Bot chats (mac 助手 / mini 助手, non-Home preferred unless exact hit)
    for (const s of sessions || []) {
      const hayContent = [s.title || '', s.lastAsked || '', s.lastSaid || ''].join(' ');
      const hayNorm = normalizeText(hayContent);
      let score = textSimilarity(taskTitle, s.title || '');
      let strongSubHit = false;
      if (taskNorm.length >= 8 && hayNorm.includes(taskNorm.slice(0, 10))) {
        score = Math.max(score, 0.88);
        strongSubHit = true;
      }
      const matchedTokens = taskTokens.filter((tok) => hayNorm.includes(normalizeText(tok)));
      if (matchedTokens.length >= 2) {
        score = Math.max(score, Math.min(0.84, 0.42 + matchedTokens.length * 0.1));
      }
      if (s.home) score -= 0.2;
      if (score >= 0.48) {
        candidates.push({
          sessionKind: 'bot_chat',
          id: s.id,
          node: s.node,
          botName: s.botName,
          environment: s.environment || null,
          title: s.title || (s.home ? 'Home' : '任务会话'),
          locationLabel: `${s.nodeLabel} · ${s.home ? 'Home' : '任务会话'}`,
          agent: s.botName,
          state: s.closed ? 'closed' : 'active',
          updatedAt: s.lastActivityLabel,
          updatedAtMs: s.lastActivityAt || 0,
          score: Number(score.toFixed(2)),
          matchBasis: strongSubHit ? '会话记录直接提及该任务' : `关键词命中：${matchedTokens.slice(0, 2).join('、')}`
        });
      }
    }

    // 3. Linked active agentRecords with chatId
    for (const la of item.linkedAgents || []) {
      if (la.chatId && !candidates.some((c) => c.id === la.chatId)) {
        candidates.push({
          sessionKind: 'bot_chat',
          id: la.chatId,
          node: la.node,
          botName: la.botName,
          environment: la.environment || null,
          title: la.title,
          locationLabel: `${la.nodeLabel} · 关联智能体`,
          agent: la.botName,
          state: la.status,
          updatedAt: la.updatedAt,
          updatedAtMs: Date.now(),
          score: 0.9,
          matchBasis: '当前关联执行智能体'
        });
      }
    }

    candidates.sort((a, b) => b.score - a.score || (b.updatedAtMs || 0) - (a.updatedAtMs || 0));
    const seen = new Set();
    return candidates.filter((c) => {
      if (seen.has(c.id)) return false;
      seen.add(c.id);
      return true;
    }).slice(0, 3);
  }

  function pickRecommendedWorkspace(item) {
    if (!workspaces || !workspaces.length) return null;
    const text = `${item.title || ''} ${item.nextStep || ''} ${item.latestProgress || ''}`;
    const targetRepo = item.project;
    const repoList = workspaces.filter((w) => w.repo === targetRepo);
    const pool = repoList.length ? repoList : workspaces;

    const titleOnly = item.title || '';
    const hintRules = [
      [/绩效|考核|团队/, /团队管理|绩效/],
      [/研究|RSI|推测解码|量化|架构|算子|探索/, /研究|规划|探索/],
      [/现场|生产|案例|交付|加速卡|结项|客户/, /生产案例|现场|交付|演示/],
      [/测试|测评|调优|压测|验证/, /测试|调优|验收/],
      [/开发|调试|代码|看板|修复|脚本/, /开发|调试|自动化/],
      [/周报|月报|汇报|材料|PPT|文档|盘点/, /汇报|周报|材料/],
      [/报销|办公|日常/, /日常办公|个人待办/]
    ];
    for (const [textRe, wsRe] of hintRules) {
      if (textRe.test(titleOnly)) {
        const hit = pool.find((w) => wsRe.test(w.name));
        if (hit) return hit;
      }
    }
    for (const [textRe, wsRe] of hintRules) {
      if (textRe.test(text)) {
        const hit = pool.find((w) => wsRe.test(w.name));
        if (hit) return hit;
      }
    }
    return pool.find((w) => /个人待办|项目管理|技术研究|产品规划/.test(w.name)) || pool[0];
  }

  const enrichedExploreItems = (exploreItems || []).map((e) => ({
    ...e,
    sourceKey: e.sourceKey || computeStableSourceKey({ file: e.file, title: e.title }),
    relatedSessions: matchRelatedSessionsForItem(e),
    recommendedWorkspace: pickRecommendedWorkspace(e)
  }));

  for (const t of tasks) {
    t.sourceKey = t.sourceKey || computeStableSourceKey({ file: t.file, title: t.title, formerTitles: t.formerTitles });
    t.relatedSessions = matchRelatedSessionsForItem(t);
    t.recommendedWorkspace = pickRecommendedWorkspace(t);
  }

  // --- 确定性派发台账、关联号精确追踪、显式人工关联与五态分类 ---
  const agentById = new Map(enrichedAgents.map((a) => [a.id, a]));
  const worktreeSessById = new Map((worktreeSessions || []).map((w) => [w.id, w]));
  const botChatById = new Map((sessions || []).map((s) => [s.id, s]));

  // 仅从可信 Orca Bot Item 的显式关联号声明建立精确反查索引（绝不扫描回执正文、派发结果或聊天引用！）。
  // 若同关联号被多个 Item 声明，则标为冲突歧义不自动抢占，需人工显式绑定。
  const execByCorrId = new Map();
  const ambiguousCorrIds = new Set();
  for (const ag of enrichedAgents) {
    if (ag.kind !== 'bot_item') continue;
    const cids = Array.isArray(ag.correlationIds)
      ? ag.correlationIds
      : extractDeclaredItemCorrelationIds({ title: ag.title, description: ag.description });
    for (const rawCid of cids) {
      const cid = String(rawCid || '').toLowerCase();
      if (!cid) continue;
      if (execByCorrId.has(cid)) {
        ambiguousCorrIds.add(cid);
      } else {
        execByCorrId.set(cid, { targetKind: 'bot_item', record: ag });
      }
    }
  }
  for (const cid of ambiguousCorrIds) {
    execByCorrId.delete(cid);
  }

  function formatBeijingSendLabel(isoOrMs) {
    if (!isoOrMs) return null;
    const dYmd = toShanghaiDate(isoOrMs);
    const dt = toShanghaiDateTime(isoOrMs); // YYYY-MM-DD HH:MM
    if (!dt) return null;
    const hhmm = dt.slice(11, 16);
    if (dYmd === todayYmd) return `今日 ${hhmm}`;
    return `${dt.slice(5, 10)} ${hhmm}`;
  }

  function classifyExecutionPhase(exec) {
    if (!exec) return null;
    if (exec.targetKind === 'bot_item') {
      const st = exec.status;
      const dlv = exec.delivery || null;
      if (exec.needsDecision || st === 'needs_decision' || st === 'waiting') {
        return 'linked_blocked';
      }
      if (dlv?.isPreStartFailure || st === 'failed' || dlv?.receiptOutcome === 'failed') {
        return 'linked_blocked';
      }
      if (exec.isActive || st === 'running' || exec.workerLiveness === 'live') {
        return 'linked_running';
      }
      // 仅当有确凿证据证明执行会话已结束且缺正式回执时，才标为「执行结束无回执」
      if (dlv?.endedWithoutReceipt === true) {
        return 'linked_ended_no_receipt';
      }
      // 仅当存在正式结构化验收证据时，才标为「已验收」
      if (dlv?.acceptanceState === 'accepted') {
        return 'linked_accepted';
      }
      // 有正式回执（worker_done 或 Item dispatch report）且非失败 => 「已交付」（不等同业务完成）
      if (dlv?.hasReceipt === true) {
        return 'linked_delivered';
      }
      if (st === 'done' || st === 'stopped' || st === 'cancelled' || st === 'succeeded') {
        return 'linked_finished';
      }
      return 'linked_running';
    }
    if (exec.targetKind === 'worktree_chat') {
      if (exec.state === 'working' || exec.state === 'running') return 'linked_running';
      if (exec.state === 'waiting' || exec.state === 'blocked' || exec.state === 'failed') return 'linked_blocked';
      return 'linked_finished';
    }
    if (exec.targetKind === 'bot_chat') {
      return exec.closed ? 'linked_finished' : 'linked_running';
    }
    return null;
  }

  function buildExecutionPayload(targetKind, record, { matchMode, matchLabel, correlationId = null, explicitLink = null }) {
    if (targetKind === 'bot_item') {
      // 当在线读取到该 Item 的实时记录时，以当前派发的 worktreeId 为唯一真相，绝不继承旧手动绑定快照里的过期 worktreeId！
      const worktreeId = record ? record.worktreeId || null : explicitLink?.worktreeId || null;
      const chatId = record ? record.chatId || null : explicitLink?.chatId || null;
      const canLocateWorktree = Boolean(worktreeId);
      const canLocateChat = Boolean(chatId);
      return {
        targetKind: 'bot_item',
        targetId: record?.id || explicitLink?.targetId || null,
        itemNumber: record?.itemNumber ?? explicitLink?.itemNumber ?? null,
        dispatchId: record?.dispatchId || explicitLink?.dispatchId || null,
        originalDispatchId: record?.originalDispatchId || null,
        latestDispatchId: record?.latestDispatchId || null,
        taskId: record?.taskId || null,
        terminalId: record?.terminalId || null,
        executionSessionId: record?.executionSessionId || null,
        node: record?.node || explicitLink?.node || 'mac',
        nodeLabel: record?.nodeLabel || 'Mac 助手',
        botName: record?.botName || 'mac 助手',
        environment: record?.environment || null,
        chatId,
        worktreeId,
        title: record?.title || explicitLink?.titleSnapshot || '已关联 Item',
        status: record?.status || (orcaReadable ? 'archived' : 'unknown'),
        statusLabel: record?.statusLabel || (orcaReadable ? '已归档/不可见' : 'Orca 离线·状态未知'),
        needsDecision: Boolean(record?.needsDecision),
        isActive: Boolean(record?.isActive),
        workerAgent: record?.workerAgent || null,
        workerLiveness: record?.workerLiveness || null,
        workerState: record?.workerState || null,
        delivery: record?.delivery || null,
        latestEvidence: record?.latestEvidence || null,
        updatedAt: record?.updatedAt || '未知',
        updatedAtExact: record?.updatedAtExact || null,
        liveFound: Boolean(record),
        matchMode,
        matchLabel,
        correlationId,
        canLocateWorktree,
        canLocateChat,
        canLocateExecution: canLocateWorktree || canLocateChat,
        executionLocateType: canLocateWorktree ? 'worktree' : canLocateChat ? 'bot_chat' : 'none',
        isExplicit: matchMode === 'explicit_link'
      };
    }
    if (targetKind === 'worktree_chat') {
      const wtId = record?.worktreeId || explicitLink?.worktreeId || null;
      return {
        targetKind: 'worktree_chat',
        targetId: record?.id || explicitLink?.targetId || null,
        node: 'mac',
        nodeLabel: record?.nodeLabel || explicitLink?.nodeLabel || 'Orca 工作区',
        worktreeId: wtId,
        workspace: record?.workspace || explicitLink?.workspace || null,
        title: record?.title || explicitLink?.titleSnapshot || '工作区执行会话',
        status: record?.state || (orcaReadable ? 'done' : 'unknown'),
        state: record?.state || 'done',
        statusLabel:
          record?.state === 'working'
            ? '运行中'
            : record?.state === 'done'
              ? '执行结束'
              : record?.state || (orcaReadable ? '已归档' : '状态未知'),
        isActive: record?.state === 'working',
        needsDecision: false,
        updatedAt: record?.updatedAtLabel || '未知',
        liveFound: Boolean(record),
        matchMode,
        matchLabel,
        correlationId,
        canLocateExecution: Boolean(wtId),
        executionLocateType: wtId ? 'worktree' : 'none',
        isExplicit: matchMode === 'explicit_link'
      };
    }
    // bot_chat
    const cId = record?.id || explicitLink?.chatId || explicitLink?.targetId || null;
    return {
      targetKind: 'bot_chat',
      targetId: cId,
      node: record?.node || explicitLink?.node || 'mac',
      nodeLabel: record?.nodeLabel || 'Mac 助手',
      botName: record?.botName || explicitLink?.botName || 'mac 助手',
      environment: record?.environment || explicitLink?.environment || null,
      chatId: cId,
      title: record?.title || explicitLink?.titleSnapshot || 'Bot 会话',
      status: record ? (record.closed ? 'done' : 'running') : orcaReadable ? 'archived' : 'unknown',
      closed: Boolean(record?.closed),
      statusLabel: record ? (record.closed ? '会话已关闭' : '会话活跃') : orcaReadable ? '已归档' : '状态未知',
      isActive: Boolean(record && !record.closed),
      needsDecision: false,
      updatedAt: record?.lastActivityLabel || '未知',
      liveFound: Boolean(record),
      matchMode,
      matchLabel,
      correlationId,
      canLocateExecution: Boolean(cId),
      executionLocateType: cId ? 'bot_chat' : 'none',
      isExplicit: matchMode === 'explicit_link'
    };
  }

  function buildCandidateExecutionsForTask(item, excludeTargetId = null) {
    const candidates = [];
    const seen = new Set();

    // 1. 标题近似的 Bot Items / Workers（只作候选，绝不自动关联！）
    for (const ag of enrichedAgents) {
      if (ag.id === excludeTargetId) continue;
      const sc = Math.max(
        textSimilarity(item.title, ag.title),
        textSimilarity(item.title, ag.latestEvidence || '') * 0.72,
        ...(item.formerTitles || []).map((f) => textSimilarity(f, ag.title))
      );
      if (sc >= 0.34) {
        candidates.push({
          targetKind: 'bot_item',
          targetId: ag.id,
          itemNumber: ag.itemNumber,
          dispatchId: ag.dispatchId || null,
          chatId: ag.chatId || null,
          worktreeId: ag.worktreeId || null,
          node: ag.node,
          botName: ag.botName,
          title: ag.title,
          locationLabel: `${ag.nodeLabel}${ag.itemNumber ? ` · Item #${ag.itemNumber}` : ''}`,
          status: ag.status,
          statusLabel: ag.statusLabel,
          updatedAt: ag.updatedAt,
          score: Number(sc.toFixed(2)),
          matchBasis: '标题近似候选（未自动关联）',
          isCandidateOnly: true
        });
        seen.add(`bot_item:${ag.id}`);
      }
    }

    // 2. 已有标题近似的工作区会话/非 Home Bot 会话
    for (const rs of item.relatedSessions || []) {
      const key = `${rs.sessionKind}:${rs.id}`;
      if (rs.id === excludeTargetId || seen.has(key)) continue;
      candidates.push({
        targetKind: rs.sessionKind,
        targetId: rs.id,
        chatId: rs.sessionKind === 'bot_chat' ? rs.id : null,
        worktreeId: rs.worktreeId || null,
        node: rs.node || 'mac',
        botName: rs.botName || 'mac 助手',
        title: rs.title,
        locationLabel: rs.locationLabel,
        status: rs.state || 'done',
        statusLabel: rs.state === 'working' ? '运行中' : rs.state === 'done' ? '已结束' : rs.state || '历史会话',
        updatedAt: rs.updatedAt,
        score: rs.score || 0.5,
        matchBasis: `${rs.matchBasis || '标题近似'}（未自动关联）`,
        isCandidateOnly: true
      });
      seen.add(key);
    }

    candidates.sort((a, b) => b.score - a.score);
    return candidates.slice(0, 3);
  }

  function attachDispatchSummary(item) {
    const matchedDispatches = (dispatchLedger || [])
      .filter((d) => matchesTaskIdentity(item, d))
      .map((d) => {
        // 超过 30 秒仍停留在 pending（如进程异常退出或网络超时中断）=> 明确升级为 unknown_receipt，绝不当作未派发！
        const sentMs = Date.parse(d.sentAt || 0);
        const effectiveStatus =
          d.status === 'pending' && sentMs > 0 && nowMs - sentMs > PENDING_TIMEOUT_MS
            ? 'unknown_receipt'
            : d.status;
        return {
          ...d,
          effectiveStatus,
          sentDateShanghai: d.sentDateShanghai || (d.sentAt ? toShanghaiDate(d.sentAt) : null),
          sentTimeShanghai: d.sentTimeShanghai || (d.sentAt ? toShanghaiDateTime(d.sentAt) : null),
          sentLabel: formatBeijingSendLabel(d.sentAt)
        };
      })
      .sort((a, b) => Date.parse(b.sentAt || 0) - Date.parse(a.sentAt || 0));

    const todayDispatches = matchedDispatches.filter((d) => d.sentDateShanghai === todayYmd);
    const deliveredDispatches = matchedDispatches.filter((d) => d.effectiveStatus === 'delivered');
    const todayDelivered = todayDispatches.filter((d) => d.effectiveStatus === 'delivered');
    const latestUnknownOrPending = matchedDispatches.find(
      (d) => d.effectiveStatus === 'unknown_receipt' || d.effectiveStatus === 'pending'
    ) || null;
    const latestDelivered = deliveredDispatches[0] || null;
    const latestDispatch = matchedDispatches[0] || null;

    // 1. 分别查持久化显式关联与精确发送关联号（bd_xxxxxxxx）自动命中：
    //    若派发在旧手动关联之后发生且精确关联号命中了真实 Orca Item/执行，优先展示新关联号链路（避免旧手动关联遮蔽新 Item）；
    //    若用户在最新派发之后显式覆盖绑定，则尊重用户更新后的显式关联。
    const matchedExplicit = (explicitLinks || []).find((l) => matchesTaskIdentity(item, l)) || null;
    let corrHit = null;
    let corrDispatch = null;
    for (const d of matchedDispatches) {
      if (!d.correlationId) continue;
      const hit = execByCorrId.get(String(d.correlationId).toLowerCase());
      if (hit) {
        corrHit = hit;
        corrDispatch = d;
        break;
      }
    }

    let linkedExecution = null;
    const explicitAtMs = Date.parse(matchedExplicit?.linkedAt || 0) || 0;
    const corrSentMs = Date.parse(corrDispatch?.sentAt || 0) || 0;
    const preferCorrOverExplicit = Boolean(corrHit && (!matchedExplicit || corrSentMs > explicitAtMs));

    if (preferCorrOverExplicit) {
      linkedExecution = buildExecutionPayload(corrHit.targetKind, corrHit.record, {
        matchMode: 'correlation_id',
        matchLabel: `关联号 ${corrDispatch.correlationId} 精确命中`,
        correlationId: corrDispatch.correlationId
      });
    } else if (matchedExplicit) {
      let liveRec = null;
      if (matchedExplicit.targetKind === 'bot_item') {
        liveRec =
          agentById.get(matchedExplicit.targetId) ||
          enrichedAgents.find((a) => matchedExplicit.itemNumber && a.itemNumber === matchedExplicit.itemNumber) ||
          null;
      } else if (matchedExplicit.targetKind === 'worktree_chat') {
        liveRec = worktreeSessById.get(matchedExplicit.targetId) || null;
      } else if (matchedExplicit.targetKind === 'bot_chat') {
        liveRec = botChatById.get(matchedExplicit.targetId) || null;
      }
      linkedExecution = buildExecutionPayload(matchedExplicit.targetKind, liveRec, {
        matchMode: 'explicit_link',
        matchLabel: '已手动关联',
        correlationId: latestDelivered?.correlationId || latestDispatch?.correlationId || null,
        explicitLink: matchedExplicit
      });
    }

    const candidateExecutions = buildCandidateExecutionsForTask(item, linkedExecution?.targetId || null);

    // 严格区分执行阶段、交付、正式验收与底层业务待办完成，绝不把缺记录当成「失败」或「肯定未派发」！
    const hasUnknownReceipt = Boolean(
      latestUnknownOrPending &&
        (!latestDelivered || Date.parse(latestUnknownOrPending.sentAt || 0) >= Date.parse(latestDelivered.sentAt || 0))
    );
    const sentToday =
      todayDelivered.length > 0
        ? true
        : hasUnknownReceipt && latestUnknownOrPending?.sentDateShanghai === todayYmd
          ? 'unknown'
          : false;

    const executionPhase =
      linkedExecution && linkedExecution.liveFound ? classifyExecutionPhase(linkedExecution) : null;

    let state;
    let stateLabel;
    if (item.done) {
      state = 'todo_completed';
      stateLabel = '业务任务已完成';
    } else if (hasUnknownReceipt) {
      state = 'unknown_receipt';
      stateLabel = '送达未知·待核对';
    } else if (linkedExecution && linkedExecution.liveFound) {
      state = executionPhase;
      if (state === 'linked_running') stateLabel = '已关联执行·运行中';
      else if (state === 'linked_blocked') stateLabel = '已关联执行·阻塞/待决策';
      else if (state === 'linked_ended_no_receipt') stateLabel = '执行结束无回执（先查成品与会话）';
      else if (state === 'linked_accepted') stateLabel = '已验收（正式证据·业务待办未完）';
      else if (state === 'linked_delivered') stateLabel = '已交付（待验收·业务待办未完）';
      else if (linkedExecution?.delivery?.receiptCoverage === 'inbox_unreadable') {
        stateLabel = '执行结束（回执未知·inbox 不可读）';
      } else if (linkedExecution?.delivery?.receiptCoverage === 'coverage_unverified') {
        stateLabel = '执行结束（回执未知·覆盖无法证实）';
      } else if (linkedExecution?.delivery?.receiptCoverage === 'history_outside_window') {
        stateLabel = '执行结束（回执未知·早于可读窗口）';
      } else stateLabel = '已关联执行·执行结束（回执未知·待办未完）';
    } else if (linkedExecution && !linkedExecution.liveFound) {
      state = orcaReadable ? 'linked_finished' : 'unknown_receipt';
      stateLabel = orcaReadable ? '已关联执行·已归档（待办未完）' : '已关联执行·Orca 离线未知';
    } else if (latestDelivered) {
      state = 'delivered_to_bot';
      stateLabel = todayDelivered.length > 0 ? '今日已发送主 Bot·未关联执行' : '历史已发送主 Bot·未关联执行';
    } else if (!orcaReadable || candidateExecutions.length > 0) {
      state = 'unknown_history';
      stateLabel = !orcaReadable ? '无本机回执·Orca 离线未知' : '无本机回执·有近似候选（未关联）';
    } else {
      state = 'no_local_record';
      stateLabel = '本机无派发记录';
    }

    let recommendedPrimaryAction = 'send_to_bot';
    if (state === 'linked_running' || state === 'linked_blocked' || state === 'linked_ended_no_receipt') {
      recommendedPrimaryAction = 'locate_execution';
    } else if (state === 'unknown_receipt' || (state === 'delivered_to_bot' && todayDelivered.length > 0)) {
      recommendedPrimaryAction = 'check_home';
    }

    const reusableCorrelationId =
      linkedExecution?.correlationId ||
      latestDelivered?.correlationId ||
      latestDispatch?.correlationId ||
      null;

    item.dispatchSummary = {
      sourceKey: item.sourceKey,
      state,
      stateLabel,
      executionPhase,
      reusableCorrelationId,
      sentToday,
      todaySentCount: todayDelivered.length,
      totalDeliveredCount: deliveredDispatches.length,
      latestSentAt: latestDispatch?.sentAt || null,
      latestSentLabel: latestDispatch?.sentLabel || null,
      latestDeliveredLabel: latestDelivered?.sentLabel || null,
      latestDispatch: latestDispatch
        ? {
            dispatchId: latestDispatch.dispatchId,
            correlationId: latestDispatch.correlationId || null,
            status: latestDispatch.effectiveStatus,
            sentAt: latestDispatch.sentAt,
            updatedAt: latestDispatch.updatedAt || latestDispatch.sentAt,
            sentDateShanghai: latestDispatch.sentDateShanghai,
            sentTimeShanghai: latestDispatch.sentTimeShanghai,
            sentLabel: latestDispatch.sentLabel,
            requestId: latestDispatch.receipt?.requestId || null,
            retryRequestId: latestDispatch.effectiveStatus === 'delivered' ? null : latestDispatch.retryRequestId || null,
            turnId: latestDispatch.receipt?.turnId || null,
            chatId: latestDispatch.receipt?.chatId || latestDispatch.readback?.chatId || null,
            botId: latestDispatch.readback?.botId || latestDispatch.targetBotId || null,
            botName: latestDispatch.receipt?.botName || latestDispatch.readback?.botName || 'mac 助手',
            readback: latestDispatch.readback || null,
            error: latestDispatch.error || null,
            recoveredFromOps: Boolean(latestDispatch.recoveredFromOps)
          }
        : null,
      hasUnknownReceipt,
      orcaReadable,
      linkedExecution,
      candidateExecutions,
      recommendedPrimaryAction,
      requiresResendConfirm:
        state === 'linked_running' ||
        state === 'linked_blocked' ||
        state === 'linked_ended_no_receipt' ||
        state === 'unknown_receipt' ||
        todayDelivered.length > 0
    };
  }

  for (const t of tasks) attachDispatchSummary(t);
  for (const e of enrichedExploreItems) attachDispatchSummary(e);

  const bucketRank = { overdue: 0, today: 1, week: 2, later: 3, none: 4 };
  openTasks.sort((a, b) => {
    const ba = bucketRank[a.dueBucket] ?? 4;
    const bb = bucketRank[b.dueBucket] ?? 4;
    if (ba !== bb) return ba - bb;
    if (a.isHeld !== b.isHeld) return a.isHeld ? 1 : -1;
    const ac = a.conflicts.filter((c) => !c.ignored).length;
    const bc = b.conflicts.filter((c) => !c.ignored).length;
    if (ac !== bc) return bc - ac;
    if (a.dueDate && b.dueDate && a.dueDate !== b.dueDate) return a.dueDate.localeCompare(b.dueDate);
    return (b.updatedAtMs || 0) - (a.updatedAtMs || 0);
  });

  const doneTodayTasks = tasks
    .filter((t) => t.completedToday)
    .sort((a, b) => (b.updatedAtMs || 0) - (a.updatedAtMs || 0));

  const recentDoneTasks = tasks
    .filter((t) => t.done && !t.completedToday)
    .sort((a, b) => (b.doneDate || '').localeCompare(a.doneDate || '') || (b.updatedAtMs || 0) - (a.updatedAtMs || 0))
    .slice(0, 30);

  const obsidianOnlyOpenTasks = remindersAvailable ? openTasks.filter((t) => !t.linkedReminder) : [];

  const decisionItems = [];
  for (const t of openTasks) {
    const activeConfs = t.conflicts.filter((c) => !c.ignored);
    if (t.waitingDecision || t.ownerType === 'unassigned' || activeConfs.some((c) => c.severity === 'danger')) {
      const reasons = [];
      if (t.waitingDecision) reasons.push(...(t.decisionReasons.length ? t.decisionReasons : ['任务页标注待确认/待定夺']));
      if (t.ownerType === 'unassigned') reasons.push('当前处理人待指派');
      if (activeConfs.length) reasons.push(...activeConfs.map((c) => c.summary));
      decisionItems.push({ kind: 'obsidian_task', refId: t.id, title: t.title, project: t.project, reasons });
    }
  }
  for (const ag of enrichedAgents) {
    if (ag.needsDecision) {
      decisionItems.push({
        kind: 'agent_item',
        refId: ag.id,
        title: ag.title,
        project: ag.nodeLabel,
        reasons: [ag.question || 'Orca 智能体标记为 Needs you，等待拍板']
      });
    }
  }

  const metrics = {
    todayYmd,
    openTotal: openTasks.length,
    meCount: openTasks.filter((t) => t.ownerType === 'me').length,
    followCount: openTasks.filter((t) => t.ownerType === 'follow').length,
    unassignedCount: openTasks.filter((t) => t.ownerType === 'unassigned').length,
    overdueCount: openTasks.filter((t) => t.dueBucket === 'overdue').length,
    todayCount: openTasks.filter((t) => t.dueBucket === 'today').length,
    weekCount: openTasks.filter((t) => t.dueBucket === 'week').length,
    laterCount: openTasks.filter((t) => t.dueBucket === 'later').length,
    noDueCount: openTasks.filter((t) => t.dueBucket === 'none').length,
    blockedCount: openTasks.filter((t) => t.blocked).length,
    heldCount: openTasks.filter((t) => t.isHeld).length,
    exploreCount: (exploreItems || []).length,
    decisionCount: decisionItems.length,
    doneTodayCount: doneTodayTasks.length,
    doneTodayAgentCount: enrichedAgents.filter((a) => a.completedToday).length,
    recentDoneCount: recentDoneTasks.length,
    dedupCount: remindersAvailable ? openTasks.filter((t) => Boolean(t.linkedReminder)).length : null,
    conflictCount: remindersAvailable ? conflicts.length : null,
    recommendedConflictCount: remindersAvailable ? conflicts.filter((c) => Boolean(c.recommendedAction)).length : null,
    ignoredConflictCount: remindersAvailable ? ignoredConflicts.length + ignoredMacOnlyReminders.length : null,
    macOnlyCount: remindersAvailable ? macOnlyReminders.length : null,
    obsidianOnlyCount: remindersAvailable ? obsidianOnlyOpenTasks.length : null,
    agentTotalCount: enrichedAgents.length,
    agentActiveCount: enrichedAgents.filter((a) => a.isActive).length,
    agentLinkedTaskCount: enrichedAgents.filter((a) => Boolean(a.linkedTaskId)).length,
    ignoredDoneReminderCount: ignoredDoneReminders.length
  };

  return {
    metrics,
    projects: [...new Set(tasks.map((t) => t.project))],
    allTasksById: Object.fromEntries(tasks.map((t) => [t.id, t])),
    openTasks,
    doneTodayTasks,
    recentDoneTasks,
    exploreItems: enrichedExploreItems,
    agentRecords: enrichedAgents,
    workspaces: workspaces || [],
    conflicts,
    ignoredConflicts,
    macOnlyReminders,
    ignoredMacOnlyReminders,
    obsidianOnlyIds: obsidianOnlyOpenTasks.map((t) => t.id),
    decisionItems
  };
}
