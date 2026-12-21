// Хранилище чата поддержки: отдельная таблица в той же SQLite-базе (data/database.sqlite).
// Сообщения НЕ идут через readDB()/writeDB(): чат опрашивается часто, а readDB читает всю базу целиком.
const path = require('path');
const Database = require('better-sqlite3');

const db = new Database(path.join(__dirname, '..', 'data', 'database.sqlite'));
db.pragma('journal_mode = WAL');
db.pragma('busy_timeout = 5000');
db.exec(`
  CREATE TABLE IF NOT EXISTS chat_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    userId TEXT NOT NULL,
    sender TEXT NOT NULL,            -- 'user' (клиент) или 'admin' (вы)
    text TEXT NOT NULL,
    createdAt TEXT NOT NULL,
    readByAdmin INTEGER NOT NULL DEFAULT 0,
    readByUser INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS chat_user_idx ON chat_messages (userId, id);
`);

const q = {
  user: db.prepare('SELECT data FROM users WHERE id = ?'),
  add: db.prepare('INSERT INTO chat_messages (userId, sender, text, createdAt, readByAdmin, readByUser) VALUES (?, ?, ?, ?, ?, ?)'),
  list: db.prepare('SELECT id, sender, text, createdAt FROM chat_messages WHERE userId = ? AND id > ? ORDER BY id ASC LIMIT 200'),
  tail: db.prepare('SELECT id, sender, text, createdAt FROM (SELECT * FROM chat_messages WHERE userId = ? ORDER BY id DESC LIMIT 100) ORDER BY id ASC'),
  unreadUser: db.prepare("SELECT COUNT(*) AS n FROM chat_messages WHERE userId = ? AND sender = 'admin' AND readByUser = 0"),
  readUser: db.prepare("UPDATE chat_messages SET readByUser = 1 WHERE userId = ? AND sender = 'admin' AND readByUser = 0"),
  readAdmin: db.prepare("UPDATE chat_messages SET readByAdmin = 1 WHERE userId = ? AND sender = 'user' AND readByAdmin = 0"),
  unreadAdmin: db.prepare("SELECT COUNT(*) AS n, COUNT(DISTINCT userId) AS t FROM chat_messages WHERE sender = 'user' AND readByAdmin = 0"),
  threads: db.prepare(`
    SELECT userId, MAX(id) AS lastId,
           SUM(CASE WHEN sender = 'user' AND readByAdmin = 0 THEN 1 ELSE 0 END) AS unread
    FROM chat_messages GROUP BY userId ORDER BY lastId DESC LIMIT 300`),
  byId: db.prepare('SELECT id, sender, text, createdAt FROM chat_messages WHERE id = ?')
};

function getUser(id) {
  const row = q.user.get(String(id));
  if (!row) return null;
  try { return JSON.parse(row.data); } catch { return null; }
}

module.exports = {
  getUser,
  add(userId, sender, text) {
    const now = new Date().toISOString();
    // своё сообщение сразу считается прочитанным его автором
    const r = q.add.run(String(userId), sender, text, now, sender === 'admin' ? 1 : 0, sender === 'user' ? 1 : 0);
    return { id: Number(r.lastInsertRowid), sender, text, createdAt: now };
  },
  list: (userId, afterId) => (afterId > 0 ? q.list.all(String(userId), afterId) : q.tail.all(String(userId))),
  unreadForUser: (userId) => q.unreadUser.get(String(userId)).n,
  markReadByUser: (userId) => q.readUser.run(String(userId)),
  markReadByAdmin: (userId) => q.readAdmin.run(String(userId)),
  unreadForAdmin: () => { const r = q.unreadAdmin.get(); return { messages: r.n, threads: r.t }; },
  threads() {
    return q.threads.all().map(t => {
      const u = getUser(t.userId) || {};
      return { userId: t.userId, name: u.name || 'Без имени', phone: u.phone || '', unread: t.unread || 0, last: q.byId.get(t.lastId) };
    });
  }
};
