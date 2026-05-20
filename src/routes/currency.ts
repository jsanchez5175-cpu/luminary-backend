/**
 * LUMINARY — MULTI-CURRENCY & EXPAT MODE
 * Live FX rates, global accounts, purchasing power tracking.
 * Monarch is USD-only. 45M Americans abroad need this.
 */

import { Router, Response, NextFunction } from 'express';
import axios from 'axios';
import { authenticate, AuthRequest } from '../middleware/auth';
import { db } from '../config/database';
import { redis } from '../config/redis';

const router = Router();
router.use(authenticate);

const SUPPORTED_CURRENCIES = [
  'USD','EUR','GBP','CAD','AUD','MXN','JPY','CHF',
  'BRL','INR','SGD','HKD','NZD','NOK','SEK','DKK',
  'PLN','CZK','HUF','THB','PHP','KRW','TWD','ZAR',
];

// ─── GET LIVE FX RATES ────────────────────────────────────
router.get('/rates', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { base = 'USD' } = req.query;
    const cacheKey = `fx:rates:${base}`;
    const cached = await redis.get(cacheKey);
    if (cached) return res.json(JSON.parse(cached));

    let rates: Record<string, number> = {};

    try {
      // ExchangeRatesAPI — free tier available
      const { data } = await axios.get(`https://api.exchangeratesapi.io/v1/latest`, {
        params: {
          access_key: process.env.EXCHANGE_RATES_API_KEY,
          base,
          symbols: SUPPORTED_CURRENCIES.join(','),
        },
        timeout: 5000,
      });
      rates = data.rates;
    } catch {
      // Fallback: Open Exchange Rates (free tier)
      try {
        const { data } = await axios.get(`https://openexchangerates.org/api/latest.json`, {
          params: { app_id: process.env.OPEN_EXCHANGE_RATES_KEY, base: 'USD' },
          timeout: 5000,
        });
        rates = data.rates;
      } catch {
        // Static fallback rates (updated periodically)
        rates = {
          EUR: 0.92, GBP: 0.79, CAD: 1.36, AUD: 1.53, MXN: 17.15,
          JPY: 149.50, CHF: 0.90, BRL: 4.97, INR: 83.12, SGD: 1.34,
        };
      }
    }

    const result = { base, rates, retrievedAt: new Date().toISOString() };
    await redis.setEx(cacheKey, 3600, JSON.stringify(result)); // 1hr cache
    res.json(result);
  } catch (err) { next(err); }
});

// ─── CONVERT AMOUNT ───────────────────────────────────────
router.get('/convert', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { amount, from = 'USD', to = 'USD' } = req.query;
    if (!amount) return res.status(400).json({ error: 'amount required' });

    const cacheKey = `fx:rates:USD`;
    const cached = await redis.get(cacheKey);
    const rates = cached ? JSON.parse(cached).rates : { USD: 1 };

    const fromRate = rates[from as string] || 1;
    const toRate = rates[to as string] || 1;
    const converted = (parseFloat(amount as string) / fromRate) * toRate;

    res.json({
      amount: parseFloat(amount as string),
      from, to,
      converted: Math.round(converted * 100) / 100,
      rate: Math.round((toRate / fromRate) * 10000) / 10000,
    });
  } catch (err) { next(err); }
});

