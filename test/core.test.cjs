'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { PAGE, loadCore, example, clone, mini } = require('./helpers.cjs');

const C = loadCore();
const at = (date, time, tz = 'Asia/Shanghai') => C.time.zonedToMs(date, time, tz);
const build = (data, date = '2026-12-16', time = '10:00') => C.build(data, at(date, time), { viewerTz: 'Asia/Shanghai' });
const task = (r, id) => r.tasks.find((t) => t.id === id);
const minutesOn = (r, date, id) => {
  const day = r.plan.days.find((d) => d.date === date);
  const row = day && day.tasks.find((x) => x.taskId === id);
  return row ? row.minutes : 0;
};

test('网页模板：计算核心和界面代码都能解析，数据位置唯一', () => {
  const html = fs.readFileSync(PAGE, 'utf8');
  assert.equal(html.split('<script type="application/json" id="plan-data">null</script>').length, 2);
  const app = /<script id="planner-app">([\s\S]*?)<\/script>/.exec(html)[1];
  assert.doesNotThrow(() => new vm.Script(app));
  assert.equal(C.FORMAT, 'life-planner/1');
  assert.match(html, new RegExp(`<meta name="generator" content="life-planner ${C.VERSION.replace(/\./g, '\\.')}">`));
});

test('示例数据：没有错误，剩余由阶段算出，范围按把握', () => {
  const r = build(example(), '2026-12-16', '21:40');
  assert.equal(r.ok, true);
  assert.deepEqual(r.errors, []);
  const report = task(r, 'report'), exam = task(r, 'exam');
  assert.equal(report.remainingH, 9.5); // 6 − 1.5 + 3 + 2
  assert.deepEqual([report.lowH, report.highH], [6.5, 14.5]); // 中：0.7–1.5 倍，取 0.5
  assert.equal(exam.remainingH, 19);
  assert.deepEqual([exam.lowH, exam.highH], [9.5, 38]); // 低：0.5–2 倍
  assert.deepEqual(report.stages.map((s) => s.eta), ['done', '2026-12-19', '2026-12-21', '2026-12-22']);
  assert.equal(report.todayCreditMin, 90);
  assert.ok(r.plan.days.find((d) => d.date === '2026-12-25').capacity.unavailable, '12/25 没空');
  assert.equal(minutesOn(r, '2026-12-25', 'exam'), 0);
});

test('settings 写 null 等于没写：按默认作息，不报错（Node 和 Python 一致）', () => {
  const r = build({ ...mini(), settings: null }, '2026-12-16', '09:00');
  assert.deepEqual(r.errors, []);
  assert.equal(r.ok, true);
});

test('free_time：只在列出的时段排任务，没列到的日子不排，时段里的固定安排照扣', () => {
  // 周三到周日；只有工作日 19–22 点有空，周四 20–21 点有事
  const r = build(mini({
    settings: { free_time: [{ weekdays: [1, 2, 3, 4, 5], start: '19:00', end: '22:00' }] },
    fixed: [{ title: '组会', date: '2026-12-17', start: '20:00', end: '21:00' }],
  }), '2026-12-16', '10:00');
  assert.deepEqual(r.errors, []);
  const cap = (date) => r.plan.days.find((d) => d.date === date).capacity.physicalMin;
  assert.deepEqual(['2026-12-16', '2026-12-17', '2026-12-18', '2026-12-19', '2026-12-20'].map(cap), [180, 120, 180, 0, 0]);
  assert.equal(minutesOn(r, '2026-12-19', 'book'), 0);
  assert.ok(minutesOn(r, '2026-12-17', 'book') <= 120);
  assert.ok(task(r, 'book').shortfallMin > 0 || r.plan.warnings.some((w) => w.taskId === 'book'), '480 分钟排不下 600 分钟要提示');
  // 写错的时段报错，不会让网页崩掉
  const bad = build(mini({ settings: { free_time: [{ start: '19:00', end: '19:00' }, 'x'] } }));
  assert.equal(bad.errors.length, 2);
});

