const express = require('express');
const multer = require('multer');
const bcrypt = require('bcryptjs');
const { readDB, writeDB, writeCollections, updatePersshopSettings } = require('../services/db');
const { requireAuth, requireRole } = require('../middleware/auth');
const { completeOrder, cancelOrder, resolveFailedSupplierOrder, applySupplierCompletion } = require('../services/actions');
const persshop = require('../services/persshop');
const catalogSync = require('../services/persshopCatalogSync');

const Pay = require('../services/payments');
const router = express.Router();
router.use(requireAuth);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 3 * 1024 * 1024 }, // 3 МБ — фото игры хранится в базе как base64, не разгоняем размер
  fileFilter: (req, file, cb) => {
    const ok = ['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype);
    cb(ok ? null : new Error('Разрешены только изображения (jpg, png, webp)'), ok);
  }
});

// --- Доступно: super_admin, checker_admin, manager ---

router.get('/orders', requireRole('super_admin', 'checker_admin', 'manager'), async (req, res) => {
  const db = await readDB();
  // Отдаём вместе с именем/телефоном покупателя — иначе в списке заказов
  // видно только UID игрока, а не то, кто из пользователей сайта заказал.
  const usersById = new Map(db.users.map(u => [u.id, u]));
  const orders = db.orders.slice().reverse().map(o => {
    const user = usersById.get(o.userId);
    return { ...o, userName: user?.name || null, userPhone: user?.phone || null };
  });
  res.json(orders);
});

router.post('/orders/:id/complete', requireRole('super_admin', 'checker_admin'), async (req, res) => {
  const db = await readDB();
  const result = await completeOrder(db, req.params.id, req.user.id);
  if (result.error) return res.status(409).json({ error: result.error });
  res.json(result.order);
});

router.post('/orders/:id/cancel', requireRole('super_admin', 'checker_admin'), async (req, res) => {
  const { reason } = req.body;
  const db = await readDB();
  const result = await cancelOrder(db, req.params.id, req.user.id, reason);
  if (result.error) return res.status(409).json({ error: result.error });
  res.json(result.order);
});

// Заказ Pers Shop, который упал по ошибке (чаще всего — не хватило нашего
// баланса на persshop.com). Админ либо выдал донат вручную и подтверждает
// это ("complete" — деньги спишутся у покупателя заново), либо отклоняет
// ("reject" — деньги остаются у покупателя, заказ просто закрывается).
/* ---------- Регионы игр: просмотр, ручная правка, обновление из Pers Shop ---------- */
const regionsRefresh = require('../services/regionsRefresh');
const { parseRegion: parseRegionOf, isPubliclyVisible: isVisibleGame } = require('../services/persshopCatalogSync');
const REGION_ROLES = ['super_admin', 'checker_admin'];

router.get('/regions', requireRole(...REGION_ROLES), async (req, res) => {
  const db = await readDB();
  const all = req.query.all === '1';
  const rows = (db.supplierGames || [])
    .filter(g => g.provider === 'persshop' && (all || isVisibleGame(g)))
    .map(g => ({
      id: g.id, title: g.customTitle || g.supplierTitle || g.title || g.id, kind: g.kind || null,
      auto: parseRegionOf(g.supplierNote) || parseRegionOf('Region: ' + (g.region || '')) || null,
      override: g.regionOverride || null,
      note: g.supplierNote ? String(g.supplierNote).replace(/\s+/g, ' ').slice(0, 140) : null
    }));
  res.json({ rows, refresh: regionsRefresh.status() });
});
router.put('/regions/:id', requireRole(...REGION_ROLES), async (req, res) => {
  const db = await readDB();
  const g = (db.supplierGames || []).find(x => x.id === req.params.id);
  if (!g) return res.status(404).json({ error: 'Игра не найдена' });
  const v = String((req.body || {}).region || '').trim().slice(0, 60);
  g.regionOverride = v || null;
  await writeDB(db);
  res.json({ ok: true, override: g.regionOverride });
});
router.post('/regions/refresh', requireRole(...REGION_ROLES), (req, res) => {
  const started = regionsRefresh.start({ all: !!(req.body || {}).all });
  res.json({ started, status: regionsRefresh.status() });
});
router.get('/regions/refresh/status', requireRole(...REGION_ROLES), (req, res) => res.json(regionsRefresh.status()));

