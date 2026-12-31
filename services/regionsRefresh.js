// Обновление регионов у игр: берём «Region: …» из описания товара Pers Shop. Запускается кнопкой в админке.
const persshop = require('./persshop');
const { readDB, writeDB } = require('./db');
const { parseRegion, isPubliclyVisible } = require('./persshopCatalogSync');

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
let state = { running: false, done: 0, total: 0, withRegion: 0, errors: 0, startedAt: null, finishedAt: null, all: false };

async function run({ all = false } = {}) {
  state = { running: true, done: 0, total: 0, withRegion: 0, errors: 0, startedAt: new Date().toISOString(), finishedAt: null, all };
  try {
    const db = await readDB();
    const list = (db.supplierGames || []).filter(g => g.provider === 'persshop' && (all || isPubliclyVisible(g)));
    state.total = list.length;
    const results = new Map();
    for (let i = 0; i < list.length; i++) {
      const g = list[i];
      try {
        const full = await persshop.getCategory(g.categoryId);
        const region = parseRegion(full.note);
        results.set(g.id, { supplierNote: full.note || null, region });
        if (region) state.withRegion++;
      } catch (e) {
        if (e.response && e.response.data && e.response.data.code === 'rate_limited') { await sleep(3000); i--; continue; }
        state.errors++;
      }
      state.done = i + 1;
      await sleep(350);
    }
    // пишем в СВЕЖИЕ данные, чтобы не затереть то, что вы правили в админке, пока шло обновление
    const fresh = await readDB();
    fresh.supplierGames.forEach(g => { const r = results.get(g.id); if (r) { g.supplierNote = r.supplierNote; g.region = r.region; } });
    await writeDB(fresh);
  } finally {
    state.running = false;
    state.finishedAt = new Date().toISOString();
  }
  return state;
}

function start(opts) {
  if (state.running) return false;
  run(opts).catch(e => { console.error('[regions refresh]', e.message); state.running = false; });
  return true;
}
const status = () => ({ ...state });

module.exports = { start, status, run };
