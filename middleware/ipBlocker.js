// Лёгкий WAF / защита от DoS: считает запросы по IP и блокирует IP на 10 минут,
// если он превысил лимит. Работает в памяти процесса (без внешних зависимостей).
//
// Два порога (оба настраиваются через .env):
//   WAF_BURST_MAX  запросов за WAF_BURST_WINDOW_SEC секунд  (по умолчанию 60 за 10 сек) — резкий всплеск
//   WAF_SUSTAINED_MAX запросов за 60 секунд                  (по умолчанию 300)           — долгая нагрузка
// Блокировка: WAF_BLOCK_MINUTES (по умолчанию 10).
// Белый список IP (через запятую): WAF_WHITELIST — например ваш домашний IP админа.
// Не считаются и не блокируются: /api/webhook (подпись проверяется отдельно,
// запросы идут от Pers Shop) и /api/health.

const BURST_MAX = Number(process.env.WAF_BURST_MAX) || 200;     // много людей за одним мобильным IP (CGNAT) — лимит не должен быть жадным
const BURST_WINDOW_MS = (Number(process.env.WAF_BURST_WINDOW_SEC) || 10) * 1000;
const SUSTAINED_MAX = Number(process.env.WAF_SUSTAINED_MAX) || 1200;
const SUSTAINED_WINDOW_MS = 60 * 1000;
const BLOCK_MS = (Number(process.env.WAF_BLOCK_MINUTES) || 5) * 60 * 1000;
const MAX_TRACKED_IPS = 50000; // потолок памяти при распределённой атаке

const whitelist = new Set(
  (process.env.WAF_WHITELIST || '').split(',').map(s => s.trim()).filter(Boolean)
);
// Телефон-приёмник СМС (свой секрет и своя защита от подбора) тоже не считаем
const EXEMPT_PREFIXES = ['/api/webhook', '/api/health', '/api/payments/notify', '/api/payments/ping'];

const hits = new Map();     // ip -> массив временных меток (мс) за последнюю минуту
const blocked = new Map();  // ip -> время окончания блокировки (мс)

function normalizeIp(ip) {
  if (!ip) return 'unknown';
  return ip.startsWith('::ffff:') ? ip.slice(7) : ip;
}

function blockIp(ip, reason) {
  blocked.set(ip, Date.now() + BLOCK_MS);
  hits.delete(ip);
  console.warn(`[waf] IP ${ip} заблокирован на ${BLOCK_MS / 60000} мин: ${reason}`);
}

function ipBlocker(req, res, next) {
  if (EXEMPT_PREFIXES.some(p => req.path.startsWith(p))) return next();
  const ip = normalizeIp(req.ip);
  if (whitelist.has(ip)) return next();

  const now = Date.now();
  const until = blocked.get(ip);
  if (until) {
    if (until > now) {
      const retry = Math.ceil((until - now) / 1000);
      res.set('Retry-After', String(retry));
      return res.status(429).json({
        error: 'Слишком много запросов с вашего IP. Доступ временно заблокирован.',
        retryAfterSeconds: retry
      });
    }
    blocked.delete(ip);
  }

  let arr = hits.get(ip);
  if (!arr) {
    if (hits.size >= MAX_TRACKED_IPS) return next(); // не раздуваем память под атакой
    arr = [];
    hits.set(ip, arr);
  }
  arr.push(now);
  // убираем метки старше минуты
  const cutoff = now - SUSTAINED_WINDOW_MS;
  let i = 0;
  while (i < arr.length && arr[i] < cutoff) i++;
  if (i > 0) arr.splice(0, i);

  if (arr.length > SUSTAINED_MAX) {
    blockIp(ip, `>${SUSTAINED_MAX} запросов за минуту`);
  } else {
    const burstFrom = now - BURST_WINDOW_MS;
    let burst = 0;
    for (let j = arr.length - 1; j >= 0 && arr[j] >= burstFrom; j--) burst++;
    if (burst > BURST_MAX) blockIp(ip, `>${BURST_MAX} запросов за ${BURST_WINDOW_MS / 1000} сек`);
  }

  if (blocked.has(ip)) {
    const retry = Math.ceil(BLOCK_MS / 1000);
    res.set('Retry-After', String(retry));
    return res.status(429).json({
      error: 'Слишком много запросов с вашего IP. Доступ временно заблокирован.',
      retryAfterSeconds: retry
    });
  }
  next();
}

// Чистка памяти раз в минуту
setInterval(() => {
  const now = Date.now();
  for (const [ip, until] of blocked) if (until <= now) blocked.delete(ip);
  const cutoff = now - SUSTAINED_WINDOW_MS;
  for (const [ip, arr] of hits) {
    if (!arr.length || arr[arr.length - 1] < cutoff) hits.delete(ip);
  }
}, 60 * 1000).unref();

module.exports = { ipBlocker, _state: { hits, blocked } };