// Выдать покупателю код вручную (подарочные карты, если поставщик код не прислал). Каждая строка = один код; «Подпись: значение» тоже можно.
router.post('/orders/:id/delivery', requireRole('super_admin', 'checker_admin'), async (req, res) => {
  const db = await readDB();
  const order = db.orders.find(o => o.id === req.params.id);
  if (!order) return res.status(404).json({ error: 'Заказ не найден' });
  if (!['fulfilling', 'completed'].includes(order.status)) return res.status(400).json({ error: 'Код можно выдать только по заказу в доставке или уже выполненному' });
  const items = String((req.body || {}).text || '').split('\n').map(l => l.trim()).filter(Boolean).slice(0, 20).map(l => {
    const m = l.match(/^([^:]{1,30}):\s*(.+)$/);
    return m ? { label: m[1].trim(), value: m[2].trim().slice(0, 400) } : { label: 'Код', value: l.slice(0, 400) };
  });
  if (!items.length) return res.status(400).json({ error: 'Вставьте код (по одному в строке)' });
  const r = await applySupplierCompletion(db, order.id, null, items);
  if (r.error) return res.status(400).json({ error: r.error });
  res.json({ ok: true, order: r.order });
});

router.post('/orders/:id/resolve-supplier-issue', requireRole('super_admin', 'checker_admin'), async (req, res) => {
  const { resolution } = req.body;
  const db = await readDB();
  const result = await resolveFailedSupplierOrder(db, req.params.id, req.user.id, resolution);
  if (result.error) return res.status(409).json({ error: result.error });
  res.json(result.order);
});

// --- Доступно: только super_admin и checker_admin ---

router.get('/revenue', requireRole('super_admin', 'checker_admin'), async (req, res) => {
  const db = await readDB();
  const completed = db.orders.filter(o => o.status === 'completed');
  const total = completed.reduce((s, o) => s + o.price, 0);
  res.json({ totalOrders: db.orders.length, completedOrders: completed.length, totalRevenue: total });
});

// --- Доступно: только super_admin ---

router.patch('/games/:key/packs/:packId', requireRole('super_admin'), async (req, res) => {
  const { price, label, denom } = req.body;
  const db = await readDB();
  const game = db.games.find(g => g.key === req.params.key);
  if (!game) return res.status(404).json({ error: 'Игра не найдена' });
  const pack = game.packs.find(p => p.id === req.params.packId);
  if (!pack) return res.status(404).json({ error: 'Пакет не найден' });
  if (price !== undefined) pack.price = Number(price);
  if (label !== undefined) pack.label = label;
  if (denom !== undefined) pack.denom = denom;
  await writeDB(db);
  res.json(pack);
});

router.post('/games/:key/packs', requireRole('super_admin'), async (req, res) => {
  const { label, price, denom } = req.body;
  if (!label || !price) return res.status(400).json({ error: 'Укажите название и цену пакета' });
  const db = await readDB();
  const game = db.games.find(g => g.key === req.params.key);
  if (!game) return res.status(404).json({ error: 'Игра не найдена' });
  const id = `${req.params.key}_${Date.now()}`;
  const pack = { id, label, price: Number(price), denom: denom || '' };
  game.packs.push(pack);
  await writeDB(db);
  res.json(pack);
});

router.delete('/games/:key/packs/:packId', requireRole('super_admin'), async (req, res) => {
  const db = await readDB();
  const game = db.games.find(g => g.key === req.params.key);
  if (!game) return res.status(404).json({ error: 'Игра не найдена' });
  const before = game.packs.length;
  game.packs = game.packs.filter(p => p.id !== req.params.packId);
  if (game.packs.length === before) return res.status(404).json({ error: 'Пакет не найден' });
  await writeDB(db);
  res.json({ ok: true });
});

