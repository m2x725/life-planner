'use strict';
// 两个命令行助手（planner.cjs / planner.py）的测试。全部在临时目录里跑，HOME 也指向临时目录，不碰真实的「我的规划」。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { PAGE, EXAMPLE, CLI, PY, loadCore, readDataJs, example, mini, tmpDir } = require('./helpers.cjs');

const C = loadCore();
const SLOT_EMPTY = '<script type="application/json" id="plan-data">null</script>';
const template = fs.readFileSync(PAGE, 'utf8');

function sandbox(name) {
  const dir = tmpDir(name);
  const home = path.join(dir, 'home');
  const cwd = path.join(dir, 'cwd');
  fs.mkdirSync(home); fs.mkdirSync(cwd);
  return { dir, home, cwd };
}
function run(cmd, args, box) {
  const env = { ...process.env, HOME: box.home, USERPROFILE: box.home, PYTHONIOENCODING: 'utf-8' };
  const r = spawnSync(cmd, args, { cwd: box.cwd, env, encoding: 'utf8' });
  if (r.error) throw r.error;
  return { code: r.status, out: r.stdout, err: r.stderr };
}
const node = (args, box) => run(process.execPath, [CLI, ...args], box);

const python = (() => {
  for (const cmd of ['python3', 'python']) {
    const r = spawnSync(cmd, ['-c', 'import sys; print(sys.version_info >= (3, 8))'], { encoding: 'utf8' });
    if (!r.error && r.status === 0 && r.stdout.trim() === 'True') return cmd;
  }
  return null;
})();
const py = (args, box) => run(python, ['-I', PY, ...args], box);
const writeData = (file, data) => fs.writeFileSync(file, `window.PLAN_DATA = ${JSON.stringify(data, null, 2)};\n`);

test('check --json 的数字和网页的计算核心一致', () => {
  const box = sandbox('json');
  const r = node(['check', EXAMPLE, '--now', '2026-12-16 21:40', '--json'], box);
  assert.equal(r.code, 0, r.err);
  const j = JSON.parse(r.out);
  const core = C.build(example(), C.time.zonedToMs('2026-12-16', '21:40', 'Asia/Shanghai'), { viewerTz: 'Asia/Shanghai' });
  assert.equal(j.ok, true);
  assert.equal(j.today, '2026-12-16');
  for (const t of core.tasks) {
    const jt = j.tasks.find((x) => x.id === t.id);
    assert.equal(jt.remaining_hours, t.remainingH);
    assert.deepEqual(jt.range_hours, [t.lowH, t.highH]);
    assert.equal(jt.today_suggested_minutes, t.todaySuggestedMin);
  }
  const day = j.days.find((d) => d.date === '2026-12-17');
  const coreDay = core.plan.days.find((d) => d.date === '2026-12-17');
  assert.deepEqual(day.tasks.map((x) => [x.id, x.minutes]), coreDay.tasks.filter((x) => x.minutes > 0).map((x) => [x.taskId, x.minutes]));
});

test('check 的文字输出给 AI 用：格式、剩余、阶段、风险', () => {
  const r = node(['check', EXAMPLE, '--now', '2026-12-16 21:40'], sandbox('text'));
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /✓ 格式正确/);
  assert.match(r.out, /课程报告：还需 9\.5 小时（约 6\.5–14\.5 小时，把握：中）/);
  assert.match(r.out, /写正文初稿 预计 12\/19/);
  assert.match(r.out, /待用户回答 2 个问题（1 个必须）/);
});

test('check 的退出码：数据错 1，用法错 2；错误信息说清楚哪里错', () => {
  const box = sandbox('codes');
  const bad = path.join(box.cwd, 'bad.js');
  fs.writeFileSync(bad, 'window.PLAN_DATA = {\n  "format": "life-planner/1",\n  "tasks": [],\n};\n');
  let r = node(['check', bad], box);
  assert.equal(r.code, 1);
  assert.match(r.err, /第 4 行/);
  const noPrefix = path.join(box.cwd, 'noprefix.js');
  fs.writeFileSync(noPrefix, '{"format":"life-planner/1","tasks":[]}');
  assert.equal(node(['check', noPrefix], box).code, 1);
  const gbk = path.join(box.cwd, 'gbk.js');
  fs.writeFileSync(gbk, Buffer.from([0x77, 0x69, 0x6e, 0x64, 0x6f, 0x77, 0x2e, 0x50, 0x4c, 0x41, 0x4e, 0x5f, 0x44, 0x41, 0x54, 0x41, 0x20, 0x3d, 0x20, 0x7b, 0x22, 0x74, 0x22, 0x3a, 0x22, 0xb6, 0xc1, 0xca, 0xe9, 0x22, 0x7d, 0x3b])); // 「读书」的 GBK 编码
  r = node(['check', gbk], box);
  assert.equal(r.code, 1);
  assert.match(r.err, /不是 UTF-8/);
  const fields = path.join(box.cwd, 'fields.js');
  const d = mini();
  d.tasks[0].deadline = '12月21日';
  writeData(fields, d);
  r = node(['check', fields, '--now', '2026-12-16 10:00'], box);
  assert.equal(r.code, 1);
  assert.match(r.out, /deadline "12月21日" 格式不对/);
  assert.equal(node(['nonsense'], box).code, 2);
  assert.equal(node(['check', '--now'], box).code, 2);
  assert.equal(node(['check', path.join(box.cwd, 'missing.js')], box).code, 2);
});

test('UTF-16 写的 data.js 能读，但会提醒改成 UTF-8', () => {
  const box = sandbox('utf16');
  const f = path.join(box.cwd, 'data.js');
  const text = `window.PLAN_DATA = ${JSON.stringify(mini())};`;
  fs.writeFileSync(f, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]));
  const r = node(['check', f, '--now', '2026-12-16 10:00'], box);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /UTF-16/);
});

