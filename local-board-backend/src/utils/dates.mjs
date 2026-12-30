import { TIMEZONE } from '../config.mjs';

const dtfDate = new Intl.DateTimeFormat('en-CA', {
  timeZone: TIMEZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit'
});

const dtfDateTime = new Intl.DateTimeFormat('sv-SE', {
  timeZone: TIMEZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false
});

const dtfTime = new Intl.DateTimeFormat('en-GB', {
  timeZone: TIMEZONE,
  hour: '2-digit',
  minute: '2-digit',
  hour12: false
});

const dtfWeekday = new Intl.DateTimeFormat('zh-CN', {
  timeZone: TIMEZONE,
  weekday: 'short'
});

export function todayShanghai(now = new Date()) {
  return dtfDate.format(now);
}

export function toShanghaiDate(input) {
  if (!input) return null;
  const d = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(d.getTime())) return null;
  return dtfDate.format(d);
}

export function toShanghaiDateTime(input) {
  if (!input) return null;
  const d = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(d.getTime())) return null;
  return dtfDateTime.format(d).replace('T', ' ');
}

export function toShanghaiTime(input) {
  if (!input) return null;
  const d = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(d.getTime())) return null;
  return dtfTime.format(d);
}

/**
 * 判断 Apple Reminders 返回的 ISO 时间在 Asia/Shanghai 下是否包含非零点时刻。
 */
export function parseReminderDateInfo(isoStr) {
  if (!isoStr) return null;
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return null;
  const ymd = toShanghaiDate(d);
  const hm = toShanghaiTime(d);
  const isAllDay = hm === '00:00' || hm === '24:00';
  return {
    iso: d.toISOString(),
    date: ymd,
    time: isAllDay ? null : hm,
    isAllDay,
    display: isAllDay ? ymd : `${ymd} ${hm}`
  };
}

/**
 * 计算两个 YYYY-MM-DD 之间的自然日差 (a - b)
 */
export function diffCalendarDays(ymdA, ymdB) {
  if (!ymdA || !ymdB) return null;
  const [ya, ma, da] = ymdA.split('-').map(Number);
  const [yb, mb, db] = ymdB.split('-').map(Number);
  if (!ya || !ma || !da || !yb || !mb || !db) return null;
  const utcA = Date.UTC(ya, ma - 1, da);
  const utcB = Date.UTC(yb, mb - 1, db);
  return Math.round((utcA - utcB) / 86_400_000);
}

export function classifyDueBucket(dueDateYmd, todayYmd) {
  if (!dueDateYmd) return 'none';
  const diff = diffCalendarDays(dueDateYmd, todayYmd);
  if (diff === null) return 'none';
  if (diff < 0) return 'overdue';
  if (diff === 0) return 'today';
  if (diff <= 7) return 'week';
  return 'later';
}

export function formatDueBadge(dueDateYmd, todayYmd) {
  if (!dueDateYmd) return { bucket: 'none', label: '无截止日', diffDays: null };
  const diff = diffCalendarDays(dueDateYmd, todayYmd);
  if (diff < 0) return { bucket: 'overdue', label: `逾期 ${Math.abs(diff)} 天`, diffDays: diff };
  if (diff === 0) return { bucket: 'today', label: '今日截止', diffDays: 0 };
  if (diff === 1) return { bucket: 'week', label: `明日 ${dueDateYmd.slice(5)}`, diffDays: 1 };
  if (diff <= 7) {
    const d = new Date(`${dueDateYmd}T12:00:00+08:00`);
    const wd = dtfWeekday.format(d);
    return { bucket: 'week', label: `${wd} ${dueDateYmd.slice(5)}`, diffDays: diff };
  }
  return { bucket: 'later', label: dueDateYmd.slice(5), diffDays: diff };
}

export function formatRelativeStamp(isoOrMs, now = new Date()) {
  if (!isoOrMs) return '未知';
  const d = isoOrMs instanceof Date ? isoOrMs : new Date(isoOrMs);
  if (Number.isNaN(d.getTime())) return '未知';
  const diffMs = now.getTime() - d.getTime();
  const today = todayShanghai(now);
  const ymd = toShanghaiDate(d);
  const hm = toShanghaiTime(d);
  if (diffMs >= 0 && diffMs < 60_000) return `刚刚 · ${hm}`;
  if (diffMs >= 0 && diffMs < 3_600_000) return `${Math.floor(diffMs / 60_000)} 分钟前 · ${hm}`;
  if (ymd === today) return `今天 ${hm}`;
  if (diffCalendarDays(today, ymd) === 1) return `昨天 ${hm}`;
  return `${ymd.slice(5)} ${hm}`;
}

export function parseNoteTimestamp(text) {
  const m = String(text || '').match(/^(\d{4}-\d{2}-\d{2})(?:\s+(\d{2}:\d{2})(?:[–—-]\d{2}:\d{2})?)?/);
  if (!m) return null;
  const date = m[1];
  const time = m[2] || null;
  const sortKey = `${date}T${time || '00:00'}:00+08:00`;
  const ms = Date.parse(sortKey);
  return {
    date,
    time,
    label: time ? `${date} ${time}` : date,
    ms: Number.isNaN(ms) ? 0 : ms
  };
}