// Загрузить/заменить фото игры — хранится прямо в базе как base64 (переживает "сон" сервера)
router.post('/games/:key/image', requireRole('super_admin'), upload.single('image'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Прикрепите изображение' });
  const db = await readDB();
  const game = db.games.find(g => g.key === req.params.key);
  if (!game) return res.status(404).json({ error: 'Игра не найдена' });
  const dataUri = `data:${req.file.mimetype};base64,${req.file.buffer.toString('base64')}`;
  game.image = dataUri;
  await writeDB(db);
  res.json({ ok: true, image: dataUri });
});

router.patch('/games/:key', requireRole('super_admin'), async (req, res) => {
  const { title, needsServer, supplierGameCode, idLabel, idPlaceholder, serverLabel, serverPlaceholder, pricingType, commissionPercent } = req.body;
  const db = await readDB();
  const game = db.games.find(g => g.key === req.params.key);
  if (!game) return res.status(404).json({ error: 'Игра не найдена' });
  if (title !== undefined) game.title = title;
  if (needsServer !== undefined) game.needsServer = !!needsServer;
  if (supplierGameCode !== undefined) game.supplierGameCode = supplierGameCode;
  if (idLabel !== undefined) game.idLabel = idLabel;
  if (idPlaceholder !== undefined) game.idPlaceholder = idPlaceholder;
  if (serverLabel !== undefined) game.serverLabel = serverLabel;
  if (serverPlaceholder !== undefined) game.serverPlaceholder = serverPlaceholder;
  if (pricingType !== undefined) game.pricingType = pricingType;
  if (commissionPercent !== undefined) game.commissionPercent = Number(commissionPercent);
  await writeDB(db);
  res.json(game);
});

router.post('/games', requireRole('super_admin'), async (req, res) => {
  const { key, title, needsServer, supplierGameCode, idLabel, idPlaceholder, serverLabel, serverPlaceholder, pricingType, commissionPercent, packs } = req.body;
  const db = await readDB();
  if (db.games.find(g => g.key === key)) {
    return res.status(409).json({ error: 'Игра с таким ключом уже есть' });
  }
  const game = {
    key, title, needsServer: !!needsServer, supplierGameCode,
    idLabel: idLabel || 'UID игрока',
    idPlaceholder: idPlaceholder || 'Например: 123456789',
    serverLabel: serverLabel || 'Сервер',
    serverPlaceholder: serverPlaceholder || '',
    pricingType: pricingType === 'percentage' ? 'percentage' : 'fixed',
    commissionPercent: Number(commissionPercent) || 0,
    packs: packs || []
  };
  db.games.push(game);
  await writeDB(db);
  res.json(game);
});

router.delete('/games/:key', requireRole('super_admin'), async (req, res) => {
  const db = await readDB();
  const before = db.games.length;
  db.games = db.games.filter(g => g.key !== req.params.key);
  if (db.games.length === before) return res.status(404).json({ error: 'Игра не найдена' });
  await writeDB(db);
  res.json({ ok: true });
});

router.get('/users', requireRole('super_admin'), async (req, res) => {
  const db = await readDB();
  res.json(db.users.map(u => ({
    id: u.id, name: u.name, phone: u.phone, email: u.email || null, role: u.role, balance: u.balance,
    totalSpent: u.totalSpent || 0, manualVipTier: u.manualVipTier || null,
    purchasedVipPercent: u.purchasedVipPercent || 0,
    createdAt: u.createdAt
  })));
});

