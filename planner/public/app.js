'use strict';
// 前端：无构建步骤的原生 JS。所有数据通过本机服务读写，浏览器不保存唯一副本。
// 结构：日历（主页）/ 清单 / 设置；新建、记录、编辑都在底部弹出面板中完成。

const WD = ['日', '一', '二', '三', '四', '五', '六'];
const TRIAL = { sleep_minutes: 480, wake_time: '07:30', life_reserve_minutes: 180 };
const STATE_NOTE = {
  no_estimate: '等 规划助手 估算还要多久', no_deadline: '没有截止时间', no_remaining: '预计剩余为 0',
  overdue: '已过截止', due_unknown_time: '今天截止，时刻未知', done: '已完成', paused: '暂停', archived: '归档',
};

let S = null;
let lastRev = null;
let offline = false;
const ui = { listTab: 'task' };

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

function fmtMin(m, unknown = '未知') {
  if (m === null || m === undefined) return unknown;
  const r = Math.round(m);
  if (r === 0) return '0';
  const hh = Math.floor(r / 60), mm = r % 60;
  return hh ? (mm ? `${hh}小时${mm}分` : `${hh}小时`) : `${mm}分`;
}
function toHours(m) { return m === null || m === undefined ? '' : String(Math.round((m / 60) * 100) / 100); }
function addDays(date, n) { const [y, m, d] = date.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10); }
function wd(date) { const [y, m, d] = date.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d)).getUTCDay(); }
function md(date) { const [, m, d] = date.split('-').map(Number); return `${m}月${d}日`; }
function localTime(iso) {
  if (!iso) return '—';
  return new Date(iso).toLocaleString('zh-CN', { timeZone: S ? S.settings.timezone : undefined, hour12: false, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}
function countdown(info) {
  if (!info.deadlineMs) return '';
  const ms = info.deadlineMs - Date.now();
  if (ms <= 0) return '已过';
  const d = Math.floor(ms / 86400000);
  return d ? `还有 ${d} 天` : `还有 ${Math.floor(ms / 3600000)} 小时`;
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

// ---------- 动效 ----------
// 参考“专注小餐馆”的设计研究：进度条与圆环从上次的值继续生长（打开页面时从 0 依次长出），
// 数字滚动到新值，底部面板可拖动并以弹簧回弹或甩下关闭，按钮按下有水波纹，选中块滑动。
// 系统开启“减少动态效果”时全部直接显示结果。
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
      el.style.transitionDelay = fresh ? `${150 + i * 70}ms` : '0ms';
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
      const f = fresh ? 0 : this.prev.has(`n-${el.dataset.count}`) ? this.prev.get(`n-${el.dataset.count}`) : to;
      this.prev.set(`n-${el.dataset.count}`, to);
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

// 弹簧：从位移 x0、速度 v0（px/s）回到 0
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

function foldAway(el) {
  if (reduceMotion() || !el.animate) return Promise.resolve();
  const hgt = el.getBoundingClientRect().height;
  return el.animate([
    { height: `${hgt}px`, opacity: 1, transform: 'none' },
    { height: `${hgt}px`, opacity: 0, transform: 'translateX(24px)', offset: 0.45 },
    { height: '0px', opacity: 0, transform: 'translateX(24px)', paddingTop: '0px', paddingBottom: '0px', marginTop: '-10px' },
  ], { duration: 420, easing: 'cubic-bezier(.22,1,.36,1)', fill: 'forwards' }).finished;
}

// 按下时从手指位置扩散的水波纹
document.addEventListener('pointerdown', (e) => {
  const el = e.target.closest('.btn:not(.primary), .add-btn, .habit-chip, .nav a');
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

async function api(method, path, body) {
  let res;
  try {
    res = await fetch(`/api/${path}`, {
      method, headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    offline = true;
    banner('连不上本地服务，刚才的修改没有保存。请重新双击“启动规划器.command”后刷新页面。');
    throw new Error('offline');
  }
  if (offline) { offline = false; banner(null); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `请求失败（${res.status}）`);
    err.status = res.status; err.data = data;
    throw err;
  }
  return data;
}

async function load() {
  S = await api('GET', 'state');
  lastRev = S.dataRev;
  render();
}

// 写入后刷新；冲突时载入最新数据并说明。成功返回 true。
async function act(fn, okMsg) {
  try {
    await fn();
    if (okMsg) toast(okMsg);
    await load();
    return true;
  } catch (e) {
    if (e.message === 'offline') return false;
    if (e.status === 409) { toast(`${e.message} 已载入最新数据。`, true); await load(); }
    else toast(e.message, true);
    return false;
  }
}

function readForm(form) {
  const out = {};
  for (const el of form.elements) {
    if (!el.name || el.disabled) continue;
    const t = el.dataset.type;
    if (t === 'weekdays') { out[el.name] = out[el.name] || []; if (el.checked) out[el.name].push(Number(el.value)); continue; }
    if (el.type === 'checkbox') { out[el.name] = el.checked; continue; }
    const v = el.value.trim();
    if (t === 'hours') out[el.name] = v === '' ? null : Math.round(Number(v) * 60);
    else if (t === 'int') out[el.name] = v === '' ? null : Number(v);
    else out[el.name] = v === '' ? null : v;
  }
  return out;
}

const field = (label, input) => h('label', { class: 'field' }, label, input);
const inp = (name, attrs = {}) => h('input', { name, ...attrs });
const sel = (name, options, value) => h('select', { name }, options.map(([v, l]) => h('option', { value: v, selected: v === value }, l)));
const tick = (input, label) => h('label', { class: 'tick' }, input, label);
function weekdayBoxes(name, selected = []) {
  return h('div', { class: 'weekdays', role: 'group', 'aria-label': '星期' }, [1, 2, 3, 4, 5, 6, 0].map((d) => h('label', {},
    h('input', { type: 'checkbox', name, value: d, 'data-type': 'weekdays', checked: (selected || []).includes(d) }), h('span', {}, WD[d]))));
}

// 分段控件：选中块滑到当前项
function segmented(options, value, onChange, label) {
  const pill = h('span', { class: 'pill', 'aria-hidden': 'true' });
  const idx = Math.max(0, options.findIndex(([v]) => v === value));
  const wrap = h('div', { class: 'seg', role: 'group', 'aria-label': label }, pill,
    options.map(([v, l]) => h('button', { type: 'button', 'aria-pressed': String(v === value), onclick: () => onChange(v) }, l)));
  requestAnimationFrame(() => {
    const b = wrap.querySelectorAll('button')[idx];
    if (!b) return;
    pill.style.width = `${b.offsetWidth}px`;
    pill.style.transform = `translateX(${b.offsetLeft - 3}px)`;
  });
  return wrap;
}

// ---------- 底部弹出面板 ----------
function openSheet(title, content, { onClose } = {}) {
  let done = false;
  let finished = false;
  const finish = () => {
    if (finished) return; finished = true;
    if (dlg.open) dlg.close();
    dlg.remove();
    if (onClose) onClose();
  };
  // 关闭不依赖 CSS 动画事件：用 Web Animations 从当前位置滑下，并设兜底计时，保证一定能关掉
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
  const dlg = h('dialog', { class: 'sheet', 'aria-label': title }, grab, head,
    h('div', { class: 'sheet-body' }, typeof content === 'function' ? content(close) : content));

  // 拖动把手或标题栏：跟手移动，松手后按距离和速度决定甩下关闭或弹簧回弹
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

function confirmSheet(title, lines, { confirmText = '确认', requireText = null, danger = false } = {}) {
  return new Promise((resolve) => {
    let answered = false;
    openSheet(title, (close) => {
      const input = requireText ? inp('confirm', { autocomplete: 'off', 'aria-label': `输入“${requireText}”确认` }) : null;
      const ok = h('button', { class: `btn ${danger ? 'danger' : 'primary'}`, disabled: !!requireText, onclick: () => { answered = true; resolve(true); close(); } }, confirmText);
      if (input) input.addEventListener('input', () => { ok.disabled = input.value.trim() !== requireText; });
      return [
        ...lines.map((l) => h('p', { class: 'small' }, l)),
        requireText ? field(`输入“${requireText}”以确认`, input) : null,
        h('div', { class: 'actions' }, ok, h('button', { class: 'btn', onclick: close }, '取消')),
      ];
    }, { onClose: () => { if (!answered) resolve(false); } });
  });
}

const taskById = (id) => S.tasks.find((t) => t.id === id);
const infoById = (id) => S.plan.tasks.find((t) => t.id === id);
const dayPlan = (date) => S.plan.days.find((d) => d.date === date);

// ---------- 今天（首页）：今天每项花多久、已经花了多久 ----------
function ring(done, total) {
  const r = 70, c = 2 * Math.PI * r;
  const pct = total > 0 ? Math.min(1, done / total) : 0;
  const root = svg('svg', { class: 'ring', viewBox: '0 0 180 180', 'aria-hidden': 'true' });
  root.append(svg('circle', { cx: 90, cy: 90, r, class: 'ring-track' }));
  root.append(svg('circle', { cx: 90, cy: 90, r, class: 'ring-fill', 'data-ring': String(c * pct), 'data-c': String(c), 'stroke-dasharray': `0 ${c}`, transform: 'rotate(-90 90 90)' }));
  return root;
}
function svg(tag, attrs) {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  return el;
}

function viewToday() {
  const p = S.plan;
  const today = p.today;
  const out = [h('h1', { class: 'page-title' }, '今天', h('small', {}, `${md(today)} 周${WD[wd(today)]}`))];
  const missing = missingItems();
  const required = missing.filter((m) => m.required);

  if (!p.configured) {
    out.push(h('a', { class: 'need-card', href: '#input' }, h('strong', {}, '先填写作息，才能算出今天的安排'), h('span', {}, '去填写 ›')));
    return out;
  }

  const items = p.tasks.filter((t) => t.todaySuggested !== null && (t.todaySuggested > 0 || t.todayLogged || /override$/.test(t.todaySource || '')));
  const sugg = items.reduce((a, t) => a + (t.todaySuggested || 0), 0);
  const logged = p.tasks.reduce((sum, t) => sum + (t.todayLogged || 0), 0);
  const still = items.reduce((a, t) => a + (t.todayStill || 0), 0);

  // 总览：圆环 = 今天已做 / 今天建议
  out.push(h('section', { class: 'hero' },
    h('div', { class: 'ring-wrap' }, ring(sugg - still, sugg),
      h('div', { class: 'ring-text' },
        sugg === 0 ? h('span', { class: 'ring-big' }, '—') : still === 0 ? h('span', { class: 'ring-big ok' }, '完成') : h('span', { class: 'ring-big', 'data-count': 'still', 'data-min': still }, fmtMin(still)),
        h('span', { class: 'ring-small' }, sugg === 0 ? '今天没有安排' : still === 0 ? '剩下的时间自由休息' : '今天还需'))),
    h('dl', { class: 'hero-nums' },
      h('div', {}, h('dt', {}, '今天建议'), h('dd', {}, fmtMin(sugg))),
      h('div', {}, h('dt', {}, '今日完成工作量'), h('dd', {}, fmtMin(logged))),
      h('div', {}, h('dt', {}, '今晚建议睡'), h('dd', {}, p.sleep.tonightBed)))));

  if (p.todayPlan && p.todayPlan.stale) {
    out.push(h('p', { class: 'hint' }, '今天的建议生成后你改过数据。', h('button', { class: 'text-btn', onclick: replanToday }, '按最新数据重算今天')));
  }
  const waiting = p.tasks.filter((t) => t.state === 'no_estimate');
  if (waiting.length) {
    out.push(h('p', { class: 'wait-note' }, `${waiting.length} 项任务等 规划助手 估算还要多久，估好后会自动分到每天。`));
  }
  if (required.length) {
    out.push(h('a', { class: 'need-card', href: '#input' },
      h('strong', {}, `还缺 ${required.length} 项信息，计划不完整`),
      h('span', {}, '去填写 ›')));
  }

  // 每项任务：建议时长条，已做的部分填满
  out.push(h('h2', { class: 'section-title' }, '今天花多久'));
  if (!items.length) out.push(h('p', { class: 'empty' }, S.tasks.length ? '今天没有分到时间的任务。' : '还没有任务。去“填写”添加。'));
  else out.push(h('ul', { class: 'bars' }, items.map(barRow)));

  const habits = (dayPlan(today) || { habits: [] }).habits;
  if (habits.length) {
    out.push(h('h2', { class: 'section-title' }, '今天的习惯'));
    out.push(h('div', { class: 'habit-chips' }, habits.map((x) => habitChip(x, today))));
  }
  for (const x of p.habits.filter((y) => y.phaseEnded)) out.push(phaseEndedRow(x));

  // 要完成的事：按截止先后；绿色 = 已投入，空白 = 估计还要
  const goals = S.tasks.filter((t) => t.status === 'active').map((t) => infoById(t.id))
    .sort((a, b) => (a.deadlineMs ?? Infinity) - (b.deadlineMs ?? Infinity));
  if (goals.length) {
    const estimated = goals.filter(t => t.remaining != null);
    const pending = goals.length - estimated.length;
    const remaining = estimated.reduce((sum, t) => sum + t.remaining, 0);
    const summary = estimated.length ? '合计还需 ' + fmtMin(remaining) : '剩余工作量待估算';
    out.push(h('h2', { class: 'section-title' }, '要完成的 · ' + summary));
    if (pending && estimated.length) out.push(h('p', {class:'hint'}, '另有 ' + pending + ' 项待估算'));
    out.push(h('ul', { class: 'bars' }, goals.map(goalRow)));
    out.push(h('p', { class: 'hint', style: 'margin-top:8px' }, '绿色表示已记录的进度，空白表示预计剩余工作量。'));
  }
  return out;
}

function goalRow(info) {
  const t = taskById(info.id);
  const due = info.deadlineLocal ? `${md(t.deadline_date)}${t.deadline_time ? ` ${t.deadline_time}` : ''} 截止${t.deadline_tentative ? '（暂定）' : ''}，${countdown(info)}` : '没有截止时间';
  const known = info.cumulative !== null && info.remaining !== null;
  const total = known ? info.cumulative + info.remaining : null;
  const pct = known && total > 0 ? Math.round((info.cumulative / total) * 100) : 0;
  const bottom = h('span', {}, info.cumulative == null ? '累计进度待确认' :
    ((info.creditBased || info.credited != null) ? '累计折算 ' : '累计投入 ') + fmtMin(info.cumulative),
    info.shortfallMin > 0 ? h('span', {class:'red'}, '；截止前缺 ' + fmtMin(info.shortfallMin)) : null);
  return h('li', { class: 'bar-row' },
    h('div', { class: 'bar-top' },
      h('button', { class: 'bar-title', onclick: () => taskSheet(info.id) }, info.title),
      h('span', { class: 'bar-nums' }, info.remaining == null ? '待估算' : ['还需 ', h('b', {}, fmtMin(info.remaining))])),
    h('div', { class: 'bar-meta' }, due, info.credited !== null && info.credited !== undefined ? ' · 按估算工作量' : ''),
    h('div', { class: `bar-track${known ? '' : ' unknown'}`, role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': known ? String(pct) : null, 'aria-label': known ? `${info.title} ${(info.creditBased || info.credited != null) ? '折算完成' : '已投入'} ${pct}%` : `${info.title} 进度未知` },
      known ? h('span', { 'data-bar': `g-${info.id}`, 'data-pct': pct }) : null),
    h('div', { class: 'bar-bottom' }, bottom));
}

function barRow(info) {
  const sugg = info.todaySuggested || 0;
  const logged = info.todayLogged || 0;
  const pct = sugg > 0 ? Math.min(100, Math.round((logged / sugg) * 100)) : logged ? 100 : 0;
  const done = info.todayStill === 0;
  const status = info.todayLogged === null ? '还没记录' : done ? (logged > sugg ? ((info.creditBased || info.credited != null) ? '今日折算目标已完成' : `完成，多做了 ${fmtMin(logged - sugg)}`) : '完成') : `还需 ${fmtMin(info.todayStill)}`;
  return h('li', { class: 'bar-row' },
    h('div', { class: 'bar-top' },
      h('button', { class: 'bar-title', onclick: () => taskSheet(info.id) }, info.title),
      h('span', { class: 'bar-nums' }, h('b', { 'data-count': `t-${info.id}`, 'data-min': logged }, fmtMin(logged)), ` / ${fmtMin(sugg)}`)),
    h('div', { class: `bar-track${done ? ' done' : ''}`, role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': String(sugg), 'aria-valuenow': String(logged), 'aria-label': `${info.title} 今天${(info.creditBased || info.credited != null) ? "折算完成" : "已投入"} ${fmtMin(logged)}，建议 ${fmtMin(sugg)}` },
      h('span', { 'data-bar': `t-${info.id}`, 'data-pct': pct })),
    h('div', { class: 'bar-bottom' },
      h('span', { class: done ? 'ok' : '' }, info.todayCredit != null ? `折算完成 ${fmtMin(info.todayCredit)}；` : '', status,
        info.todaySource === 'user_override' ? h('span', { class: 'tag' }, '你调整的') : info.todaySource === 'codex_override' ? h('span', { class: 'tag' }, '规划助手 调整') : null,
        info.shortfallMin > 0 ? h('span', { class: 'red' }, `；按现在的估算来不及，缺 ${fmtMin(info.shortfallMin)}`) : null),
      h('span', { class: 'bar-actions' },
        h('button', { class: 'text-btn', onclick: () => todayAdjustSheet(info) }, '调整'),
        h('button', { class: 'btn small', onclick: () => logSheet(info.id) }, '＋ 记录'))));
}

function habitChip(x, date) {
  const hb = S.habits.find((y) => y.id === x.habitId);
  const log = S.habitLogs.find((l) => l.habit_id === x.habitId && l.date === date);
  const isDone = log && log.status === 'done';
  return h('button', {
    class: `habit-chip${isDone ? ' done' : ''}${motion.popped === hb.id ? ' pop' : ''}`, 'aria-pressed': String(!!isDone),
    title: x.conflict ? '今天时间不够，先保任务；不用补做' : '',
    onclick: () => { motion.popped = isDone ? null : hb.id; act(() => api('POST', 'habit-logs', { habit_id: hb.id, date, status: isDone ? 'skipped' : 'done', minutes: isDone ? null : hb.minutes_per_session })); },
  }, h('span', { class: 'chip-check', 'aria-hidden': 'true' }, isDone ? '✓' : ''), `${hb.title} ${fmtMin(hb.minutes_per_session)}`, x.conflict ? h('span', { class: 'red' }, ' 时间不够') : null);
}

function phaseEndedRow(x) {
  const hb = S.habits.find((y) => y.id === x.id);
  return h('div', { class: 'need-card static' },
    h('strong', {}, `「${x.title}」${x.phaseLength} 天阶段结束了（完成 ${x.doneCount}/${x.scheduledSoFar} 次）`),
    h('span', { class: 'actions', style: 'margin:0' },
      h('button', { class: 'btn small', onclick: () => act(() => api('PATCH', `habits/${x.id}`, { version: hb.version, patch: { phase_start: S.plan.today, phase_end: null }, reason: '继续新一阶段' }), '已开始新阶段') }, '继续 21 天'),
      h('button', { class: 'btn small', onclick: () => act(() => api('PATCH', `habits/${x.id}`, { version: hb.version, patch: { status: 'paused' }, reason: '阶段结束后暂停' }), '已暂停') }, '暂停')));
}

async function replanToday() {
  const ok = await confirmSheet('重算今天', ['保留今天已记录的时间，按现在之后的空闲时间和最新数据重新分配今天的建议。'], { confirmText: '重算' });
  if (ok) act(() => api('POST', 'replan-today', { reason: '用户在网页中重新规划今天' }), '已重算');
}

// ---------- 填写：直接列出缺什么，就地填写 ----------
function missingItems() {
  const list = [];
  if (!S.settings.configured) list.push({ key: 'settings', required: true });
  for (const t of S.tasks.filter((x) => x.status === 'active')) {
    const info = infoById(t.id);
    if (info.state === 'overdue') list.push({ key: `over-${t.id}`, kind: 'overdue', t, required: true });
    if (info.state === 'due_unknown_time') list.push({ key: `dut-${t.id}`, kind: 'time', t, required: true });
    if (t.deadline_date && !t.deadline_time && info.state !== 'due_unknown_time' && info.state !== 'overdue') list.push({ key: `time-${t.id}`, kind: 'time', t, required: false });
    if (!t.historical_known) list.push({ key: `hist-${t.id}`, kind: 'history', t, required: false });
    if (t.deadline_tentative) list.push({ key: `tent-${t.id}`, kind: 'tentative', t, required: false });
  }
  return list;
}

function missingCard(m) {
  if (m.key === 'settings') {
    const f = h('form', { class: 'form' },
      h('div', { class: 'pair' },
        field('每天睡几小时', inp('sleep_minutes', { type: 'number', min: '3', max: '15', step: '0.25', 'data-type': 'hours', required: true, value: toHours(TRIAL.sleep_minutes) })),
        field('几点起床', inp('wake_time', { type: 'time', required: true, value: TRIAL.wake_time }))),
      h('div', { class: 'actions', style: 'margin-top:0' }, h('button', { class: 'btn primary', type: 'submit' }, '保存')));
    f.addEventListener('submit', (e) => {
      e.preventDefault();
      act(() => api('PATCH', 'settings', { version: S.settings.version, patch: { ...readForm(f), life_reserve_minutes: S.settings.life_reserve_minutes ?? TRIAL.life_reserve_minutes, timezone: S.settings.timezone, horizon_days: S.settings.horizon_days }, reason: '首次填写作息' }), '已保存');
    });
    return todoCard('作息', '睡多久、几点起。确认或调整下方的默认作息。', f);
  }
  const t = m.t;
  const save = (patch, reason, msg, ev) => {
    const card = ev && ev.target.closest('.todo');
    return act(async () => { await api('PATCH', `tasks/${t.id}`, { version: t.version, patch, reason }); if (card) await foldAway(card); }, msg);
  };
  if (m.kind === 'overdue') {
    return todoCard(t.title, `截止时间（${t.deadline_date} ${t.deadline_time || ''}）已过。完成了吗？`,
      h('div', { class: 'actions', style: 'margin-top:0' },
        h('button', { class: 'btn primary small', onclick: (e) => save({ status: 'done' }, '标记完成', '已标记完成', e) }, '已完成'),
        h('button', { class: 'btn small', onclick: () => taskSheet(t.id) }, '改截止时间')));
  }
  if (m.kind === 'time') {
    const f = h('form', { class: 'inline-form' },
      inp('deadline_time', { type: 'time', required: true, 'aria-label': '截止时刻' }),
      h('button', { class: 'btn primary small', type: 'submit' }, '保存'));
    f.addEventListener('submit', (e) => { e.preventDefault(); save(readForm(f), '填写截止时刻', '已保存', e); });
    return todoCard(t.title, `${md(t.deadline_date)} 截止，几点？不知道就先空着，截止当天不会再排时间。`, f);
  }
  if (m.kind === 'history') {
    const f = h('form', { class: 'inline-form' },
      inp('historical_minutes', { type: 'number', min: '0', step: '0.5', 'data-type': 'hours', required: true, placeholder: '小时', 'aria-label': '之前花了多少小时' }),
      h('button', { class: 'btn primary small', type: 'submit' }, '保存'));
    f.addEventListener('submit', (e) => { e.preventDefault(); save({ ...readForm(f), historical_known: true }, '填写之前的投入', '已保存', e); });
    return todoCard(t.title, '开始用这个工具前，大概已经花了多少小时？（没花过填 0；不知道就空着，进度会显示未知）', f);
  }
  if (m.kind === 'tentative') {
    return todoCard(t.title, `截止时间 ${md(t.deadline_date)} ${t.deadline_time || ''} 还是暂定的。确认了吗？`,
      h('div', { class: 'actions', style: 'margin-top:0' },
        h('button', { class: 'btn small', onclick: (e) => save({ deadline_tentative: false }, '确认截止时间', '已确认', e) }, '已确认'),
        h('button', { class: 'btn small', onclick: () => taskSheet(t.id) }, '修改')));
  }
  return null;
}

function todoCard(title, question, control) {
  return h('li', { class: 'todo' }, h('div', { class: 'todo-q' }, h('strong', {}, title), h('span', {}, question)), control);
}

function viewInput() {
  const missing = missingItems();
  const req = missing.filter((m) => m.required);
  const opt = missing.filter((m) => !m.required);
  const out = [h('h1', { class: 'page-title' }, '填写')];

  out.push(h('h2', { class: 'section-title' }, req.length ? `必须补充（${req.length}）` : '必须补充'));
  out.push(req.length ? h('ul', { class: 'todos' }, req.map(missingCard)) : h('p', { class: 'empty' }, '没有缺的信息，计划是完整的。'));
  const waiting = S.plan.tasks.filter((t) => t.state === 'no_estimate');
  if (waiting.length) {
    out.push(h('h2', { class: 'section-title' }, `等 规划助手 估算（${waiting.length}）`));
    out.push(h('div', { class: 'todo' },
      h('div', { class: 'todo-q' }, h('strong', {}, waiting.map((t) => t.title).join('、')),
        h('span', {}, '还要多久由 规划助手 根据任务要求、课程资料和你的进度记录来估算，你不用填。目前还没有设置定时分析，需要你在 规划助手 里说一句“分析一下规划器里的任务”。'))));
  }
  if (opt.length) {
    out.push(h('h2', { class: 'section-title' }, `可以补充（${opt.length}）`));
    out.push(h('p', { class: 'hint', style: 'margin:-4px 0 10px' }, '不填也能排计划，填了会更准。'));
    out.push(h('ul', { class: 'todos' }, opt.map(missingCard)));
  }

  out.push(h('h2', { class: 'section-title' }, '添加'));
  out.push(h('div', { class: 'add-grid' },
    h('button', { class: 'add-btn', onclick: () => openSheet('新任务', (close) => taskForm(null, close)) }, h('b', {}, '任务'), h('span', {}, '考试、作业、项目')),
    h('button', { class: 'add-btn', onclick: () => habitSheet(null) }, h('b', {}, '习惯'), h('span', {}, '跑步、阅读…')),
    h('button', { class: 'add-btn', onclick: () => eventSheet(null) }, h('b', {}, '固定安排'), h('span', {}, '上课、实验、上班')),
    h('button', { class: 'add-btn', onclick: offDaySheet }, h('b', {}, '某天没空'), h('span', {}, '那天不安排任务'))));
  if (!S.tasks.length && S.examPresets?.length) {
    out.push(h('p', { class: 'hint', style: 'margin-top:10px' }, '也可以一键录入交接文档里的三门暂定考试：',
      h('button', { class: 'text-btn', onclick: addExams }, '录入三门暂定考试')));
  }

  out.push(h('h2', { class: 'section-title' }, '已有内容'));
  const tabs = [['task', `任务 ${S.tasks.length}`], ['habit', `习惯 ${S.habits.length}`], ['event', `固定安排 ${S.events.length}`]];
  if (S.dayOverrides.length) tabs.push(['off', `没空 ${S.dayOverrides.length}`]);
  if (ui.listTab === 'off' && !S.dayOverrides.length) ui.listTab = 'task';
  out.push(segmented(tabs, ui.listTab, (v) => { ui.listTab = v; render(); }, '已有内容类型'));
  out.push(h('div', { style: 'height:12px' }));
  out.push(...existingList(ui.listTab));
  return out;
}

// ---------- 记录与任务详情 ----------
function logForm(info, t, close) {
  const form = h('form', { class: 'form' },
    field('做了多久（小时）', inp('minutes', { type: 'number', min: '0', step: '0.25', inputmode: 'decimal', 'data-type': 'hours', autofocus: true })),
    h('div', { class: 'quick' }, [[15, '15分'], [30, '30分'], [60, '1小时'], [120, '2小时']].map(([m, l]) => h('button', { type: 'button', class: 'btn small', onclick: (e) => {
      const el = e.target.form.elements.minutes; el.value = String(Math.round(((Number(el.value) || 0) + m / 60) * 100) / 100);
    } }, `+${l}`))),
    field('日期', inp('date', { type: 'date', value: S.plan.today, required: true })),
    field('做了什么、做到哪里（可选）', inp('note', { placeholder: '例如：第 3 章习题做完，第 4 章看了一半' })),
    h('p', { class: 'hint' }, '实际用时可以留空。完成量由规划助手根据你在项目对话中汇报的成果折算。'),
    h('div', { class: 'actions' }, h('button', { class: 'btn primary', type: 'submit' }, '保存记录')));
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const d = readForm(form);
    if (d.minutes === null && !d.note) { toast('填一下做了多久或做到哪里', true); return; }
    const ok = await act(() => api('POST', 'logs', { task_id: info.id, date: d.date, minutes: d.minutes, note: d.note }), '已保存');
    if (ok && close) close();
  });
  return form;
}

function logSheet(id) {
  const info = infoById(id), t = taskById(id);
  openSheet(`记录 · ${t.title}`, (close) => logForm(info, t, close));
}

function taskSheet(id) {
  const t = taskById(id), info = infoById(id);
  openSheet(t.title, (close) => {
    const pct = info.progress === null ? null : Math.round(info.progress * 100);
    const logs = S.logs.filter((l) => l.task_id === id).slice().reverse();
    const overrides = S.planOverrides.filter((o) => o.task_id === id);
    const ovForm = h('form', { class: 'form' },
      h('div', { class: 'pair' }, field('日期', inp('date', { type: 'date', value: S.plan.today, required: true })),
        field('这天做多久（小时）', inp('minutes', { type: 'number', min: '0', step: '0.25', 'data-type': 'hours', required: true }))),
      field('原因（可选）', inp('reason')),
      h('div', {}, h('button', { class: 'btn small', type: 'submit' }, '固定这天的时长')));
    ovForm.addEventListener('submit', (e) => {
      e.preventDefault();
      const d = readForm(ovForm);
      act(() => api('POST', 'plan-overrides', { task_id: id, date: d.date, minutes: d.minutes, reason: d.reason || '手动调整' }), '已固定');
    });
    return [
      h('p', { class: 'small muted', style: 'margin-top:0' }, info.deadlineLocal ? `${info.deadlineLocal} 截止，${countdown(info)}${t.deadline_tentative ? '（暂定）' : ''}` : '没有截止时间',
        info.state !== 'scheduled' && STATE_NOTE[info.state] ? `。${STATE_NOTE[info.state]}` : ''),
      h('div', { class: 'facts' },
        h('div', {}, h('div', { class: 'k' }, '估计还要'), h('div', { class: 'v' }, fmtMin(info.remaining, '等 规划助手 估算'))),
        h('div', {}, h('div', { class: 'k' }, (info.creditBased || info.credited != null) ? '累计折算' : '已经投入'), h('div', { class: 'v' }, info.cumulative !== null ? fmtMin(info.cumulative) : '未知')),
        info.baselineMin !== null ? h('div', {}, h('div', { class: 'k' }, '平均每天'), h('div', { class: 'v' }, fmtMin(info.baselineMin))) : null,
        info.shortfallMin > 0 ? h('div', {}, h('div', { class: 'k' }, '时间缺口'), h('div', { class: 'v', style: 'color:var(--tomato)' }, fmtMin(info.shortfallMin))) : null),
      pct !== null
        ? [h('div', { class: 'bar' }, h('span', { style: `width:${pct}%` })), h('p', { class: 'hint' }, (info.creditBased || info.credited != null) ? `${pct}%：按已折算工作量占当前总估算的比例计算` : `${pct}%：按目前耗时估算（已投入 ÷ 已投入加剩余），不代表掌握程度`)]
        : h('p', { class: 'hint' }, `进度未知：${!info.historicalKnown ? `开始记录前的投入未知（记录以来 ${fmtMin(info.loggedTotal)}）` : '还要多久等 规划助手 估算'}`),
      t.estimate_basis ? h('p', { class: 'hint' }, `${t.estimate_updated_by === 'codex' ? '规划助手 ' : ''}估算依据：${t.estimate_basis}${t.estimate_uncertainty ? `；${t.estimate_uncertainty}` : ''}${t.estimate_updated_at ? `（${localTime(t.estimate_updated_at)}）` : ''}`) : null,
      codexUndo(t),
      ...(S.workCredits || []).filter(c => c.task_id === id).slice().reverse().map(c =>
        h('p', { class: 'hint' }, (c.date_known ? c.date : '日期待定') + ' · ' + fmtMin(c.minutes) + ' · ' + c.basis)),
      info.state !== 'done' ? [h('hr', { class: 'divider' }), logForm(info, t, close)] : null,
      h('hr', { class: 'divider' }),
      h('details', { class: 'more' }, h('summary', {}, '编辑任务'), taskForm(t, close)),
      h('details', { class: 'more' }, h('summary', {}, `历史记录（${logs.length}）`),
        logs.length ? h('ul', { class: 'rows' }, logs.map((l) => h('li', { class: 'row' },
          h('span', { class: 'time-col' }, l.date.slice(5)),
          h('span', { class: 'row-main', style: 'cursor:default' }, h('span', { class: 'row-title' }, fmtMin(l.minutes, '—')), h('span', { class: 'row-meta' }, l.note || '')),
          h('button', { class: 'text-btn danger', onclick: async () => {
            if (await confirmSheet('删除这条记录？', [`${l.date} ${fmtMin(l.minutes, '')} ${l.note || ''}`], { confirmText: '删除', danger: true })) act(() => api('DELETE', `logs/${l.id}`, { version: l.version }), '已删除');
          } }, '删除')))) : h('p', { class: 'empty' }, '还没有记录。')),
      h('details', { class: 'more' }, h('summary', {}, `指定某天做多久（${overrides.length}）`),
        overrides.map((o) => h('p', { class: 'small' }, `${o.date}：${fmtMin(o.minutes)}（${o.actor === 'codex' ? '规划助手' : '手动'}${o.reason ? `，${o.reason}` : ''}）`,
          h('button', { class: 'text-btn', onclick: () => act(() => api('DELETE', `plan-overrides/${o.id}`, { version: o.version, reason: '恢复自动计算' }), '已恢复自动') }, '恢复自动'))),
        ovForm),
    ];
  });
}

// 规划助手 最近一次改估算，且之后没被再改过时，可以撤销
function codexUndo(t) {
  const ch = S.changes.find((c) => c.entity === 'task' && c.entity_id === t.id && c.action === 'update');
  if (!ch || ch.reason === '登记成果并扣减同一份工作量' || ch.actor !== 'codex' || ch.reverted_by) return null;
  const before = JSON.parse(ch.before_json), after = JSON.parse(ch.after_json);
  if (before.remaining_minutes === after.remaining_minutes || after.version !== t.version) return null;
  return h('p', { class: 'hint' }, `规划助手 把估算从 ${fmtMin(before.remaining_minutes)} 改成了 ${fmtMin(after.remaining_minutes)}。`,
    h('button', { class: 'text-btn', onclick: () => act(() => api('POST', `changes/${ch.id}/revert`, {}), '已撤销') }, '撤销这次修改'));
}

// ---------- 表单 ----------
function taskForm(t, close) {
  const isNew = !t;
  t = t || { deadline_tz: S.settings.timezone, historical_known: false, status: 'active' };
  const histKnown = inp('historical_known', { type: 'checkbox', checked: !!t.historical_known });
  const histMin = inp('historical_minutes', { type: 'number', min: '0', step: '0.25', 'data-type': 'hours', value: toHours(t.historical_minutes), disabled: !t.historical_known });
  histKnown.addEventListener('change', () => { histMin.disabled = !histKnown.checked; });
  const form = h('form', { class: 'form' },
    field('任务', inp('title', { value: t.title || '', required: true, placeholder: '例如：完成研究报告' })),
    h('div', { class: 'pair' },
      field('截止日期', inp('deadline_date', { type: 'date', value: t.deadline_date || '' })),
      field('截止时刻（不知道就空着）', inp('deadline_time', { type: 'time', value: t.deadline_time || '' }))),
    tick(inp('deadline_tentative', { type: 'checkbox', checked: !!t.deadline_tentative }), '截止时间是暂定的'),
    field('要求、范围、资料在哪（给 规划助手 估算用，可选）', h('textarea', { name: 'notes', placeholder: '例如：期末考第 1–8 章，资料在 项目的资料文件夹' }, t.notes || '')),
    h('details', { class: 'more' }, h('summary', {}, '更多'),
      h('div', { class: 'form' },
        field('时区', inp('deadline_tz', { value: t.deadline_tz || S.settings.timezone, list: 'tz-list' })),
        tick(histKnown, '我知道开始用这个工具前大概做了多久'),
        field('之前做了（小时）', histMin),
        h('p', { class: 'hint' }, '不勾选就记为“未知”，不会当成 0。'),
        !isNew ? field('状态', sel('status', [['active', '进行中'], ['paused', '暂停'], ['done', '已完成'], ['archived', '归档']], t.status)) : null)),
    h('div', { class: 'actions' }, h('button', { class: 'btn primary', type: 'submit' }, isNew ? '添加任务' : '保存'),
      !isNew && !S.logs.some((l) => l.task_id === t.id) ? h('button', { class: 'btn danger', type: 'button', onclick: async () => {
        if (await confirmSheet(`删除「${t.title}」？`, ['可以在设置 → 变更记录里撤销。'], { confirmText: '删除', danger: true })) {
          if (await act(() => api('DELETE', `tasks/${t.id}`, { version: t.version }), '已删除') && close) close();
        }
      } }, '删除') : null));
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const d = readForm(form);
    if (!d.historical_known) d.historical_minutes = null;
    const ok = isNew ? await act(() => api('POST', 'tasks', d), '已添加') : await act(() => api('PATCH', `tasks/${t.id}`, { version: t.version, patch: d, reason: '用户在网页中编辑' }), '已保存');
    if (ok && close) close();
  });
  return form;
}

function habitForm(hb, close) {
  const isNew = !hb;
  hb = hb || { frequency: 'daily', phase_start: S.plan.today, status: 'active' };
  const freq = sel('frequency', [['daily', '每天'], ['weekdays', '每周固定几天'], ['every_n_days', '每隔几天']], hb.frequency);
  const wdBox = weekdayBoxes('weekdays', hb.weekdays);
  const interval = field('隔几天一次', inp('interval_days', { type: 'number', min: '1', 'data-type': 'int', value: hb.interval_days || '' }));
  const sync = () => { wdBox.hidden = freq.value !== 'weekdays'; interval.hidden = freq.value !== 'every_n_days'; };
  freq.addEventListener('change', sync); sync();
  const form = h('form', { class: 'form' },
    field('习惯', inp('title', { value: hb.title || '', required: true, placeholder: '例如：跑步' })),
    h('div', { class: 'pair' }, field('每次（分钟）', inp('minutes_per_session', { type: 'number', min: '1', 'data-type': 'int', value: hb.minutes_per_session || '', required: true })), field('频率', freq)),
    wdBox, interval,
    h('p', { class: 'hint' }, '先做 21 天，到时候再决定继续、调整还是暂停。漏了不用补；和有截止的任务冲突时先保任务。'),
    h('details', { class: 'more' }, h('summary', {}, '更多'),
      h('div', { class: 'form' },
        h('div', { class: 'pair' }, field('开始', inp('phase_start', { type: 'date', value: hb.phase_start, required: true })), field('结束（空着即 21 天）', inp('phase_end', { type: 'date', value: hb.phase_end || '' }))),
        !isNew ? field('状态', sel('status', [['active', '进行中'], ['paused', '暂停'], ['ended', '结束']], hb.status)) : null,
        field('备注', h('textarea', { name: 'notes' }, hb.notes || '')))),
    h('div', { class: 'actions' }, h('button', { class: 'btn primary', type: 'submit' }, isNew ? '添加习惯' : '保存')));
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const d = readForm(form);
    if (d.frequency !== 'weekdays') d.weekdays = null;
    if (d.frequency !== 'every_n_days') d.interval_days = null;
    const ok = isNew ? await act(() => api('POST', 'habits', d), '已添加') : await act(() => api('PATCH', `habits/${hb.id}`, { version: hb.version, patch: d, reason: '用户在网页中编辑' }), '已保存');
    if (ok && close) close();
  });
  return form;
}

function eventForm(ev, close) {
  const isNew = !ev;
  ev = ev || { tz: S.settings.timezone, recurrence: 'none', prep_minutes: 0, travel_to_minutes: 0, travel_back_minutes: 0, start_date: S.plan.today };
  const rec = sel('recurrence', [['none', '只这一次'], ['weekly', '每周'], ['daily', '每天']], ev.recurrence);
  const wdBox = weekdayBoxes('weekdays', ev.weekdays);
  const until = field('重复到（可选）', inp('until_date', { type: 'date', value: ev.until_date || '' }));
  const sync = () => { wdBox.hidden = rec.value !== 'weekly'; until.hidden = rec.value === 'none'; };
  rec.addEventListener('change', sync); sync();
  const form = h('form', { class: 'form' },
    field('事项', inp('title', { value: ev.title || '', required: true, placeholder: '例如：实验课' })),
    h('div', { class: 'pair' }, field('日期', inp('start_date', { type: 'date', value: ev.start_date, required: true })), field('重复', rec)),
    wdBox, until,
    h('div', { class: 'pair' }, field('开始', inp('start_time', { type: 'time', value: ev.start_time || '', required: true })), field('结束', inp('end_time', { type: 'time', value: ev.end_time || '', required: true }))),
    h('div', { class: 'three' },
      field('准备（分）', inp('prep_minutes', { type: 'number', min: '0', 'data-type': 'int', value: ev.prep_minutes })),
      field('去程（分）', inp('travel_to_minutes', { type: 'number', min: '0', 'data-type': 'int', value: ev.travel_to_minutes })),
      field('回程（分）', inp('travel_back_minutes', { type: 'number', min: '0', 'data-type': 'int', value: ev.travel_back_minutes }))),
    h('details', { class: 'more' }, h('summary', {}, '更多'),
      h('div', { class: 'form' },
        field('时区', inp('tz', { value: ev.tz, list: 'tz-list', required: true })),
        tick(inp('tentative', { type: 'checkbox', checked: !!ev.tentative }), '时间暂定'),
        field('备注', h('textarea', { name: 'notes' }, ev.notes || '')))),
    h('div', { class: 'actions' }, h('button', { class: 'btn primary', type: 'submit' }, isNew ? '添加' : '保存'),
      !isNew ? h('button', { class: 'btn danger', type: 'button', onclick: async () => {
        if (await confirmSheet(`删除「${ev.title}」？`, ['可以在设置 → 变更记录里撤销。'], { confirmText: '删除', danger: true })) {
          if (await act(() => api('DELETE', `events/${ev.id}`, { version: ev.version }), '已删除') && close) close();
        }
      } }, '删除') : null));
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const d = readForm(form);
    if (d.recurrence !== 'weekly') d.weekdays = null;
    if (d.recurrence === 'none') d.until_date = null;
    const ok = isNew ? await act(() => api('POST', 'events', d), '已添加') : await act(() => api('PATCH', `events/${ev.id}`, { version: ev.version, patch: d, reason: '用户在网页中编辑' }), '已保存');
    if (ok && close) close();
  });
  return form;
}

const habitSheet = (hb) => openSheet(hb ? hb.title : '新习惯', (close) => habitForm(hb, close));
const eventSheet = (ev) => openSheet(ev ? ev.title : '新固定安排', (close) => eventForm(ev, close));

// ---------- 已有内容列表 ----------
function offDaySheet() {
  openSheet('某天没空', (close) => {
    const f = h('form', { class: 'form' },
      field('哪天', inp('date', { type: 'date', required: true, min: S.plan.today })),
      field('原因（可选）', inp('note', { placeholder: '例如：出门、生病' })),
      h('p', { class: 'hint' }, '这天不会安排任务，其他日子会自动多分一些。'),
      h('div', { class: 'actions' }, h('button', { class: 'btn primary', type: 'submit' }, '保存')));
    f.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (await act(() => api('POST', 'day-overrides', { ...readForm(f), unavailable: true, task_cap_minutes: null }), '已保存')) close();
    });
    return f;
  });
}

