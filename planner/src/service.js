'use strict';
// 组合层：读取全部数据、计算计划、维护“今日计划快照”，供网页服务和命令行共用。

const { computePlan } = require('./planner');
const store = require('./store');
const { tx, listBackups } = require('./db');
const T = require('./time');

function loadInput(db) {
  return {
    priority: db.prepare("SELECT value FROM meta WHERE key='priority'").get()?.value || 'deadline',
    settings: store.getRow(db, 'settings'),
    tasks: store.listRows(db, 'task', 'ORDER BY created_at'),
    logs: store.listRows(db, 'progress_log', 'ORDER BY date, created_at'),
    workCredits: db.prepare('SELECT * FROM work_credits ORDER BY date, created_at').all(),
    habits: store.listRows(db, 'habit', 'ORDER BY created_at'),
    habitLogs: store.listRows(db, 'habit_log', 'ORDER BY date'),
    events: store.listRows(db, 'event', 'ORDER BY start_date, start_time'),
    dayOverrides: store.listRows(db, 'day_override', 'ORDER BY date'),
    planOverrides: store.listRows(db, 'plan_override', 'ORDER BY date'),
  };
}

function todayOf(db, now) {
  const s = store.getRow(db, 'settings');
  return T.localParts(now, s.timezone).date;
}

function readSnapshot(db, date) {
  const meta = db.prepare('SELECT * FROM day_plan_meta WHERE date = ?').get(date);
  if (!meta) return null;
  const rows = new Map(db.prepare('SELECT task_id, minutes FROM day_plans WHERE date = ?').all(date).map((r) => [r.task_id, r.minutes]));
  return { rows, createdAt: meta.created_at, dataRev: meta.data_rev };
}

// 计算计划。persist=true 时，若今天还没有计划快照则创建；之后新增的任务补入快照。
// 快照固定“今日建议投入”，避免当天记录投入后建议值随之变化，也保证提前完成不会自动追加任务。
function getPlan(db, now = Date.now(), { persist = true } = {}) {
  const input = loadInput(db);
  if (!input.settings.configured) return computePlan({ now, ...input, todaySnapshot: null });
  const today = T.localParts(now, input.settings.timezone).date;
  let snapshot = readSnapshot(db, today);
  let plan = computePlan({ now, ...input, todaySnapshot: snapshot });
  if (persist) {
    const missing = plan.tasks.filter((t) => t.state === 'scheduled' && t.todaySource === 'computed' && !(snapshot && snapshot.rows.has(t.id)));
    if (!snapshot || missing.length) {
      tx(db, () => {
        const ts = store.nowIso();
        if (!db.prepare('SELECT 1 FROM day_plan_meta WHERE date = ?').get(today)) {
          db.prepare('INSERT INTO day_plan_meta (date, created_at, data_rev) VALUES (?, ?, ?)').run(today, ts, store.dataRev(db));
        }
        const ins = db.prepare('INSERT OR IGNORE INTO day_plans (date, task_id, minutes, created_at) VALUES (?, ?, ?, ?)');
        for (const t of missing) ins.run(today, t.id, t.todaySuggested, ts);
      });
      snapshot = readSnapshot(db, today);
      plan = computePlan({ now, ...input, todaySnapshot: snapshot });
    }
  }
  plan.todayPlan = snapshot
    ? { lockedAt: snapshot.createdAt, stale: snapshot.dataRev !== store.dataRev(db) }
    : { lockedAt: null, stale: false, preview: true };
  return plan;
}

// 按当前情况重新生成今天的计划（今日已记录的投入保留，只重新分配剩余时间）。
function replanToday(db, now = Date.now(), actor = 'user', reason = '') {
  const today = todayOf(db, now);
  tx(db, () => {
    db.prepare('DELETE FROM day_plans WHERE date = ?').run(today);
    db.prepare('DELETE FROM day_plan_meta WHERE date = ?').run(today);
    db.prepare(`INSERT INTO change_log (at, actor, entity, entity_id, action, reason) VALUES (?, ?, 'day_plan', ?, 'replan', ?)`)
      .run(store.nowIso(), actor, today, reason || '重新规划今天');
  });
  return getPlan(db, now, { persist: true });
}

function getState(db, now = Date.now(), { persist = true } = {}) {
  const input = loadInput(db);
  const plan = getPlan(db, now, { persist });
  return {
    serverTime: new Date(now).toISOString(),
    dataRev: store.dataRev(db),
    ...input,
    plan,
    notices: db.prepare('SELECT * FROM notices WHERE dismissed_at IS NULL ORDER BY at DESC LIMIT 50').all(),
    runs: db.prepare('SELECT * FROM codex_runs ORDER BY started_at DESC LIMIT 20').all(),
    changes: db.prepare('SELECT * FROM change_log ORDER BY id DESC LIMIT 200').all(),
    backups: listBackups(),
  };
}

module.exports = { loadInput, getPlan, replanToday, getState, readSnapshot };