// Подробная карточка одного клиента: сколько раз и на что он донатил, сколько
// пополнял, сколько всего потратил за всё время — для кнопки "Подробнее"
// в админке. Баланс (сколько ему сейчас должна система) уже есть в /users,
// здесь — история, из которой этот баланс и траты сложились.
router.get('/users/:id/details', requireRole('super_admin'), async (req, res) => {
  const db = await readDB();
  const user = db.users.find(u => u.id === req.params.id);
  if (!user) return res.status(404).json({ error: 'Пользователь не найден' });

  const orders = db.orders.filter(o => o.userId === user.id).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  const topups = db.topups.filter(t => t.userId === user.id).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

  const completedOrders = orders.filter(o => o.status === 'completed');
  const approvedTopups = topups.filter(t => t.status === 'approved' && (t.purpose || 'balance') === 'balance');

  res.json({
    user: {
      id: user.id, name: user.name, phone: user.phone, email: user.email || null,
      balance: user.balance || 0, totalSpent: user.totalSpent || 0,
      createdAt: user.createdAt
    },
    stats: {
      ordersCount: orders.length,
      ordersCompletedCount: completedOrders.length,
      ordersTotalSpent: completedOrders.reduce((s, o) => s + (o.price || 0), 0),
      topupsCount: topups.length,
      topupsApprovedCount: approvedTopups.length,
      topupsTotalAmount: approvedTopups.reduce((s, t) => s + (t.amount || 0), 0)
    },
    orders: orders.map(o => ({
      id: o.id, gameTitle: o.gameTitle, packLabel: o.packLabel, price: o.price,
      status: o.status, provider: o.provider || null, createdAt: o.createdAt
    })),
    topups: topups.map(t => ({
      id: t.id, amount: t.amount, purpose: t.purpose || 'balance', vipPercent: t.vipPercent || null,
      status: t.status, createdAt: t.createdAt
    }))
  });
});

router.patch('/users/:id/role', requireRole('super_admin'), async (req, res) => {
  const { role } = req.body;
  const allowedRoles = ['super_admin', 'checker_admin', 'manager', 'user'];
  if (!allowedRoles.includes(role)) return res.status(400).json({ error: 'Недопустимая роль' });
  const db = await readDB();
  const user = db.users.find(u => u.id === req.params.id);
  if (!user) return res.status(404).json({ error: 'Пользователь не найден' });
  user.role = role;
  await writeDB(db);
  res.json({ id: user.id, name: user.name, role: user.role });
});

// Сбросить пароль пользователя (например, если он его забыл)
router.post('/users/:id/reset-password', requireRole('super_admin'), async (req, res) => {
  const { newPassword } = req.body;
  if (!newPassword || newPassword.length < 4) {
    return res.status(400).json({ error: 'Пароль должен быть не короче 4 символов' });
  }
  const db = await readDB();
  const user = db.users.find(u => u.id === req.params.id);
  if (!user) return res.status(404).json({ error: 'Пользователь не найден' });
  user.passwordHash = await bcrypt.hash(newPassword, 10);
  await writeDB(db);
  console.log(`[admin] Пароль пользователя ${user.id} сброшен администратором`);
  res.json({ ok: true });
});

router.patch('/users/:id/balance', requireRole('super_admin'), async (req, res) => {
  const { amount, reason } = req.body;
  const db = await readDB();
  const user = db.users.find(u => u.id === req.params.id);
  if (!user) return res.status(404).json({ error: 'Пользователь не найден' });
  user.balance = (user.balance || 0) + Number(amount || 0);
  if (user.balance < 0) user.balance = 0; // на всякий случай, баланс не должен уходить в минус
  await writeDB(db);
  console.log(`[admin] Баланс ${user.id} изменён на ${amount} (${reason || 'без причины'})`);
  res.json({ id: user.id, balance: user.balance });
});

// Назначить пользователю VIP-статус вручную (в обход автоматического расчёта по сумме покупок)
router.patch('/users/:id/vip', requireRole('super_admin'), async (req, res) => {
  const { discountPercent, label } = req.body;
  const db = await readDB();
  const user = db.users.find(u => u.id === req.params.id);
  if (!user) return res.status(404).json({ error: 'Пользователь не найден' });
  if (discountPercent === null || discountPercent === undefined) {
    user.manualVipTier = null; // убрать ручной VIP — вернётся автоматический расчёт по сумме покупок
  } else {
    user.manualVipTier = { discountPercent: Number(discountPercent), label: label || 'VIP' };
  }
  await writeDB(db);
  res.json({ id: user.id, manualVipTier: user.manualVipTier });
});

