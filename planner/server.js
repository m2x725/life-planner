'use strict';
// 本机服务：只监听 127.0.0.1，提供网页与 JSON 接口。数据库见 src/db.js。

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { openDb, createBackup, listBackups, restoreBackup, backupInfo, dbPath } = require('./src/db');
const store = require('./src/store');
const service = require('./src/service');

const HOST = '127.0.0.1';
const PORT = Number(process.env.PLANNER_PORT || 4823);
const PUBLIC = path.join(__dirname, 'public');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };

const ROUTE_ENTITY = {
  tasks: 'task', logs: 'progress_log', habits: 'habit', 'habit-logs': 'habit_log', events: 'event',
  'day-overrides': 'day_override', 'plan-overrides': 'plan_override',
};
const UPSERT_KEYS = { habit_log: ['habit_id', 'date'], day_override: ['date'], plan_override: ['task_id', 'date'] };

function createServer(db, { port = PORT } = {}) {
  const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);

  function send(res, status, body, headers = {}) {
    const data = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers });
    res.end(data);
  }

  async function readJson(req) {
    if (!/application\/json/.test(req.headers['content-type'] || '')) throw new store.AppError(415, 'json_required', '请求需为 application/json');
    let size = 0; const chunks = [];
    for await (const c of req) { size += c.length; if (size > 1e6) throw new store.AppError(413, 'too_large', '请求过大'); chunks.push(c); }
    try { return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}; } catch { throw new store.AppError(400, 'bad_json', 'JSON 格式错误'); }
  }

  function actorOf(req) {
    const a = req.headers['x-planner-actor'] || 'user';
    if (!['user', 'codex'].includes(a)) throw new store.AppError(400, 'bad_actor', 'X-Planner-Actor 只能为 user 或 codex');
    return a;
  }

  async function api(req, res, url) {
    const parts = url.pathname.split('/').filter(Boolean).slice(1).map(decodeURIComponent);
    const m = req.method;
    const actor = actorOf(req);
    const persist = url.searchParams.get('persist') !== '0';

    if (m === 'GET' && parts[0] === 'health') return send(res, 200, { ok: true, db: dbPath(), dataRev: store.dataRev(db) });
    if (m === 'GET' && parts[0] === 'state') return send(res, 200, service.getState(db, Date.now(), { persist }));
    if (m === 'GET' && parts[0] === 'plan') return send(res, 200, service.getPlan(db, Date.now(), { persist }));
    if (m === 'GET' && parts[0] === 'export') {
      const s = service.getState(db, Date.now(), { persist: false });
      return send(res, 200, JSON.stringify(s, null, 2), { 'Content-Disposition': `attachment; filename="planner-export-${s.plan.today || 'data'}.json"` });
    }
    if (m === 'GET' && parts[0] === 'backups' && parts.length === 1) return send(res, 200, listBackups());
    if (m === 'GET' && parts[0] === 'backups' && parts[2] === 'info') return send(res, 200, backupInfo(parts[1]));

    if (m === 'GET') throw new store.AppError(404, 'not_found', '接口不存在');
    const body = await readJson(req);

    if (m === 'PATCH' && parts[0] === 'settings') {
      // Codex 只能写每日时长建议（ai_daily_cap_*），其余设置由 store 拒绝
      return send(res, 200, store.update(db, actor, 'settings', 1, body.version, body.patch || {}, body.reason));
    }
    if (m === 'POST' && parts[0] === 'replan-today') return send(res, 200, service.replanToday(db, Date.now(), actor, body.reason));
    if (m === 'POST' && parts[0] === 'changes' && parts[2] === 'revert') {
      if (actor !== 'user') throw new store.AppError(403, 'forbidden', '只有用户可以撤销变更');
      return send(res, 200, store.revertChange(db, Number(parts[1]), 'user'));
    }
    if (m === 'POST' && parts[0] === 'notices' && parts[2] === 'dismiss') { store.dismissNotice(db, parts[1]); return send(res, 200, { ok: true }); }
    if (m === 'POST' && parts[0] === 'backups') return send(res, 200, createBackup(db, body.label || 'manual'));
    if (m === 'POST' && parts[0] === 'restore') {
      if (actor !== 'user') throw new store.AppError(403, 'forbidden', '只有用户可以恢复备份');
      if (body.confirm !== '恢复') throw new store.AppError(400, 'confirm_required', '恢复会替换当前全部数据，请输入“恢复”确认');
      return send(res, 200, restoreBackup(db, body.name));
    }
    if (m === 'POST' && parts[0] === 'runs' && parts.length === 1) return send(res, 200, { id: store.startRun(db, body.kind || 'manual') });
    if (m === 'POST' && parts[0] === 'runs' && parts[2] === 'finish') return send(res, 200, store.finishRun(db, parts[1], body.status, body.summary));

    const entity = ROUTE_ENTITY[parts[0]];
    if (!entity) throw new store.AppError(404, 'not_found', '接口不存在');
    if (m === 'POST' && parts.length === 1) {
      const { reason, ...data } = body;
      const r = UPSERT_KEYS[entity] ? store.upsertByKey(db, actor, entity, UPSERT_KEYS[entity], data, reason) : store.create(db, actor, entity, data, reason);
      return send(res, 200, r);
    }
    if (m === 'PATCH' && parts.length === 2) return send(res, 200, store.update(db, actor, entity, parts[1], body.version, body.patch || {}, body.reason));
    if (m === 'DELETE' && parts.length === 2) return send(res, 200, store.remove(db, actor, entity, parts[1], body.version, body.reason));
    throw new store.AppError(404, 'not_found', '接口不存在');
  }

  function serveStatic(req, res, url) {
    let rel = url.pathname === '/' ? '/index.html' : url.pathname;
    const file = path.normalize(path.join(PUBLIC, rel));
    if (!file.startsWith(PUBLIC + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return send(res, 404, { error: '未找到' });
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache',
      'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'",
      'X-Content-Type-Options': 'nosniff',
    });
    fs.createReadStream(file).pipe(res);
  }

  return http.createServer(async (req, res) => {
    try {
      // 防止 DNS 重绑定与其他网站跨站写入：只接受本机 Host，写请求的 Origin 必须是本服务。
      if (!allowedHosts.has(req.headers.host)) return send(res, 403, { error: 'Host 不被允许' });
      const origin = req.headers.origin;
      if (req.method !== 'GET' && origin && !allowedHosts.has(origin.replace(/^https?:\/\//, ''))) return send(res, 403, { error: '跨站请求被拒绝' });
      const url = new URL(req.url, `http://${req.headers.host}`);
      if (url.pathname.startsWith('/api/')) return await api(req, res, url);
      if (req.method !== 'GET') return send(res, 405, { error: '不支持的方法' });
      return serveStatic(req, res, url);
    } catch (e) {
      if (e instanceof store.AppError) return send(res, e.status, { error: e.message, code: e.code, ...e.extra });
      console.error(e);
      return send(res, 500, { error: `服务器错误：${e.message}` });
    }
  });
}

function autoBackup(db) {
  const d = new Date();
  const today = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  if (!listBackups().some((b) => b.name.startsWith(`planner-${today}`) && b.name.includes('auto'))) {
    const b = createBackup(db, 'auto');
    console.log(`已自动备份：${b.name}`);
  }
}

if (require.main === module) {
  const db = openDb();
  autoBackup(db);
  setInterval(() => { try { autoBackup(db); } catch (e) { console.error('自动备份失败', e); } }, 3600 * 1000).unref();
  const server = createServer(db);
  server.on('error', (e) => {
    if (e.code === 'EADDRINUSE') console.error(`端口 ${PORT} 已被占用：请检查该服务的数据目录或改用其他 PLANNER_PORT`);
    else console.error(e);
    process.exit(1);
  });
  server.listen(PORT, HOST, () => {
    console.log(`生活规划器已启动：http://127.0.0.1:${PORT}`);
    console.log(`数据库：${dbPath()}`);
    console.log('仅本机可访问。关闭此窗口或按 Ctrl+C 停止服务。');
  });
}

module.exports = { createServer };
