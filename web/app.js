'use strict';
// 生活规划 · 网页（只读）：显示 AI 写好的计划。数据来源按更新时间取最新的一份：
// 同文件夹的 data.js（本地 AI 写入）、页面里内嵌的数据（单文件版）、在本页粘贴导入的数据（只存在这个浏览器）。
// 网页不改数据，要改任何东西都在 AI 对话里说。每天分多少由规划核心按固定规则算，不同 AI 写同样的数据得到同样的安排。

const Core = window.PlannerCore;
const TM = Core.time;
const WD = ['日', '一', '二', '三', '四', '五', '六'];
const viewerTz = (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; } })();

let R = null;            // Core.build 的结果
let RAW = null;          // 正在显示的原始数据
let SRC = null;          // 'file' | 'embedded' | 'imported'
let lastJson = null;
let fileState = { exists: false, error: null };
const answers = new Map();      // 填写页：问题 id → 回答
const edits = {};               // 填写页：改动的作息

const store = {
  key: (k) => `life-planner:${k}:${location.pathname}`,
  get(k, d) { try { const v = localStorage.getItem(this.key(k)); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(this.key(k), JSON.stringify(v)); return true; } catch { return false; } },
};

// ---------- 工具 ----------
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}
function svg(tag, attrs) {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  return el;
}
const sum = (a) => a.reduce((x, y) => x + y, 0);
function fmtMin(m, unknown = '未知') {
  if (m === null || m === undefined) return unknown;
  const r = Math.round(m);
  if (r === 0) return '0';
  const hh = Math.floor(r / 60), mm = r % 60;
  return hh ? (mm ? `${hh}小时${mm}分` : `${hh}小时`) : `${mm}分`;
}
const fmtH = (hours) => fmtMin(hours === null ? null : Math.round(hours * 60));
const hShort = (min) => String(Math.round((min / 60) * 10) / 10);
function md(date) { const [, m, d] = date.split('-').map(Number); return `${m}月${d}日`; }
function mdShort(date) { const [, m, d] = date.split('-').map(Number); return `${m}/${d}`; }
const wd = (date) => TM.weekday(date);
function stamp(iso) {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return '';
  const p = TM.localParts(ms, R ? R.timezone : viewerTz);
  return `${p.mo}月${p.d}日 ${p.time}`;
}

function toast(msg, isError) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.className = `toast show${isError ? ' error' : ''}`;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { t.className = 'toast'; }, isError ? 6000 : 2200);
}
function banner(content) {
  const b = document.getElementById('banner');
  if (!content) { b.hidden = true; b.replaceChildren(); return; }
  b.hidden = false;
  b.replaceChildren(...[].concat(content));
}

async function copyText(s) {
  try { await navigator.clipboard.writeText(s); return true; } catch { /* 双击打开的网页有时不允许，改用下面的办法 */ }
  const ta = h('textarea', { style: 'position:fixed;top:0;left:0;opacity:0' }, s);
  document.body.append(ta);
  ta.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { ok = false; }
  ta.remove();
  return ok;
}
// 复制给 AI；复制不了就把文字显示出来让用户自己复制
async function sendToAi(textToCopy, okMsg = '已复制，粘贴到 AI 对话里发送') {
  if (await copyText(textToCopy)) { toast(okMsg); return; }
  openSheet('复制下面的文字，发给 AI', () => {
    const ta = h('textarea', { class: 'paste', readonly: true }, textToCopy);
    requestAnimationFrame(() => ta.select());
    return [ta];
  });
}

