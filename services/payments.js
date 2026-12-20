// Автоплатёж: приём уведомлений банка от телефона и зачисление по уникальной сумме.
//
// Схема: покупатель получает у нас точную сумму с дирамами (например 20.37) и переводит её на карту.
// Телефон (Android), на который приходит уведомление банка, пересылает текст на /api/payments/notify.
// Здесь мы достаём сумму, находим ОЖИДАЮЩУЮ заявку с точно такой же суммой и зачисляем её.
const crypto = require('crypto');
const { parseNotification, maskForStorage, normalize } = require('./paymentParser');

// ---------- Настройки из .env (читаются при каждом обращении, чтобы тесты могли их менять) ----------
function cfg() {
  const num = (v, d) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : d; };
  return {
    secret: process.env.PAYMENT_WEBHOOK_SECRET || '',
    // Заявка ждёт оплату столько минут; после этого платёж с такой суммой автоматически не зачисляется
    windowMin: num(process.env.PAY_MATCH_WINDOW_MIN, 180),
    // Больше этой суммы — не зачисляем сами, а отправляем на ручную проверку
    autoMax: num(process.env.PAY_AUTO_MAX_AMOUNT, 2000),
    dupWindowMs: 10 * 60 * 1000,
    offlineMin: num(process.env.PAY_DEVICE_OFFLINE_MIN, 30)
  };
}

// ---------- Банки, на которые принимаем деньги ----------
// Каждый банк включается заполнением PAY_<БАНК>_CARD_NUMBER в .env. Сейчас: ALIF (Alif Bank) и DC (Душанбе Сити).
// Банк узнаём по последним 4 цифрам карты из СМС («Карта: *2676») — так платёж на чужую карту не зачтётся.
const BANK_DEFS = [
  { id: 'alif', env: 'ALIF', title: 'Alif Bank', senders: ['alif'] },
  { id: 'dc', env: 'DC', title: 'Душанбе Сити', senders: ['dc', 'dushanbe', 'душанбе', 'dcity'] }
];
function banks() {
  return BANK_DEFS.map(d => {
    const e = n => process.env[`PAY_${d.env}_${n}`] || '';
    const number = e('CARD_NUMBER').replace(/\s+/g, '');
    const extra = e('SENDER').split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
    return {
      id: d.id, title: e('TITLE') || d.title, cardNumber: number, holder: e('CARD_HOLDER'), logoUrl: e('LOGO_URL') || null,
      last4: number.slice(-4), senders: [...d.senders, ...extra]
    };
  }).filter(b => b.cardNumber);
}
function getBank(id) { return banks().find(b => b.id === id) || null; }

// Доступные способы оплаты. Если банк настроен — работает автозачисление. Если ни один не настроен — прежние
// DC Wallet / Alif Mobi с ручным подтверждением (как было до автоплатежа).
// Режим оплаты, выбранный админом: 'receipt' — по чеку/вручную (по умолчанию), 'auto' — автоматическое зачисление
// Основной режим — автоматический: он включён сам, как только на сервере настроены секрет и карта.
// «По чеку» — запасной вариант: работает, если админ выбрал его вручную или автоплатёж ещё не настроен.
function getPayMode(db) {
  const m = db && db.settings && db.settings.paymentMode;
  if (m === 'receipt') return 'receipt';
  if (m === 'auto') return 'auto';
  return isAutoReady() ? 'auto' : 'receipt';
}
function isAutoReady() { return !!cfg().secret && banks().length > 0; }

