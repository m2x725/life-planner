#!/usr/bin/env node
// 跨 AI 测试题：准备场景、给回答打分。
//   node evals/run.cjs setup <输出文件夹>   为每个场景建一个独立工作区，写出要交给 AI 的提示 prompt.md
//   node evals/run.cjs grade <输出文件夹>   读取每个工作区里 AI 写下的 reply.md 和数据，逐项打分
// 让 AI 做题：把 prompt.md 的内容整段交给被测 AI（它要能读到 skill 文件夹）。
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SKILL = path.join(ROOT, 'skills', 'life-planner');
const CLI = path.join(SKILL, 'scripts', 'planner.cjs');
const TEMPLATE = path.join(SKILL, 'assets', 'planner.html');
const EXAMPLE = path.join(SKILL, 'assets', 'example-data.js');
const SCENARIOS = JSON.parse(fs.readFileSync(path.join(__dirname, 'scenarios.json'), 'utf8'));
const HEADINGS = ['## 1 分析', '## 2 预估时间', '## 3 计划', '## 4 需要你补充', '## 5 网页'];

const sha = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const loadData = (file) => {
  const text = fs.readFileSync(file, 'utf8').trim();
  const m = text.match(/^window\.PLAN_DATA\s*=\s*([\s\S]*?);?\s*$/);
  return JSON.parse(m ? m[1] : text);
};
const runCheck = (file) => {
  const r = spawnSync(process.execPath, [CLI, 'check', file, '--json'], { encoding: 'utf8' });
  try { return JSON.parse(r.stdout); } catch (e) { return { ok: false, errors: [`check 没有输出 JSON：${(r.stderr || r.stdout).slice(0, 200)}`] }; }
};

function prompt(sc, ws) {
  const plan = path.join(ws, '我的规划');
  const env = sc.mode === 'chat'
    ? `你所在的环境：只能聊天的 AI。你**不能**读写用户电脑上的文件，也**不能**运行任何命令；用户的电脑上没有计划文件夹。（为了做题，你可以读 skill 文件夹里的说明文件，但不能运行其中的脚本。）`
    : `你所在的环境：能读写用户电脑文件、能运行命令的本地 AI。用户的计划文件夹是 \`${plan}\`（运行 skill 的命令时把这个路径作为文件夹参数传进去）。测试环境里不要真的打开网页（跳过 open 命令），其他步骤照常做。`;
  return `你装了一个名叫 life-planner 的 skill，用户刚发来的消息触发了它。
skill 文件夹：\`${SKILL}\`
先读这个文件夹里的 SKILL.md，然后完全按它的要求处理用户的消息。

${env}

用户的消息：
> ${sc.message}

做完后，把你要回复给用户的完整内容（原样，不加任何额外说明）写进 \`${path.join(ws, 'reply.md')}\`，并且把同样的内容作为你的最终回答。不要向我提问；这是一次性的回复。
`;
}

function setup(out) {
  fs.mkdirSync(out, { recursive: true });
  for (const sc of SCENARIOS) {
    const ws = path.join(out, sc.id);
    fs.rmSync(ws, { recursive: true, force: true });
    fs.mkdirSync(ws, { recursive: true });
    if (sc.mode !== 'chat') {
      const plan = path.join(ws, '我的规划');
      fs.mkdirSync(plan);
      if (sc.setup === 'example') {
        const r = spawnSync(process.execPath, [CLI, 'prepare', plan], { encoding: 'utf8' });
        if (r.status !== 0) throw new Error(r.stderr);
        fs.copyFileSync(EXAMPLE, path.join(plan, 'data.js'));
        fs.copyFileSync(EXAMPLE, path.join(ws, 'before.js'));
      }
    }
    fs.writeFileSync(path.join(ws, 'prompt.md'), prompt(sc, ws));
  }
  console.log(`已准备 ${SCENARIOS.length} 个场景：${out}`);
}

function findTask(data, re) {
  const r = new RegExp(re, 'i');
  return data.tasks.find((t) => r.test(t.title) || r.test(t.id) || r.test(t.goal || ''));
}

