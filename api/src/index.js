'use strict';
/* API 3D-планировщика квартир — Yandex Cloud Function (nodejs18).
   Один POST-эндпоинт, тело — JSON {action, ...}. Content-Type text/plain (без CORS-preflight).

   Аккаунты: логин + пароль (scrypt). Токен аккаунта = HMAC(APP_SECRET, user:uid:passHash) —
   смена пароля отзывает все входы. У аккаунта список своих проектов (квартир), их может быть
   сколько угодно; названия уникальны только для показа, id проекта случайный.
   Проекты прошлой версии (название + PIN, id = хеш названия) продолжают работать по PIN
   и могут быть «подключены» к аккаунту (attach) — после этого доступны и по аккаунту.
   Перебор пароля/PIN/пароля администратора: после 5 ошибок — пауза с удвоением (1 мин … 1 ч).
   Совместный доступ: владелец даёт доступ к проекту другим аккаунтам по логину (share/unshare);
   участники видят проект в «Доступные мне», могут редактировать, но не переименовывают, не удаляют
   и не раздают доступ; участник может отказаться от доступа (leave).
   Версии проекта: save с устаревшей base → 409 conflict с актуальными данными.
   Служебные записи в той же таблице: «u:…» — аккаунты, «__ui__» — вид сайта, «__admin__» — счётчик входов админа. */

const crypto = require('crypto');
const { memoryStore, ydbStore } = require('./store');

const SECRET = process.env.APP_SECRET || 'dev-secret';
const ADMIN = process.env.ADMIN_PASSWORD || (process.env.ADMIN_PASSWORD_B64 ? Buffer.from(process.env.ADMIN_PASSWORD_B64, 'base64').toString('utf8') : '');
const MAX_DATA = 300 * 1024, MAX_UI = 20 * 1024, MAX_PROJECTS = 50, MAX_MEMBERS = 20, MAX_SHARED = 100;
let store = null;
const getStore = () => store || (store = process.env.STORE === 'memory' || !process.env.YDB_DOCAPI_ENDPOINT ? memoryStore() : ydbStore());

const sha = (x) => crypto.createHash('sha256').update(String(x)).digest('hex');
const normName = (s) => String(s || '').normalize('NFC').trim().replace(/\s+/g, ' ');
const idOf = (name) => sha(normName(name).toLowerCase()).slice(0, 32);            // id проектов прошлой версии
const uidOf = (login) => 'u:' + sha(normName(login).toLowerCase()).slice(0, 30);
const hashPin = (pin, salt) => crypto.scryptSync(String(pin), salt, 32).toString('hex');
const tokenOf = (id, pinHash) => crypto.createHmac('sha256', SECRET).update(id + ':' + pinHash).digest('hex');
const userToken = (u) => crypto.createHmac('sha256', SECRET).update('user:' + u.id + ':' + u.passHash).digest('hex');
const adminToken = () => crypto.createHmac('sha256', SECRET).update('admin:' + sha(ADMIN)).digest('hex');
const eq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const isProjectId = (id) => typeof id === 'string' && /^[0-9a-f]{32}$|^p[0-9a-f]{31}$/.test(id);
const nowIso = () => new Date().toISOString();

class HttpError extends Error { constructor(status, code, extra) { super(code); this.status = status; this.code = code; this.extra = extra || {}; } }
const bad = (code, extra) => new HttpError(400, code, extra);

function checkName(name) { const n = normName(name); if (n.length < 2 || n.length > 60) throw bad('bad_name'); return n; }
function checkPin(pin) { const p = String(pin || ''); if (p.length < 4 || p.length > 32) throw bad('bad_pin'); return p; }
function checkLogin(login) { const n = normName(login); if (n.length < 3 || n.length > 40) throw bad('bad_login_name'); return n; }
function checkPassword(pw) { const p = String(pw || ''); if (p.length < 6 || p.length > 64) throw bad('bad_password'); return p; }
function checkData(data) {
  if (!data || typeof data !== 'object') throw bad('bad_data');
  const s = JSON.stringify(data);
  if (s.length > MAX_DATA) throw new HttpError(413, 'too_large');
  return s;
}

/* ---- защита от перебора: общий механизм для PIN, пароля и админа ---- */
function assertNotLocked(rec) {
  const now = Date.now();
  if (rec.lockUntil && rec.lockUntil > now) throw new HttpError(429, 'locked', { retryAfter: Math.ceil((rec.lockUntil - now) / 1000) });
}
async function registerFail(rec, code) {
  const now = Date.now(), fails = (rec.fails || 0) + 1;
  await getStore().update(rec.id, { fails, lockUntil: fails >= 5 ? now + Math.min(3600e3, 60e3 * 2 ** (fails - 5)) : 0 }, null);
  throw new HttpError(403, code, { attemptsLeft: Math.max(0, 5 - fails) });
}
async function resetFails(rec) { if (rec.fails) await getStore().update(rec.id, { fails: 0, lockUntil: 0 }, null); }

