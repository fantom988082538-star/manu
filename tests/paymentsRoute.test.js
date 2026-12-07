// Проверка настоящего кода routes/payments.js с подставными express/БД (без сети и установки пакетов).
const assert = require('assert');
const Module = require('module');
process.env.PAYMENT_WEBHOOK_SECRET = 'sekret-777';
process.env.PAY_ALIF_CARD_NUMBER = '4444555566662676';

const state = { db: { settings: { paymentMode: 'auto' }, users: [{ id: 'u1', name: 'Азиз', phone: '+992900', balance: 0 }], topups: [], paymentNotifications: [] }, writes: 0, alerts: [] };
const fakeExpress = () => ({ Router: () => { const r = { routes: [], use() {}, get(p, ...h) { r.routes.push(['GET', p, h]); }, post(p, ...h) { r.routes.push(['POST', p, h]); } }; return r; }, text: () => () => {}, urlencoded: () => () => {} });
const mocks = {
  express: fakeExpress(),
  uuid: { v4: (() => { let n = 0; return () => 'id' + (++n); })() },
  '../services/db': { readDB: async () => state.db, writeCollections: async () => { state.writes++; }, writeDB: async () => { state.writes++; } },
  '../middleware/auth': { requireAuth: (q, s, n) => n(), requireRole: () => (q, s, n) => n() },
  '../services/telegram': { notifyAdmin: async (t) => { state.alerts.push(t); } },
  '../services/actions': { approveTopup: async (db, id) => { const t = db.topups.find(x => x.id === id); if (!t || t.status !== 'pending') return { error: 'Заявка уже обработана' }; t.status = 'approved'; const u = db.users.find(x => x.id === t.userId); u.balance += t.amount; return { ok: true, topup: t, user: u }; } }
};
const origLoad = Module._load;
Module._load = function (request, parent, isMain) { if (Object.prototype.hasOwnProperty.call(mocks, request) && parent && /routes[\\/]payments\.js$/.test(parent.filename)) return mocks[request]; return origLoad.apply(this, arguments); };
const router = require('../routes/payments');
Module._load = origLoad;
const H = router.handlers;

const call = async (fn, { body = '', query = {}, headers = {}, ip = '1.2.3.4' } = {}) => {
  const res = { code: 200, json(o) { this.body = o; return this; }, status(c) { this.code = c; return this; } };
  await fn({ body, query, headers, ip }, res); return res;
};
let n = 0; const ok = m => { n++; console.log('✓', m); };

