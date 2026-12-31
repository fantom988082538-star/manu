// Периодическая сверка заказов "в процессе" с Pers Shop — подстраховка на
// случай, если вебхук не дошёл (наш сервер был недоступен в момент отправки,
// у поставщика кончились попытки доставки и т.п.). Вебхук делает этот опрос
// редким, а не ненужным — см. ТЗ п.13 ("оставь polling/reconciliation").
//
// Переживает перезапуск backend: состояние ("какие заказы ещё не завершены")
// хранится в базе (order.status === 'fulfilling'), а не в памяти процесса.

const { readDB } = require('./db');
const persshop = require('./persshop');
const { applySupplierCompletion, applySupplierFailure, markSupplierFulfilling } = require('./actions');

const { notifyAdmin } = require('./telegram');
const { toLegacyGameShape } = require('./persshopCatalogSync');

const INTERVAL_MS = 3 * 60 * 1000; // 3 минуты
const RETRY_MS = 60 * 1000;        // повтор отправки ждущих заказов — раз в минуту

// Заказы, которые не ушли к Pers Shop (нет денег на их балансе / сбой связи). Клиенту они показаны как «Доставляем».
// Как только баланс пополнен — createOrder проходит (Idempotency-Key = id заказа, дубля у поставщика не будет).
let retrying = false;
async function retryWaitingOnce() {
  if (retrying) return;
  retrying = true;
  try {
    const db = await readDB();
    const waiting = db.orders
      .filter(o => o.provider === 'persshop' && o.waitingSupplier && o.status === 'fulfilling' && !o.supplierOrderId)
      .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
    if (!waiting.length) return;
    const { fulfillPersShopOrder } = require('../routes/orders');
    let sent = 0;
    for (const o of waiting) {
      const rec = (db.supplierGames || []).find(g => g.id === o.gameKey);
      if (!rec) continue;
      const r = await fulfillPersShopOrder(o.id, rec, toLegacyGameShape(rec, db.settings), { silent: true });
      if (r === 'waiting') break; // у Pers Shop всё ещё пусто — остальные не дёргаем
      sent++;
    }
    if (sent) notifyAdmin(`✅ <b>Pers Shop снова принимает заказы</b>\nОтправлено из очереди: <b>${sent}</b>.`);
  } finally {
    retrying = false;
  }
}

async function reconcileOnce() {
  const db = await readDB();
  const pending = db.orders.filter(o => o.provider === 'persshop' && o.status === 'fulfilling' && o.supplierOrderId);
  if (pending.length === 0) return;

  for (const order of pending) {
    try {
      const data = await persshop.getOrder(order.supplierOrderId);
      const supplierOrder = data.order || data;
      const fresh = await readDB(); // перечитываем — статус мог обновиться вебхуком параллельно
      if (supplierOrder.status === 'fulfilled') {
        await applySupplierCompletion(fresh, order.id, supplierOrder);
      } else if (supplierOrder.status === 'refunded' || supplierOrder.status === 'failed') {
        await applySupplierFailure(fresh, order.id, supplierOrder.status);
      } else {
        await markSupplierFulfilling(fresh, order.id, supplierOrder.status);
      }
    } catch (e) {
      console.error('[persshop reconcile]', order.id, e.response?.data?.error || e.message);
    }
  }
}

function start() {
  setInterval(() => {
    retryWaitingOnce().catch(e => console.error('[persshop retry] сбой:', e.message));
  }, RETRY_MS);
  setTimeout(() => retryWaitingOnce().catch(() => {}), 20 * 1000);
  setInterval(() => {
    reconcileOnce().catch(e => console.error('[persshop reconcile] сбой цикла:', e.message));
  }, INTERVAL_MS);
  console.log(`[persshop reconcile] сверка статусов запущена, каждые ${INTERVAL_MS / 60000} мин`);
}

module.exports = { start, reconcileOnce, retryWaitingOnce };