/* ---- доступ ---- */
async function authUser(uid, utoken) {
  if (!uid || !utoken || !String(uid).startsWith('u:')) throw new HttpError(401, 'unauthorized');
  const u = await getStore().get(String(uid));
  if (!u || !eq(userToken(u), utoken)) throw new HttpError(401, 'unauthorized');
  return u;
}
const isMember = (it, uid) => Array.isArray(it.members) && it.members.some((m) => m.u === uid);
/* проект открывается токеном аккаунта владельца или участника, либо (проекты прошлой версии) PIN-токеном.
   it._role: owner | member | pin */
async function authProject({ id, token, uid, utoken }) {
  if (!isProjectId(id)) throw new HttpError(401, 'unauthorized');
  const it = await getStore().get(id);
  if (!it) throw new HttpError(404, 'not_found');
  if (utoken) {
    const u = await authUser(uid, utoken);
    if (it.owner === u.id) return Object.assign(it, { _role: 'owner' });
    if (isMember(it, u.id)) return Object.assign(it, { _role: 'member' });
    if (!token) throw new HttpError(403, 'not_owner');
  }
  if (!token || !it.pinHash || !eq(tokenOf(it.id, it.pinHash), token)) throw new HttpError(401, 'unauthorized');
  return Object.assign(it, { _role: 'pin' });
}
const ownerOnly = (it) => { if (it._role !== 'owner') throw new HttpError(403, 'not_owner'); };
const pub = (it, withData) => {
  const o = { id: it.id, name: it.name, version: it.version, updatedAt: it.updatedAt, owned: !!it.owner, pin: !!it.pinHash, members: (it.members || []).length };
  if (it._role) o.role = it._role;
  if (withData) o.data = JSON.parse(it.data);
  return o;
};
/* изменить поле записи с оптимистичной блокировкой по version (fn вернёт null — ничего не менять) */
async function editRec(id, field, fn, missing, vf = 'version') {
  const st = getStore();
  for (let i = 0; i < 6; i++) {
    const r = await st.get(id);
    if (!r) throw missing || new HttpError(404, 'not_found');
    const next = fn((r[field] || []).slice(), r);
    if (!next) return r;
    try { await st.update(id, { [field]: next, [vf]: (r[vf] || 0) + 1 }, r[vf] || 0, vf); return Object.assign(r, { [field]: next }); }
    catch (e) { if (e.code !== 'conflict') throw e; }
  }
  throw new HttpError(409, 'busy');
}
/* списки аккаунта: projects — свои проекты, shared — проекты, к которым дали доступ */
const editUserProjects = (uid, fn) => editRec(uid, 'projects', fn, new HttpError(401, 'unauthorized'));
const editUserShared = (uid, fn) => editRec(uid, 'shared', fn, new HttpError(401, 'unauthorized'));
/* участники проекта: свой счётчик mver, чтобы не сбивать версию данных (save) */
const editMembers = (pid, fn) => editRec(pid, 'members', fn, null, 'mver');
const userPub = (u) => ({ uid: u.id, login: u.login, token: userToken(u) });

