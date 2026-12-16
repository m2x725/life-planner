// ===== 1. 时间工具（来自旧版 planner/src/time.js，未改动）=====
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

const T = { DAY_MS, isValidTimeZone, localParts, offsetMs, zonedToMs, addDays, diffDays, weekday, startOfDayMs, isValidDate, isValidTime, minutesOfTime };

// ===== 2. 排程算法（来自旧版 planner/src/planner.js；只改了习惯默认阶段和调整来源两处）=====
// 确定性规划器（纯函数）：输入当前时刻与全部数据，输出每日容量、各任务分配、习惯安排与风险。
// 这里只做规则内的即时计算，不做任何 AI 判断；工作量估算由 AI 写进数据。


const MIN = 60000;
const OPEN_END = '9999-12-31'; // 没写结束日期的习惯一直有效
const MAX_HORIZON_DAYS = 366;

function sum(arr) { return arr.reduce((a, b) => a + b, 0); }

// 区间并集长度（分钟），只计算 [from, to) 内的部分，避免重叠事项重复扣除。
function unionMinutes(intervals, from, to) {
  const clipped = intervals
    .map(([a, b]) => [Math.max(a, from), Math.min(b, to)])
    .filter(([a, b]) => b > a)
    .sort((x, y) => x[0] - y[0]);
  let total = 0, curA = null, curB = null;
  for (const [a, b] of clipped) {
    if (curB === null || a > curB) {
      if (curB !== null) total += curB - curA;
      curA = a; curB = b;
    } else if (b > curB) curB = b;
  }
  if (curB !== null) total += curB - curA;
  return total / MIN;
}

function eventOccursOn(ev, date) {
  if (date < ev.start_date) return false;
  if (ev.until_date && date > ev.until_date) return false;
  if (ev.recurrence === 'none') return date === ev.start_date;
  if (ev.recurrence === 'daily') return true;
  if (ev.recurrence === 'weekly') return (ev.weekdays || []).includes(T.weekday(date));
  return false;
}

function eventBlocks(events, fromDate, toDate) {
  const blocks = [];
  for (const ev of events) {
    for (let d = fromDate; d <= toDate; d = T.addDays(d, 1)) {
      if (!eventOccursOn(ev, d)) continue;
      const start = T.zonedToMs(d, ev.start_time, ev.tz);
      const endDate = ev.end_time <= ev.start_time ? T.addDays(d, 1) : d;
      const end = T.zonedToMs(endDate, ev.end_time, ev.tz);
      blocks.push({
        eventId: ev.id, title: ev.title, tentative: !!ev.tentative,
        start, end,
        blockStart: start - (ev.prep_minutes + ev.travel_to_minutes) * MIN,
        blockEnd: end + ev.travel_back_minutes * MIN,
      });
    }
  }
  return blocks;
}

function habitPhase(h) {
  const end = h.phase_end || OPEN_END;
  return { start: h.phase_start, end, defaultPhase: false };
}

function habitScheduledOn(h, date) {
  if (h.status !== 'active') return false;
  const ph = habitPhase(h);
  if (date < ph.start || date > ph.end) return false;
  if (h.frequency === 'daily') return true;
  if (h.frequency === 'weekdays') return (h.weekdays || []).includes(T.weekday(date));
  if (h.frequency === 'every_n_days') return T.diffDays(ph.start, date) % Math.max(1, h.interval_days || 1) === 0;
  return false;
}

// 整数分钟的“注水”均分：在各日可用量 avail 内尽量平均地放入 R 分钟。
function levelFill(avail, R) {
  const total = sum(avail);
  if (total <= R) return { alloc: avail.slice(), shortfall: R - total };
  let lo = 0, hi = Math.max(0, ...avail);
  while (lo < hi) {
    const mid = Math.floor((lo + hi + 1) / 2);
    if (sum(avail.map((a) => Math.min(a, mid))) <= R) lo = mid; else hi = mid - 1;
  }
  const alloc = avail.map((a) => Math.min(a, lo));
  let rem = R - sum(alloc);
  for (let i = 0; i < alloc.length && rem > 0; i++) {
    if (avail[i] > alloc[i]) { alloc[i]++; rem--; }
  }
  return { alloc, shortfall: 0 };
}

