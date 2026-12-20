const express = require('express');
const multer = require('multer');
const { v4: uuid } = require('uuid');
const { readDB, writeDB } = require('../services/db');
const { saveFile, readFile, checksumOf } = require('../services/fileStorage');
const { requireAuth, requireRole } = require('../middleware/auth');
const { notifyAdminWithButtons } = require('../services/telegram');
const { approveTopup, rejectTopup } = require('../services/actions');
const { vipPriceFor, isValidVipPercent } = require('../services/vipPricing');
const Pay = require('../services/payments');

const router = express.Router();

// Минимальная сумма обычного пополнения баланса (не относится к VIP/поддержке —
// у VIP сумма фиксирована сеткой, донат "Поддержать" может быть любым).
const MIN_TOPUP_AMOUNT = 10;

// --- Оплата по точной сумме (DC Wallet / Alif Mobi), без чека ---
// Вместо "введи сумму → заплати → пришли скриншот", каждому запросу выдаётся
// СВОЯ уникальная сумма с дирамами (например 20.37 вместо 20) и готовая
// ссылка на оплату с уже подставленными реквизитами и этой суммой. Админ
// потом просто сверяет точную сумму с тем, что реально пришло на DC/Alif —
// скриншот не нужен, два одинаковых "20.37" от разных людей одновременно
// не возникнет (проверяем на совпадение среди уже ожидающих заявок).
const PAY_LINK_CONFIG = {
  dc: {
    title: 'Душанбе Сити (DC Wallet)',
    account: process.env.DC_PAY_ACCOUNT || '988082528',
    code: process.env.DC_PAY_CODE || 'MS855',
    f1: process.env.DC_PAY_F1 || '434',
    buildUrl(amount) {
      return `https://pay.dc.tj/?a=${this.account}&s=${amount}&c=${this.code}&f1=${this.f1}`;
    }
  },
  alif: {
    title: 'Alif Mobi',
    card: process.env.ALIF_PAY_CARD || '4444888814494203',
    buildUrl(amount) {
      return `https://alifmobi.page.link/transfers?type=toCard&account=${this.card}&amount=${amount}`;
    }
  }
};

// Уникальную сумму подбирает services/payments.js: она не должна совпадать с суммой ни одной ожидающей заявки
// (любым способом) — телефон-приёмник один на все способы, и по сумме мы понимаем, чей это платёж.

