/* ============================================================
 * WorkBuddy 体验版服务器（Node.js + 内置 SQLite）
 * 直接复用 dashboard/worker.js 的业务逻辑，用 SQLite 模拟 Cloudflare D1，
 * 无需 npm 依赖、无需 Cloudflare、无需 GitHub。
 * 启动：PORT=3000 node server.mjs   （监听 0.0.0.0）
 * ============================================================ */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import worker from './dashboard/worker.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/* ---------- 1. 初始化 SQLite（D1 的本地替身） ---------- */
const DATA_DIR = path.join(HERE, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new DatabaseSync(path.join(DATA_DIR, 'recruit.db'));
db.exec('PRAGMA journal_mode=WAL;');
db.exec(fs.readFileSync(path.join(HERE, 'dashboard', 'init.sql'), 'utf8'));

/* ---------- 2. D1 兼容层：prepare().bind().all()/.run()/.batch() ---------- */
function makeD1(database) {
  return {
    prepare(sql) {
      const stmt = database.prepare(sql);
      const obj = {
        _args: [],
        bind(...args) { obj._args = args; return obj; },
        async all(...args) {
          const a = args.length ? args : obj._args;
          const rows = stmt.all(...a);
          return { results: rows.map(r => ({ ...r })), success: true };
        },
        async run(...args) {
          const a = args.length ? args : obj._args;
          const info = stmt.run(...a);
          return { success: true, changes: Number(info.changes), lastInsertRowId: info.lastInsertRowId };
        },
        async first(...args) {
          const a = args.length ? args : obj._args;
          const row = stmt.get(...a);
          return row ? { ...row } : null;
        },
        _stmt: stmt
      };
      return obj;
    },
    async batch(statements) {
      const out = [];
      database.exec('BEGIN');
      try {
        for (const s of statements) {
          const info = s._stmt.run(...s._args);
          out.push({ success: true, changes: Number(info.changes) });
        }
        database.exec('COMMIT');
      } catch (e) {
        database.exec('ROLLBACK');
        throw e;
      }
      return out;
    }
  };
}

const env = { DB: makeD1(db) };

/* ---------- 3. Node http <-> Web Request/Response 桥接 ---------- */
function toWebRequest(req) {
  const host = req.headers.host || 'localhost';
  const url = `http://${host}${req.url}`;
  const headers = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined) continue;
    headers[k] = Array.isArray(v) ? v.join(', ') : String(v);
  }
  const init = { method: req.method, headers };
  if (!['GET', 'HEAD'].includes(req.method)) {
    init.body = req; // Node 可读流，交给 undici Request
    init.duplex = 'half';
  }
  return new Request(url, init);
}

const server = http.createServer(async (req, res) => {
  try {
    const webReq = toWebRequest(req);
    const webRes = await worker.fetch(webReq, env);
    res.statusCode = webRes.status;
    webRes.headers.forEach((v, k) => {
      if (k.toLowerCase() === 'set-cookie') return;
      res.setHeader(k, v);
    });
    const cookies = typeof webRes.headers.getSetCookie === 'function' ? webRes.headers.getSetCookie() : [];
    if (cookies.length) res.setHeader('Set-Cookie', cookies);
    const buf = Buffer.from(await webRes.arrayBuffer());
    res.end(buf);
  } catch (err) {
    console.error('server error:', err);
    res.statusCode = 500;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end('server error: ' + (err?.message || String(err)));
  }
});

const PORT = Number(process.env.PORT || 3000);
server.listen(PORT, '0.0.0.0', () => {
  console.log(`WorkBuddy 招募体验版已启动: http://0.0.0.0:${PORT}`);
});