function computePlan(input) {
  const { now, settings } = input;
  const tz = settings.timezone;
  const nowLocal = T.localParts(now, tz);
  const today = nowLocal.date;
  const out = {
    generatedAt: new Date(now).toISOString(), timezone: tz, today, nowLocal: `${nowLocal.date} ${nowLocal.time}`,
    configured: !!settings.configured, days: [], tasks: [], habits: [], warnings: [], assumptions: [], sleep: null,
  };
  const tasks = input.tasks || [];
  const logs = input.logs || [];
  const credits = input.workCredits || [];
  const habits = input.habits || [];
  const habitLogs = input.habitLogs || [];
  const events = input.events || [];
  const dayOverrides = new Map((input.dayOverrides || []).map((o) => [o.date, o]));
  const planOverrides = (input.planOverrides || []).filter((o) => o.date >= today);
  const snapshot = input.todaySnapshot || null; // { rows: Map(taskId -> minutes) } 或 null

  // ---- 任务基础统计（与是否已配置作息无关） ----
  const logsByTask = new Map();
  for (const l of logs) {
    if (!logsByTask.has(l.task_id)) logsByTask.set(l.task_id, []);
    logsByTask.get(l.task_id).push(l);
  }
  const todayLoggedOf = (taskId) => {
    const ls = (logsByTask.get(taskId) || []).filter((l) => l.date === today && l.minutes !== null && l.minutes !== undefined);
    return ls.length ? sum(ls.map((l) => l.minutes)) : null;
  };

  const taskInfo = new Map();
  for (const t of tasks) {
    const tl = logsByTask.get(t.id) || [];
    const loggedTotal = sum(tl.filter((l) => l.minutes != null).map((l) => l.minutes));
    const taskCredits = credits.filter((c) => c.task_id === t.id);
    const credited = taskCredits.length ? sum(taskCredits.map((c) => c.minutes)) : null;
    const todayCredits = taskCredits.filter((c) => c.date === today && c.date_known !== 0);
    const todayCredit = todayCredits.length ? sum(todayCredits.map((c) => c.minutes)) : null;
    const cumulative = credited ?? 0;
    const remaining = t.remaining_minutes;
    let progress = null;
    if (cumulative !== null && remaining !== null && remaining !== undefined && cumulative + remaining > 0) {
      progress = cumulative / (cumulative + remaining);
    }
    let deadlineMs = null, lastDay = null, deadlineLocal = null, overdueAt = null;
    if (t.deadline_date) {
      const dtz = t.deadline_tz || tz;
      if (t.deadline_time) {
        deadlineMs = T.zonedToMs(t.deadline_date, t.deadline_time, dtz);
        overdueAt = deadlineMs;
        lastDay = T.localParts(deadlineMs, tz).date;
      } else {
        // 截止时刻未知：保守地只计算截止日之前的日子，不编造具体时刻。
        deadlineMs = T.zonedToMs(t.deadline_date, '00:00', dtz);
        overdueAt = T.zonedToMs(T.addDays(t.deadline_date, 1), '00:00', dtz);
        lastDay = T.addDays(T.localParts(deadlineMs, tz).date, -1);
      }
      deadlineLocal = t.deadline_time ? `${t.deadline_date} ${t.deadline_time}` : `${t.deadline_date}（时刻未知）`;
    }
    let state;
    if (t.status !== 'active') state = t.status;
    else if (overdueAt !== null && overdueAt <= now) state = 'overdue';
    else if (!t.deadline_time && deadlineMs !== null && deadlineMs <= now) state = 'due_unknown_time';
    else if (remaining === null || remaining === undefined) state = 'no_estimate';
    else if (deadlineMs === null) state = 'no_deadline';
    else if (remaining === 0) state = 'no_remaining';
    else state = 'scheduled';
    const info = {
      id: t.id, title: t.title, state, deadlineMs, deadlineLocal, deadlineTentative: !!t.deadline_tentative, lastDay,
      remaining: remaining ?? null, loggedTotal, logCount: tl.length, historicalKnown: !!t.historical_known,
      cumulative, progress, credited, creditBased: true, todayCredit, todayActual: todayLoggedOf(t.id), todayLogged: todayCredit, todaySuggested: null, todayStill: null,
      todaySource: null, baselineMin: null, availableDays: null, scheduledMin: 0, shortfallMin: 0,
      shortfallNoCapMin: null, perDay: {},
    };
    taskInfo.set(t.id, info);
  }

  if (!settings.configured) {
    out.tasks = [...taskInfo.values()];
    out.warnings.push({ kind: 'setup', text: '尚未设置作息与生活预留，无法计算每日容量和分配。' });
    return out;
  }

  // ---- 规划范围 ----
  let endDate = T.addDays(today, Math.max(1, settings.horizon_days) - 1);
  for (const i of taskInfo.values()) if (i.state === 'scheduled' && i.lastDay > endDate) endDate = i.lastDay;
  for (const o of planOverrides) if (o.date > endDate) endDate = o.date;
  const maxEnd = T.addDays(today, MAX_HORIZON_DAYS - 1);
  if (endDate > maxEnd) {
    endDate = maxEnd;
    out.warnings.push({ kind: 'horizon', text: `规划范围上限为 ${MAX_HORIZON_DAYS} 天，更远的截止日未完全计算。` });
  }
  const dates = [];
  for (let d = today; d <= endDate; d = T.addDays(d, 1)) dates.push(d);

  // ---- 作息窗口：默认起床时间；若当天固定事项的准备开始早于默认起床，则提前起床 ----
  const sleepMin = settings.sleep_minutes;
  const awakeMs = (1440 - sleepMin) * MIN;
  const blocks = eventBlocks(events, T.addDays(today, -2), T.addDays(endDate, 2));
  const wakeOf = new Map();
  for (let d = T.addDays(today, -1); d <= T.addDays(endDate, 1); d = T.addDays(d, 1)) {
    const def = T.zonedToMs(d, settings.wake_time, tz);
    const dayStart = T.startOfDayMs(d, tz);
    const early = blocks.filter((b) => b.blockStart >= dayStart && b.blockStart < def);
    if (early.length) {
      const b = early.reduce((x, y) => (x.blockStart <= y.blockStart ? x : y));
      wakeOf.set(d, { ms: b.blockStart, reason: `为「${b.title}」的准备与去程提前起床` });
    } else wakeOf.set(d, { ms: def, reason: '默认起床时间' });
  }
  const windowOf = (d) => {
    const wake = wakeOf.get(d).ms;
    const nextWake = wakeOf.get(T.addDays(d, 1)).ms;
    const bed = Math.min(wake + awakeMs, nextWake - sleepMin * MIN);
    return { wake, bed };
  };

  // 每日任务上限：用户自己设定的优先；“自动”时用 Codex 的建议，没有建议就按当前任务量自动算出（见下方）
  const capMode = settings.daily_cap_mode || 'user';
  // 用户写了“只有这些时段有空”：只在这些时段里排任务，生活时间已在时段之外，不再另扣；没列到的日子不排
  const freeWindows = settings.free_windows || [];
  const freeIntervalsOf = (d) => freeWindows
    .filter((w) => !w.weekdays || w.weekdays.includes(T.weekday(d)))
    .map((w) => [T.zonedToMs(d, w.start, tz), T.zonedToMs(w.end <= w.start ? T.addDays(d, 1) : d, w.end, tz)]);
  const physicalBetween = (d, from, to) => {
    const { wake, bed } = windowOf(d);
    const a = Math.max(from, wake), b = Math.min(to, bed);
    const full = Math.max(1, (bed - wake) / MIN);
    if (b <= a) return { windowMin: 0, fixedMin: 0, lifeMin: 0, physical: 0 };
    if (freeWindows.length) {
      const busy = blocks.map((x) => [x.blockStart, x.blockEnd]);
      let windowMin = 0, fixedMin = 0;
      for (const [fa, fb] of freeIntervalsOf(d)) {
        const x = Math.max(a, fa), y = Math.min(b, fb);
        if (y <= x) continue;
        windowMin += (y - x) / MIN;
        fixedMin += unionMinutes(busy, x, y);
      }
      return { windowMin, fixedMin, lifeMin: 0, physical: Math.max(0, Math.floor(windowMin - fixedMin)) };
    }
    const windowMin = (b - a) / MIN;
    const fixedMin = unionMinutes(blocks.map((x) => [x.blockStart, x.blockEnd]), a, b);
    const lifeMin = settings.life_reserve_minutes * Math.min(1, windowMin / full);
    return { windowMin, fixedMin, lifeMin, physical: Math.max(0, Math.floor(windowMin - fixedMin - lifeMin)) };
  };

  const dayMap = new Map();
  for (const d of dates) {
    const { wake, bed } = windowOf(d);
    const from = d === today ? Math.max(now, wake) : wake;
    const cap = physicalBetween(d, from, bed);
    const ov = dayOverrides.get(d);
    // 某天单独的上限或“没空”优先于每日上限；每日上限在算出后再填入
    let dayLimit = null;
    if (ov && ov.task_cap_minutes !== null && ov.task_cap_minutes !== undefined) dayLimit = ov.task_cap_minutes;
    if (ov && ov.unavailable) dayLimit = 0;
    const warnings = [];
    for (const b of blocks) {
      const nextWake = wakeOf.get(T.addDays(d, 1)).ms;
      if (b.blockEnd > bed && b.blockStart < nextWake) {
        warnings.push(`「${b.title}」（含准备/通勤）与睡眠时段重叠，睡眠可能少于设定值`);
      }
    }
    const dayBlocks = blocks.filter((b) => b.blockEnd > wake && b.blockStart < bed).map((b) => ({
      eventId: b.eventId, title: b.title, tentative: b.tentative,
      start: T.localParts(b.start, tz).time, end: T.localParts(b.end, tz).time,
      blockStart: T.localParts(b.blockStart, tz).time, blockEnd: T.localParts(b.blockEnd, tz).time,
    }));
    dayMap.set(d, {
      date: d, weekday: T.weekday(d), isToday: d === today,
      wake: T.localParts(wake, tz).time, wakeReason: wakeOf.get(d).reason,
      bed: T.localParts(bed, tz).time, bedDate: T.localParts(bed, tz).date,
      fromMs: from, bedMs: bed,
      capacity: {
        windowMin: Math.round(cap.windowMin), fixedMin: Math.round(cap.fixedMin), lifeMin: Math.round(cap.lifeMin),
        physicalMin: cap.physical, capLimit: null, dayLimit,
        taskCapMin: cap.physical, unavailable: !!(ov && ov.unavailable), note: ov ? ov.note || '' : '',
      },
      fixedBlocks: dayBlocks, tasks: [], habits: [], totalTaskMin: 0, warnings,
    });
  }
  // 某天的任务上限：g 为每日上限（Infinity 表示不限）；noCap 时忽略单日上限，只保留“没空”
  const limitOf = (d, g, noCap) => {
    const c = dayMap.get(d).capacity;
    if (c.unavailable) return 0;
    if (c.dayLimit !== null && !noCap) return c.dayLimit;
    return noCap ? Infinity : g;
  };
  const reservedHabits = new Map(dates.map(date => [date, input.priority === 'habit'
    ? sum(habits.filter(h => habitScheduledOn(h, date) && !habitLogs.some(l =>
      l.date === date && l.habit_id === h.id && l.status === 'done')).map(h => h.minutes_per_session)) : 0]));
  const taskCapOf = (d, g, noCap) => Math.min(Math.max(0, dayMap.get(d).capacity.physicalMin - reservedHabits.get(d)), limitOf(d, g, noCap));
  // 截止当天只计算截止前 1 小时之前的容量（留给提交、赶去考场）；剩下不到 30 分钟就不排，
  // 免得早上 9 点考试还在当天早上排一小段任务
  const DEADLINE_BUFFER_MIN = 60, MIN_USEFUL_MIN = 30;
  const limitOnDeadlineDay = (d, info, g, noCap) => {
    const day = dayMap.get(d);
    if (d !== info.lastDay || !tasks.find((t) => t.id === info.id).deadline_time) return Infinity;
    const p = physicalBetween(d, day.fromMs, Math.min(day.bedMs, info.deadlineMs - DEADLINE_BUFFER_MIN * MIN)).physical;
    return Math.min(p < MIN_USEFUL_MIN ? 0 : p, limitOf(d, g, noCap));
  };

  // ---- 锁定的分配：今日计划快照与用户/Codex 的计划调整 ----
  const activeIds = new Set(tasks.filter((t) => t.status === 'active').map((t) => t.id));
  const fixed = new Map(); // `${taskId}|${date}` -> { minutes, source, suggested }
  if (snapshot) {
    for (const [taskId, minutes] of snapshot.rows) {
      if (!activeIds.has(taskId)) continue;
      const logged = taskInfo.get(taskId).todayLogged || 0;
      fixed.set(`${taskId}|${today}`, { minutes: Math.max(0, minutes - logged), source: 'snapshot', suggested: minutes });
    }
  }
  for (const o of planOverrides) {
    if (!activeIds.has(o.task_id) || !dayMap.has(o.date)) continue;
    const logged = o.date === today ? taskInfo.get(o.task_id).todayLogged || 0 : 0;
    fixed.set(`${o.task_id}|${o.date}`, {
      minutes: Math.max(0, o.minutes - logged), source: o.actor === 'user' ? 'user_override' : 'ai_override',
      suggested: o.minutes, reason: o.reason,
    });
  }

  const allocate = (g, noCap = false) => {
    const used = new Map(dates.map((d) => [d, 0]));
    const alloc = new Map(); // taskId -> Map(date -> minutes)
    const result = new Map();
    for (const [key, f] of fixed) {
      const [id, d] = key.split('|');
      used.set(d, used.get(d) + f.minutes);
      if (!alloc.has(id)) alloc.set(id, new Map());
      alloc.get(id).set(d, f.minutes);
    }
    const order = [...taskInfo.values()].filter((i) => i.state === 'scheduled')
      .sort((a, b) => a.deadlineMs - b.deadlineMs || String(a.id).localeCompare(String(b.id)));
    for (const info of order) {
      const own = alloc.get(info.id) || new Map();
      const fixedSum = sum([...own.values()]);
      const R = Math.max(0, info.remaining - fixedSum);
      const days = dates.filter((d) => d <= info.lastDay && !fixed.has(`${info.id}|${d}`));
      const avail = days.map((d) => {
        const cap = taskCapOf(d, g, noCap);
        const lim = limitOnDeadlineDay(d, info, g, noCap);
        return Math.max(0, Math.floor(Math.min(cap - used.get(d), lim - used.get(d))));
      });
      const ownCap = days.map((d) => Math.min(taskCapOf(d, g, noCap), limitOnDeadlineDay(d, info, g, noCap)));
      const { alloc: a, shortfall } = levelFill(avail, R);
      days.forEach((d, k) => {
        if (a[k] > 0) { own.set(d, a[k]); used.set(d, used.get(d) + a[k]); }
      });
      alloc.set(info.id, own);
      const availableDays = ownCap.filter((c) => c > 0).length;
      result.set(info.id, {
        shortfall, availableDays,
        baseline: availableDays ? Math.round(R / availableDays) : null,
      });
    }
    return { alloc, used, result };
  };

  // 自动每日上限：在不比“不限制”多出缺口的前提下，取最小的每日时长（按 30 分钟取整），让每天的量尽量平稳
  const totalShortfall = (run) => sum([...run.result.values()].map((r) => r.shortfall));
  const noCapRun = allocate(Infinity, true);
  const autoCap = (() => {
    if (![...taskInfo.values()].some((i) => i.state === 'scheduled')) return null;
    const target = totalShortfall(allocate(Infinity));
    const maxPhysical = Math.max(0, ...dates.map((d) => dayMap.get(d).capacity.physicalMin));
    let lo = 1, hi = Math.ceil(maxPhysical / 30);
    if (hi < 1) return null;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (totalShortfall(allocate(mid * 30)) <= target) hi = mid; else lo = mid + 1;
    }
    return lo * 30;
  })();
  const ai = settings.ai_daily_cap_minutes ?? null;
  let capSetting = null, capSource = 'none';
  if (capMode === 'user') { capSetting = settings.daily_task_cap_minutes ?? null; capSource = capSetting === null ? 'none' : 'user'; }
  else if (capMode === 'ai') {
    if (ai !== null) { capSetting = ai; capSource = 'codex'; }
    else if (autoCap !== null) { capSetting = autoCap; capSource = 'auto'; }
  }
  out.dailyCap = {
    mode: capMode, minutes: capSetting, source: capSource, auto: autoCap,
    ai, aiBasis: settings.ai_daily_cap_basis || null, aiAt: settings.ai_daily_cap_at || null,
  };
  for (const d of dates) {
    const c = dayMap.get(d).capacity;
    const lim = limitOf(d, capSetting === null ? Infinity : capSetting, false);
    c.capLimit = lim === Infinity ? null : lim;
    c.taskCapMin = taskCapOf(d, lim, false);
  }
  const main = allocate(capSetting === null ? Infinity : capSetting);

  for (const info of taskInfo.values()) {
    const own = main.alloc.get(info.id) || new Map();
    info.perDay = Object.fromEntries([...own.entries()].filter(([, m]) => m > 0));
    info.scheduledMin = sum([...own.values()]);
    const r = main.result.get(info.id);
    if (r) {
      info.shortfallMin = r.shortfall; info.availableDays = r.availableDays; info.baselineMin = r.baseline;
      info.shortfallNoCapMin = noCapRun ? noCapRun.result.get(info.id).shortfall : r.shortfall;
    }
    // 今日建议 / 今日还需
    const f = fixed.get(`${info.id}|${today}`);
    const logged = info.todayLogged || 0;
    if (f) { info.todaySuggested = f.suggested; info.todaySource = f.source; }
    else if (info.state === 'scheduled' || own.has(today)) {
      info.todaySuggested = logged + (own.get(today) || 0); info.todaySource = 'computed';
    }
    if (info.todaySuggested !== null) info.todayStill = Math.max(0, info.todaySuggested - logged);
    for (const [d, m] of own) {
      if (m <= 0 || !dayMap.has(d)) continue;
      const fx = fixed.get(`${info.id}|${d}`);
      dayMap.get(d).tasks.push({ taskId: info.id, title: info.title, minutes: m, source: fx ? fx.source : 'computed' });
    }
  }

  // ---- 习惯：在任务分配之后使用剩余容量；冲突时优先任务并提示 ----
  const habitLogMap = new Map(habitLogs.map((l) => [`${l.habit_id}|${l.date}`, l]));
  for (const d of dates) {
    const day = dayMap.get(d);
    day.totalTaskMin = sum(day.tasks.map((t) => t.minutes));
    let residual = day.capacity.physicalMin - day.totalTaskMin;
    if (day.totalTaskMin > day.capacity.taskCapMin) {
      day.warnings.push(d === today
        ? `今天剩下的可用时间（${day.capacity.taskCapMin} 分钟）少于还需投入的 ${day.totalTaskMin} 分钟`
        : `已固定的任务时长合计 ${day.totalTaskMin} 分钟，超过当日任务容量 ${day.capacity.taskCapMin} 分钟`);
    }
    for (const h of habits) {
      if (!habitScheduledOn(h, d)) continue;
      const log = habitLogMap.get(`${h.id}|${d}`) || null;
      const doneAlready = log && log.status === 'done' && d === today;
      let conflict = false;
      if (!doneAlready) {
        if (residual >= h.minutes_per_session) residual -= h.minutes_per_session;
        else conflict = true;
      }
      day.habits.push({ habitId: h.id, title: h.title, minutes: h.minutes_per_session, conflict, log });
      if (conflict) day.warnings.push(`习惯「${h.title}」在今天可用时间内排不下`);
    }
  }

  for (const h of habits) {
    const ph = habitPhase(h);
    const doneCount = habitLogs.filter((l) => l.habit_id === h.id && l.status === 'done' && l.date >= ph.start && l.date <= ph.end).length;
    const scheduledToToday = [];
    for (let d = ph.start; d <= ph.end && d <= today; d = T.addDays(d, 1)) if (habitScheduledOn(h, d)) scheduledToToday.push(d);
    const unknownDays = scheduledToToday.filter((d) => d < today && !habitLogMap.has(`${h.id}|${d}`)).length;
    out.habits.push({
      id: h.id, title: h.title, status: h.status, phaseStart: ph.start, phaseEnd: ph.end, defaultPhase: ph.defaultPhase,
      phaseEnded: h.status === 'active' && today > ph.end, phaseDay: T.diffDays(ph.start, today) + 1,
      phaseLength: T.diffDays(ph.start, ph.end) + 1, doneCount, scheduledSoFar: scheduledToToday.length, unknownDays,
      todayScheduled: habitScheduledOn(h, today), todayLog: habitLogMap.get(`${h.id}|${today}`) || null,
      todayConflict: (dayMap.get(today).habits.find((x) => x.habitId === h.id) || {}).conflict || false,
    });
  }

  // ---- 风险与说明 ----
  for (const info of taskInfo.values()) {
    if (info.state === 'overdue') out.warnings.push({ kind: 'overdue', taskId: info.id, text: `「${info.title}」已过截止时间（${info.deadlineLocal}）且未标记完成。` });
    if (info.state === 'due_unknown_time') out.warnings.push({ kind: 'due_unknown_time', taskId: info.id, text: `「${info.title}」今天截止但截止时刻未知，未再分配时间；请补充截止时刻。` });
    if (info.state === 'no_estimate') out.warnings.push({ kind: 'no_estimate', taskId: info.id, text: `「${info.title}」缺少预计剩余工作量，无法分配每日时长。` });
    if (info.shortfallMin > 0) {
      const extra = info.shortfallNoCapMin === 0
        ? '若取消每日任务上限，按当前容量可以排下。'
        : info.shortfallNoCapMin !== null && info.shortfallNoCapMin < info.shortfallMin
          ? `即使取消每日任务上限仍缺约 ${info.shortfallNoCapMin} 分钟。` : '';
      out.warnings.push({
        kind: 'shortfall', taskId: info.id, minutes: info.shortfallMin,
        text: `按当前估算，「${info.title}」在截止前缺约 ${info.shortfallMin} 分钟可用时间。${extra}需要你决定：调整估算、提高上限、减少其他安排或接受风险。`,
      });
    }
    if (info.deadlineTentative && info.state === 'scheduled') out.assumptions.push(`「${info.title}」的截止时间为暂定值。`);
  }
  for (const d of dates) for (const w of dayMap.get(d).warnings) out.warnings.push({ kind: 'day', date: d, text: `${d}：${w}` });

  out.assumptions.push(
    `睡眠按设定 ${sleepMin} 分钟保护，不自动压缩；默认起床 ${settings.wake_time}（${tz}）。`,
    `必要生活预留按每天 ${settings.life_reserve_minutes} 分钟估算，今天按剩余清醒时间比例折算，未精确定位具体时段。`,
    '固定事项按“准备 + 去程 + 事项 + 回程”整体扣除，重叠部分只扣一次。',
    '有截止时间的任务按截止先后优先分配，在可用日内尽量平均；截止当天只计算截止前的时间。',
    '截止时刻未知的任务，保守地只计算截止日之前的日子。',
  );

  const tomorrow = T.addDays(today, 1);
  const tonight = windowOf(today);
  out.sleep = {
    tonightBed: T.localParts(tonight.bed, tz).time, tonightBedDate: T.localParts(tonight.bed, tz).date,
    tomorrowWake: T.localParts(wakeOf.get(tomorrow).ms, tz).time, tomorrowWakeReason: wakeOf.get(tomorrow).reason,
    basis: '建议起床 = 默认起床时间，若次日固定事项的准备开始更早则提前；建议睡觉 = 次日起床 − 设定睡眠时长（且不晚于当天清醒时长结束）。未额外为起床后洗漱留时间，请在固定事项的准备时间中包含。',
  };
  out.days = dates.map((d) => { const x = dayMap.get(d); delete x.fromMs; delete x.bedMs; delete x.capacity.dayLimit; return x; });
  out.tasks = [...taskInfo.values()];
  return out;
}
