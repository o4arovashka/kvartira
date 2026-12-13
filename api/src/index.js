'use strict';
/* API 3D-планировщика квартир — Yandex Cloud Function (nodejs18).
   Один POST-эндпоинт, тело — JSON {action, ...}. Content-Type text/plain (без CORS-preflight).

   Проект («раздел») = название + PIN. id — хеш нормализованного названия, поэтому
   названия уникальны без учёта регистра и лишних пробелов. PIN хранится как scrypt-хеш,
   доступ даёт токен HMAC(APP_SECRET, id:pinHash) — смена PIN отзывает все токены.
   Перебор PIN: после 5 ошибок — блокировка с удвоением (1 мин … 1 ч).
   Версии: каждое сохранение увеличивает version; save с устаревшей base → 409 conflict. */

const crypto = require('crypto');
const { memoryStore, ydbStore } = require('./store');

const SECRET = process.env.APP_SECRET || 'dev-secret';
const ADMIN = process.env.ADMIN_PASSWORD || (process.env.ADMIN_PASSWORD_B64 ? Buffer.from(process.env.ADMIN_PASSWORD_B64, 'base64').toString('utf8') : '');   // пароль администратора сайта (секрет репозитория); пусто — вход выключен
const MAX_UI = 20 * 1024;
const sha = (x) => crypto.createHash('sha256').update(String(x)).digest('hex');
const adminToken = () => crypto.createHmac('sha256', SECRET).update('admin:' + sha(ADMIN)).digest('hex');
const MAX_DATA = 300 * 1024;
let store = null;
const getStore = () => store || (store = process.env.STORE === 'memory' || !process.env.YDB_DOCAPI_ENDPOINT ? memoryStore() : ydbStore());

const normName = (s) => String(s || '').normalize('NFC').trim().replace(/\s+/g, ' ');
const idOf = (name) => crypto.createHash('sha256').update(normName(name).toLowerCase()).digest('hex').slice(0, 32);
const hashPin = (pin, salt) => crypto.scryptSync(String(pin), salt, 32).toString('hex');
const tokenOf = (id, pinHash) => crypto.createHmac('sha256', SECRET).update(id + ':' + pinHash).digest('hex');
const eq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };

class HttpError extends Error { constructor(status, code, extra) { super(code); this.status = status; this.code = code; this.extra = extra || {}; } }
const bad = (code, extra) => new HttpError(400, code, extra);

function checkName(name) {
  const n = normName(name);
  if (n.length < 2 || n.length > 60) throw bad('bad_name');
  return n;
}
function checkPin(pin) {
  const p = String(pin || '');
  if (p.length < 4 || p.length > 32) throw bad('bad_pin');
  return p;
}
function checkData(data) {
  if (!data || typeof data !== 'object') throw bad('bad_data');
  const s = JSON.stringify(data);
  if (s.length > MAX_DATA) throw new HttpError(413, 'too_large');
  return s;
}
async function authed(id, token) {
  if (!id || !token || String(id).startsWith('__')) throw new HttpError(401, 'unauthorized');
  const it = await getStore().get(String(id));
  if (!it) throw new HttpError(404, 'not_found');
  if (!eq(tokenOf(it.id, it.pinHash), token)) throw new HttpError(401, 'unauthorized');
  return it;
}
const pub = (it, withData) => {
  const o = { id: it.id, name: it.name, version: it.version, updatedAt: it.updatedAt };
  if (withData) o.data = JSON.parse(it.data);
  return o;
};

