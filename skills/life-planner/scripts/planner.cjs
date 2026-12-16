#!/usr/bin/env node
'use strict';
// 生活规划 · 给 AI 用的命令行助手。只用 Node 自带模块（Node 14 及以上），不联网，只读写计划文件夹。
// 计算代码直接取自 ../assets/planner.html 里的 <script id="planner-core">，和网页是同一份，所以算出的数字和网页一致。
// 这个文件刻意不用 ?. 和 ??，好让太旧的 Node 也能看到下面的版本提示。

const major = Number(process.versions.node.split('.')[0]);
if (major < 14) {
  console.error(`需要 Node 14 或更高版本（现在是 ${process.version}）。也可以改用同目录的 planner.py（Python 3.8+）。`);
  process.exit(2);
}

const fs = require('fs');
const path = require('path');
const os = require('os');
const vm = require('vm');
const childProcess = require('child_process');

const SKILL_DIR = path.resolve(__dirname, '..');
const TEMPLATE = path.join(SKILL_DIR, 'assets', 'planner.html');
const FOLDER = '我的规划';
const PAGE = '规划.html';
const DATA = 'data.js';
const BACKUP = '备份';
const SLOT_OPEN = '<script type="application/json" id="plan-data">';
const SLOT_EMPTY = `${SLOT_OPEN}null</script>`;
const EMBED_RE = /<script type="application\/json" id="plan-data">([\s\S]*?)<\/script>/;

const HELP = `生活规划 · 命令行助手（Node 14+，不联网）

  node planner.cjs prepare [计划文件夹]
      第 1 步先运行。找到或新建计划文件夹（默认：当前目录下已有的「${FOLDER}」，否则 主目录/${FOLDER}），
      备份旧 data.js，放好最新的 ${PAGE}，报告本机现在的时间、时区和现有计划。
  node planner.cjs check [data.js | 计划文件夹] [--now 时间] [--tz 时区] [--json]
      检查数据，输出和网页一致的计算结果：每天做多少、阶段预计完成日、风险。有 ✗ 必须改到没有。
  node planner.cjs open [${PAGE} | 计划文件夹]
      用默认浏览器打开网页。
  node planner.cjs bundle <data.js | ${PAGE}> <输出.html>
      做成内嵌数据的单文件网页（云端 AI 给用户下载用）。
  node planner.cjs extract <${PAGE}> [输出 data.js]
      从单文件网页里取出数据。

退出码：0 正常；1 数据有错误；2 用法或文件问题。`;

class Stop extends Error {
  constructor(message, code) { super(message); this.code = code === undefined ? 2 : code; }
}
const fail = (message, code) => { throw new Stop(message, code); };
const exists = (p) => fs.existsSync(p);
const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch (e) { return false; } };

// ---------- 模板和计算核心 ----------
let templateCache = null;
function template() {
  if (templateCache) return templateCache;
  if (!exists(TEMPLATE)) fail(`找不到网页模板 ${TEMPLATE}：skill 不完整，请重新安装。`);
  const html = fs.readFileSync(TEMPLATE, 'utf8');
  if (html.split(SLOT_EMPTY).length !== 2) fail('网页模板被改动过（数据位置不对），请重新安装 skill。');
  templateCache = html;
  return html;
}
const versionOf = (html) => { const m = /<meta name="generator" content="life-planner ([^"]+)">/.exec(html); return m ? m[1] : null; };

let coreCache = null;
function core() {
  if (coreCache) return coreCache;
  const m = /<script id="planner-core">([\s\S]*?)<\/script>/.exec(template());
  if (!m) fail('网页模板里找不到计算代码，请重新安装 skill。');
  const ctx = vm.createContext({});
  vm.runInContext(m[1], ctx, { filename: 'planner-core.js' });
  if (!ctx.PlannerCore) fail('计算代码没有加载成功，请重新安装 skill。');
  coreCache = ctx.PlannerCore;
  return coreCache;
}

function localTz() {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch (e) { return 'UTC'; }
}

