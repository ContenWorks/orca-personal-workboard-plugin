import { REMINDERS_LIST_NAME, TASKS_DIR } from '../config.mjs';
import { readObsidianTasks } from '../sources/obsidian.mjs';
import { reminderSnapshotHash } from '../sources/reconcile.mjs';
import {
  applyObsidianFieldPatch,
  applyObsidianProgressPatch,
  assertValidExpectedBlockHash,
  readTaskBlock,
  resolveAllowedTaskFile,
  rollbackObsidianBlock,
  undoObsidianFieldPatch
} from './obsidian-writer.mjs';
import { executeReminderWrite } from './reminders-writer.mjs';

function skipReasonLabel(state) {
  switch (state) {
    case 'none':
      return '无关联 Mac 提醒，仅更新 Obsidian（未自动新建提醒）';
    case 'ambiguous':
      return '存在多条候选/重复提醒（歧义），未自动写 Mac 提醒，请到冲突页核对';
    case 'permission_denied':
      return 'Mac 提醒无权限，仅更新 Obsidian（授权后可在冲突页同步）';
    default:
      return 'Mac 提醒暂不可用，仅更新 Obsidian（恢复后可在冲突页同步）';
  }
}

function makeBlockSnapshot(file, lineNumber, snap) {
  return {
    file,
    lineNumber,
    title: snap.title,
    blockLines: snap.blockLines.slice(),
    blockHash: snap.blockHash,
    done: snap.done,
    dueDate: snap.dueDate,
    doneDate: snap.doneDate,
    ownerLineRaw: snap.ownerLineRaw
  };
}

/**
 * 确定性任务状态更新服务（标记完成 / 重新打开 / 仅补失败端 / 安全双端撤销）：
 * - 不调用任何模型、不发任何机器人消息。
 * - 严格限制仅允许修改 Obsidian ## 待办 内的白名单任务页项与唯一关联的指定清单 Mac 提醒。
 * - 严禁写入探索研究项或 Orca 智能体记录；严禁创建重复提醒或静默覆盖歧义项。
 * - 双端写前快照检查 + 写后回读校验 + 保留处理人与原到期信息 + 规范完成日期。
 */
