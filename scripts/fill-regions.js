// Запасной способ из консоли (то же, что кнопка «Обновить регионы» в админке → Регионы).
//   node scripts/fill-regions.js        — опубликованные игры     node scripts/fill-regions.js --all — весь каталог
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const { run } = require('../services/regionsRefresh');
run({ all: process.argv.includes('--all') }).then((s) => { console.log(`Готово: обновлено ${s.done} из ${s.total}, с регионом ${s.withRegion}, ошибок ${s.errors}`); process.exit(0); }).catch((e) => { console.error('Ошибка:', e.message); process.exit(1); });