function existingList(tab) {
  const out = [];
  if (tab === 'off') {
    out.push(h('div', { class: 'card' }, h('ul', { class: 'rows' }, S.dayOverrides.map((o) => h('li', { class: 'row' },
      h('span', { class: 'row-main', style: 'cursor:default' }, h('span', { class: 'row-title' }, `${md(o.date)} 周${WD[wd(o.date)]}`),
        h('span', { class: 'row-meta' }, o.unavailable ? (o.note || '没空，不安排任务') : `当天最多 ${fmtMin(o.task_cap_minutes)}${o.note ? `，${o.note}` : ''}`)),
      h('button', { class: 'text-btn danger', onclick: () => act(() => api('DELETE', `day-overrides/${o.id}`, { version: o.version }), '已删除') }, '删除'))))));
    return out;
  }
  if (tab === 'task') {
    if (!S.tasks.length) out.push(h('p', { class: 'empty' }, '还没有任务。'));
    const groups = [['进行中', ['active']], ['暂停', ['paused']], ['已完成和归档', ['done', 'archived']]];
    for (const [label, sts] of groups) {
      const list = S.tasks.filter((t) => sts.includes(t.status));
      if (!list.length) continue;
      out.push(h('h2', { class: 'section-title' }, label));
      out.push(h('div', { class: 'card' }, h('ul', { class: 'rows' }, list.map((t) => {
        const info = infoById(t.id);
        return h('li', { class: 'row' },
          h('button', { class: 'row-main', onclick: () => taskSheet(t.id) },
            h('span', { class: 'row-title' }, t.title, t.deadline_tentative ? h('span', { class: 'tag red' }, '暂定') : null, info.shortfallMin > 0 ? h('span', { class: 'tag red' }, `缺 ${fmtMin(info.shortfallMin)}`) : null),
            h('span', { class: 'row-meta' }, info.deadlineLocal ? `${info.deadlineLocal} 截止` : '没有截止时间', info.state !== 'scheduled' && STATE_NOTE[info.state] ? `，${STATE_NOTE[info.state]}` : '')),
          h('span', { class: 'row-amt' }, t.remaining_minutes === null ? h('span', { class: 'sm' }, '等估算') : [h('span', { class: 'big' }, fmtMin(t.remaining_minutes)), h('span', { class: 'sm' }, '还要')]));
      }))));
    }
  } else if (tab === 'habit') {
    if (!S.habits.length) out.push(h('p', { class: 'empty' }, '还没有习惯。'));
    else out.push(h('div', { class: 'card' }, h('ul', { class: 'rows' }, S.habits.map((hb) => {
      const x = S.plan.habits.find((y) => y.id === hb.id);
      const freq = hb.frequency === 'daily' ? '每天' : hb.frequency === 'weekdays' ? `每周${(hb.weekdays || []).map((d) => WD[d]).join('、')}` : `每 ${hb.interval_days} 天`;
      return h('li', { class: 'row' },
        h('button', { class: 'row-main', onclick: () => habitSheet(hb) }, h('span', { class: 'row-title' }, hb.title, hb.status !== 'active' ? h('span', { class: 'tag' }, hb.status === 'paused' ? '暂停' : '结束') : null),
          h('span', { class: 'row-meta' }, `${freq}，每次 ${fmtMin(hb.minutes_per_session)}${x ? `，第 ${Math.min(x.phaseDay, x.phaseLength)}/${x.phaseLength} 天` : ''}`)),
        x ? h('span', { class: 'row-amt' }, h('span', { class: 'big' }, x.doneCount), h('span', { class: 'sm' }, '次完成')) : null);
    }))));
  } else {
    if (!S.events.length) out.push(h('p', { class: 'empty' }, '还没有固定安排。'));
    else out.push(h('div', { class: 'card' }, h('ul', { class: 'rows' }, S.events.map((ev) => {
      const when = ev.recurrence === 'none' ? md(ev.start_date) : ev.recurrence === 'daily' ? '每天' : `每周${(ev.weekdays || []).map((d) => WD[d]).join('、')}`;
      return h('li', { class: 'row' },
        h('span', { class: 'time-col' }, ev.start_time),
        h('button', { class: 'row-main', onclick: () => eventSheet(ev) }, h('span', { class: 'row-title' }, ev.title, ev.tentative ? h('span', { class: 'tag' }, '暂定') : null),
          h('span', { class: 'row-meta' }, `${when}，${ev.start_time}–${ev.end_time}，准备和路上共 ${ev.prep_minutes + ev.travel_to_minutes + ev.travel_back_minutes} 分`)));
    }))));
  }
  return out;
}