router.post('/pay-link', requireAuth, async (req, res) => {
  const { method, baseAmount, purpose, vipPercent } = req.body;
  const payCfg = Pay.cfg();
  const db0 = await readDB();
  const payMode = Pay.getPayMode(db0);
  if (!Pay.getPayMethods(payMode, db0.settings).some(m => m.id === method)) return res.status(400).json({ error: 'Выберите способ оплаты' });
  const bank = payMode === 'auto' ? Pay.getBank(method) : null;                      // настроенный банк с автозачислением (или null — тогда прежний способ)
  const config = bank
    ? { title: bank.title, buildUrl: null }
    : PAY_LINK_CONFIG[method];
  if (!config) return res.status(400).json({ error: 'Выберите способ оплаты' });

  const normalizedPurpose = ['support', 'vip'].includes(purpose) ? purpose : 'balance';
  let base = Number(baseAmount);
  let vipPercentNum = null;

  if (normalizedPurpose === 'vip') {
    vipPercentNum = Number(vipPercent);
    if (!isValidVipPercent(vipPercentNum)) {
      return res.status(400).json({ error: 'Некорректный уровень VIP (допустимо 1–10)' });
    }
    base = vipPriceFor(vipPercentNum);
  }

  if (!base || base <= 0) return res.status(400).json({ error: 'Укажите сумму' });
  if (normalizedPurpose === 'balance' && base < MIN_TOPUP_AMOUNT) {
    return res.status(400).json({ error: `Минимальная сумма пополнения — ${MIN_TOPUP_AMOUNT} сомони` });
  }

  const db = await readDB();

  // Не даём одному человеку занять все «хвосты» дирамов и завалить вас уведомлениями
  const myPending = db.topups.filter(t => t.userId === req.user.id && t.status === 'pending' && t.verificationMethod === 'amount_match').length;
  if (myPending >= 3) return res.status(429).json({ error: 'У вас уже есть 3 неоплаченные заявки. Оплатите или отмените их.' });

  // Уникальная сумма с дирамами теперь и в режиме «по чеку»: вы по ней сразу видите, чей это перевод
  const amount = Pay.generateUniqueAmount(db, base);
  if (amount === null) return res.status(503).json({ error: 'Сейчас много заявок на эту сумму. Попробуйте через несколько минут или выберите другую сумму.' });
  const rq = payMode === 'receipt' ? Pay.requisites(db.settings)[method] : null;

  const topup = {
    id: uuid(),
    userId: req.user.id,
    amount,
    purpose: normalizedPurpose,
    vipPercent: vipPercentNum,
    method,
    verificationMethod: 'amount_match',
    receiptImage: null,
    checksum: null,
    status: 'pending',
    reviewedBy: null,
    reviewedAt: null,
    rejectReason: null,
    createdAt: new Date().toISOString()
  };
  db.topups.push(topup);
  await writeDB(db);

  const user = db.users.find(u => u.id === req.user.id);
  const purposeLabel = normalizedPurpose === 'vip' ? `VIP ${vipPercentNum}%`
    : normalizedPurpose === 'support' ? 'Поддержка администрации'
    : 'Пополнение баланса';
  notifyAdminWithButtons(
    `💰 <b>Новая заявка (${purposeLabel})</b>\n` +
    `Пользователь: ${user?.name || '—'} (${user?.phone || '—'})\n` +
    `Способ: ${config.title}\n` +
    `Точная сумма для сверки: <b>${amount} сомони</b>` +
    (bank ? '\n🤖 Ожидается автозачисление — подтверждать вручную не нужно.' : '\n👀 Проверьте в банке перевод на эту точную сумму и нажмите кнопку.'),
    [[
      { text: '✅ Подтвердить', callback_data: `topup_approve:${topup.id}` },
      { text: '❌ Отклонить', callback_data: `topup_reject:${topup.id}` }
    ]]
  );

  if (payMode === 'receipt') {
    let payUrl = null;
    if (rq && rq.linkTemplate) payUrl = rq.linkTemplate.split('{amount}').join(String(amount));
    else if (config.buildUrl) payUrl = config.buildUrl(amount);
    return res.json({
      manual: true, id: topup.id, method, amount, purpose: normalizedPurpose, vipPercent: vipPercentNum, payUrl,
      requisite: rq && rq.display ? rq.display : null, title: (rq && rq.title) || config.title, guides: (rq && rq.guides) || [],
      expiresAt: new Date(Date.parse(topup.createdAt) + payCfg.windowMin * 60 * 1000).toISOString()
    });
  }

  res.json({
    id: topup.id, amount, method,
    payUrl: config.buildUrl ? config.buildUrl(amount) : null,
    card: bank ? { number: bank.cardNumber, holder: bank.holder, bank: bank.title, id: bank.id, logo: bank.logoUrl } : null,
    expiresAt: new Date(Date.parse(topup.createdAt) + payCfg.windowMin * 60 * 1000).toISOString(),
    guides: ((Pay.requisites(db.settings) || {})[method] || {}).guides || [],
    auto: !!bank
  });
});

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 }, // 5 МБ — чек хранится файлом на диске, не в базе
  fileFilter: (req, file, cb) => {
    const ok = ['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype);
    cb(ok ? null : new Error('Разрешены только изображения (jpg, png, webp)'), ok);
  }
});

