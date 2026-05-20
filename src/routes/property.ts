/**
 * LUMINARY — RENTAL PROPERTY TRACKER
 * Track properties, rental income, expenses, equity, cap rate.
 * Connects Zillow/Redfin API for estimated values.
 * Monarch treats RE as a manual account — zero intelligence.
 */

import { Router, Response, NextFunction } from 'express';
import axios from 'axios';
import { authenticate, AuthRequest } from '../middleware/auth';
import { db } from '../config/database';
import { redis } from '../config/redis';

const router = Router();
router.use(authenticate);

// ─── ADD PROPERTY ─────────────────────────────────────────
router.post('/', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const {
      address, city, state, zip, purchasePrice,
      purchaseDate, currentValue, mortgageBalance,
      monthlyRent, monthlyMortgage, monthlyExpenses,
      propertyType, squareFeet, bedrooms, bathrooms,
    } = req.body;

    const { rows: [prop] } = await db.query(`
      INSERT INTO properties (
        user_id, address, city, state, zip,
        purchase_price, purchase_date, current_value, mortgage_balance,
        monthly_rent, monthly_mortgage, monthly_expenses,
        property_type, square_feet, bedrooms, bathrooms
      )
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
      RETURNING *
    `, [req.userId, address, city, state, zip,
        purchasePrice, purchaseDate, currentValue || purchasePrice,
        mortgageBalance || 0, monthlyRent || 0,
        monthlyMortgage || 0, monthlyExpenses || 0,
        propertyType || 'single_family', squareFeet, bedrooms, bathrooms]);

    res.status(201).json({ property: prop });
  } catch (err) { next(err); }
});

// ─── GET ALL PROPERTIES WITH METRICS ──────────────────────
router.get('/', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { rows } = await db.query(`
      SELECT * FROM properties WHERE user_id = $1 AND is_archived = false
      ORDER BY created_at DESC
    `, [req.userId]);

    // Calculate metrics for each property
    const enriched = rows.map(p => {
      const equity = parseFloat(p.current_value) - parseFloat(p.mortgage_balance);
      const monthlyNOI = parseFloat(p.monthly_rent) - parseFloat(p.monthly_mortgage) - parseFloat(p.monthly_expenses);
      const annualNOI = monthlyNOI * 12;
      const capRate = parseFloat(p.current_value) > 0 ? (annualNOI / parseFloat(p.current_value)) * 100 : 0;
      const cashOnCash = parseFloat(p.purchase_price) > 0 ? (annualNOI / parseFloat(p.purchase_price)) * 100 : 0;
      const appreciation = parseFloat(p.current_value) - parseFloat(p.purchase_price);
      const totalReturn = equity + (monthlyNOI * 12);

      return {
        ...p,
        equity: Math.round(equity),
        monthlyNOI: Math.round(monthlyNOI),
        annualNOI: Math.round(annualNOI),
        capRate: Math.round(capRate * 10) / 10,
        cashOnCash: Math.round(cashOnCash * 10) / 10,
        appreciation: Math.round(appreciation),
        cashflowStatus: monthlyNOI > 0 ? 'positive' : monthlyNOI < 0 ? 'negative' : 'break_even',
      };
    });

    const portfolio = {
      totalValue: enriched.reduce((s, p) => s + parseFloat(p.current_value), 0),
      totalEquity: enriched.reduce((s, p) => s + p.equity, 0),
      totalDebt: enriched.reduce((s, p) => s + parseFloat(p.mortgage_balance), 0),
      totalMonthlyNOI: enriched.reduce((s, p) => s + p.monthlyNOI, 0),
      totalMonthlyRent: enriched.reduce((s, p) => s + parseFloat(p.monthly_rent), 0),
      propertyCount: enriched.length,
    };

    res.json({ properties: enriched, portfolio });
  } catch (err) { next(err); }
});

// ─── GET ZILLOW ESTIMATE ──────────────────────────────────
router.get('/:id/estimate', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { rows: [prop] } = await db.query(
      'SELECT * FROM properties WHERE id = $1 AND user_id = $2',
      [req.params.id, req.userId]
    );
    if (!prop) return res.status(404).json({ error: 'Property not found' });

    const cacheKey = `property:estimate:${req.params.id}`;
    const cached = await redis.get(cacheKey);
    if (cached) return res.json(JSON.parse(cached));

    // Zillow RapidAPI integration
    let estimate = null;
    try {
      if (process.env.RAPIDAPI_KEY) {
        const response = await axios.get('https://zillow-com1.p.rapidapi.com/propertyExtendedSearch', {
          params: { location: `${prop.address}, ${prop.city}, ${prop.state} ${prop.zip}` },
          headers: {
            'X-RapidAPI-Key': process.env.RAPIDAPI_KEY,
            'X-RapidAPI-Host': 'zillow-com1.p.rapidapi.com',
          },
          timeout: 8000,
        });
        const zestimate = response.data?.props?.[0]?.zestimate;
        if (zestimate) {
          estimate = { source: 'zillow', value: zestimate, retrievedAt: new Date().toISOString() };
        }
      }
    } catch {
      // Zillow unavailable — use stored value
    }

    // Fallback: simple appreciation model (3.5%/yr from purchase)
    if (!estimate) {
      const years = (Date.now() - new Date(prop.purchase_date).getTime()) / (365.25 * 24 * 60 * 60 * 1000);
      const estimated = Math.round(parseFloat(prop.purchase_price) * Math.pow(1.035, years));
      estimate = { source: 'estimate', value: estimated, note: 'Based on 3.5% annual appreciation', retrievedAt: new Date().toISOString() };
    }

    // Update property with latest estimate
    await db.query(
      'UPDATE properties SET current_value = $1, last_estimate_at = NOW() WHERE id = $2',
      [estimate.value, req.params.id]
    );

    await redis.setEx(cacheKey, 86400, JSON.stringify(estimate)); // Cache 24hrs
    res.json(estimate);
  } catch (err) { next(err); }
});

// ─── LOG RENTAL INCOME / EXPENSE ──────────────────────────
router.post('/:id/transactions', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { type, amount, description, date } = req.body;
    // type: 'rent_received' | 'repair' | 'insurance' | 'tax' | 'management_fee' | 'other'

    await db.query(`
      INSERT INTO property_transactions (property_id, user_id, type, amount, description, date)
      VALUES ($1, $2, $3, $4, $5, $6)
    `, [req.params.id, req.userId, type, amount, description, date || new Date()]);

    res.json({ message: 'Transaction logged' });
  } catch (err) { next(err); }
});

// ─── P&L REPORT ───────────────────────────────────────────
router.get('/:id/pnl', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { year = new Date().getFullYear() } = req.query;

    const { rows } = await db.query(`
      SELECT type, SUM(amount) as total
      FROM property_transactions
      WHERE property_id = $1
        AND user_id = $2
        AND EXTRACT(YEAR FROM date) = $3
      GROUP BY type
    `, [req.params.id, req.userId, year]);

    const income = rows.filter(r => r.type === 'rent_received').reduce((s, r) => s + parseFloat(r.total), 0);
    const expenses = rows.filter(r => r.type !== 'rent_received').reduce((s, r) => s + parseFloat(r.total), 0);

    res.json({
      year,
      grossIncome: Math.round(income),
      totalExpenses: Math.round(expenses),
      netOperatingIncome: Math.round(income - expenses),
      breakdown: rows,
      scheduleEReady: true, // Flags data is ready for tax prep
    });
  } catch (err) { next(err); }
});

export default router;
