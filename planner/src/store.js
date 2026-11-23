'use strict';
// 数据读写层：字段校验、乐观并发版本号、操作者权限与变更记录。
// actor 为 'user'（网页/本人）或 'codex'（Codex 命令行或接口）。

const crypto = require('node:crypto');
const T = require('./time');
const { tx } = require('./db');

class AppError extends Error {
  constructor(status, code, message, extra = {}) { super(message); this.status = status; this.code = code; this.extra = extra; }
}

const ACTORS = ['user', 'codex', 'chat_input'];

// 字段类型：s 文本、S 必填文本、d 日期、D 必填日期、t 钟点、T 必填钟点、i 非负整数、I 必填非负整数、b 布尔、z 时区、w 星期数组、e:a|b 枚举
const ENTITIES = {
  task: {
    table: 'tasks', bumpsRev: true,
    fields: {
      title: 'S', notes: 's', deadline_date: 'd', deadline_time: 't', deadline_tz: 'z', deadline_tentative: 'b',
      remaining_minutes: 'i', estimate_basis: 's', estimate_uncertainty: 's',
      historical_known: 'b', historical_minutes: 'i', status: 'e:active|done|paused|archived',
    },
    defaults: { status: 'active', deadline_tentative: false, historical_known: false },
    codexFields: ['remaining_minutes', 'estimate_basis', 'estimate_uncertainty'],
    check(r) {
      if (r.deadline_time && !r.deadline_date) throw bad('有截止时刻时必须填写截止日期');
      if (r.deadline_date && !r.deadline_tz) throw bad('截止时间需要明确时区');
      if (r.historical_known && (r.historical_minutes === null || r.historical_minutes === undefined)) throw bad('已知历史投入时请填写分钟数（可为 0）');
      if (!r.historical_known) r.historical_minutes = null;
    },
  },
  progress_log: {
    table: 'progress_logs', bumpsRev: false,
    fields: { task_id: 'S', date: 'D', minutes: 'i', note: 's' },
    codexFields: [],
    check(r, db) {
      if (!db.prepare('SELECT 1 FROM tasks WHERE id = ?').get(r.task_id)) throw bad('任务不存在');
      if ((r.minutes === null || r.minutes === undefined) && !r.note) throw bad('请至少填写投入时长或文字进度');
      if (r.minutes !== null && r.minutes > 1440) throw bad('单条投入不能超过 1440 分钟');
    },
  },
  habit: {
    table: 'habits', bumpsRev: true,
    fields: {
      title: 'S', notes: 's', minutes_per_session: 'I', frequency: 'e:daily|weekdays|every_n_days',
      weekdays: 'w', interval_days: 'i', phase_start: 'D', phase_end: 'd', status: 'e:active|paused|ended',
    },
    defaults: { status: 'active' },
    codexFields: [],
    check(r) {
      if (r.frequency === 'weekdays' && !(r.weekdays && r.weekdays.length)) throw bad('请选择习惯在星期几进行');
      if (r.frequency === 'every_n_days' && !(r.interval_days >= 1)) throw bad('请填写间隔天数');
      if (r.phase_end && r.phase_end < r.phase_start) throw bad('阶段结束日不能早于开始日');
      if (r.minutes_per_session < 1 || r.minutes_per_session > 1440) throw bad('每次时长需在 1–1440 分钟');
    },
  },
  habit_log: {
    table: 'habit_logs', bumpsRev: false,
    fields: { habit_id: 'S', date: 'D', status: 'e:done|partial|skipped', minutes: 'i', note: 's' },
    codexFields: [],
    check(r, db) { if (!db.prepare('SELECT 1 FROM habits WHERE id = ?').get(r.habit_id)) throw bad('习惯不存在'); },
  },
  event: {
    table: 'events', bumpsRev: true,
    fields: {
      title: 'S', notes: 's', start_date: 'D', start_time: 'T', end_time: 'T', tz: 'z',
      recurrence: 'e:none|daily|weekly', weekdays: 'w', until_date: 'd',
      prep_minutes: 'i', travel_to_minutes: 'i', travel_back_minutes: 'i', tentative: 'b',
    },
    defaults: { recurrence: 'none', prep_minutes: 0, travel_to_minutes: 0, travel_back_minutes: 0, tentative: false },
    codexFields: [],
    check(r) {
      if (!r.tz) throw bad('固定事项需要明确时区');
      if (r.start_time === r.end_time) throw bad('开始与结束时间不能相同');
      if (r.recurrence === 'weekly' && !(r.weekdays && r.weekdays.length)) throw bad('每周重复需选择星期几');
      if (r.until_date && r.until_date < r.start_date) throw bad('重复截止日不能早于开始日期');
      for (const k of ['prep_minutes', 'travel_to_minutes', 'travel_back_minutes']) if (r[k] === null || r[k] === undefined) r[k] = 0;
    },
  },
  day_override: {
    table: 'day_overrides', bumpsRev: true,
    fields: { date: 'D', unavailable: 'b', task_cap_minutes: 'i', note: 's' },
    defaults: { unavailable: false },
    codexFields: [],
    check(r) { if (r.task_cap_minutes !== null && r.task_cap_minutes > 1440) throw bad('上限不能超过 1440 分钟'); },
  },
  plan_override: {
    table: 'plan_overrides', bumpsRev: true,
    fields: { task_id: 'S', date: 'D', minutes: 'I', reason: 's' },
    codexFields: ['task_id', 'date', 'minutes', 'reason'],
    check(r, db) {
      if (!db.prepare('SELECT 1 FROM tasks WHERE id = ?').get(r.task_id)) throw bad('任务不存在');
      if (r.minutes > 1440) throw bad('计划时长不能超过 1440 分钟');
    },
  },
  settings: {
    table: 'settings', bumpsRev: true, singleton: true,
    fields: {
      timezone: 'z', sleep_minutes: 'I', wake_time: 'T', life_reserve_minutes: 'I', daily_task_cap_minutes: 'i',
      horizon_days: 'I', notify_risk: 'b', notify_estimate: 'b', notify_run_failure: 'b',
      daily_cap_mode: 'e:ai|user|none', ai_daily_cap_minutes: 'i', ai_daily_cap_basis: 's',
    },
    // Codex 只能写自己的建议值；是否采用（daily_cap_mode）和用户自己的上限只能由用户改
    codexFields: ['ai_daily_cap_minutes', 'ai_daily_cap_basis'],
    check(r) {
      if (r.sleep_minutes < 180 || r.sleep_minutes > 900) throw bad('睡眠时长需在 180–900 分钟');
      if (r.life_reserve_minutes > 900) throw bad('生活预留不能超过 900 分钟');
      if (r.daily_task_cap_minutes !== null && r.daily_task_cap_minutes > 1440) throw bad('每日任务上限不能超过 1440 分钟');
      if (r.ai_daily_cap_minutes !== null && (r.ai_daily_cap_minutes < 30 || r.ai_daily_cap_minutes > 1440)) throw bad('建议的每日时长需在 30–1440 分钟');
      if (!r.daily_cap_mode) r.daily_cap_mode = 'ai';
      if (r.daily_cap_mode === 'user' && r.daily_task_cap_minutes === null) throw bad('自己设定每日上限时请填写小时数');
      if (r.horizon_days < 1 || r.horizon_days > 60) throw bad('预览天数需在 1–60');
      r.configured = true;
    },
  },
};