// ---------- 读数据 ----------
function readText(file) {
  let buf;
  try { buf = fs.readFileSync(file); } catch (e) {
    fail(e.code === 'ENOENT' ? `找不到文件：${file}` : `读不了 ${file}：${e.message}`);
  }
  const notes = [];
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    notes.push('文件是 UTF-16 编码（Windows PowerShell 的 >、Out-File 会这样写）。网页能读，但请改用 UTF-8 写入。');
    return { text: new TextDecoder('utf-16le').decode(buf.subarray(2)), notes };
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    notes.push('文件是 UTF-16 编码。网页能读，但请改用 UTF-8 写入。');
    return { text: new TextDecoder('utf-16be').decode(buf.subarray(2)), notes };
  }
  const start = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf ? 3 : 0;
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(buf.subarray(start)), notes };
  } catch (e) {
    fail(`${path.basename(file)} 不是 UTF-8 编码（可能是 GBK / ANSI），网页里中文会变成乱码。请用 UTF-8 重新写入。`, 1);
  }
}

function parseJson(body, file, fullText, offset) {
  try { return JSON.parse(body); } catch (e) {
    let where = '';
    const m = /position (\d+)/.exec(e.message);
    if (m) {
      const pos = offset + Number(m[1]);
      const before = fullText.slice(0, pos);
      where = `（第 ${before.split('\n').length} 行第 ${pos - before.lastIndexOf('\n')} 列附近）`;
    }
    fail(`${path.basename(file)} 不是合格的 JSON${where}：${e.message}。常见原因：多了或少了逗号、引号不是英文双引号、写了注释。`, 1);
  }
}

// 读 data.js / .json / 单文件网页，返回 { data, kind, notes }；网页里没有数据时 data 为 null
function loadData(file) {
  const r = readText(file);
  const text = r.text;
  const t = text.trim();
  if (/\.html?$/i.test(file) || /^<!doctype|^<html/i.test(t)) {
    const m = EMBED_RE.exec(text);
    if (!m) fail(`${path.basename(file)} 不是生活规划的网页（找不到数据位置）。`, 1);
    const body = m[1].trim();
    if (body === 'null' || body === '') return { data: null, kind: 'html', notes: r.notes };
    return { data: parseJson(body, file, text, text.indexOf(m[1])), kind: 'html', notes: r.notes };
  }
  const head = /^window\.PLAN_DATA\s*=\s*/.exec(t);
  if (head) {
    const body = t.slice(head[0].length).replace(/;\s*$/, '');
    return { data: parseJson(body, file, text, text.indexOf(t) + head[0].length), kind: 'js', notes: r.notes };
  }
  if (t.charAt(0) === '{') {
    if (/\.js$/i.test(file)) fail(`${path.basename(file)} 要以「window.PLAN_DATA = 」开头、以「;」结尾，网页才读得到。`, 1);
    return { data: parseJson(t, file, text, text.indexOf(t)), kind: 'json', notes: r.notes };
  }
  fail(`${path.basename(file)} 的开头应该是「window.PLAN_DATA = {」。`, 1);
}

const dataJs = (data) => `window.PLAN_DATA = ${JSON.stringify(data, null, 2)};\n`;

function writeAtomic(file, content) {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, file);
}

// ---------- 计划文件夹 ----------
function defaultFolder() {
  const here = path.resolve(FOLDER);
  if (isDir(here)) return here;
  return path.join(os.homedir(), FOLDER);
}

function resolveDataFile(arg) {
  const p = path.resolve(arg || defaultFolder());
  if (isDir(p)) return path.join(p, DATA);
  return p;
}

const pad2 = (n) => String(n).padStart(2, '0');
function stamp() {
  const d = new Date();
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
}

function backupTo(dir, prefix, ext, content) {
  fs.mkdirSync(dir, { recursive: true });
  const base = `${prefix}-${stamp()}`;
  let name = `${base}${ext}`;
  for (let i = 2; exists(path.join(dir, name)); i++) name = `${base}-${i}${ext}`;
  fs.writeFileSync(path.join(dir, name), content);
  return name;
}

function latestBackup(dir, prefix, ext) {
  if (!isDir(dir)) return null;
  const names = fs.readdirSync(dir).filter((n) => n.startsWith(`${prefix}-`) && n.endsWith(ext)).sort();
  return names.length ? path.join(dir, names[names.length - 1]) : null;
}

function updatedMs(data) {
  const t = data && typeof data.updated_at === 'string' ? Date.parse(data.updated_at) : NaN;
  return Number.isFinite(t) ? t : -Infinity;
}

