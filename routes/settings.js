const express = require('express');
const { readDB } = require('../services/db');
const { vipPriceFor } = require('../services/vipPricing');
const Pay = require('../services/payments');

const router = express.Router();

// Публичные настройки — нужны фронтенду, чтобы показывать VIP-уровни,
// бонусы за пополнение и т.д. БЕЗ входа в аккаунт. Никаких секретов тут нет.
router.get('/public', async (req, res) => {
  const db = await readDB();
  const s = db.settings || {};
  res.json({
    vipTiers: s.vipTiers || [],
    firstOrderDiscountEnabled: !!s.firstOrderDiscountEnabled,
    firstOrderDiscountPercent: s.firstOrderDiscountPercent || 0,
    topupBonusTiers: s.topupBonusTiers || [],
    referralBonusAmount: s.referralBonusAmount || 0,
    // Способы оплаты и срок, в течение которого заявка ждёт платёж (номер карты тут НЕ отдаём — только после входа, в /topups/pay-link)
    payMode: Pay.getPayMode(db),
    receiptUpload: Pay.getPayMode(db) === 'receipt',
    payMethods: Pay.getPayMethods(Pay.getPayMode(db), db.settings),
    payExpireMinutes: Pay.cfg().windowMin,
    guarantorCommission: s.guarantorCommission || 0,
    // Фиксированная сетка покупки VIP (ТЗ п.16) — 1%=15 сомони ... 10%=150 сомони
    vipPurchaseTiers: Array.from({ length: 10 }, (_, i) => {
      const percent = i + 1;
      return { percent, price: vipPriceFor(percent) };
    })
  });
});

module.exports = router;