const actions = {
  async ping() { return { ok: true, store: getStore().kind }; },

  /* ======== аккаунты ======== */
  async register({ login, password }) {
    const l = checkLogin(login), p = checkPassword(password), id = uidOf(l), salt = crypto.randomBytes(16).toString('hex');
    const u = { id, login: l, salt, passHash: hashPin(p, salt), fails: 0, lockUntil: 0, version: 1, projects: [], createdAt: nowIso() };
    try { await getStore().create(u); } catch (e) { if (e.code === 'exists') throw new HttpError(409, 'login_taken'); throw e; }
    return userPub(u);
  },

  async login({ login, password }) {
    const l = normName(login);
    if (l.length < 3) throw new HttpError(403, 'bad_login');
    const u = await getStore().get(uidOf(l));
    if (!u) throw new HttpError(403, 'bad_login');
    assertNotLocked(u);
    if (!eq(hashPin(String(password || ''), u.salt), u.passHash)) await registerFail(u, 'bad_login');
    await resetFails(u);
    return userPub(u);
  },

  async me({ uid, utoken }) {
    const u = await authUser(uid, utoken), st = getStore(), list = [];
    for (const pid of u.projects || []) {
      const it = await st.get(pid);
      if (it && it.owner === u.id) list.push(pub(it, false));
    }
    const shared = [], logins = {};
    for (const pid of u.shared || []) {
      const it = await st.get(pid);
      if (!it || !isMember(it, u.id)) continue;
      if (!(it.owner in logins)) { const o = await st.get(it.owner); logins[it.owner] = o ? o.login : ''; }
      shared.push(Object.assign(pub(it, false), { role: 'member', ownerLogin: logins[it.owner] }));
    }
    const byDate = (a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt));
    list.sort(byDate); shared.sort(byDate);
    return { uid: u.id, login: u.login, projects: list, shared };
  },

  async changePassword({ uid, utoken, password, newPassword }) {
    const u = await authUser(uid, utoken), p = checkPassword(newPassword);
    if (!eq(hashPin(String(password || ''), u.salt), u.passHash)) throw new HttpError(403, 'bad_login');
    const salt = crypto.randomBytes(16).toString('hex'), passHash = hashPin(p, salt);
    await getStore().update(u.id, { salt, passHash, fails: 0, lockUntil: 0 }, null);
    return userPub({ ...u, salt, passHash });
  },

  /* ======== проекты ======== */
  async exists({ name }) {
    const it = await getStore().get(idOf(checkName(name)));
    return { exists: !!it };
  },

  async create({ name, pin, data, uid, utoken }) {
    const n = checkName(name), d = checkData(data), now = nowIso();
    if (utoken) {                                   // проект аккаунта: название не обязано быть уникальным
      const u = await authUser(uid, utoken);
      if ((u.projects || []).length >= MAX_PROJECTS) throw new HttpError(403, 'too_many_projects');
      const id = 'p' + crypto.randomBytes(16).toString('hex').slice(0, 31);
      await getStore().create({ id, name: n, owner: u.id, version: 1, createdAt: now, updatedAt: now, data: d });
      await editUserProjects(u.id, (l) => (l.includes(id) ? null : [...l, id]));
      return { id, name: n, version: 1, updatedAt: now, owned: true };
    }
    const p = checkPin(pin), id = idOf(n), salt = crypto.randomBytes(16).toString('hex'), pinHash = hashPin(p, salt);   // прошлая версия: название + PIN
    try { await getStore().create({ id, name: n, salt, pinHash, fails: 0, lockUntil: 0, version: 1, createdAt: now, updatedAt: now, data: d }); }
    catch (e) { if (e.code === 'exists') throw new HttpError(409, 'exists'); throw e; }
    return { id, name: n, version: 1, updatedAt: now, token: tokenOf(id, pinHash) };
  },

  /* вход в проект прошлой версии по названию и PIN */
  async open({ name, pin }) {
    const n = checkName(name), p = checkPin(pin), it = await getStore().get(idOf(n));
    if (!it || !it.pinHash) throw new HttpError(404, 'not_found');
    assertNotLocked(it);
    if (!eq(hashPin(p, it.salt), it.pinHash)) await registerFail(it, 'wrong_pin');
    await resetFails(it);
    return Object.assign(pub(it, true), { token: tokenOf(it.id, it.pinHash) });
  },

  /* подключить проект прошлой версии (название + PIN) к своему аккаунту */
  async attach({ uid, utoken, name, pin }) {
    const u = await authUser(uid, utoken), n = checkName(name), p = checkPin(pin), st = getStore(), it = await st.get(idOf(n));
    if (!it || !it.pinHash) throw new HttpError(404, 'not_found');
    assertNotLocked(it);
    if (!eq(hashPin(p, it.salt), it.pinHash)) await registerFail(it, 'wrong_pin');
    await resetFails(it);
    if (it.owner && it.owner !== u.id) throw new HttpError(409, 'owned_by_other');
    if (!it.owner) await st.update(it.id, { owner: u.id }, null);
    await editUserProjects(u.id, (l) => (l.includes(it.id) ? null : [...l, it.id]));
    return pub({ ...it, owner: u.id }, false);
  },

  async get(req) {
    const it = await authProject(req);
    if (req.since != null && Number(req.since) === it.version) return { unchanged: true, version: it.version, updatedAt: it.updatedAt, name: it.name };
    return pub(it, true);
  },

  async save(req) {
    const it = await authProject(req), d = checkData(req.data), force = !!req.force;
    const version = (force ? it.version : Number(req.base)) + 1, updatedAt = nowIso();
    try { await getStore().update(it.id, { data: d, version, updatedAt }, force ? it.version : Number(req.base)); }
    catch (e) {
      if (e.code !== 'conflict') throw e;
      throw new HttpError(409, 'conflict', pub(await getStore().get(it.id), true));
    }
    return { version, updatedAt };
  },

  async rename(req) {
    const it = await authProject(req), n = checkName(req.name);
    ownerOnly(it);   // переименование только в аккаунте (у проектов с PIN название = логин)
    await getStore().update(it.id, { name: n }, null);
    return { name: n };
  },

  async changePin(req) {
    const it = await authProject({ id: req.id, token: req.token }), p = checkPin(req.newPin);
    const salt = crypto.randomBytes(16).toString('hex'), pinHash = hashPin(p, salt);
    await getStore().update(it.id, { salt, pinHash, fails: 0, lockUntil: 0 }, null);
    return { token: tokenOf(it.id, pinHash) };
  },

  async remove(req) {
    const it = await authProject(req);
    if (it._role === 'member') throw new HttpError(403, 'not_owner');
    for (const m of it.members || []) await editUserShared(m.u, (l) => (l.includes(it.id) ? l.filter((x) => x !== it.id) : null)).catch(() => {});
    if (it.owner) await editUserProjects(it.owner, (l) => (l.includes(it.id) ? l.filter((x) => x !== it.id) : null)).catch(() => {});
    await getStore().remove(it.id);
    return { ok: true };
  },

  /* ======== совместный доступ ======== */
  async share(req) {
    const it = await authProject(req); ownerOnly(it);
    const l = normName(req.login), st = getStore();
    if (l.length < 3) throw bad('bad_login_name');
    const target = await st.get(uidOf(l));
    if (!target) throw new HttpError(404, 'user_not_found');
    if (target.id === it.owner) throw bad('self_share');
    if ((target.shared || []).length >= MAX_SHARED && !(target.shared || []).includes(it.id)) throw new HttpError(403, 'too_many_shared');
    const p = await editMembers(it.id, (m) => {
      if (m.some((x) => x.u === target.id)) return null;
      if (m.length >= MAX_MEMBERS) throw new HttpError(403, 'too_many_members');
      return [...m, { u: target.id, l: target.login, at: nowIso() }];
    });
    await editUserShared(target.id, (s) => (s.includes(it.id) ? null : [...s, it.id]));
    return { members: (p.members || []).map((m) => ({ login: m.l, at: m.at })) };
  },

  async unshare(req) {
    const it = await authProject(req); ownerOnly(it);
    const uid = uidOf(normName(req.login));
    const p = await editMembers(it.id, (m) => (m.some((x) => x.u === uid) ? m.filter((x) => x.u !== uid) : null));
    await editUserShared(uid, (s) => (s.includes(it.id) ? s.filter((x) => x !== it.id) : null)).catch(() => {});
    return { members: (p.members || []).map((m) => ({ login: m.l, at: m.at })) };
  },

  async members(req) {
    const it = await authProject(req);
    if (it._role === 'pin') throw new HttpError(403, 'not_owner');
    const o = it.owner ? await getStore().get(it.owner) : null;
    return { owner: o ? o.login : '', role: it._role, members: (it.members || []).map((m) => ({ login: m.l, at: m.at })) };
  },

  async leave(req) {
    const u = await authUser(req.uid, req.utoken);
    if (!isProjectId(req.id)) throw new HttpError(401, 'unauthorized');
    await editMembers(req.id, (m) => (m.some((x) => x.u === u.id) ? m.filter((x) => x.u !== u.id) : null)).catch((e) => { if (e.code !== 'not_found') throw e; });
    await editUserShared(u.id, (s) => (s.includes(req.id) ? s.filter((x) => x !== req.id) : null));
    return { ok: true };
  },

  /* ======== администратор и общий вид сайта ======== */
  async adminLogin({ password }) {
    if (!ADMIN) throw new HttpError(403, 'admin_disabled');
    const st = getStore();
    let rec = await st.get('__admin__');
    if (!rec) { rec = { id: '__admin__', fails: 0, lockUntil: 0 }; try { await st.create(rec); } catch (_) { rec = await st.get('__admin__'); } }
    assertNotLocked(rec);
    if (!eq(sha(password || ''), sha(ADMIN))) await registerFail(rec, 'admin_wrong');
    await resetFails(rec);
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
    const st = getStore(), updatedAt = nowIso();
    if (await st.get('__ui__')) await st.update('__ui__', { data: d, updatedAt }, null);
    else { try { await st.create({ id: '__ui__', data: d, updatedAt }); } catch (_) { await st.update('__ui__', { data: d, updatedAt }, null); } }
    return { ok: true, updatedAt };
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
  const fn = req && Object.prototype.hasOwnProperty.call(actions, req.action) ? actions[req.action] : null;
  if (!fn) return reply(400, { error: 'unknown_action' });
  try {
    return reply(200, await fn(req));
  } catch (e) {
    if (e instanceof HttpError) return reply(e.status, Object.assign({ error: e.code }, e.extra));
    console.error(e);
    return reply(500, { error: 'server_error' });
  }
};
module.exports._test = { idOf, uidOf, normName, reset: () => { store = null; } };
