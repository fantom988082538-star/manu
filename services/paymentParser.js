// Разбор текста уведомления банка (СМС или push) для автоплатежа.
// Чистые функции, без зависимостей — их можно проверять на примерах (см. tests/paymentParser.test.js).
//
// Задача: из текста вроде «Пополнение карты: +20.37 TJS. Остаток 1250.00 TJS. 29.11.2026 12:05»
// достать именно СУММУ ПОСТУПЛЕНИЯ (20.37), а не остаток, дату или время, и понять, что это
// поступление, а не списание.

// Слова, по которым понимаем направление. Можно расширить без правки кода через .env:
// PAY_CREDIT_WORDS и PAY_DEBIT_WORDS (через запятую, регистр не важен).
const BASE_CREDIT = [
  'пополнен', 'зачисл', 'поступил', 'поступлен', 'получен', 'получил', 'входящ', 'перевод от', 'перевод получен',
  'credit', 'credited', 'received', 'incoming', 'deposit', 'top up', 'topup',
  'ворид шуд', 'воридшав', 'қабул шуд', 'гирифт', 'пур шуд', 'зиёд шуд'
];
const BASE_DEBIT = [
  'списан', 'списани', 'снят', 'снятие', 'покупк', 'расход', 'отправлен', 'вы оплатили', 'оплата услуг',
  'debit', 'debited', 'withdraw', 'purchase', 'sent to', 'charged',
  'кам шуд', 'баровард', 'харид'
];

function extraWords(name) {
  return (process.env[name] || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
}
function words(base, envName) { return base.concat(extraWords(envName)); }
function hasAny(text, list) { const t = text.toLowerCase(); return list.some(w => t.includes(w)); }

function normalize(text) {
  return String(text ?? '')
    .replace(/[\u00a0\u202f\u2009]/g, ' ')   // неразрывные пробелы
    .replace(/\s+/g, ' ')
    .trim();
}

// Убираем даты и время, чтобы «29.11» или «12.05» не приняли за сумму
function stripDatesTimes(s) {
  return s
    .replace(/\b\d{1,2}[./-]\d{1,2}[./-]\d{2,4}\b/g, ' ')
    .replace(/\b\d{4}[./-]\d{1,2}[./-]\d{1,2}\b/g, ' ')
    .replace(/\b\d{1,2}:\d{2}(?::\d{2})?\b/g, ' ');
}

const AMOUNT_RE = /(?<![\d.,])(\d{1,3}(?: \d{3})+|\d+)[.,](\d{1,2})(?!\d)/g;
const CURRENCY_AFTER = /^\s*(сомони|сомон|сом\b|смн|somoni|tjs|тjs|tjs\b|с\.|c\.)/i;
const BALANCE_BEFORE = /(остаток|остатк|баланс|balance|доступно|available|комисс|fee|лимит|limit|итого на сч[её]т|боқимонда|бақия)[^\d]{0,28}$/i;
const CREDIT_BEFORE = /(пополнен|зачисл|поступ|получ|перевод|сумма|amount|credit|received|deposit)[^\d]{0,30}$/i;

// Возвращает все числа вида «NN.NN», похожие на сумму, с оценкой уверенности.
function findAmounts(raw) {
  const text = stripDatesTimes(normalize(raw));
  const out = [];
  let m;
  AMOUNT_RE.lastIndex = 0;
  while ((m = AMOUNT_RE.exec(text)) !== null) {
    const intPart = m[1].replace(/ /g, '');
    const frac = m[2].length === 1 ? m[2] + '0' : m[2];       // «20.3» → 20.30
    const amount = Number(`${intPart}.${frac}`);
    if (!Number.isFinite(amount) || amount <= 0) continue;
    const before = text.slice(Math.max(0, m.index - 40), m.index);
    const after = text.slice(m.index + m[0].length, m.index + m[0].length + 14);

    let score = 0;
    if (BALANCE_BEFORE.test(before)) { out.push({ amount, score: -10, excluded: 'остаток/комиссия' }); continue; }
    if (CURRENCY_AFTER.test(after)) score += 3;
    if (/сумма\s*:?\s*$/i.test(before) || /amount\s*:?\s*$/i.test(before)) score += 4;   // «Сумма: 30.00»
    if (/[+]\s*$/.test(before)) score += 2;
    if (CREDIT_BEFORE.test(before)) score += 2;
    // «28.11» без валюты и без ключевых слов — скорее всего дата без года
    if (score === 0 && /^\d{1,2}[.,]\d{1,2}$/.test(m[0])) {
      const [a, b] = m[0].split(/[.,]/).map(Number);
      if (a >= 1 && a <= 31 && b >= 1 && b <= 12) { out.push({ amount, score: -5, excluded: 'похоже на дату' }); continue; }
    }
    out.push({ amount, score, excluded: null });
  }
  return out;
}

// Последние 4 цифры карты из текста: «Карта: *2676», «карта ****2676», «card …2676»
function findCardLast4(text) {
  const m = /(?:карта|карты|карту|card|корт)\s*[:№-]?\s*[*•x×.…]*\s*(\d{4})(?!\d)/i.exec(text);
  return m ? m[1] : null;
}

function parseNotification(raw) {
  const text = normalize(raw);
  const credit = hasAny(text, words(BASE_CREDIT, 'PAY_CREDIT_WORDS'));
  const debit = hasAny(text, words(BASE_DEBIT, 'PAY_DEBIT_WORDS'));
  // Поступление, если есть «пополнение…» слова; списание — только если есть «списание…» и НЕТ слов поступления
  const direction = credit ? 'credit' : (debit ? 'debit' : 'unknown');
  const all = findAmounts(text);
  const candidates = all.filter(c => c.excluded === null)
    .sort((a, b) => b.score - a.score)
    .map(c => ({ amount: c.amount, score: c.score }));
  return { text, direction, cardLast4: findCardLast4(text), candidates, excluded: all.filter(c => c.excluded).map(c => ({ amount: c.amount, why: c.excluded })) };
}

// Маскируем длинные числа (номера карт/счетов/телефонов) перед сохранением в журнал
function maskForStorage(raw, maxLen = 600) {
  return normalize(raw).replace(/\d[\d ]{8,}\d/g, s => {
    const digits = s.replace(/\s/g, '');
    return digits.length >= 10 ? '…' + digits.slice(-4) : s;   // суммы короче 10 цифр не трогаем
  }).slice(0, maxLen);
}

module.exports = { parseNotification, findAmounts, findCardLast4, maskForStorage, normalize };
