const express = require('express');
const { readDB } = require('../services/db');
const { isPubliclyVisible } = require('../services/persshopCatalogSync');

const router = express.Router();
const SITE = process.env.SITE_URL || 'https://manushop.store';

function esc(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }

// Netlify проксирует /sitemap.xml сюда (см. _redirects нового сайта)
router.get('/sitemap.xml', async (req, res) => {
  const db = await readDB();
  const now = new Date().toISOString().slice(0, 10);
  const urls = [
    { loc: '/', pr: '1.0' }, { loc: '/catalog', pr: '0.9' },
    { loc: '/reviews', pr: '0.5' }, { loc: '/terms', pr: '0.3' }, { loc: '/privacy', pr: '0.3' }
  ];
  for (const g of (db.supplierGames || []).filter(isPubliclyVisible)) {
    urls.push({ loc: '/game/' + encodeURIComponent(String(g.categoryId)), pr: '0.8' });
  }
  const xml = '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
    urls.map(u => `  <url><loc>${esc(SITE + u.loc)}</loc><lastmod>${now}</lastmod><priority>${u.pr}</priority></url>`).join('\n') +
    '\n</urlset>\n';
  res.set('Content-Type', 'application/xml; charset=utf-8');
  res.set('Cache-Control', 'public, max-age=3600');
  res.send(xml);
});

module.exports = router;
