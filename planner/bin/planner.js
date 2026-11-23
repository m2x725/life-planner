#!/usr/bin/env node
'use strict';
// 命令行接口：供 Codex（手动或定时）读取与更新同一个本地数据库。
// 直接访问 SQLite，不依赖网页或浏览器保持打开；与网页同时写入时由事务和版本号防止覆盖。
// 输出均为 JSON；出错时写入 stderr 并以非零状态退出（版本冲突为 3）。

const fs = require('node:fs');
const { openDb, tx, createBackup, listBackups, restoreBackup, dbPath } = require('../src/db');
const store = require('../src/store');
const service = require('../src/service');

const HELP = `用法：node bin/planner.js <命令> [选项]

读取（不修改数据）：
  state                         全部数据 + 计划（JSON）
  plan                          仅计划结果
  history [--limit 50]          最近变更记录

Codex 可执行的修改（默认操作者 codex，会记录调整前后与原因）：
  set-estimate --task ID --version V --minutes N --reason 文本 [--basis 文本] [--uncertainty 文本]
  set-daily-cap --minutes N --basis 文本 --reason 文本   建议每天最多做任务多少分钟（用户自己设定了上限时不生效）
  set-plan --task ID --date YYYY-MM-DD --minutes N --reason 文本
  clear-plan --task ID --date YYYY-MM-DD --reason 文本
  apply --file 修改.json [--dry-run]        批量修改，全部成功才提交
  credit-date-unknown --id ID --task ID --version V --reason 文本 [--dry-run]
  notice --text 文本 [--level info|warn]
  run-start [--kind manual|scheduled]       记录一次分析开始，输出 id
  run-finish --id ID --status ok|no_change|failed [--summary 文本]
  backup [--label 名称] / backups

仅限用户本人（需加 --as user）：
  restore --file 备份名 --confirm 恢复
  revert --change 变更ID
  replan-today

数据库：${dbPath()}`;

function parseArgs(argv) {
  const [cmd, ...rest] = argv;
  const opts = {};
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (!a.startsWith('--')) throw new Error(`无法识别的参数：${a}`);
    const key = a.slice(2);
    const next = rest[i + 1];
    if (next === undefined || next.startsWith('--')) opts[key] = true;
    else { opts[key] = next; i++; }
  }
  return { cmd, opts };
}

function need(opts, ...keys) {
  for (const k of keys) if (opts[k] === undefined || opts[k] === true) throw new store.AppError(400, 'missing_arg', `缺少参数 --${k}`);
}
function int(v, name) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) throw new store.AppError(400, 'bad_arg', `--${name} 应为非负整数`);
  return n;
}

function setEstimate(db, actor, c) {
  if (!c.reason) throw new store.AppError(400, 'reason_required', '修改预计工作量必须写明原因');
  const patch = { remaining_minutes: c.minutes };
  if (c.basis !== undefined) patch.estimate_basis = c.basis;
  if (c.uncertainty !== undefined) patch.estimate_uncertainty = c.uncertainty;
  return store.update(db, actor, 'task', c.task, c.version, patch, c.reason);
}

function setPlan(db, actor, c) {
  if (!c.reason) throw new store.AppError(400, 'reason_required', '调整计划必须写明原因');
  return store.upsertByKey(db, actor, 'plan_override', ['task_id', 'date'], { task_id: c.task, date: c.date, minutes: c.minutes, reason: c.reason }, c.reason);
}

function setDailyCap(db, actor, c) {
  if (!c.reason || !c.basis) throw new store.AppError(400, 'reason_required', '建议每日时长必须写明依据（--basis）和原因（--reason）');
  const s = store.getRow(db, 'settings');
  if (!s.configured) throw new store.AppError(409, 'not_configured', '用户还没有设置作息，暂时不能给出每日时长建议');
  return store.update(db, actor, 'settings', 1, s.version, { ai_daily_cap_minutes: c.minutes, ai_daily_cap_basis: c.basis }, c.reason);
}

function clearPlan(db, actor, c) {
  const row = db.prepare('SELECT id, version FROM plan_overrides WHERE task_id = ? AND date = ?').get(c.task, c.date);
  if (!row) throw new store.AppError(404, 'not_found', '该日没有计划调整');
  return store.remove(db, actor, 'plan_override', row.id, row.version, c.reason);
}

function applyChanges(db, actor, doc, dryRun) {
  if (!doc || !Array.isArray(doc.changes)) throw new store.AppError(400, 'bad_file', '文件需包含 changes 数组');
  const results = [];
  const ROLLBACK = Symbol('dry-run');
  try {
    tx(db, () => {
      for (const [i, c] of doc.changes.entries()) {
        const reason = c.reason || doc.reason;
        try {
          if (c.op === 'set_estimate') results.push(setEstimate(db, actor, { ...c, reason }));
          else if (c.op === 'set_plan') results.push(setPlan(db, actor, { ...c, reason }));
          else if (c.op === 'set_daily_cap') results.push(setDailyCap(db, actor, { ...c, reason }));
          else if (c.op === 'clear_plan') results.push(clearPlan(db, actor, { ...c, reason }));
          else if (c.op === 'notice') results.push({ notice: store.addNotice(db, { kind: 'codex', level: c.level || 'info', text: c.text, actor, task_id: c.task || null }) });
          else throw new store.AppError(400, 'bad_op', `未知操作：${c.op}`);
        } catch (e) {
          if (e instanceof store.AppError) e.message = `第 ${i + 1} 项修改失败：${e.message}`;
          throw e;
        }
      }
      if (dryRun) throw ROLLBACK;
    });
  } catch (e) {
    if (e !== ROLLBACK) throw e;
    return { dryRun: true, ok: true, wouldApply: results.length };
  }
  return { ok: true, applied: results.length, results };
}