function bad(msg) { return new AppError(400, 'invalid', msg); }

function coerce(type, value, name) {
  const required = /^[SDTI]$/.test(type);
  if (value === undefined || value === null || value === '') {
    if (required) throw bad(`缺少必填字段：${name}`);
    if (type === 'b') return false;
    if (type === 'w') return null;
    return null;
  }
  switch (type.toLowerCase()) {
    case 's': {
      if (typeof value !== 'string') throw bad(`${name} 应为文本`);
      const v = value.trim();
      if (v.length > 5000) throw bad(`${name} 过长`);
      if (!v && required) throw bad(`缺少必填字段：${name}`);
      return v || null;
    }
    case 'd': if (!T.isValidDate(value)) throw bad(`${name} 不是有效日期（YYYY-MM-DD）`); return value;
    case 't': if (!T.isValidTime(value)) throw bad(`${name} 不是有效时间（HH:MM）`); return value;
    case 'i': {
      const n = typeof value === 'string' ? Number(value) : value;
      if (!Number.isInteger(n) || n < 0) throw bad(`${name} 应为非负整数`);
      return n;
    }
    case 'b': if (typeof value !== 'boolean' && value !== 0 && value !== 1) throw bad(`${name} 应为布尔值`); return !!value;
    case 'z': if (!T.isValidTimeZone(value)) throw bad(`${name} 不是有效时区`); return value;
    case 'w': {
      if (!Array.isArray(value) || value.some((x) => !Number.isInteger(x) || x < 0 || x > 6)) throw bad(`${name} 应为 0–6 的数组`);
      return [...new Set(value)].sort();
    }
    default: {
      const opts = type.slice(2).split('|');
      if (!opts.includes(value)) throw bad(`${name} 应为 ${opts.join('/')}`);
      return value;
    }
  }
}