// Реквизиты ручной оплаты, которые админ редактирует в «Настройки сайта» (ссылка оплаты, название, логотип, вкл/выкл)
function requisites(settings) {
  const r = (settings && settings.payRequisites) || {};
  const out = {};
  for (const id of ['alif', 'dc']) {
    const x = r[id];
    out[id] = x ? { enabled: x.enabled !== false, title: x.title || '', subtitle: x.subtitle || '', linkTemplate: x.linkTemplate || '', display: x.display || '', logo: x.logo || null, guides: Array.isArray(x.guides) ? x.guides : (x.guide ? [x.guide] : []) } : null;
  }
  return out;
}
function getPayMethods(mode = 'auto', settings = null) {
  const list = banks(); const req = requisites(settings);
  const logoOf = id => (req[id] && req[id].logo) || null;
  if (mode === 'auto' && list.length) {
    // Названия, подписи и «вкл/выкл» берутся из админки (Настройки сайта → Способы оплаты); если там пусто — из .env
    const on = list.filter(b => !(req[b.id] && req[b.id].enabled === false));
    return (on.length ? on : list).map(b => ({ id: b.id, title: (req[b.id] && req[b.id].title) || b.title, subtitle: (req[b.id] && req[b.id].subtitle) || 'Автозачисление', logo: b.logoUrl || logoOf(b.id), auto: true }));
  }
  const legacy = { dc: { title: 'DC Wallet', subtitle: 'Душанбе Сити' }, alif: { title: 'Alif Mobi', subtitle: 'Alif Bank' } };
  const res = [];
  for (const id of ['dc', 'alif']) {
    const r = req[id]; if (r && r.enabled === false) continue;
    res.push({ id, title: (r && r.title) || legacy[id].title, subtitle: (r && r.subtitle) || legacy[id].subtitle, logo: logoOf(id), auto: false });
  }
  return res.length ? res : ['dc', 'alif'].map(id => ({ id, ...legacy[id], logo: null, auto: false }));
}

// По последним 4 цифрам карты (надёжно) или имени отправителя (запасной вариант) понимаем, о каком банке уведомление
function detectBank({ cardLast4, sender, text }) {
  const list = banks();
  if (cardLast4) {
    const b = list.find(x => x.last4 === cardLast4);
    return b ? { bank: b, via: 'card' } : { bank: null, via: 'card', foreignCard: cardLast4 };
  }
  const hay = `${sender || ''}`.toLowerCase();
  const byS = hay && list.find(x => x.senders.some(t => hay.includes(t)));
  if (byS) return { bank: byS, via: 'sender' };
  const low = String(text || '').toLowerCase();
  const byT = list.find(x => x.senders.some(t => t.length >= 4 && low.includes(t)));
  return byT ? { bank: byT, via: 'text' } : { bank: null, via: null };
}

const toDirams = x => Math.round(Number(x) * 100);

// Заявки, которые можно сопоставить автоматически: ждут оплату, созданы по точной сумме, не просрочены
function eligiblePending(db, now = Date.now()) {
  const windowMs = cfg().windowMin * 60 * 1000;
  return (db.topups || []).filter(t =>
    t.status === 'pending' &&
    t.verificationMethod === 'amount_match' &&               // чековые заявки (сумма «круглая») автоматом не зачисляем
    now - new Date(t.createdAt).getTime() <= windowMs
  );
}

// Сумма с дирамами (1–98), которой нет ни у одной ожидающей заявки — любым способом (телефон один на все)
// Занятые суммы: живые заявки + отменённые/просроченные ещё 60 минут (перевод мог быть сделан прямо перед отменой,
// и иначе он достался бы следующему человеку с той же суммой)
function reservedAmounts(db, now = Date.now()) {
  const c = cfg(), cool = 60 * 60 * 1000, set = new Set();
  for (const t of (db.topups || [])) {
    if (t.verificationMethod !== 'amount_match') continue;
    const created = new Date(t.createdAt).getTime();
    const alive = t.status === 'pending' && now - created <= c.windowMin * 60 * 1000 + cool;
    const cancelled = t.status === 'cancelled' && t.cancelledAt && now - new Date(t.cancelledAt).getTime() <= cool;
    if (alive || cancelled) set.add(toDirams(t.amount));
  }
  return set;
}
function generateUniqueAmount(db, base, now = Date.now()) {
  const taken = reservedAmounts(db, now);
  const free = [];
  for (let d = 1; d <= 98; d++) {
    const a = Math.round((base + d / 100) * 100) / 100;
    if (!taken.has(toDirams(a))) free.push(a);
  }
  // Все 98 вариантов заняты — null (раньше выдавалась уже занятая сумма, и два человека получали одинаковую)
  return free.length ? free[Math.floor(Math.random() * free.length)] : null;
}

