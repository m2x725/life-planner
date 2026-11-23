'use strict';
// SQLite 持久化：网站服务与命令行（Codex）共用同一个数据库文件。
// WAL 模式 + busy_timeout 允许两个进程同时访问；写操作在 BEGIN IMMEDIATE 事务中执行。

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const SCHEMA_VERSION = 3;
const ROOT = path.resolve(__dirname, '..');
const DEFAULT_DATA_DIR = path.join(ROOT, 'data');

function dataDir() { return process.env.PLANNER_DATA_DIR ? path.resolve(process.env.PLANNER_DATA_DIR) : DEFAULT_DATA_DIR; }
function dbPath() { return path.join(dataDir(), 'planner.db'); }
function backupDir() { return path.join(dataDir(), 'backups'); }

const TABLES = [
  'meta', 'chat_receipts', 'settings', 'tasks', 'progress_logs', 'habits', 'habit_logs', 'events', 'day_overrides',
  'work_credits', 'plan_overrides', 'day_plans', 'day_plan_meta', 'change_log', 'notices', 'codex_runs',
];

const SCHEMA = `
CREATE TABLE IF NOT EXISTS chat_receipts (source TEXT PRIMARY KEY, digest TEXT NOT NULL, result TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  configured INTEGER NOT NULL DEFAULT 0,
  timezone TEXT NOT NULL,
  sleep_minutes INTEGER, wake_time TEXT, life_reserve_minutes INTEGER,
  daily_task_cap_minutes INTEGER, horizon_days INTEGER NOT NULL DEFAULT 14,
  daily_cap_mode TEXT NOT NULL DEFAULT 'ai', ai_daily_cap_minutes INTEGER, ai_daily_cap_basis TEXT, ai_daily_cap_at TEXT,
  notify_risk INTEGER NOT NULL DEFAULT 1, notify_estimate INTEGER NOT NULL DEFAULT 1, notify_run_failure INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, notes TEXT,
  deadline_date TEXT, deadline_time TEXT, deadline_tz TEXT, deadline_tentative INTEGER NOT NULL DEFAULT 0,
  remaining_minutes INTEGER, estimate_basis TEXT, estimate_uncertainty TEXT,
  estimate_updated_at TEXT, estimate_updated_by TEXT,
  historical_known INTEGER NOT NULL DEFAULT 0, historical_minutes INTEGER,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS progress_logs (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id), date TEXT NOT NULL,
  minutes INTEGER, note TEXT, actor TEXT NOT NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_logs_task ON progress_logs(task_id, date);
CREATE TABLE IF NOT EXISTS work_credits (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id), date TEXT NOT NULL, date_known INTEGER NOT NULL DEFAULT 1,
  minutes INTEGER NOT NULL CHECK(minutes >= 0), basis TEXT NOT NULL, source_key TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_work_credits_task ON work_credits(task_id, date);
CREATE TABLE IF NOT EXISTS habits (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, notes TEXT, minutes_per_session INTEGER NOT NULL,
  frequency TEXT NOT NULL, weekdays TEXT, interval_days INTEGER,
  phase_start TEXT NOT NULL, phase_end TEXT, status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS habit_logs (
  id TEXT PRIMARY KEY, habit_id TEXT NOT NULL REFERENCES habits(id), date TEXT NOT NULL,
  status TEXT NOT NULL, minutes INTEGER, note TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1,
  UNIQUE (habit_id, date)
);
CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, notes TEXT,
  start_date TEXT NOT NULL, start_time TEXT NOT NULL, end_time TEXT NOT NULL, tz TEXT NOT NULL,
  recurrence TEXT NOT NULL DEFAULT 'none', weekdays TEXT, until_date TEXT,
  prep_minutes INTEGER NOT NULL DEFAULT 0, travel_to_minutes INTEGER NOT NULL DEFAULT 0, travel_back_minutes INTEGER NOT NULL DEFAULT 0,
  tentative INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS day_overrides (
  id TEXT PRIMARY KEY, date TEXT NOT NULL UNIQUE, unavailable INTEGER NOT NULL DEFAULT 0,
  task_cap_minutes INTEGER, note TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS plan_overrides (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id), date TEXT NOT NULL,
  minutes INTEGER NOT NULL, reason TEXT, actor TEXT NOT NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1,
  UNIQUE (task_id, date)
);
CREATE TABLE IF NOT EXISTS day_plans (
  date TEXT NOT NULL, task_id TEXT NOT NULL, minutes INTEGER NOT NULL, created_at TEXT NOT NULL,
  PRIMARY KEY (date, task_id)
);
CREATE TABLE IF NOT EXISTS day_plan_meta (date TEXT PRIMARY KEY, created_at TEXT NOT NULL, data_rev INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS change_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, actor TEXT NOT NULL,
  entity TEXT NOT NULL, entity_id TEXT NOT NULL, action TEXT NOT NULL,
  before_json TEXT, after_json TEXT, reason TEXT, reverted_by INTEGER, revert_of INTEGER
);
CREATE TABLE IF NOT EXISTS notices (
  id TEXT PRIMARY KEY, at TEXT NOT NULL, kind TEXT NOT NULL, level TEXT NOT NULL, text TEXT NOT NULL,
  actor TEXT NOT NULL, task_id TEXT, dismissed_at TEXT
);
CREATE TABLE IF NOT EXISTS codex_runs (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, started_at TEXT NOT NULL, finished_at TEXT,
  status TEXT NOT NULL, summary TEXT
);
`;