function toDb(spec, row) {
  const out = {};
  for (const [k, type] of Object.entries(spec.fields)) {
    const v = row[k];
    out[k] = type === 'b' ? (v ? 1 : 0) : type === 'w' ? (v ? JSON.stringify(v) : null) : v ?? null;
  }
  return out;
}

function fromDb(spec, row) {
  if (!row) return row;
  const out = { ...row };
  for (const [k, type] of Object.entries(spec.fields)) {
    if (type === 'b') out[k] = !!row[k];
    if (type === 'w') out[k] = row[k] ? JSON.parse(row[k]) : null;
  }
  if ('configured' in out) out.configured = !!out.configured;
  if ('deadline_tentative' in out) out.deadline_tentative = !!out.deadline_tentative;
  return out;
}

function specOf(entity) {
  const s = ENTITIES[entity];
  if (!s) throw new AppError(404, 'unknown_entity', `未知类型：${entity}`);
  return s;
}

function checkActor(actor) { if (!ACTORS.includes(actor)) throw new AppError(400, 'bad_actor', `未知操作者：${actor}`); }

function nowIso() { return new Date().toISOString(); }
function newId() { return crypto.randomUUID().slice(0, 8) + crypto.randomUUID().slice(0, 4); }

function bumpRev(db) { db.prepare("UPDATE meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'data_rev'").run(); }
function dataRev(db) { return Number(db.prepare("SELECT value FROM meta WHERE key = 'data_rev'").get().value); }

