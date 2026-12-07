// Запуск: node tests/paymentParser.test.js   (без зависимостей)
const assert = require('assert');
const { parseNotification, maskForStorage } = require('../services/paymentParser');

let n = 0;
function t(name, text, expect) {
  const r = parseNotification(text);
  try {
    if (expect.best !== undefined) assert.strictEqual(r.candidates[0]?.amount, expect.best, 'сумма');
    if (expect.none) assert.strictEqual(r.candidates.length, 0, 'не должно быть сумм');
    if (expect.dir) assert.strictEqual(r.direction, expect.dir, 'направление');
    n++; console.log('✓', name);
  } catch (e) { console.error('✗', name, '\n   ', e.message, '\n   разбор:', JSON.stringify(r)); process.exitCode = 1; }
}

t('простое пополнение', 'Пополнение карты: +20.37 TJS. Остаток 1250.00 TJS', { best: 20.37, dir: 'credit' });
t('остаток раньше суммы', 'Баланс: 1250.00 сомони. Зачислено 15.43 сомони', { best: 15.43, dir: 'credit' });
t('запятая и сом.', 'Поступление 10,00 сом. от ИВАН И.', { best: 10, dir: 'credit' });
t('дата и время не сумма', 'Перевод получен 29.11.2026 12:05 на сумму 33.21 TJS', { best: 33.21, dir: 'credit' });
t('дата без года', '28.11 12:05 Пополнение +45.10 TJS', { best: 45.1, dir: 'credit' });
t('списание не засчитывается', 'Списание 20.37 TJS. Покупка в магазине', { best: 20.37, dir: 'debit' });
t('тысячи с пробелом', 'Зачислено 1 250.45 TJS на карту', { best: 1250.45, dir: 'credit' });
t('одна цифра после точки', 'Поступило 20.3 сомони', { best: 20.3, dir: 'credit' });
t('нет суммы', 'Ваш код подтверждения 4521', { none: true });
t('номер карты не сумма', 'Карта 8600 1234 5678 9012 пополнена на 12.50 TJS', { best: 12.5, dir: 'credit' });
t('комиссия исключается', 'Перевод получен 50.12 TJS. Комиссия 0.50 TJS. Остаток 300.00', { best: 50.12, dir: 'credit' });
t('английский текст', 'Credit: TJS 77.77 received. Balance: TJS 900.00', { best: 77.77, dir: 'credit' });


// ===== НАСТОЯЩИЕ СМС от alif.bank (скриншоты пользователя) =====
const alif = [
  ['Alif: пополнение 30.00', '29-11-2026 16:14\nПополнение карты\nСумма: 30.00\nКарта: *2676\nОстаток: 30.04', { best: 30, dir: 'credit', card: '2676' }],
  ['Alif: списание 29.01', '29-11-2026 16:20\nСписание с карты\nСумма: 29.01\nКарта: *2676\nОстаток: 1.03', { best: 29.01, dir: 'debit', card: '2676' }],
  ['Alif: пополнение 10.00 (остаток 11.03 не платёж)', '29-11-2026 16:23\nПополнение карты\nСумма: 10.00\nКарта: *2676\nОстаток: 11.03', { best: 10, dir: 'credit', card: '2676', only: 1 }],
  ['Alif: списание 10.10', '29-11-2026 19:15\nСписание с карты\nСумма: 10.10\nКарта: *2676\nОстаток: 0.93', { best: 10.1, dir: 'debit', card: '2676' }]
];
for (const [name, text, e] of alif) {
  t(name, text, e);
  const r = parseNotification(text);
  try { assert.strictEqual(r.cardLast4, e.card, 'последние 4 цифры карты'); if (e.only) assert.strictEqual(r.candidates.length, e.only, 'ровно одна сумма (остаток не в счёт)'); n++; console.log('  ✓ карта *' + r.cardLast4 + (e.only ? ', остаток исключён' : '')); }
  catch (er) { console.error('  ✗', name, er.message, JSON.stringify(r)); process.exitCode = 1; }
}
t('Alif: пополнение с дирамами', '30-11-2026 10:05\nПополнение карты\nСумма: 20.37\nКарта: *2676\nОстаток: 1020.41', { best: 20.37, dir: 'credit' });

const masked = maskForStorage('Карта 8600123456789012 пополнена на 12.50 TJS, тел +992900000000');
assert.ok(!masked.includes('8600123456789012') && masked.includes('12.50'), 'маскировка номеров');
n++; console.log('✓ маскировка длинных номеров:', masked);
console.log(`\nПройдено проверок: ${n}`);