export function createTaskStatusService({
  aggregator,
  store,
  tasksDir = TASKS_DIR,
  remindersListName = REMINDERS_LIST_NAME,
  reminderWriteFn = executeReminderWrite,
  readObsidianTasksFn = readObsidianTasks,
  rollbackObsidianBlockFn = rollbackObsidianBlock,
  nowFn = () => new Date()
} = {}) {
  const inFlightTaskIds = new Set();

  async function fetchFreshTaskSnapshot() {
    if (typeof aggregator.refreshTaskSources === 'function') {
      return aggregator.refreshTaskSources({ now: nowFn() });
    }
    return aggregator.getSnapshot({ force: true, now: nowFn() });
  }

  async function updateTaskStatus(payload = {}) {
    const startedAt = Date.now();
    const taskId = String(payload.taskId || '').trim();
    const targetDone = payload.targetDone;
    const onlySide = payload.onlySide == null || payload.onlySide === '' ? null : String(payload.onlySide);
    const expectedBlockHash = payload.expectedBlockHash ? String(payload.expectedBlockHash) : null;
    const expectedReminderId = payload.expectedReminderId ? String(payload.expectedReminderId) : null;
    const expectedReminderHash = payload.expectedReminderHash ? String(payload.expectedReminderHash) : null;
    const expectedLinkState = payload.expectedLinkState ? String(payload.expectedLinkState) : null;
    const retryOfOpId = payload.retryOfOpId ? String(payload.retryOfOpId) : null;

    if (!taskId) {
      throw Object.assign(new Error('缺少任务 ID'), { statusCode: 400, code: 'MISSING_TASK_ID' });
    }
    if (typeof targetDone !== 'boolean') {
      throw Object.assign(new Error('targetDone 必须为布尔值'), { statusCode: 400, code: 'INVALID_TARGET_DONE' });
    }
    if (onlySide !== null && onlySide !== 'obsidian' && onlySide !== 'reminders') {
      throw Object.assign(new Error(`不支持的单端补写目标：${onlySide}`), { statusCode: 400, code: 'INVALID_SIDE' });
    }

    if (inFlightTaskIds.has(taskId)) {
      throw Object.assign(new Error('该任务正在更新状态，请勿重复提交'), { statusCode: 409, code: 'STATUS_IN_FLIGHT' });
    }

    inFlightTaskIds.add(taskId);
    try {
      const precheckStart = Date.now();
      const fresh = await fetchFreshTaskSnapshot();
      const precheckMs = Date.now() - precheckStart;

      // 明确拒绝探索研究与 Orca 记录，绝不将非项目待办写入任务页
      if ((fresh.exploreItems || []).some((e) => e.id === taskId)) {
        throw Object.assign(new Error('探索研究项保持普通列表定义，不支持标记完成/重开或写入待办'), {
          statusCode: 400,
          code: 'EXPLORE_NOT_WRITABLE'
        });
      }
      if ((fresh.agentRecords || []).some((a) => a.id === taskId)) {
        throw Object.assign(new Error('Orca 智能体记录不直接写入 Obsidian 项目任务页'), {
          statusCode: 400,
          code: 'AGENT_NOT_WRITABLE'
        });
      }

      const task = fresh.allTasksById?.[taskId];
      if (!task || task.kind !== 'todo') {
        throw Object.assign(new Error('未找到可写的 Obsidian 项目待办任务'), { statusCode: 404, code: 'TASK_NOT_FOUND' });
      }

      const filePath = resolveAllowedTaskFile(task.file, tasksDir);
      const curBlock = readTaskBlock(filePath, { lineNumber: task.lineNumber, title: task.title });
      const linkState = task.reminderLinkState || (task.linkedReminder ? 'unique' : 'none');
      const liveRem =
        linkState === 'unique' && task.linkedReminder?.id
          ? fresh._jumpWhitelist?.remindersRaw?.get(task.linkedReminder.id) || task.linkedReminder
          : null;
      const liveRemHash = liveRem ? reminderSnapshotHash(liveRem) : null;

      // --- 写前双端并发检查（在写任何一端前全部完成，防止半写入漂移） ---
      if (onlySide === null) {
        if (expectedBlockHash && curBlock.blockHash !== expectedBlockHash) {
          throw Object.assign(new Error('Obsidian 任务内容在操作前已发生变化，已阻断写入，请刷新重试'), {
            statusCode: 409,
            code: 'SNAPSHOT_MISMATCH'
          });
        }
        if (expectedLinkState && expectedLinkState !== linkState) {
          throw Object.assign(new Error('Mac 提醒关联状态在操作前已变化，已阻断写入，请刷新重试'), {
            statusCode: 409,
            code: 'SNAPSHOT_MISMATCH'
          });
        }
        if (linkState === 'unique') {
          if (expectedReminderId && liveRem?.id !== expectedReminderId) {
            throw Object.assign(new Error('关联的 Mac 提醒 ID 已变化，已阻断写入，请刷新重试'), {
              statusCode: 409,
              code: 'SNAPSHOT_MISMATCH'
            });
          }
          if (expectedReminderHash && liveRemHash !== expectedReminderHash) {
            throw Object.assign(new Error('Mac 提醒内容在操作前已发生变化，已阻断写入，请刷新重试'), {
              statusCode: 409,
              code: 'SNAPSHOT_MISMATCH'
            });
          }
        }
      } else if (onlySide === 'obsidian') {
        if (expectedBlockHash && curBlock.blockHash !== expectedBlockHash && curBlock.done !== targetDone) {
          throw Object.assign(new Error('Obsidian 任务内容已变化，已阻断单端补写，请刷新重试'), {
            statusCode: 409,
            code: 'SNAPSHOT_MISMATCH'
          });
        }
      } else if (onlySide === 'reminders') {
        if (linkState === 'unique' && liveRem) {
          if (expectedReminderId && liveRem.id !== expectedReminderId) {
            throw Object.assign(new Error('关联的 Mac 提醒 ID 已变化，已阻断单端补写，请刷新重试'), {
              statusCode: 409,
              code: 'SNAPSHOT_MISMATCH'
            });
          }
          if (expectedReminderHash && liveRemHash !== expectedReminderHash && Boolean(liveRem.completed) !== targetDone) {
            throw Object.assign(new Error('Mac 提醒内容已变化，已阻断单端补写，请刷新重试'), {
              statusCode: 409,
              code: 'SNAPSHOT_MISMATCH'
            });
          }
        }
      }

      const now = nowFn();
      const shouldWriteObs = onlySide === null || onlySide === 'obsidian';
      const shouldWriteRem = onlySide === null || onlySide === 'reminders';

      let obsResult = {
        ok: true,
        status: 'not_requested',
        before: makeBlockSnapshot(task.file, task.lineNumber, curBlock),
        after: makeBlockSnapshot(task.file, task.lineNumber, curBlock),
        message: '本次仅补写 Mac 提醒，Obsidian 保持已更新状态'
      };

      // --- 1. 执行 Obsidian 写入与回读 ---
      if (shouldWriteObs) {
        if (curBlock.done === targetDone) {
          const snap = makeBlockSnapshot(task.file, task.lineNumber, curBlock);
          obsResult = {
            ok: true,
            status: 'already_matched',
            idempotent: true,
            before: snap,
            after: snap,
            message: targetDone ? 'Obsidian 已是完成状态（重试幂等）' : 'Obsidian 已是未完成状态（重试幂等）'
          };
        } else {
          try {
            const w = applyObsidianFieldPatch({
              tasksDir,
              file: task.file,
              lineNumber: task.lineNumber,
              title: task.title,
              expectedBlockHash: curBlock.blockHash,
              patch: { setDone: targetDone },
              now
            });
            obsResult = {
              ok: true,
              status: 'updated_and_verified',
              before: w.before,
              after: w.after,
              message: targetDone
                ? `Obsidian 已标完成（✅ ${w.after.doneDate}）并回读确认`
                : 'Obsidian 已重新打开（保留原截止与处理人）并回读确认'
            };
          } catch (err) {
            obsResult = {
              ok: false,
              status: 'failed',
              code: err?.code || 'OBSIDIAN_WRITE_FAILED',
              statusCode: err?.statusCode || 500,
              error: err instanceof Error ? err.message : String(err)
            };
          }
        }
      }

      // --- 2. 执行 Mac 提醒写入与回读 ---
      let remResult = {
        ok: true,
        status: 'not_requested',
        before: liveRem,
        after: liveRem,
        reminderHash: liveRemHash,
        message: '本次仅补写 Obsidian'
      };

      if (shouldWriteRem) {
        if (onlySide === null && !obsResult.ok) {
          remResult = {
            ok: false,
            status: 'aborted_obsidian_failed',
            code: 'OBSIDIAN_WRITE_FAILED',
            error: '因 Obsidian 未写入成功，已中止写入 Mac 提醒以保持两端一致'
          };
        } else if (linkState !== 'unique' || !liveRem) {
          const reasonMsg = skipReasonLabel(linkState);
          if (onlySide === 'reminders') {
            remResult = {
              ok: false,
              status: 'failed',
              code: linkState,
              statusCode: linkState === 'permission_denied' ? 403 : 409,
              error: reasonMsg
            };
          } else {
            remResult = {
              ok: true,
              status: 'skipped',
              reason: linkState,
              message: reasonMsg
            };
          }
        } else if (Boolean(liveRem.completed) === targetDone) {
          remResult = {
            ok: true,
            status: 'already_matched',
            idempotent: true,
            before: liveRem,
            after: liveRem,
            reminderHash: liveRemHash,
            message: targetDone ? 'Mac 提醒已是完成状态（重试幂等）' : 'Mac 提醒已是未完成状态（重试幂等）'
          };
        } else {
          try {
            const w = await reminderWriteFn(
              {
                listName: remindersListName,
                op: 'update',
                id: liveRem.id,
                expectedName: liveRem.name,
                setCompleted: targetDone
              },
              { allowedListName: remindersListName }
            );
            // 严格回读校验：完成状态一致、重开清空完成日、原到期日不丢
            if (Boolean(w.after.completed) !== targetDone) {
              throw Object.assign(new Error('Mac 提醒回读校验失败：完成状态与预期不符'), {
                statusCode: 500,
                code: 'READBACK_MISMATCH'
              });
            }
            if (!targetDone && w.after.completedDate) {
              throw Object.assign(new Error('Mac 提醒回读校验失败：重开后仍残留完成日期'), {
                statusCode: 500,
                code: 'READBACK_MISMATCH'
              });
            }
            if ((w.after.dueDate || null) !== (w.before.dueDate || null)) {
              throw Object.assign(new Error('Mac 提醒回读校验失败：原到期日期发生变化'), {
                statusCode: 500,
                code: 'READBACK_MISMATCH'
              });
            }
            remResult = {
              ok: true,
              status: 'updated_and_verified',
              before: w.before,
              after: w.after,
              reminderHash: reminderSnapshotHash(w.after),
              message: targetDone
                ? `Mac 提醒已同步完成${w.after.completedDate ? `（${w.after.completedDate}）` : ''}并回读确认`
                : 'Mac 提醒已重新打开（保留原到期与备注）并回读确认'
            };
          } catch (err) {
            remResult = {
              ok: false,
              status: 'failed',
              code: err?.code || 'REMINDERS_WRITE_FAILED',
              statusCode: err?.statusCode || 500,
              error: err instanceof Error ? err.message : String(err)
            };
          }
        }
      }

      // --- 3. 汇总结果、部分失败判定与操作历史写入 ---
      const obsDidWrite = obsResult.status === 'updated_and_verified';
      const remDidWrite = remResult.status === 'updated_and_verified';
      const overallOk = obsResult.ok && remResult.ok;
      const partialFailed =
        (onlySide === null && obsResult.ok && !remResult.ok) ||
        (onlySide === 'reminders' && !remResult.ok) ||
        (onlySide === 'obsidian' && !obsResult.ok && Boolean(retryOfOpId));

      const failedSide = !obsResult.ok ? 'obsidian' : !remResult.ok ? 'reminders' : null;
      const succeededSide = partialFailed ? (failedSide === 'reminders' ? 'obsidian' : 'reminders') : null;

      const beforeText = curBlock.done
        ? `已完成${curBlock.doneDate ? ` (✅ ${curBlock.doneDate})` : ''}`
        : `未完成${curBlock.dueDate ? ` (📅 ${curBlock.dueDate})` : ''}`;
      const obsAfterDoneDate = obsResult.after?.doneDate || null;
      const afterText = targetDone
        ? `已完成${obsAfterDoneDate ? ` (✅ ${obsAfterDoneDate})` : ''}`
        : `已重开${curBlock.dueDate ? ` (保留 📅 ${curBlock.dueDate})` : ''}`;

      const perSideResult = {
        obsidian: obsResult.status,
        reminders: remResult.status
      };

      const actionType = onlySide
        ? 'task_status_retry_side'
        : targetDone
          ? 'task_mark_done'
          : 'task_reopen';

      const fieldLabel = onlySide
        ? `仅补${onlySide === 'reminders' ? 'Mac 提醒' : 'Obsidian'}·${targetDone ? '标记完成' : '重新打开'}`
        : targetDone
          ? '标记完成'
          : '重新打开';

      // 若是针对先前部分失败的单端补写且本次成功，同步回填原操作以便单次撤销可安全回滚两端
      let effectiveUndoOpId = null;
      let canUndo = obsDidWrite || remDidWrite;

      const opEntry = store.recordOperation({
        actionType,
        retryOfOpId: retryOfOpId || undefined,
        fieldLabel,
        title: task.title,
        project: task.project,
        targetSide: onlySide || (remDidWrite ? 'both' : 'obsidian'),
        targetIds: {
          taskId: task.id,
          file: task.file,
          lineNumber: task.lineNumber,
          reminderId: liveRem?.id || null
        },
        beforeText,
        afterText,
        before: {
          obsidian: obsDidWrite ? obsResult.before : null,
          reminder: remDidWrite ? remResult.before : null
        },
        after: {
          obsidian: obsDidWrite ? obsResult.after : null,
          reminder: remDidWrite ? remResult.after : null,
          reminderHash: remDidWrite ? remResult.reminderHash : null
        },
        perSideResult,
        reminderLinkState: linkState,
        reminderSkipReason: remResult.reason || null,
        status: overallOk ? 'succeeded' : partialFailed ? 'partial_failed' : 'failed',
        partialFailed,
        failedSide,
        error: failedSide ? (failedSide === 'obsidian' ? obsResult.error : remResult.error) : undefined,
        canUndo,
        undone: false
      });
      effectiveUndoOpId = opEntry.opId;

      if (onlySide && overallOk && retryOfOpId) {
        const prevOp = store.getOperation(retryOfOpId);
        if (prevOp && !prevOp.undone) {
          const mergedBefore = { ...(prevOp.before || {}) };
          const mergedAfter = { ...(prevOp.after || {}) };
          const mergedPerSide = { ...(prevOp.perSideResult || {}) };
          if (remDidWrite) {
            mergedBefore.reminder = remResult.before;
            mergedAfter.reminder = remResult.after;
            mergedAfter.reminderHash = remResult.reminderHash;
            mergedPerSide.reminders = 'updated_and_verified';
          }
          if (obsDidWrite) {
            mergedBefore.obsidian = obsResult.before;
            mergedAfter.obsidian = obsResult.after;
            mergedPerSide.obsidian = 'updated_and_verified';
          }
          store.updateOperation(prevOp.opId, {
            before: mergedBefore,
            after: mergedAfter,
            perSideResult: mergedPerSide,
            status: 'succeeded',
            partialFailed: false,
            failedSide: null,
            canUndo: true
          });
          // 让补写子记录不再重复提供单独撤销，统一由合并后的原 opId 一次撤销双端
          store.updateOperation(opEntry.opId, { canUndo: false, mergedIntoOpId: prevOp.opId });
          effectiveUndoOpId = prevOp.opId;
          canUndo = true;
        }
      }

      const retrySide = failedSide
        ? {
            onlySide: failedSide,
            taskId: task.id,
            targetDone,
            expectedBlockHash: failedSide === 'obsidian' ? curBlock.blockHash : null,
            expectedReminderId: failedSide === 'reminders' ? liveRem?.id || expectedReminderId || null : null,
            expectedReminderHash: failedSide === 'reminders' ? liveRemHash || null : null,
            retryOfOpId: retryOfOpId || opEntry.opId
          }
        : null;

      let summaryMessage = '';
      if (overallOk) {
        if (onlySide) {
          summaryMessage =
            onlySide === 'reminders'
              ? remResult.message
              : obsResult.message;
        } else if (remResult.status === 'updated_and_verified' || remResult.status === 'already_matched') {
          summaryMessage = targetDone
            ? `双端已标记完成（✅ ${obsAfterDoneDate || ''}）并回读确认`
            : '双端已重新打开（保留原到期与处理人）并回读确认';
        } else {
          summaryMessage = `${obsResult.message}；${remResult.message}`;
        }
      } else if (partialFailed) {
        summaryMessage =
          failedSide === 'reminders'
            ? `部分完成：Obsidian 已更新并回读，但 Mac 提醒失败（${remResult.error}），可点「仅补 Mac 提醒」`
            : `部分完成：Mac 提醒已更新，但 Obsidian 失败（${obsResult.error}），可点「仅补 Obsidian」`;
      } else {
        summaryMessage = obsResult.error || remResult.error || '更新失败';
      }

      return {
        ok: overallOk,
        statusCode: overallOk ? 200 : partialFailed ? 207 : obsResult.statusCode || remResult.statusCode || 500,
        partialFailed,
        idempotent: Boolean(obsResult.idempotent && (remResult.idempotent || remResult.status === 'skipped' || remResult.status === 'not_requested')),
        taskId: task.id,
        title: task.title,
        project: task.project,
        targetDone,
        ownerDisplay: task.ownerDisplay,
        dueDate: curBlock.dueDate,
        scheduledDate: task.scheduledDate || null,
        doneDate: targetDone ? obsAfterDoneDate : null,
        reminderLinkState: linkState,
        perSide: {
          obsidian: {
            ok: obsResult.ok,
            status: obsResult.status,
            message: obsResult.message || obsResult.error,
            doneDate: obsResult.after?.doneDate || null,
            dueDate: obsResult.after?.dueDate || null
          },
          reminders: {
            ok: remResult.ok,
            status: remResult.status,
            reason: remResult.reason || null,
            message: remResult.message || remResult.error,
            reminderId: liveRem?.id || null,
            completedDate: remResult.after?.completedDate || null,
            dueDate: remResult.after?.dueDate || null
          }
        },
        succeededSide,
        failedSide,
        retrySide,
        opId: effectiveUndoOpId,
        canUndo,
        beforeText,
        afterText,
        timing: {
          precheckMs,
          writeAndReadbackMs: Date.now() - startedAt
        },
        message: summaryMessage
      };
    } finally {
      inFlightTaskIds.delete(taskId);
    }
  }

  /**
   * 安全撤销任务状态更新（支持单端或双端）：先双端写前检查防外部覆盖，再分别还原并回读。
   */
  async function undoTaskStatus(op) {
    if (op && String(op.actionType || '').trim().startsWith('task_progress_')) {
      throw Object.assign(
        new Error(
          '历史进展类操作的自动撤销/恢复已安全停用（避免 POSIX rename 并发覆盖）；原历史记录已保留，如需调整请在 Obsidian 原任务页核对编辑。'
        ),
        { statusCode: 503, code: 'PROGRESS_UNDO_DISABLED', disabled: true }
      );
    }
    const didObs = Boolean(
      op.perSideResult?.obsidian === 'updated_and_verified' && op.before?.obsidian && op.after?.obsidian
    );
    const didRem = Boolean(
      op.perSideResult?.reminders === 'updated_and_verified' && op.before?.reminder && op.after?.reminder
    );

    if (!didObs && !didRem) {
      throw Object.assign(new Error('该状态记录无可撤销的实际写入变更'), { statusCode: 400 });
    }

    // 1. 写前双端防覆盖校验（任一端已被外部修改即阻断，绝不覆盖新内容）
    if (didObs) {
      const a = op.after.obsidian;
      const filePath = resolveAllowedTaskFile(a.file, tasksDir);
      const cur = readTaskBlock(filePath, { lineNumber: a.lineNumber, title: a.title });
      if (cur.blockHash !== a.blockHash) {
        throw Object.assign(new Error('Obsidian 任务在操作后已被外部修改，已阻止撤销以防覆盖新内容'), {
          statusCode: 409,
          code: 'UNDO_EXTERNAL_MODIFIED'
        });
      }
    }

    let liveRem = null;
    if (didRem) {
      const afterRem = op.after.reminder;
      const fresh = await fetchFreshTaskSnapshot();
      liveRem = fresh._jumpWhitelist?.remindersRaw?.get(afterRem.id) || null;
      if (!liveRem) {
        throw Object.assign(new Error('目标 Mac 提醒已不存在或无权限，无法安全撤销'), {
          statusCode: 404,
          code: 'UNDO_REMINDER_MISSING'
        });
      }
      if (reminderSnapshotHash(liveRem) !== op.after.reminderHash) {
        throw Object.assign(new Error('Mac 提醒在操作后已被外部修改，已阻止撤销以防覆盖新内容'), {
          statusCode: 409,
          code: 'UNDO_EXTERNAL_MODIFIED'
        });
      }
    }

    // 2. 执行还原并回读
    const restoredPerSide = {};
    if (didObs) {
      const a = op.after.obsidian;
      const b = op.before.obsidian;
      undoObsidianFieldPatch({
        tasksDir,
        file: a.file,
        lineNumber: a.lineNumber,
        title: a.title,
        expectedAfterHash: a.blockHash,
        restoreBlockLines: b.blockLines
      });
      restoredPerSide.obsidian = 'restored_and_verified';
    }

    let remRestoreErr = null;
    if (didRem) {
      const beforeRem = op.before.reminder;
      try {
        await reminderWriteFn(
          {
            listName: remindersListName,
            op: 'update',
            id: beforeRem.id,
            expectedName: liveRem.name,
            setCompleted: Boolean(beforeRem.completed)
          },
          { allowedListName: remindersListName }
        );
        restoredPerSide.reminders = 'restored_and_verified';
      } catch (err) {
        restoredPerSide.reminders = 'failed';
        remRestoreErr = err instanceof Error ? err.message : String(err);
      }
    }

    if (remRestoreErr) {
      // Obsidian 已还原但 Mac 提醒还原失败，诚实回报部分失败
      const partialUndoOp = store.recordOperation({
        actionType: 'undo',
        undoesOpId: op.opId,
        fieldLabel: `撤销·${op.fieldLabel}`,
        title: op.title,
        project: op.project,
        targetSide: 'both',
        beforeText: op.afterText,
        afterText: op.beforeText,
        perSideResult: restoredPerSide,
        status: 'partial_failed',
        error: remRestoreErr,
        canUndo: false,
        undone: false
      });
      // 把原记录标为仅剩提醒端可重试还原
      store.updateOperation(op.opId, {
        perSideResult: { ...(op.perSideResult || {}), obsidian: 'restored_and_verified' },
        partialFailed: true
      });
      throw Object.assign(
        new Error(`部分撤销：Obsidian 已还原，但 Mac 提醒还原失败（${remRestoreErr}）`),
        { statusCode: 207, code: 'PARTIAL_UNDO_FAILED', undoOpId: partialUndoOp.opId }
      );
    }

    const undoOp = store.recordOperation({
      actionType: 'undo',
      undoesOpId: op.opId,
      fieldLabel: `撤销·${op.fieldLabel}`,
      title: op.title,
      project: op.project,
      targetSide: didObs && didRem ? 'both' : didObs ? 'obsidian' : 'reminders',
      beforeText: op.afterText,
      afterText: op.beforeText,
      perSideResult: restoredPerSide,
      status: 'succeeded',
      canUndo: false,
      undone: false
    });
    store.updateOperation(op.opId, { undone: true, undoneByOpId: undoOp.opId, canUndo: false });
    return {
      ok: true,
      undoOpId: undoOp.opId,
      perSideResult: restoredPerSide,
      message:
        didObs && didRem
          ? '已安全撤销双端（Obsidian 与 Mac 提醒）状态变更并回读确认'
          : didObs
            ? '已安全撤销 Obsidian 任务状态变更并回读确认'
            : '已安全撤销 Mac 提醒状态变更并回读确认'
    };
  }

  /**
   * 进展与三字段写入入口（FAIL CLOSED）：
   * 因 POSIX 检查到 rename 提交窗口无法对外部并发编辑提供原子防覆盖保障，已安全停用真实写入及其自动回滚路径。
   */
  async function updateTaskProgress() {
    throw Object.assign(
      new Error(
        '看板内进展直写入口已安全停用（因 POSIX rename 无法对 Obsidian 等外部并发编辑提供原子防覆盖保障）；请点击「Obsidian 定位 ↗」在原任务页维护，看板将自动只读同步摘要。'
      ),
      {
        statusCode: 503,
        code: 'PROGRESS_WRITE_DISABLED',
        disabled: true
      }
    );
  }

  return {
    updateTaskStatus,
    updateTaskProgress,
    undoTaskStatus
  };
}
