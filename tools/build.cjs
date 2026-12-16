'use strict';
// 维护者用：把 web/ 里的源文件合成技能自带的单文件网页 skills/life-planner/assets/planner.html。
// 用户和 AI 不需要运行它。用法：node tools/build.cjs（加 --check 只检查是否最新）
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const web = (name) => fs.readFileSync(path.join(root, 'web', name), 'utf8');
const out = path.join(root, 'skills', 'life-planner', 'assets', 'planner.html');

const coreData = web('core-data.js');
const version = /const VERSION = '([^']+)'/.exec(coreData)[1];
const core = [
  "/* 生活规划 · 规划核心：网页和 scripts/planner.cjs 共用的同一份计算代码（不读写文件、不联网） */",
  '(function (root) {',
  "'use strict';",
  web('algo.js'),
  coreData,
  'root.PlannerCore = { VERSION, FORMAT, CONFIDENCE, DEFAULTS, build, normalize, summarize, computePlan,',
  '  time: { localParts, zonedToMs, startOfDayMs, addDays, diffDays, weekday, isValidTimeZone, isValidDate } };',
  "})(typeof globalThis !== 'undefined' ? globalThis : this);",
].join('\n');
const app = web('app.js');
const style = web('style.css');

for (const [name, code] of [['core', core], ['app', app], ['style', style]]) {
  if (/<\/script|<!--/i.test(code)) throw new Error(`${name} 里出现了 </script 或 <!--，会截断网页`);
}
let html = web('template.html');
const put = (marker, code) => {
  if (html.split(marker).length !== 2) throw new Error(`模板里应该恰好有一个 ${marker}`);
  html = html.replace(marker, () => code);
};
put('/*@@STYLE@@*/', `\n${style}`);
put('/*@@CORE@@*/', `\n${core}\n`);
put('/*@@APP@@*/', `\n${app}\n`);
html = html.split('@@VERSION@@').join(version);
if (html.split('<script type="application/json" id="plan-data">null</script>').length !== 2) throw new Error('数据占位行不唯一');

if (process.argv.includes('--check')) {
  // 测试用：只检查 assets/planner.html 是不是由当前 web/ 源文件生成的，不写文件
  const current = fs.existsSync(out) ? fs.readFileSync(out, 'utf8') : '';
  if (current !== html) { console.error(`${path.relative(root, out)} 不是最新的：请运行 npm run build`); process.exit(1); }
  console.log(`${path.relative(root, out)} 是最新的（版本 ${version}）`);
} else {
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, html);
  console.log(`已生成 ${path.relative(root, out)}（${(Buffer.byteLength(html) / 1024).toFixed(0)} KB，版本 ${version}）`);
}