async function addExams() {
  const ok = await confirmSheet('录入三门暂定考试', ['添加 3 个任务，截止时间标为暂定，复习时长和之前投入为未知。之后随时可以改。'], { confirmText: '录入' });
  if (!ok) return;
  act(async () => {
    for (const [title, date, time] of S.examPresets) {
      await api('POST', 'tasks', { title, deadline_date: date, deadline_time: time, deadline_tz: 'Australia/Sydney', deadline_tentative: true, historical_known: false, notes: '考试时间表暂定；复习工作量、考核权重与范围尚未分析。' });
    }
  }, '已录入');
}

// ---------- 设置 ----------
function viewSettings() {
  const s = S.settings;
  const out = [h('h1', { class: 'page-title' }, '设置')];

  const life = inp('life_reserve_minutes', { type: 'number', min: '0', step: '0.5', 'data-type': 'hours', value: toHours(s.life_reserve_minutes ?? TRIAL.life_reserve_minutes), 'aria-label': '吃饭洗漱等预留几小时' });
  const lifeEdit = h('div', { class: 'set-sub' }, life, h('span', {}, '小时'));
  lifeEdit.hidden = true;
  const lifeLink = h('button', { class: 'text-btn', type: 'button', onclick: () => { lifeEdit.hidden = !lifeEdit.hidden; lifeLink.textContent = lifeEdit.hidden ? '修改' : '收起'; } }, '修改');

  const form = h('form', { class: 'settings' },
    h('label', { class: 'set-row' }, h('span', {}, '每天睡'), h('span', { class: 'set-val' }, inp('sleep_minutes', { type: 'number', min: '3', max: '15', step: '0.25', 'data-type': 'hours', value: toHours(s.sleep_minutes ?? TRIAL.sleep_minutes), required: true }), ' 小时')),
    h('label', { class: 'set-row' }, h('span', {}, '几点起床'), h('span', { class: 'set-val' }, inp('wake_time', { type: 'time', value: s.wake_time || TRIAL.wake_time, required: true }))),
    h('div', { class: 'set-row' }, h('span', {}, '吃饭洗漱等', h('small', {}, `每天留 ${fmtMin(s.life_reserve_minutes ?? TRIAL.life_reserve_minutes)}，已自动设好`)), lifeLink),
    lifeEdit,
    h('div', { class: 'set-row' }, h('span', {}, '每天做任务最多', h('small', {}, dailyCapText(s))),
      h('button', { class: 'text-btn', type: 'button', onclick: dailyCapSheet }, '修改')),
    h('div', { class: 'actions' }, h('button', { class: 'btn primary', type: 'submit' }, '保存')));
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const d = readForm(form);
    act(() => api('PATCH', 'settings', { version: s.version, patch: { ...d, timezone: s.timezone, horizon_days: s.horizon_days }, reason: '用户修改设置' }), '已保存');
  });
  out.push(h('div', { class: 'card pad' }, form));

  out.push(h('h2', { class: 'section-title' }, '备份'));
  out.push(h('div', { class: 'card pad' },
    h('p', { class: 'hint', style: 'margin:0 0 12px' }, '每天自动备份一次。'),
    h('div', { class: 'actions', style: 'margin-top:0' },
      h('button', { class: 'btn', onclick: () => act(() => api('POST', 'backups', { label: 'manual' }), '已备份') }, '立即备份'),
      h('button', { class: 'btn', onclick: restoreSheet }, '从备份恢复'))));
  return out;
}

