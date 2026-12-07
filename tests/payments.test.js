// Запуск: node tests/payments.test.js   (без внешних зависимостей, базы и сети)
const assert = require('assert');
process.env.PAYMENT_WEBHOOK_SECRET = 'test-secret-123';
process.env.PAY_ALIF_CARD_NUMBER = '4444 5555 6666 2676';
process.env.PAY_DC_CARD_NUMBER = '9999 0000 1111 3333';
process.env.PAY_AUTO_MAX_AMOUNT = '500';
const P = require('../services/payments');

let passed = 0;
const ok = (name) => { passed++; console.log('✓', name); };

function makeDb() {
  return { users: [{ id: 'u1', name: 'Азиз', phone: '+992900', balance: 0 }], topups: [], paymentNotifications: [] };
}
function topup(db, id, amount, over = {}) {
  const t = { id, userId: 'u1', amount, purpose: 'balance', method: 'alif', verificationMethod: 'amount_match', status: 'pending', createdAt: new Date().toISOString(), ...over };
  db.topups.push(t); return t;
}
function deps(log) {
  let n = 0;
  return {
    id: () => 'n' + (++n),
    approve: async (db, id) => { const t = db.topups.find(x => x.id === id); if (!t || t.status !== 'pending') return { error: 'Заявка уже обработана' }; t.status = 'approved'; const u = db.users.find(x => x.id === t.userId); u.balance += t.amount; return { ok: true, topup: t, user: u }; },
    save: async () => { log.saves++; },
    notify: (t) => { log.alerts.push(t); }
  };
}
const run = async (db, text, d, opts = {}) => P.processNotification({ db, text, device: 'mama', deps: d, ...opts });