function logChange(db, { actor, entity, id, action, before, after, reason, revertOf = null }) {
  const r = db.prepare(`INSERT INTO change_log (at, actor, entity, entity_id, action, before_json, after_json, reason, revert_of)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(nowIso(), actor, entity, String(id), action,
    before ? JSON.stringify(before) : null, after ? JSON.stringify(after) : null, reason || null, revertOf);
  return Number(r.lastInsertRowid);
}

function getRow(db, entity, id) {
  const spec = specOf(entity);
  const row = spec.singleton ? db.prepare(`SELECT * FROM ${spec.table} WHERE id = 1`).get()
    : db.prepare(`SELECT * FROM ${spec.table} WHERE id = ?`).get(id);
  return fromDb(spec, row);
}

function listRows(db, entity, where = '', params = []) {
  const spec = specOf(entity);
  return db.prepare(`SELECT * FROM ${spec.table} ${where}`).all(...params).map((r) => fromDb(spec, r));
}

function validate(spec, merged, db) {
  const row = {};
  for (const [k, type] of Object.entries(spec.fields)) row[k] = coerce(type, merged[k], k);
  if (spec.check) spec.check(row, db);
  return row;
}

function ensureCodexAllowed(spec, entity, actor, fields) {
  if (actor !== 'codex') return;
  const forbidden = fields.filter((f) => !spec.codexFields.includes(f));
  if (forbidden.length) {
    throw new AppError(403, 'forbidden_field', `Codex 不允许修改 ${entity} 的字段：${forbidden.join(', ')}（截止时间、实际投入、睡眠等只能由用户修改）`);
  }
}

function afterWrite(db, spec, entity, actor, before, after) {
  if (spec.bumpsRev) bumpRev(db);
  if (entity === 'settings' && before && before.ai_daily_cap_minutes !== after.ai_daily_cap_minutes) {
    db.prepare('UPDATE settings SET ai_daily_cap_at = ? WHERE id = 1').run(nowIso());
  }
  if (entity === 'task' && before && after && before.remaining_minutes !== after.remaining_minutes) {
    db.prepare('UPDATE tasks SET estimate_updated_at = ?, estimate_updated_by = ? WHERE id = ?').run(nowIso(), actor, after.id);
    const b = before.remaining_minutes, a = after.remaining_minutes;
    const settings = db.prepare('SELECT notify_estimate FROM settings WHERE id = 1').get();
    if (actor === 'codex' && settings.notify_estimate && b !== null && a !== null && (Math.abs(a - b) >= 120 || (b > 0 && Math.abs(a - b) / b >= 0.2))) {
      addNotice(db, { kind: 'estimate_change', level: 'info', actor: 'codex', task_id: after.id,
        text: `Codex 将「${after.title}」的预计剩余从 ${b} 分钟调整为 ${a} 分钟。` });
    }
  }
}

function create(db, actor, entity, data, reason) {
  checkActor(actor);
  const spec = specOf(entity);
  if (spec.singleton) throw new AppError(400, 'singleton', '设置只能更新');
  ensureCodexAllowed(spec, entity, actor, Object.keys(data).filter((k) => k in spec.fields));
  return tx(db, () => {
    const row = validate(spec, { ...(spec.defaults || {}), ...data }, db);
    const id = newId();
    const ts = nowIso();
    const dbRow = { id, ...toDb(spec, row), created_at: ts, updated_at: ts, version: 1 };
    if (entity === 'progress_log') dbRow.actor = actor;
    if (entity === 'plan_override') dbRow.actor = actor;
    if (entity === 'task' && row.remaining_minutes !== null) { dbRow.estimate_updated_at = ts; dbRow.estimate_updated_by = actor; }
    const cols = Object.keys(dbRow);
    db.prepare(`INSERT INTO ${spec.table} (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(...cols.map((c) => dbRow[c]));
    const created = getRow(db, entity, id);
    logChange(db, { actor, entity, id, action: 'create', before: null, after: created, reason });
    afterWrite(db, spec, entity, actor, null, created);
    return created;
  });
}

// 用户手动设定的某天时长优先，Codex 不能覆盖或删除
function protectUserInput(entity, actor, current) {
  if (entity === 'plan_override' && actor === 'codex' && current.actor === 'user') {
    throw new AppError(403, 'user_override', `用户手动设定了 ${current.date} 的时长，Codex 不能覆盖或删除`);
  }
}

function requireVersion(version) {
  if (!Number.isInteger(version)) throw new AppError(400, 'version_required', '更新需要提供 version（读取时的版本号），以防覆盖他人修改');
}

function conflict(current) {
  return new AppError(409, 'version_conflict', '数据已被其他操作修改（例如网页或 Codex 同时写入）。请重新读取后再修改。', { current });
}

