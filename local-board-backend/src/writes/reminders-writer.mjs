import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { promisify } from 'node:util';
import { APP_EXECUTABLE_PATH, REMINDERS_LIST_NAME, REMINDERS_TIMEOUT_MS } from '../config.mjs';
import { normalizeReminderRecord } from '../sources/reminders.mjs';

const execFileAsync = promisify(execFile);

// 仅修改指定清单内唯一 ID 提醒的允许字段（绝不删除、绝不擅自设置闹钟），写后按同一 ID 立即回读。
const JXA_EVENTKIT_WRITE = `
ObjC.import("Foundation");
ObjC.import("EventKit");
function fmtRem(r) {
  var dc = r.dueDateComponents;
  var due = null;
  if (dc && !dc.isNil()) {
    var y = Number(dc.year), m = Number(dc.month), d = Number(dc.day);
    var h = Number(dc.hour), mn = Number(dc.minute);
    if (y > 0 && y < 9999 && m > 0 && d > 0) {
      var hasTime = h >= 0 && h < 24 && mn >= 0 && mn < 60;
      due = { y: y, m: m, d: d, h: hasTime ? h : null, mn: hasTime ? mn : null, hasTime: hasTime };
    }
  }
  var alarmIso = null;
  var alarms = r.alarms;
  if (alarms && !alarms.isNil() && Number(alarms.count) > 0) {
    var a0 = alarms.objectAtIndex(0);
    var ad = a0.absoluteDate;
    if (ad && !ad.isNil()) alarmIso = new Date(Number(ad.timeIntervalSince1970) * 1000).toISOString();
  }
  var mod = r.lastModifiedDate;
  var comp = r.completionDate;
  return {
    id: "x-apple-reminder://" + ObjC.unwrap(r.calendarItemIdentifier),
    name: ObjC.unwrap(r.title) || "",
    completed: Boolean(r.completed),
    body: r.notes && !r.notes.isNil() ? ObjC.unwrap(r.notes) : "",
    dueComponents: due,
    remindMeDate: alarmIso,
    modificationDate: mod && !mod.isNil() ? new Date(Number(mod.timeIntervalSince1970) * 1000).toISOString() : null,
    completionDate: comp && !comp.isNil() ? new Date(Number(comp.timeIntervalSince1970) * 1000).toISOString() : null
  };
}
function makeYmdComponents(ymd) {
  var parts = String(ymd).split("-");
  if (parts.length !== 3) return null;
  var dc = $.NSDateComponents.alloc.init;
  dc.calendar = $.NSCalendar.calendarWithIdentifier($.NSCalendarIdentifierGregorian);
  dc.timeZone = $.NSTimeZone.timeZoneWithName("Asia/Shanghai");
  dc.year = Number(parts[0]);
  dc.month = Number(parts[1]);
  dc.day = Number(parts[2]);
  return dc;
}
function run(argv) {
  var patch = JSON.parse(argv[0]);
  var status = Number($.EKEventStore.authorizationStatusForEntityType($.EKEntityTypeReminder));
  if (status !== 3) return JSON.stringify({ ok: false, error: "permission_denied", authStatus: status });
  var store = $.EKEventStore.alloc.init;
  var cals = store.calendarsForEntityType($.EKEntityTypeReminder);
  var targetCal = null;
  for (var i = 0; i < Number(cals.count); i++) {
    var c = cals.objectAtIndex(i);
    if (ObjC.unwrap(c.title) === patch.listName) { targetCal = c; break; }
  }
  if (!targetCal) {
    if (patch.op === "create" && patch.createListIfMissing === true) {
      var defCal = store.defaultCalendarForNewReminders();
      if (!defCal || defCal.isNil() || !defCal.source || defCal.source.isNil()) {
        return JSON.stringify({ ok: false, error: "no_default_source" });
      }
      var newCal = $.EKCalendar.calendarForEntityTypeEventStore($.EKEntityTypeReminder, store);
      newCal.title = patch.listName;
      newCal.source = defCal.source;
      var calErr = Ref();
      if (!store.saveCalendarCommitError(newCal, true, calErr)) {
        return JSON.stringify({ ok: false, error: "create_list_failed" });
      }
      targetCal = newCal;
    } else {
      return JSON.stringify({ ok: false, error: "list_not_found" });
    }
  }

  if (patch.op === "create") {
    var name = String(patch.setName || "").trim();
    if (!name) return JSON.stringify({ ok: false, error: "missing_name" });
    var pred = store.predicateForRemindersInCalendars($.NSArray.arrayWithObject(targetCal));
    var done = false, existingItem = null, t0 = Date.now();
    store.fetchRemindersMatchingPredicateCompletion(pred, function(rems) {
      if (rems && !rems.isNil()) {
        for (var j = 0; j < Number(rems.count); j++) {
          var cand = rems.objectAtIndex(j);
          if (ObjC.unwrap(cand.title) === name) { existingItem = cand; break; }
        }
      }
      done = true;
    });
    while (!done && Date.now() - t0 < 8000) $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.02));
    if (existingItem) {
      if (patch.idempotent === true) {
        return JSON.stringify({ ok: true, op: "create", alreadyExists: true, reminder: fmtRem(existingItem) });
      }
      return JSON.stringify({ ok: false, error: "duplicate_title" });
    }
    var nr = $.EKReminder.reminderWithEventStore(store);
    nr.calendar = targetCal;
    nr.title = name;
    if (typeof patch.setBody === "string") nr.notes = patch.setBody;
    if (patch.setDueDate) nr.dueDateComponents = makeYmdComponents(patch.setDueDate);
    var errPtr = Ref();
    var ok = store.saveReminderCommitError(nr, true, errPtr);
    if (!ok) return JSON.stringify({ ok: false, error: "save_failed" });
    var rb = store.calendarItemWithIdentifier(nr.calendarItemIdentifier);
    return JSON.stringify({ ok: true, op: "create", reminder: fmtRem(rb && !rb.isNil() ? rb : nr) });
  }

  if (patch.op === "update") {
    var rawId = String(patch.id || "");
    if (rawId.indexOf("x-apple-reminder://") !== 0) return JSON.stringify({ ok: false, error: "invalid_id" });
    var cleanId = rawId.slice("x-apple-reminder://".length);
    var item = store.calendarItemWithIdentifier(cleanId);
    if (!item || item.isNil()) return JSON.stringify({ ok: false, error: "reminder_not_found" });
    if (ObjC.unwrap(item.calendar.calendarIdentifier) !== ObjC.unwrap(targetCal.calendarIdentifier)) {
      return JSON.stringify({ ok: false, error: "calendar_mismatch" });
    }
    var beforeObj = fmtRem(item);
    if (patch.expectedName !== undefined && patch.expectedName !== null && beforeObj.name !== patch.expectedName) {
      return JSON.stringify({ ok: false, error: "snapshot_mismatch", actualName: beforeObj.name });
    }
    if (typeof patch.setName === "string") item.title = patch.setName;
    if (typeof patch.setCompleted === "boolean") {
      item.completed = patch.setCompleted;
      if (patch.setCompleted) {
        if (!item.completionDate || item.completionDate.isNil()) item.completionDate = $.NSDate.date;
      } else {
        item.completionDate = $();
      }
    }
    if (typeof patch.setBody === "string") item.notes = patch.setBody;
    if (patch.clearDueDate === true) {
      item.dueDateComponents = $();
    } else if (typeof patch.setDueDate === "string" && patch.setDueDate) {
      item.dueDateComponents = makeYmdComponents(patch.setDueDate);
    }
    var errPtr2 = Ref();
    var ok2 = store.saveReminderCommitError(item, true, errPtr2);
    if (!ok2) return JSON.stringify({ ok: false, error: "save_failed" });
    var fresh = $.EKEventStore.alloc.init;
    var rb2 = fresh.calendarItemWithIdentifier(cleanId);
    return JSON.stringify({ ok: true, op: "update", before: beforeObj, after: fmtRem(rb2 && !rb2.isNil() ? rb2 : item) });
  }
  return JSON.stringify({ ok: false, error: "unsupported_op" });
}
`;