// ---------- 输出辅助 ----------
const WDN = ['日', '一', '二', '三', '四', '五', '六'];
function nowLine(tz) {
  const C = core();
  const p = C.time.localParts(Date.now(), tz);
  return `本机现在：${p.date} ${p.time} 周${WDN[C.time.weekday(p.date)]}，时区 ${tz}`;
}

function pageNotes(dataFile) {
  const notes = [];
  const page = path.join(path.dirname(dataFile), PAGE);
  if (!exists(page)) {
    notes.push(`同一文件夹里还没有 ${PAGE}：运行 prepare 放一份（或把 skill 的 assets/planner.html 复制过去，改名为 ${PAGE}）。`);
    return notes;
  }
  const html = fs.readFileSync(page, 'utf8');
  const v = versionOf(html), tv = versionOf(template());
  if (v !== tv) notes.push(`${PAGE} 的版本（${v || '旧版'}）和 skill 自带的（${tv}）不同：运行 prepare 更新。`);
  const m = EMBED_RE.exec(html);
  if (m && m[1].trim() !== 'null') notes.push(`${PAGE} 里也内嵌了一份数据，网页会显示更新时间较新的那份；运行 prepare 可以合并成只用 data.js。`);
  return notes;
}

function parseNow(value, data, tz) {
  if (value === undefined) return Date.now();
  const C = core();
  const m = /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2})(?::\d{2})?)?$/.exec(String(value).trim());
  if (m) {
    const zone = data && C.time.isValidTimeZone(data.timezone) ? data.timezone : tz;
    return C.time.zonedToMs(m[1], m[2] || '09:00', zone);
  }
  const t = Date.parse(value);
  if (!Number.isFinite(t)) fail(`--now "${value}" 看不懂，应为 2026-12-16T21:30:00+08:00 或 "2026-12-16 21:30"。`);
  return t;
}

function jsonReport(r, notes) {
  if (!r.ok) return { ok: false, fatal: r.fatal, errors: r.errors, warnings: r.warnings, notes };
  return {
    ok: r.errors.length === 0,
    version: r.version,
    today: r.today,
    timezone: r.timezone,
    errors: r.errors,
    warnings: r.warnings,
    notes,
    daily_cap_minutes: r.plan.dailyCap ? r.plan.dailyCap.minutes : null,
    tasks: r.tasks.map((t) => ({
      id: t.id,
      title: t.title,
      status: t.status,
      state: t.info.state,
      remaining_hours: t.remainingH,
      range_hours: t.remainingH === null ? null : [t.lowH, t.highH],
      confidence: t.confidence,
      deadline: t.deadlineDate ? `${t.deadlineDate}${t.deadlineTime ? ` ${t.deadlineTime}` : ''}` : null,
      today_suggested_minutes: t.todaySuggestedMin,
      today_credited_minutes: t.todayCreditMin,
      shortfall_minutes: t.info.shortfallMin || 0,
      stages: t.stages.map((s) => ({ title: s.title, eta: s.eta, remaining_hours: s.remaining })),
    })),
    days: r.plan.days.map((d) => ({
      date: d.date,
      unavailable: !!d.capacity.unavailable,
      tasks: d.tasks.filter((x) => x.minutes > 0).map((x) => ({ id: x.taskId, title: x.title, minutes: x.minutes })),
    })),
  };
}

// ---------- 命令 ----------
function runCheck(file, opts) {
  const loaded = loadData(file);
  if (loaded.data === null) fail(`${path.basename(file)} 里没有内嵌数据（数据可能在同文件夹的 ${DATA} 里）。`, 1);
  const C = core();
  const tz = opts.tz || localTz();
  if (!C.time.isValidTimeZone(tz)) fail(`--tz "${tz}" 不是有效的时区名称（例如 Asia/Shanghai）。`);
  const now = parseNow(opts.now, loaded.data, tz);
  const r = C.build(loaded.data, now, { viewerTz: tz });
  const inSkill = path.resolve(file).startsWith(SKILL_DIR + path.sep);
  const notes = loaded.notes.concat(loaded.kind === 'js' && !inSkill ? pageNotes(file) : []);
  return { r, notes };
}