function dailyCapText(s) {
  const c = S.plan.dailyCap || {};
  if (s.daily_cap_mode === 'user') return `你设定的 ${fmtMin(s.daily_task_cap_minutes)}`;
  if (s.daily_cap_mode === 'none') return '不限制';
  if (c.source === 'codex') return `自动：${fmtMin(c.minutes)}（规划助手 建议）`;
  if (c.source === 'auto') return `自动：${fmtMin(c.minutes)}（按当前任务量算出）`;
  return '自动：还没有要安排的任务';
}

function autoTitle() {
  const c = S.plan.dailyCap || {};
  const m = c.ai ?? c.auto;
  return m != null ? `自动：${fmtMin(m)}` : '自动';
}
function autoDesc() {
  const c = S.plan.dailyCap || {}, s = S.settings;
  if (c.ai != null) return `规划助手 建议：${s.ai_daily_cap_basis || ''}${s.ai_daily_cap_at ? `（${localTime(s.ai_daily_cap_at)} 更新）` : ''}`;
  if (c.auto != null) return '按当前任务量和截止时间算出的每天最少需要时长，任务或估算一变就自动更新；规划助手 分析后会改用它的建议。';
  return '有任务和估算后会自动算出。';
}

// 每天做任务最多多久：交给 规划助手 建议，或自己设定，或不限制
function dailyCapSheet() {
  const s = S.settings;
  openSheet('每天做任务最多多久', (close) => {
    const save = async (patch, msg) => {
      if (await act(() => api('PATCH', 'settings', { version: s.version, patch, reason: '用户修改每日时长' }), msg)) close();
    };
    const hours = inp('daily_task_cap_minutes', { type: 'number', min: '0.5', max: '24', step: '0.5', 'data-type': 'hours',
      value: toHours(s.daily_task_cap_minutes ?? (S.plan.dailyCap || {}).minutes ?? 360), 'aria-label': '每天最多几小时' });
    const own = h('form', { class: 'inline-form' }, hours, h('span', { class: 'muted', style: 'align-self:center' }, '小时'),
      h('button', { class: 'btn primary small', type: 'submit' }, '用这个'));
    own.addEventListener('submit', (e) => { e.preventDefault(); const d = readForm(own); if (d.daily_task_cap_minutes) save({ daily_cap_mode: 'user', daily_task_cap_minutes: d.daily_task_cap_minutes }, '已保存'); });
    const choice = (mode, title, desc, extra) => h('div', { class: `cap-choice${s.daily_cap_mode === mode ? ' on' : ''}` },
      h('div', {}, h('strong', {}, title, s.daily_cap_mode === mode ? h('span', { class: 'tag' }, '当前') : null), h('span', {}, desc)), extra);
    return [
      choice('ai', autoTitle(),
        autoDesc(),
        s.daily_cap_mode !== 'ai' ? h('button', { class: 'btn small', onclick: () => save({ daily_cap_mode: 'ai' }, '已改为自动') }, '改为自动') : null),
      choice('user', '自己设定', '固定用你填的时长，不会自动变。', own),
      choice('none', '不限制', '只受睡眠、固定安排和吃饭洗漱时间限制。',
        s.daily_cap_mode !== 'none' ? h('button', { class: 'btn small', onclick: () => save({ daily_cap_mode: 'none' }, '已设为不限制') }, '不限制') : null),
    ];
  });
}

