import { PROJECT_TO_FILE, REMINDERS_LIST_NAME, TASKS_DIR } from '../config.mjs';
import {
  applyObsidianFieldPatch,
  importMacReminderToObsidian,
  readTaskBlock,
  resolveAllowedTaskFile,
  undoImportedObsidianTask,
  undoObsidianFieldPatch
} from './obsidian-writer.mjs';
import {
  buildNormalizedReminderTitle,
  executeReminderWrite,
  updateReminderBodyOwner
} from './reminders-writer.mjs';
import { createTaskStatusService } from './task-status-service.mjs';
import { reminderSnapshotHash } from '../sources/reconcile.mjs';

const ALLOWED_ACTIONS = new Set([
  'apply_obsidian',
  'apply_mac',
  'import_mac_to_obsidian',
  'create_mac_from_obsidian'
]);

const DISABLED_PROGRESS_ACTION_TYPES = new Set([
  'task_progress_update',
  'task_progress_readback_conflict',
  'task_progress_rollback_restored',
  'task_progress_rollback_skipped',
  'task_progress_rollback_failed'
]);

export function isDisabledProgressActionType(actionType) {
  const t = String(actionType || '').trim();
  return DISABLED_PROGRESS_ACTION_TYPES.has(t) || t.startsWith('task_progress_');
}

export function sanitizeHistoryOpForPublic(op) {
  if (!op || !isDisabledProgressActionType(op.actionType)) return op;
  return {
    ...op,
    canUndo: false,
    progressUndoDisabled: true
  };
}

function findConflictOrUnique(snapshot, id) {
  const allConfs = [...(snapshot.conflicts || []), ...(snapshot.ignoredConflicts || [])];
  const conf = allConfs.find((c) => c.id === id);
  if (conf) return { kind: 'conflict', item: conf };
  const allMacOnly = [...(snapshot.macOnlyReminders || []), ...(snapshot.ignoredMacOnlyReminders || [])];
  const macOnly = allMacOnly.find((r) => r.id === id);
  if (macOnly) return { kind: 'mac_only', item: macOnly };
  const task = snapshot.allTasksById?.[id];
  if (task) return { kind: 'obsidian_only', item: task };
  return null;
}