function cmdCheck(args) {
  const file = resolveDataFile(args._[0]);
  if (!exists(file)) fail(`还没有 ${file}。新计划先运行 prepare，再用写文件工具写 ${DATA}。`);
  const { r, notes } = runCheck(file, args);
  if (args.json) {
    console.log(JSON.stringify(jsonReport(r, notes), null, 2));
  } else {
    console.log(`检查：${file}`);
    console.log(core().summarize(r));
    if (notes.length) { console.log(''); for (const n of notes) console.log(`注意：${n}`); }
  }
  return !r.ok || r.errors.length ? 1 : 0;
}

function cmdPrepare(args) {
  const folder = path.resolve(args._[0] || defaultFolder());
  fs.mkdirSync(folder, { recursive: true });
  const pageFile = path.join(folder, PAGE);
  const dataFile = path.join(folder, DATA);
  const backupDir = path.join(folder, BACKUP);
  const tpl = template();
  const out = [`计划文件夹：${folder}`];

  // 1. 旧网页：内嵌了数据，或者根本不是这个模板，就先备份；内嵌数据比 data.js 新时取出来
  let pageState = '已放好';
  let rescued = false;
  if (exists(pageFile)) {
    const old = fs.readFileSync(pageFile, 'utf8');
    if (old === tpl) pageState = '已是最新';
    else {
      const m = EMBED_RE.exec(old);
      const body = m ? m[1].trim() : null;
      const embedded = body && body !== 'null' ? body : null;
      if (!m || embedded) out.push(`旧网页已备份：${BACKUP}/${backupTo(backupDir, '规划', '.html', old)}`);
      if (embedded) {
        const data = parseJson(embedded, pageFile, old, old.indexOf(body));
        let current = null;
        if (exists(dataFile)) { try { current = loadData(dataFile).data; } catch (e) { current = null; } }
        if (!exists(dataFile) || updatedMs(data) > updatedMs(current)) {
          if (exists(dataFile)) out.push(`data.js 已备份：${BACKUP}/${backupTo(backupDir, 'data', '.js', fs.readFileSync(dataFile))}`);
          writeAtomic(dataFile, dataJs(data));
          rescued = true;
          out.push(`旧网页里内嵌的数据比 data.js 新，已取出写进 ${DATA}。`);
        }
      }
      const ov = versionOf(old), nv = versionOf(tpl);
      pageState = embedded && ov === nv ? '已换成不带数据的网页，数据统一放在 data.js' : `已更新（${ov || '旧版'} → ${nv}）`;
    }
  }
  if (pageState !== '已是最新') writeAtomic(pageFile, tpl);

  // 2. 备份 data.js（和最近一次备份一样就不重复备份）
  if (exists(dataFile) && !rescued) {
    const cur = fs.readFileSync(dataFile);
    const last = latestBackup(backupDir, 'data', '.js');
    if (last && fs.readFileSync(last).equals(cur)) out.push(`data.js 和最近的备份 ${BACKUP}/${path.basename(last)} 相同，不重复备份。`);
    else out.push(`data.js 已备份：${BACKUP}/${backupTo(backupDir, 'data', '.js', cur)}`);
  }

  out.push(`网页：${pageFile}（${pageState}）`);
  out.push(exists(dataFile) ? `数据：${dataFile}` : `数据：还没有 ${DATA}（新计划）。第 3 步用你的写文件工具写到 ${dataFile}`);
  const tz = localTz();
  out.push(nowLine(tz));
  console.log(out.join('\n'));

  if (exists(dataFile)) {
    console.log('\n—— 现有计划 ——');
    try {
      const { r, notes } = runCheck(dataFile, { tz });
      console.log(core().summarize(r));
      for (const n of notes) console.log(`注意：${n}`);
    } catch (e) {
      if (!(e instanceof Stop)) throw e;
      console.log(`现有 data.js 读不了：${e.message}`);
    }
  }
  return 0;
}

function openFile(file) {
  const tries = process.platform === 'darwin' ? [['open', [file]]]
    : process.platform === 'win32' ? [['explorer.exe', [file]]]
      : [['xdg-open', [file]], ['wslview', [file]], ['gio', ['open', file]]];
  for (const [cmd, argv] of tries) {
    const r = childProcess.spawnSync(cmd, argv, { stdio: 'ignore', timeout: 15000, windowsHide: true });
    if (r.error) continue;
    if (process.platform === 'win32' || r.status === 0) return true; // explorer.exe 打开成功也会返回 1
  }
  return false;
}

