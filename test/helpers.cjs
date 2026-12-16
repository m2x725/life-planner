'use strict';
// 测试共用：从技能自带的网页里取出计算核心（和网页、planner.cjs 用的是同一份）。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const SKILL = path.join(ROOT, 'skills', 'life-planner');
const PAGE = path.join(SKILL, 'assets', 'planner.html');
const EXAMPLE = path.join(SKILL, 'assets', 'example-data.js');
const CLI = path.join(SKILL, 'scripts', 'planner.cjs');
const PY = path.join(SKILL, 'scripts', 'planner.py');

function loadCore() {
  const html = fs.readFileSync(PAGE, 'utf8');
  const code = /<script id="planner-core">([\s\S]*?)<\/script>/.exec(html)[1];
  // 在当前上下文运行，结果里的数组和对象才能直接用 deepStrictEqual 比较
  vm.runInThisContext(code, { filename: 'planner-core.js' });
  return globalThis.PlannerCore;
}

function readDataJs(file) {
  const t = fs.readFileSync(file, 'utf8').trim();
  return JSON.parse(t.replace(/^window\.PLAN_DATA\s*=\s*/, '').replace(/;\s*$/, ''));
}

const example = () => readDataJs(EXAMPLE);
const clone = (x) => JSON.parse(JSON.stringify(x));
const tmpDir = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `life-planner-${name}-`));

// 一个最小的任务数据，方便各测试改
function mini(extra = {}) {
  return {
    format: 'life-planner/1',
    updated_at: '2026-12-16T08:00:00+08:00',
    timezone: 'Asia/Shanghai',
    tasks: [{
      id: 'book', title: '读一本书', deadline: '2026-12-21', confidence: '中', basis: '300 页 ÷ 30 页/小时',
      stages: [{ id: 'read', title: '读完', hours: 10 }],
      progress: [],
    }],
    ...extra,
  };
}

module.exports = { ROOT, SKILL, PAGE, EXAMPLE, CLI, PY, loadCore, readDataJs, example, clone, tmpDir, mini };