test('截止当天只排到截止前 1 小时；早上的考试当天不排', () => {
  const morning = build(mini({ tasks: [{ id: 'exam', title: '考试', deadline: '2026-12-18 09:00', confidence: '中', basis: 'x', stages: [{ id: 'a', title: '复习', hours: 3 }], progress: [] }] }));
  assert.equal(minutesOn(morning, '2026-12-18', 'exam'), 0);
  assert.equal(minutesOn(morning, '2026-12-16', 'exam') + minutesOn(morning, '2026-12-17', 'exam'), 180);
  // 明天 10:30 截止、工作量排不满：明天 7:30 起床，只能用到 9:30（今天的建议按早上的快照固定，所以看明天）
  const late = build(mini({ tasks: [{ id: 'hw', title: '作业', deadline: '2026-12-17 10:30', confidence: '中', basis: 'x', stages: [{ id: 'a', title: '写', hours: 30 }], progress: [] }] }));
  const m = minutesOn(late, '2026-12-17', 'hw');
  assert.ok(m > 0 && m <= 120, `应在 0–120 分钟之间，实际 ${m}`);
});

test('没指明阶段的进度按顺序填进未完成阶段；折算满但没标 done 会提醒', () => {
  const d = mini();
  d.tasks[0].stages = [{ id: 'a', title: '第一部分', hours: 4 }, { id: 'b', title: '第二部分', hours: 6 }];
  d.tasks[0].progress = [{ id: 'p1', date: '2026-12-15', hours: 5, what: '读了 150 页' }];
  const r = build(d);
  const t = task(r, 'book');
  assert.equal(t.remainingMin, 300);
  assert.deepEqual(t.stages.map((s) => s.remaining), [0, 5]);
  assert.ok(r.warnings.some((w) => w.includes('已折算满')));
});

test('标 done 的阶段剩余为 0；任务 done 后不再排', () => {
  const d = mini();
  d.tasks[0].stages = [{ title: '读完', hours: 10, status: 'done' }, { title: '写笔记', hours: 2 }];
  assert.equal(task(build(d), 'book').remainingMin, 120);
  d.tasks[0].status = 'done';
  const r = build(d);
  assert.equal(task(r, 'book').remainingMin, 0);
  assert.equal(minutesOn(r, '2026-12-17', 'book'), 0);
});

test('重复的进度只算一次：同 id 报错，内容完全相同提醒', () => {
  const d = mini();
  d.tasks[0].progress = [
    { id: 'p1', date: '2026-12-15', hours: 2, what: '读了 60 页' },
    { id: 'p1', date: '2026-12-15', hours: 2, what: '读了 60 页（换个说法）' },
    { date: '2026-12-14', hours: 1, what: '读了 30 页' },
    { date: '2026-12-14', hours: 1, what: '读了 30 页' },
  ];
  const r = build(d);
  assert.equal(task(r, 'book').remainingMin, 7 * 60);
  assert.ok(r.errors.some((e) => e.includes('重复')));
  assert.ok(r.warnings.some((w) => w.includes('内容完全相同')));
});

test('写了 remaining_hours 只提醒，不参与计算', () => {
  const d = mini();
  d.tasks[0].remaining_hours = 1;
  const r = build(d);
  assert.equal(task(r, 'book').remainingMin, 600);
  assert.ok(r.warnings.some((w) => w.includes('remaining_hours')));
});

test('截止时间的几种写法', () => {
  const dl = (v) => { const d = mini(); d.tasks[0].deadline = v; const r = build(d); return [task(r, 'book'), r]; };
  assert.deepEqual([dl('2026-12-21 24:00')[0].deadlineDate, dl('2026-12-21 24:00')[0].deadlineTime], ['2026-12-21', '23:59']);
  const [iso] = dl('2026-12-21T10:00:00Z'); // 换算到计划时区 UTC+8
  assert.deepEqual([iso.deadlineDate, iso.deadlineTime], ['2026-12-21', '18:00']);
  const [slash] = dl('2026/12/21 9:30');
  assert.deepEqual([slash.deadlineDate, slash.deadlineTime], ['2026-12-21', '09:30']);
  const [, bad] = dl('12月21日');
  assert.ok(bad.errors.some((e) => e.includes('deadline')));
});