function update(db, actor, entity, id, version, patch, reason) {
  checkActor(actor);
  requireVersion(version);
  const spec = specOf(entity);
  const keys = Object.keys(patch).filter((k) => k in spec.fields);
  const unknown = Object.keys(patch).filter((k) => !(k in spec.fields));
  if (unknown.length) throw bad(`未知字段：${unknown.join(', ')}`);
  ensureCodexAllowed(spec, entity, actor, keys);
  return tx(db, () => {
    const current = getRow(db, entity, id);
    if (!current) throw new AppError(404, 'not_found', '记录不存在');
    if (current.version !== version) throw conflict(current);
    protectUserInput(entity, actor, current);
    const row = validate(spec, { ...current, ...patch }, db);
    const dbRow = toDb(spec, row);
    if (spec.singleton) dbRow.configured = 1;
    if (entity === 'plan_override') dbRow.actor = actor;
    const cols = Object.keys(dbRow);
    const r = db.prepare(`UPDATE ${spec.table} SET ${cols.map((c) => `${c} = ?`).join(', ')}, updated_at = ?, version = version + 1
      WHERE id = ? AND version = ?`).run(...cols.map((c) => dbRow[c]), nowIso(), spec.singleton ? 1 : id, version);
    if (r.changes !== 1) throw conflict(getRow(db, entity, id));
    const updated = getRow(db, entity, id);
    logChange(db, { actor, entity, id: spec.singleton ? 1 : id, action: 'update', before: current, after: updated, reason });
    afterWrite(db, spec, entity, actor, current, updated);
    return getRow(db, entity, id);
  });
}

function remove(db, actor, entity, id, version, reason) {
  checkActor(actor);
  requireVersion(version);
  const spec = specOf(entity);
  if (spec.singleton) throw new AppError(400, 'singleton', '设置不能删除');
  if (actor === 'codex' && entity !== 'plan_override') throw new AppError(403, 'forbidden', 'Codex 只能删除自己的计划调整');
  return tx(db, () => {
    const current = getRow(db, entity, id);
    if (!current) throw new AppError(404, 'not_found', '记录不存在');
    if (current.version !== version) throw conflict(current);
    protectUserInput(entity, actor, current);
    if (entity === 'task') {
      const used = db.prepare('SELECT COUNT(*) c FROM progress_logs WHERE task_id = ?').get(id).c;
      if (used) throw new AppError(409, 'has_logs', '该任务已有进度记录，不能删除；可改为“归档”或“完成”。');
      db.prepare('DELETE FROM plan_overrides WHERE task_id = ?').run(id);
      db.prepare('DELETE FROM day_plans WHERE task_id = ?').run(id);
    }
    if (entity === 'habit') db.prepare('DELETE FROM habit_logs WHERE habit_id = ?').run(id);
    db.prepare(`DELETE FROM ${spec.table} WHERE id = ? AND version = ?`).run(id, version);
    logChange(db, { actor, entity, id, action: 'delete', before: current, after: null, reason });
    if (spec.bumpsRev) bumpRev(db);
    return { deleted: id };
  });
}

// 习惯打卡与计划调整按 (对象, 日期) 唯一，提供“新增或更新”。
function upsertByKey(db, actor, entity, keyFields, data, reason) {
  const spec = specOf(entity);
  const where = keyFields.map((k) => `${k} = ?`).join(' AND ');
  const existing = db.prepare(`SELECT id, version FROM ${spec.table} WHERE ${where}`).get(...keyFields.map((k) => data[k]));
  if (!existing) return create(db, actor, entity, data, reason);
  const version = data.version ?? existing.version;
  const patch = { ...data }; delete patch.version;
  return update(db, actor, entity, existing.id, version, patch, reason);
}

