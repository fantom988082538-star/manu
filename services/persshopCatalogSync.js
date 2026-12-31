// Синхронизация каталога Pers Shop → отдельная таблица db.supplierGames.
// НЕ трогает data/games.json (старые статические игры) вообще.
// НЕ удаляет и не затирает ручные поля админа (customTitle/customDescription/
// customImage/published/active/sortOrder на уровне игры, customTitle/customPrice/
// markup/active/sortOrder на уровне номинала) — обновляет только supplier*-поля.
// См. ТЗ п.3–6.

const { readDB, writeCollections, updatePersshopSettings } = require('./db');
const persshop = require('./persshop');

const PAGE_LIMIT = 100;
// У Pers Shop лимит 120 запросов/мин на ключ. Берём с запасом (100/мин),
// чтобы оставалось место для запросов баланса/статуса, которые админка
// может слать параллельно, пока синхронизация ещё идёт.
const REQUEST_DELAY_MS = 600;
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

// Pers Shop отдаёт картинки полными адресами (в старых ответах бывали
// относительные "/api/media/..." — на всякий случай достраиваем).
function absImg(u){
  if(!u || typeof u !== 'string') return null;
  if(u.startsWith('//')) return 'https:' + u;
  if(u.startsWith('/')) return 'https://persshop.com' + u;
  return u;
}


async function fetchAllCategories() {
  const categories = [];
  let offset = 0;
  for (;;) {
    const data = await persshop.getCatalogPage({ limit: PAGE_LIMIT, offset });
    const page = data.categories || data.items || data.data || [];
    if (offset === 0) {
      // Форма ответа /catalog не была на 100% подтверждена документацией —
      // логируем начало первого ответа, чтобы можно было сверить при первом
      // реальном запуске синхронизации.
      console.log('[persshop sync] пример ответа GET /catalog:', JSON.stringify(data).slice(0, 500));
    }
    categories.push(...page);
    if (page.length < PAGE_LIMIT) break;
    offset += PAGE_LIMIT;
    if (offset > 5000) {
      console.warn('[persshop sync] остановка пагинации на offset > 5000 — проверьте формат ответа API');
      break;
    }
    await sleep(REQUEST_DELAY_MS);
  }
  return categories;
}

// Прогресс текущей синхронизации — в памяти процесса. При 1850+ категориях
// и паузах между запросами синхронизация занимает 15-20+ минут, поэтому она
// не может идти в рамках одного HTTP-запроса от админки (браузер/nginx оборвут
// по таймауту). Админка запускает её и опрашивает этот прогресс отдельно
// (см. GET /api/admin/supplier/status → syncProgress).
let syncProgress = { running: false, startedAt: null, finishedAt: null, categoriesSeen: 0, totalCategories: 0, created: 0, updated: 0, skippedSteam: 0, errorsCount: 0, currentTitle: null };
function getSyncProgress() {
  return syncProgress;
}

