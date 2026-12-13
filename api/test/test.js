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

  console.log('API: все тесты пройдены');
})().catch((e) => { console.error(e); process.exit(1); });