function configure(db) {
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA synchronous = NORMAL;');
}

function openDb(file = dbPath()) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  configure(db);
  db.exec(SCHEMA);
  const v = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get();
  if (!v) {
    const now = new Date().toISOString();
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    db.prepare("INSERT INTO meta (key, value) VALUES ('schema_version', ?), ('data_rev', '0'), ('created_at', ?)").run(String(SCHEMA_VERSION), now);
    db.prepare('INSERT OR IGNORE INTO settings (id, configured, timezone, updated_at) VALUES (1, 0, ?, ?)').run(tz, now);
  } else if (Number(v.value) < SCHEMA_VERSION) {
    migrate(db, Number(v.value));
  } else if (Number(v.value) > SCHEMA_VERSION) {
    throw new Error(`数据库结构版本 ${v.value} 比程序版本 ${SCHEMA_VERSION} 新，请更新程序`);
  }
  return db;
}

// 结构升级：只增加字段，不删除已有数据
const MIGRATIONS = {
  3(db) {
    const cols = db.prepare("PRAGMA table_info(work_credits)").all().map(c => c.name);
    if (!cols.includes("date_known")) db.exec("ALTER TABLE work_credits ADD COLUMN date_known INTEGER NOT NULL DEFAULT 1");
  },
  // v2：每日任务上限分为“Codex 建议”和“用户自己设定”，用户设定优先
  2(db) {
    const cols = db.prepare('PRAGMA table_info(settings)').all().map((c) => c.name);
    if (!cols.includes('daily_cap_mode')) db.exec("ALTER TABLE settings ADD COLUMN daily_cap_mode TEXT NOT NULL DEFAULT 'ai'");
    for (const [c, t] of [['ai_daily_cap_minutes', 'INTEGER'], ['ai_daily_cap_basis', 'TEXT'], ['ai_daily_cap_at', 'TEXT']]) {
      if (!cols.includes(c)) db.exec(`ALTER TABLE settings ADD COLUMN ${c} ${t}`);
    }
    db.exec("UPDATE settings SET daily_cap_mode = CASE WHEN daily_task_cap_minutes IS NULL THEN 'ai' ELSE 'user' END");
  },
};

function migrate(db, from) {
  tx(db, () => {
    for (let v = from + 1; v <= SCHEMA_VERSION; v++) MIGRATIONS[v](db);
    db.prepare("UPDATE meta SET value = ? WHERE key = 'schema_version'").run(String(SCHEMA_VERSION));
  });
}

// 可嵌套：内层调用直接加入外层事务，便于把多项修改作为一个整体提交或回滚。
const txDepth = new WeakMap();
function tx(db, fn) {
  const depth = txDepth.get(db) || 0;
  if (depth > 0) {
    txDepth.set(db, depth + 1);
    try { return fn(); } finally { txDepth.set(db, depth); }
  }
  txDepth.set(db, 1);
  try { return txOuter(db, fn); } finally { txDepth.set(db, 0); }
}

