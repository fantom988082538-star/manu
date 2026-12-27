// Быстро заполняет «Регион аккаунта» у ОПУБЛИКОВАННЫХ игр (без полной синхронизации всего каталога).
// Запуск на сервере из папки backend:   node scripts/fill-regions.js        (только опубликованные)
//                                         node scripts/fill-regions.js --all  (весь каталог, долго)
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const persshop = require('../services/persshop');
const { readDB, writeCollections } = require('../services/db');
const { parseRegion } = require('../services/persshopCatalogSync');

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function run({ all = false } = {}) {
  const db = await readDB();
  const list = (db.supplierGames || []).filter(g => g.provider === 'persshop' && (all || g.active || g.published));
  console.log(`Игр к обновлению: ${list.length}${all ? ' (весь каталог)' : ' (только опубликованные)'}`);
  const results = new Map();
  let fail = 0;
  for (let i = 0; i < list.length; i++) {
    const g = list[i];
    try {
      const full = await persshop.getCategory(g.categoryId);
      results.set(g.id, { supplierNote: full.note || null, region: parseRegion(full.note) });
    } catch (e) {
      if (e.response && e.response.data && e.response.data.code === 'rate_limited') { await sleep(3000); i--; continue; }
      fail++;
    }
    if ((i + 1) % 25 === 0) console.log(`  ${i + 1}/${list.length}`);
    await sleep(400);
  }
  // Пишем в СВЕЖИЕ данные, чтобы не затереть то, что вы правили в админке, пока скрипт работал
  const fresh = await readDB();
  fresh.supplierGames.forEach(g => { const r = results.get(g.id); if (r) { g.supplierNote = r.supplierNote; g.region = r.region; } });
  await writeCollections({ supplierGames: fresh.supplierGames });
  const withRegion = [...results.values()].filter(r => r.region);
  const byRegion = {};
  withRegion.forEach(r => { byRegion[r.region] = (byRegion[r.region] || 0) + 1; });
  console.log(`Готово. Обновлено: ${results.size}, ошибок: ${fail}, с указанным регионом: ${withRegion.length}`);
  console.log('Регионы:', JSON.stringify(byRegion));
  return { updated: results.size, fail, withRegion: withRegion.length, byRegion };
}

module.exports = { run };
if (require.main === module) run({ all: process.argv.includes('--all') }).then(() => process.exit(0)).catch(e => { console.error('Ошибка:', e.message); process.exit(1); });
