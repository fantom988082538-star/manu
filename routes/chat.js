// Чат поддержки: клиент пишет на сайте, вы отвечаете из админки. Telegram клиенту НЕ нужен.
const express = require('express');
const jwt = require('jsonwebtoken');
const store = require('../services/chatStore');
const { notifyAdmin, sendToChat } = require('../services/telegram');

const router = express.Router();
const STAFF = ['super_admin', 'checker_admin'];
const esc = (t) => String(t).replace(/[<>&]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]));

// Лёгкая проверка входа (без readDB — чат опрашивается часто)
function auth(req, res, next) {
  const h = req.headers.authorization;
  if (!h || !h.startsWith('Bearer ')) return res.status(401).json({ error: 'Нет токена авторизации' });
  try {
    const p = jwt.verify(h.split(' ')[1], process.env.JWT_SECRET);
    const u = store.getUser(p.id);
    if (!u) return res.status(401).json({ error: 'Сессия устарела, войдите заново' });
    req.user = { id: u.id, role: u.role, name: u.name, phone: u.phone, telegramChatId: u.telegramChatId };
    next();
  } catch { return res.status(401).json({ error: 'Недействительный токен' }); }
}
const staff = (req, res, next) => STAFF.includes(req.user.role) ? next() : res.status(403).json({ error: 'Недостаточно прав для этого действия' });

const hits = new Map(); // защита от флуда: 20 сообщений за 10 минут на человека
function tooMany(key) {
  const now = Date.now(), arr = (hits.get(key) || []).filter(t => now - t < 600e3);
  if (arr.length >= 20) { hits.set(key, arr); return true; }
  arr.push(now); hits.set(key, arr); return false;
}
const lastTg = new Map(); // уведомление в Telegram не чаще раза в 2 минуты на клиента
function cleanText(v) { return String(v == null ? '' : v).replace(/\r/g, '').replace(/\n{3,}/g, '\n\n').trim().slice(0, 1000); }

/* ---------- клиент ---------- */
router.get('/unread', auth, (req, res) => res.json({ unread: store.unreadForUser(req.user.id) }));

router.get('/messages', auth, (req, res) => {
  const after = Math.max(0, parseInt(req.query.after, 10) || 0);
  const messages = store.list(req.user.id, after).map(m => ({ id: m.id, from: m.sender, text: m.text, createdAt: m.createdAt }));
  store.markReadByUser(req.user.id); // раз клиент открыл чат — ответы прочитаны
  res.json({ messages });
});

router.post('/messages', auth, (req, res) => {
  const text = cleanText(req.body && req.body.text);
  if (!text) return res.status(400).json({ error: 'Введите сообщение' });
  if (tooMany(req.user.id)) return res.status(429).json({ error: 'Слишком много сообщений. Подождите несколько минут.' });
  const m = store.add(req.user.id, 'user', text);
  const now = Date.now();
  if (now - (lastTg.get(req.user.id) || 0) > 120e3) {
    lastTg.set(req.user.id, now);
    const link = process.env.ADMIN_URL ? `\n${process.env.ADMIN_URL}/#/chat` : '\nОтветьте в админке → «Чат».';
    notifyAdmin(`💬 <b>Новое сообщение в чате</b>\n${esc(req.user.name || '—')} (${esc(req.user.phone || '—')})\n\n${esc(text.slice(0, 300))}${link}`);
  }
  res.json({ id: m.id, from: 'user', text: m.text, createdAt: m.createdAt });
});

/* ---------- вы (админка) ---------- */
router.get('/admin/unread', auth, staff, (req, res) => res.json({ unread: store.unreadForAdmin().messages, threads: store.unreadForAdmin().threads }));
router.get('/admin/threads', auth, staff, (req, res) => res.json(store.threads()));

router.get('/admin/threads/:userId', auth, staff, (req, res) => {
  const uid = String(req.params.userId).slice(0, 80);
  const u = store.getUser(uid);
  if (!u) return res.status(404).json({ error: 'Пользователь не найден' });
  const after = Math.max(0, parseInt(req.query.after, 10) || 0);
  store.markReadByAdmin(uid);
  res.json({
    user: { id: u.id, name: u.name || 'Без имени', phone: u.phone || '', balance: u.balance || 0, telegram: !!u.telegramChatId },
    messages: store.list(uid, after).map(m => ({ id: m.id, from: m.sender, text: m.text, createdAt: m.createdAt }))
  });
});

router.post('/admin/threads/:userId', auth, staff, (req, res) => {
  const uid = String(req.params.userId).slice(0, 80);
  const u = store.getUser(uid);
  if (!u) return res.status(404).json({ error: 'Пользователь не найден' });
  const text = cleanText(req.body && req.body.text);
  if (!text) return res.status(400).json({ error: 'Введите сообщение' });
  const m = store.add(uid, 'admin', text);
  store.markReadByAdmin(uid);
  // Если у клиента привязан Telegram — продублируем ответ туда (но чат работает и без него)
  if (u.telegramChatId) sendToChat(u.telegramChatId, `💬 <b>Ответ поддержки Manushop</b>\n${esc(text)}\n\nОтветить можно в чате на сайте.`);
  res.json({ id: m.id, from: 'admin', text: m.text, createdAt: m.createdAt });
});

module.exports = router;