function txOuter(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* 已回滚 */ }
    throw e;
  }
}

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${String(d.getMilliseconds()).padStart(3, '0')}`;
}

function createBackup(db, label = 'manual') {
  const dir = backupDir();
  fs.mkdirSync(dir, { recursive: true });
  const safe = String(label).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 30) || 'manual';
  const file = path.join(dir, `planner-${stamp()}-${safe}.db`);
  db.prepare('VACUUM INTO ?').run(file);
  return { name: path.basename(file), path: file, size: fs.statSync(file).size };
}

function listBackups() {
  const dir = backupDir();
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => /^planner-.*\.db$/.test(f)).sort().reverse()
    .map((f) => { const st = fs.statSync(path.join(dir, f)); return { name: f, size: st.size, mtime: st.mtime.toISOString() }; });
}

function resolveBackup(nameOrPath) {
  if (!nameOrPath) throw new Error('未指定备份文件');
  if (/^[\w.-]+$/.test(nameOrPath)) {
    const p = path.join(backupDir(), nameOrPath);
    if (fs.existsSync(p)) return p;
  }
  const p = path.resolve(nameOrPath);
  if (!fs.existsSync(p)) throw new Error(`找不到备份文件：${nameOrPath}`);
  return p;
}

// 恢复：先自动备份当前数据，再在一个事务中把备份内容整体替换进当前数据库。
function restoreBackup(db, nameOrPath) {
  const file = resolveBackup(nameOrPath);
  const probe = new DatabaseSync(file, { readOnly: true });
  let counts, srcVersion;
  try {
    const v = probe.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get();
    if (!v || Number(v.value) > SCHEMA_VERSION) throw new Error('备份文件不是本程序的数据库，或结构版本比程序新');
    srcVersion = Number(v.value);
    counts = Object.fromEntries(['tasks', 'progress_logs', 'habits', 'events'].map((t) => [t, probe.prepare(`SELECT COUNT(*) c FROM ${t}`).get().c]));
  } finally { probe.close(); }
  const safety = createBackup(db, 'pre-restore');
  db.prepare('ATTACH DATABASE ? AS src').run(file);
  try {
    db.exec('PRAGMA foreign_keys = OFF');
    tx(db, () => {
      // 按两边共有的列复制，旧版本备份缺少的新字段取默认值，再执行对应的升级
      for (const t of TABLES) {
        const srcCols = new Set(db.prepare(`PRAGMA src.table_info(${t})`).all().map((c) => c.name));
        const cols = db.prepare(`PRAGMA main.table_info(${t})`).all().map((c) => c.name).filter((c) => srcCols.has(c)).join(', ');
        db.exec(`DELETE FROM main.${t}`);
        if (cols) db.exec(`INSERT INTO main.${t} (${cols}) SELECT ${cols} FROM src.${t}`);
      }
      for (let v = srcVersion + 1; v <= SCHEMA_VERSION; v++) MIGRATIONS[v](db);
      db.prepare("UPDATE meta SET value = ? WHERE key = 'schema_version'").run(String(SCHEMA_VERSION));
      db.prepare("UPDATE meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'data_rev'").run();
    });
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
    db.exec('DETACH DATABASE src');
  }
  return { restoredFrom: path.basename(file), safetyBackup: safety.name, counts };
}

function backupInfo(name) {
  const file = resolveBackup(name);
  const probe = new DatabaseSync(file, { readOnly: true });
  try {
    const counts = Object.fromEntries(['tasks', 'progress_logs', 'habits', 'events'].map((t) => [t, probe.prepare(`SELECT COUNT(*) c FROM ${t}`).get().c]));
    const last = probe.prepare('SELECT MAX(at) at FROM change_log').get();
    return { name: path.basename(file), counts, lastChangeAt: last ? last.at : null };
  } finally { probe.close(); }
}

module.exports = {
  SCHEMA_VERSION, TABLES, openDb, tx, dbPath, dataDir, backupDir, createBackup, listBackups, restoreBackup, backupInfo,
};
