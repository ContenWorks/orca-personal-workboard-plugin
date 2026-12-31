import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { promisify } from 'node:util';
import { APP_EXECUTABLE_PATH, REMINDERS_LIST_NAME, REMINDERS_TIMEOUT_MS } from '../config.mjs';
import { parseReminderDateInfo, toShanghaiDate, toShanghaiDateTime } from '../utils/dates.mjs';

const execFileAsync = promisify(execFile);

// 使用 macOS 原生 EventKit 只读获取提醒事项：~200ms 完成全列表读取，
// 精确区分全天截止日 (dueDateComponents) 与闹钟提醒时刻 (alarms)，且可直接识别 TCC 授权状态。
const JXA_EVENTKIT_READ = `
ObjC.import("Foundation");
ObjC.import("EventKit");
function run(argv) {
  var listName = argv[0];
  var t0 = Date.now();
  var status = Number($.EKEventStore.authorizationStatusForEntityType($.EKEntityTypeReminder));
  // 3 = EKAuthorizationStatusAuthorized / FullAccess
  if (status !== 3) {
    return JSON.stringify({ error: "permission_denied", authStatus: status });
  }
  var store = $.EKEventStore.alloc.init;
  var cals = store.calendarsForEntityType($.EKEntityTypeReminder);
  var target = null;
  var calCount = Number(cals.count);
  for (var i = 0; i < calCount; i++) {
    var c = cals.objectAtIndex(i);
    if (ObjC.unwrap(c.title) === listName) {
      target = c;
      break;
    }
  }
  if (!target) {
    return JSON.stringify({ error: "list_not_found", authStatus: status, listName: listName });
  }
  var pred = store.predicateForRemindersInCalendars($.NSArray.arrayWithObject(target));
  var done = false;
  var items = [];
  store.fetchRemindersMatchingPredicateCompletion(pred, function(rems) {
    if (rems && !rems.isNil()) {
      var n = Number(rems.count);
      for (var i = 0; i < n; i++) {
        var r = rems.objectAtIndex(i);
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
          if (ad && !ad.isNil()) {
            alarmIso = new Date(Number(ad.timeIntervalSince1970) * 1000).toISOString();
          }
        }
        var mod = r.lastModifiedDate;
        var comp = r.completionDate;
        items.push({
          id: "x-apple-reminder://" + ObjC.unwrap(r.calendarItemIdentifier),
          name: ObjC.unwrap(r.title) || "",
          completed: Boolean(r.completed),
          body: r.notes && !r.notes.isNil() ? ObjC.unwrap(r.notes) : "",
          dueComponents: due,
          remindMeDate: alarmIso,
          modificationDate: mod && !mod.isNil() ? new Date(Number(mod.timeIntervalSince1970) * 1000).toISOString() : null,
          completionDate: comp && !comp.isNil() ? new Date(Number(comp.timeIntervalSince1970) * 1000).toISOString() : null
        });
      }
    }
    done = true;
  });
  while (!done && Date.now() - t0 < 8000) {
    $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.02));
  }
  if (!done) {
    return JSON.stringify({ error: "timeout" });
  }
  return JSON.stringify({ ok: true, authStatus: status, listName: listName, items: items });
}
`;

const JXA_EVENTKIT_REQUEST_AUTH = `
ObjC.import("Foundation");
ObjC.import("EventKit");
function run() {
  var t0 = Date.now();
  var before = Number($.EKEventStore.authorizationStatusForEntityType($.EKEntityTypeReminder));
  if (before === 3) {
    return JSON.stringify({ ok: true, alreadyAuthorized: true, authStatus: 3 });
  }
  if (before === 1 || before === 2) {
    return JSON.stringify({ ok: false, error: "denied_or_restricted", authStatus: before });
  }
  var store = $.EKEventStore.alloc.init;
  var done = false;
  var granted = false;
  var errMsg = null;
  var cb = function(g, err) {
    granted = Boolean(g);
    if (err && !err.isNil()) {
      errMsg = ObjC.unwrap(err.localizedDescription);
    }
    done = true;
  };
  if (store.respondsToSelector("requestFullAccessToRemindersWithCompletion:")) {
    store.requestFullAccessToRemindersWithCompletion(cb);
  } else {
    store.requestAccessToEntityTypeCompletion($.EKEntityTypeReminder, cb);
  }
  while (!done && Date.now() - t0 < 45000) {
    $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.1));
  }
  var after = Number($.EKEventStore.authorizationStatusForEntityType($.EKEntityTypeReminder));
  if (!done) {
    return JSON.stringify({ ok: false, error: "timeout", authStatus: after });
  }
  return JSON.stringify({ ok: granted && after === 3, granted: granted, authStatus: after, errMsg: errMsg });
}
`;