function cmdOpen(args) {
  let target = path.resolve(args._[0] || defaultFolder());
  if (isDir(target)) target = path.join(target, PAGE);
  if (!exists(target)) fail(`找不到 ${target}：先运行 prepare。`);
  if (openFile(target)) console.log(`已用默认浏览器打开：${target}\n（如果打开它的不是浏览器，请右键选择用浏览器打开。）`);
  else console.log(`没能自动打开（可能没有图形界面）。请告诉用户双击打开：${target}`);
  return 0;
}

function embed(tpl, data) {
  const json = JSON.stringify(data)
    .replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  return tpl.replace(SLOT_EMPTY, () => `${SLOT_OPEN}${json}</script>`);
}

function cmdBundle(args) {
  const src = args._[0], out = args._[1];
  if (!src || !out) fail(`用法：node planner.cjs bundle <data.js | ${PAGE}> <输出.html>`);
  const loaded = loadData(path.resolve(src));
  if (loaded.data === null) fail(`${src} 里没有数据。`, 1);
  const r = core().build(loaded.data, Date.now(), { viewerTz: args.tz || localTz() });
  if (!r.ok) fail(`数据无法使用：${r.fatal}`, 1);
  const html = embed(template(), loaded.data);
  const dest = path.resolve(out);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  writeAtomic(dest, html);
  console.log(`已生成单文件网页：${dest}（${Math.round(Buffer.byteLength(html) / 1024)} KB，${r.tasks.length} 个任务）`);
  console.log('用户下载后双击就能打开；下次更新时请用户把这个文件发回来，用 extract 取出数据。');
  if (r.errors.length) {
    console.log(`✗ 数据有 ${r.errors.length} 处错误（网页会显示出来），请改正后重新生成：`);
    for (const e of r.errors) console.log(`  - ${e}`);
    return 1;
  }
  return 0;
}

function cmdExtract(args) {
  const src = args._[0], out = args._[1];
  if (!src) fail(`用法：node planner.cjs extract <${PAGE}> [输出 data.js]`);
  const loaded = loadData(path.resolve(src));
  if (loaded.kind !== 'html') fail('extract 只用于网页文件（.html）。');
  if (loaded.data === null) fail(`这个网页里没有内嵌数据（数据可能在同文件夹的 ${DATA} 里）。`, 1);
  const text = out && /\.json$/i.test(out) ? `${JSON.stringify(loaded.data, null, 2)}\n` : dataJs(loaded.data);
  if (!out) { process.stdout.write(text); return 0; }
  const dest = path.resolve(out);
  if (exists(dest)) {
    const name = backupTo(path.join(path.dirname(dest), BACKUP), path.basename(dest).replace(/\.[^.]+$/, ''), path.extname(dest), fs.readFileSync(dest));
    console.log(`原来的 ${path.basename(dest)} 已备份：${BACKUP}/${name}`);
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  writeAtomic(dest, text);
  console.log(`已取出到：${dest}`);
  return 0;
}

// ---------- 入口 ----------
function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const m = /^--([a-z]+)(?:=(.*))?$/.exec(a);
    if (!m) { args._.push(a); continue; }
    if (m[1] === 'json') { args.json = true; continue; }
    if (m[1] === 'now' || m[1] === 'tz') {
      const v = m[2] !== undefined ? m[2] : argv[++i];
      if (v === undefined) fail(`--${m[1]} 后面要跟一个值。`);
      args[m[1]] = v;
      continue;
    }
    if (m[1] === 'help') { args.help = true; continue; }
    fail(`不认识的选项 ${a}。运行 node planner.cjs help 查看用法。`);
  }
  return args;
}

function main(argv) {
  const cmd = argv[0];
  const args = parseArgs(argv.slice(1));
  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h' || args.help) { console.log(HELP); return 0; }
  if (cmd === 'version' || cmd === '--version') { console.log(versionOf(template())); return 0; }
  const run = { prepare: cmdPrepare, check: cmdCheck, open: cmdOpen, bundle: cmdBundle, extract: cmdExtract }[cmd];
  if (!run) fail(`不认识的命令「${cmd}」。可用：prepare、check、open、bundle、extract。`);
  return run(args);
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (e) {
  if (e instanceof Stop) { console.error(`✗ ${e.message}`); process.exitCode = e.code; }
  else { console.error(`✗ 出错了：${e && e.stack ? e.stack : e}`); process.exitCode = 2; }
}