async function syncCatalog() {
  if (syncProgress.running) {
    throw new Error('Синхронизация уже идёт, дождитесь её завершения');
  }
  syncProgress = { running: true, startedAt: new Date().toISOString(), finishedAt: null, categoriesSeen: 0, totalCategories: 0, created: 0, updated: 0, skippedSteam: 0, errorsCount: 0, currentTitle: null };
  console.log('[sync] Pers Shop: синхронизация каталога запущена');

  const summary = { categoriesSeen: 0, created: 0, updated: 0, markedUnavailable: 0, skippedSteam: 0, errors: [] };
  try {
    const db = await readDB();
    if (!db.supplierGames) db.supplierGames = [];

    let categoriesList;
    try {
      categoriesList = await fetchAllCategories();
    } catch (e) {
      const message = e.response?.data?.error || e.message;
      await updatePersshopSettings({ lastSyncAt: new Date().toISOString(), lastSyncError: message });
      throw new Error(`Не удалось получить каталог Pers Shop: ${message}`);
    }
    syncProgress.totalCategories = categoriesList.length;
    console.log(`[sync] Получен список: ${categoriesList.length} категорий. Загружаем каждую (это долго — до 20+ минут)…`);

    const seenIds = new Set();

    for (const cat of categoriesList) {
    summary.categoriesSeen++;
    syncProgress.categoriesSeen = summary.categoriesSeen;
    syncProgress.created = summary.created; syncProgress.updated = summary.updated;
    syncProgress.skippedSteam = summary.skippedSteam; syncProgress.errorsCount = summary.errors.length;
    syncProgress.currentTitle = cat.title || cat.name || String(cat.id);
    if (summary.categoriesSeen % 50 === 0) {
      console.log(`[sync] ${summary.categoriesSeen}/${categoriesList.length} · новых: ${summary.created} · обновлено: ${summary.updated} · ошибок: ${summary.errors.length}`);
    }
    // Каждые 100 категорий сохраняем уже загруженное — игры начинают появляться в админке по ходу, а не только в самом конце
    if (summary.categoriesSeen % 100 === 0) {
      await writeCollections({ supplierGames: db.supplierGames });
    }
    let full;
    try {
      full = await persshop.getCategory(cat.id);
    } catch (e) {
      const code = e.response?.data?.code;
      if (code === 'rate_limited') {
        // Слишком быстро — притормаживаем и пробуем этот же товар ещё раз,
        // а не просто теряем его с ошибкой.
        await sleep(3000);
        try {
          full = await persshop.getCategory(cat.id);
        } catch (e2) {
          summary.errors.push({ categoryId: cat.id, error: e2.response?.data?.error || e2.message });
          await sleep(REQUEST_DELAY_MS);
          continue;
        }
      } else {
        summary.errors.push({ categoryId: cat.id, error: e.response?.data?.error || e.message });
        await sleep(REQUEST_DELAY_MS);
        continue;
      }
    }
    await sleep(REQUEST_DELAY_MS);

    if (full.steamTopup) {
      // Пополнение Steam устроено иначе (сумма в USD + логин, без offerId) —
      // отдельная механика заказа, в эту синхронизацию не входит.
      summary.skippedSteam++;
      continue;
    }

    const recordId = `persshop:${full.id}`;
    seenIds.add(recordId);
    let record = db.supplierGames.find(g => g.id === recordId);
    if (!record) {
      record = {
        id: recordId,
        provider: 'persshop',
        categoryId: full.id,
        customTitle: null,
        customDescription: null,
        customImage: null,
        active: false,    // новый товар не публикуется сам — админ включает вручную (ТЗ п.4)
        published: false,
        sortOrder: 0,
        offers: [],
        createdAt: new Date().toISOString()
      };
      db.supplierGames.push(record);
      summary.created++;
    } else {
      summary.updated++;
    }

    // supplier*-поля — перезаписываем всегда, это данные поставщика, не наши ручные
    record.supplierTitle = full.title;
    record.kind = full.kind;
    record.supplierNote = full.note || null;
    record.region = parseRegion(full.note);
    record.supplierFields = full.fields || [];
    record.idCheckField = full.idCheckField || null;
    record.unsupportedFields = (full.fields || []).length > 2;
    record.supplierImageUrl = absImg(full.imageUrl);  // обложка игры у поставщика
    record.supplierIconUrl = absImg(full.iconUrl);    // квадратная иконка (может быть null)
    record.supplierAvailable = true;
    record.lastSyncedAt = new Date().toISOString();

    const incomingOffers = full.offers || [];
    const incomingIds = new Set(incomingOffers.map(o => o.offerId));

    for (const off of incomingOffers) {
      let existingOffer = record.offers.find(o => o.offerId === off.offerId);
      if (!existingOffer) {
        existingOffer = { offerId: off.offerId, customTitle: null, customPrice: null, markup: 0, markupSet: false, active: true, sortOrder: 0 }; // наценка по умолчанию — из настроек сайта
        record.offers.push(existingOffer);
      }
      existingOffer.supplierTitle = off.title;
      existingOffer.supplierPriceTjs = off.priceTjs;
      existingOffer.supplierRetailPriceTjs = off.retailPriceTjs;
      existingOffer.supplierImageUrl = absImg(off.imageUrl); // картинка номинала
      existingOffer.supplierAvailable = true;
    }
    // Номиналы, пропавшие у поставщика, — НЕ удаляем, просто гасим доступность (ТЗ п.6).
    // Свои собственные номиналы (isCustom) синхронизация вообще не трогает — их
    // никогда не будет в ответе Pers Shop, это не "пропажа", а ваш собственный товар.
    for (const off of record.offers) {
      if (!off.isCustom && !incomingIds.has(off.offerId)) off.supplierAvailable = false;
    }
  }

  // Категории, пропавшие у поставщика целиком, — тоже не удаляем
  for (const record of db.supplierGames) {
    if (record.provider === 'persshop' && !seenIds.has(record.id)) {
      if (record.supplierAvailable !== false) summary.markedUnavailable++;
      record.supplierAvailable = false;
    }
  }

    // Пишем ТОЛЬКО supplierGames — не весь db целиком (он в памяти уже ~20 минут,
    // а обычный writeDB() стёр бы заказы/пополнения, случившиеся за это время).
    await writeCollections({ supplierGames: db.supplierGames });
    await updatePersshopSettings({ lastSyncAt: new Date().toISOString(), lastSyncError: null, lastSyncSummary: { ...summary, errors: summary.errors.slice(0, 20), errorsCount: summary.errors.length, durationSec: Math.round((Date.now() - new Date(syncProgress.startedAt).getTime()) / 1000) } });
    syncProgress.created = summary.created; syncProgress.updated = summary.updated; syncProgress.skippedSteam = summary.skippedSteam; syncProgress.errorsCount = summary.errors.length;
    console.log(`[sync] ГОТОВО: категорий ${summary.categoriesSeen}, новых ${summary.created}, обновлено ${summary.updated}, пропали у поставщика ${summary.markedUnavailable}, Steam пропущено ${summary.skippedSteam}, ошибок ${summary.errors.length}`);
    return summary;
  } finally {
    syncProgress.running = false;
    syncProgress.finishedAt = new Date().toISOString();
  }
}

