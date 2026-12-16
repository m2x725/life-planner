// ===== 3. 数据格式 life-planner/1：校验、换算成排程输入 =====
// AI 只写这份数据（剩余工作量由各阶段算出，不单独写），网页和 scripts/planner.cjs 都用这里的同一套规则。

const FORMAT = 'life-planner/1';
const VERSION = '0.2.0';
// 把握程度 → 剩余工作量的范围倍数（偏乐观的估计更常见，所以上限放得更宽）
const CONFIDENCE = { '高': [0.85, 1.25], '中': [0.7, 1.5], '低': [0.5, 2] };
const DEFAULTS = { sleep_hours: 8, wake_time: '07:30', life_hours: 3, daily_max_hours: null, priority: 'deadline' };
const HORIZON_DAYS = 14;

const CONF_ALIAS = { '高': '高', '中': '中', '低': '低', high: '高', medium: '中', mid: '中', low: '低', '较高': '高', '一般': '中', '较低': '低' };
const TASK_STATUS = { active: 'active', '进行中': 'active', doing: 'active', todo: 'active', paused: 'paused', '暂停': 'paused', done: 'done', '完成': 'done', '已完成': 'done' };
const STAGE_STATUS = { todo: 'todo', '未开始': 'todo', '待做': 'todo', doing: 'doing', '进行中': 'doing', done: 'done', '完成': 'done', '已完成': 'done' };
const WD_ALIAS = { '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '日': 0, '天': 0, '七': 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6, sun: 0 };

const pad2 = (n) => String(n).padStart(2, '0');
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const text = (v) => (typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '');
const round1 = (x) => Math.round(x * 10) / 10;
const roundHalf = (x) => Math.round(x * 2) / 2;

function parseWeekday(v) {
  if (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 7) return v % 7;
  if (typeof v !== 'string') return null;
  const s = v.trim().toLowerCase().replace(/^(周|星期|礼拜)/, '');
  if (/^[0-7]$/.test(s)) return Number(s) % 7;
  if (s in WD_ALIAS) return WD_ALIAS[s];
  return WD_ALIAS[s.slice(0, 3)] ?? null;
}

// 'YYYY-MM-DD'（也接受 / . 分隔和一位数月日）；无效返回 undefined，空值返回 null
function parseDay(v) {
  if (v === null || v === undefined || v === '') return null;
  const m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(text(v));
  if (!m) return undefined;
  const d = `${m[1]}-${pad2(m[2])}-${pad2(m[3])}`;
  return isValidDate(d) ? d : undefined;
}

// 'HH:MM'（接受 9:00；24:00 视为午夜 00:00）；无效返回 undefined
function parseClock(v) {
  const m = /^(\d{1,2})[:：](\d{2})$/.exec(text(v));
  if (!m) return undefined;
  const h = Number(m[1]), mi = Number(m[2]);
  if (h === 24 && mi === 0) return '00:00';
  if (h > 23 || mi > 59) return undefined;
  return `${pad2(h)}:${pad2(mi)}`;
}

// 截止：'YYYY-MM-DD'、'YYYY-MM-DD HH:MM'、或带时区的 ISO 时间（换算到计划时区）
function parseDeadline(v, tz) {
  if (v === null || v === undefined || v === '') return { date: null, time: null };
  const s = text(v);
  if (/(Z|[+-]\d{2}:?\d{2})$/.test(s) && !Number.isNaN(Date.parse(s))) {
    const p = localParts(Date.parse(s), tz);
    return { date: p.date, time: p.time };
  }
  const m = /^(\d{4}[-/.]\d{1,2}[-/.]\d{1,2})(?:[ T](\d{1,2}[:：]\d{2})(?::\d{2})?)?$/.exec(s);
  if (!m) return undefined;
  const date = parseDay(m[1]);
  if (!date) return undefined;
  if (!m[2]) return { date, time: null };
  const time = parseClock(m[2]);
  if (time === undefined) return undefined;
  // 当天 24:00 截止 = 当天 23:59
  return { date, time: /^24[:：]00$/.test(m[2]) ? '23:59' : time };
}

function normalize(raw, opts = {}) {
  const errors = [], warnings = [];
  const err = (where, msg) => errors.push(where ? `${where}：${msg}` : msg);
  const warn = (where, msg) => warnings.push(where ? `${where}：${msg}` : msg);
  if (!isObj(raw)) return { fatal: '数据应该是一个对象：{ "format": "life-planner/1", "tasks": [...] }', errors, warnings };

  const viewerTz = opts.viewerTz && isValidTimeZone(opts.viewerTz) ? opts.viewerTz : 'UTC';
  const d = {
    format: FORMAT, updatedAt: null, updatedBy: text(raw.updated_by), timezone: viewerTz, timezoneSet: false,
    settings: {}, defaulted: [], tasks: [], fixed: [], offDays: [], habits: [], pins: [], questions: [], assumptions: [],
  };

  if (raw.format === undefined) warn('', `缺少 "format": "${FORMAT}"`);
  else if (typeof raw.format !== 'string' || !raw.format.startsWith('life-planner/')) err('format', `应为 "${FORMAT}"`);
  else if (Number(raw.format.split('/')[1]) > 1) warn('format', '数据来自更新版本的规划器，部分内容可能显示不了');

  if (typeof raw.updated_at === 'string' && !Number.isNaN(Date.parse(raw.updated_at))) d.updatedAt = raw.updated_at;
  else warn('updated_at', '缺少或格式不对，应为带时区的时间，如 2026-12-16T21:30:00+08:00');

  if (raw.timezone !== undefined && raw.timezone !== null && raw.timezone !== '') {
    if (isValidTimeZone(raw.timezone)) { d.timezone = raw.timezone; d.timezoneSet = true; }
    else err('timezone', `"${raw.timezone}" 不是有效时区名（例如 Asia/Shanghai）；先按本机时区计算`);
  }
  const tz = d.timezone;

  // ---- 作息与偏好：没写就用默认值，并记下“按默认”供网页和 AI 提示 ----
  const s = isObj(raw.settings) ? raw.settings : {};
  if (raw.settings !== undefined && raw.settings !== null && !isObj(raw.settings)) err('settings', '应为对象');
  const numSetting = (key, lo, hi, label) => {
    const v = s[key];
    if (v === undefined || v === null || v === '') { d.settings[key] = DEFAULTS[key]; if (DEFAULTS[key] !== null) d.defaulted.push(key); return; }
    if (typeof v !== 'number' || !(v >= lo && v <= hi)) { err(`settings.${key}`, `${label}应为 ${lo}–${hi} 之间的数字，先按默认值`); d.settings[key] = DEFAULTS[key]; d.defaulted.push(key); return; }
    d.settings[key] = v;
  };
  numSetting('sleep_hours', 3, 14, '每天睡几小时');
  numSetting('life_hours', 0, 12, '吃饭洗漱等预留小时数');
  numSetting('daily_max_hours', 0.5, 24, '每天做任务最多几小时');
  if (s.wake_time === undefined || s.wake_time === null || s.wake_time === '') { d.settings.wake_time = DEFAULTS.wake_time; d.defaulted.push('wake_time'); }
  else if (parseClock(s.wake_time) === undefined || parseClock(s.wake_time) === '00:00' && text(s.wake_time).startsWith('24')) { err('settings.wake_time', '应为 HH:MM，先按 07:30'); d.settings.wake_time = DEFAULTS.wake_time; d.defaulted.push('wake_time'); }
  else d.settings.wake_time = parseClock(s.wake_time);
  if (s.priority === undefined || s.priority === null || s.priority === '') d.settings.priority = DEFAULTS.priority;
  else if (['deadline', 'habit'].includes(s.priority)) d.settings.priority = s.priority;
  else { err('settings.priority', '只能是 "deadline"（先保截止）或 "habit"（先保习惯）'); d.settings.priority = DEFAULTS.priority; }
  // 只有这些时段能做任务（例如“只有晚上 7–10 点有空”）；不写 = 醒着的时间都可以
  d.settings.free_time = [];
  if (s.free_time !== undefined && s.free_time !== null) {
    if (!Array.isArray(s.free_time)) err('settings.free_time', '应为数组，如 [{ "weekdays": [1,2,3,4,5], "start": "19:00", "end": "22:00" }]');
    else s.free_time.forEach((w, i) => {
      const where = `settings.free_time[${i}]`;
      if (!isObj(w)) { err(where, '应为对象'); return; }
      const start = parseClock(w.start), end = parseClock(w.end);
      if (!start || !end || start === end) { err(where, 'start / end 应为 HH:MM，且不能相同'); return; }
      let weekdays = null;
      if (w.weekdays !== undefined && w.weekdays !== null) {
        const list = Array.isArray(w.weekdays) ? w.weekdays : [w.weekdays];
        weekdays = list.map(parseWeekday);
        if (!weekdays.length || weekdays.some((x) => x === null)) { err(where, 'weekdays 应为 1–7 的数字（1 = 周一，7 = 周日）'); return; }
      }
      d.settings.free_time.push({ weekdays, start, end });
    });
  }

  // ---- 任务 ----
  if (raw.tasks !== undefined && !Array.isArray(raw.tasks)) err('tasks', '应为数组');
  const taskIds = new Set();
  const progressKeys = new Set();
  (Array.isArray(raw.tasks) ? raw.tasks : []).forEach((t, i) => {
    let where = `tasks[${i}]`;
    if (!isObj(t)) { err(where, '应为对象'); return; }
    let id = text(t.id);
    if (!id) { id = `task-${i + 1}`; warn(where, `缺少 id，暂用 "${id}"`); }
    if (taskIds.has(id)) { err(where, `id "${id}" 重复；这一项没有显示`); return; }
    taskIds.add(id);
    const title = text(t.title);
    if (!title) err(where, '缺少 title（任务名称）');
    where = `任务「${title || id}」`;
    const status = t.status === undefined || t.status === null || t.status === '' ? 'active' : TASK_STATUS[String(t.status).toLowerCase()] || TASK_STATUS[t.status];
    if (!status) err(where, `status "${t.status}" 不认识，应为 active / paused / done`);
    const dl = parseDeadline(t.deadline, tz);
    if (dl === undefined) err(where, `deadline "${t.deadline}" 格式不对，应为 "YYYY-MM-DD" 或 "YYYY-MM-DD HH:MM"`);
    let confidence = CONF_ALIAS[text(t.confidence).toLowerCase()] || CONF_ALIAS[text(t.confidence)];
    if (!confidence) { if ((status || 'active') === 'active') warn(where, '缺少 confidence（高 / 中 / 低），先按“中”'); confidence = '中'; }

    const stages = [];
    if (t.stages !== undefined && !Array.isArray(t.stages)) err(where, 'stages 应为数组');
    (Array.isArray(t.stages) ? t.stages : []).forEach((st, j) => {
      const sw = `${where} 的 stages[${j}]`;
      if (!isObj(st)) { err(sw, '应为对象'); return; }
      const stTitle = text(st.title) || `阶段 ${j + 1}`;
      if (!text(st.title)) warn(sw, '缺少 title');
      let hours = st.hours;
      if (typeof hours !== 'number' || !(hours >= 0) || hours > 2000) { err(sw, `「${stTitle}」的 hours 应为 0–2000 的数字（标准工作量，小时）`); hours = null; }
      const stStatus = st.status === undefined || st.status === null || st.status === '' ? 'todo' : STAGE_STATUS[String(st.status).toLowerCase()] || STAGE_STATUS[st.status];
      if (!stStatus) err(sw, `「${stTitle}」的 status "${st.status}" 不认识，应为 todo / doing / done`);
      stages.push({ id: text(st.id) || `s${j + 1}`, title: stTitle, hours, status: stStatus || 'todo', note: text(st.note) });
    });
    if (!stages.length && status !== 'done') err(where, '没有 stages（阶段）：至少要有一个带 hours 的阶段，网页才能算出还要多久');

    const progress = [];
    if (t.progress !== undefined && !Array.isArray(t.progress)) err(where, 'progress 应为数组');
    (Array.isArray(t.progress) ? t.progress : []).forEach((p, j) => {
      const pw = `${where} 的 progress[${j}]`;
      if (!isObj(p)) { err(pw, '应为对象'); return; }
      if (typeof p.hours !== 'number' || !(p.hours > 0) || p.hours > 2000) { err(pw, 'hours 应为大于 0 的数字（折算的标准工作量，不是实际用时）'); return; }
      const date = parseDay(p.date);
      if (date === undefined) { err(pw, `date "${p.date}" 格式不对，应为 "YYYY-MM-DD"；不知道哪天就写 null`); return; }
      const what = text(p.what);
      if (!what) warn(pw, '缺少 what（完成了什么）');
      const key = text(p.id) ? `id:${text(p.id)}` : `auto:${id}|${date}|${p.hours}|${what}|${text(p.stage)}`;
      if (progressKeys.has(key)) { (text(p.id) ? err : warn)(pw, `和前面的记录重复（${text(p.id) ? `id "${text(p.id)}"` : '内容完全相同'}），没有重复计入`); return; }
      progressKeys.add(key);
      if (!text(p.id)) warn(pw, '缺少 id；以后核对重复时会更难');
      let stage = null;
      if (text(p.stage)) {
        stage = stages.find((x) => x.id === text(p.stage)) || stages.find((x) => x.title === text(p.stage)) || null;
        if (!stage) warn(pw, `stage "${p.stage}" 对不上任何阶段，按阶段顺序计入`);
      }
      progress.push({ id: text(p.id), date, hours: p.hours, what, stageId: stage ? stage.id : null });
    });

    // 剩余 = 各未完成阶段的 (hours − 已折算)；没指明阶段的折算按顺序填进未完成阶段
    for (const st of stages) st.credited = 0;
    let loose = 0;
    for (const p of progress) {
      const st = p.stageId ? stages.find((x) => x.id === p.stageId) : null;
      if (st) st.credited += p.hours; else loose += p.hours;
    }
    for (const st of stages) {
      if (st.status === 'done' || st.hours === null || loose <= 0) continue;
      const take = Math.min(loose, Math.max(0, st.hours - st.credited));
      st.credited += take; loose -= take;
    }
    let unknown = false;
    for (const st of stages) {
      if (st.status === 'done') st.remaining = 0;
      else if (st.hours === null) { st.remaining = null; unknown = true; }
      else st.remaining = Math.max(0, st.hours - st.credited);
      st.remainingMin = st.remaining === null ? null : Math.round(st.remaining * 60);
      if (st.status !== 'done' && st.hours !== null && st.hours > 0 && st.credited >= st.hours) warn(where, `阶段「${st.title}」已折算满 ${round1(st.hours)} 小时但没标 done；完成了就标 done，没完成就把 hours 调大并说明原因`);
    }
    const credited = progress.reduce((a, p) => a + p.hours, 0);
    const remainingMin = status === 'done' ? 0 : unknown || !stages.length ? null : stages.reduce((a, st) => a + st.remainingMin, 0);
    if (status === 'active' && !text(t.basis)) warn(where, '缺少 basis（估算依据）');
    if (status === 'active' && dl && !dl.date) warn(where, '没有 deadline：网页不会给它排每天的时间。请定一个目标日期（标 deadline_tentative: true）并在第 4 步问用户');
    if (t.remaining_hours !== undefined) warn(where, 'remaining_hours 不用写：剩余工作量由各阶段 hours 减去已折算自动算出');

    d.tasks.push({
      id, title: title || id, goal: text(t.goal), notes: text(t.notes),
      deadlineDate: dl ? dl.date : null, deadlineTime: dl ? dl.time : null, deadlineTentative: !!t.deadline_tentative,
      status: status || 'active', confidence, basis: text(t.basis), uncertainty: text(t.uncertainty),
      stages, progress, creditedH: credited, remainingMin,
    });
  });

  // ---- 固定安排：上课、上班、通勤等占掉的时间 ----
  (Array.isArray(raw.fixed) ? raw.fixed : []).forEach((f, i) => {
    const where = `fixed[${i}]`;
    if (!isObj(f)) { err(where, '应为对象'); return; }
    const title = text(f.title) || '固定安排';
    const start = parseClock(f.start), end = parseClock(f.end);
    if (!start || !end) { err(`${where}「${title}」`, 'start / end 应为 HH:MM'); return; }
    const date = parseDay(f.date);
    if (date === undefined) { err(`${where}「${title}」`, 'date 格式不对'); return; }
    let weekdays = null;
    if (f.weekdays !== undefined && f.weekdays !== null) {
      const list = Array.isArray(f.weekdays) ? f.weekdays : [f.weekdays];
      weekdays = list.map(parseWeekday);
      if (!weekdays.length || weekdays.some((x) => x === null)) { err(`${where}「${title}」`, 'weekdays 应为 1–7 的数字（1 = 周一，7 = 周日）'); return; }
    }
    if (!date && !weekdays && f.daily !== true) { err(`${where}「${title}」`, '要写 date（某一天）或 weekdays（每周哪几天）或 "daily": true'); return; }
    const from = parseDay(f.from), until = parseDay(f.until);
    if (from === undefined || until === undefined) { err(`${where}「${title}」`, 'from / until 应为 YYYY-MM-DD'); return; }
    const before = Number(f.before_minutes || 0), after = Number(f.after_minutes || 0);
    if (!(before >= 0 && before <= 600 && after >= 0 && after <= 600)) { err(`${where}「${title}」`, 'before_minutes / after_minutes 应为 0–600 的分钟数'); return; }
    d.fixed.push({ id: `fixed-${i + 1}`, title, start, end, date, weekdays, daily: !date && !weekdays, from, until, before, after, tentative: !!f.tentative });
  });

  // ---- 某天没空 / 某天最多做几小时 ----
  (Array.isArray(raw.off_days) ? raw.off_days : []).forEach((o, i) => {
    const date = parseDay(isObj(o) ? o.date : o);
    if (!date) { err(`off_days[${i}]`, 'date 应为 YYYY-MM-DD'); return; }
    const max = isObj(o) && o.max_hours !== undefined && o.max_hours !== null ? o.max_hours : 0;
    if (typeof max !== 'number' || !(max >= 0 && max <= 24)) { err(`off_days[${i}]`, 'max_hours 应为 0–24'); return; }
    d.offDays.push({ date, maxHours: max, note: isObj(o) ? text(o.note) : '' });
  });

  // ---- 习惯 ----
  (Array.isArray(raw.habits) ? raw.habits : []).forEach((hb, i) => {
    const where = `habits[${i}]`;
    if (!isObj(hb)) { err(where, '应为对象'); return; }
    const title = text(hb.title);
    if (!title) { err(where, '缺少 title'); return; }
    if (typeof hb.minutes !== 'number' || !(hb.minutes > 0 && hb.minutes <= 600)) { err(`习惯「${title}」`, 'minutes 应为 1–600 的数字'); return; }
    let weekdays = null;
    if (hb.weekdays !== undefined && hb.weekdays !== null) {
      weekdays = (Array.isArray(hb.weekdays) ? hb.weekdays : [hb.weekdays]).map(parseWeekday);
      if (!weekdays.length || weekdays.some((x) => x === null)) { err(`习惯「${title}」`, 'weekdays 应为 1–7 的数字（1 = 周一，7 = 周日）'); return; }
    }
    const from = parseDay(hb.from), until = parseDay(hb.until);
    if (from === undefined || until === undefined) { err(`习惯「${title}」`, 'from / until 应为 YYYY-MM-DD'); return; }
    d.habits.push({ id: text(hb.id) || `habit-${i + 1}`, title, minutes: hb.minutes, weekdays, from, until });
  });

  // ---- AI 固定某天某任务做多久（可选） ----
  (Array.isArray(raw.pins) ? raw.pins : []).forEach((p, i) => {
    if (!isObj(p)) { err(`pins[${i}]`, '应为对象'); return; }
    const task = d.tasks.find((t) => t.id === text(p.task));
    const date = parseDay(p.date);
    if (!task) { err(`pins[${i}]`, `task "${p.task}" 找不到`); return; }
    if (!date) { err(`pins[${i}]`, 'date 应为 YYYY-MM-DD'); return; }
    if (typeof p.hours !== 'number' || !(p.hours >= 0 && p.hours <= 24)) { err(`pins[${i}]`, 'hours 应为 0–24'); return; }
    d.pins.push({ task: task.id, date, hours: p.hours, reason: text(p.reason) });
  });

  // ---- 要问用户的问题、计算用的假设 ----
  (Array.isArray(raw.questions) ? raw.questions : []).forEach((q, i) => {
    const qt = isObj(q) ? text(q.text) : text(q);
    if (!qt) { err(`questions[${i}]`, '缺少 text'); return; }
    d.questions.push({ id: (isObj(q) && text(q.id)) || `q${i + 1}`, text: qt, why: isObj(q) ? text(q.why) : '', assume: isObj(q) ? text(q.assume) : '', required: isObj(q) && q.required === true, task: isObj(q) ? text(q.task) : '' });
  });
  if (d.questions.length > 5) warn('questions', `一次问了 ${d.questions.length} 个问题，建议最多 5 个，先问影响最大的`);
  (Array.isArray(raw.assumptions) ? raw.assumptions : []).forEach((a) => { if (text(a)) d.assumptions.push(text(a)); });

  return { data: d, errors, warnings };
}

// 换算成排程算法的输入（单位：分钟）
function toInput(d) {
  const tz = d.timezone, s = d.settings;
  const settings = {
    configured: 1, timezone: tz, sleep_minutes: Math.round(s.sleep_hours * 60), wake_time: s.wake_time,
    life_reserve_minutes: Math.round(s.life_hours * 60), horizon_days: HORIZON_DAYS, free_windows: s.free_time,
    daily_cap_mode: s.daily_max_hours === null ? 'ai' : 'user',
    daily_task_cap_minutes: s.daily_max_hours === null ? null : Math.round(s.daily_max_hours * 60), ai_daily_cap_minutes: null,
  };
  const tasks = d.tasks.map((t) => ({
    id: t.id, title: t.title, status: t.status, remaining_minutes: t.remainingMin,
    deadline_date: t.deadlineDate, deadline_time: t.deadlineTime, deadline_tz: tz, deadline_tentative: t.deadlineTentative ? 1 : 0,
    historical_known: 1, historical_minutes: 0,
  }));
  const workCredits = [];
  for (const t of d.tasks) for (const p of t.progress) workCredits.push({ task_id: t.id, date: p.date, date_known: p.date ? 1 : 0, minutes: Math.round(p.hours * 60) });
  const events = d.fixed.map((f) => ({
    id: f.id, title: f.title, tz, tentative: f.tentative ? 1 : 0,
    start_date: f.date || f.from || '2000-01-01', until_date: f.date ? null : f.until,
    recurrence: f.date ? 'none' : f.weekdays ? 'weekly' : 'daily', weekdays: f.weekdays,
    start_time: f.start, end_time: f.end, prep_minutes: f.before, travel_to_minutes: 0, travel_back_minutes: f.after,
  }));
  const dayOverrides = d.offDays.map((o) => ({ date: o.date, unavailable: o.maxHours === 0, task_cap_minutes: o.maxHours === 0 ? null : Math.round(o.maxHours * 60), note: o.note }));
  const planOverrides = d.pins.map((p) => ({ task_id: p.task, date: p.date, minutes: Math.round(p.hours * 60), actor: 'ai', reason: p.reason }));
  return { settings, priority: s.priority, tasks, logs: [], workCredits, events, dayOverrides, planOverrides, habitLogs: [] };
}

function habitInput(d, today) {
  return d.habits.map((hb) => ({
    id: hb.id, title: hb.title, minutes_per_session: hb.minutes, status: 'active',
    frequency: hb.weekdays ? 'weekdays' : 'daily', weekdays: hb.weekdays, interval_days: null,
    phase_start: hb.from || today, phase_end: hb.until || null,
  }));
}

// 计算完整结果。今天的建议按“今天一早”的情况固定：把今天已折算的完成量加回剩余、从当天 0 点算一次，
// 再以它为今天的目标重算之后的日子。这样提前做完不会给今天追加任务，网页和命令行算出的结果也一致。
function build(raw, now = Date.now(), opts = {}) {
  const n = normalize(raw, opts);
  if (n.fatal) return { ok: false, fatal: n.fatal, errors: n.errors, warnings: n.warnings };
  const d = n.data, tz = d.timezone;
  const today = localParts(now, tz).date;
  for (const t of d.tasks) for (const p of t.progress) {
    if (p.date && p.date > today) n.warnings.push(`任务「${t.title}」：有一条进度记在 ${p.date}，晚于今天（${today}）；已计入，请核对日期`);
  }
  const input = toInput(d);
  input.habits = habitInput(d, today);

  const todayCredit = new Map();
  for (const c of input.workCredits) if (c.date_known && c.date === today) todayCredit.set(c.task_id, (todayCredit.get(c.task_id) || 0) + c.minutes);
  const morning = computePlan({
    ...input, now: startOfDayMs(today, tz),
    tasks: input.tasks.map((t) => {
      const back = todayCredit.get(t.id) || 0;
      if (t.status === 'done' && back) return { ...t, status: 'active', remaining_minutes: back }; // 今天刚做完的任务，早上还在进行
      return t.remaining_minutes === null ? t : { ...t, remaining_minutes: t.remaining_minutes + back };
    }),
    workCredits: input.workCredits.filter((c) => !(c.date_known && c.date === today)),
  });
  const morningOf = new Map(morning.tasks.map((t) => [t.id, t]));
  const rows = new Map(morning.tasks.filter((t) => t.state === 'scheduled' && t.todaySource === 'computed').map((t) => [t.id, t.todaySuggested]));
  const plan = computePlan({ ...input, now, todaySnapshot: { rows } });

  const tasks = d.tasks.map((t) => {
    const info = plan.tasks.find((x) => x.id === t.id);
    const remainingH = t.remainingMin === null ? null : t.remainingMin / 60;
    const [lo, hi] = CONFIDENCE[t.confidence];
    // 阶段预计完成日：按排出来的每天分配，依阶段顺序累加
    const days = Object.keys(info.perDay || {}).sort();
    let acc = 0;
    const points = days.map((day) => [day, (acc += info.perDay[day])]);
    let need = 0;
    const stages = t.stages.map((st) => {
      if (st.status === 'done') return { ...st, eta: 'done' };
      if (!st.remainingMin) return { ...st, eta: st.remainingMin === 0 ? 'done' : null };
      need += st.remainingMin;
      const hit = points.find(([, a]) => a >= need);
      return { ...st, eta: hit ? hit[0] : null };
    });
    // 今天要推进的阶段
    const todayLeft = info.perDay[today] || 0;
    const focus = [];
    let before = 0;
    for (const st of stages) {
      if (st.status === 'done' || !st.remainingMin) continue;
      if (before < todayLeft) focus.push(st.title);
      before += st.remainingMin;
      if (before >= todayLeft) break;
    }
    const m = morningOf.get(t.id);
    const doneToday = t.status === 'done' && todayCredit.has(t.id);
    return {
      ...t, info, stages, focus, remainingH, doneToday,
      todaySuggestedMin: doneToday ? (m && m.todaySuggested) || todayCredit.get(t.id) : info.todaySuggested,
      todayCreditMin: todayCredit.get(t.id) || 0,
      lowH: remainingH === null ? null : roundHalf(remainingH * lo), highH: remainingH === null ? null : roundHalf(remainingH * hi),
    };
  });
  return {
    ok: true, version: VERSION, format: FORMAT, now, today, timezone: tz, data: d, tasks, plan,
    errors: n.errors, warnings: n.warnings,
  };
}

// ---- 给 AI 看的文字摘要（scripts/planner.cjs check 输出）----
function fmtH(min) {
  if (min === null || min === undefined) return '未知';
  const h = Math.round((min / 60) * 10) / 10;
  return `${h} 小时`;
}
function mdDate(date) { const [, m, dd] = date.split('-').map(Number); return `${m}/${dd}`; }
const WDN = ['日', '一', '二', '三', '四', '五', '六'];

function summarize(r) {
  if (!r.ok) return [`✗ 数据无法使用：${r.fatal}`, ...r.errors.map((e) => `  - ${e}`)].join('\n');
  const L = [];
  L.push(r.errors.length ? `✗ 有 ${r.errors.length} 处错误，必须改正：` : '✓ 格式正确');
  for (const e of r.errors) L.push(`  - ${e}`);
  if (r.warnings.length) { L.push(`提醒 ${r.warnings.length} 条（建议处理）：`); for (const w of r.warnings) L.push(`  - ${w}`); }
  const p = r.plan;
  L.push('');
  L.push(`今天：${r.today} 周${WDN[weekday(r.today)]}（时区 ${r.timezone}${r.data.timezoneSet ? '' : '，数据没写时区，按本机'}）`);
  const cap = p.dailyCap || {};
  L.push(`每天做任务上限：${cap.source === 'user' ? `用户设定 ${fmtH(cap.minutes)}` : cap.minutes ? `自动 ${fmtH(cap.minutes)}（够用的最小值）` : '不限'}`);
  if (r.data.defaulted.length) L.push(`按默认值计算：${r.data.defaulted.map((k) => ({ sleep_hours: '睡 8 小时', wake_time: '7:30 起床', life_hours: '吃饭洗漱 3 小时' }[k])).filter(Boolean).join('、')}`);
  L.push('');
  L.push('任务：');
  for (const t of r.tasks) {
    const i = t.info;
    const due = t.deadlineDate ? `截止 ${mdDate(t.deadlineDate)}${t.deadlineTime ? ` ${t.deadlineTime}` : '（几点未知）'}${t.deadlineTentative ? '（暂定）' : ''}` : '没有截止日期';
    if (t.status !== 'active') { L.push(`- ${t.title}：${t.status === 'done' ? '已完成' : '暂停'}；累计折算 ${round1(t.creditedH)} 小时`); continue; }
    L.push(`- ${t.title}：还需 ${t.remainingH === null ? '未知' : `${round1(t.remainingH)} 小时（约 ${t.lowH}–${t.highH} 小时，把握：${t.confidence}）`}；累计折算 ${round1(t.creditedH)} 小时；${due}`);
    const st = t.stages.map((s) => `${s.title} ${s.eta === 'done' ? '✓' : s.eta ? `预计 ${mdDate(s.eta)}` : s.remainingMin === null ? '待估' : '排不下'}`).join('；');
    if (st) L.push(`    阶段：${st}`);
    if (i.todaySuggested !== null) L.push(`    今天：建议 ${fmtH(t.todaySuggestedMin)}，已折算 ${fmtH(t.todayCreditMin)}，还差 ${fmtH(i.todayStill)}${t.focus.length ? `（做：${t.focus.join(' → ')}）` : ''}`);
    if (i.baselineMin) L.push(`    平均每天约 ${fmtH(i.baselineMin)}，共 ${i.availableDays} 个可用日`);
    if (i.shortfallMin > 0) L.push(`    ⚠ 截止前排不下约 ${fmtH(i.shortfallMin)}${i.shortfallNoCapMin === 0 ? '（取消每日上限就能排下）' : ''}`);
    if (i.state !== 'scheduled') L.push(`    状态：${{ no_deadline: '没有截止日期，不会排进每天', overdue: '已过截止', due_unknown_time: '今天截止但几点未知，今天不再排', no_estimate: '还没估算', no_remaining: '剩余为 0' }[i.state] || i.state}`);
  }
  L.push('');
  L.push('接下来 7 天：');
  for (const day of p.days.slice(0, 7)) {
    const items = day.tasks.filter((x) => x.minutes > 0).map((x) => `${x.title} ${fmtH(x.minutes)}`).join('，');
    const off = day.capacity.unavailable ? '（没空）' : '';
    const dues = r.tasks.filter((t) => t.deadlineDate === day.date && t.status === 'active').map((t) => `「${t.title}」截止`).join(' ');
    L.push(`  ${mdDate(day.date)} 周${WDN[day.weekday]}${day.isToday ? '（今天，剩余）' : ''}：${items || '—'}${off}${dues ? `  ${dues}` : ''}`);
  }
  const risks = p.warnings.filter((w) => w.kind !== 'no_estimate');
  if (risks.length) { L.push(''); L.push('风险：'); for (const w of risks.slice(0, 8)) L.push(`  - ${w.text}`); }
  if (r.data.questions.length) { L.push(''); L.push(`待用户回答 ${r.data.questions.length} 个问题（${r.data.questions.filter((q) => q.required).length} 个必须）`); }
  return L.join('\n');
}