(async () => {
  state.db.topups.push({ id: 't1', userId: 'u1', amount: 20.37, purpose: 'balance', method: 'alif', verificationMethod: 'amount_match', status: 'pending', createdAt: new Date().toISOString() });

  let r = await call(H.notifyHandler, { body: 'Пополнение +20.37 TJS', query: { key: 'WRONG' } });
  assert.strictEqual(r.code, 401); assert.strictEqual(state.db.topups[0].status, 'pending'); ok('неверный ключ → 401, ничего не зачислено');
  r = await call(H.notifyHandler, { body: 'Пополнение +20.37 TJS' });
  assert.strictEqual(r.code, 401); ok('без ключа → 401');
  r = await call(H.pingHandler, { query: {} }); assert.strictEqual(r.code, 401); ok('ping без ключа → 401');

  r = await call(H.notifyHandler, { body: '29-11-2026 16:14\nПополнение карты\nСумма: 20.37\nКарта: *2676\nОстаток: 900.00', query: { key: 'sekret-777', device: 'mama' } });
  assert.strictEqual(r.code, 200); assert.strictEqual(r.body.status, 'credited'); assert.strictEqual(state.db.users[0].balance, 20.37); ok('верный ключ в адресе + текст → зачислено');

  state.db.topups.push({ id: 't2', userId: 'u1', amount: 11.11, purpose: 'balance', method: 'alif', verificationMethod: 'amount_match', status: 'pending', createdAt: new Date().toISOString() });
  r = await call(H.notifyHandler, { body: { text: 'Поступление 11.11 сомони', title: 'Корти Милли' }, headers: { 'x-webhook-secret': 'sekret-777' } });
  assert.strictEqual(r.body.status, 'credited'); ok('JSON {title,text} + ключ в заголовке → зачислено');

  state.db.topups.push({ id: 't3', userId: 'u1', amount: 7.77, purpose: 'balance', method: 'alif', verificationMethod: 'amount_match', status: 'pending', createdAt: new Date().toISOString() });
  r = await call(H.notifyHandler, { body: '{"message":"Зачислено 7.77 TJS"}', headers: { authorization: 'Bearer sekret-777' } });
  assert.strictEqual(r.body.status, 'credited'); ok('JSON-строка + Bearer → зачислено');

  // Формат приложения «Incoming SMS to URL forwarder» (бесплатное, открытый код): JSON {from,text,sentStamp,receivedStamp,sim}
  state.db.topups.push({ id: 't4', userId: 'u1', amount: 30.41, purpose: 'balance', method: 'alif', verificationMethod: 'amount_match', status: 'pending', createdAt: new Date().toISOString() });
  r = await call(H.notifyHandler, { body: { from: 'alif.bank', text: '30-11-2026 10:05\nПополнение карты\nСумма: 30.41\nКарта: *2676\nОстаток: 80.41', sentStamp: 1790000000000, receivedStamp: 1790000001000, sim: 'sim1' }, query: { key: 'sekret-777', device: 'phone1' }, headers: { 'content-type': 'application/json; charset=utf-8' } });
  assert.strictEqual(r.body.status, 'credited'); assert.strictEqual(state.db.paymentNotifications[0].bank, 'alif'); ok('формат бесплатного приложения (JSON from/text/…) → зачислено, банк определён');
  r = await call(H.notifyHandler, { body: { from: 'alif.bank', text: 'Test', sentStamp: 1, receivedStamp: 2, sim: 'sim1' }, query: { key: 'sekret-777', device: 'phone1' } });
  assert.strictEqual(r.code, 200); assert.strictEqual(r.body.status, 'no_amount'); ok('кнопка «Test» в приложении → 200, в журнале «нет суммы» (связь работает)');
  r = await call(H.pingHandler, { body: '{"heartbeat":true}', query: { key: 'sekret-777', device: 'phone1' } }); assert.strictEqual(r.code, 200); ok('heartbeat приложения (POST на /ping) → 200');

  r = await call(H.notifyHandler, { body: '   ', query: { key: 'sekret-777' } }); assert.strictEqual(r.code, 400); ok('пустое уведомление → 400');

  r = await call(H.pingHandler, { query: { key: 'sekret-777', device: 'mama' } }); assert.strictEqual(r.code, 200); ok('ping с ключом → 200');
  r = await call(H.statusHandler); assert.ok(r.body.devices.some(d => d.name === 'mama' && d.online)); assert.strictEqual(r.body.counts.credited, 4); assert.ok(!JSON.stringify(r.body).includes('sekret-777') && !JSON.stringify(r.body).includes('4444555566662676') && JSON.stringify(r.body).includes('2676')); ok('статус для админки: телефон онлайн, секрет и полный номер карты НЕ раскрываются (только последние 4 цифры)');
  r = await call(H.logHandler, {}); assert.ok(r.body.length >= 3 && !('fingerprint' in r.body[0])); ok('журнал для админки отдаётся без служебных полей');
  r = await call(H.testParseHandler, { body: { text: 'Пополнение +99.01 TJS' } }); assert.strictEqual(r.body.candidates[0].amount, 99.01); ok('«проверить текст» работает');

  // блокировка подбора ключа: 10 неверных попыток → 429 даже с верным ключом
  for (let i = 0; i < 10; i++) await call(H.notifyHandler, { body: 'x', query: { key: 'bad' + i }, ip: '9.9.9.9' });
  r = await call(H.notifyHandler, { body: 'Пополнение +1.11 TJS', query: { key: 'sekret-777' }, ip: '9.9.9.9' });
  assert.strictEqual(r.code, 429); ok('10 неверных ключей с одного IP → блокировка (429), даже верный ключ не пускает');
  r = await call(H.notifyHandler, { body: 'Пополнение +1.11 TJS', query: { key: 'sekret-777' }, ip: '5.5.5.5' }); assert.strictEqual(r.code, 200); ok('другой IP не затронут');

  state.db.settings.paymentMode = 'receipt';
  r = await call(H.notifyHandler, { body: 'Пополнение +1.11 TJS', query: { key: 'sekret-777' }, ip: '6.6.6.6' }); assert.strictEqual(r.body.status, 'disabled'); ok('режим «по чеку» → уведомления телефона не обрабатываются');
  state.db.settings.paymentMode = 'auto';

  // секрет не настроен на сервере → всё закрыто
  delete process.env.PAYMENT_WEBHOOK_SECRET;
  r = await call(H.notifyHandler, { body: 'Пополнение +20.37 TJS', query: { key: '' }, ip: '7.7.7.7' }); assert.strictEqual(r.code, 503); ok('секрет не задан на сервере → 503, приём закрыт (никто не может «зачислить» без ключа)');

  console.log(`\nПройдено проверок: ${n}`);
})().catch(e => { console.error('✗ ПРОВАЛ:', e.message, e.stack.split('\n')[1]); process.exit(1); });