// ---------- 动效（沿用原规划器）：进度条和圆环从旧值长到新值，数字滚动，面板可拖动 ----------
const reduceMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const easeOut = (x) => 1 - Math.pow(1 - x, 3);
const motion = {
  prev: new Map(),
  fresh: true,
  popped: null,
  after(root) {
    const fresh = this.fresh;
    this.fresh = false;
    const rm = reduceMotion();
    const from = (key, to) => {
      const f = fresh ? 0 : this.prev.has(key) ? this.prev.get(key) : 0;
      this.prev.set(key, to);
      return f;
    };
    root.querySelectorAll('[data-bar]').forEach((el, i) => {
      const to = Number(el.dataset.pct);
      const f = from(`bar-${el.dataset.bar}`, to);
      if (rm) { el.style.width = `${to}%`; return; }
      el.style.transition = 'none';
      el.style.width = `${f}%`;
      el.getBoundingClientRect();
      el.style.transition = '';
      el.style.transitionDelay = fresh ? `${150 + Math.min(i, 12) * 60}ms` : '0ms';
      el.style.width = `${to}%`;
    });
    const ring = root.querySelector('[data-ring]');
    if (ring) {
      const c = Number(ring.dataset.c), to = Number(ring.dataset.ring);
      const f = from('ring', to);
      if (rm) ring.setAttribute('stroke-dasharray', `${to} ${c}`);
      else {
        ring.style.transition = 'none';
        ring.setAttribute('stroke-dasharray', `${f} ${c}`);
        ring.getBoundingClientRect();
        ring.style.transition = '';
        requestAnimationFrame(() => ring.setAttribute('stroke-dasharray', `${to} ${c}`));
      }
    }
    root.querySelectorAll('[data-count]').forEach((el) => {
      const to = Number(el.dataset.min);
      const key = `n-${el.dataset.count}`;
      const f = fresh ? 0 : this.prev.has(key) ? this.prev.get(key) : to;
      this.prev.set(key, to);
      if (rm || f === to) return;
      const t0 = performance.now(), dur = 700;
      const tick = (now) => {
        const k = Math.min(1, (now - t0) / dur);
        el.textContent = fmtMin(Math.round(f + (to - f) * easeOut(k)));
        if (k < 1 && el.isConnected) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
    this.popped = null;
  },
};

function springBack(el, x0, v0, done, cancelled) {
  let x = x0, v = v0, last = performance.now();
  const k = 420, c = 32;
  const step = (now) => {
    if (cancelled && cancelled()) return;
    const dt = Math.min(0.032, (now - last) / 1000);
    last = now;
    v += (-k * x - c * v) * dt;
    x += v * dt;
    if (Math.abs(x) < 0.5 && Math.abs(v) < 8) { el.style.transform = ''; if (done) done(); return; }
    el.style.transform = `translateY(${x}px)`;
    requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

document.addEventListener('pointerdown', (e) => {
  const el = e.target.closest('.btn:not(.primary), .habit-chip, .nav a, .cal-cell:not(:disabled)');
  if (!el || reduceMotion()) return;
  const r = el.getBoundingClientRect();
  const size = Math.max(r.width, r.height) * 2.2;
  const dot = document.createElement('span');
  dot.className = 'ripple';
  dot.style.cssText = `width:${size}px;height:${size}px;left:${e.clientX - r.left - size / 2}px;top:${e.clientY - r.top - size / 2}px`;
  el.append(dot);
  dot.addEventListener('animationend', () => dot.remove());
});

function moveNavPill() {
  const nav = document.querySelector('.nav');
  let pill = nav.querySelector('.nav-pill');
  if (!pill) { pill = h('span', { class: 'nav-pill', 'aria-hidden': 'true' }); nav.prepend(pill); }
  const cur = nav.querySelector('a[aria-current="page"]');
  if (!cur) return;
  pill.style.width = `${cur.offsetWidth}px`;
  pill.style.transform = `translateX(${cur.offsetLeft}px)`;
}

// ---------- 底部弹出面板（沿用原规划器：跟手拖动，轻拉弹回，下甩关闭）----------
function openSheet(title, content) {
  let done = false, finished = false;
  const finish = () => { if (finished) return; finished = true; if (dlg.open) dlg.close(); dlg.remove(); };
  const close = (fromY) => {
    if (done) return; done = true;
    if (reduceMotion() || !dlg.animate) return finish();
    const y = typeof fromY === 'number' ? fromY : 0;
    dlg.style.animation = 'none';
    dlg.style.transform = '';
    dlg.animate([{ transform: `translateY(${y}px)`, opacity: 1 }, { transform: 'translateY(110%)', opacity: typeof fromY === 'number' ? 1 : 0 }],
      { duration: typeof fromY === 'number' ? 260 : 220, easing: 'cubic-bezier(.4,0,1,1)', fill: 'forwards' }).finished.then(finish, finish);
    setTimeout(finish, 400);
  };
  const grab = h('div', { class: 'sheet-grab', 'aria-hidden': 'true' });
  const head = h('div', { class: 'sheet-head' }, h('h2', {}, title), h('button', { class: 'icon-btn', 'aria-label': '关闭', onclick: () => close() }, '×'));
  const dlg = h('dialog', { class: 'sheet', 'aria-label': title }, grab, head, h('div', { class: 'sheet-body' }, content(close)));
  let y0 = null, lastY = 0, lastT = 0, vel = 0, dy = 0;
  for (const zone of [grab, head]) {
    zone.classList.add('drag-zone');
    zone.addEventListener('pointerdown', (e) => {
      if (e.target.closest('button')) return;
      y0 = e.clientY; lastY = y0; lastT = e.timeStamp; vel = 0; dy = 0;
      try { zone.setPointerCapture(e.pointerId); } catch { /* 合成事件没有可捕获的指针 */ }
      dlg.style.animation = 'none';
    });
    zone.addEventListener('pointermove', (e) => {
      if (y0 === null) return;
      const raw = e.clientY - y0;
      dy = raw < 0 ? raw * 0.2 : raw;
      vel = (e.clientY - lastY) / Math.max(1, e.timeStamp - lastT);
      lastY = e.clientY; lastT = e.timeStamp;
      dlg.style.transform = `translateY(${dy}px)`;
    });
    const release = () => {
      if (y0 === null) return;
      y0 = null;
      if (dy > 120 || vel > 0.7) close(dy);
      else if (dy !== 0) springBack(dlg, dy, vel * 1000, null, () => done);
    };
    zone.addEventListener('pointerup', release);
    zone.addEventListener('pointercancel', release);
  }
  dlg.addEventListener('cancel', (e) => { e.preventDefault(); close(); });
  dlg.addEventListener('click', (e) => { if (e.target === dlg) close(); });
  document.body.append(dlg);
  dlg.showModal();
  return close;
}

// ---------- 读数据 ----------
// data.js 用 <script> 读取：双击打开（file://）也能读，AI 改了文件网页会自动刷新。
function loadFile() {
  return new Promise((resolve) => {
    const keep = window.PLAN_DATA;
    window.PLAN_DATA = undefined;
    let failed = null;
    const onErr = (e) => { if (!e.filename || /data\.js/.test(e.filename)) failed = e.message || '格式有误'; };
    window.addEventListener('error', onErr);
    const s = document.createElement('script');
    s.src = `data.js?t=${Date.now()}`;
    const done = (r) => { window.removeEventListener('error', onErr); s.remove(); window.PLAN_DATA = keep; resolve(r); };
    s.onload = () => {
      const d = window.PLAN_DATA;
      if (d === undefined || d === null || typeof d !== 'object') done({ exists: true, error: failed ? `格式有误（${failed}）` : '没有找到 window.PLAN_DATA = {…}' });
      else done({ exists: true, data: d });
    };
    s.onerror = () => done({ exists: false });
    document.head.append(s);
  });
}
function embedded() {
  const el = document.getElementById('plan-data');
  try { const d = el ? JSON.parse(el.textContent) : null; return d && typeof d === 'object' ? d : null; } catch { return null; }
}
const timeOf = (d) => { const v = Date.parse(d && d.updated_at); return Number.isNaN(v) ? -Infinity : v; };

let loading = null;
function refresh(opts) {
  if (!loading) loading = doRefresh(opts).finally(() => { loading = null; });
  return loading;
}
async function doRefresh({ quiet = false } = {}) {
  const f = await loadFile();
  fileState = { exists: f.exists, error: f.error || null };
  const cands = [];
  if (f.data) cands.push({ src: 'file', data: f.data });
  const emb = embedded();
  if (emb) cands.push({ src: 'embedded', data: emb });
  const imp = store.get('imported', null);
  if (imp) cands.push({ src: 'imported', data: imp });
  cands.sort((a, b) => timeOf(b.data) - timeOf(a.data));
  const best = cands[0] || null;
  const json = best ? JSON.stringify(best.data) : null;
  const prevToday = R && R.ok ? R.today : null;
  const changed = json !== lastJson;
  lastJson = json;
  RAW = best ? best.data : null;
  SRC = best ? best.src : null;
  R = RAW ? Core.build(RAW, Date.now(), { viewerTz }) : null;
  const dayChanged = R && R.ok && prevToday && prevToday !== R.today;
  if (!quiet || changed || dayChanged) render();
  if (quiet && changed && RAW) toast('计划已更新');
}

function importText(raw) {
  let s = String(raw || '').trim().replace(/^```[a-z]*\s*/i, '').replace(/```\s*$/, '').trim();
  const at = s.indexOf('{'), end = s.lastIndexOf('}');
  if (at < 0 || end < at) { toast('没找到数据：应该是 { … } 形式的一段内容', true); return; }
  let d;
  try { d = JSON.parse(s.slice(at, end + 1)); } catch (e) { toast(`数据格式有误：${e.message}`, true); return; }
  const r = Core.build(d, Date.now(), { viewerTz });
  if (!r.ok) { toast(r.fatal, true); return; }
  // 粘贴的就是用户眼下最新的计划：更新时间由网页按本机时间写，不信 AI 写的（聊天 AI 常常不知道现在几点）
  d.updated_at = new Date().toISOString();
  if (!store.set('imported', d)) { toast('这个浏览器不允许保存数据', true); return; }
  toast(r.errors.length ? `已导入，有 ${r.errors.length} 处问题` : '已导入');
  location.hash = '#today';
  refresh();
}

// ---------- 今天 ----------
function ring(done, total) {
  const r = 70, c = 2 * Math.PI * r;
  const pct = total > 0 ? Math.min(1, done / total) : 0;
  const root = svg('svg', { class: 'ring', viewBox: '0 0 180 180', 'aria-hidden': 'true' });
  root.append(svg('circle', { cx: 90, cy: 90, r, class: 'ring-track' }));
  root.append(svg('circle', { cx: 90, cy: 90, r, class: 'ring-fill', 'data-ring': String(c * pct), 'data-c': String(c), 'stroke-dasharray': `0 ${c}`, transform: 'rotate(-90 90 90)' }));
  return root;
}
const activeTasks = () => R.tasks.filter((t) => t.status === 'active');
const taskById = (id) => R.tasks.find((t) => t.id === id);
const dayOf = (date) => R.plan.days.find((d) => d.date === date);

function countdown(t) {
  if (!t.deadlineDate) return '';
  if (t.info.state === 'overdue') return '已过截止';
  const days = TM.diffDays(R.today, t.deadlineDate);
  if (days > 1) return `还有 ${days} 天`;
  if (days === 1) return '明天截止';
  if (days === 0) {
    if (!t.deadlineTime) return '今天截止';
    const hrs = Math.floor((t.info.deadlineMs - Date.now()) / 3600000);
    return hrs >= 1 ? `还有 ${hrs} 小时` : '不到 1 小时';
  }
  return '已过截止';
}
function dueText(t) {
  if (!t.deadlineDate) return '没有截止日期';
  return `${md(t.deadlineDate)}${t.deadlineTime ? ` ${t.deadlineTime}` : ''} 截止${t.deadlineTentative ? '（暂定）' : ''}${t.status === 'active' ? `，${countdown(t)}` : ''}`;
}

function viewToday() {
  const today = R.today;
  const out = [h('h1', { class: 'page-title' }, '今天', h('small', {}, `${md(today)} 周${WD[wd(today)]}`))];
  const rows = R.tasks.filter((t) => t.doneToday || (t.status === 'active' && t.info.todaySuggested !== null && (t.info.todaySuggested > 0 || t.todayCreditMin > 0)));
  const sugg = sum(rows.map((t) => t.todaySuggestedMin || 0));
  const doneMin = sum(R.tasks.map((t) => t.todayCreditMin));
  const still = sum(rows.map((t) => (t.doneToday ? 0 : t.info.todayStill || 0)));
  out.push(h('section', { class: 'hero' },
    h('div', { class: 'ring-wrap' }, ring(sugg - still, sugg),
      h('div', { class: 'ring-text' },
        sugg === 0 ? h('span', { class: 'ring-big' }, '—') : still === 0 ? h('span', { class: 'ring-big ok' }, '完成') : h('span', { class: 'ring-big', 'data-count': 'still', 'data-min': still }, fmtMin(still)),
        h('span', { class: 'ring-small' }, sugg === 0 ? '今天没有安排' : still === 0 ? '剩下的时间自由休息' : '今天还需'))),
    h('dl', { class: 'hero-nums' },
      h('div', {}, h('dt', {}, '今天建议'), h('dd', {}, fmtMin(sugg))),
      h('div', {}, h('dt', {}, '今日完成工作量'), h('dd', {}, fmtMin(doneMin))),
      h('div', {}, h('dt', {}, '今晚建议睡'), h('dd', {}, R.plan.sleep ? R.plan.sleep.tonightBed : '—')))));

  const req = R.data.questions.filter((q) => q.required);
  if (req.length) out.push(h('a', { class: 'need-card', href: '#input' }, h('strong', {}, `还有 ${req.length} 个问题等你回答，计划才准`), h('span', {}, '去填写 ›')));

  out.push(h('h2', { class: 'section-title' }, '今天做什么'));
  if (!rows.length) out.push(h('p', { class: 'empty' }, activeTasks().length ? '今天没有分到时间的任务。' : '还没有进行中的任务。'));
  else {
    out.push(h('ul', { class: 'bars' }, rows.map(todayRow)));
    out.push(h('p', { class: 'hint', style: 'margin-top:8px' }, '做完一部分，就在 AI 对话里说「今天完成了……」，这里会跟着更新。'));
  }

  const habits = (dayOf(today) || { habits: [] }).habits;
  if (habits.length) {
    out.push(h('h2', { class: 'section-title' }, '今天的习惯'));
    out.push(h('div', { class: 'habit-chips' }, habits.map((x) => habitChip(x, today))));
  }

  const goals = activeTasks().slice().sort((a, b) => (a.info.deadlineMs ?? Infinity) - (b.info.deadlineMs ?? Infinity));
  if (goals.length) {
    const known = goals.filter((t) => t.remainingMin !== null);
    const rest = sum(known.map((t) => t.remainingMin));
    out.push(h('h2', { class: 'section-title' }, `要完成的 · ${known.length ? `合计还需 ${fmtMin(rest)}` : '剩余工作量待估算'}`));
    out.push(h('ul', { class: 'bars' }, goals.map(goalRow)));
    out.push(h('p', { class: 'hint', style: 'margin-top:8px' }, '绿色是已完成的工作量，空白是估计还要的。按 AI 折算的标准工作量计，不是实际用时。'));
  }
  out.push(updatedNote());
  return out;
}

function todayRow(t) {
  const i = t.info;
  const sugg = t.todaySuggestedMin || 0, logged = t.todayCreditMin;
  const pct = sugg > 0 ? Math.min(100, Math.round((logged / sugg) * 100)) : logged ? 100 : 0;
  const still = t.doneToday ? 0 : i.todayStill || 0;
  const done = still === 0;
  const status = t.doneToday ? '整项任务完成了' : done ? (logged > sugg ? '今天的目标已完成，多做的会让之后轻松些' : '今天的目标已完成') : `还需 ${fmtMin(still)}`;
  return h('li', { class: 'bar-row' },
    h('div', { class: 'bar-top' },
      h('button', { class: 'bar-title', onclick: () => taskSheet(t.id) }, t.title),
      h('span', { class: 'bar-nums' }, h('b', { 'data-count': `t-${t.id}`, 'data-min': logged }, fmtMin(logged)), ` / ${fmtMin(sugg)}`)),
    h('div', { class: 'bar-track', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': String(sugg), 'aria-valuenow': String(logged), 'aria-label': `${t.title} 今天完成 ${fmtMin(logged)}，建议 ${fmtMin(sugg)}` },
      h('span', { 'data-bar': `t-${t.id}`, 'data-pct': pct })),
    h('div', { class: 'bar-bottom' },
      h('span', { class: done ? 'ok' : '' }, status, i.shortfallMin > 0 && !done ? h('span', { class: 'red' }, `；截止前还缺 ${fmtMin(i.shortfallMin)}`) : null),
      !done && t.focus.length ? h('span', { class: 'focus' }, `做：${t.focus.join(' → ')}`) : null));
}

function goalRow(t) {
  const i = t.info;
  const credited = Math.round(t.creditedH * 60);
  const known = t.remainingMin !== null;
  const total = known ? credited + t.remainingMin : null;
  const pct = known && total > 0 ? Math.round((credited / total) * 100) : 0;
  return h('li', { class: 'bar-row' },
    h('div', { class: 'bar-top' },
      h('button', { class: 'bar-title', onclick: () => taskSheet(t.id) }, t.title),
      h('span', { class: 'bar-nums' }, known ? ['还需 ', h('b', {}, fmtMin(t.remainingMin))] : '待估算')),
    h('div', { class: 'bar-meta' }, dueText(t)),
    h('div', { class: `bar-track${known ? '' : ' unknown'}`, role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': known ? String(pct) : null, 'aria-label': known ? `${t.title} 已完成 ${pct}%` : `${t.title} 进度未知` },
      known ? h('span', { 'data-bar': `g-${t.id}`, 'data-pct': pct }) : null),
    h('div', { class: 'bar-bottom' },
      h('span', {}, `累计完成 ${fmtMin(credited)}`, i.shortfallMin > 0 ? h('span', { class: 'red' }, `；截止前缺 ${fmtMin(i.shortfallMin)}`) : null),
      known && t.remainingMin > 0 ? h('span', {}, `约 ${fmtH(t.lowH)}–${fmtH(t.highH)}`) : null));
}

function habitChip(x, date) {
  const ticks = store.get('habits', {});
  const key = `${x.habitId}|${date}`;
  const isDone = !!ticks[key];
  return h('button', {
    class: `habit-chip${isDone ? ' done' : ''}${motion.popped === key ? ' pop' : ''}`, 'aria-pressed': String(isDone),
    title: x.conflict ? '今天时间不够，先保任务；不用补做' : '打勾只记在这个浏览器里',
    onclick: () => {
      if (isDone) delete ticks[key]; else ticks[key] = 1;
      store.set('habits', ticks);
      motion.popped = isDone ? null : key;
      render();
    },
  }, h('span', { class: 'chip-check', 'aria-hidden': 'true' }, isDone ? '✓' : ''), `${x.title} ${fmtMin(x.minutes)}`, x.conflict ? h('span', { class: 'red' }, ' 时间不够') : null);
}

function updatedNote() {
  if (!R.data.updatedAt) return null;
  return h('p', { class: 'updated' }, `${stamp(R.data.updatedAt)} 更新${R.data.updatedBy ? ` · ${R.data.updatedBy}` : ''}`);
}

// ---------- 计划：日历 + 各项任务 ----------
function mondayOf(date) { return TM.addDays(date, -((wd(date) + 6) % 7)); }

function viewPlan() {
  const act = activeTasks();
  const known = act.filter((t) => t.remainingMin !== null);
  const out = [h('h1', { class: 'page-title' }, '计划',
    h('small', {}, act.length ? `${act.length} 项 · 还需 ${fmtMin(sum(known.map((t) => t.remainingMin)))}` : '没有进行中的任务'))];
  out.push(calendar());
  if (act.length) {
    out.push(h('h2', { class: 'section-title' }, '各项任务'));
    for (const t of act.slice().sort((a, b) => (a.info.deadlineMs ?? Infinity) - (b.info.deadlineMs ?? Infinity))) out.push(taskCard(t));
  }
  const other = R.tasks.filter((t) => t.status !== 'active');
  if (other.length) {
    out.push(h('details', { class: 'more', style: 'margin-top:14px' }, h('summary', {}, `已完成和暂停（${other.length}）`),
      h('div', { class: 'card', style: 'margin-top:8px' }, h('ul', { class: 'rows' }, other.map((t) => h('li', { class: 'row' },
        h('button', { class: 'row-main', onclick: () => taskSheet(t.id) }, h('span', { class: 'row-title' }, t.title), h('span', { class: 'row-meta' }, t.status === 'done' ? '已完成' : '暂停')),
        h('span', { class: 'row-amt' }, h('span', { class: 'big' }, fmtH(t.creditedH)), h('span', { class: 'sm' }, '已完成'))))))));
  }
  const risks = R.plan.warnings.filter((w) => w.kind === 'day' || w.kind === 'overdue' || w.kind === 'due_unknown_time');
  if (risks.length) {
    out.push(h('h2', { class: 'section-title' }, '注意'));
    out.push(h('ul', { class: 'notes' }, risks.slice(0, 6).map((w) => h('li', {}, w.text))));
  }
  return out;
}

function calendar() {
  const today = R.today;
  const start = mondayOf(today);
  let last = TM.addDays(today, 13);
  for (const t of activeTasks()) if (t.deadlineDate && t.deadlineDate > last) last = t.deadlineDate;
  let end = TM.addDays(mondayOf(last), 6);
  const maxEnd = TM.addDays(start, 7 * 10 - 1);
  const clipped = end > maxEnd;
  if (clipped) end = maxEnd;
  const dues = new Map();
  for (const t of activeTasks()) if (t.deadlineDate) dues.set(t.deadlineDate, [...(dues.get(t.deadlineDate) || []), t.title]);
  const maxLoad = Math.max(60, ...R.plan.days.map((d) => d.totalTaskMin));
  const weeks = [];
  for (let w = start; w <= end; w = TM.addDays(w, 7)) {
    const cells = [];
    for (let k = 0; k < 7; k++) {
      const d = TM.addDays(w, k);
      const day = dayOf(d);
      const past = d < today;
      const total = day ? day.totalTaskMin : 0;
      const off = day && day.capacity.unavailable;
      const [, m, dd] = d.split('-').map(Number);
      const label = dd === 1 || d === start ? h('span', { class: 'd' }, `${m}/`, h('b', {}, dd)) : h('span', { class: 'd' }, h('b', {}, dd));
      const aria = `${md(d)} 周${WD[wd(d)]}${off ? '，没空' : total ? `，做 ${fmtMin(total)}` : ''}${dues.has(d) ? `，${dues.get(d).join('、')} 截止` : ''}`;
      cells.push(h('button', {
        class: `cal-cell${past ? ' past' : ''}${d === today ? ' today' : ''}${off ? ' off' : ''}${dues.has(d) ? ' due' : ''}`,
        disabled: past || !day, 'aria-label': aria, onclick: () => daySheet(d),
      }, label,
      h('span', { class: 'hrs' }, off ? '休' : total ? hShort(total) : ''),
      dues.has(d) ? h('span', { class: 'dot', 'aria-hidden': 'true' }) : null,
      total ? h('span', { class: 'load', 'aria-hidden': 'true' }, h('span', { 'data-bar': `c-${d}`, 'data-pct': Math.round((total / maxLoad) * 100) })) : null));
    }
    weeks.push(h('div', { class: 'cal-week' }, cells));
  }
  return h('section', { class: 'cal', 'aria-label': '每天要做多少小时' },
    h('div', { class: 'cal-head', 'aria-hidden': 'true' }, ['一', '二', '三', '四', '五', '六', '日'].map((x) => h('span', {}, x))),
    weeks,
    h('p', { class: 'cal-legend' }, h('span', {}, '数字：当天要做的小时'), h('span', {}, h('i', { class: 'dot-sample' }), '截止'), h('span', {}, h('i', { class: 'off-sample' }), '没空'),
      clipped ? h('span', {}, '更远的日子见下方各任务的预计日期') : null));
}

function stagesOn(t, date) {
  const per = t.info.perDay || {};
  const len = per[date] || 0;
  if (!len) return [];
  let start = 0;
  for (const d of Object.keys(per).sort()) { if (d === date) break; start += per[d]; }
  const out = [];
  let acc = 0;
  for (const st of t.stages) {
    if (st.status === 'done' || !st.remainingMin) continue;
    const a = acc, b = acc + st.remainingMin;
    acc = b;
    if (b > start && a < start + len) out.push(st.title);
    if (acc >= start + len) break;
  }
  return out;
}

function daySheet(date) {
  const day = dayOf(date);
  if (!day) return;
  const items = day.tasks.filter((x) => x.minutes > 0);
  const dues = activeTasks().filter((t) => t.deadlineDate === date);
  openSheet(`${md(date)} 周${WD[wd(date)]}`, () => [
    day.capacity.unavailable ? h('p', { class: 'need-card static' }, h('strong', {}, `这天没空，不安排任务${day.capacity.note ? `（${day.capacity.note}）` : ''}`)) : null,
    dues.length ? h('p', { class: 'red', style: 'margin-top:0' }, dues.map((t) => `「${t.title}」${t.deadlineTime ? `${t.deadlineTime} ` : ''}截止`).join('，')) : null,
    items.length ? h('ul', { class: 'rows' }, items.map((x) => {
      const t = taskById(x.taskId);
      const st = t ? stagesOn(t, date) : [];
      return h('li', { class: 'row' },
        h('button', { class: 'row-main', onclick: () => taskSheet(x.taskId) }, h('span', { class: 'row-title' }, x.title), h('span', { class: 'row-meta' }, st.length ? `做：${st.join(' → ')}` : (x.source === 'ai_override' ? 'AI 指定的时长' : ''))),
        h('span', { class: 'row-amt' }, h('span', { class: 'big' }, fmtMin(x.minutes)), h('span', { class: 'sm' }, date === R.today ? '还要' : '要做')));
    })) : h('p', { class: 'empty' }, day.capacity.unavailable ? '' : '这天没有分到任务。'),
    day.fixedBlocks.length ? [h('h3', { class: 'sub-title' }, '固定安排'), h('ul', { class: 'rows' }, day.fixedBlocks.map((b) => h('li', { class: 'row' },
      h('span', { class: 'time-col' }, b.start), h('span', { class: 'row-main', style: 'cursor:default' }, h('span', { class: 'row-title' }, b.title), h('span', { class: 'row-meta' }, `${b.start}–${b.end}${b.blockStart !== b.start || b.blockEnd !== b.end ? `，连准备和路上 ${b.blockStart}–${b.blockEnd}` : ''}`)))))] : null,
    h('div', { class: 'facts', style: 'margin-top:14px' },
      h('div', {}, h('div', { class: 'k' }, '起床'), h('div', { class: 'v' }, day.wake)),
      h('div', {}, h('div', { class: 'k' }, '睡觉'), h('div', { class: 'v' }, day.bed)),
      h('div', {}, h('div', { class: 'k' }, '这天最多做任务'), h('div', { class: 'v' }, fmtMin(day.capacity.taskCapMin))),
      h('div', {}, h('div', { class: 'k' }, '已安排'), h('div', { class: 'v' }, fmtMin(day.totalTaskMin)))),
    h('p', { class: 'hint' }, '这天有事、想休息或想多做，在 AI 对话里说一声就会重排。'),
  ]);
}

function stagesList(t) {
  const scheduled = t.info.state === 'scheduled';
  return h('ol', { class: 'stages' }, t.stages.map((st) => {
    const finished = st.status === 'done' || st.eta === 'done';
    const cls = finished ? 'done' : st.status;
    const mark = finished ? '✓' : st.status === 'doing' ? '●' : '○';
    let when;
    let red = false;
    if (finished) when = fmtH(st.status === 'done' ? st.hours : st.credited);
    else if (st.remaining === null) when = '待估算';
    else if (t.status !== 'active') when = fmtH(st.remaining);
    else if (st.eta) when = `${fmtH(st.remaining)} · 预计 ${mdShort(st.eta)}`;
    else { when = `${fmtH(st.remaining)}${scheduled ? ' · 截止前排不下' : ''}`; red = scheduled; }
    return h('li', { class: `stage st-${cls}` }, h('span', { class: 'mk', 'aria-hidden': 'true' }, mark), h('span', { class: 't' }, st.title), h('span', { class: `when${red ? ' red' : ''}` }, when));
  }));
}

function taskCard(t) {
  const i = t.info;
  const credited = Math.round(t.creditedH * 60);
  const known = t.remainingMin !== null;
  const total = known ? credited + t.remainingMin : null;
  const pct = known && total > 0 ? Math.round((credited / total) * 100) : 0;
  return h('article', { class: 'plan-card' },
    h('div', { class: 'bar-top' },
      h('button', { class: 'bar-title', onclick: () => taskSheet(t.id) }, t.title),
      h('span', { class: 'bar-nums' }, known ? ['还需 ', h('b', {}, fmtMin(t.remainingMin))] : '待估算')),
    h('div', { class: 'bar-meta' }, dueText(t), known && t.remainingMin > 0 ? ` · 大约 ${fmtH(t.lowH)}–${fmtH(t.highH)}，把握${t.confidence}` : ''),
    h('div', { class: `bar-track${known ? '' : ' unknown'}` }, known ? h('span', { 'data-bar': `p-${t.id}`, 'data-pct': pct }) : null),
    stagesList(t),
    i.state === 'no_deadline' ? h('p', { class: 'warn-line' }, '没有截止日期，所以没排进每天。告诉 AI 你想什么时候完成。') : null,
    i.shortfallMin > 0 ? h('p', { class: 'warn-line' }, `按现在的估算，截止前排不下约 ${fmtMin(i.shortfallMin)}。${i.shortfallNoCapMin === 0 ? '取消每天的上限就能排下。' : ''}可以和 AI 商量：缩小范围、延后截止，或每天多做一些。`) : null,
    t.basis ? h('p', { class: 'hint basis' }, `依据：${t.basis}`) : null);
}

function taskSheet(id) {
  const t = taskById(id);
  if (!t) return;
  const i = t.info;
  const credited = Math.round(t.creditedH * 60);
  const known = t.remainingMin !== null;
  const total = known ? credited + t.remainingMin : null;
  const pct = known && total > 0 ? Math.round((credited / total) * 100) : null;
  const STATE = { no_deadline: '没有截止日期，没排进每天', overdue: '已过截止时间', due_unknown_time: '今天截止，几点未知，今天不再排', paused: '暂停中', done: '已完成' };
  openSheet(t.title, () => [
    h('p', { class: 'small muted', style: 'margin-top:0' }, dueText(t), STATE[i.state] ? `。${STATE[i.state]}` : ''),
    t.goal ? h('p', { class: 'goal-line' }, h('span', {}, '完成标准'), t.goal) : null,
    h('div', { class: 'facts' },
      h('div', {}, h('div', { class: 'k' }, '估计还要'), h('div', { class: 'v' }, fmtMin(t.remainingMin, '待估算'))),
      h('div', {}, h('div', { class: 'k' }, '累计完成'), h('div', { class: 'v' }, fmtMin(credited))),
      known && t.remainingMin > 0 ? h('div', {}, h('div', { class: 'k' }, `大概范围（把握${t.confidence}）`), h('div', { class: 'v' }, `${fmtH(t.lowH)}–${fmtH(t.highH)}`)) : null,
      i.baselineMin ? h('div', {}, h('div', { class: 'k' }, '平均每天'), h('div', { class: 'v' }, fmtMin(i.baselineMin))) : null,
      i.shortfallMin > 0 ? h('div', {}, h('div', { class: 'k' }, '截止前排不下'), h('div', { class: 'v', style: 'color:var(--tomato)' }, fmtMin(i.shortfallMin))) : null),
    pct !== null ? [h('div', { class: 'bar' }, h('span', { style: `width:${pct}%` })), h('p', { class: 'hint' }, `${pct}%：已完成 ÷（已完成 + 还要），按折算的标准工作量计，不代表掌握程度`)] : null,
    h('h3', { class: 'sub-title' }, '阶段'),
    stagesList(t),
    t.basis ? h('p', { class: 'hint', style: 'margin-top:12px' }, `估算依据：${t.basis}`) : null,
    t.uncertainty ? h('p', { class: 'hint' }, `不确定的地方：${t.uncertainty}`) : null,
    t.notes ? h('p', { class: 'hint' }, `备注：${t.notes}`) : null,
    t.progress.length ? [h('h3', { class: 'sub-title' }, `完成记录（${t.progress.length}）`), h('ul', { class: 'rows' }, t.progress.slice().reverse().map((p) => h('li', { class: 'row' },
      h('span', { class: 'time-col' }, p.date ? mdShort(p.date) : '日期?'),
      h('span', { class: 'row-main', style: 'cursor:default' }, h('span', { class: 'row-title wrap' }, p.what || '—')),
      h('span', { class: 'row-amt' }, h('span', { class: 'big' }, fmtH(p.hours))))))] : null,
    h('p', { class: 'hint', style: 'margin-top:14px' }, '要改截止、范围，或说做完了哪些，都在 AI 对话里说。'),
  ]);
}

// ---------- 填写：回答 AI 的问题，确认计算用的假设，一键复制给 AI ----------
function viewInput() {
  const out = [h('h1', { class: 'page-title' }, '填写')];
  const qs = R.data.questions;
  const req = qs.filter((q) => q.required), opt = qs.filter((q) => !q.required);
  out.push(h('h2', { class: 'section-title' }, req.length ? `需要你回答（${req.length}）` : '需要你回答'));
  out.push(req.length ? h('ul', { class: 'todos' }, req.map(questionCard)) : h('p', { class: 'empty' }, '没有必须回答的问题，计划是完整的。'));
  if (opt.length) {
    out.push(h('h2', { class: 'section-title' }, `可以补充（${opt.length}）`));
    out.push(h('p', { class: 'hint', style: 'margin:-4px 0 10px' }, '不答也能排计划，答了会更准。'));
    out.push(h('ul', { class: 'todos' }, opt.map(questionCard)));
  }
  out.push(h('h2', { class: 'section-title' }, '现在按这些计算'));
  out.push(settingsCard());
  if (R.data.assumptions.length) out.push(h('ul', { class: 'notes' }, R.data.assumptions.map((a) => h('li', {}, a))));
  out.push(h('div', { class: `copy-bar${buildMessage() ? ' ready' : ''}`, id: 'copy-bar' },
    h('button', { class: 'btn primary', id: 'copy-answers', disabled: !buildMessage(), onclick: () => sendToAi(buildMessage()) }, '复制回答，发给 AI'),
    h('p', { class: 'hint' }, '填好后点这里，粘贴到 AI 对话里发送。AI 会更新计划，这个网页跟着变。')));
  out.push(sourceNote());
  out.push(h('p', { class: 'hint' }, '换一个 AI 或开新对话时，可以把现在的计划整份交给它：',
    h('button', { class: 'btn small', style: 'margin-left:6px', onclick: () => sendToAi(dataMessage(), '已复制全部数据，粘贴到新的 AI 对话里') }, '复制全部数据')));
  if (SRC === 'imported') out.push(importBox('粘贴新的计划数据'));
  return out;
}

function dataMessage() {
  return `这是我现在的规划数据（life-planner/1），请按 life-planner 的五步流程继续：\n\`\`\`json\n${JSON.stringify(RAW)}\n\`\`\``;
}

function questionCard(q) {
  const t = q.task ? taskById(q.task) : null;
  const input = h('input', { value: answers.get(q.id) || '', placeholder: '在这里写回答', 'aria-label': q.text,
    oninput: (e) => { answers.set(q.id, e.target.value); syncCopy(); } });
  return h('li', { class: 'todo' },
    h('div', { class: 'todo-q' }, h('strong', {}, q.text),
      t ? h('span', {}, `关于「${t.title}」`) : null,
      q.why ? h('span', {}, `为什么问：${q.why}`) : null,
      q.assume ? h('span', {}, `没回答前先按：${q.assume}`) : null),
    input);
}

const SETTING_ROWS = [
  ['sleep_hours', '每天睡', '小时', { type: 'number', min: '3', max: '14', step: '0.5' }],
  ['wake_time', '几点起床', '', { type: 'time' }],
  ['life_hours', '吃饭洗漱等', '小时', { type: 'number', min: '0', max: '12', step: '0.5' }],
  ['daily_max_hours', '每天做任务最多', '小时', { type: 'number', min: '0.5', max: '24', step: '0.5', placeholder: '自动' }],
];
function settingsCard() {
  const s = R.data.settings;
  const cap = R.plan.dailyCap || {};
  const note = {
    sleep_hours: R.data.defaulted.includes('sleep_hours') ? '还没问过你，先按默认' : '',
    wake_time: R.data.defaulted.includes('wake_time') ? '还没问过你，先按默认' : '',
    life_hours: R.data.defaulted.includes('life_hours') ? '每天留给生活的时间，已自动设好' : '',
    daily_max_hours: s.daily_max_hours === null ? (cap.minutes ? `自动：现在 ${fmtMin(cap.minutes)}，够按时完成的最少时长` : '自动') : '你定的上限',
  };
  return h('div', { class: 'card pad settings' }, SETTING_ROWS.map(([key, label, unit, attrs]) => {
    const cur = s[key] === null ? '' : String(s[key]);
    const input = h('input', { ...attrs, value: key in edits ? edits[key] : cur, 'aria-label': label,
      oninput: (e) => { if (e.target.value === cur) delete edits[key]; else edits[key] = e.target.value; syncCopy(); } });
    return h('label', { class: 'set-row' }, h('span', {}, label, note[key] ? h('small', {}, note[key]) : null), h('span', { class: 'set-val' }, input, unit ? ` ${unit}` : ''));
  }));
}

function buildMessage() {
  if (!R || !R.ok) return '';
  const lines = [];
  const qa = R.data.questions.filter((q) => (answers.get(q.id) || '').trim());
  if (qa.length) {
    lines.push('回答规划问题：');
    qa.forEach((q, k) => lines.push(`${k + 1}. ${q.text} —— ${answers.get(q.id).trim()}`));
  }
  const ch = [];
  for (const [key, label, unit] of SETTING_ROWS) {
    if (!(key in edits)) continue;
    const v = String(edits[key]).trim();
    ch.push(key === 'daily_max_hours' && !v ? '每天做任务最多：改回自动' : `${label} ${v}${unit ? ` ${unit}` : ''}`);
  }
  if (ch.length) lines.push(`修改作息：${ch.join('；')}`);
  return lines.join('\n');
}
function syncCopy() {
  const ready = !!buildMessage();
  const b = document.getElementById('copy-answers'), bar = document.getElementById('copy-bar');
  if (b) b.disabled = !ready;
  if (bar) bar.classList.toggle('ready', ready);
}

function sourceNote() {
  const from = { file: '同文件夹的 data.js', embedded: '这个网页文件本身', imported: '你在本页粘贴导入的内容（只存在这个浏览器）' }[SRC];
  return h('p', { class: 'updated' }, `数据来自${from}${R.data.updatedAt ? `，${stamp(R.data.updatedAt)} 更新` : ''}${R.data.updatedBy ? ` · ${R.data.updatedBy}` : ''}`);
}

function importBox(title) {
  const ta = h('textarea', { class: 'paste', placeholder: '{ "format": "life-planner/1", … }', 'aria-label': '粘贴计划数据' });
  return h('details', { class: 'more', style: 'margin-top:16px' }, h('summary', {}, title),
    h('div', { class: 'form' },
      h('p', { class: 'hint' }, '让 AI 按 life-planner 的格式给出计划数据，整段复制后粘贴到这里。数据只存在这个浏览器里。'),
      ta, h('div', {}, h('button', { class: 'btn primary', onclick: () => importText(ta.value) }, '导入'))));
}

// ---------- 没有数据 / 数据有问题 ----------
function viewEmpty() {
  if (fileState.exists && fileState.error) return problem('data.js 读不出来', fileState.error, `规划网页读不出 data.js：${fileState.error}。请按 life-planner 的数据格式检查并重写 data.js。`);
  return h('section', { class: 'welcome' },
    h('h1', { class: 'page-title' }, '还没有计划'),
    h('p', {}, '在 AI 对话里说「我有个任务要完成：……」。AI 会分析、估算时间、排好计划，结果会显示在这里。'),
    h('p', { class: 'hint' }, '计划写好后，这个页面会自动刷新。'),
    importBox('我的 AI 不能直接写文件'));
}
function problem(title, detail, msg) {
  return h('section', { class: 'welcome' },
    h('h1', { class: 'page-title' }, title),
    h('p', {}, detail),
    h('div', { class: 'actions' }, h('button', { class: 'btn primary', onclick: () => sendToAi(msg) }, '复制给 AI，让它修好')));
}

function showBanners() {
  if (fileState.exists && fileState.error && SRC && SRC !== 'file') {
    banner([h('span', {}, `同文件夹的 data.js 读不出来，现在显示的是${SRC === 'embedded' ? '网页里存的' : '之前导入的'}数据。`),
      h('button', { class: 'btn small', onclick: () => sendToAi(`规划网页读不出 data.js：${fileState.error}。请按 life-planner 的数据格式检查并重写。`) }, '复制给 AI')]);
  } else if (R && R.ok && R.errors.length) {
    banner([h('span', {}, `数据里有 ${R.errors.length} 处问题，部分内容可能不准。`),
      h('button', { class: 'btn small', onclick: () => sendToAi(`规划网页提示数据有 ${R.errors.length} 处问题，请按 life-planner 的数据格式修正：\n${R.errors.map((e) => `- ${e}`).join('\n')}`) }, '复制给 AI')]);
  } else banner(null);
}

// ---------- 框架 ----------
const VIEWS = { '#today': viewToday, '#plan': viewPlan, '#input': viewInput };

function render() {
  const main = document.getElementById('main');
  const hash = location.hash in VIEWS ? location.hash : '#today';
  const ready = !!(R && R.ok);
  document.querySelector('.nav').hidden = !ready;
  for (const a of document.querySelectorAll('.nav a')) {
    if (a.getAttribute('href') === hash) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  }
  const open = [...main.querySelectorAll('details[open] > summary')].map((s) => s.textContent);
  const scroll = window.scrollY;
  let content;
  if (!RAW) content = viewEmpty();
  else if (!ready) content = problem('计划数据用不了', R.fatal, `规划网页提示：${R.fatal}。请按 life-planner 的数据格式重写。`);
  else content = VIEWS[hash]();
  main.replaceChildren(...[].concat(content).filter(Boolean));
  for (const s of main.querySelectorAll('details > summary')) if (open.includes(s.textContent)) s.parentElement.open = true;
  window.scrollTo(0, scroll);
  showBanners();
  motion.after(main);
  if (ready) moveNavPill();
}

window.addEventListener('hashchange', () => {
  motion.fresh = true;
  render();
  if (!reduceMotion()) document.getElementById('main').animate([{ opacity: 0, transform: 'translateY(8px)' }, { opacity: 1, transform: 'none' }], { duration: 260, easing: 'cubic-bezier(.22,1,.36,1)' });
  document.getElementById('main').focus({ preventScroll: true });
  window.scrollTo(0, 0);
});
window.addEventListener('resize', () => { if (R && R.ok) moveNavPill(); });
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') refresh({ quiet: true }); });
// AI 改了 data.js 后自动刷新；单文件版没有 data.js，只在跨过午夜时重算
setInterval(() => {
  if (document.visibilityState !== 'visible' || document.querySelector('dialog[open]')) return;
  if (fileState.exists || !RAW) refresh({ quiet: true });
  else if (R && R.ok && TM.localParts(Date.now(), R.timezone).date !== R.today) refresh({ quiet: true });
}, 4000);
refresh();
