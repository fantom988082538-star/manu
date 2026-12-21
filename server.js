require('dotenv').config();
const path = require('path');
const express = require('express');
require('express-async-errors'); // см. пояснение ниже — критичный фикс стабильности
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const bcrypt = require('bcryptjs');

const authRoutes = require('./routes/auth');
const gamesRoutes = require('./routes/games');
const ordersRoutes = require('./routes/orders');
const adminRoutes = require('./routes/admin');
const webhookRoutes = require('./routes/webhook');
const topupsRoutes = require('./routes/topups');
const reviewsRoutes = require('./routes/reviews');
const promocodesRoutes = require('./routes/promocodes');
const referralsRoutes = require('./routes/referrals');
const telegramRoutes = require('./routes/telegram');
const settingsRoutes = require('./routes/settings');
const statsRoutes = require('./routes/stats');
const seoRoutes = require('./routes/seo');
const paymentsRoutes = require('./routes/payments');
const chatRoutes = require('./routes/chat');
const { ipBlocker } = require('./middleware/ipBlocker');
const { readDB, writeDB } = require('./services/db');
const { v4: uuid } = require('uuid');

const app = express();

// Render (и большинство хостингов) работают через свой прокси.
// Без этой строки Express видит IP прокси у ВСЕХ посетителей одинаково,
// из-за чего лимит запросов (rate limit) считается на всех разом, а не по-отдельности.
app.set('trust proxy', 1);

app.use(ipBlocker); // WAF: блок IP на 10 минут при флуде — самым первым, до остального
app.use(helmet());
app.use(cors());

// Фото объявлений — публичные картинки маркетплейса, отдаём напрямую с диска.
// helmet() по умолчанию запрещает загрузку ресурсов с другого домена
// (Cross-Origin-Resource-Policy: same-origin) — а сайт живёт на Netlify,
// картинки отдаём с api.manushop.store, это РАЗНЫЕ домены. Без явного
// разрешения ниже браузер тихо блокировал бы показ фото.
// Чеки пополнений (uploads/receipts) СЮДА НЕ включены и статикой не раздаются —
// это платёжные данные, доступны только через авторизованный админ-эндпоинт
// в routes/topups.js, не напрямую по URL.

// Вебхуку нужно "сырое" тело для проверки подписи — подключаем ДО express.json()
app.use('/api/webhook', express.raw({ type: 'application/json' }), webhookRoutes);

app.use(express.json({ limit: '8mb' }));

// Общий лимит на IP. 300/15 мин было слишком мало: у мобильных операторов один IP на многих людей,
// плюс сайт сам опрашивает сервер (баланс, заявки) — из-за этого «иногда не открывались игры» (429).
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: Number(process.env.RATE_LIMIT_MAX) || 3000,
  skip: (req) => /^\/api\/(payments|health)/.test(req.originalUrl || req.url)
});
app.use(limiter);

// ВАЖНО: строгий лимит (20/15мин) применяется ТОЛЬКО к чувствительным
// эндпоинтам входа/регистрации (защита от подбора пароля) — сам лимит
// теперь настроен внутри routes/auth.js на конкретные /register, /login,
// /google. Раньше он стоял на ВЕСЬ префикс /api/auth целиком, из-за чего
// под него попадал и /api/auth/me — а это запрос "кто я / какой баланс",
// который сайт дёргает при КАЖДОЙ загрузке страницы. 20 переходов по
// сайту — и всё, блокировка на 15 минут для самого частого запроса.