// ---------- Проверка секрета (постоянное время, чтобы не подбирали по времени ответа) ----------
function secretMatches(given) {
  const expected = cfg().secret;
  if (!expected || !given) return false;
  const a = crypto.createHash('sha256').update(String(given)).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

// ---------- Устройства (телефоны): последняя активность хранится в памяти ----------
const devices = new Map();   // имя → { lastSeen, lastNotifyAt, offlineAlerted }
function touchDevice(name, kind) {
  const key = String(name || 'phone').slice(0, 40);
  const d = devices.get(key) || { lastSeen: 0, lastNotifyAt: 0, offlineAlerted: false };
  d.lastSeen = Date.now();
  if (kind === 'notify') d.lastNotifyAt = Date.now();
  d.offlineAlerted = false;
  devices.set(key, d);
  return key;
}
function listDevices() {
  const off = cfg().offlineMin * 60 * 1000;
  return [...devices.entries()].map(([name, d]) => ({
    name, lastSeen: d.lastSeen ? new Date(d.lastSeen).toISOString() : null,
    lastNotifyAt: d.lastNotifyAt ? new Date(d.lastNotifyAt).toISOString() : null,
    online: Date.now() - d.lastSeen <= off
  }));
}
// Раз в минуту проверяем: если телефон, который раньше выходил на связь, замолчал — сообщаем админу один раз
function startWatchdog(notify) {
  const timer = setInterval(() => {
    const off = cfg().offlineMin * 60 * 1000;
    for (const [name, d] of devices) {
      if (!d.offlineAlerted && Date.now() - d.lastSeen > off) {
        d.offlineAlerted = true;
        notify(`⚠️ Телефон-приёмник «${name}» не выходит на связь больше ${cfg().offlineMin} мин. Автозачисление не работает — платежи придётся подтверждать вручную.`);
      }
    }
  }, 60 * 1000);
  timer.unref();
  return timer;
}

const esc = s => String(s ?? '').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const LOG_CAP = 500;

// ---------- Главная функция: обработать одно уведомление ----------
// deps: { approve(db, topupId, reviewer) → {ok|error}, save(), notify(text), id() } — подставляются снаружи (и в тестах)
async function processNotification({ db, text, device, sender, now = Date.now(), deps }) {
  const c = cfg();
  const parsed = parseNotification(text);
  const entry = {
    id: deps.id(), receivedAt: new Date(now).toISOString(), device: device || 'phone',
    textMasked: maskForStorage(text), direction: parsed.direction, cardLast4: parsed.cardLast4 || null, bank: null,
    candidates: parsed.candidates.map(x => x.amount), amount: null, status: '', reason: '', topupId: null, userId: null
  };
  if (!Array.isArray(db.paymentNotifications)) db.paymentNotifications = [];
  const log = db.paymentNotifications;

  // 1) Дубль: СМС и push об одном платеже приходят оба — второй не обрабатываем
  const fingerprint = crypto.createHash('sha1').update(normalize(text).toLowerCase().replace(/\s+/g, '')).digest('hex');
  entry.fingerprint = fingerprint;
  const dup = log.find(e => e.fingerprint === fingerprint && now - new Date(e.receivedAt).getTime() <= c.dupWindowMs && e.status !== 'duplicate');
  if (dup) { entry.status = 'duplicate'; entry.reason = 'такое уведомление уже было обработано'; entry.amount = dup.amount; return finish(entry); }

  // 2) Списание, а не поступление
  if (parsed.direction === 'debit') { entry.status = 'ignored'; entry.reason = 'похоже на списание, а не поступление'; return finish(entry); }

  // 3) Суммы не найдено
  if (!parsed.candidates.length) { entry.status = 'no_amount'; entry.reason = 'в тексте не найдена сумма'; return finish(entry); }

  // 3б) Какая карта/банк? Если банки настроены, а уведомление про другую карту — игнорируем (у владельца SIM могут быть и другие карты)
  const det = detectBank({ cardLast4: parsed.cardLast4, sender, text });
  const configured = banks().length > 0;
  if (det.bank) entry.bank = det.bank.id;
  if (configured && det.via === 'card' && !det.bank) {
    entry.status = 'ignored'; entry.reason = `уведомление по другой карте (*${parsed.cardLast4}), её нет среди настроенных`;
    return finish(entry);
  }

  // 4) Ищем ожидающую заявку с точно такой суммой (перебираем кандидатов от самого вероятного)
  const pending = eligiblePending(db, now);
  const hits = new Map();   // topupId → topup
  let matchedAmount = null;
  for (const cand of parsed.candidates) {
    const found = pending.filter(t => toDirams(t.amount) === toDirams(cand.amount));
    if (found.length) { found.forEach(t => hits.set(t.id, t)); matchedAmount = matchedAmount ?? cand.amount; }
  }
  entry.amount = matchedAmount ?? parsed.candidates[0].amount;

  if (hits.size === 0) {
    entry.status = 'no_match';
    entry.reason = 'нет ожидающей заявки на эту сумму (возможно, оплатили другую сумму или заявка просрочена)';
    return finish(entry, true);
  }
  if (hits.size > 1) {
    entry.status = 'ambiguous';
    entry.reason = `под эту сумму подходит несколько заявок (${hits.size}) — выберите вручную`;
    return finish(entry, true);
  }

  const topup = [...hits.values()][0];
  entry.topupId = topup.id; entry.userId = topup.userId;

  // 4б) Заявка создана для одного банка, а деньги пришли на карту другого — не зачисляем автоматически
  const want = det.bank && topup.method && topup.method !== det.bank.id ? getBank(topup.method) : null;
  // Если Alif и DC настроены на ОДНУ карту (одинаковые последние 4 цифры) — это не ошибка, зачисляем
  if (want && want.last4 !== det.bank.last4 && configured) {
    entry.status = 'no_match';
    entry.reason = `платёж пришёл на ${det.bank.title}, а заявка создана для «${want ? want.title : topup.method}» — подтвердите вручную`;
    return finish(entry, true);
  }

  // 5) Слишком крупная сумма — только вручную
  if (topup.amount > c.autoMax) {
    entry.status = 'needs_review';
    entry.reason = `сумма больше лимита автозачисления (${c.autoMax}) — подтвердите вручную`;
    return finish(entry, true);
  }

  // 6) Зачисляем той же функцией, что и ручное подтверждение (бонусы, рефералы, VIP — всё как обычно).
  // Запись в журнал кладём ДО зачисления: approve сохраняет всю базу одним разом, вместе с журналом.
  entry.status = 'credited'; entry.reason = 'зачислено автоматически';
  log.unshift(entry);
  if (log.length > LOG_CAP) log.length = LOG_CAP;
  const result = await deps.approve(db, topup.id, 'system:auto-payment');
  if (result && result.error) {
    entry.status = 'error'; entry.reason = result.error;
    await deps.save();
    deps.notify(`⚠️ <b>Автозачисление не удалось</b>\nСумма: ${entry.amount}\nПричина: ${esc(result.error)}`);
    return entry;
  }
  deps.notify(`✅ <b>Автозачисление</b>\nСумма: <b>${entry.amount} сомони</b>\nПользователь: ${esc(result?.user?.name || '—')} (${esc(result?.user?.phone || '—')})`);
  return entry;

  // Общий выход для всех случаев, кроме успешного зачисления
  async function finish(e, alert) {
    log.unshift(e);
    if (log.length > LOG_CAP) log.length = LOG_CAP;
    await deps.save();
    if (alert) deps.notify(`🔔 <b>Платёж требует внимания</b> (${e.status})\nСумма: ${e.amount ?? '—'}\n${esc(e.reason)}\nТекст: ${esc(e.textMasked)}`);
    return e;
  }
}

// Пробный разбор без каких-либо действий — для кнопки «Проверить текст» в админке
function dryRun(db, text, now = Date.now()) {
  const parsed = parseNotification(text);
  const pending = eligiblePending(db, now);
  const matches = [];
  for (const cand of parsed.candidates) {
    for (const t of pending) if (toDirams(t.amount) === toDirams(cand.amount)) matches.push({ topupId: t.id, amount: t.amount, userId: t.userId });
  }
  const det = detectBank({ cardLast4: parsed.cardLast4, text });
  return { direction: parsed.direction, cardLast4: parsed.cardLast4, bank: det.bank ? { id: det.bank.id, title: det.bank.title } : null, foreignCard: det.foreignCard || null,
    candidates: parsed.candidates, excluded: parsed.excluded, matches, windowMin: cfg().windowMin, autoMax: cfg().autoMax };
}

// Отмена пользователем своей ожидающей заявки на пополнение
function cancelTopup(db, userId, topupId) {
  const t = (db.topups || []).find(x => x.id === topupId && x.userId === userId);
  if (!t) return { error: 'Заявка не найдена', code: 404 };
  if (t.status !== 'pending') return { error: 'Заявка уже обработана — отменить нельзя', code: 409 };
  t.status = 'cancelled'; t.cancelledAt = new Date().toISOString();
  return { ok: true, topup: t };
}

module.exports = { requisites, reservedAmounts, getPayMode, isAutoReady, cancelTopup, cfg, banks, getBank, detectBank, getPayMethods, eligiblePending, generateUniqueAmount, secretMatches, touchDevice, listDevices, startWatchdog, processNotification, dryRun, toDirams };
