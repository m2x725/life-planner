#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""生活规划 · 命令行助手（Python 3.8+，只用标准库，不联网，只读写计划文件夹）。

没有 Node 时用它。prepare / open / bundle / extract 和 planner.cjs 用法一样；
check 只做基本检查：每天怎么排、阶段哪天完成，要 Node 版才能算（网页打开后也会自己算）。

  python3 planner.py prepare [计划文件夹]
  python3 planner.py check   [data.js | 计划文件夹]
  python3 planner.py open    [规划.html | 计划文件夹]
  python3 planner.py bundle  <data.js | 规划.html> <输出.html>
  python3 planner.py extract <规划.html> [输出 data.js]

退出码：0 正常；1 数据有错误；2 用法或文件问题。
"""
import datetime
import json
import math
import os
import re
import sys
import webbrowser
from pathlib import Path

if sys.version_info < (3, 8):
    sys.stderr.write('需要 Python 3.8 或更高版本。\n')
    sys.exit(2)

for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding='utf-8', errors='replace')
    except Exception:
        pass

SKILL_DIR = Path(__file__).resolve().parent.parent
TEMPLATE = SKILL_DIR / 'assets' / 'planner.html'
FOLDER, PAGE, DATA, BACKUP = '我的规划', '规划.html', 'data.js', '备份'
SLOT_OPEN = '<script type="application/json" id="plan-data">'
SLOT_EMPTY = SLOT_OPEN + 'null</script>'
EMBED_RE = re.compile(r'<script type="application/json" id="plan-data">([\s\S]*?)</script>')
VERSION_RE = re.compile(r'<meta name="generator" content="life-planner ([^"]+)">')
HEAD_RE = re.compile(r'^window\.PLAN_DATA\s*=\s*')

TASK_STATUS = {'active', '进行中', 'doing', 'todo', 'paused', '暂停', 'done', '完成', '已完成'}
STAGE_STATUS = {'todo', '未开始', '待做', 'doing', '进行中', 'done', '完成', '已完成'}
CONFIDENCE = {'高': '高', '中': '中', '低': '低', 'high': '高', 'medium': '中', 'mid': '中', 'low': '低', '较高': '高', '一般': '中', '较低': '低'}
RANGE = {'高': (0.85, 1.25), '中': (0.7, 1.5), '低': (0.5, 2.0)}  # 和网页一致：把握 → 剩余工作量的范围倍数
DAY_RE = re.compile(r'^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$')
CLOCK_RE = re.compile(r'^(\d{1,2})[:：](\d{2})$')
DEADLINE_RE = re.compile(r'^(\d{4}[-/.]\d{1,2}[-/.]\d{1,2})(?:[ T](\d{1,2}[:：]\d{2})(?::\d{2})?)?$')
ISO_TZ_RE = re.compile(r'(Z|[+-]\d{2}:?\d{2})$')


class Stop(Exception):
    def __init__(self, message, code=2):
        super().__init__(message)
        self.code = code


def fail(message, code=2):
    raise Stop(message, code)


# ---------- 模板 ----------
def template():
    if not TEMPLATE.exists():
        fail('找不到网页模板 %s：skill 不完整，请重新安装。' % TEMPLATE)
    html = TEMPLATE.read_bytes().decode('utf-8')
    if html.count(SLOT_EMPTY) != 1:
        fail('网页模板被改动过（数据位置不对），请重新安装 skill。')
    return html


def version_of(html):
    m = VERSION_RE.search(html)
    return m.group(1) if m else None


# ---------- 读写 ----------
def read_text(file):
    try:
        buf = Path(file).read_bytes()
    except FileNotFoundError:
        fail('找不到文件：%s' % file)
    except OSError as e:
        fail('读不了 %s：%s' % (file, e))
    notes = []
    if buf[:2] == b'\xff\xfe':
        notes.append('文件是 UTF-16 编码（Windows PowerShell 的 >、Out-File 会这样写）。网页能读，但请改用 UTF-8 写入。')
        return buf[2:].decode('utf-16-le', errors='replace'), notes
    if buf[:2] == b'\xfe\xff':
        notes.append('文件是 UTF-16 编码。网页能读，但请改用 UTF-8 写入。')
        return buf[2:].decode('utf-16-be', errors='replace'), notes
    if buf[:3] == b'\xef\xbb\xbf':
        buf = buf[3:]
    try:
        return buf.decode('utf-8'), notes
    except UnicodeDecodeError:
        fail('%s 不是 UTF-8 编码（可能是 GBK / ANSI），网页里中文会变成乱码。请用 UTF-8 重新写入。' % Path(file).name, 1)


def _no_constant(name):
    raise ValueError('JSON 里不能出现 %s' % name)


def parse_json(body, file, full_text, offset):
    try:
        return json.loads(body, parse_constant=_no_constant)
    except json.JSONDecodeError as e:
        pos = offset + e.pos
        before = full_text[:pos]
        line = before.count('\n') + 1
        col = pos - (before.rfind('\n') + 1) + 1
        fail('%s 不是合格的 JSON（第 %d 行第 %d 列附近）：%s。常见原因：多了或少了逗号、引号不是英文双引号、写了注释。'
             % (Path(file).name, line, col, e.msg), 1)
    except ValueError as e:
        fail('%s 不是合格的 JSON：%s' % (Path(file).name, e), 1)


def load_data(file):
    """读 data.js / .json / 单文件网页，返回 (data, kind, notes)；网页里没有数据时 data 为 None。"""
    content, notes = read_text(file)
    t = content.strip()
    name = Path(file).name
    if re.search(r'\.html?$', str(file), re.I) or re.match(r'^<!doctype|^<html', t, re.I):
        m = EMBED_RE.search(content)
        if not m:
            fail('%s 不是生活规划的网页（找不到数据位置）。' % name, 1)
        body = m.group(1).strip()
        if body in ('', 'null'):
            return None, 'html', notes
        return parse_json(body, file, content, content.index(m.group(1))), 'html', notes
    head = HEAD_RE.match(t)
    if head:
        body = re.sub(r';\s*$', '', t[head.end():])
        return parse_json(body, file, content, content.index(t) + head.end()), 'js', notes
    if t.startswith('{'):
        if str(file).lower().endswith('.js'):
            fail('%s 要以「window.PLAN_DATA = 」开头、以「;」结尾，网页才读得到。' % name, 1)
        return parse_json(t, file, content, content.index(t)), 'json', notes
    fail('%s 的开头应该是「window.PLAN_DATA = {」。' % name, 1)


def data_js(data):
    return 'window.PLAN_DATA = ' + json.dumps(data, ensure_ascii=False, indent=2) + ';\n'


def write_atomic(file, content):
    file = Path(file)
    tmp = file.with_name(file.name + '.tmp-%d' % os.getpid())
    tmp.write_bytes(content.encode('utf-8') if isinstance(content, str) else content)
    os.replace(str(tmp), str(file))


# ---------- 计划文件夹 ----------
def default_folder():
    here = Path(FOLDER).resolve()
    return here if here.is_dir() else Path.home() / FOLDER


def resolve_data_file(arg):
    p = Path(arg).resolve() if arg else default_folder()
    return p / DATA if p.is_dir() else p


def stamp():
    return datetime.datetime.now().strftime('%Y%m%d-%H%M%S')


def backup_to(folder, prefix, ext, content):
    folder = Path(folder)
    folder.mkdir(parents=True, exist_ok=True)
    base = '%s-%s' % (prefix, stamp())
    name, i = base + ext, 2
    while (folder / name).exists():
        name, i = '%s-%d%s' % (base, i, ext), i + 1
    (folder / name).write_bytes(content.encode('utf-8') if isinstance(content, str) else content)
    return name


def latest_backup(folder, prefix, ext):
    folder = Path(folder)
    if not folder.is_dir():
        return None
    names = sorted(n.name for n in folder.iterdir() if n.name.startswith(prefix + '-') and n.name.endswith(ext))
    return folder / names[-1] if names else None


def updated_ts(data):
    try:
        s = data.get('updated_at') if isinstance(data, dict) else None
        if not isinstance(s, str):
            return float('-inf')
        return datetime.datetime.fromisoformat(s.replace('Z', '+00:00')).timestamp()
    except Exception:
        return float('-inf')


def local_tz_name():
    tz = os.environ.get('TZ')
    if tz and '/' in tz:
        return tz.lstrip(':')
    try:
        link = os.path.realpath('/etc/localtime')
        if 'zoneinfo/' in link:
            return link.split('zoneinfo/', 1)[1]
    except Exception:
        pass
    return None


WDN = ['一', '二', '三', '四', '五', '六', '日']


def now_line():
    now = datetime.datetime.now().astimezone()
    off = now.strftime('%z')
    off = 'UTC%s:%s' % (off[:3], off[3:]) if off else 'UTC'
    name = local_tz_name()
    zone = '%s（%s）' % (name, off) if name else '%s（时区名称未知：data.js 里的 timezone 不确定就不写，网页按用户电脑的时区算）' % off
    return '本机现在：%s 周%s，时区 %s' % (now.strftime('%Y-%m-%d %H:%M'), WDN[now.weekday()], zone)


# ---------- 基本检查（完整计算在 Node 版和网页里） ----------
def is_num(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool)


def text(v):
    return v.strip() if isinstance(v, str) else (str(v) if is_num(v) else '')


def valid_day(v):
    m = DAY_RE.match(text(v))
    if not m:
        return False
    try:
        datetime.date(int(m.group(1)), int(m.group(2)), int(m.group(3)))
        return True
    except ValueError:
        return False


def valid_clock(v):
    m = CLOCK_RE.match(text(v))
    return bool(m) and (int(m.group(1)) <= 23 and int(m.group(2)) <= 59 or (int(m.group(1)) == 24 and m.group(2) == '00'))


def valid_deadline(v):
    if v in (None, ''):
        return True
    s = text(v)
    if ISO_TZ_RE.search(s):
        try:
            datetime.datetime.fromisoformat(s.replace('Z', '+00:00'))
            return True
        except ValueError:
            pass
    m = DEADLINE_RE.match(s)
    return bool(m) and valid_day(m.group(1)) and (m.group(2) is None or valid_clock(m.group(2)))


def round_half(x):
    return math.floor(x * 2 + 0.5) / 2


def remaining_hours(t):
    """和网页同样的规则：剩余 = 各未完成阶段 hours − 已折算；没指明阶段的折算按顺序填进未完成阶段。"""
    if str(t.get('status') or '').lower() in ('done', '完成', '已完成'):
        return 0.0
    stages = []
    for j, st in enumerate(t.get('stages') or []):
        if not isinstance(st, dict):
            continue
        h = st.get('hours')
        stages.append({
            'id': text(st.get('id')) or 's%d' % (j + 1), 'title': text(st.get('title')),
            'hours': h if is_num(h) and 0 <= h <= 2000 else None,
            'done': str(st.get('status') or '').lower() in ('done', '完成', '已完成'), 'credited': 0.0,
        })
    if not stages:
        return None
    loose, seen = 0.0, set()
    for p in t.get('progress') or []:
        if not isinstance(p, dict) or not (is_num(p.get('hours')) and p['hours'] > 0):
            continue
        pid = text(p.get('id'))
        if pid and pid in seen:
            continue
        seen.add(pid)
        key = text(p.get('stage'))
        st = next((x for x in stages if x['id'] == key), None) or next((x for x in stages if key and x['title'] == key), None)
        if st:
            st['credited'] += p['hours']
        else:
            loose += p['hours']
    for st in stages:
        if st['done'] or st['hours'] is None or loose <= 0:
            continue
        take = min(loose, max(0.0, st['hours'] - st['credited']))
        st['credited'] += take
        loose -= take
    if any(not st['done'] and st['hours'] is None for st in stages):
        return None
    return sum(0.0 if st['done'] else max(0.0, st['hours'] - st['credited']) for st in stages)


def fmt_h(x):
    return ('%.1f' % x).rstrip('0').rstrip('.')


def basic_check(raw):
    errors, warnings = [], []
    if not isinstance(raw, dict):
        return ['数据应该是一个对象：{ "format": "life-planner/1", "tasks": [...] }'], warnings
    fmt = raw.get('format')
    if fmt is None:
        warnings.append('缺少 "format": "life-planner/1"')
    elif not isinstance(fmt, str) or not fmt.startswith('life-planner/'):
        errors.append('format：应为 "life-planner/1"')
    if updated_ts(raw) == float('-inf'):
        warnings.append('updated_at：缺少或格式不对，应为带时区的时间，如 2026-12-16T21:30:00+08:00')
    tz = raw.get('timezone')
    if tz not in (None, '') and not (isinstance(tz, str) and re.match(r'^[A-Za-z_]+(/[A-Za-z0-9_+\-]+)*$', tz)):
        errors.append('timezone："%s" 不是有效时区名（例如 Asia/Shanghai）' % tz)
    settings = raw.get('settings', {})
    if settings is not None and not isinstance(settings, dict):
        errors.append('settings：应为对象')
        settings = {}
    for key, lo, hi in (('sleep_hours', 3, 14), ('life_hours', 0, 12), ('daily_max_hours', 0.5, 24)):
        v = (settings or {}).get(key)
        if v not in (None, '') and not (is_num(v) and lo <= v <= hi):
            errors.append('settings.%s：应为 %s–%s 之间的数字' % (key, lo, hi))
    wake = (settings or {}).get('wake_time')
    if wake not in (None, '') and not valid_clock(wake):
        errors.append('settings.wake_time：应为 HH:MM')
    free = (settings or {}).get('free_time')
    if free is not None:
        if not isinstance(free, list):
            errors.append('settings.free_time：应为数组')
        else:
            for i, w in enumerate(free):
                if not isinstance(w, dict) or not valid_clock(w.get('start')) or not valid_clock(w.get('end')) or w.get('start') == w.get('end'):
                    errors.append('settings.free_time[%d]：start / end 应为 HH:MM，且不能相同' % i)

    tasks = raw.get('tasks', [])
    if not isinstance(tasks, list):
        errors.append('tasks：应为数组')
        tasks = []
    ids, progress_ids = set(), set()
    today = datetime.date.today().isoformat()
    for i, t in enumerate(tasks):
        if not isinstance(t, dict):
            errors.append('tasks[%d]：应为对象' % i)
            continue
        tid = text(t.get('id')) or 'task-%d' % (i + 1)
        if tid in ids:
            errors.append('tasks[%d]：id "%s" 重复' % (i, tid))
        ids.add(tid)
        title = text(t.get('title'))
        where = '任务「%s」' % (title or tid)
        if not title:
            errors.append('tasks[%d]：缺少 title（任务名称）' % i)
        status = t.get('status')
        if status not in (None, '') and str(status).lower() not in TASK_STATUS:
            errors.append('%s：status "%s" 不认识，应为 active / paused / done' % (where, status))
        active = status in (None, '') or str(status).lower() in ('active', '进行中', 'doing', 'todo')
        if not valid_deadline(t.get('deadline')):
            errors.append('%s：deadline "%s" 格式不对，应为 "YYYY-MM-DD" 或 "YYYY-MM-DD HH:MM"' % (where, t.get('deadline')))
        elif active and t.get('deadline') in (None, ''):
            warnings.append('%s：没有 deadline，网页不会给它排每天的时间' % where)
        conf = t.get('confidence')
        if conf in (None, ''):
            if active:
                warnings.append('%s：缺少 confidence（高 / 中 / 低），先按“中”' % where)
        elif text(conf).lower() not in CONFIDENCE and text(conf) not in CONFIDENCE:
            warnings.append('%s：confidence "%s" 不认识，先按“中”' % (where, conf))
        if active and not text(t.get('basis')):
            warnings.append('%s：缺少 basis（估算依据）' % where)
        if 'remaining_hours' in t:
            warnings.append('%s：remaining_hours 不用写，剩余由各阶段 hours 减去已折算自动算出' % where)
        stages = t.get('stages', [])
        if not isinstance(stages, list):
            errors.append('%s：stages 应为数组' % where)
            stages = []
        if not stages and active:
            errors.append('%s：没有 stages（阶段）：至少要有一个带 hours 的阶段' % where)
        for j, st in enumerate(stages):
            if not isinstance(st, dict):
                errors.append('%s 的 stages[%d]：应为对象' % (where, j))
                continue
            h = st.get('hours')
            if not (is_num(h) and 0 <= h <= 2000):
                errors.append('%s 的 stages[%d]：hours 应为 0–2000 的数字（标准工作量，小时）' % (where, j))
            s = st.get('status')
            if s not in (None, '') and str(s).lower() not in STAGE_STATUS:
                errors.append('%s 的 stages[%d]：status "%s" 不认识，应为 todo / doing / done' % (where, j, s))
        progress = t.get('progress', [])
        if not isinstance(progress, list):
            errors.append('%s：progress 应为数组' % where)
            progress = []
        for j, p in enumerate(progress):
            pw = '%s 的 progress[%d]' % (where, j)
            if not isinstance(p, dict):
                errors.append('%s：应为对象' % pw)
                continue
            h = p.get('hours')
            if not (is_num(h) and 0 < h <= 2000):
                errors.append('%s：hours 应为大于 0 的数字（折算的标准工作量，不是实际用时）' % pw)
            d = p.get('date')
            if d not in (None, '') and not valid_day(d):
                errors.append('%s：date "%s" 格式不对，应为 "YYYY-MM-DD"；不知道哪天就写 null' % (pw, d))
            elif d not in (None, '') and text(d) > today:
                warnings.append('%s：日期 %s 晚于今天，请核对' % (pw, d))
            pid = text(p.get('id'))
            if not pid:
                warnings.append('%s：缺少 id；以后核对重复时会更难' % pw)
            elif pid in progress_ids:
                errors.append('%s：id "%s" 和前面的记录重复' % (pw, pid))
            progress_ids.add(pid)
    for key in ('fixed', 'off_days', 'habits', 'pins', 'questions', 'assumptions'):
        v = raw.get(key)
        if v is not None and not isinstance(v, list):
            errors.append('%s：应为数组' % key)
    for i, f in enumerate(raw.get('fixed') or []):
        if not isinstance(f, dict):
            errors.append('fixed[%d]：应为对象' % i)
            continue
        if not (valid_clock(f.get('start')) and valid_clock(f.get('end'))):
            errors.append('fixed[%d]：start 和 end 应为 HH:MM' % i)
        if not (f.get('date') or f.get('weekdays') or f.get('daily')):
            errors.append('fixed[%d]：要写 date（某一天）、weekdays（每周几）或 "daily": true' % i)
    for i, o in enumerate(raw.get('off_days') or []):
        if not isinstance(o, dict) or not valid_day(o.get('date')):
            errors.append('off_days[%d]：要有 "date": "YYYY-MM-DD"' % i)
    for i, h in enumerate(raw.get('habits') or []):
        if not isinstance(h, dict) or not text(h.get('title')) or not (is_num(h.get('minutes')) and 1 <= h.get('minutes') <= 600):
            errors.append('habits[%d]：要有 title 和 1–600 之间的 minutes' % i)
    questions = raw.get('questions') or []
    if isinstance(questions, list) and len(questions) > 5:
        warnings.append('questions：一次最多问 5 个，现在有 %d 个' % len(questions))
    return errors, warnings


# ---------- 命令 ----------
def page_notes(data_file):
    notes = []
    page = Path(data_file).parent / PAGE
    if not page.exists():
        notes.append('同一文件夹里还没有 %s：运行 prepare 放一份（或把 skill 的 assets/planner.html 复制过去，改名为 %s）。' % (PAGE, PAGE))
        return notes
    html = page.read_bytes().decode('utf-8', errors='replace')
    v, tv = version_of(html), version_of(template())
    if v != tv:
        notes.append('%s 的版本（%s）和 skill 自带的（%s）不同：运行 prepare 更新。' % (PAGE, v or '旧版', tv))
    m = EMBED_RE.search(html)
    if m and m.group(1).strip() != 'null':
        notes.append('%s 里也内嵌了一份数据，网页会显示更新时间较新的那份；运行 prepare 可以合并成只用 data.js。' % PAGE)
    return notes


def run_check(file):
    data, kind, notes = load_data(file)
    if data is None:
        fail('%s 里没有内嵌数据（数据可能在同文件夹的 %s 里）。' % (Path(file).name, DATA), 1)
    errors, warnings = basic_check(data)
    in_skill = str(Path(file).resolve()).startswith(str(SKILL_DIR) + os.sep)
    if kind == 'js' and not in_skill:
        notes = notes + page_notes(file)
    lines = ['✗ 有 %d 处错误，必须改正：' % len(errors) if errors else '✓ 基本检查通过']
    lines += ['  - ' + e for e in errors]
    if warnings:
        lines.append('提醒 %d 条（建议处理）：' % len(warnings))
        lines += ['  - ' + w for w in warnings]
    tasks = [t for t in (data.get('tasks') or []) if isinstance(t, dict)] if isinstance(data, dict) else []
    if tasks:
        lines.append('')
        lines.append('任务：')
        for t in tasks:
            left = remaining_hours(t)
            conf = CONFIDENCE.get(text(t.get('confidence')).lower()) or CONFIDENCE.get(text(t.get('confidence'))) or '中'
            lo, hi = RANGE[conf]
            done = sum(p['hours'] for p in (t.get('progress') or []) if isinstance(p, dict) and is_num(p.get('hours')) and p['hours'] > 0)
            need = '未知' if left is None else '%s 小时（约 %s–%s 小时，把握：%s）' % (fmt_h(left), fmt_h(round_half(left * lo)), fmt_h(round_half(left * hi)), conf)
            lines.append('- %s：还需 %s；累计折算 %s 小时；截止 %s' % (
                text(t.get('title')) or text(t.get('id')), need, fmt_h(done), text(t.get('deadline')) or '未定'))
    lines.append('')
    lines.append('（Python 版只做基本检查。每天做多少、阶段哪天完成：用 Node 版 check 算，或打开网页看。）')
    return lines, notes, not errors


def cmd_check(args):
    file = resolve_data_file(args[0] if args else None)
    if not file.exists():
        fail('还没有 %s。新计划先运行 prepare，再用写文件工具写 %s。' % (file, DATA))
    lines, notes, ok = run_check(file)
    print('检查：%s' % file)
    print('\n'.join(lines))
    for n in notes:
        print('注意：' + n)
    return 0 if ok else 1


def cmd_prepare(args):
    folder = Path(args[0]).resolve() if args else default_folder()
    folder.mkdir(parents=True, exist_ok=True)
    page_file, data_file, backup_dir = folder / PAGE, folder / DATA, folder / BACKUP
    tpl = template()
    out = ['计划文件夹：%s' % folder]
    page_state, rescued = '已放好', False
    if page_file.exists():
        old = page_file.read_bytes().decode('utf-8', errors='replace')
        if old == tpl:
            page_state = '已是最新'
        else:
            m = EMBED_RE.search(old)
            body = m.group(1).strip() if m else None
            embedded = body if body and body != 'null' else None
            if not m or embedded:
                out.append('旧网页已备份：%s/%s' % (BACKUP, backup_to(backup_dir, '规划', '.html', old)))
            if embedded:
                data = parse_json(embedded, page_file, old, old.index(body))
                current = None
                if data_file.exists():
                    try:
                        current = load_data(data_file)[0]
                    except Stop:
                        current = None
                if not data_file.exists() or updated_ts(data) > updated_ts(current):
                    if data_file.exists():
                        out.append('data.js 已备份：%s/%s' % (BACKUP, backup_to(backup_dir, 'data', '.js', data_file.read_bytes())))
                    write_atomic(data_file, data_js(data))
                    rescued = True
                    out.append('旧网页里内嵌的数据比 data.js 新，已取出写进 %s。' % DATA)
            ov, nv = version_of(old), version_of(tpl)
            page_state = '已换成不带数据的网页，数据统一放在 data.js' if embedded and ov == nv else '已更新（%s → %s）' % (ov or '旧版', nv)
    if page_state != '已是最新':
        write_atomic(page_file, tpl)
    if data_file.exists() and not rescued:
        cur = data_file.read_bytes()
        last = latest_backup(backup_dir, 'data', '.js')
        if last and last.read_bytes() == cur:
            out.append('data.js 和最近的备份 %s/%s 相同，不重复备份。' % (BACKUP, last.name))
        else:
            out.append('data.js 已备份：%s/%s' % (BACKUP, backup_to(backup_dir, 'data', '.js', cur)))
    out.append('网页：%s（%s）' % (page_file, page_state))
    out.append('数据：%s' % data_file if data_file.exists() else '数据：还没有 %s（新计划）。第 3 步用你的写文件工具写到 %s' % (DATA, data_file))
    out.append(now_line())
    print('\n'.join(out))
    if data_file.exists():
        print('\n—— 现有计划 ——')
        try:
            lines, notes, _ = run_check(data_file)
            print('\n'.join(lines))
            for n in notes:
                print('注意：' + n)
        except Stop as e:
            print('现有 data.js 读不了：%s' % e)
    return 0


def cmd_open(args):
    target = Path(args[0]).resolve() if args else default_folder()
    if target.is_dir():
        target = target / PAGE
    if not target.exists():
        fail('找不到 %s：先运行 prepare。' % target)
    try:
        ok = webbrowser.open(target.resolve().as_uri())
    except Exception:
        ok = False
    if ok:
        print('已用默认浏览器打开：%s' % target)
    else:
        print('没能自动打开（可能没有图形界面）。请告诉用户双击打开：%s' % target)
    return 0


def embed(tpl, data):
    body = json.dumps(data, ensure_ascii=False, separators=(',', ':'), allow_nan=False)
    for a, b in (('<', '\\u003c'), ('>', '\\u003e'), ('&', '\\u0026'), (' ', '\\u2028'), (' ', '\\u2029')):
        body = body.replace(a, b)
    return tpl.replace(SLOT_EMPTY, SLOT_OPEN + body + '</script>', 1)


def cmd_bundle(args):
    if len(args) < 2:
        fail('用法：python3 planner.py bundle <data.js | %s> <输出.html>' % PAGE)
    data, _, _ = load_data(Path(args[0]).resolve())
    if data is None:
        fail('%s 里没有数据。' % args[0], 1)
    errors, _ = basic_check(data)
    html = embed(template(), data)
    dest = Path(args[1]).resolve()
    dest.parent.mkdir(parents=True, exist_ok=True)
    write_atomic(dest, html)
    n = len(data.get('tasks') or []) if isinstance(data, dict) else 0
    print('已生成单文件网页：%s（%d KB，%d 个任务）' % (dest, round(len(html.encode('utf-8')) / 1024), n))
    print('用户下载后双击就能打开；下次更新时请用户把这个文件发回来，用 extract 取出数据。')
    if errors:
        print('✗ 数据有 %d 处错误（网页会显示出来），请改正后重新生成：' % len(errors))
        for e in errors:
            print('  - ' + e)
        return 1
    return 0


def cmd_extract(args):
    if not args:
        fail('用法：python3 planner.py extract <%s> [输出 data.js]' % PAGE)
    data, kind, _ = load_data(Path(args[0]).resolve())
    if kind != 'html':
        fail('extract 只用于网页文件（.html）。')
    if data is None:
        fail('这个网页里没有内嵌数据（数据可能在同文件夹的 %s 里）。' % DATA, 1)
    out = args[1] if len(args) > 1 else None
    content = json.dumps(data, ensure_ascii=False, indent=2) + '\n' if out and out.lower().endswith('.json') else data_js(data)
    if not out:
        sys.stdout.write(content)
        return 0
    dest = Path(out).resolve()
    if dest.exists():
        name = backup_to(dest.parent / BACKUP, dest.stem, dest.suffix, dest.read_bytes())
        print('原来的 %s 已备份：%s/%s' % (dest.name, BACKUP, name))
    dest.parent.mkdir(parents=True, exist_ok=True)
    write_atomic(dest, content)
    print('已取出到：%s' % dest)
    return 0


def main(argv):
    if not argv or argv[0] in ('help', '--help', '-h'):
        print(__doc__.strip())
        return 0
    cmd, args = argv[0], argv[1:]
    if cmd in ('version', '--version'):
        print(version_of(template()))
        return 0
    if any(a.startswith('--') for a in args):
        fail('Python 版不支持 %s 这类选项（--now、--tz、--json 只有 Node 版有）。' % next(a for a in args if a.startswith('--')))
    commands = {'prepare': cmd_prepare, 'check': cmd_check, 'open': cmd_open, 'bundle': cmd_bundle, 'extract': cmd_extract}
    if cmd not in commands:
        fail('不认识的命令「%s」。可用：prepare、check、open、bundle、extract。' % cmd)
    return commands[cmd](args)


if __name__ == '__main__':
    try:
        sys.exit(main(sys.argv[1:]))
    except Stop as e:
        sys.stderr.write('✗ %s\n' % e)
        sys.exit(e.code)
