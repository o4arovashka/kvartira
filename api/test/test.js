'use strict';
/* Тесты API на memory-store: node test/test.js */
process.env.STORE = 'memory';
process.env.APP_SECRET = 'test';
process.env.ADMIN_PASSWORD = process.env.ADMIN_PASSWORD_TEST === '' ? '' : 'adm-secret-1';
const assert = require('assert');
const { handler } = require('../src/index.js');

const call = async (body) => {
  const r = await handler({ httpMethod: 'POST', body: JSON.stringify(body) });
  return { status: r.statusCode, ...JSON.parse(r.body) };
};

(async () => {
  let r = await call({ action: 'ping' });
  assert.equal(r.status, 200);

  r = await call({ action: 'create', name: 'К', pin: '1234', data: {} });
  assert.equal(r.error, 'bad_name');
  r = await call({ action: 'create', name: 'Квартира Вадима', pin: '12', data: {} });
  assert.equal(r.error, 'bad_pin');

  const c = await call({ action: 'create', name: '  Квартира   Вадима ', pin: '4321', data: { items: [1] } });
  assert.equal(c.status, 200); assert.equal(c.name, 'Квартира Вадима'); assert.equal(c.version, 1);
  r = await call({ action: 'create', name: 'квартира вадима', pin: '0000', data: {} });
  assert.equal(r.status, 409); assert.equal(r.error, 'exists');
  r = await call({ action: 'exists', name: 'КВАРТИРА  ВАДИМА' });
  assert.equal(r.exists, true);

  // неверный PIN и блокировка
  for (let i = 0; i < 4; i++) { r = await call({ action: 'open', name: 'Квартира Вадима', pin: '9999' }); assert.equal(r.error, 'wrong_pin'); }
  r = await call({ action: 'open', name: 'Квартира Вадима', pin: '9999' }); assert.equal(r.error, 'wrong_pin'); assert.equal(r.attemptsLeft, 0);
  r = await call({ action: 'open', name: 'Квартира Вадима', pin: '4321' }); assert.equal(r.status, 429); assert.ok(r.retryAfter > 0);
  const realNow = Date.now; Date.now = () => realNow() + 2 * 3600e3;
  const o = await call({ action: 'open', name: 'квартира вадима', pin: '4321' });
  Date.now = realNow;
  assert.equal(o.status, 200); assert.equal(o.token, c.token); assert.deepEqual(o.data, { items: [1] });

  // синхронизация: два устройства
  r = await call({ action: 'get', id: c.id, token: c.token, since: 1 }); assert.equal(r.unchanged, true);
  const s1 = await call({ action: 'save', id: c.id, token: c.token, base: 1, data: { items: [1, 2] } });
  assert.equal(s1.version, 2);
  r = await call({ action: 'get', id: c.id, token: c.token, since: 1 }); assert.deepEqual(r.data, { items: [1, 2] }); assert.equal(r.version, 2);
  const s2 = await call({ action: 'save', id: c.id, token: c.token, base: 1, data: { items: ['старое'] } });
  assert.equal(s2.status, 409); assert.equal(s2.error, 'conflict'); assert.equal(s2.version, 2); assert.deepEqual(s2.data, { items: [1, 2] });
  const s3 = await call({ action: 'save', id: c.id, token: c.token, base: 1, force: true, data: { items: ['моё'] } });
  assert.equal(s3.version, 3);

  // чужой токен / другой проект
  const f = await call({ action: 'create', name: 'Квартира друга', pin: '5555', data: { x: 1 } });
  r = await call({ action: 'get', id: f.id, token: c.token }); assert.equal(r.status, 401);
  r = await call({ action: 'save', id: c.id, token: f.token, base: 3, data: {} }); assert.equal(r.status, 401);

  // смена PIN отзывает старый токен
  const p = await call({ action: 'changePin', id: c.id, token: c.token, newPin: '7777' });
  r = await call({ action: 'get', id: c.id, token: c.token }); assert.equal(r.status, 401);
  r = await call({ action: 'get', id: c.id, token: p.token }); assert.equal(r.status, 200);
  r = await call({ action: 'open', name: 'Квартира Вадима', pin: '7777' }); assert.equal(r.status, 200);

  // размер и мусор
  r = await call({ action: 'save', id: c.id, token: p.token, base: 3, data: { big: 'x'.repeat(400 * 1024) } }); assert.equal(r.status, 413);
  r = await handler({ httpMethod: 'POST', body: '{oops' }); assert.equal(r.statusCode, 400);
  r = await handler({ httpMethod: 'OPTIONS' }); assert.equal(r.statusCode, 204);
  r = await call({ action: 'nope' }); assert.equal(r.error, 'unknown_action');
  r = await handler({ httpMethod: 'POST', isBase64Encoded: true, body: Buffer.from(JSON.stringify({ action: 'ping' })).toString('base64') }); assert.equal(r.statusCode, 200);

  // удаление
  r = await call({ action: 'remove', id: f.id, token: f.token }); assert.equal(r.ok, true);
  r = await call({ action: 'open', name: 'Квартира друга', pin: '5555' }); assert.equal(r.status, 404);

  // администратор и общий вид
  r = await call({ action: 'getUi' }); assert.equal(r.ui, null);
  r = await call({ action: 'setUi', token: 'x', ui: { theme: 'blue' } }); assert.equal(r.status, 401);
  r = await call({ action: 'adminLogin', password: 'nope' }); assert.equal(r.error, 'admin_wrong'); assert.equal(r.attemptsLeft, 4);
  const adm = await call({ action: 'adminLogin', password: 'adm-secret-1' }); assert.equal(adm.status, 200); assert.ok(adm.token);
  r = await call({ action: 'setUi', token: adm.token, ui: { theme: 'blue', hide: ['h-mir'] } }); assert.equal(r.ok, true);
  r = await call({ action: 'getUi' }); assert.deepEqual(r.ui, { theme: 'blue', hide: ['h-mir'] });
  r = await call({ action: 'setUi', token: adm.token, ui: { theme: 'green' } }); assert.equal(r.ok, true);
  r = await call({ action: 'getUi' }); assert.equal(r.ui.theme, 'green');
  r = await call({ action: 'setUi', token: adm.token, ui: [1] }); assert.equal(r.error, 'bad_ui');
  r = await call({ action: 'setUi', token: c.token, ui: { theme: 'pink' } }); assert.equal(r.status, 401); // токен проекта ≠ админский
  r = await call({ action: 'get', id: '__ui__', token: adm.token }); assert.equal(r.status, 401);        // служебные записи недоступны как проекты
  r = await call({ action: 'remove', id: '__admin__', token: adm.token }); assert.equal(r.status, 401);
  for (let i = 0; i < 5; i++) await call({ action: 'adminLogin', password: 'bad' + i });
  r = await call({ action: 'adminLogin', password: 'adm-secret-1' }); assert.equal(r.status, 429);

  // ======== аккаунты ========
  const V = await call({ action: 'register', login: 'vadim', password: 'secret1' }); assert.equal(V.status, 200); assert.ok(V.uid.startsWith('u:'));
  r = await call({ action: 'register', login: ' VADIM ', password: 'other12' }); assert.equal(r.error, 'login_taken');
  r = await call({ action: 'register', login: 'ab', password: 'secret1' }); assert.equal(r.error, 'bad_login_name');
  r = await call({ action: 'register', login: 'dima', password: '123' }); assert.equal(r.error, 'bad_password');
  r = await call({ action: 'login', login: 'vadim', password: 'nope00' }); assert.equal(r.error, 'bad_login'); assert.equal(r.attemptsLeft, 4);
  r = await call({ action: 'login', login: 'nobody', password: 'secret1' }); assert.equal(r.error, 'bad_login');
  const V2 = await call({ action: 'login', login: 'Vadim', password: 'secret1' }); assert.equal(V2.token, V.token);
  const auth = { uid: V.uid, utoken: V.token };
  r = await call({ action: 'me', ...auth }); assert.deepEqual(r.projects, []);
  // несколько квартир, одинаковые названия у разных людей допустимы
  const p1 = await call({ action: 'create', ...auth, name: 'Шенкурский', data: { items: [1] } }); assert.equal(p1.status, 200); assert.ok(p1.id.startsWith('p'));
  const p2 = await call({ action: 'create', ...auth, name: 'Дача', data: { items: [] } });
  const D = await call({ action: 'register', login: 'dima', password: 'secret2' }), dauth = { uid: D.uid, utoken: D.token };
  const d1 = await call({ action: 'create', ...dauth, name: 'Шенкурский', data: { items: [9] } }); assert.equal(d1.status, 200); assert.notEqual(d1.id, p1.id);
  r = await call({ action: 'me', ...auth }); assert.deepEqual(r.projects.map((x) => x.name).sort(), ['Дача', 'Шенкурский']);
  r = await call({ action: 'me', ...dauth }); assert.deepEqual(r.projects.map((x) => x.name), ['Шенкурский']);
  // изоляция: Дима не видит и не пишет проект Вадима
  r = await call({ action: 'get', id: p1.id, ...dauth }); assert.equal(r.error, 'not_owner');
  r = await call({ action: 'save', id: p1.id, ...dauth, base: 1, data: {} }); assert.equal(r.error, 'not_owner');
  r = await call({ action: 'get', id: p1.id, uid: V.uid, utoken: D.token }); assert.equal(r.status, 401);
  // синхронизация по аккаунту
  r = await call({ action: 'save', id: p1.id, ...auth, base: 1, data: { items: [1, 2] } }); assert.equal(r.version, 2);
  r = await call({ action: 'get', id: p1.id, ...auth, since: 1 }); assert.deepEqual(r.data, { items: [1, 2] });
  r = await call({ action: 'rename', id: p2.id, ...auth, name: 'Дача у озера' }); assert.equal(r.name, 'Дача у озера');
  r = await call({ action: 'rename', id: p2.id, ...dauth, name: 'Чужая' }); assert.equal(r.error, 'not_owner');
  // подключение проекта прошлой версии (название + PIN)
  const L = await call({ action: 'create', name: 'Старая квартира', pin: '4444', data: { items: ['old'] } });
  r = await call({ action: 'attach', ...auth, name: 'старая квартира', pin: '0000' }); assert.equal(r.error, 'wrong_pin');
  r = await call({ action: 'attach', ...auth, name: 'старая квартира', pin: '4444' }); assert.equal(r.status, 200); assert.equal(r.id, L.id);
  r = await call({ action: 'me', ...auth }); assert.equal(r.projects.length, 3);
  r = await call({ action: 'get', id: L.id, ...auth }); assert.deepEqual(r.data, { items: ['old'] });          // по аккаунту
  r = await call({ action: 'get', id: L.id, token: L.token }); assert.equal(r.status, 200);                    // и по PIN
  r = await call({ action: 'attach', ...dauth, name: 'Старая квартира', pin: '4444' }); assert.equal(r.error, 'owned_by_other');
  // совместный доступ: владелец даёт доступ dima к p2
  r = await call({ action: 'share', id: p2.id, ...dauth, login: 'vadim' }); assert.equal(r.error, 'not_owner');
  r = await call({ action: 'share', id: p2.id, ...auth, login: 'nobody-here' }); assert.equal(r.error, 'user_not_found');
  r = await call({ action: 'share', id: p2.id, ...auth, login: 'Vadim' }); assert.equal(r.error, 'self_share');
  r = await call({ action: 'share', id: p2.id, ...auth, login: 'DIMA' }); assert.equal(r.status, 200); assert.deepEqual(r.members.map((m) => m.login), ['dima']);
  r = await call({ action: 'share', id: p2.id, ...auth, login: 'dima' }); assert.equal(r.members.length, 1);        // повтор не дублирует
  r = await call({ action: 'me', ...dauth }); assert.equal(r.shared.length, 1); assert.equal(r.shared[0].id, p2.id); assert.equal(r.shared[0].ownerLogin, 'vadim'); assert.ok(!r.projects.some((x) => x.id === p2.id));
  const g2 = await call({ action: 'get', id: p2.id, ...dauth }); assert.equal(g2.role, 'member');
  r = await call({ action: 'save', id: p2.id, ...dauth, base: g2.version, data: { items: ['от участника'] } }); assert.equal(r.version, g2.version + 1);
  r = await call({ action: 'get', id: p2.id, ...auth }); assert.deepEqual(r.data, { items: ['от участника'] }); assert.equal(r.role, 'owner');
  // выдача доступа не сбивает версию данных (нет ложного конфликта)
  r = await call({ action: 'share', id: p2.id, ...auth, login: 'dima' });
  r = await call({ action: 'save', id: p2.id, ...auth, base: g2.version + 1, data: { items: [3] } }); assert.equal(r.status, 200);
  r = await call({ action: 'rename', id: p2.id, ...dauth, name: 'Захват' }); assert.equal(r.error, 'not_owner');
  r = await call({ action: 'remove', id: p2.id, ...dauth }); assert.equal(r.error, 'not_owner');
  r = await call({ action: 'share', id: p2.id, ...dauth, login: 'vadim' }); assert.equal(r.error, 'not_owner');
  r = await call({ action: 'members', id: p2.id, ...dauth }); assert.equal(r.owner, 'vadim'); assert.equal(r.role, 'member'); assert.equal(r.members.length, 1);
  r = await call({ action: 'get', id: p1.id, ...dauth }); assert.equal(r.error, 'not_owner');                    // к другим проектам доступа нет
  // отзыв доступа
  r = await call({ action: 'unshare', id: p2.id, ...auth, login: 'dima' }); assert.equal(r.members.length, 0);
  r = await call({ action: 'get', id: p2.id, ...dauth }); assert.equal(r.error, 'not_owner');
  r = await call({ action: 'me', ...dauth }); assert.equal(r.shared.length, 0);
  // участник сам отказывается от доступа
  await call({ action: 'share', id: p2.id, ...auth, login: 'dima' });
  r = await call({ action: 'leave', id: p2.id, ...dauth }); assert.equal(r.ok, true);
  r = await call({ action: 'members', id: p2.id, ...auth }); assert.equal(r.members.length, 0);
  // удаление проекта убирает его у участников
  await call({ action: 'share', id: p2.id, ...auth, login: 'dima' });
  // удаление убирает из списка
  r = await call({ action: 'remove', id: p2.id, ...auth }); assert.equal(r.ok, true);
  r = await call({ action: 'me', ...dauth }); assert.equal(r.shared.length, 0);
  r = await call({ action: 'me', ...auth }); assert.equal(r.projects.length, 2);
  // смена пароля отзывает старый токен
  r = await call({ action: 'changePassword', ...auth, password: 'wrong', newPassword: 'newpass1' }); assert.equal(r.error, 'bad_login');
  const V3 = await call({ action: 'changePassword', ...auth, password: 'secret1', newPassword: 'newpass1' }); assert.ok(V3.token);
  r = await call({ action: 'me', ...auth }); assert.equal(r.status, 401);
  r = await call({ action: 'me', uid: V3.uid, utoken: V3.token }); assert.equal(r.projects.length, 2);
  // перебор пароля → пауза
  for (let i = 0; i < 5; i++) await call({ action: 'login', login: 'dima', password: 'bad' + i });
  r = await call({ action: 'login', login: 'dima', password: 'secret2' }); assert.equal(r.status, 429);
  // служебные id и прототип не доступны
  r = await call({ action: 'get', id: 'u:' + 'x'.repeat(30), ...auth }); assert.equal(r.status, 401);
  r = await call({ action: 'constructor' }); assert.equal(r.error, 'unknown_action');

  console.log('API: все тесты пройдены');
})().catch((e) => { console.error(e); process.exit(1); });