// ─── NET WORTH IN ANY CURRENCY ────────────────────────────
router.get('/net-worth', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { currency = 'USD' } = req.query;

    const { rows } = await db.query(`
      SELECT a.current_balance, a.currency, a.account_type
      FROM accounts a
      WHERE a.user_id = $1 AND a.is_hidden = false AND a.include_in_net_worth = true
    `, [req.userId]);

    // Get FX rates
    const cacheKey = `fx:rates:USD`;
    const cached = await redis.get(cacheKey);
    const rates: Record<string, number> = cached ? JSON.parse(cached).rates : {};
    rates.USD = 1;

    const targetRate = rates[currency as string] || 1;

    const convertToTarget = (amount: number, fromCurrency: string) => {
      const fromRate = rates[fromCurrency] || 1;
      return (amount / fromRate) * targetRate;
    };

    let assets = 0, liabilities = 0;
    rows.forEach(acct => {
      const balance = convertToTarget(parseFloat(acct.current_balance), acct.currency || 'USD');
      if (['credit_card', 'loan', 'mortgage'].includes(acct.account_type)) {
        liabilities += Math.abs(balance);
      } else {
        assets += balance;
      }
    });

    res.json({
      currency,
      assets: Math.round(assets),
      liabilities: Math.round(liabilities),
      netWorth: Math.round(assets - liabilities),
      originalCurrency: 'USD',
      exchangeRate: targetRate,
    });
  } catch (err) { next(err); }
});

// ─── EXPAT MODE: PURCHASING POWER ─────────────────────────
router.get('/purchasing-power', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { homeCountry = 'US', currentCountry } = req.query;
    if (!currentCountry) return res.status(400).json({ error: 'currentCountry required' });

    // Cost of living index (Big Mac Index / Numbeo approximations)
    const COL_INDEX: Record<string, number> = {
      US: 100, GB: 95, DE: 85, FR: 88, CH: 130, NO: 120,
      AU: 90, CA: 88, JP: 80, SG: 95, MX: 45, BR: 50,
      IN: 25, TH: 35, PH: 30, KR: 70, TW: 60, ZA: 40,
      PL: 55, CZ: 60, HU: 50, NZ: 92, DK: 115, SE: 110,
    };

    const homeCOL = COL_INDEX[homeCountry as string] || 100;
    const currentCOL = COL_INDEX[currentCountry as string] || 100;
    const purchasingPowerMultiplier = homeCOL / currentCOL;

    // Get user net worth in USD
    const { rows: [nwRow] } = await db.query(`
      SELECT
        SUM(CASE WHEN account_type NOT IN ('credit_card','loan','mortgage') THEN current_balance ELSE 0 END) as assets,
        SUM(CASE WHEN account_type IN ('credit_card','loan','mortgage') THEN ABS(current_balance) ELSE 0 END) as liabilities
      FROM accounts WHERE user_id = $1 AND include_in_net_worth = true
    `, [req.userId]);

    const netWorthUSD = (parseFloat(nwRow?.assets || 0) - parseFloat(nwRow?.liabilities || 0));
    const equivalentPurchasingPower = netWorthUSD * purchasingPowerMultiplier;

    res.json({
      homeCountry, currentCountry,
      netWorthUSD: Math.round(netWorthUSD),
      purchasingPowerMultiplier: Math.round(purchasingPowerMultiplier * 100) / 100,
      equivalentPurchasingPower: Math.round(equivalentPurchasingPower),
      insight: purchasingPowerMultiplier > 1
        ? `Your $${Math.round(netWorthUSD / 1000)}k USD goes ${Math.round((purchasingPowerMultiplier - 1) * 100)}% further in ${currentCountry} than in ${homeCountry}.`
        : `Cost of living in ${currentCountry} is ${Math.round((1 - purchasingPowerMultiplier) * 100)}% higher than ${homeCountry}.`,
    });
  } catch (err) { next(err); }
});

// ─── SET USER HOME CURRENCY ───────────────────────────────
router.put('/settings', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { homeCurrency, homeCountry, expatMode } = req.body;

    await db.query(`
      UPDATE users SET
        home_currency = COALESCE($1, home_currency),
        home_country = COALESCE($2, home_country),
        expat_mode = COALESCE($3, expat_mode),
        updated_at = NOW()
      WHERE id = $4
    `, [homeCurrency, homeCountry, expatMode, req.userId]);

    res.json({ message: 'Currency settings updated' });
  } catch (err) { next(err); }
});

export default router;