// 今天某项任务做多久：手动调整（规划助手 的调整也可以在这里改回）
function todayAdjustSheet(info) {
  const today = S.plan.today;
  const ov = S.planOverrides.find((o) => o.task_id === info.id && o.date === today);
  openSheet(`今天 ${info.title} 做多久`, (close) => {
    const f = h('form', { class: 'form' },
      field('今天做多久（小时）', inp('minutes', { type: 'number', min: '0', max: '24', step: '0.25', 'data-type': 'hours', required: true, value: toHours(info.todaySuggested ?? 0) })),
      h('div', { class: 'quick' }, [[-30, '−30分'], [30, '+30分'], [60, '+1小时']].map(([m, l]) => h('button', { type: 'button', class: 'btn small', onclick: (e) => {
        const el = e.target.form.elements.minutes; el.value = String(Math.max(0, Math.round(((Number(el.value) || 0) + m / 60) * 100) / 100));
      } }, l))),
      h('p', { class: 'hint' }, ov ? `现在是${ov.actor === 'codex' ? ' 规划助手 ' : '你'}调整过的时长${ov.reason ? `（${ov.reason}）` : ''}。少做的部分会自动分到之后几天。` : '少做的部分会自动分到之后几天，多做的会让之后几天轻松些。'),
      h('div', { class: 'actions' }, h('button', { class: 'btn primary', type: 'submit' }, '保存'),
        ov ? h('button', { class: 'btn', type: 'button', onclick: async () => {
          if (await act(() => api('DELETE', `plan-overrides/${ov.id}`, { version: ov.version, reason: '恢复自动安排' }), '已恢复自动安排')) close();
        } }, '恢复自动安排') : null));
    f.addEventListener('submit', async (e) => {
      e.preventDefault();
      const d = readForm(f);
      if (await act(() => api('POST', 'plan-overrides', { task_id: info.id, date: today, minutes: d.minutes, reason: '用户调整今天的时长' }), '已调整')) close();
    });
    return f;
  });
}