// --- Настройки магазина ---
router.get('/settings', requireRole('super_admin'), async (req, res) => {
  const db = await readDB();
  res.json(db.settings || { referralBonusAmount: 0 });
});

router.patch('/settings', requireRole('super_admin'), async (req, res) => {
  const { referralBonusAmount, topupBonusTiers, vipTiers, firstOrderDiscountEnabled, firstOrderDiscountPercent, defaultMarkupPercent, paymentMode, payRequisites, featuredGames } = req.body;
  const db = await readDB();
  if (!db.settings) db.settings = {};
  if (referralBonusAmount !== undefined) db.settings.referralBonusAmount = Number(referralBonusAmount);
  if (topupBonusTiers !== undefined) {
    db.settings.topupBonusTiers = topupBonusTiers
      .map(t => ({ minAmount: Number(t.minAmount), bonus: Number(t.bonus) }))
      .filter(t => t.minAmount > 0 && t.bonus > 0);
  }
  if (vipTiers !== undefined) {
    db.settings.vipTiers = vipTiers
      .map(t => ({ minSpent: Number(t.minSpent), discountPercent: Number(t.discountPercent), label: t.label || 'VIP' }))
      .filter(t => t.minSpent > 0 && t.discountPercent > 0);
  }
  if (featuredGames !== undefined) {
    if (!Array.isArray(featuredGames)) return res.status(400).json({ error: 'Список популярных игр неверный' });
    db.settings.featuredGames = featuredGames.map(x => String(x).trim().slice(0, 60)).filter(Boolean).slice(0, 60);
  }
  if (payRequisites !== undefined) {
    const out = {}; const str = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
    for (const id of ['alif', 'dc']) {
      const x = (payRequisites || {})[id]; if (!x) continue;
      const linkTemplate = str(x.linkTemplate, 500);
      if (linkTemplate && !/^https:\/\/[^\s]+$/i.test(linkTemplate)) return res.status(400).json({ error: `Ссылка оплаты (${id === 'dc' ? 'Душанбе Сити' : 'Alif'}) должна начинаться с https://` });
      const logo = x.logo ? String(x.logo) : null;
      if (logo && !(logo.length <= 350000 && /^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(logo))) return res.status(400).json({ error: 'Логотип: png, jpg или webp, до 250 КБ' });
      // до 3 фото-инструкций на способ (старое одиночное поле guide тоже понимаем)
      const guides = (Array.isArray(x.guides) ? x.guides : (x.guide ? [x.guide] : [])).filter(Boolean).slice(0, 3).map(String);
      for (const g of guides) {
        if (!(g.length <= 450000 && /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(g))) return res.status(400).json({ error: 'Фото-инструкция: png, jpg или webp, не больше ~330 КБ каждое' });
      }
      out[id] = { enabled: x.enabled !== false, title: str(x.title, 40), subtitle: str(x.subtitle, 60), display: str(x.display, 120), linkTemplate, logo, guides };
    }
    if (!Object.values(out).some(r => r.enabled)) return res.status(400).json({ error: 'Включите хотя бы один способ оплаты' });
    db.settings.payRequisites = out;
  }
  if (paymentMode !== undefined) {
    if (!['receipt', 'auto'].includes(paymentMode)) return res.status(400).json({ error: 'Режим оплаты: receipt или auto' });
    if (paymentMode === 'auto' && !Pay.isAutoReady()) {
      return res.status(400).json({ error: 'Автоплатёж не настроен на сервере: нужны PAYMENT_WEBHOOK_SECRET и номер карты банка (PAY_ALIF_CARD_NUMBER) в .env' });
    }
    db.settings.paymentMode = paymentMode;
  }
  if (defaultMarkupPercent !== undefined) {
    const m = Number(defaultMarkupPercent);
    if (!(m >= 0 && m <= 500)) return res.status(400).json({ error: 'Наценка должна быть от 0 до 500%' });
    db.settings.defaultMarkupPercent = m;
  }
  if (firstOrderDiscountEnabled !== undefined) db.settings.firstOrderDiscountEnabled = !!firstOrderDiscountEnabled;
  if (firstOrderDiscountPercent !== undefined) db.settings.firstOrderDiscountPercent = Number(firstOrderDiscountPercent);
  await writeDB(db);
  res.json(db.settings);
});

