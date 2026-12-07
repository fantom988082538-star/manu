const express = require('express');
const { v4: uuid } = require('uuid');
const { readDB, writeCollections } = require('../services/db');
const { requireAuth, requireRole } = require('../middleware/auth');
const { notifyAdmin } = require('../services/telegram');
const { approveTopup } = require('../services/actions');
const P = require('../services/payments');

const router = express.Router();

// Телефон шлёт уведомление как обычный текст, JSON или форму — принимаем всё, ограничив размер
router.use(express.text({ type: () => true, limit: '16kb' }));
router.use(express.urlencoded({ extended: false, limit: '16kb' }));

// ---- Защита от подбора секрета: много неверных попыток с одного IP → временная блокировка ----
const failures = new Map();   // ip → { count, until }
const MAX_FAILS = 10, BLOCK_MS = 10 * 60 * 1000;
function clientIp(req) { return String(req.ip || '').replace(/^::ffff:/, ''); }
function blocked(req) {
  const f = failures.get(clientIp(req));
  return f && f.until && f.until > Date.now();
}
function registerFail(req) {
  const ip = clientIp(req); const f = failures.get(ip) || { count: 0, until: 0 };
  f.count++;
  if (f.count >= MAX_FAILS) { f.until = Date.now() + BLOCK_MS; f.count = 0; console.warn(`[payments] IP ${ip} заблокирован на 10 мин: неверный секрет`); }
  failures.set(ip, f);
}
setInterval(() => { for (const [ip, f] of failures) if (f.until && f.until < Date.now()) failures.delete(ip); }, 60 * 1000).unref();

function givenSecret(req) {
  const h = req.headers || {};
  const bearer = typeof h.authorization === 'string' && h.authorization.startsWith('Bearer ') ? h.authorization.slice(7) : '';
  const body = req.body && typeof req.body === 'object' ? req.body.key : '';
  return h['x-webhook-secret'] || bearer || (req.query && req.query.key) || body || '';
}

// Достаём текст уведомления из тела запроса в любом из популярных форматов
function extractText(req) {
  const b = req.body;
  if (typeof b === 'string') {
    const s = b.trim();
    if (s.startsWith('{')) { try { return extractText({ body: JSON.parse(s), query: req.query }); } catch { /* обычный текст */ } }
    return b;
  }
  if (b && typeof b === 'object') {
    for (const k of ['text', 'message', 'body', 'notification', 'content', 'msg', 'sms']) {
      if (typeof b[k] === 'string' && b[k].trim()) {
        const title = typeof b.title === 'string' ? b.title + ' ' : '';
        return title + b[k];
      }
    }
    const vals = Object.entries(b).filter(([k, v]) => k !== 'key' && typeof v === 'string').map(([, v]) => v);
    if (vals.length) return vals.join(' ');
  }
  return (req.query && (req.query.text || req.query.message)) || '';
}

const deps = () => ({
  id: uuid,
  approve: approveTopup,
  save: async () => { const db = await readDB(); await writeCollections({ paymentNotifications: db.paymentNotifications }); },
  notify: (t) => { notifyAdmin(t).catch(() => {}); }
});

// Общая проверка доступа для телефона. Возвращает true, если можно продолжать.
function authorizePhone(req, res) {
  if (!P.cfg().secret) { res.status(503).json({ error: 'Автоплатёж не настроен на сервере (PAYMENT_WEBHOOK_SECRET)' }); return false; }
  if (blocked(req)) { res.status(429).json({ error: 'Слишком много неверных попыток' }); return false; }
  if (!P.secretMatches(givenSecret(req))) { registerFail(req); res.status(401).json({ error: 'Неверный ключ' }); return false; }
  return true;
}

// ---------- Для телефона ----------
async function notifyHandler(req, res) {
  if (!authorizePhone(req, res)) return;
  const text = String(extractText(req) || '').slice(0, 2000);
  const device = P.touchDevice((req.query && req.query.device) || (req.body && req.body.device) || 'phone', 'notify');
  if (!text.trim()) return res.status(400).json({ error: 'Пустое уведомление' });
  const db = await readDB();
  if (P.getPayMode(db) !== 'auto') return res.json({ ok: true, status: 'disabled' });   // режим «по чеку»: ничего не зачисляем
  // Отправитель: из адреса (?sender=) или из тела — приложения-пересыльщики шлют его как sender или from
  const bodyObj = req.body && typeof req.body === 'object' ? req.body : {};
  const sender = String((req.query && req.query.sender) || bodyObj.sender || bodyObj.from || '').slice(0, 60);
  const entry = await P.processNotification({ db, text, device, sender, deps: deps() });
  console.log(`[payments] уведомление от «${device}»: ${entry.status}${entry.amount != null ? ' сумма ' + entry.amount : ''}`);
  // Телефону всегда отвечаем 200 — иначе приложение будет бесконечно повторять отправку
  res.json({ ok: true, status: entry.status });
}
async function pingHandler(req, res) {
  if (!authorizePhone(req, res)) return;
  const device = P.touchDevice((req.query && req.query.device) || 'phone', 'ping');
  res.json({ ok: true, device });
}
router.post('/notify', notifyHandler);
router.get('/ping', pingHandler);
router.post('/ping', pingHandler);

// ---------- Для админки ----------
const adminOnly = [requireAuth, requireRole('super_admin', 'checker_admin')];

async function statusHandler(req, res) {
  const c = P.cfg(); const db = await readDB();
  const log = db.paymentNotifications || [];
  res.json({
    mode: P.getPayMode(db), autoReady: P.isAutoReady(),
    secretConfigured: !!c.secret,
    banks: P.banks().map(b => ({ id: b.id, title: b.title, last4: b.last4, holderConfigured: !!b.holder, logo: !!b.logoUrl })),
    autoMax: c.autoMax, windowMin: c.windowMin, offlineMin: c.offlineMin,
    devices: P.listDevices(),
    pendingAuto: P.eligiblePending(db).length,
    counts: {
      credited: log.filter(e => e.status === 'credited').length,
      attention: log.filter(e => ['no_match', 'ambiguous', 'needs_review', 'error'].includes(e.status)).length,
      // За последние сутки — для красного значка в меню админки (старые не висят вечно)
      attention24h: log.filter(e => ['no_match', 'ambiguous', 'needs_review', 'error'].includes(e.status) && Date.now() - new Date(e.receivedAt).getTime() < 24 * 3600 * 1000).length
    }
  });
}
async function logHandler(req, res) {
  const db = await readDB();
  const limit = Math.min(Number(req.query.limit) || 100, 500);
  const users = new Map((db.users || []).map(u => [u.id, u]));
  res.json((db.paymentNotifications || []).slice(0, limit).map(({ fingerprint, ...e }) => ({ ...e, userName: e.userId ? users.get(e.userId)?.name || null : null })));
}
async function testParseHandler(req, res) {
  const text = String((req.body && typeof req.body === 'object' ? req.body.text : req.body) || '').slice(0, 2000);
  if (!text.trim()) return res.status(400).json({ error: 'Вставьте текст уведомления' });
  res.json(P.dryRun(await readDB(), text));
}
router.get('/admin/status', ...adminOnly, statusHandler);
router.get('/admin/log', ...adminOnly, logHandler);
router.post('/admin/test-parse', ...adminOnly, testParseHandler);

router.handlers = { notifyHandler, pingHandler, statusHandler, logHandler, testParseHandler };   // для тестов
module.exports = router;