// Запуск синхронизации в фоне — не блокирует HTTP-ответ админке (при 1000+
// категориях полная синхронизация занимает 15-20+ минут, дольше таймаута
// браузера/nginx). Ошибку тоже сохраняем в settings.persshop.lastSyncError,
// чтобы админка увидела её через GET /admin/supplier/status, а не потеряла.
function startSyncInBackground() {
  if (syncProgress.running) {
    throw new Error('Синхронизация уже идёт, дождитесь её завершения');
  }
  syncCatalog().catch(async (e) => {
    console.error('[sync] ОШИБКА синхронизации:', e.message);
    try {
      await updatePersshopSettings({ lastSyncAt: new Date().toISOString(), lastSyncError: e.message });
    } catch (e2) {
      console.error('[persshop sync] не удалось сохранить ошибку синхронизации:', e2.message);
    }
  });
}

// --- Преобразование в формат, который уже понимает старый фронтенд (db.games) ---

// Наценка: если админ задал её для номинала вручную (markupSet) — берём её, иначе общую наценку из настроек сайта.
function effectiveMarkup(offer, globalPct = 0) { return offer.markupSet ? (Number(offer.markup) || 0) : (Number(globalPct) || 0); }
function computeOfferPrice(offer, globalPct = 0) {
  if (offer.customPrice != null) return offer.customPrice;
  const markup = effectiveMarkup(offer, globalPct);
  return Math.round((offer.supplierPriceTjs || 0) * (1 + markup / 100) * 100) / 100;
}

// Поставщик пишет регион в тексте note: «Region: CIS\nAutomatic Free Fire top-up…».
// Бывают «хвосты»: «SEA]», «Asia.», а иногда вместо перевода строки идёт буквальный \n — всё это чистим.
function parseRegion(note) {
  const m = String(note || '').match(/(?:Regions?|Регион)\s*:\s*(.+)/i);
  if (!m) return null;
  let r = m[1].split(/\\[nr]|\.\s|\s{2,}|\]/)[0];               // обрезаем по \n, «. » и двойным пробелам
  r = r.replace(/^[\s\[\("'`]+|[\s\]\)"'`.,;:]+$/g, '');     // скобки, кавычки, точки по краям
  if (!r || r.length > 40) return null;
  return r;
}

const cleanManualRegion = (v) => { const r = String(v == null ? '' : v).trim().slice(0, 60); return r || null; };

function toLegacyGameShape(record, settings) {
  const globalPct = Number(settings && settings.defaultMarkupPercent) || 0;
  const fields = record.supplierFields || [];
  const offers = (record.offers || [])
    .filter(o => o.active !== false && o.supplierAvailable !== false)
    .slice()
    .sort((a, b) => (a.sortOrder || 0) - (b.sortOrder || 0));

  return {
    key: record.id,
    title: record.customTitle || record.supplierTitle,
    image: record.customImage || record.supplierImageUrl || null,
    icon: record.supplierIconUrl || null,
    description: record.customDescription || null,
    provider: 'persshop',
    kind: record.kind || null,
    region: cleanManualRegion(record.regionOverride) || parseRegion(record.supplierNote) || parseRegion('Region: ' + (record.region || '')),
    categoryId: record.categoryId,
    needsServer: fields.length > 1,
    idLabel: fields[0]?.label || 'ID',
    idPlaceholder: '',
    serverLabel: fields[1]?.label || 'Сервер',
    serverPlaceholder: '',
    supplierFieldKeys: fields.map(f => f.key),
    idCheckField: record.idCheckField || null,
    pricingType: 'fixed',
    packs: offers.map(o => ({
      id: o.offerId,
      label: o.customTitle || o.supplierTitle,
      price: computeOfferPrice(o, globalPct),
      denom: '',
      isCustom: !!o.isCustom,
      image: o.isCustom ? null : (o.supplierImageUrl || null)
    }))
  };
}

function isPubliclyVisible(record) {
  return record.published !== false && record.active !== false &&
    record.supplierAvailable !== false && !record.unsupportedFields &&
    (record.offers || []).some(o => o.active !== false && o.supplierAvailable !== false);
}

module.exports = {
  parseRegion, effectiveMarkup, syncCatalog, startSyncInBackground, getSyncProgress, toLegacyGameShape, isPubliclyVisible, computeOfferPrice };