test('prepare：默认建在主目录的「我的规划」，放好网页，报告时间', () => {
  const box = sandbox('prep');
  const r = node(['prepare'], box);
  assert.equal(r.code, 0, r.err);
  const folder = path.join(box.home, '我的规划');
  assert.equal(fs.readFileSync(path.join(folder, '规划.html'), 'utf8'), template);
  assert.match(r.out, /还没有 data\.js（新计划）/);
  assert.match(r.out, /本机现在：\d{4}-\d{2}-\d{2} \d{2}:\d{2} 周./);
  assert.equal(fs.existsSync(path.join(box.cwd, '我的规划')), false);
});

test('prepare：当前目录已有「我的规划」就用它；同样的 data.js 不重复备份', () => {
  const box = sandbox('prep2');
  const folder = path.join(box.cwd, '我的规划');
  fs.mkdirSync(folder);
  writeData(path.join(folder, 'data.js'), example());
  let r = node(['prepare'], box);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /data\.js 已备份/);
  assert.match(r.out, /—— 现有计划 ——/);
  r = node(['prepare'], box);
  assert.match(r.out, /不重复备份/);
  assert.equal(fs.readdirSync(path.join(folder, '备份')).length, 1);
  assert.equal(fs.existsSync(path.join(box.home, '我的规划')), false);
});

test('prepare：单文件网页里的数据比 data.js 新时，取出来写进 data.js，旧文件都备份', () => {
  const box = sandbox('rescue');
  const folder = path.join(box.cwd, '我的规划');
  fs.mkdirSync(folder);
  const older = mini();
  writeData(path.join(folder, 'data.js'), older);
  const newer = mini({ updated_at: '2026-12-16T22:00:00+08:00' });
  newer.tasks[0].progress = [{ id: 'p1', date: '2026-12-16', hours: 1, what: '读了 30 页' }];
  const src = path.join(box.cwd, 'newer.js');
  writeData(src, newer);
  assert.equal(node(['bundle', src, path.join(folder, '规划.html')], box).code, 0);
  const r = node(['prepare', folder], box);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(readDataJs(path.join(folder, 'data.js')), newer);
  assert.equal(fs.readFileSync(path.join(folder, '规划.html'), 'utf8'), template);
  const backups = fs.readdirSync(path.join(folder, '备份')).sort();
  assert.equal(backups.filter((n) => n.startsWith('data-')).length, 1);
  assert.equal(backups.filter((n) => n.startsWith('规划-')).length, 1);
});

test('bundle / extract：往返不丢数据，数据里的 </script> 不会截断网页', () => {
  const box = sandbox('bundle');
  const d = mini();
  d.tasks[0].title = '读书 </script><script>alert(1)</script> & 笔记   换行';
  const src = path.join(box.cwd, 'data.js');
  writeData(src, d);
  const out = path.join(box.cwd, 'out', '规划.html');
  let r = node(['bundle', src, out], box);
  assert.equal(r.code, 0, r.err);
  const html = fs.readFileSync(out, 'utf8');
  assert.equal(html.includes('alert(1)</script>'), false);
  assert.equal(html.includes(SLOT_EMPTY), false);
  r = node(['extract', out, path.join(box.cwd, 'back.js')], box);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(readDataJs(path.join(box.cwd, 'back.js')), d);
  r = node(['extract', out], box);
  assert.deepEqual(JSON.parse(r.out.replace(/^window\.PLAN_DATA\s*=\s*/, '').replace(/;\s*$/, '')), d);
  assert.equal(node(['extract', src], box).code, 2);
});

test('Python 版：检查、剩余小时、打包和取出与 Node 版互通', { skip: python ? false : '没有 Python 3.8+' }, () => {
  const box = sandbox('py');
  let r = py(['check', EXAMPLE], box);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /课程报告：还需 9\.5 小时（约 6\.5–14\.5 小时，把握：中）/);
  assert.match(r.out, /驾照科目一：还需 19 小时（约 9\.5–38 小时，把握：低）/);

  const viaPy = path.join(box.cwd, 'py.html');
  assert.equal(py(['bundle', EXAMPLE, viaPy], box).code, 0);
  r = node(['extract', viaPy], box);
  assert.deepEqual(JSON.parse(r.out.replace(/^window\.PLAN_DATA\s*=\s*/, '').replace(/;\s*$/, '')), example());
  const viaNode = path.join(box.cwd, 'node.html');
  assert.equal(node(['bundle', EXAMPLE, viaNode], box).code, 0);
  assert.equal(py(['extract', viaNode, path.join(box.cwd, 'x.json')], box).code, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(box.cwd, 'x.json'), 'utf8')), example());

  const bad = path.join(box.cwd, 'bad.js');
  fs.writeFileSync(bad, 'window.PLAN_DATA = {"format": "life-planner/1", "tasks": [], "x": NaN};');
  assert.equal(py(['check', bad], box).code, 1);
  fs.writeFileSync(bad, 'window.PLAN_DATA = {"format": "life-planner/1", "tasks": [],};');
  r = py(['check', bad], box);
  assert.equal(r.code, 1);
  assert.match(r.err, /不是合格的 JSON/);

  writeData(bad, mini({ settings: { free_time: [{ start: '19:00', end: '19:00' }] } }));
  r = py(['check', bad], box);
  assert.equal(r.code, 1);
  assert.match(r.out + r.err, /free_time\[0\]/);
  assert.equal(node(['check', bad], box).code, 1);

  r = py(['prepare'], box);
  assert.equal(r.code, 0, r.err);
  assert.equal(fs.readFileSync(path.join(box.home, '我的规划', '规划.html'), 'utf8'), template);
});
