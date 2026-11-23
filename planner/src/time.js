'use strict';
// 时区工具：所有时刻以 UTC 毫秒保存，日期以 'YYYY-MM-DD'、钟点以 'HH:MM' 表示，
// 依赖 Intl 的 IANA 时区数据处理跨日与夏令时。

const DAY_MS = 86400000;
const fmtCache = new Map();

function formatter(tz) {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
    fmtCache.set(tz, f);
  }
  return f;
}

function isValidTimeZone(tz) {
  if (typeof tz !== 'string' || !tz) return false;
  try { formatter(tz); return true; } catch { return false; }
}

function localParts(ms, tz) {
  const p = {};
  for (const { type, value } of formatter(tz).formatToParts(new Date(ms))) p[type] = value;
  const y = +p.year, mo = +p.month, d = +p.day, h = +p.hour, mi = +p.minute, s = +p.second;
  return {
    y, mo, d, h, mi, s,
    date: `${p.year}-${p.month}-${p.day}`,
    time: `${p.hour}:${p.minute}`,
  };
}

function offsetMs(ms, tz) {
  const t = Math.floor(ms / 1000) * 1000;
  const p = localParts(t, tz);
  return Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s) - t;
}

function parseDate(date) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date || '');
  if (!m) throw new Error(`无效日期：${date}`);
  return [+m[1], +m[2], +m[3]];
}

function parseTime(time) {
  const m = /^(\d{2}):(\d{2})$/.exec(time || '');
  if (!m || +m[1] > 23 || +m[2] > 59) throw new Error(`无效时间：${time}`);
  return [+m[1], +m[2]];
}

function isValidDate(date) {
  try {
    const [y, m, d] = parseDate(date);
    const t = new Date(Date.UTC(y, m - 1, d));
    return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
  } catch { return false; }
}

function isValidTime(time) {
  try { parseTime(time); return true; } catch { return false; }
}

// 把某时区的墙上时间转换为 UTC 毫秒。
// 夏令时跳过的时刻（不存在）向后顺延；重复的时刻取较早的一次。
function zonedToMs(date, time, tz) {
  const [y, mo, d] = parseDate(date);
  const [h, mi] = parseTime(time);
  const naive = Date.UTC(y, mo - 1, d, h, mi);
  const candidates = [...new Set([offsetMs(naive - DAY_MS, tz), offsetMs(naive + DAY_MS, tz)])]
    .map((o) => naive - o)
    .filter((t) => { const p = localParts(t, tz); return p.date === date && p.time === time; })
    .sort((a, b) => a - b);
  if (candidates.length) return candidates[0];
  return naive - offsetMs(naive - DAY_MS, tz);
}

function addDays(date, n) {
  const [y, m, d] = parseDate(date);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

function diffDays(a, b) {
  const [y1, m1, d1] = parseDate(a);
  const [y2, m2, d2] = parseDate(b);
  return Math.round((Date.UTC(y2, m2 - 1, d2) - Date.UTC(y1, m1 - 1, d1)) / DAY_MS);
}

// 0 = 周日 … 6 = 周六
function weekday(date) {
  const [y, m, d] = parseDate(date);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

function startOfDayMs(date, tz) { return zonedToMs(date, '00:00', tz); }

function minutesOfTime(time) { const [h, m] = parseTime(time); return h * 60 + m; }

module.exports = {
  DAY_MS, isValidTimeZone, localParts, offsetMs, zonedToMs, addDays, diffDays, weekday,
  startOfDayMs, isValidDate, isValidTime, minutesOfTime,
};