function restoreSheet() {
  openSheet('从备份恢复', (close) => S.backups.length
    ? h('ul', { class: 'rows' }, S.backups.map((b) => h('li', { class: 'row' },
      h('span', { class: 'row-main', style: 'cursor:default' }, h('span', { class: 'row-title' }, localTime(b.mtime)), h('span', { class: 'row-meta' }, b.name.includes('pre-restore') ? '恢复前自动保存的' : b.name.includes('auto') ? '自动备份' : '手动备份')),
      h('button', { class: 'text-btn', onclick: () => { close(); restore(b.name); } }, '恢复'))))
    : h('p', { class: 'empty' }, '还没有备份。'));
}

async function restore(name) {
  let info;
  try { info = await api('GET', `backups/${encodeURIComponent(name)}/info`); } catch (e) { toast(e.message, true); return; }
  const c = info.counts;
  const ok = await confirmSheet('从备份恢复', [
    `会用 ${name} 替换现在的全部数据。`,
    `备份里：任务 ${c.tasks}、记录 ${c.progress_logs}、习惯 ${c.habits}、固定安排 ${c.events}。`,
    `现在：任务 ${S.tasks.length}、记录 ${S.logs.length}、习惯 ${S.habits.length}、固定安排 ${S.events.length}。`,
    '恢复前会自动备份现在的数据（文件名含 pre-restore）。',
  ], { confirmText: '恢复', requireText: '恢复', danger: true });
  if (!ok) return;
  act(async () => {
    const r = await api('POST', 'restore', { name, confirm: '恢复' });
    toast(`已恢复，之前的数据备份为 ${r.safetyBackup}`);
  });
}

