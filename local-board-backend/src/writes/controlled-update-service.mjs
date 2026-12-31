import { CONTROLLED_TASK_UPDATE_ENABLED, PROJECT_FILE_MAP, REMINDERS_LIST_NAME, STALE_LOCK_MS, TASKS_DIR } from '../config.mjs';
import { reminderSnapshotHash } from '../sources/reconcile.mjs';
import {
  applyControlledObsidianUpdate,
  createObsidianTask,
  locateTaskBlockByHashOrLine,
  readTaskBlock,
  readTaskFileHash,
  resolveAllowedTaskFile,
  rollbackControlledObsidianBlock,
  validateCloseoutBackfill
} from './obsidian-writer.mjs';
import { buildNormalizedReminderTitle, executeReminderWrite, updateReminderBodyOwner } from './reminders-writer.mjs';

const CONTROLLED_FIELDS = Object.freeze([
  'appendProgress',
  'setActionState',
  'setWaitingFor',
  'setNextAfterCondition',
  'setOwner',
  'setDone',
  'closeoutBackfill'
]);

/**
 * Single-source-of-truth controlled task update, conditional rollback, and partial-undo retry service.
 * Delegates all task-file mutations exclusively to obsidian-writer.mjs and reminder mutations to reminderWriteFn.
 */