app.use('/api/auth', authRoutes);
app.use('/api/games', gamesRoutes);
app.use('/api/orders', ordersRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/topups', topupsRoutes);
app.use('/api/reviews', reviewsRoutes);
app.use('/api/promocodes', promocodesRoutes);
app.use('/api/referrals', referralsRoutes);
app.use('/api/telegram', telegramRoutes);
app.use('/api/settings', settingsRoutes);
app.use('/api/stats', statsRoutes);
app.use('/api/seo', seoRoutes);
app.use('/api/payments', paymentsRoutes);
app.use('/api/chat', chatRoutes);

app.get('/api/health', (req, res) => res.json({ ok: true }));

// Неизвестный адрес API — аккуратный JSON-ответ 404
app.use('/api', (req, res) => res.status(404).json({ error: 'Не найдено' }));

// Ошибки клиента (кривой JSON, слишком большое тело, плохой файл) — это 4xx, а не «ошибка сервера»,
// и без простыни в логах: иначе любой мог бы засорять логи и выглядеть как поломка сервера.
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (err && err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Некорректный запрос (ошибка JSON)' });
  if (err && err.type === 'entity.too.large') return res.status(413).json({ error: 'Слишком большой запрос' });
  if (err && err.name === 'MulterError') return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'Файл слишком большой (до 5 МБ)' : 'Ошибка загрузки файла' });
  if (err && /Разрешены только изображения/.test(err.message || '')) return res.status(400).json({ error: err.message });
  console.error('[server error]', err);
  res.status(500).json({ error: 'Внутренняя ошибка сервера' });
});

async function bootstrapSuperAdmin() {
  if (!process.env.ADMIN_PHONE || !process.env.ADMIN_PASSWORD) {
    console.warn('[bootstrap] ADMIN_PHONE / ADMIN_PASSWORD не заданы в .env — супер-админ не создан');
    return;
  }
  const db = await readDB();
  const exists = db.users.find(u => u.phone === process.env.ADMIN_PHONE);
  if (exists) return;
  const passwordHash = await bcrypt.hash(process.env.ADMIN_PASSWORD, 10);
  db.users.push({
    id: uuid(),
    name: 'Manu (Super Admin)',
    phone: process.env.ADMIN_PHONE,
    passwordHash,
    role: 'super_admin',
    balance: 0,
    createdAt: new Date().toISOString()
  });
  await writeDB(db);
  console.log(`[bootstrap] Супер-админ создан: ${process.env.ADMIN_PHONE}`);
}

const PORT = process.env.PORT || 4000;

// Страховка на случай ошибки ВНЕ обычного запроса (например, "запустил и
// не жду" вызов в Telegram — sendToChat/notifyAdmin не всегда ожидаются
// через await). Без этого такая ошибка в Node 22 роняет ВЕСЬ процесс
// целиком — не один запрос, а сайт полностью, пока PM2 не поднимет заново.
// Логируем и продолжаем работать вместо падения.
process.on('unhandledRejection', (reason) => {
  console.error('[unhandledRejection]', reason);
});
process.on('uncaughtException', (err) => {
  console.error('[uncaughtException]', err);
});

bootstrapSuperAdmin()
  .then(() => {
    app.listen(PORT, () => console.log(`ManuShop API запущен на порту ${PORT}`));
    // Что реально настроено — видно сразу в окне сервера
    const pay = require('./services/payments').cfg();
    console.log(`[config] Pers Shop: ${process.env.PERSSHOP_API_KEY ? 'ключ задан ✓' : 'КЛЮЧ НЕ ЗАДАН — каталог не загрузится'}`);
    const bl = require('./services/payments').banks();
    console.log(`[config] Автоплатёж: секрет ${pay.secret ? 'задан ✓' : 'НЕ задан (PAYMENT_WEBHOOK_SECRET)'}; банки: ${bl.length ? bl.map(b => b.title + ' …' + b.last4).join(', ') : 'не настроены (работают прежние DC Wallet / Alif Mobi)'}`);
    if (pay.secret) require('./services/payments').startWatchdog(require('./services/telegram').notifyAdmin);
    // Сверка статусов заказов Pers Shop — подстраховка на случай пропущенного
    // вебхука (ТЗ п.13). Запускаем только если поставщик вообще настроен.
    if (process.env.PERSSHOP_API_KEY) {
      require('./services/persshopReconcile').start();
    }
  })
  .catch((e) => {
    console.error('[bootstrap] Не удалось запустить сервер:', e.message);
    process.exit(1);
  });