export function createConflictService({
  aggregator,
  store,
  tasksDir = TASKS_DIR,
  remindersListName = REMINDERS_LIST_NAME,
  reminderWriteFn = executeReminderWrite,
  taskStatusService = null,
  controlledUpdateService = null
} = {}) {
  const statusService =
    taskStatusService ||
    createTaskStatusService({
      aggregator,
      store,
      tasksDir,
      remindersListName,
      reminderWriteFn
    });
  function buildPlanItem(snapshot, req) {
    const action = String(req?.action || '');
    if (!ALLOWED_ACTIONS.has(action)) {
      throw Object.assign(new Error(`不支持的写入动作：${action}`), { statusCode: 400 });
    }
    const found = findConflictOrUnique(snapshot, String(req?.id || ''));
    if (!found) {
      throw Object.assign(new Error(`未找到目标冲突或独有项：${req?.id}`), { statusCode: 404 });
    }

    if (action === 'apply_obsidian' || action === 'apply_mac') {
      if (found.kind !== 'conflict') {
        throw Object.assign(new Error('目标不是可同步的双端冲突项'), { statusCode: 400 });
      }
      const c = found.item;
      if (!c.uniqueMatch || !c.availableActions.includes(action)) {
        throw Object.assign(new Error(`冲突「${c.title}」不支持操作 ${action}（非唯一匹配或受规则限制）`), {
          statusCode: 400
        });
      }
      const task = snapshot.allTasksById?.[c.taskId];
      if (!task) throw Object.assign(new Error('未找到关联 Obsidian 任务'), { statusCode: 404 });

      const proposal = action === 'apply_obsidian' ? c.proposedObsidianToMac : c.proposedMacToObsidian;
      if (!proposal) throw Object.assign(new Error('该方向缺少变更方案'), { statusCode: 400 });

      return {
        id: c.id,
        action,
        conflict: c,
        task,
        targetSide: proposal.targetSide,
        targetDesc:
          proposal.targetSide === 'reminders'
            ? `Mac 提醒「${remindersListName}」(${c.reminderId})`
            : `Obsidian 任务页 ${task.file}:${task.lineNumber}`,
        fieldLabel: proposal.field,
        title: c.title,
        project: c.project,
        beforeText: proposal.before,
        afterText: proposal.after,
        expectedFingerprint: req.expectedFingerprint || c.fingerprint,
        nonTouchedNote:
          proposal.targetSide === 'reminders'
            ? '仅修改上述单个字段，不删除提醒，不改动闹钟与其他备注。'
            : '仅原位修改目标行或处理人行，其余正文与历史记录保持不变。'
      };
    }

    if (action === 'import_mac_to_obsidian') {
      if (found.kind !== 'mac_only') {
        throw Object.assign(new Error('目标不是仅 Mac 提醒独有项'), { statusCode: 400 });
      }
      const r = found.item;
      const targetProject = String(req.targetProject || '').trim();
      const targetFile = PROJECT_TO_FILE[targetProject];
      if (!targetFile) {
        throw Object.assign(new Error('导入前必须明确选择有效的目标项目'), { statusCode: 400 });
      }
      return {
        id: r.id,
        action,
        macOnly: r,
        targetSide: 'obsidian',
        targetProject,
        targetFile,
        targetDesc: `Obsidian 任务页 ${targetFile}（## 待办 末尾）`,
        fieldLabel: '新增待办导入',
        title: r.title,
        project: targetProject,
        beforeText: 'Obsidian 中无此条目',
        afterText: `- [ ] ${r.title}${r.dueDate ? ` 📅 ${r.dueDate}` : ''}（处理人：${r.ownerDisplay}）`,
        expectedFingerprint: req.expectedFingerprint || r.fingerprint,
        nonTouchedNote: '仅追加一条新待办到目标项目 ## 待办 末尾，不改动任何已有任务或探索区。'
      };
    }

    if (action === 'create_mac_from_obsidian') {
      if (found.kind !== 'obsidian_only') {
        throw Object.assign(new Error('目标不是仅 Obsidian 独有未完成项'), { statusCode: 400 });
      }
      const t = found.item;
      if (t.done) throw Object.assign(new Error('已完成任务不支持补建提醒'), { statusCode: 400 });
      const title = buildNormalizedReminderTitle(t.project, t.title);
      return {
        id: t.id,
        action,
        task: t,
        targetSide: 'reminders',
        targetDesc: `Mac 提醒「${remindersListName}」新增条目`,
        fieldLabel: '补建 Mac 提醒',
        title: t.title,
        project: t.project,
        beforeText: 'Mac 提醒中无对应条目',
        afterText: `${title}${t.dueDate ? `（截止 ${t.dueDate}）` : ''}`,
        expectedFingerprint: req.expectedFingerprint || null,
        nonTouchedNote: '仅在指定清单新增一条提醒，不设闹钟，写前检查标题防重。'
      };
    }

    throw Object.assign(new Error('未知操作'), { statusCode: 400 });
  }

  async function fetchFreshTaskSnapshot() {
    if (typeof aggregator.refreshTaskSources === 'function') {
      return aggregator.refreshTaskSources();
    }
    return aggregator.getSnapshot({ force: true });
  }

  /**
   * 仅生成变更预览（绝不写入！仅重读 Obsidian + Mac 提醒双端，避免被远程 Mini 拖慢）
   */
  async function preview(requests) {
    const started = Date.now();
    if (!Array.isArray(requests) || requests.length === 0) {
      throw Object.assign(new Error('请至少选择一条冲突或独有项'), { statusCode: 400 });
    }
    if (requests.length > 20) {
      throw Object.assign(new Error('单次批量最多预览 20 项'), { statusCode: 400 });
    }
    const snapshot = await fetchFreshTaskSnapshot();
    const items = requests.map((req) => {
      const p = buildPlanItem(snapshot, req);
      return {
        id: p.id,
        action: p.action,
        title: p.title,
        project: p.project,
        targetSide: p.targetSide,
        targetDesc: p.targetDesc,
        fieldLabel: p.fieldLabel,
        beforeText: p.beforeText,
        afterText: p.afterText,
        expectedFingerprint: p.expectedFingerprint,
        targetProject: p.targetProject || null,
        nonTouchedNote: p.nonTouchedNote
      };
    });
    return { ok: true, previewOnly: true, count: items.length, previewMs: Date.now() - started, items };
  }

  /**
   * 仅在用户明确二次确认后执行：逐条写前重读验证快照，逐端回读，写入本地操作记录，部分失败可恢复。
   */
  async function apply(requests, { confirmed = false } = {}) {
    const totalStart = Date.now();
    if (confirmed !== true) {
      throw Object.assign(new Error('必须明确确认预览后才能应用写入'), { statusCode: 400 });
    }
    if (!Array.isArray(requests) || requests.length === 0) {
      throw Object.assign(new Error('缺少待应用项'), { statusCode: 400 });
    }
    if (requests.length > 20) {
      throw Object.assign(new Error('单次批量最多应用 20 项'), { statusCode: 400 });
    }

    // 写前强制重读最新双端快照（仅刷 Obsidian + Mac 提醒，防并发漂移且无需等待远程 Mini！）
    const precheckStart = Date.now();
    const fresh = await fetchFreshTaskSnapshot();
    const precheckMs = Date.now() - precheckStart;
    const results = [];

    for (const req of requests) {
      const itemStart = Date.now();
      try {
        const plan = buildPlanItem(fresh, req);

        // 严格核对期望差异指纹（两端在预览后有任何改动即阻断！）
        const currentFp = plan.conflict?.fingerprint || plan.macOnly?.fingerprint || null;
        if (req.expectedFingerprint && currentFp && req.expectedFingerprint !== currentFp) {
          throw Object.assign(new Error('源数据在预览后已变化，已阻断本次写入，请刷新重新确认'), {
            statusCode: 409,
            code: 'SNAPSHOT_MISMATCH'
          });
        }

        if (plan.action === 'apply_obsidian') {
          const c = plan.conflict;
          const t = plan.task;
          const curRem = t.linkedReminder;
          if (!curRem || curRem.id !== c.reminderId) {
            throw Object.assign(new Error('Mac 提醒关联已失效，已阻断写入'), { statusCode: 409, code: 'SNAPSHOT_MISMATCH' });
          }

          const remPatch = {
            listName: remindersListName,
            op: 'update',
            id: curRem.id,
            expectedName: curRem.name
          };
          if (c.type === 'completion_mismatch') {
            remPatch.setCompleted = Boolean(t.done);
          } else if (c.type === 'due_date_mismatch') {
            if (t.dueDate) remPatch.setDueDate = t.dueDate;
            else remPatch.clearDueDate = true;
          } else if (c.type === 'owner_mismatch') {
            remPatch.setBody = updateReminderBodyOwner(curRem.body, t.owners.join('、'));
          } else if (c.type === 'title_abnormal') {
            remPatch.setName = buildNormalizedReminderTitle(t.project, t.title);
          }

          const writeRes = await reminderWriteFn(remPatch, { allowedListName: remindersListName });
          const writeAndReadbackMs = Date.now() - itemStart;
          const opEntry = store.recordOperation({
            actionType: 'apply_obsidian',
            conflictType: c.type,
            fieldLabel: plan.fieldLabel,
            title: plan.title,
            project: plan.project,
            targetSide: 'reminders',
            targetIds: { taskId: t.id, file: t.file, lineNumber: t.lineNumber, reminderId: curRem.id },
            beforeText: plan.beforeText,
            afterText: plan.afterText,
            before: { reminder: writeRes.before },
            after: { reminder: writeRes.after, reminderHash: reminderSnapshotHash(writeRes.after) },
            perSideResult: { obsidian: 'source_unchanged', reminders: 'updated_and_verified' },
            status: 'succeeded',
            canUndo: true,
            undone: false
          });
          results.push({
            id: plan.id,
            action: plan.action,
            ok: true,
            opId: opEntry.opId,
            canUndo: true,
            title: plan.title,
            project: plan.project,
            fieldLabel: plan.fieldLabel,
            beforeText: plan.beforeText,
            afterText: plan.afterText,
            writeAndReadbackMs,
            message: '已同步到 Mac 提醒并回读确认'
          });
        } else if (plan.action === 'apply_mac') {
          const c = plan.conflict;
          const t = plan.task;
          const curRem = t.linkedReminder;
          if (!curRem || curRem.id !== c.reminderId) {
            throw Object.assign(new Error('Mac 提醒关联已失效，已阻断写入'), { statusCode: 409, code: 'SNAPSHOT_MISMATCH' });
          }

          const filePath = resolveAllowedTaskFile(t.file, tasksDir);
          const curBlock = readTaskBlock(filePath, { lineNumber: t.lineNumber, title: t.title });

          const obsPatch = {};
          if (c.type === 'completion_mismatch') {
            obsPatch.setDone = Boolean(curRem.completed);
            obsPatch.doneDate = curRem.completedDate || undefined;
          } else if (c.type === 'due_date_mismatch') {
            obsPatch.setDueDate = curRem.dueDate || null;
          } else if (c.type === 'owner_mismatch') {
            obsPatch.setOwner = curRem.owners.join('、');
          }

          const writeRes = applyObsidianFieldPatch({
            tasksDir,
            file: t.file,
            lineNumber: t.lineNumber,
            title: t.title,
            expectedBlockHash: curBlock.blockHash,
            patch: obsPatch
          });
          const writeAndReadbackMs = Date.now() - itemStart;

          const opEntry = store.recordOperation({
            actionType: 'apply_mac',
            conflictType: c.type,
            fieldLabel: plan.fieldLabel,
            title: plan.title,
            project: plan.project,
            targetSide: 'obsidian',
            targetIds: { taskId: t.id, file: t.file, lineNumber: t.lineNumber, reminderId: curRem.id },
            beforeText: plan.beforeText,
            afterText: plan.afterText,
            before: { obsidian: writeRes.before },
            after: { obsidian: writeRes.after },
            perSideResult: { obsidian: 'updated_and_verified', reminders: 'source_unchanged' },
            status: 'succeeded',
            canUndo: true,
            undone: false
          });
          results.push({
            id: plan.id,
            action: plan.action,
            ok: true,
            opId: opEntry.opId,
            canUndo: true,
            title: plan.title,
            project: plan.project,
            fieldLabel: plan.fieldLabel,
            beforeText: plan.beforeText,
            afterText: plan.afterText,
            writeAndReadbackMs,
            message: '已同步到 Obsidian 任务页并回读确认'
          });
        } else if (plan.action === 'import_mac_to_obsidian') {
          const r = plan.macOnly;
          const writeRes = importMacReminderToObsidian({
            tasksDir,
            file: plan.targetFile,
            title: r.title,
            dueDate: r.dueDate,
            owner: r.owners?.length ? r.owners.join('、') : null,
            sourceReminderName: r.fullName,
            note: r.body
          });
          const writeAndReadbackMs = Date.now() - itemStart;

          const opEntry = store.recordOperation({
            actionType: 'import_mac_to_obsidian',
            conflictType: 'mac_only',
            fieldLabel: '导入 Obsidian',
            title: plan.title,
            project: plan.targetProject,
            targetSide: 'obsidian',
            targetIds: { file: writeRes.file, lineNumber: writeRes.lineNumber, reminderId: r.reminderId },
            beforeText: plan.beforeText,
            afterText: plan.afterText,
            before: { obsidian: null },
            after: { obsidian: writeRes },
            perSideResult: { obsidian: 'imported_and_verified', reminders: 'source_unchanged' },
            status: 'succeeded',
            canUndo: true,
            undone: false
          });
          results.push({
            id: plan.id,
            action: plan.action,
            ok: true,
            opId: opEntry.opId,
            canUndo: true,
            title: plan.title,
            project: plan.targetProject,
            fieldLabel: '导入 Obsidian',
            beforeText: plan.beforeText,
            afterText: plan.afterText,
            writeAndReadbackMs,
            message: `已导入 ${plan.targetFile}:${writeRes.lineNumber} 并回读确认`
          });
        } else if (plan.action === 'create_mac_from_obsidian') {
          const t = plan.task;
          const title = buildNormalizedReminderTitle(t.project, t.title);
          const body = `处理人：${t.owners?.length ? t.owners.join('、') : '待确认'}。`;
          const writeRes = await reminderWriteFn(
            {
              listName: remindersListName,
              op: 'create',
              setName: title,
              setBody: body,
              setDueDate: t.dueDate || undefined
            },
            { allowedListName: remindersListName }
          );
          const writeAndReadbackMs = Date.now() - itemStart;
          const opEntry = store.recordOperation({
            actionType: 'create_mac_from_obsidian',
            conflictType: 'obsidian_only',
            fieldLabel: '补建 Mac 提醒',
            title: plan.title,
            project: plan.project,
            targetSide: 'reminders',
            targetIds: { taskId: t.id, file: t.file, lineNumber: t.lineNumber, reminderId: writeRes.after.id },
            beforeText: plan.beforeText,
            afterText: plan.afterText,
            before: { reminder: null },
            after: { reminder: writeRes.after, reminderHash: reminderSnapshotHash(writeRes.after) },
            perSideResult: { obsidian: 'source_unchanged', reminders: 'created_and_verified' },
            status: 'succeeded',
            canUndo: false, // 绝不自动删除提醒，因此新建提醒不提供自动删除型撤销
            undone: false
          });
          results.push({
            id: plan.id,
            action: plan.action,
            ok: true,
            opId: opEntry.opId,
            canUndo: false,
            title: plan.title,
            project: plan.project,
            fieldLabel: '补建 Mac 提醒',
            beforeText: plan.beforeText,
            afterText: plan.afterText,
            writeAndReadbackMs,
            message: '已在 Mac 提醒补建并回读确认'
          });
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const code = err?.code || 'APPLY_FAILED';
        store.recordOperation({
          actionType: String(req?.action || 'unknown'),
          title: String(req?.id || ''),
          status: 'failed',
          error: msg,
          code,
          canUndo: false,
          undone: false
        });
        results.push({
          id: req?.id,
          action: req?.action,
          ok: false,
          statusCode: err?.statusCode || 500,
          code,
          writeAndReadbackMs: Date.now() - itemStart,
          error: msg
        });
      }
    }

    const okCount = results.filter((r) => r.ok).length;
    const failCount = results.length - okCount;
    return {
      ok: failCount === 0,
      partialFailed: okCount > 0 && failCount > 0,
      appliedCount: okCount,
      failedCount: failCount,
      timing: {
        precheckMs,
        totalApplyMs: Date.now() - totalStart
      },
      results
    };
  }

  /**
   * 暂时忽略（按当前差异指纹保存；一旦任一端值变化，自动重新提示）
   */
  async function ignore(id) {
    const snapshot = await aggregator.getSnapshot({ force: false });
    const found = findConflictOrUnique(snapshot, String(id || ''));
    if (!found || (found.kind !== 'conflict' && found.kind !== 'mac_only')) {
      throw Object.assign(new Error('未找到可忽略的冲突或独有项'), { statusCode: 404 });
    }
    const item = found.item;
    const saved = store.setIgnored(item.id, {
      fingerprint: item.fingerprint,
      title: item.title,
      summary: item.summary || item.reason || ''
    });
    return { ok: true, ignored: saved, message: '已暂时忽略（任一端数值变化时将自动重新提示）' };
  }

  async function unignore(id) {
    store.removeIgnored(String(id || ''));
    return { ok: true, message: '已恢复提示该项' };
  }

  /**
   * 安全撤销：写前重读当前目标值并校验与操作后快照一致，防覆盖外部新改动！
   */
  async function undo(opId) {
    const op = store.getOperation(String(opId || ''));
    if (!op) throw Object.assign(new Error('未找到对应操作记录'), { statusCode: 404 });
    if (isDisabledProgressActionType(op.actionType)) {
      throw Object.assign(
        new Error(
          '历史进展类操作的自动撤销/恢复已安全停用（避免 POSIX rename 并发覆盖）；原历史记录已保留，如需调整请在 Obsidian 原任务页核对编辑。'
        ),
        { statusCode: 503, code: 'PROGRESS_UNDO_DISABLED', disabled: true }
      );
    }
    if (op.undone) throw Object.assign(new Error('该记录已撤销，无需重复执行'), { statusCode: 409 });
    if (!op.canUndo) throw Object.assign(new Error('该操作不支持自动撤销（避免触发删除风险）'), { statusCode: 400 });

    if (op.actionType === 'apply_obsidian') {
      const beforeRem = op.before?.reminder;
      const afterRem = op.after?.reminder;
      if (!beforeRem || !afterRem) throw Object.assign(new Error('缺少撤销前后快照'), { statusCode: 400 });

      // 写前重读 Mac 提醒当前状态，核对未被外部修改！
      const fresh = await fetchFreshTaskSnapshot();
      const liveRem = fresh._jumpWhitelist?.remindersRaw?.get(afterRem.id);
      if (!liveRem) {
        throw Object.assign(new Error('目标 Mac 提醒已不存在，无法安全撤销'), { statusCode: 404 });
      }
      if (reminderSnapshotHash(liveRem) !== op.after.reminderHash) {
        throw Object.assign(new Error('Mac 提醒在操作后已被外部修改，已阻止撤销以防覆盖新内容'), {
          statusCode: 409,
          code: 'UNDO_EXTERNAL_MODIFIED'
        });
      }

      const restorePatch = {
        listName: remindersListName,
        op: 'update',
        id: beforeRem.id,
        expectedName: liveRem.name,
        setName: beforeRem.name,
        setCompleted: Boolean(beforeRem.completed),
        setBody: beforeRem.body
      };
      if (beforeRem.dueDate) restorePatch.setDueDate = beforeRem.dueDate;
      else restorePatch.clearDueDate = true;

      const writeRes = await reminderWriteFn(restorePatch, { allowedListName: remindersListName });
      const undoOp = store.recordOperation({
        actionType: 'undo',
        undoesOpId: op.opId,
        fieldLabel: `撤销·${op.fieldLabel}`,
        title: op.title,
        project: op.project,
        targetSide: 'reminders',
        beforeText: op.afterText,
        afterText: op.beforeText,
        perSideResult: { reminders: 'restored_and_verified' },
        after: { reminder: writeRes.after },
        status: 'succeeded',
        canUndo: false,
        undone: false
      });
      store.updateOperation(op.opId, { undone: true, undoneByOpId: undoOp.opId, canUndo: false });
      return { ok: true, undoOpId: undoOp.opId, message: '已安全撤销 Mac 提醒修改并回读确认' };
    }

    if (op.actionType === 'apply_mac') {
      const b = op.before?.obsidian;
      const a = op.after?.obsidian;
      if (!b || !a) throw Object.assign(new Error('缺少 Obsidian 撤销快照'), { statusCode: 400 });
      undoObsidianFieldPatch({
        tasksDir,
        file: a.file,
        lineNumber: a.lineNumber,
        title: a.title,
        expectedAfterHash: a.blockHash,
        restoreBlockLines: b.blockLines
      });
      const undoOp = store.recordOperation({
        actionType: 'undo',
        undoesOpId: op.opId,
        fieldLabel: `撤销·${op.fieldLabel}`,
        title: op.title,
        project: op.project,
        targetSide: 'obsidian',
        beforeText: op.afterText,
        afterText: op.beforeText,
        perSideResult: { obsidian: 'restored_and_verified' },
        status: 'succeeded',
        canUndo: false,
        undone: false
      });
      store.updateOperation(op.opId, { undone: true, undoneByOpId: undoOp.opId, canUndo: false });
      return { ok: true, undoOpId: undoOp.opId, message: '已安全撤销 Obsidian 任务页修改并回读确认' };
    }

    if (op.actionType === 'import_mac_to_obsidian') {
      const a = op.after?.obsidian;
      if (!a) throw Object.assign(new Error('缺少导入撤销快照'), { statusCode: 400 });
      undoImportedObsidianTask({
        tasksDir,
        file: a.file,
        lineNumber: a.lineNumber,
        title: a.title,
        expectedAfterHash: a.blockHash
      });
      const undoOp = store.recordOperation({
        actionType: 'undo',
        undoesOpId: op.opId,
        fieldLabel: '撤销·导入 Obsidian',
        title: op.title,
        project: op.project,
        targetSide: 'obsidian',
        beforeText: op.afterText,
        afterText: '已移除未改动的导入条目',
        perSideResult: { obsidian: 'removed_unmodified_import' },
        status: 'succeeded',
        canUndo: false,
        undone: false
      });
      store.updateOperation(op.opId, { undone: true, undoneByOpId: undoOp.opId, canUndo: false });
      return { ok: true, undoOpId: undoOp.opId, message: '已安全撤销该导入条目' };
    }

    if (
      op.actionType === 'task_mark_done' ||
      op.actionType === 'task_reopen' ||
      op.actionType === 'task_status_retry_side'
    ) {
      return statusService.undoTaskStatus(op);
    }

    if (
      (op.actionType === 'task_controlled_update' || op.actionType === 'task_controlled_retry_side') &&
      controlledUpdateService
    ) {
      return controlledUpdateService.undoControlledUpdate(op);
    }

    throw Object.assign(new Error('该操作类型不支持撤销'), { statusCode: 400 });
  }

  return {
    preview,
    apply,
    ignore,
    unignore,
    undo,
    listHistory: () => store.listHistory(50).map(sanitizeHistoryOpForPublic)
  };
}