export function createControlledUpdateService({
  aggregator,
  store,
  tasksDir = TASKS_DIR,
  remindersListName = REMINDERS_LIST_NAME,
  reminderWriteFn = executeReminderWrite,
  enableControlledTaskUpdate = CONTROLLED_TASK_UPDATE_ENABLED,
  staleLockMs = STALE_LOCK_MS,
  nowFn = () => new Date(),
  beforeWriteCommitHook = null,
  beforeRollbackCommitHook = null,
  onAtomicWrite = null
} = {}) {
  const inFlightTasks = new Set();
  let customWriteHook = beforeWriteCommitHook;
  let customRollbackHook = beforeRollbackCommitHook;

  async function fetchFreshTaskSnapshot() {
    if (typeof aggregator.refreshTaskSources === 'function') {
      return aggregator.refreshTaskSources({ now: nowFn() });
    }
    return aggregator.getSnapshot({ force: true });
  }

  function isEnabled() {
    return Boolean(enableControlledTaskUpdate);
  }

  function getWriteCapabilities() {
    return isEnabled()
      ? {
          supportedFields: CONTROLLED_FIELDS.slice(),
          supportsControlledUpdate: true,
          supportsCloseoutBackfill: true,
          supportsTaskCreate: true,
          supportsRollback: true,
          supportsUndo: true
        }
      : {
          supportedFields: ['setDone'],
          supportsControlledUpdate: false,
          supportsCloseoutBackfill: false,
          supportsTaskCreate: true,
          supportsRollback: false,
          supportsUndo: true
        };
  }

  async function createTask(body = {}) {
    const idempotencyKey =
      typeof body.idempotencyKey === 'string' && body.idempotencyKey.trim()
        ? body.idempotencyKey.trim().slice(0, 80)
        : null;
    if (idempotencyKey && typeof store.findOperationByIdempotencyKey === 'function') {
      const existingOp = store.findOperationByIdempotencyKey(idempotencyKey);
      if (existingOp && existingOp.actionType === 'task_create') {
        return {
          statusCode: 200,
          json: {
            ok: true,
            deduplicated: true,
            opId: existingOp.opId,
            task: existingOp.after?.obsidian || null,
            message: '重复新建请求已幂等拦截，返回原创建结果'
          }
        };
      }
    }

    const file = typeof body.file === 'string' && body.file.trim() ? body.file.trim() : 'demo-a.md';
    const project =
      typeof body.project === 'string' && body.project.trim()
        ? body.project.trim()
        : PROJECT_FILE_MAP[file] || '示例甲';
    const owner = typeof body.owner === 'string' && body.owner.trim() ? body.owner.trim() : '本人';
    const syncReminder = Boolean(body.syncReminder === true);

    try {
      const created = createObsidianTask({
        tasksDir,
        file,
        project,
        title: body.title,
        owner,
        dueDate: body.dueDate || null,
        waitingFor: body.waitingFor || '',
        nextAfterCondition: body.nextAfterCondition || '',
        now: nowFn(),
        staleLockMs
      });

      let reminderSync = {
        attempted: false,
        ok: false,
        code: null,
        reminderId: null,
        message: '仅写入任务页（未请求同步新建 Mac 提醒）'
      };
      if (syncReminder) {
        reminderSync.attempted = true;
        try {
          const rw = await reminderWriteFn(
            {
              listName: remindersListName,
              op: 'create',
              setName: buildNormalizedReminderTitle(created.project, created.task.title),
              setBody: `当前处理人：${owner}。`,
              setDueDate: created.task.dueDate || undefined,
              createListIfMissing: true,
              idempotent: true
            },
            { allowedListName: remindersListName }
          );
          reminderSync = {
            attempted: true,
            ok: true,
            code: rw.alreadyExists ? 'already_exists' : 'created',
            reminderId: rw.after?.id || null,
            message: rw.alreadyExists ? '对应 Mac 提醒已存在（未重复创建）' : '已同步创建对应 Mac 提醒并回读确认'
          };
        } catch (remErr) {
          reminderSync = {
            attempted: true,
            ok: false,
            code: remErr?.code || 'REMINDERS_WRITE_FAILED',
            reminderId: null,
            message:
              remErr?.code === 'permission_denied'
                ? 'Mac 提醒尚未授权，任务已写入 Markdown，授权后可继续同步'
                : `任务已写入 Markdown，但 Mac 提醒创建失败（${remErr?.message || remErr}）`
          };
        }
      }

      const opEntry = store.recordOperation({
        actionType: 'task_create',
        idempotencyKey: idempotencyKey || undefined,
        fieldLabel: '新建任务',
        title: created.task.title,
        project: created.project,
        targetSide: reminderSync.ok ? 'both' : 'obsidian',
        targetIds: {
          taskId: created.task.id,
          file: created.file,
          lineNumber: created.task.lineNumber,
          reminderId: reminderSync.reminderId || null
        },
        beforeText: '（无）',
        afterText: `${created.file}:${created.task.lineNumber}`,
        before: { obsidian: null, reminder: null },
        after: {
          obsidian: {
            id: created.task.id,
            file: created.file,
            lineNumber: created.task.lineNumber,
            title: created.task.title,
            blockHash: created.task.blockHash
          },
          reminder: reminderSync.reminderId ? { id: reminderSync.reminderId } : null
        },
        perSideResult: {
          obsidian: 'created_and_verified',
          reminders: reminderSync.attempted ? (reminderSync.ok ? 'created_and_verified' : 'failed') : 'not_requested'
        },
        status: 'succeeded',
        partialFailed: false,
        canUndo: false,
        undone: false
      });

      return {
        statusCode: 200,
        json: {
          ok: true,
          opId: opEntry.opId,
          task: {
            id: created.task.id,
            title: created.task.title,
            project: created.project,
            file: created.file,
            lineNumber: created.task.lineNumber,
            blockHash: created.task.blockHash
          },
          reminderSync,
          message: reminderSync.attempted ? `${created.message}；${reminderSync.message}` : created.message
        }
      };
    } catch (err) {
      return {
        statusCode: err?.statusCode || 400,
        json: {
          ok: false,
          code: err?.code || 'TASK_CREATE_FAILED',
          error: err instanceof Error ? err.message : String(err)
        }
      };
    }
  }

  async function updateTask(body = {}) {
    if (!isEnabled()) {
      return {
        statusCode: 503,
        json: {
          ok: false,
          code: 'PROGRESS_WRITE_DISABLED',
          disabled: true,
          error: '受控全字段写回未启用（默认关闭，需显式开启 BOARD_CONTROLLED_UPDATE=1）'
        }
      };
    }

    const patch = body.patch && typeof body.patch === 'object' ? { ...body.patch } : {};
    if (body.closeoutBackfill !== undefined && patch.closeoutBackfill === undefined) {
      patch.closeoutBackfill = body.closeoutBackfill;
    }

    const taskId = String(body.taskId || '').trim();
    const onlySide = body.onlySide ? String(body.onlySide) : null;
    const retryOfOpId = body.retryOfOpId ? String(body.retryOfOpId) : null;
    const idempotencyKey = typeof body.idempotencyKey === 'string' && body.idempotencyKey.trim()
      ? body.idempotencyKey.trim().slice(0, 80)
      : null;

    if (!taskId) {
      return { statusCode: 400, json: { ok: false, code: 'MISSING_TASK_ID', error: '缺少 taskId' } };
    }
    if (onlySide !== null && onlySide !== 'obsidian' && onlySide !== 'reminders') {
      return { statusCode: 400, json: { ok: false, code: 'INVALID_SIDE', error: `不支持的单端目标：${onlySide}` } };
    }

    // Validate closeoutBackfill payload early (before lock/snapshot) for crisp 400 errors
    let validatedCloseout = null;
    if (patch.closeoutBackfill !== undefined && patch.closeoutBackfill !== null) {
      try {
        validatedCloseout = validateCloseoutBackfill(patch.closeoutBackfill, { now: nowFn() });
      } catch (valErr) {
        return {
          statusCode: valErr?.statusCode || 400,
          json: {
            ok: false,
            code: valErr?.code || 'INVALID_CLOSEOUT_BACKFILL',
            error: valErr instanceof Error ? valErr.message : String(valErr)
          }
        };
      }
      if (validatedCloseout.mode === 'close') {
        if (patch.setDone === false) {
          return {
            statusCode: 400,
            json: { ok: false, code: 'INVALID_CLOSEOUT_BACKFILL', error: '关单补录模式与 setDone=false 冲突' }
          };
        }
        patch.setDone = true;
      }
    }

    // Durable idempotency check BEFORE in-flight write mutation (prevents duplicate closeout lines on client retry!)
    if (onlySide === null && idempotencyKey && typeof store.findOperationByIdempotencyKey === 'function') {
      const existingOp = store.findOperationByIdempotencyKey(idempotencyKey);
      if (existingOp && existingOp.targetIds?.taskId === taskId) {
        const isOk = existingOp.status === 'succeeded';
        const isPartial = Boolean(existingOp.partialFailed);
        return {
          statusCode: isOk ? 200 : isPartial ? 207 : 200,
          json: {
            ok: isOk,
            deduplicated: true,
            partialFailed: isPartial,
            rolledBack: Boolean(existingOp.rolledBack),
            failedSide: existingOp.failedSide || null,
            succeededSide: isPartial ? 'obsidian' : null,
            retrySide:
              isPartial && existingOp.retrySidePayload
                ? { ...existingOp.retrySidePayload, retryOfOpId: existingOp.opId }
                : null,
            opId: existingOp.opId,
            canUndo: Boolean(existingOp.canUndo && !existingOp.undone && !existingOp.rolledBack),
            canRollback: Boolean(isPartial && existingOp.before?.obsidian && existingOp.after?.obsidian && !existingOp.rolledBack),
            perSide: existingOp.perSideResult
              ? {
                  obsidian: { ok: existingOp.perSideResult.obsidian !== 'failed', status: existingOp.perSideResult.obsidian },
                  reminders: { ok: existingOp.perSideResult.reminders !== 'failed', status: existingOp.perSideResult.reminders }
                }
              : null,
            closeoutMeta: existingOp.closeoutMeta || null,
            message: '重复提交已按幂等键安全去重，返回先前写回结果（未重复追加记录）'
          }
        };
      }
    }

    if (inFlightTasks.has(taskId)) {
      return {
        statusCode: 409,
        json: { ok: false, code: 'STATUS_IN_FLIGHT', error: '该任务正在写回中，请勿并发提交' }
      };
    }

    inFlightTasks.add(taskId);
    try {
      const fresh = await fetchFreshTaskSnapshot();
      if ((fresh.exploreItems || []).some((e) => e.id === taskId)) {
        return {
          statusCode: 400,
          json: { ok: false, code: 'EXPLORE_NOT_WRITABLE', error: '探索研究项保持普通列表定义，不支持写回待办状态或补录' }
        };
      }
      if ((fresh.agentRecords || []).some((a) => a.id === taskId)) {
        return {
          statusCode: 400,
          json: { ok: false, code: 'AGENT_NOT_WRITABLE', error: 'Orca 智能体记录不直接写入 Obsidian 项目任务页' }
        };
      }
      const task = fresh.allTasksById?.[taskId];
      if (!task || task.kind !== 'todo') {
        return {
          statusCode: 404,
          json: { ok: false, code: 'TASK_NOT_FOUND', error: '未找到可写的项目待办任务' }
        };
      }

      const filePath = resolveAllowedTaskFile(task.file, tasksDir);
      const curFileHash = readTaskFileHash(filePath);
      const curBlock = readTaskBlock(filePath, { lineNumber: task.lineNumber, title: task.title });
      const linkState = task.reminderLinkState || (task.linkedReminder ? 'unique' : 'none');
      const liveRem =
        linkState === 'unique' && task.linkedReminder?.id
          ? fresh._jumpWhitelist?.remindersRaw?.get(task.linkedReminder.id) || task.linkedReminder
          : null;
      const liveRemHash = liveRem ? reminderSnapshotHash(liveRem) : null;

      if (onlySide === null) {
        if (body.expectedBlockHash && curBlock.blockHash !== body.expectedBlockHash) {
          return {
            statusCode: 409,
            json: { ok: false, code: 'SNAPSHOT_MISMATCH', error: 'Obsidian 任务块已变化，已阻断写入' }
          };
        }
        if (body.expectedFileHash && curFileHash !== body.expectedFileHash) {
          return {
            statusCode: 409,
            json: { ok: false, code: 'SNAPSHOT_MISMATCH', error: '任务文件整体哈希已变化，已阻断写入' }
          };
        }
        if (body.expectedLinkState && body.expectedLinkState !== linkState) {
          return {
            statusCode: 409,
            json: { ok: false, code: 'SNAPSHOT_MISMATCH', error: '提醒关联状态已变化，已阻断写入' }
          };
        }
        if (linkState === 'unique') {
          if (body.expectedReminderId && liveRem?.id !== body.expectedReminderId) {
            return { statusCode: 409, json: { ok: false, code: 'SNAPSHOT_MISMATCH', error: '关联提醒 ID 已变化' } };
          }
          if (body.expectedReminderHash && liveRemHash !== body.expectedReminderHash) {
            return {
              statusCode: 409,
              json: { ok: false, code: 'SNAPSHOT_MISMATCH', error: '关联提醒内容已变化，已阻断写入' }
            };
          }
        }
      } else if (onlySide === 'reminders') {
        if (body.expectedObsidianAfterHash && curBlock.blockHash !== body.expectedObsidianAfterHash) {
          return {
            statusCode: 409,
            json: {
              ok: false,
              code: 'SNAPSHOT_MISMATCH',
              error: 'Obsidian 任务在部分失败后已被外部修改，已阻断单端补写提醒'
            }
          };
        }
        if (body.expectedReminderHash && liveRem && liveRemHash !== body.expectedReminderHash) {
          return {
            statusCode: 409,
            json: { ok: false, code: 'SNAPSHOT_MISMATCH', error: 'Mac 提醒内容已变化，已阻断单端补写' }
          };
        }
      }

      const now = nowFn();
      const isBackfillOnly = validatedCloseout?.mode === 'backfill';
      const needsRemSync =
        !isBackfillOnly &&
        (patch.setOwner !== undefined || patch.setDone !== undefined) &&
        (onlySide === null || onlySide === 'reminders');

      let obsResult = {
        ok: true,
        status: 'not_requested',
        before: {
          file: task.file,
          lineNumber: task.lineNumber,
          title: curBlock.title,
          blockLines: curBlock.blockLines.slice(),
          blockHash: curBlock.blockHash
        },
        after: {
          file: task.file,
          lineNumber: task.lineNumber,
          title: curBlock.title,
          blockLines: curBlock.blockLines.slice(),
          blockHash: curBlock.blockHash
        },
        reclaimedStaleLock: false,
        message: '本次仅补写 Mac 提醒'
      };

      if (onlySide === null || onlySide === 'obsidian') {
        obsResult = applyControlledObsidianUpdate({
          tasksDir,
          task,
          expectedBlockHash: curBlock.blockHash,
          expectedFileHash: curFileHash,
          patch,
          now,
          staleLockMs,
          beforeCommitHook: customWriteHook,
          onAtomicWrite
        });
      }

      let remResult = {
        ok: true,
        status: needsRemSync ? 'skipped' : 'not_requested',
        before: liveRem,
        after: liveRem,
        reminderHash: liveRemHash,
        message: isBackfillOnly
          ? '事后补录仅更新任务页，不改动 Mac 提醒'
          : needsRemSync
            ? '无关联提醒，仅更新任务页'
            : '本次无需同步提醒'
      };

      if (needsRemSync) {
        if (linkState !== 'unique' || !liveRem) {
          if (onlySide === 'reminders') {
            remResult = {
              ok: false,
              status: 'failed',
              code: linkState,
              statusCode: linkState === 'permission_denied' ? 403 : 409,
              error: `无法补写提醒：关联状态为 ${linkState}`
            };
          } else {
            remResult = {
              ok: true,
              status: 'skipped',
              reason: linkState,
              message:
                linkState === 'ambiguous'
                  ? '存在多条歧义提醒，未自动写提醒'
                  : linkState === 'permission_denied'
                    ? '提醒无权限，仅写任务页'
                    : '无关联提醒，仅写任务页（绝不自动新建）'
            };
          }
        } else {
          try {
            const remPatch = {
              listName: remindersListName,
              op: 'update',
              id: liveRem.id,
              expectedName: liveRem.name
            };
            if (typeof patch.setDone === 'boolean') remPatch.setCompleted = patch.setDone;
            if (typeof patch.setOwner === 'string' && patch.setOwner.trim()) {
              remPatch.setBody = updateReminderBodyOwner(liveRem.body, patch.setOwner.trim());
            }
            const rw = await reminderWriteFn(remPatch, { allowedListName: remindersListName });
            remResult = {
              ok: true,
              status: 'updated_and_verified',
              before: rw.before,
              after: rw.after,
              reminderHash: reminderSnapshotHash(rw.after),
              message: 'Mac 提醒已同步并回读确认'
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

      // Optional auto-rollback when Reminders fails and caller explicitly requested rollbackOnPartialFailure
      if (
        onlySide === null &&
        obsResult.status === 'updated_and_verified' &&
        !remResult.ok &&
        body.rollbackOnPartialFailure === true
      ) {
        try {
          rollbackControlledObsidianBlock({
            tasksDir,
            file: task.file,
            lineNumber: task.lineNumber,
            title: task.title,
            expectedAfterHash: obsResult.after.blockHash,
            expectedBeforeHash: obsResult.before.blockHash,
            restoreBlockLines: obsResult.before.blockLines,
            beforeCommitHook: customRollbackHook,
            staleLockMs,
            nowMsFn: () => nowFn().getTime()
          });
          return {
            statusCode: 207,
            json: {
              ok: false,
              code: 'REMINDERS_FAILED_ROLLED_BACK',
              partialFailed: false,
              rolledBack: true,
              rollbackOutcome: 'restored_and_verified',
              canRollback: false,
              canUndo: false,
              retrySide: null,
              error: `Mac 提醒失败（${remResult.error}），已自动核对写后哈希并安全回退任务页`
            }
          };
        } catch (rbErr) {
          const rbOutcome = rbErr?.rollbackOutcome || 'skipped_conflict';
          const opEntry = store.recordOperation({
            actionType: 'task_controlled_update',
            fieldLabel: '受控任务更新',
            title: task.title,
            project: task.project,
            targetSide: 'both',
            targetIds: {
              taskId: task.id,
              file: task.file,
              lineNumber: task.lineNumber,
              reminderId: liveRem?.id || null
            },
            before: { obsidian: obsResult.before, reminder: null },
            after: { obsidian: obsResult.after, reminder: null },
            perSideResult: { obsidian: obsResult.status, reminders: remResult.status },
            status: 'partial_failed',
            partialFailed: true,
            failedSide: 'reminders',
            canUndo: false,
            undone: false
          });
          return {
            statusCode: 409,
            json: {
              ok: false,
              code: rbErr?.code || 'ROLLBACK_SKIPPED_CONFLICT',
              partialFailed: true,
              rolledBack: false,
              failedSide: 'reminders',
              succeededSide: 'obsidian',
              rollbackOutcome: rbOutcome,
              canRollback: false,
              canUndo: false,
              opId: opEntry.opId,
              retrySide: {
                onlySide: 'reminders',
                taskId: task.id,
                patch,
                expectedObsidianAfterHash: null,
                expectedReminderId: liveRem?.id || null,
                expectedReminderHash: liveRemHash || null,
                retryOfOpId: opEntry.opId
              },
              error: `${rbErr.message}；Mac 提醒仍待同步，可点击「仅补 Mac 提醒」`
            }
          };
        }
      }

      const overallOk = obsResult.ok && remResult.ok;
      const partialFailed =
        (onlySide === null && obsResult.ok && !remResult.ok) || (onlySide === 'reminders' && !remResult.ok);
      const failedSide = !obsResult.ok ? 'obsidian' : !remResult.ok ? 'reminders' : null;
      const succeededSide = partialFailed ? 'obsidian' : null;

      const obsDidWrite = obsResult.status === 'updated_and_verified';
      const remDidWrite = remResult.status === 'updated_and_verified';
      const closeoutMeta = validatedCloseout
        ? {
            mode: validatedCloseout.mode,
            source: validatedCloseout.source || null,
            sourceLabel: validatedCloseout.sourceLabel || null,
            context: validatedCloseout.context || null,
            actualDoneDate: validatedCloseout.actualDoneDate || obsResult.after?.doneDate || null,
            recordedAt: validatedCloseout.recordedAt,
            hasNoteLine: Boolean(obsResult.appendedCloseoutLine)
          }
        : null;
      const computedFieldLabel = onlySide
        ? '单端补写提醒'
        : validatedCloseout?.mode === 'backfill'
          ? '已完成补录说明'
          : validatedCloseout?.mode === 'close'
            ? validatedCloseout.shouldAppendLine
              ? '关单并补录依据'
              : '快速直接完成'
            : patch.setDone === false
              ? '重新打开（保留历史）'
              : '受控任务更新';
      const retryPatchForRemOnly =
        patch.setOwner !== undefined
          ? { setDone: patch.setDone, setOwner: patch.setOwner }
          : { setDone: patch.setDone };

      const opEntry = store.recordOperation({
        actionType: onlySide ? 'task_controlled_retry_side' : 'task_controlled_update',
        idempotencyKey: onlySide === null ? idempotencyKey : undefined,
        retryOfOpId: retryOfOpId || undefined,
        fieldLabel: computedFieldLabel,
        title: task.title,
        project: task.project,
        targetSide: onlySide || (remDidWrite ? 'both' : 'obsidian'),
        targetIds: {
          taskId: task.id,
          file: task.file,
          lineNumber: task.lineNumber,
          reminderId: liveRem?.id || null
        },
        before: {
          obsidian: obsDidWrite ? obsResult.before : null,
          reminder: remDidWrite ? remResult.before : null
        },
        after: {
          obsidian: obsDidWrite ? obsResult.after : null,
          reminder: remDidWrite ? remResult.after : null,
          reminderHash: remDidWrite ? remResult.reminderHash : null
        },
        closeoutMeta,
        perSideResult: { obsidian: obsResult.status, reminders: remResult.status },
        status: overallOk ? 'succeeded' : partialFailed ? 'partial_failed' : 'failed',
        partialFailed,
        failedSide,
        retrySidePayload: failedSide
          ? {
              onlySide: failedSide,
              taskId: task.id,
              patch: retryPatchForRemOnly,
              expectedObsidianAfterHash: obsResult.after?.blockHash || null,
              expectedReminderId: liveRem?.id || null,
              expectedReminderHash: liveRemHash || null
            }
          : null,
        canUndo: obsDidWrite || remDidWrite,
        undone: false
      });

      let effectiveOpId = opEntry.opId;
      let canUndo = obsDidWrite || remDidWrite;
      if (onlySide === 'reminders' && overallOk && retryOfOpId) {
        const prev = store.getOperation(retryOfOpId);
        if (prev && !prev.undone) {
          store.updateOperation(prev.opId, {
            before: { ...(prev.before || {}), reminder: remResult.before },
            after: { ...(prev.after || {}), reminder: remResult.after, reminderHash: remResult.reminderHash },
            perSideResult: { ...(prev.perSideResult || {}), reminders: 'updated_and_verified' },
            status: 'succeeded',
            partialFailed: false,
            failedSide: null,
            retrySidePayload: null,
            canUndo: true
          });
          store.updateOperation(opEntry.opId, { canUndo: false, mergedIntoOpId: prev.opId });
          effectiveOpId = prev.opId;
          canUndo = true;
        }
      }

      const retrySide = failedSide
        ? {
            onlySide: failedSide,
            taskId: task.id,
            patch: retryPatchForRemOnly,
            expectedObsidianAfterHash: obsResult.after?.blockHash || null,
            expectedReminderId: liveRem?.id || null,
            expectedReminderHash: liveRemHash || null,
            retryOfOpId: retryOfOpId || opEntry.opId
          }
        : null;

      return {
        statusCode: overallOk ? 200 : partialFailed ? 207 : 500,
        json: {
          ok: overallOk,
          idempotent: Boolean(obsResult.idempotent && (!needsRemSync || remResult.status === 'skipped')),
          partialFailed,
          rolledBack: false,
          failedSide,
          succeededSide,
          retrySide,
          opId: effectiveOpId,
          canUndo,
          canRollback: Boolean(partialFailed && obsDidWrite),
          reclaimedStaleLock: Boolean(obsResult.reclaimedStaleLock),
          closeoutMeta,
          doneDate: obsResult.after?.doneDate || null,
          perSide: {
            obsidian: {
              ok: obsResult.ok,
              status: obsResult.status,
              doneDate: obsResult.after?.doneDate || null,
              message: obsResult.message || obsResult.error
            },
            reminders: { ok: remResult.ok, status: remResult.status, message: remResult.message || remResult.error }
          },
          message: overallOk
            ? remDidWrite
              ? validatedCloseout?.mode === 'close'
                ? `${obsResult.message}；Mac 提醒已同步完成`
                : '受控单真源双端写回成功并回读确认'
              : `${obsResult.message}；${remResult.message}`
            : `部分完成：任务页已安全落盘，但 Mac 提醒失败（${remResult.error}），可点「仅补 Mac 提醒」或「安全回退任务页」`
        }
      };
    } catch (err) {
      return {
        statusCode: err?.statusCode || 500,
        json: {
          ok: false,
          code: err?.code || 'WRITE_FAILED',
          error: err instanceof Error ? err.message : String(err)
        }
      };
    } finally {
      inFlightTasks.delete(taskId);
    }
  }

  async function rollbackUpdate(body = {}) {
    if (!isEnabled()) {
      return {
        statusCode: 503,
        json: {
          ok: false,
          code: 'PROGRESS_WRITE_DISABLED',
          disabled: true,
          error: '受控条件回退未启用（需开启 BOARD_CONTROLLED_UPDATE=1）'
        }
      };
    }

    const op = store.getOperation(String(body.opId || ''));
    if (!op) return { statusCode: 404, json: { ok: false, code: 'NOT_FOUND', error: '未找到操作记录' } };
    if (op.actionType !== 'task_controlled_update' && op.actionType !== 'task_controlled_retry_side') {
      return {
        statusCode: 400,
        json: { ok: false, code: 'ROLLBACK_UNSUPPORTED_OP', error: '该操作类型不支持条件回退' }
      };
    }
    if (!op.before?.obsidian || !op.after?.obsidian) {
      return {
        statusCode: 400,
        json: { ok: false, code: 'ROLLBACK_UNAVAILABLE', error: '缺少 Obsidian 写前/写后快照' }
      };
    }
    try {
      const rb = rollbackControlledObsidianBlock({
        tasksDir,
        file: op.after.obsidian.file,
        lineNumber: op.after.obsidian.lineNumber,
        title: op.after.obsidian.title,
        expectedAfterHash: op.after.obsidian.blockHash,
        expectedBeforeHash: op.before.obsidian.blockHash,
        restoreBlockLines: op.before.obsidian.blockLines,
        beforeCommitHook: customRollbackHook,
        staleLockMs,
        nowMsFn: () => nowFn().getTime()
      });
      store.updateOperation(op.opId, {
        status: 'rolled_back',
        partialFailed: false,
        canUndo: false,
        rolledBack: true,
        rollbackOutcome: rb.outcome
      });
      return {
        statusCode: 200,
        json: {
          ok: true,
          rollbackOutcome: rb.outcome,
          message: '已核对写后哈希并安全回退任务页至写前状态'
        }
      };
    } catch (err) {
      return {
        statusCode: err?.statusCode || 409,
        json: {
          ok: false,
          code: err?.code || 'ROLLBACK_SKIPPED_CONFLICT',
          rollbackOutcome: err?.rollbackOutcome || 'skipped_conflict',
          error: err instanceof Error ? err.message : String(err)
        }
      };
    }
  }

  /**
   * R2-3 safe undo for task_controlled_update with 207 PARTIAL_UNDO_FAILED parity:
   * marks Obsidian restored on the original op so retry restores ONLY Reminders cleanly.
   */
  async function undoControlledUpdate(op) {
    if (!op) {
      throw Object.assign(new Error('未找到操作记录'), { statusCode: 404, code: 'NOT_FOUND' });
    }
    if (op.undone) {
      throw Object.assign(new Error('该操作已撤销'), { statusCode: 409, code: 'ALREADY_UNDONE' });
    }

    const didObs = Boolean(
      op.perSideResult?.obsidian === 'updated_and_verified' && op.before?.obsidian && op.after?.obsidian
    );
    const didRem = Boolean(
      op.perSideResult?.reminders === 'updated_and_verified' && op.before?.reminder && op.after?.reminder
    );
    if (!didObs && !didRem) {
      throw Object.assign(new Error('该记录无可撤销的剩余变更'), { statusCode: 400, code: 'UNDO_NOTHING_LEFT' });
    }

    let relocatedObs = null;
    if (didObs) {
      const filePath = resolveAllowedTaskFile(op.after.obsidian.file, tasksDir);
      relocatedObs = locateTaskBlockByHashOrLine(filePath, {
        lineNumber: op.after.obsidian.lineNumber,
        title: op.after.obsidian.title,
        expectedBlockHash: op.after.obsidian.blockHash
      });
      if (!relocatedObs || relocatedObs.blockHash !== op.after.obsidian.blockHash) {
        throw Object.assign(new Error('Obsidian 任务在操作后已被外部修改，已阻止撤销以防覆盖新内容'), {
          statusCode: 409,
          code: 'UNDO_EXTERNAL_MODIFIED'
        });
      }
    }

    let liveRem = null;
    if (didRem) {
      const fresh = await fetchFreshTaskSnapshot();
      liveRem = fresh._jumpWhitelist?.remindersRaw?.get(op.after.reminder.id) || null;
      if (!liveRem) {
        throw Object.assign(new Error('目标提醒已不存在'), { statusCode: 404, code: 'UNDO_REMINDER_MISSING' });
      }
      if (reminderSnapshotHash(liveRem) !== op.after.reminderHash) {
        throw Object.assign(new Error('Mac 提醒在操作后已被外部修改，已阻止撤销以防覆盖新内容'), {
          statusCode: 409,
          code: 'UNDO_EXTERNAL_MODIFIED'
        });
      }
    }

    const restoredPerSide = {};
    if (didObs) {
      rollbackControlledObsidianBlock({
        tasksDir,
        file: op.after.obsidian.file,
        lineNumber: relocatedObs.lineNumber,
        title: op.after.obsidian.title,
        expectedAfterHash: op.after.obsidian.blockHash,
        expectedBeforeHash: op.before.obsidian.blockHash,
        restoreBlockLines: op.before.obsidian.blockLines,
        staleLockMs,
        nowMsFn: () => nowFn().getTime()
      });
      restoredPerSide.obsidian = 'restored_and_verified';
    }

    let remRestoreErr = null;
    if (didRem) {
      try {
        await reminderWriteFn(
          {
            listName: remindersListName,
            op: 'update',
            id: op.before.reminder.id,
            expectedName: liveRem.name,
            setCompleted: Boolean(op.before.reminder.completed),
            setBody: op.before.reminder.body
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
      const partialUndoOp = store.recordOperation({
        actionType: 'undo',
        undoesOpId: op.opId,
        fieldLabel: `撤销·${op.fieldLabel || '受控任务更新'}`,
        title: op.title,
        project: op.project,
        targetSide: 'both',
        perSideResult: restoredPerSide,
        status: 'partial_failed',
        error: remRestoreErr,
        canUndo: false,
        undone: false
      });
      store.updateOperation(op.opId, {
        perSideResult: {
          ...(op.perSideResult || {}),
          ...(didObs ? { obsidian: 'restored_and_verified' } : {})
        },
        partialFailed: true,
        canUndo: true,
        undone: false
      });
      throw Object.assign(
        new Error(
          `部分撤销：${didObs ? '任务页已安全还原，但 ' : ''}Mac 提醒还原失败（${remRestoreErr}），可再次点击「安全撤销」仅补还原提醒`
        ),
        {
          statusCode: 207,
          code: 'PARTIAL_UNDO_FAILED',
          partialFailed: true,
          failedSide: 'reminders',
          perSideResult: restoredPerSide,
          opId: op.opId,
          undoOpId: partialUndoOp.opId,
          canUndo: true
        }
      );
    }

    const undoOp = store.recordOperation({
      actionType: 'undo',
      undoesOpId: op.opId,
      fieldLabel: `撤销·${op.fieldLabel || '受控任务更新'}`,
      title: op.title,
      project: op.project,
      targetSide: didObs && didRem ? 'both' : didObs ? 'obsidian' : 'reminders',
      perSideResult: restoredPerSide,
      status: 'succeeded',
      canUndo: false,
      undone: false
    });
    store.updateOperation(op.opId, {
      perSideResult: { ...(op.perSideResult || {}), ...restoredPerSide },
      partialFailed: false,
      undone: true,
      undoneByOpId: undoOp.opId,
      canUndo: false
    });

    return {
      ok: true,
      undoOpId: undoOp.opId,
      perSideResult: restoredPerSide,
      message:
        didObs && didRem
          ? '已安全撤销双端（任务页与 Mac 提醒）受控变更并回读确认'
          : didObs
            ? '已安全撤销任务页受控变更并回读确认'
            : '已安全补还原 Mac 提醒并回读确认'
    };
  }

  return {
    isEnabled,
    getWriteCapabilities,
    createTask,
    updateTask,
    rollbackUpdate,
    undoControlledUpdate,
    setBeforeWriteCommitHook(fn) {
      customWriteHook = fn;
    },
    setBeforeRollbackCommitHook(fn) {
      customRollbackHook = fn;
    }
  };
}