function main() {
  const { cmd, opts } = parseArgs(process.argv.slice(2));
  if (!cmd || cmd === 'help' || opts.help) { console.log(HELP); return; }
  const actor = opts.as === 'user' ? 'user' : 'codex';
  const userOnly = () => { if (actor !== 'user') throw new store.AppError(403, 'user_only', `${cmd} 仅限用户本人执行（需加 --as user）`); };
  const db = openDb();
  let out;
  switch (cmd) {
    case 'state': out = service.getState(db, Date.now(), { persist: false }); break;
    case 'plan': out = service.getPlan(db, Date.now(), { persist: false }); break;
    case 'history': out = db.prepare('SELECT * FROM change_log ORDER BY id DESC LIMIT ?').all(int(opts.limit || 50, 'limit')); break;
    case 'set-estimate':
      need(opts, 'task', 'version', 'minutes', 'reason');
      out = setEstimate(db, actor, { task: opts.task, version: int(opts.version, 'version'), minutes: int(opts.minutes, 'minutes'), reason: opts.reason, basis: opts.basis, uncertainty: opts.uncertainty });
      break;
    case 'set-plan':
      need(opts, 'task', 'date', 'minutes', 'reason');
      out = setPlan(db, actor, { task: opts.task, date: opts.date, minutes: int(opts.minutes, 'minutes'), reason: opts.reason });
      break;
    case 'set-daily-cap':
      need(opts, 'minutes', 'basis', 'reason');
      out = setDailyCap(db, actor, { minutes: int(opts.minutes, 'minutes'), basis: opts.basis, reason: opts.reason });
      break;
    case 'clear-plan': need(opts, 'task', 'date', 'reason'); out = clearPlan(db, actor, opts); break;
    case 'apply': {
      need(opts, 'file');
      let doc;
      try { doc = JSON.parse(fs.readFileSync(opts.file, 'utf8')); } catch (e) { throw new store.AppError(400, 'bad_file', `无法读取 JSON：${e.message}`); }
      out = applyChanges(db, actor, doc, !!opts['dry-run']);
      break;
    }
    case 'credit-date-unknown': {
      need(opts, 'id', 'task', 'version', 'reason');
      out = tx(db, () => {
        const task = store.getRow(db, 'task', opts.task);
        if (!task || task.version !== int(opts.version, 'version')) throw new store.AppError(409, 'version_conflict', '任务版本已变化');
        const before = db.prepare('SELECT * FROM work_credits WHERE id = ? AND task_id = ?').get(opts.id, opts.task);
        if (!before) throw new store.AppError(404, 'not_found', '折算记录不存在');
        if (opts['dry-run']) return { dryRun: true, ok: true, before, after: { ...before, date_known: 0 } };
        if (before.date_known === 0) return { ok: true, no_change: true };
        db.prepare('UPDATE work_credits SET date_known = 0 WHERE id = ?').run(opts.id);
        const after = { ...before, date_known: 0 };
        db.prepare('INSERT INTO change_log (at, actor, entity, entity_id, action, before_json, after_json, reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
          .run(store.nowIso(), actor, 'work_credit', opts.id, 'date_unknown', JSON.stringify(before), JSON.stringify(after), opts.reason);
        store.bumpRev(db);
        return { ok: true, credit: after };
      });
      break;
    }
    case 'notice': need(opts, 'text'); out = { id: store.addNotice(db, { kind: 'codex', level: opts.level === 'warn' ? 'warn' : 'info', text: opts.text, actor }) }; break;
    case 'run-start': out = { id: store.startRun(db, opts.kind || 'manual') }; break;
    case 'run-finish': need(opts, 'id', 'status'); out = store.finishRun(db, opts.id, opts.status, opts.summary); break;
    case 'backup': out = createBackup(db, opts.label || 'cli'); break;
    case 'backups': out = listBackups(); break;
    case 'restore':
      userOnly(); need(opts, 'file');
      if (opts.confirm !== '恢复') throw new store.AppError(400, 'confirm_required', '恢复会替换当前全部数据（会先自动备份当前数据），请加 --confirm 恢复');
      out = restoreBackup(db, opts.file);
      break;
    case 'revert': userOnly(); need(opts, 'change'); out = store.revertChange(db, int(opts.change, 'change'), 'user'); break;
    case 'replan-today': userOnly(); out = service.replanToday(db, Date.now(), 'user'); break;
    default: throw new store.AppError(400, 'unknown_cmd', `未知命令：${cmd}（运行 help 查看用法）`);
  }
  console.log(JSON.stringify(out, null, 2));
}

if (require.main === module) {
  try { main(); } catch (e) {
    const err = e instanceof store.AppError ? { error: e.message, code: e.code, ...e.extra } : { error: e.message };
    console.error(JSON.stringify(err, null, 2));
    process.exit(e.code === 'version_conflict' ? 3 : 1);
  }
}

module.exports = { applyChanges };
