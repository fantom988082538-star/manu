// Выдача кодов: подарочные карты, ваучеры, ключи. Достаёт код из ответа Pers Shop (форма ответа бывает разной)
// и приводит к списку [{ label, value }], который сайт показывает покупателю.
const GIFT_KINDS = ['gift_card', 'steam_gift', 'game_key'];

// Поддеревья ответа, где точно НЕТ кода выдачи (данные покупателя, описание товара и т.п.)
const SKIP_KEYS = new Set(['fields', 'request', 'customer', 'user', 'offer', 'category', 'meta', 'links', 'urls', 'images', 'image', 'icon', 'errors', 'error', 'history', 'events', 'timeline', 'payment', 'pricing', 'price', 'prices']);
// Контейнеры выдачи
const CONTAINER_KEYS = new Set(['delivery', 'deliveries', 'delivered', 'fulfillment', 'fulfilment', 'result', 'results', 'items', 'codes', 'cards', 'vouchers', 'goods', 'products', 'voucherdata', 'deliverydata', 'secrets', 'keys']);
// Ключи, под которыми лежит сам код
const LABELS = {
  code: 'Код', codes: 'Код', giftcode: 'Код подарочной карты', giftcardcode: 'Код подарочной карты', promocode: 'Промокод', redeemcode: 'Код активации',
  activationcode: 'Код активации', vouchercode: 'Код ваучера', voucher: 'Ваучер', pin: 'PIN', serial: 'Серийный номер', serialnumber: 'Серийный номер',
  key: 'Ключ', keys: 'Ключ', cdkey: 'Ключ', licensekey: 'Ключ', token: 'Код', secret: 'Код', cardnumber: 'Номер карты',
  link: 'Ссылка для активации', redeemurl: 'Ссылка для активации', activationlink: 'Ссылка для активации', url: 'Ссылка для активации'
};
const WEAK_KEYS = new Set(['value', 'data', 'text', 'content']); // считаем кодом только внутри контейнера выдачи
const STATUS_WORDS = /^(fulfilled|completed|pending|processing|failed|refunded|paid|new|ok|success|done|true|false|null)$/i;

const norm = (k) => String(k).toLowerCase().replace(/[^a-z0-9]/g, '');
const plausible = (v, ctx) => {
  const s = String(v).trim();
  if (s.length < 3 || s.length > 400) return false;
  if (STATUS_WORDS.test(s)) return false;
  if (/^\d{4}-\d{2}-\d{2}T/.test(s)) return false;                       // дата
  if (ctx && ctx.ids.has(s)) return false;                                // номер самого заказа
  if (/^https?:\/\//i.test(s) && !(ctx && ctx.allowUrl)) return false;  // ссылки — только под «link/url»
  return true;
};

function extractDelivery(supplierOrder, order) {
  const items = [], seen = new Set();
  if (!supplierOrder || typeof supplierOrder !== 'object') return items;
  const ids = new Set([supplierOrder.id, supplierOrder.number, supplierOrder.orderId, order && order.id, order && order.supplierOrderId, order && order.supplierOrderNumber].filter(Boolean).map(String));
  const push = (label, value) => {
    const v = String(value).trim();
    if (seen.has(v)) return;
    seen.add(v); items.push({ label, value: v });
  };

  function walk(node, key, inContainer, depth) {
    if (depth > 6 || node == null) return;
    const k = norm(key || '');
    if (SKIP_KEYS.has(k)) return;
    const container = inContainer || CONTAINER_KEYS.has(k);
    if (typeof node === 'string' || typeof node === 'number') {
      const isCodeKey = Object.prototype.hasOwnProperty.call(LABELS, k);
      const isWeak = WEAK_KEYS.has(k) && container;
      const arrayItemInContainer = key === '__item' && container; // строка внутри массива codes/keys/…
      if (isCodeKey || isWeak || arrayItemInContainer) {
        const allowUrl = ['link', 'redeemurl', 'activationlink', 'url'].includes(k);
        if (plausible(node, { ids, allowUrl })) push(LABELS[k] || 'Код', node);
      }
      return;
    }
    if (Array.isArray(node)) { node.forEach((x) => walk(x, typeof x === 'object' ? key : '__item', container, depth + 1)); return; }
    if (typeof node === 'object') {
      // {label/title/name:"PIN", value:"1234"} — подписанная пара
      const lab = node.label || node.title || node.name;
      if (container && lab && typeof lab === 'string' && (typeof node.value === 'string' || typeof node.value === 'number') && plausible(node.value, { ids })) {
        push(String(lab).slice(0, 40), node.value);
        return;
      }
      for (const [kk, vv] of Object.entries(node)) walk(vv, kk, container, depth + 1);
    }
  }
  walk(supplierOrder, '', false, 0);
  return items.slice(0, 20);
}

/** Какие поля верхнего уровня пришли в ответе (для сообщения админу, когда код не нашёлся) */
const shapeOf = (o) => (o && typeof o === 'object' ? Object.keys(o).slice(0, 25).join(', ') : String(o));

module.exports = { extractDelivery, shapeOf, GIFT_KINDS };