// ---------- 框架 ----------
const VIEWS = { '#today': viewToday, '#input': viewInput, '#settings': viewSettings };

function render() {
  if (!S) return;
  const hash = location.hash in VIEWS ? location.hash : '#today';
  for (const a of document.querySelectorAll('.nav a')) {
    if (a.getAttribute('href') === hash) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  }
  const open = [...document.querySelectorAll('main details[open] > summary')].map((s) => s.textContent);
  const main = document.getElementById('main');
  const scroll = window.scrollY;
  main.replaceChildren(...[].concat(VIEWS[hash]()).filter(Boolean), tzList());
  for (const s of main.querySelectorAll('details > summary')) if (open.includes(s.textContent)) s.parentElement.open = true;
  window.scrollTo(0, scroll);
  motion.after(main);
  moveNavPill();
}

let tzCache = null;
function tzList() {
  if (!tzCache) tzCache = typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : ['Australia/Sydney', 'Asia/Shanghai', 'UTC'];
  return h('datalist', { id: 'tz-list' }, tzCache.map((z) => h('option', { value: z })));
}

// 定期检查数据是否在别处（如 规划助手 命令行）被修改；只提示，不在编辑时强制刷新。
async function poll() {
  try {
    const d = await (await fetch('/api/health')).json();
    if (offline) { offline = false; banner(null); }
    if (lastRev !== null && d.dataRev !== lastRev) {
      if (document.visibilityState === 'visible' && (!location.hash || location.hash === '#today') && !document.querySelector('dialog[open]')) {
        await load();
        banner(null);
        return;
      }
      banner([h('span', {}, '数据在别处更新了（例如 规划助手）。'), h('button', { class: 'btn small', onclick: () => { banner(null); load(); } }, '载入最新')]);
    }
    if (S && new Date().toLocaleDateString('en-CA', { timeZone: S.settings.timezone }) !== S.plan.today) load();
  } catch {
    offline = true;
    banner('连不上本地服务：页面可能不是最新的，修改也存不了。请重新启动规划器。');
  }
}

window.addEventListener('hashchange', () => {
  motion.fresh = true;
  render();
  if (!reduceMotion()) document.getElementById('main').animate([{ opacity: 0, transform: 'translateY(8px)' }, { opacity: 1, transform: 'none' }], { duration: 260, easing: 'cubic-bezier(.22,1,.36,1)' });
  document.getElementById('main').focus({ preventScroll: true }); window.scrollTo(0, 0); });
load().catch((e) => { if (e.message !== 'offline') banner(`载入失败：${e.message}`); });
setInterval(poll, 20000);
window.addEventListener('resize', moveNavPill);