const actions = {
  async ping() { return { ok: true, store: getStore().kind }; },

  async exists({ name }) {
    const it = await getStore().get(idOf(checkName(name)));
    return { exists: !!it };
  },

  async create({ name, pin, data }) {
    const n = checkName(name), p = checkPin(pin), d = checkData(data);
    const id = idOf(n), salt = crypto.randomBytes(16).toString('hex'), pinHash = hashPin(p, salt), now = new Date().toISOString();
    try {
      await getStore().create({ id, name: n, salt, pinHash, fails: 0, lockUntil: 0, version: 1, createdAt: now, updatedAt: now, data: d });
    } catch (e) {
      if (e.code === 'exists') throw new HttpError(409, 'exists');
      throw e;
    }
    return { id, name: n, version: 1, updatedAt: now, token: tokenOf(id, pinHash) };
  },

  async open({ name, pin }) {
    const n = checkName(name), p = checkPin(pin), st = getStore();
    const it = await st.get(idOf(n));
    if (!it) throw new HttpError(404, 'not_found');
    const now = Date.now();
    if (it.lockUntil && it.lockUntil > now) throw new HttpError(429, 'locked', { retryAfter: Math.ceil((it.lockUntil - now) / 1000) });
    if (!eq(hashPin(p, it.salt), it.pinHash)) {
      const fails = (it.fails || 0) + 1;
      const lockUntil = fails >= 5 ? now + Math.min(3600e3, 60e3 * 2 ** (fails - 5)) : 0;
      await st.update(it.id, { fails, lockUntil }, null);
      throw new HttpError(403, 'wrong_pin', { attemptsLeft: Math.max(0, 5 - fails) });
    }
    if (it.fails) await st.update(it.id, { fails: 0, lockUntil: 0 }, null);
    return Object.assign(pub(it, true), { token: tokenOf(it.id, it.pinHash) });
  },

  async get({ id, token, since }) {
    const it = await authed(id, token);
    if (since != null && Number(since) === it.version) return { unchanged: true, version: it.version, updatedAt: it.updatedAt, name: it.name };
    return pub(it, true);
  },

  async save({ id, token, data, base, force }) {
    const it = await authed(id, token), d = checkData(data);
    const version = (force ? it.version : Number(base)) + 1, updatedAt = new Date().toISOString();
    try {
      await getStore().update(it.id, { data: d, version, updatedAt }, force ? it.version : Number(base));
    } catch (e) {
      if (e.code !== 'conflict') throw e;
      const cur = await getStore().get(it.id);
      throw new HttpError(409, 'conflict', pub(cur, true));
    }
    return { version, updatedAt };
  },

  async changePin({ id, token, newPin }) {
    const it = await authed(id, token), p = checkPin(newPin);
    const salt = crypto.randomBytes(16).toString('hex'), pinHash = hashPin(p, salt);
    await getStore().update(it.id, { salt, pinHash, fails: 0, lockUntil: 0 }, null);
    return { token: tokenOf(it.id, pinHash) };
  },

  /* ---- администратор и общий вид сайта ---- */
  async adminLogin({ password }) {
    if (!ADMIN) throw new HttpError(403, 'admin_disabled');
    const st = getStore(), now = Date.now();
    let rec = await st.get('__admin__');
    if (!rec) { rec = { id: '__admin__', fails: 0, lockUntil: 0 }; try { await st.create(rec); } catch (_) { rec = await st.get('__admin__'); } }
    if (rec.lockUntil && rec.lockUntil > now) throw new HttpError(429, 'locked', { retryAfter: Math.ceil((rec.lockUntil - now) / 1000) });
    if (!eq(sha(password || ''), sha(ADMIN))) {
      const fails = (rec.fails || 0) + 1;
      await st.update('__admin__', { fails, lockUntil: fails >= 5 ? now + Math.min(3600e3, 60e3 * 2 ** (fails - 5)) : 0 }, null);
      throw new HttpError(403, 'admin_wrong', { attemptsLeft: Math.max(0, 5 - fails) });
    }
    if (rec.fails) await st.update('__admin__', { fails: 0, lockUntil: 0 }, null);
    return { token: adminToken() };
  },

  async getUi() {
    const it = await getStore().get('__ui__');
    return { ui: it && it.data ? JSON.parse(it.data) : null, updatedAt: it ? it.updatedAt : null };
  },

  async setUi({ token, ui }) {
    if (!ADMIN || !token || !eq(token, adminToken())) throw new HttpError(401, 'unauthorized');
    if (!ui || typeof ui !== 'object' || Array.isArray(ui)) throw bad('bad_ui');
    const d = JSON.stringify(ui);
    if (d.length > MAX_UI) throw new HttpError(413, 'too_large');
    const st = getStore(), updatedAt = new Date().toISOString();
    if (await st.get('__ui__')) await st.update('__ui__', { data: d, updatedAt }, null);
    else { try { await st.create({ id: '__ui__', data: d, updatedAt }); } catch (_) { await st.update('__ui__', { data: d, updatedAt }, null); } }
    return { ok: true, updatedAt };
  },

  async remove({ id, token }) {
    const it = await authed(id, token);
    await getStore().remove(it.id);
    return { ok: true };
  },
};

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'content-type',
  'Access-Control-Max-Age': '86400',
};
const reply = (statusCode, obj) => ({ statusCode, headers: Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, CORS), body: JSON.stringify(obj) });

module.exports.handler = async function handler(event) {
  const method = (event && (event.httpMethod || (event.requestContext && event.requestContext.httpMethod))) || 'POST';
  if (method === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  if (method !== 'POST') return reply(405, { error: 'method_not_allowed' });
  let req;
  try {
    let body = event.body || '';
    if (event.isBase64Encoded) body = Buffer.from(body, 'base64').toString('utf8');
    req = JSON.parse(body || '{}');
  } catch (_) { return reply(400, { error: 'bad_json' }); }
  const fn = actions[req && req.action];
  if (!fn) return reply(400, { error: 'unknown_action' });
  try {
    return reply(200, await fn(req));
  } catch (e) {
    if (e instanceof HttpError) return reply(e.status, Object.assign({ error: e.code }, e.extra));
    console.error(e);
    return reply(500, { error: 'server_error' });
  }
};
module.exports._test = { idOf, normName, reset: () => { store = null; } };