// --- Pers Shop: каталог поставщика (ТЗ п.4, 21) ---

router.get('/supplier/games', requireRole('super_admin'), async (req, res) => {
  const db = await readDB();
  res.json(db.supplierGames || []);
});

// Каталог у Pers Shop может быть большим (тысячи категорий) — с паузами между
// запросами (см. persshopCatalogSync.js) синхронизация занимает до 20+ минут,
// это дольше, чем ждёт браузер/nginx одним запросом. Поэтому запускаем в
// фоне и сразу отвечаем — прогресс/результат смотрите через
// GET /admin/supplier/status (поле syncProgress и lastSync).
router.post('/supplier/sync', requireRole('super_admin'), async (req, res) => {
  if (!process.env.PERSSHOP_API_KEY) {
    return res.status(400).json({ error: 'Ключ PERSSHOP_API_KEY не задан в файле .env на сервере. Впишите его, сохраните и перезапустите сервер.' });
  }
  try {
    catalogSync.startSyncInBackground();
    res.json({ ok: true, started: true });
  } catch (e) {
    res.status(409).json({ error: e.message });
  }
});

// Ручные настройки на уровне игры (категории Pers Shop) — фото/название/описание/публикация.
// Синхронизация НИКОГДА не трогает эти поля (ТЗ п.5).
router.patch('/supplier/games/:id', requireRole('super_admin'), async (req, res) => {
  const { customTitle, customDescription, active, published, sortOrder } = req.body;
  const db = await readDB();
  const game = (db.supplierGames || []).find(g => g.id === req.params.id);
  if (!game) return res.status(404).json({ error: 'Товар не найден' });
  if (customTitle !== undefined) game.customTitle = customTitle || null;
  if (customDescription !== undefined) game.customDescription = customDescription || null;
  if (active !== undefined) game.active = !!active;
  if (published !== undefined) game.published = !!published;
  if (sortOrder !== undefined) game.sortOrder = Number(sortOrder) || 0;
  await writeDB(db);
  res.json(game);
});

router.post('/supplier/games/:id/image', requireRole('super_admin'), upload.single('image'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Прикрепите изображение' });
  const db = await readDB();
  const game = (db.supplierGames || []).find(g => g.id === req.params.id);
  if (!game) return res.status(404).json({ error: 'Товар не найден' });
  game.customImage = `data:${req.file.mimetype};base64,${req.file.buffer.toString('base64')}`;
  await writeDB(db);
  res.json({ ok: true, image: game.customImage });
});

// Своё собственное предложение (номинал) внутри игры Pers Shop — например,
// "500 алмазов" по вашей цене, которое НЕ уходит поставщику при заказе, а
// приходит вам на ручную выдачу (как старые статичные игры). Остальные
// номиналы этой же игры продолжают идти через Pers Shop как обычно —
// см. routes/orders.js (ветка isCustom).
router.post('/supplier/games/:id/custom-offers', requireRole('super_admin'), async (req, res) => {
  const { title, price } = req.body;
  const priceNum = Number(price);
  if (!title || !title.trim()) return res.status(400).json({ error: 'Укажите название' });
  if (!priceNum || priceNum <= 0) return res.status(400).json({ error: 'Укажите цену' });
  const db = await readDB();
  const game = (db.supplierGames || []).find(g => g.id === req.params.id);
  if (!game) return res.status(404).json({ error: 'Товар не найден' });
  const offer = {
    offerId: 'custom-' + Math.random().toString(36).slice(2, 10),
    isCustom: true,
    customTitle: title.trim(),
    customPrice: priceNum,
    markup: 0,
    active: true,
    sortOrder: 0
  };
  if (!game.offers) game.offers = [];
  game.offers.push(offer);
  await writeDB(db);
  res.json(offer);
});