function addNotice(db, { kind, level = 'info', text, actor = 'system', task_id = null }) {
  const id = newId();
  db.prepare('INSERT INTO notices (id, at, kind, level, text, actor, task_id) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(id, nowIso(), kind, level, text, actor, task_id);
  return id;
}

function dismissNotice(db, id) {
  const r = db.prepare('UPDATE notices SET dismissed_at = ? WHERE id = ? AND dismissed_at IS NULL').run(nowIso(), id);
  if (!r.changes) throw new AppError(404, 'not_found', '提醒不存在或已处理');
}

function startRun(db, kind) {
  if (!['manual', 'scheduled'].includes(kind)) throw bad('kind 应为 manual 或 scheduled');
  const id = newId();
  db.prepare('INSERT INTO codex_runs (id, kind, started_at, status) VALUES (?, ?, ?, ?)').run(id, kind, nowIso(), 'running');
  return id;
}

function finishRun(db, id, status, summary) {
  if (!['ok', 'failed', 'no_change'].includes(status)) throw bad('status 应为 ok / no_change / failed');
  return tx(db, () => {
    const r = db.prepare("UPDATE codex_runs SET finished_at = ?, status = ?, summary = ? WHERE id = ? AND status = 'running'")
      .run(nowIso(), status, summary || null, id);
    if (!r.changes) throw new AppError(404, 'not_found', '运行记录不存在或已结束');
    const s = db.prepare('SELECT notify_run_failure FROM settings WHERE id = 1').get();
    if (status === 'failed' && s.notify_run_failure) addNotice(db, { kind: 'run_failed', level: 'warn', actor: 'codex', text: `Codex 分析失败：${summary || '未提供原因'}` });
    return db.prepare('SELECT * FROM codex_runs WHERE id = ?').get(id);
  });
}

const STRIP = ['id', 'version', 'created_at', 'updated_at', 'estimate_updated_at', 'estimate_updated_by', 'configured', 'actor'];

// 撤销一条变更：仅当记录自那次变更后未再被修改时才执行，避免覆盖之后的输入。
function revertChange(db, changeId, actor = 'user') {
  const ch = db.prepare('SELECT * FROM change_log WHERE id = ?').get(changeId);
  if (!ch) throw new AppError(404, 'not_found', '变更记录不存在');
  if (ch.reason === '登记成果并扣减同一份工作量') throw new AppError(409, 'linked_credit', '这笔修改关联成果记录，不能单独撤销估算');
  if (ch.reverted_by) throw new AppError(409, 'already_reverted', '该变更已被撤销');
  const spec = specOf(ch.entity);
  const before = ch.before_json ? JSON.parse(ch.before_json) : null;
  const after = ch.after_json ? JSON.parse(ch.after_json) : null;
  const current = getRow(db, ch.entity, ch.entity_id);
  const reason = `撤销变更 #${ch.id}`;
  let result;
  if (ch.action === 'update') {
    if (!current || current.version !== after.version) throw new AppError(409, 'changed_since', '该记录在这次变更之后又被修改过，无法直接撤销；请手动编辑。');
    const patch = {};
    for (const k of Object.keys(spec.fields)) if (!STRIP.includes(k)) patch[k] = before[k];
    result = update(db, actor, ch.entity, ch.entity_id, current.version, patch, reason);
  } else if (ch.action === 'create') {
    if (!current) throw new AppError(409, 'changed_since', '该记录已不存在');
    if (current.version !== after.version) throw new AppError(409, 'changed_since', '该记录创建后又被修改过，无法直接撤销。');
    result = remove(db, actor, ch.entity, ch.entity_id, current.version, reason);
  } else if (ch.action === 'delete') {
    if (current) throw new AppError(409, 'changed_since', '同 ID 的记录已存在');
    result = tx(db, () => {
      const row = { ...toDb(spec, before), id: before.id, created_at: before.created_at, updated_at: nowIso(), version: before.version + 1 };
      if ('actor' in before) row.actor = before.actor;
      const cols = Object.keys(row);
      db.prepare(`INSERT INTO ${spec.table} (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(...cols.map((c) => row[c]));
      const restored = getRow(db, ch.entity, before.id);
      logChange(db, { actor, entity: ch.entity, id: before.id, action: 'create', before: null, after: restored, reason });
      if (spec.bumpsRev) bumpRev(db);
      return restored;
    });
  }
  const last = db.prepare('SELECT MAX(id) id FROM change_log').get().id;
  db.prepare('UPDATE change_log SET reverted_by = ? WHERE id = ?').run(last, ch.id);
  db.prepare('UPDATE change_log SET revert_of = ? WHERE id = ?').run(ch.id, last);
  return result;
}

module.exports = {
  AppError, ENTITIES, create, update, remove, upsertByKey, getRow, listRows, addNotice, dismissNotice,
  startRun, finishRun, revertChange, dataRev, bumpRev, nowIso, newId,
};
