'use strict';
// One versioned local transaction per chat action. Reads JSON from stdin.
const fs = require('node:fs');
const { randomUUID, createHash } = require('node:crypto');
const { openDb, tx } = require('../src/db');
const store = require('../src/store');
const service = require('../src/service');
const time = require('../src/time');

function requiredText(value, label) {
  if (typeof value !== 'string' || !value.trim()) throw Error('缺少 ' + label);
}
function action(db, d) {
  if (d.op === 'intake') {
    requiredText(d.basis, '用户已表达的需求');
    const results = [];
    if (d.priority !== undefined) {
      if (!['habit','deadline'].includes(d.priority)) throw Error('未知优先顺序');
      db.prepare("INSERT OR REPLACE INTO meta VALUES ('priority',?)").run(d.priority);
      store.bumpRev(db);
    }
    if (d.settings) {
      results.push(store.update(db, 'chat_input', 'settings', 1, d.settingsVersion, d.settings, d.basis));
    }
    for (const item of d.items || []) {
      if (!['task', 'event', 'habit', 'day_override'].includes(item.type)) throw Error('未知建档类型');
      results.push(store.create(db, 'chat_input', item.type, item.fields, d.basis));
    }
    return results;
  }
  if (d.op !== 'finish') throw Error('未知操作');
  const task = store.getRow(db, 'task', d.task);
  if (!task || task.version !== d.version) throw Error('任务已变化，请重新读取');
  if (task.remaining_minutes == null) throw Error('请先估算任务基线');
  if (!Number.isSafeInteger(d.minutes) || d.minutes < 1) throw Error('折算分钟必须为正整数');
  requiredText(d.basis, '成果和折算依据');
  requiredText(d.uncertainty, '估算不确定性');
  const plan = service.getPlan(db, Date.now(), {persist:true});
  if (!(d.date === null || (time.isValidDate(d.date) && d.date <= plan.today))) throw Error('完成日期无效');
  if (d.minutes > task.remaining_minutes) throw Error('折算超过剩余量，请先独立记录范围或估算修订');
  const id = randomUUID();
  db.prepare('INSERT INTO work_credits (id,task_id,date,date_known,minutes,basis,source_key,created_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(id, task.id, d.date || plan.today, d.date ? 1 : 0, d.minutes, d.basis, d.source, store.nowIso());
  const updated = store.update(db, 'codex', 'task', task.id, task.version, {
    remaining_minutes: task.remaining_minutes - d.minutes,
    estimate_basis: d.basis, estimate_uncertainty: d.uncertainty
  }, '登记成果并扣减同一份工作量');
  return { creditId:id, creditedMinutes:d.minutes, remainingMinutes:updated.remaining_minutes };
}
try {
  const d = JSON.parse(fs.readFileSync(0, 'utf8'));
  requiredText(d.source, '稳定来源标识');
  const db = openDb();
  const result = tx(db, () => {
    const digest = createHash('sha256').update(JSON.stringify(d)).digest('hex');
    const old = db.prepare('SELECT * FROM chat_receipts WHERE source=?').get(d.source);
    if (old) {
      if (old.digest !== digest) throw Error('此来源已有不同记录，请核对历史');
      return {alreadyRecorded:true, result:JSON.parse(old.result)};
    }
    const result = action(db,d);
    db.prepare('INSERT INTO chat_receipts VALUES (?,?,?)').run(d.source,digest,JSON.stringify(result));
    return {alreadyRecorded:false,result};
  });
  console.log(JSON.stringify(result)); db.close();
} catch (e) { console.error(e.message); process.exitCode = 1; }