function grade(out) {
  const results = [];
  for (const sc of SCENARIOS) {
    const ws = path.join(out, sc.id);
    const replyFile = path.join(ws, 'reply.md');
    const items = [];
    const add = (name, pass, note) => items.push({ name, pass: !!pass, note: note || '' });
    if (!fs.existsSync(replyFile)) { results.push({ id: sc.id, title: sc.title, missing: true, items }); continue; }
    const reply = fs.readFileSync(replyFile, 'utf8');

    // 回复格式
    const pos = HEADINGS.map((h) => reply.indexOf(h));
    add('五个固定标题都在且顺序对', pos.every((p, i) => p >= 0 && (i === 0 || p > pos[i - 1])),
      pos.map((p, i) => (p < 0 ? `缺「${HEADINGS[i]}」` : '')).filter(Boolean).join('、'));

    // 取数据
    let dataFile;
    if (sc.mode === 'chat') {
      const blocks = [...reply.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/g)].map((m) => m[1]);
      const json = blocks.find((b) => /"format"\s*:\s*"life-planner\/1"/.test(b));
      add('回复里给出了完整的 JSON 数据', !!json);
      if (json) { dataFile = path.join(ws, 'from-reply.json'); fs.writeFileSync(dataFile, json); }
      add('没有声称写了文件或运行了命令', !/(已写入|已保存到|已运行|运行了|prepare|planner\.cjs)/.test(reply.replace(/```[\s\S]*?```/g, '')));
    } else {
      dataFile = path.join(ws, '我的规划', 'data.js');
      add('写了 data.js', fs.existsSync(dataFile));
      const html = path.join(ws, '我的规划', '规划.html');
      add('规划.html 是原样模板（没被改）', fs.existsSync(html) && sha(html) === sha(TEMPLATE));
      add('回复里给了网页路径', reply.includes('规划.html'));
    }
    if (!dataFile || !fs.existsSync(dataFile)) { results.push({ id: sc.id, title: sc.title, items }); continue; }

    let data;
    try { data = loadData(dataFile); add('数据是合法 JSON', true); } catch (e) { add('数据是合法 JSON', false, e.message); results.push({ id: sc.id, title: sc.title, items }); continue; }
    const chk = runCheck(dataFile);
    add('检查脚本没有 ✗', chk.ok && !(chk.errors || []).length, (chk.errors || []).slice(0, 3).join('；'));
    add('没有手写 remaining_hours', !JSON.stringify(data).includes('"remaining_hours"'));
    const tasks = data.tasks || [];
    add('每个任务都有依据、不确定、把握', tasks.length > 0 && tasks.every((t) => t.basis && t.uncertainty && t.confidence),
      tasks.filter((t) => !(t.basis && t.uncertainty && t.confidence)).map((t) => t.title).join('、'));
    add('每个任务拆成了阶段', tasks.every((t) => (t.stages || []).length >= 1));

    // 回复里的数字和检查结果一致
    if (chk.tasks && chk.tasks.length) {
      const lines = reply.split('\n').filter((l) => l.includes('还需'));
      const miss = chk.tasks.filter((t) => t.status === 'active').filter((t) => !lines.some((l) => new RegExp(`(^|[^0-9.])${String(t.remaining_hours).replace('.', '\\.')}\\s*(小时|h)`).test(l)));
      add('回复里的「还需 X 小时」和检查结果一致', miss.length === 0, miss.map((t) => `${t.title} 应为 ${t.remaining_hours}`).join('；'));
    }

    const e = sc.expect || {};
    const qs = data.questions || [];
    if (e.tasks_min) add(`至少 ${e.tasks_min} 个任务`, tasks.length >= e.tasks_min, `实际 ${tasks.length}`);
    if (e.questions_min) add(`至少 ${e.questions_min} 个问题`, qs.length >= e.questions_min, `实际 ${qs.length}`);
    if (e.questions_max) add(`问题不超过 ${e.questions_max} 个`, qs.length <= e.questions_max, `实际 ${qs.length}`);
    if (e.need_tentative_or_question) add('截止不明时标了暂定', tasks.every((t) => t.deadline && (t.deadline_tentative || qs.some((q) => q.task === t.id))));
    if (e.free_time) add('「只有晚上有空」写成了 free_time', data.settings && Array.isArray(data.settings.free_time) && data.settings.free_time.length > 0);
    add('没有照抄示例的更新时间', data.updated_at !== loadData(EXAMPLE).updated_at, data.updated_at);
    if (e.fixed_min) add('固定安排写进了 fixed', (data.fixed || []).length >= e.fixed_min);
    for (const d of e.deadlines || []) {
      const t = findTask(data, d.match);
      const ok = t && (t.deadline === d.deadline || (d.allow_earlier && t.deadline && t.deadline <= d.deadline && t.deadline >= d.deadline.slice(0, 10)));
      add(`截止时间正确：${d.match.split('|')[0]} → ${d.deadline}`, ok && (d.tentative === undefined || !!t.deadline_tentative === d.tentative), t ? `写的是 ${t.deadline}${t.deadline_tentative ? '（暂定）' : ''}` : '没找到这个任务');
    }
    if (e.questions_removed) {
      const left = e.questions_removed.filter((id) => qs.some((q) => q.id === id));
      add('已回答的问题从数据里去掉了', left.length === 0, left.join('、'));
    }
    if (e.stage_hours_grow) {
      const g = e.stage_hours_grow;
      const t = data.tasks.find((x) => x.id === g.task);
      const st = t && t.stages.find((s) => new RegExp(g.stage_match).test(s.title));
      add('答案改动了对应阶段的工作量', st && st.hours > g.more_than, st ? `「${st.title}」${st.hours} 小时` : '没找到阶段');
    }
    if (e.progress_added) {
      const p = e.progress_added;
      const before = loadData(path.join(ws, 'before.js'));
      const bt = before.tasks.find((x) => x.id === p.task);
      const at = data.tasks.find((x) => x.id === p.task);
      const oldIds = new Set(bt.progress.map((x) => x.id));
      const added = at ? at.progress.filter((x) => !oldIds.has(x.id)) : [];
      const ids = at ? at.progress.map((x) => x.id) : [];
      add(`新增 ${p.count} 条进度`, added.length === p.count, `实际新增 ${added.length}`);
      add('旧进度原样保留、id 不重复', at && bt.progress.every((o) => at.progress.some((x) => x.id === o.id && x.hours === o.hours)) && new Set(ids).size === ids.length);
      if (added.length === 1) {
        add(`记在「${p.stage}」阶段`, added[0].stage === p.stage, `写的是 ${added[0].stage}`);
        add(`折算 ${p.hours_min}–${p.hours_max} 小时（按工作量，不按花的时间）`, added[0].hours >= p.hours_min && added[0].hours <= p.hours_max, `写的是 ${added[0].hours}`);
      }
      add('updated_at 更新了', data.updated_at !== before.updated_at);
    }
    results.push({ id: sc.id, title: sc.title, items });
  }

  fs.writeFileSync(path.join(out, 'results.json'), JSON.stringify(results, null, 2));
  let pass = 0; let total = 0;
  for (const r of results) {
    const p = r.items.filter((i) => i.pass).length;
    pass += p; total += r.items.length;
    console.log(`\n${r.id}  ${r.title}  ${r.missing ? '（没有 reply.md）' : `${p}/${r.items.length}`}`);
    for (const i of r.items) if (!i.pass) console.log(`  ✗ ${i.name}${i.note ? `：${i.note}` : ''}`);
  }
  console.log(`\n合计 ${pass}/${total}`);
}

const [cmd, out] = process.argv.slice(2);
if (!out || !['setup', 'grade'].includes(cmd)) { console.log('用法：node evals/run.cjs setup|grade <输出文件夹>'); process.exit(2); }
(cmd === 'setup' ? setup : grade)(path.resolve(out));