// Удалить можно только СВОЙ номинал (isCustom) — номиналы от поставщика не
// удаляем, их достаточно выключить (active), синхронизация сама восстановит
// правильные данные при следующем запуске.
router.delete('/supplier/games/:id/offers/:offerId', requireRole('super_admin'), async (req, res) => {
  const db = await readDB();
  const game = (db.supplierGames || []).find(g => g.id === req.params.id);
  if (!game) return res.status(404).json({ error: 'Товар не найден' });
  const offer = (game.offers || []).find(o => o.offerId === req.params.offerId);
  if (!offer) return res.status(404).json({ error: 'Номинал не найден' });
  if (!offer.isCustom) return res.status(400).json({ error: 'Номиналы от поставщика удалять нельзя — выключите их (галочка "Вкл.")' });
  game.offers = game.offers.filter(o => o.offerId !== req.params.offerId);
  await writeDB(db);
  res.json({ ok: true });
});

// Ручные настройки на уровне номинала (offer) — своя цена/наценка/включение.
// Работает и для обычных номиналов поставщика, и для своих (isCustom).
router.patch('/supplier/games/:id/offers/:offerId', requireRole('super_admin'), async (req, res) => {
  const { customTitle, customPrice, markup, active, sortOrder } = req.body;
  const db = await readDB();
  const game = (db.supplierGames || []).find(g => g.id === req.params.id);
  if (!game) return res.status(404).json({ error: 'Товар не найден' });
  const offer = (game.offers || []).find(o => o.offerId === req.params.offerId);
  if (!offer) return res.status(404).json({ error: 'Номинал не найден' });
  if (customTitle !== undefined) offer.customTitle = customTitle || null;
  if (customPrice !== undefined) offer.customPrice = (customPrice === null || customPrice === '') ? null : Number(customPrice);
  // markup: число — своя наценка номинала; null/пусто — вернуть на общую
  if (markup !== undefined) {
    if (markup === null || markup === '') { offer.markup = 0; offer.markupSet = false; }
    else { offer.markup = Number(markup) || 0; offer.markupSet = true; }
  }
  if (active !== undefined) offer.active = !!active;
  if (sortOrder !== undefined) offer.sortOrder = Number(sortOrder) || 0;
  await writeDB(db);
  res.json(offer);
});