router.post('/', requireAuth, upload.single('receipt'), async (req, res) => {
  // В режиме «автоматически» пополнение по чеку отключено (переключатель в админке → Настройки сайта)
  if (Pay.getPayMode(await readDB()) === 'auto') return res.status(403).json({ error: 'Пополнение по чеку отключено. Оплатите переводом на карту: зачисление автоматическое.' });
  const { amount, purpose, vipPercent, topupId: linkedId } = req.body;
  if (!req.file) return res.status(400).json({ error: 'Прикрепите скриншот или фото чека' });

  // Чек к уже созданной заявке с уникальной суммой: новая заявка не создаётся, сумма остаётся прежней
  if (linkedId) {
    const dbL = await readDB();
    const tp = dbL.topups.find(t => t.id === linkedId && t.userId === req.user.id);
    if (!tp) return res.status(404).json({ error: 'Заявка не найдена' });
    if (tp.status !== 'pending') return res.status(409).json({ error: 'Заявка уже обработана' });
    const sum = checksumOf(req.file.buffer);
    if (dbL.topups.find(t => t.checksum === sum)) return res.status(409).json({ error: 'Этот чек уже был использован ранее' });
    tp.receiptImage = saveFile(req.file.buffer, 'receipts', tp.id, req.file.mimetype);
    tp.checksum = sum;
    await writeDB(dbL);
    const u = dbL.users.find(x => x.id === req.user.id);
    notifyAdminWithButtons(
      `📎 <b>К заявке приложен чек</b>\nПользователь: ${u?.name || '—'} (${u?.phone || '—'})\nТочная сумма: <b>${tp.amount} сомони</b>`,
      [[{ text: '✅ Подтвердить', callback_data: `topup_approve:${tp.id}` }, { text: '❌ Отклонить', callback_data: `topup_reject:${tp.id}` }]]
    );
    return res.json({ ok: true, id: tp.id, status: tp.status });
  }

  // Плашки "Поддержать администрацию" и "VIP" используют этот же эндпоинт
  // (тот же чек + ручное подтверждение админом), с purpose='support'/'vip'.
  // Без purpose (или с любым другим значением) — обычное пополнение баланса,
  // поведение не отличается от того, что было раньше.
  const normalizedPurpose = ['support', 'vip'].includes(purpose) ? purpose : 'balance';

  let amountNum = Number(amount);
  let vipPercentNum = null;

  if (normalizedPurpose === 'vip') {
    vipPercentNum = Number(vipPercent);
    if (!isValidVipPercent(vipPercentNum)) {
      return res.status(400).json({ error: 'Некорректный уровень VIP (допустимо 1–10)' });
    }
    // Сумма для VIP — строго по фиксированной сетке (ТЗ п.16), фронту не доверяем
    amountNum = vipPriceFor(vipPercentNum);
  }

  if (!amountNum || amountNum <= 0) return res.status(400).json({ error: 'Укажите сумму пополнения' });
  if (normalizedPurpose === 'balance' && amountNum < MIN_TOPUP_AMOUNT) {
    return res.status(400).json({ error: `Минимальная сумма пополнения — ${MIN_TOPUP_AMOUNT} сомони` });
  }

  const checksum = checksumOf(req.file.buffer);
  const db = await readDB();
  const duplicate = db.topups.find(t => t.checksum === checksum);
  if (duplicate) {
    return res.status(409).json({ error: 'Этот чек уже был использован ранее' });
  }

  const topupId = uuid();
  // Чек — файлом на диск (uploads/receipts/), не base64 в базе. Доступен
  // только через авторизованный админ-эндпоинт ниже, не отдаётся статикой
  // напрямую — это платёжные данные, не публичные фото объявлений.
  const receiptPath = saveFile(req.file.buffer, 'receipts', topupId, req.file.mimetype);

  const topup = {
    id: topupId,
    userId: req.user.id,
    amount: amountNum,
    purpose: normalizedPurpose,
    vipPercent: vipPercentNum,
    receiptImage: receiptPath, // относительный путь к файлу, не base64
    checksum,
    status: 'pending',
    reviewedBy: null,
    reviewedAt: null,
    rejectReason: null,
    createdAt: new Date().toISOString()
  };
  db.topups.push(topup);
  await writeDB(db);

  const user = db.users.find(u => u.id === req.user.id);
  const purposeLabel = normalizedPurpose === 'vip' ? `VIP ${vipPercentNum}%`
    : normalizedPurpose === 'support' ? 'Поддержка администрации'
    : 'Пополнение баланса';
  notifyAdminWithButtons(
    `💰 <b>Новая заявка (${purposeLabel})</b>\n` +
    `Пользователь: ${user?.name || '—'} (${user?.phone || '—'})\n` +
    `Сумма: <b>${amountNum} сомони</b>`,
    [[
      { text: '✅ Подтвердить', callback_data: `topup_approve:${topup.id}` },
      { text: '❌ Отклонить', callback_data: `topup_reject:${topup.id}` }
    ]]
  );

  res.json({ ...topup, receiptImage: undefined, checksum: undefined });
});