(async () => {
  // 1. точное совпадение → зачисление
  {
    const db = makeDb(), log = { saves: 0, alerts: [] }; topup(db, 't1', 20.37);
    const e = await run(db, '29-11-2026 16:14\nПополнение карты\nСумма: 20.37\nКарта: *2676\nОстаток: 1250.00', deps(log));
    assert.strictEqual(e.status, 'credited'); assert.strictEqual(db.topups[0].status, 'approved'); assert.strictEqual(db.users[0].balance, 20.37);
    assert.ok(log.alerts[0].includes('Автозачисление')); ok('точная сумма → зачислено, баланс вырос');
    // 2. повтор того же текста (СМС + push) → дубль, баланс не удваивается
    const e2 = await run(db, '29-11-2026 16:14\nПополнение карты\nСумма: 20.37\nКарта: *2676\nОстаток: 1250.00', deps(log));
    assert.strictEqual(e2.status, 'duplicate'); assert.strictEqual(db.users[0].balance, 20.37); ok('повторное уведомление → дубль, второго зачисления нет');
    // 2б. другой текст о том же платеже, заявка уже закрыта → нет заявки, баланс не меняется
    const e3 = await run(db, 'Получен перевод 20.37 сомони от Мадина', deps(log));
    assert.strictEqual(e3.status, 'no_match'); assert.strictEqual(db.users[0].balance, 20.37); ok('тот же платёж другим текстом → повторно не зачисляется');
  }
  // 3. нет заявки на сумму
  { const db = makeDb(), log = { saves: 0, alerts: [] }; topup(db, 't1', 20.37);
    const e = await run(db, 'Пополнение +25.00 TJS', deps(log)); assert.strictEqual(e.status, 'no_match'); assert.strictEqual(db.topups[0].status, 'pending'); assert.ok(log.alerts.length === 1); ok('чужая сумма → не зачисляется, админ предупреждён'); }
  // 4. списание не зачисляем
  { const db = makeDb(), log = { saves: 0, alerts: [] }; topup(db, 't1', 20.37);
    const e = await run(db, 'Списание 20.37 TJS. Покупка', deps(log)); assert.strictEqual(e.status, 'ignored'); assert.strictEqual(db.topups[0].status, 'pending'); ok('списание с такой же суммой → игнорируется'); }
  // 5. просроченная заявка
  { const db = makeDb(), log = { saves: 0, alerts: [] }; topup(db, 't1', 20.37, { createdAt: new Date(Date.now() - 5 * 3600 * 1000).toISOString() });
    const e = await run(db, 'Пополнение +20.37 TJS', deps(log)); assert.strictEqual(e.status, 'no_match'); ok('заявка старше окна (180 мин) → автоматом не зачисляется'); }
  // 6. чековая заявка (не amount_match) не зачисляется автоматом
  { const db = makeDb(), log = { saves: 0, alerts: [] }; topup(db, 't1', 50, { verificationMethod: 'receipt' });
    const e = await run(db, 'Пополнение +50.00 TJS', deps(log)); assert.strictEqual(e.status, 'no_match'); ok('заявка с чеком (круглая сумма) → автоматом не трогаем'); }
  // 7. две заявки на одну сумму → неоднозначно
  { const db = makeDb(), log = { saves: 0, alerts: [] }; topup(db, 't1', 20.37); topup(db, 't2', 20.37);
    const e = await run(db, 'Пополнение +20.37 TJS', deps(log)); assert.strictEqual(e.status, 'ambiguous'); assert.ok(db.topups.every(t => t.status === 'pending')); ok('две заявки на одну сумму → ничего не зачисляем, ручной выбор'); }
  // 8. сумма выше лимита
  { const db = makeDb(), log = { saves: 0, alerts: [] }; topup(db, 't1', 800.11);
    const e = await run(db, 'Пополнение +800.11 TJS', deps(log)); assert.strictEqual(e.status, 'needs_review'); assert.strictEqual(db.topups[0].status, 'pending'); ok('сумма больше лимита → только вручную'); }
  // 9. остаток, совпавший с суммой заявки, не считается платежом
  { const db = makeDb(), log = { saves: 0, alerts: [] }; topup(db, 't1', 1250.00 - 1000);
    const e = await run(db, 'Пополнение +10.55 TJS. Остаток 250.00 TJS', deps(log)); assert.notStrictEqual(e.status, 'credited'); assert.strictEqual(db.topups[0].status, 'pending'); ok('число из «Остаток…» не принимается за платёж'); }
  // 10. уникальность сумм
  { const db = makeDb(); const seen = new Set();
    for (let i = 0; i < 60; i++) { const a = P.generateUniqueAmount(db, 20); assert.ok(!seen.has(P.toDirams(a)), 'повтор суммы ' + a); seen.add(P.toDirams(a)); topup(db, 'g' + i, a); assert.ok(a > 20 && a < 21 && Math.round((a % 1) * 100) % 100 !== 0 && Math.round((a % 1) * 100) !== 99); }
    ok('60 заявок подряд — все суммы уникальны, дирамы 01–98'); }
  // 11. секрет
  assert.ok(P.secretMatches('test-secret-123')); assert.ok(!P.secretMatches('wrong')); assert.ok(!P.secretMatches('')); assert.ok(!P.secretMatches(undefined)); ok('проверка секрета: верный проходит, неверный/пустой — нет');
  // 12. способы оплаты
  assert.deepStrictEqual(P.getPayMethods().map(m => m.id), ['alif', 'dc']); assert.ok(P.getPayMethods().every(m => m.auto)); ok('банки настроены → на сайте два способа с автозачислением: Alif и Душанбе Сити');
  const keepA = process.env.PAY_ALIF_CARD_NUMBER, keepD = process.env.PAY_DC_CARD_NUMBER;
  delete process.env.PAY_ALIF_CARD_NUMBER; delete process.env.PAY_DC_CARD_NUMBER;
  assert.ok(P.getPayMethods().every(m => !m.auto)); ok('банки не настроены → прежние DC Wallet / Alif Mobi (ручное подтверждение)');
  process.env.PAY_ALIF_CARD_NUMBER = keepA; process.env.PAY_DC_CARD_NUMBER = keepD;
  // 12б. карта СМС определяет банк и защищает от чужой карты
  { const db = makeDb(), log = { saves: 0, alerts: [] }; topup(db, 't1', 20.37, { method: 'alif' });
    const e = await run(db, '29-11-2026 16:14\nПополнение карты\nСумма: 20.37\nКарта: *2676\nОстаток: 50.00', deps(log));
    assert.strictEqual(e.status, 'credited'); assert.strictEqual(e.bank, 'alif'); ok('СМС Alif (*2676) на заявку «Alif» → зачислено, банк определён'); }
  { const db = makeDb(), log = { saves: 0, alerts: [] }; topup(db, 't1', 20.37, { method: 'dc' });
    const e = await run(db, 'Пополнение карты\nСумма: 20.37\nКарта: *2676\nОстаток: 50.00', deps(log));
    assert.strictEqual(e.status, 'no_match'); assert.strictEqual(db.topups[0].status, 'pending'); assert.ok(e.reason.includes('Alif')); ok('деньги пришли на Alif, а заявка была на Душанбе Сити → не зачисляем, ручная проверка'); }
  { const db = makeDb(), log = { saves: 0, alerts: [] }; topup(db, 't1', 20.37, { method: 'alif' });
    const e = await run(db, 'Пополнение карты\nСумма: 20.37\nКарта: *9999\nОстаток: 50.00', deps(log));
    assert.strictEqual(e.status, 'ignored'); assert.strictEqual(db.topups[0].status, 'pending'); ok('СМС по ДРУГОЙ карте владельца (*9999) → игнорируется, не зачисляется'); }
  { const db = makeDb(), log = { saves: 0, alerts: [] }; topup(db, 't1', 10.10, { method: 'alif' });
    const e = await run(db, '29-11-2026 19:15\nСписание с карты\nСумма: 10.10\nКарта: *2676\nОстаток: 0.93', deps(log));
    assert.strictEqual(e.status, 'ignored'); assert.strictEqual(db.topups[0].status, 'pending'); ok('настоящее СМС «Списание с карты» на ту же сумму → не зачисляется'); }
  // 13. dry run
  { const db = makeDb(); topup(db, 't1', 33.21); const r = P.dryRun(db, 'Перевод получен 29.11.2026 12:05 на сумму 33.21 TJS'); assert.strictEqual(r.matches.length, 1); ok('пробный разбор находит заявку, ничего не меняя'); assert.strictEqual(db.topups[0].status, 'pending'); }

  { const db = makeDb(); topup(db, 't1', 20.37);
    assert.strictEqual(P.cancelTopup(db, 'u2', 't1').code, 404); ok('чужую заявку отменить нельзя');
    assert.ok(P.cancelTopup(db, 'u1', 't1').ok); assert.strictEqual(db.topups[0].status, 'cancelled'); ok('своя ожидающая заявка отменяется');
    assert.strictEqual(P.cancelTopup(db, 'u1', 't1').code, 409); ok('повторная отмена → отказ');
    const log = { saves: 0, alerts: [] }; const e = await run(db, 'Пополнение +20.37 TJS', deps(log)); assert.strictEqual(e.status, 'no_match'); ok('платёж на сумму отменённой заявки не зачисляется'); }
  assert.strictEqual(P.getPayMode({}), 'receipt'); assert.strictEqual(P.getPayMode({ settings: { paymentMode: 'auto' } }), 'auto'); ok('режим оплаты по умолчанию — «по чеку»');
  assert.deepStrictEqual(P.getPayMethods('receipt').map(m => m.id), ['dc', 'alif']); ok('режим «по чеку» → прежние DC/Alif');

  console.log(`\nПройдено проверок: ${passed}`);
})().catch(e => { console.error('✗ ПРОВАЛ:', e.message); process.exit(1); });
