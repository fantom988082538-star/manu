const express = require('express');
const { readDB } = require('../services/db');
const { spamGuard } = require('../middleware/spamGuard');
const { toLegacyGameShape, isPubliclyVisible } = require('../services/persshopCatalogSync');
const persshop = require('../services/persshop');

const router = express.Router();
const checkIdGuard = spamGuard('Слишком много проверок ID подряд. Попробуйте снова через 30 минут.');

// Товары Pers Shop подмешиваются к обычным играм (раньше — из статического
// data/games.json, теперь — из БД, но формат ответа тот же: key/title/packs/...),
// поэтому старому фронтенду не нужно ничего менять для обычных игр (1-2 поля
// на заказ, как у текущих Free Fire/PUBG/MLBB).
// Игры с 3+ полями (unsupportedFields) сюда не попадают — для них нужна
// доработка формы заказа на фронте, см. итоговый отчёт.
// Порядок в каталоге: 1) «популярные» из списка (владелец правит его в админке → Настройки сайта),
// 2) остальные по числу выполненных заказов, 3) Steam-подарки и названия вроде «_dive» — в самый конец.
const DEFAULT_FEATURED = ["Free Fire", "PUBG Mobile", "Mobile Legends", "Telegram", "Roblox", "Genshin Impact", "Standoff 2", "Brawl Stars", "Clash of Clans", "Clash Royale", "Call of Duty", "Honor of Kings", "Fortnite", "Valorant", "Discord", "Steam Wallet", "Google Play", "Apple", "PlayStation", "Xbox", "TikTok", "Bigo", "Likee", "Netflix", "Spotify", "Honkai", "Arena Breakout", "Last War", "Whiteout Survival"];
function matchAt(title, key) {
  const i = title.indexOf(key);
  return i >= 0 && (i === 0 || !/[\p{L}\p{N}]/u.test(title[i - 1]));
}
function rankOf(game, sold, featured) {
  const t = String(game.title || '').toLowerCase();
  const idx = featured.findIndex(k => matchAt(t, k));
  if (idx >= 0) return 1e6 - idx * 1000 + sold;
  let r = sold * 10;
  if (['steam_gift', 'game_key', 'gift'].includes(game.kind)) r -= 500;
  if (!/^[\p{L}\p{N}]/u.test(String(game.title || ''))) r -= 300;
  return r;
}

router.get('/', async (req, res) => {
  const db = await readDB();
  const sold = {};
  for (const o of db.orders) if (o.status === 'completed') sold[o.gameKey] = (sold[o.gameKey] || 0) + 1;
  const custom = db.settings && Array.isArray(db.settings.featuredGames) && db.settings.featuredGames.length ? db.settings.featuredGames : null;
  const featured = (custom || DEFAULT_FEATURED).map(k => String(k).toLowerCase().trim()).filter(Boolean);
  const supplierGames = (db.supplierGames || [])
    .filter(isPubliclyVisible)
    .map(r => {
      const g = toLegacyGameShape(r, db.settings);
      const n = sold[r.id] || 0;
      return { ...g, sortOrder: r.sortOrder || 0, popularity: n, rank: rankOf(g, n, featured) };
    });
  res.set('Cache-Control', 'public, max-age=60');
  res.json(supplierGames);
});

router.get('/:key', async (req, res) => {
  const db = await readDB();
  const supplierGame = (db.supplierGames || []).find(g => g.id === req.params.key && isPubliclyVisible(g));
  if (supplierGame) return res.json(toLegacyGameShape(supplierGame, db.settings));
  return res.status(404).json({ error: 'Игра не найдена' });
});

// Проверка ID перед заказом для товаров Pers Shop, у которых это доступно
// (ТЗ п.8). Если проверка у поставщика временно недоступна — НЕ считаем
// автоматически, что ID неверный (ТЗ п.8, продолжение): возвращаем valid:null,
// а не ошибку, чтобы фронт не блокировал оформление заказа.
router.post('/:key/check-id', checkIdGuard, async (req, res) => {
  const db = await readDB();
  const supplierGame = (db.supplierGames || []).find(g => g.id === req.params.key);
  if (!supplierGame || !supplierGame.idCheckField) {
    return res.status(400).json({ error: 'Для этого товара проверка ID недоступна' });
  }
  const fieldKeys = (supplierGame.supplierFields || []).map(f => f.key);
  const fields = {};
  if (fieldKeys[0] && req.body.uid) fields[fieldKeys[0]] = req.body.uid;
  if (fieldKeys[1] && req.body.server) fields[fieldKeys[1]] = req.body.server;

  try {
    const result = await persshop.checkId({ categoryId: supplierGame.categoryId, fields });
    return res.json({ valid: result.valid, playerName: result.playerName || null, region: result.region || null });
  } catch (e) {
    const code = e.response?.data?.code;
    if (code === 'check_unavailable') {
      return res.status(400).json({ error: 'Для этого товара проверка ID недоступна' });
    }
    // check_unavailable_now и любая другая техническая ошибка — не блокируем заказ
    console.error('[persshop check-id]', code || e.message);
    return res.json({ valid: null, message: 'Проверка временно недоступна, введите ID вручную' });
  }
});

module.exports = router;