export function extractReminderOwners(body) {
  const text = String(body || '');
  let m = text.match(/(?:^|[。\n])\s*(?:当前)?(?:处理人|负责人)[:：]\s*([^。；;\n]+)/);
  if (m) return splitReminderOwners(m[1]);
  m = text.match(/(?:^|[。\n])\s*([\u4e00-\u9fa5、]{2,12}?)负责/);
  if (m) return splitReminderOwners(m[1]);
  m = text.match(/^\s*([\u4e00-\u9fa5]{2,4})[:：]/);
  if (m) return splitReminderOwners(m[1]);
  return [];
}

function splitReminderOwners(raw) {
  const cleaned = String(raw || '')
    .replace(/（.*$/, '')
    .replace(/\(.*$/, '')
    .split(/[。；;，,]/)[0];
  return cleaned
    .split(/[、/]|和|与/)
    .map((x) => x.replace(/本人.*$/, '本人').trim())
    .filter((x) => x && !/^(未指定|待确认|待定|待指派)$/.test(x));
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function parseDueComponents(dc) {
  if (!dc || !dc.y || !dc.m || !dc.d) return null;
  const date = `${String(dc.y).padStart(4, '0')}-${pad2(dc.m)}-${pad2(dc.d)}`;
  if (dc.hasTime && dc.h !== null && dc.mn !== null) {
    const time = `${pad2(dc.h)}:${pad2(dc.mn)}`;
    return { date, time, isAllDay: false, display: `${date} ${time}` };
  }
  return { date, time: null, isAllDay: true, display: date };
}

export function normalizeReminderRecord(raw) {
  const name = String(raw.name || '');
  const hasProjectPrefix = name.includes('｜');
  const projectPrefix = hasProjectPrefix ? name.split('｜')[0].trim() : null;
  const shortTitle = hasProjectPrefix ? name.split('｜').slice(1).join('｜').trim() : name.trim();

  // 优先使用 EventKit 本地年月日组件（无时区漂移）；兼容 ISO 时间戳输入
  const compDue = parseDueComponents(raw.dueComponents);
  const alldayInfo = parseReminderDateInfo(raw.alldayDueDate);
  const dueInfo = parseReminderDateInfo(raw.dueDate);
  const remindInfo = parseReminderDateInfo(raw.remindMeDate);

  const effectiveDue = compDue || alldayInfo || dueInfo || null;
  const hasSeparateRemindTime = Boolean(
    remindInfo &&
      (!effectiveDue ||
        remindInfo.date !== effectiveDue.date ||
        (remindInfo.time && remindInfo.time !== effectiveDue.time))
  );

  return {
    id: String(raw.id || ''),
    name,
    projectPrefix,
    shortTitle,
    completed: Boolean(raw.completed),
    body: String(raw.body || ''),
    owners: extractReminderOwners(raw.body),
    dueDate: effectiveDue ? effectiveDue.date : null,
    dueDisplay: effectiveDue ? effectiveDue.display : null,
    dueIsAllDay: effectiveDue ? effectiveDue.isAllDay : null,
    remindDate: remindInfo ? remindInfo.date : null,
    remindDisplay: remindInfo ? remindInfo.display : null,
    hasSeparateRemindTime,
    modifiedAt: raw.modificationDate ? toShanghaiDateTime(raw.modificationDate) : null,
    completedDate: raw.completionDate ? toShanghaiDate(raw.completionDate) : null,
    titleAbnormal: /[\r\n]/.test(name) || name.length > 80
  };
}

function normalizeVerifiedAuthStatus(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 4 ? value : null;
}

export async function readMacReminders({
  listName = REMINDERS_LIST_NAME,
  timeoutMs = REMINDERS_TIMEOUT_MS,
  execFn = execFileAsync,
  now = new Date()
} = {}) {
  const started = Date.now();
  if (process.platform !== 'darwin' && execFn === execFileAsync) {
    return {
      status: {
        state: 'offline',
        label: '仅 macOS 可用',
        message: '当前非 macOS 环境，无法读取 Mac 提醒事项',
        updatedAt: now.toISOString(),
        durationMs: Date.now() - started
      },
      reminders: []
    };
  }
  if (process.env.WORKBOARD_DISABLE_REAL_REMINDERS === '1' && execFn === execFileAsync) {
    return {
      status: {
        state: 'permission_denied',
        label: '未授权',
        authStatus: 0,
        canRequestNativeAuth: true,
        message: 'Mac 提醒尚未授权（测试隔离模式未访问本机真实提醒）',
        updatedAt: now.toISOString(),
        durationMs: Date.now() - started
      },
      reminders: []
    };
  }

  try {
    const useNativeApp = Boolean(process.env.BOARD_APP_LAUNCHED === '1') && fs.existsSync(APP_EXECUTABLE_PATH) && execFn === execFileAsync;
    const { stdout } = useNativeApp
      ? await execFn(APP_EXECUTABLE_PATH, ['--reminders-read', listName], {
          timeout: timeoutMs,
          maxBuffer: 8 * 1024 * 1024
        })
      : await execFn('osascript', ['-l', 'JavaScript', '-e', JXA_EVENTKIT_READ, listName], {
          timeout: timeoutMs,
          maxBuffer: 8 * 1024 * 1024
        });
    const parsed = JSON.parse(String(stdout || '').trim());
    const executorLabel = useNativeApp
      ? `个人工作看板.app(pid=${process.pid}) -> EventKit`
      : `node(pid=${process.pid}, ppid=${process.ppid}) -> /usr/bin/osascript (EventKit)`;
    if (parsed.error === 'permission_denied') {
      const authStatus = normalizeVerifiedAuthStatus(parsed.authStatus);
      let message;
      if (authStatus === 0) {
        message =
          'Mac 提醒尚未授权（EventKit 状态码 0：未决定；当前由 node → osascript 执行 EventKit，首次请求前系统设置中可能尚未列出该条目，可在看板点击「请求提醒授权」主动触发原生弹窗）';
      } else if (authStatus === 2) {
        message = 'Mac 提醒权限已被拒绝（EventKit 状态码 2）；系统不再主动弹窗，请打开系统设置→隐私与安全性→提醒事项手动开启后刷新';
      } else if (authStatus === 1) {
        message = 'Mac 提醒权限受系统限制（EventKit 状态码 1），无法通过弹窗开启';
      } else {
        message = `Mac 提醒事项权限未授权（EventKit 状态码 ${parsed.authStatus}）`;
      }
      return {
        status: {
          state: 'permission_denied',
          label: authStatus === 0 ? '未授权' : '权限不足',
          authStatus,
          canRequestNativeAuth: authStatus === 0,
          executor: executorLabel,
          message,
          updatedAt: now.toISOString(),
          durationMs: Date.now() - started
        },
        reminders: []
      };
    }
    if (parsed.error === 'list_not_found') {
      const authStatus = normalizeVerifiedAuthStatus(parsed.authStatus);
      return {
        status: {
          state: 'error',
          code: 'list_not_found',
          label: '列表不存在',
          authStatus,
          canRequestNativeAuth: authStatus === 0,
          executor: executorLabel,
          message: `未找到 Mac 提醒列表「${listName}」`,
          updatedAt: now.toISOString(),
          durationMs: Date.now() - started
        },
        reminders: []
      };
    }
    if (parsed.error === 'timeout') {
      return {
        status: {
          state: 'timeout',
          label: '读取超时',
          message: 'EventKit 读取 Mac 提醒事项超时',
          updatedAt: now.toISOString(),
          durationMs: Date.now() - started
        },
        reminders: []
      };
    }

    const reminders = (parsed.items || []).map(normalizeReminderRecord);
    return {
      status: {
        state: 'ok',
        label: '已同步',
        authStatus: 3,
        canRequestNativeAuth: false,
        executor: executorLabel,
        message: `EventKit 只读读取 ${reminders.length} 条提醒（未完成 ${reminders.filter((r) => !r.completed).length}）`,
        updatedAt: now.toISOString(),
        durationMs: Date.now() - started,
        totalCount: reminders.length,
        openCount: reminders.filter((r) => !r.completed).length
      },
      reminders
    };
  } catch (err) {
    const msg = String((err && (err.stderr || err.message)) || err);
    const isPerm = /-1743|Not authorized|not permitted|permission|TCC|拒绝|权限/i.test(msg);
    const isTimeout = Boolean(err && (err.killed || err.code === 'ETIMEDOUT' || /timed out/i.test(msg)));
    return {
      status: {
        state: isPerm ? 'permission_denied' : isTimeout ? 'timeout' : 'error',
        label: isPerm ? '权限不足' : isTimeout ? '读取超时' : '读取异常',
        message: isPerm
          ? 'Mac 提醒事项权限不足，请在系统设置→隐私与安全性→提醒事项中授权后刷新'
          : isTimeout
            ? '读取 Mac 提醒事项超时'
            : `Mac 提醒读取失败：${msg.slice(0, 140)}`,
        updatedAt: now.toISOString(),
        durationMs: Date.now() - started
      },
      reminders: []
    };
  }
}

let authRequestInflight = null;

/**
 * 仅在用户主动点击看板按钮时调用：从当前实际执行 EventKit 的进程链触发一次原生提醒事项授权请求。
 * 不代点、不绕过 TCC、不重置权限、不修改任何待办。
 */
export async function requestMacRemindersAuth({
  timeoutMs = 50_000,
  execFn = execFileAsync
} = {}) {
  if (process.platform !== 'darwin' && execFn === execFileAsync) {
    return { ok: false, statusCode: 400, error: '当前非 macOS 环境，无法触发提醒事项授权' };
  }
  if (process.env.WORKBOARD_DISABLE_REAL_REMINDERS === '1' && execFn === execFileAsync) {
    return {
      ok: false,
      statusCode: 403,
      code: 'REMINDERS_DISABLED_BY_ENV',
      authStatus: 0,
      disabledByEnv: true,
      error: '测试隔离模式已禁用真实 Mac 提醒原生授权弹窗（WORKBOARD_DISABLE_REAL_REMINDERS=1）'
    };
  }
  if (authRequestInflight && execFn === execFileAsync) {
    return authRequestInflight;
  }

  const run = (async () => {
    try {
      const { stdout } = await execFn('osascript', ['-l', 'JavaScript', '-e', JXA_EVENTKIT_REQUEST_AUTH], {
        timeout: timeoutMs,
        maxBuffer: 1024 * 1024
      });
      const parsed = JSON.parse(String(stdout || '').trim());
      if (parsed.ok) {
        return {
          ok: true,
          authStatus: parsed.authStatus ?? 3,
          alreadyAuthorized: Boolean(parsed.alreadyAuthorized),
          message: parsed.alreadyAuthorized
            ? 'Mac 提醒事项已授权，正在刷新数据'
            : 'Mac 提醒事项授权已通过，正在刷新数据'
        };
      }
      if (parsed.error === 'denied_or_restricted') {
        return {
          ok: false,
          statusCode: 403,
          authStatus: parsed.authStatus,
          error:
            parsed.authStatus === 2
              ? '提醒事项权限已被拒绝（状态码 2），系统不会再次弹窗；请点「打开系统设置」手动开启。'
              : `提醒事项权限受系统限制（状态码 ${parsed.authStatus}），无法通过弹窗开启。`
        };
      }
      if (parsed.error === 'timeout') {
        return {
          ok: false,
          statusCode: 408,
          authStatus: parsed.authStatus ?? 0,
          pending: true,
          error: '等待原生授权弹窗响应超时；若弹窗仍在屏幕中，请点击允许后再点看板刷新。'
        };
      }
      return {
        ok: false,
        statusCode: 403,
        authStatus: parsed.authStatus ?? 0,
        error: parsed.errMsg
          ? `未获得提醒事项授权（状态码 ${parsed.authStatus ?? 0}）：${parsed.errMsg}`
          : `未获得提醒事项授权（当前状态码 ${parsed.authStatus ?? 0}）；若弹窗未出现，可点「打开系统设置」核对提醒事项权限列表。`
      };
    } catch (err) {
      const msg = String((err && (err.stderr || err.message)) || err);
      return {
        ok: false,
        statusCode: 500,
        error: `触发提醒事项原生授权请求失败：${msg.slice(0, 140)}`
      };
    }
  })();

  if (execFn === execFileAsync) {
    authRequestInflight = run.finally(() => {
      authRequestInflight = null;
    });
    return authRequestInflight;
  }
  return run;
}