// Баланс нашего аккаунта у Pers Shop + статус вебхука + последняя синхронизация.
// Баланс/вебхук у поставщика не запрашиваем, пока синхронизация ещё идёт —
// незачем тратить лимит запросов на них, когда и так понятно, что происходит.
// Сколько игр ждёт проверки / опубликовано / пропало у поставщика (без запросов к Pers Shop — дёшево, годится для значка в меню)
function supplierCounts(db) {
  const games = db.supplierGames || [];
  const visible = g => g.published !== false && g.active !== false && g.supplierAvailable !== false && !g.unsupportedFields && (g.offers || []).some(o => o.active !== false && o.supplierAvailable !== false);
  return {
    total: games.length,
    review: games.filter(g => g.supplierAvailable !== false && (g.published === false || g.active === false)).length,
    live: games.filter(visible).length,
    unavailable: games.filter(g => g.supplierAvailable === false).length,
    customMarkupOffers: games.reduce((n, g) => n + (g.offers || []).filter(o => o.markupSet).length, 0)
  };
}
// Опубликовать весь каталог одним нажатием: включаются все игры, у которых есть хотя бы один доступный номинал
router.post('/supplier/publish-all', requireRole('super_admin'), async (req, res) => {
  const mode = req.body && req.body.mode === 'unpublish' ? 'unpublish' : 'publish';
  const db = await readDB();
  let changed = 0, skipped = 0;
  for (const g of (db.supplierGames || [])) {
    if (mode === 'unpublish') { if (g.published !== false) { g.published = false; changed++; } continue; }
    const ok = g.supplierAvailable !== false && !g.unsupportedFields && (g.offers || []).some(o => o.active !== false && o.supplierAvailable !== false);
    if (!ok) { skipped++; continue; }
    if (g.published !== true || g.active !== true) { g.published = true; g.active = true; changed++; }
  }
  await writeCollections({ supplierGames: db.supplierGames });
  console.log(`[catalog] ${mode === 'publish' ? 'опубликовано' : 'скрыто'}: ${changed}, пропущено (нет номиналов/недоступны): ${skipped}`);
  res.json({ mode, changed, skipped });
});
// Вернуть наценку номиналов на общую (всех игр или одной)
// Удалить загруженную админом картинку игры (вернётся картинка поставщика)
router.delete('/supplier/games/:id/image', requireRole('super_admin'), async (req, res) => {
  const db = await readDB(); const g = (db.supplierGames || []).find(x => x.id === req.params.id);
  if (!g) return res.status(404).json({ error: 'Игра не найдена' });
  g.customImage = null;
  await writeCollections({ supplierGames: db.supplierGames });
  res.json({ ok: true });
});
// Удалить ВСЕ загруженные админом картинки
router.post('/supplier/images-reset', requireRole('super_admin'), async (req, res) => {
  const db = await readDB(); let n = 0;
  for (const g of (db.supplierGames || [])) if (g.customImage) { g.customImage = null; n++; }
  await writeCollections({ supplierGames: db.supplierGames });
  res.json({ removed: n });
});
router.post('/supplier/markup-reset', requireRole('super_admin'), async (req, res) => {
  const db = await readDB(); const gameId = req.body && req.body.gameId; let n = 0;
  for (const g of (db.supplierGames || [])) {
    if (gameId && g.id !== gameId) continue;
    for (const o of (g.offers || [])) if (o.markupSet || o.markup) { o.markupSet = false; o.markup = 0; n++; }
  }
  await writeCollections({ supplierGames: db.supplierGames });
  res.json({ reset: n });
});
router.get('/supplier/counts', requireRole('super_admin'), async (req, res) => {
  const db = await readDB();
  res.json({ ...supplierCounts(db), syncRunning: !!catalogSync.getSyncProgress().running, lastSyncAt: db.settings?.persshop?.lastSyncAt || null });
});
router.get('/supplier/status', requireRole('super_admin'), async (req, res) => {
  const db = await readDB();
  const syncProgress = catalogSync.getSyncProgress();

  let balance = null, balanceError = null;
  let webhook = null, webhookError = null;
  if (!syncProgress.running) {
    try { balance = await persshop.getBalance(); }
    catch (e) { balanceError = e.response?.data?.error || e.message; }

    try { webhook = await persshop.getWebhookConfig(); }
    catch (e) { webhookError = e.response?.data?.error || e.message; }
  }

  res.json({ configured: !!process.env.PERSSHOP_API_KEY, balance, balanceError, webhook, webhookError, lastSync: db.settings?.persshop || null, syncProgress, counts: supplierCounts(db) });
});

// Регистрация вебхука в Pers Shop — вызывается один раз вручную после деплоя
// (нужен публичный WEBHOOK_BASE_URL). Секрет, который вернёт Pers Shop,
// сохраняется в settings и используется для проверки подписи входящих вебхуков.
router.post('/supplier/webhook/register', requireRole('super_admin'), async (req, res) => {
  if (!process.env.WEBHOOK_BASE_URL) {
    return res.status(400).json({ error: 'Задайте WEBHOOK_BASE_URL в .env перед регистрацией вебхука' });
  }
  try {
    const webhook = await persshop.setWebhookUrl(`${process.env.WEBHOOK_BASE_URL}/api/webhook/persshop`);
    await updatePersshopSettings({ webhookSecret: webhook.secret, webhookUrl: webhook.url });
    res.json({ ok: true, webhook: { url: webhook.url } });
  } catch (e) {
    res.status(502).json({ error: e.response?.data?.error || e.message });
  }
});

module.exports = router;