// Отмена своей ожидающей заявки (освобождает уникальную сумму)
router.post('/:id/cancel', requireAuth, async (req, res) => {
  const db = await readDB();
  const r = Pay.cancelTopup(db, req.user.id, req.params.id);
  if (r.error) return res.status(r.code).json({ error: r.error });
  await writeDB(db);
  res.json({ ok: true, status: 'cancelled' });
});

router.get('/', requireAuth, async (req, res) => {
  const db = await readDB();
  const mine = db.topups
    .filter(t => t.userId === req.user.id)
    .reverse()
    .map(({ checksum, receiptImage, ...safe }) => safe);
  res.json(mine);
});

router.get('/admin/list', requireAuth, requireRole('super_admin', 'checker_admin'), async (req, res) => {
  const db = await readDB();
  const status = req.query.status || 'pending';
  const list = db.topups
    .filter(t => status === 'all' || t.status === status)
    .reverse()
    .map(t => {
      const user = db.users.find(u => u.id === t.userId);
      return { ...t, hasReceipt: !!t.receiptImage, checksum: undefined, receiptImage: undefined, userName: user?.name, userPhone: user?.phone };
    });
  res.json(list);
});

// Само изображение чека — отдельным запросом, чтобы список заявок не тянул все картинки разом.
// Читаем файл с диска и отдаём как data-URI — формат ответа не поменялся,
// админ-панели на фронте ничего менять не нужно.
router.get('/admin/:id/receipt', requireAuth, requireRole('super_admin', 'checker_admin'), async (req, res) => {
  const db = await readDB();
  const topup = db.topups.find(t => t.id === req.params.id);
  if (!topup) return res.status(404).json({ error: 'Заявка не найдена' });
  if (!topup.receiptImage) return res.status(404).json({ error: 'Чек не найден' });

  const buffer = readFile(topup.receiptImage);
  if (!buffer) return res.status(404).json({ error: 'Файл чека не найден на диске' });
  const ext = topup.receiptImage.split('.').pop();
  const mimetype = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
  res.json({ image: `data:${mimetype};base64,${buffer.toString('base64')}` });
});

router.post('/admin/:id/approve', requireAuth, requireRole('super_admin', 'checker_admin'), async (req, res) => {
  const db = await readDB();
  const result = await approveTopup(db, req.params.id, req.user.id);
  if (result.error) return res.status(409).json({ error: result.error });
  res.json({ ok: true, newBalance: result.user.balance, bonusApplied: result.amountBonus });
});

router.post('/admin/:id/reject', requireAuth, requireRole('super_admin', 'checker_admin'), async (req, res) => {
  const { reason } = req.body;
  const db = await readDB();
  const result = await rejectTopup(db, req.params.id, req.user.id, reason);
  if (result.error) return res.status(409).json({ error: result.error });
  res.json({ ok: true });
});

module.exports = router;