export function updateReminderBodyOwner(body, newOwner) {
  const cleanOwner = String(newOwner || '').trim();
  const text = String(body || '');
  if (!cleanOwner) return text;
  if (/(?:^|[。\n])\s*(?:当前)?(?:处理人|负责人)[:：]\s*[^。；;\n]+/.test(text)) {
    return text.replace(
      /(^|[。\n])(\s*(?:当前)?(?:处理人|负责人)[:：]\s*)([^。；;\n]+)/,
      `$1$2${cleanOwner}`
    );
  }
  return text ? `处理人：${cleanOwner}。${text}` : `处理人：${cleanOwner}。`;
}

export function buildNormalizedReminderTitle(project, taskTitle) {
  const shortProj = String(project || '待办').replace(/待办$/, '').trim();
  const cleanT = String(taskTitle || '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/。$/, '')
    .trim();
  const maxBodyLen = 64;
  const trimmed = cleanT.length > maxBodyLen ? `${cleanT.slice(0, maxBodyLen)}…` : cleanT;
  return `${shortProj}｜${trimmed}`;
}

export async function executeReminderWrite(
  patch,
  {
    allowedListName = REMINDERS_LIST_NAME,
    timeoutMs = REMINDERS_TIMEOUT_MS,
    execFn = execFileAsync,
    useNativeApp = Boolean(process.env.BOARD_APP_LAUNCHED === '1') && fs.existsSync(APP_EXECUTABLE_PATH)
  } = {}
) {
  if (!patch || patch.listName !== allowedListName) {
    throw Object.assign(new Error(`仅允许写入指定清单「${allowedListName}」`), {
      statusCode: 403,
      code: 'FORBIDDEN_LIST'
    });
  }
  if (!['update', 'create'].includes(patch.op)) {
    throw Object.assign(new Error('禁止的提醒写操作（严禁删除提醒）'), {
      statusCode: 403,
      code: 'FORBIDDEN_OP'
    });
  }
  if (patch.op === 'update' && !/^x-apple-reminder:\/\/[A-Za-z0-9-]+$/.test(String(patch.id || ''))) {
    throw Object.assign(new Error('提醒 ID 格式无效'), { statusCode: 400, code: 'INVALID_ID' });
  }
  if (process.env.WORKBOARD_DISABLE_REAL_REMINDERS === '1' && execFn === execFileAsync) {
    throw Object.assign(new Error('测试隔离模式已禁用真实 Mac 提醒写入（WORKBOARD_DISABLE_REAL_REMINDERS=1）'), {
      statusCode: 403,
      code: 'permission_denied',
      disabledByEnv: true
    });
  }

  let stdout;
  if (useNativeApp && execFn === execFileAsync) {
    // Native swift helper reads JSON from stdin via spawn/execFile input
    const res = await new Promise((resolve, reject) => {
      const child = execFile(
        APP_EXECUTABLE_PATH,
        ['--reminders-write'],
        { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
        (err, out, serr) => {
          if (err) reject(Object.assign(err, { stderr: serr }));
          else resolve({ stdout: out, stderr: serr });
        }
      );
      child.stdin.end(JSON.stringify(patch));
    });
    stdout = res.stdout;
  } else {
    const res = await execFn('osascript', ['-l', 'JavaScript', '-e', JXA_EVENTKIT_WRITE, JSON.stringify(patch)], {
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024
    });
    stdout = res.stdout;
  }

  const parsed = JSON.parse(String(stdout || '').trim());
  if (!parsed.ok) {
    const code = parsed.error || 'write_failed';
    const statusCode =
      code === 'snapshot_mismatch' || code === 'duplicate_title'
        ? 409
        : code === 'permission_denied' || code === 'calendar_mismatch'
          ? 403
          : code === 'reminder_not_found'
            ? 404
            : 500;
    throw Object.assign(new Error(`Mac 提醒写入失败：${code}${parsed.detail ? ` (${parsed.detail})` : ''}`), {
      statusCode,
      code,
      raw: parsed
    });
  }

  if (parsed.op === 'create') {
    return {
      ok: true,
      op: 'create',
      alreadyExists: Boolean(parsed.alreadyExists),
      after: normalizeReminderRecord(parsed.reminder)
    };
  }
  return {
    ok: true,
    op: 'update',
    before: normalizeReminderRecord(parsed.before),
    after: normalizeReminderRecord(parsed.after)
  };
}

const JXA_EVENTKIT_AUTH_STATUS = `
ObjC.import("EventKit");
function run() {
  var status = Number($.EKEventStore.authorizationStatusForEntityType($.EKEntityTypeReminder));
  return JSON.stringify({ ok: true, authStatus: status, authorized: status === 3 });
}
`;

export async function probeRemindersAuthStatus({
  timeoutMs = 5000,
  execFn = execFileAsync
} = {}) {
  if (process.platform !== 'darwin' && execFn === execFileAsync) {
    return { ok: false, platform: process.platform, authStatus: null, authorized: false, reason: 'non_macos' };
  }
  if (process.env.WORKBOARD_DISABLE_REAL_REMINDERS === '1' && execFn === execFileAsync) {
    return { ok: false, platform: process.platform, authStatus: 0, authorized: false, reason: 'disabled_by_env' };
  }
  try {
    const { stdout } = await execFn('osascript', ['-l', 'JavaScript', '-e', JXA_EVENTKIT_AUTH_STATUS], {
      timeout: timeoutMs,
      maxBuffer: 256 * 1024
    });
    const parsed = JSON.parse(String(stdout || '').trim());
    const authStatus = Number.isFinite(Number(parsed.authStatus)) ? Number(parsed.authStatus) : null;
    return {
      ok: true,
      platform: process.platform,
      authStatus,
      authorized: authStatus === 3
    };
  } catch (err) {
    return {
      ok: false,
      platform: process.platform,
      authStatus: null,
      authorized: false,
      reason: String(err?.message || err).slice(0, 120)
    };
  }
}