test('星期 7 和「周日」都是周日', () => {
  const d = mini({ fixed: [{ title: '上班', weekdays: [7, '周一'], start: '09:00', end: '17:00' }] });
  const r = build(d);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.data.fixed[0].weekdays, [0, 1]);
});

test('进度日期晚于今天会提醒', () => {
  const d = mini();
  d.tasks[0].progress = [{ id: 'p1', date: '2026-12-20', hours: 1, what: '读了 30 页' }];
  assert.ok(build(d).warnings.some((w) => w.includes('晚于今天')));
});

test('没有截止日期的任务不排，并提醒', () => {
  const d = mini();
  delete d.tasks[0].deadline;
  const r = build(d);
  assert.equal(task(r, 'book').info.state, 'no_deadline');
  assert.equal(minutesOn(r, '2026-12-17', 'book'), 0);
  assert.ok(r.warnings.some((w) => w.includes('没有 deadline')));
});

test('今天的建议按早上固定：今天做了多少不改变建议，超额也不加量', () => {
  const base = build(mini(), '2026-12-16', '15:00');
  const S = task(base, 'book').todaySuggestedMin;
  assert.ok(S > 0);
  const d1 = mini();
  d1.tasks[0].progress = [{ id: 'p1', date: '2026-12-16', hours: 1, what: '读了 30 页' }];
  const r1 = build(d1, '2026-12-16', '15:00');
  assert.equal(task(r1, 'book').todaySuggestedMin, S);
  assert.equal(task(r1, 'book').todayCreditMin, 60);
  assert.equal(task(r1, 'book').info.todayStill, Math.max(0, S - 60));
  const d2 = mini();
  d2.tasks[0].progress = [{ id: 'p1', date: '2026-12-16', hours: (S + 60) / 60, what: '多读了一些' }];
  const r2 = build(d2, '2026-12-16', '15:00');
  assert.equal(task(r2, 'book').todaySuggestedMin, S);
  assert.equal(task(r2, 'book').info.todayStill, 0);
  assert.ok(minutesOn(r2, '2026-12-17', 'book') <= minutesOn(base, '2026-12-17', 'book'));
});

test('每天上限：自动时排得下；设得太低会报排不下', () => {
  const auto = build(mini());
  assert.equal(task(auto, 'book').info.shortfallMin || 0, 0);
  const d = mini({ settings: { daily_max_hours: 1 } });
  const capped = build(d);
  assert.ok(task(capped, 'book').info.shortfallMin > 0);
});

test('pins 固定某天某任务的时长', () => {
  const d = mini({ pins: [{ task: 'book', date: '2026-12-18', hours: 3, reason: '周五有空' }] });
  const r = build(d);
  assert.deepEqual(r.errors, []);
  assert.equal(minutesOn(r, '2026-12-18', 'book'), 180);
});

test('同样的数据和时间，结果完全一样', () => {
  const a = JSON.stringify(build(example(), '2026-12-17', '08:00'));
  const b = JSON.stringify(build(clone(example()), '2026-12-17', '08:00'));
  assert.equal(a, b);
});

test('不是对象的数据直接判为无法使用', () => {
  assert.equal(C.build([], Date.now()).ok, false);
  assert.equal(C.build(null, Date.now()).ok, false);
});

test('没写时区就按打开网页的电脑的时区', () => {
  const d = mini();
  delete d.timezone;
  const r = C.build(d, at('2026-12-16', '10:00', 'America/New_York'), { viewerTz: 'America/New_York' });
  assert.equal(r.timezone, 'America/New_York');
  assert.equal(r.data.timezoneSet, false);
  assert.equal(r.today, '2026-12-16');
});
