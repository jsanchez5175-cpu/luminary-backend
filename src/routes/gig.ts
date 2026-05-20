/**
 * LUMINARY — SIDE HUSTLE & 1099 TRACKER
 * Auto-tags gig income, tracks deductions, calculates quarterly taxes.
 * 73M gig workers. QuickBooks Self-Employed charges $15/mo for this.
 * We include it in Pro.
 */

import { Router, Response, NextFunction } from 'express';
import { authenticate, AuthRequest } from '../middleware/auth';
import { db } from '../config/database';
import { redis } from '../config/redis';

const router = Router();
router.use(authenticate);

// IRS 2026 SE tax rate and quarterly due dates
const SE_TAX_RATE = 0.1530; // 15.3% self-employment tax
const INCOME_TAX_RATE = 0.22; // Estimated federal (22% bracket)
const QUARTERLY_DATES = ['Apr 15', 'Jun 16', 'Sep 15', 'Jan 15'];

// Known 1099 income sources to auto-detect
const GIG_INCOME_PATTERNS = [
  'UBER', 'LYFT', 'DOORDASH', 'INSTACART', 'GRUBHUB', 'AMAZON FLEX',
  'UPWORK', 'FIVERR', 'TOPTAL', 'ETSY', 'SHOPIFY', 'STRIPE',
  'PAYPAL', 'VENMO', 'CASH APP', 'ZELLE', 'SQUARE', 'CLOVER',
  'AIRBNB', 'VRBO', 'ROVER', 'WAG', 'TASKRABBIT', 'THUMBTACK',
];

// ─── AUTO-DETECT GIG INCOME ───────────────────────────────
router.get('/detect-income', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { year = new Date().getFullYear() } = req.query;

    const { rows } = await db.query(`
      SELECT clean_name, raw_name, SUM(amount) as total, COUNT(*) as count,
             ARRAY_AGG(date ORDER BY date) as dates
      FROM transactions
      WHERE user_id = $1
        AND amount > 0
        AND EXTRACT(YEAR FROM date) = $2
        AND (
          ${GIG_INCOME_PATTERNS.map((_, i) => `UPPER(raw_name) LIKE $${i + 3}`).join(' OR ')}
        )
      GROUP BY clean_name, raw_name
      ORDER BY total DESC
    `, [req.userId, year, ...GIG_INCOME_PATTERNS.map(p => `%${p}%`)]);

    const totalGigIncome = rows.reduce((s, r) => s + parseFloat(r.total), 0);
    const seTax = Math.round(totalGigIncome * SE_TAX_RATE);
    const incomeTax = Math.round(totalGigIncome * INCOME_TAX_RATE);
    const totalTaxOwed = seTax + incomeTax;

    res.json({
      gigIncomes: rows,
      totalGigIncome: Math.round(totalGigIncome),
      taxEstimate: {
        selfEmploymentTax: seTax,
        incomeTax,
        total: totalTaxOwed,
        quarterlyPayment: Math.round(totalTaxOwed / 4),
      },
      note: 'Includes Uber, DoorDash, Airbnb, Upwork, Stripe, PayPal and 20+ other gig platforms',
    });
  } catch (err) { next(err); }
});

// ─── TRACK DEDUCTIBLE EXPENSE ─────────────────────────────
router.post('/deductions', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { description, amount, category, date, mileage, receiptUrl } = req.body;
    // category: 'mileage' | 'home_office' | 'equipment' | 'software' | 'meals' | 'travel' | 'other'

    const deductionAmount = category === 'mileage'
      ? Math.round((mileage || 0) * 0.67 * 100) / 100 // 2024 IRS rate: 67¢/mile
      : parseFloat(amount) || 0;

    await db.query(`
      INSERT INTO gig_deductions (user_id, description, amount, category, date, mileage, receipt_url, tax_year)
      VALUES ($1, $2, $3, $4, $5, $6, $7, EXTRACT(YEAR FROM $5::date))
    `, [req.userId, description, deductionAmount, category, date || new Date(), mileage || 0, receiptUrl || null]);

    res.json({
      message: 'Deduction logged',
      deductionAmount,
      taxSavings: Math.round(deductionAmount * (SE_TAX_RATE + INCOME_TAX_RATE)),
    });
  } catch (err) { next(err); }
});

// ─── GET ALL DEDUCTIONS ───────────────────────────────────
router.get('/deductions', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { year = new Date().getFullYear() } = req.query;

    const { rows } = await db.query(`
      SELECT category, SUM(amount) as total, COUNT(*) as count, SUM(mileage) as total_miles
      FROM gig_deductions
      WHERE user_id = $1 AND tax_year = $2
      GROUP BY category ORDER BY total DESC
    `, [req.userId, year]);

    const totalDeductions = rows.reduce((s, r) => s + parseFloat(r.total), 0);

    res.json({
      deductions: rows,
      totalDeductions: Math.round(totalDeductions),
      estimatedTaxSavings: Math.round(totalDeductions * (SE_TAX_RATE + INCOME_TAX_RATE)),
      totalMiles: rows.find(r => r.category === 'mileage')?.total_miles || 0,
    });
  } catch (err) { next(err); }
});

// ─── QUARTERLY TAX ESTIMATE ───────────────────────────────
router.get('/quarterly-taxes', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const year = new Date().getFullYear();
    const currentQ = Math.ceil((new Date().getMonth() + 1) / 3);

    // Get YTD gig income
    const { rows: [income] } = await db.query(`
      SELECT COALESCE(SUM(amount), 0) as total
      FROM transactions
      WHERE user_id = $1
        AND amount > 0
        AND EXTRACT(YEAR FROM date) = $2
        AND (${GIG_INCOME_PATTERNS.map((_, i) => `UPPER(raw_name) LIKE $${i + 3}`).join(' OR ')})
    `, [req.userId, year, ...GIG_INCOME_PATTERNS.map(p => `%${p}%`)]);

    // Get YTD deductions
    const { rows: [deductions] } = await db.query(`
      SELECT COALESCE(SUM(amount), 0) as total
      FROM gig_deductions WHERE user_id = $1 AND tax_year = $2
    `, [req.userId, year]);

    const netIncome = parseFloat(income.total) - parseFloat(deductions.total);
    const annualizedIncome = (netIncome / currentQ) * 4;
    const annualTax = Math.round(annualizedIncome * (SE_TAX_RATE + INCOME_TAX_RATE));
    const quarterlyPayment = Math.round(annualTax / 4);

    res.json({
      year, currentQuarter: currentQ,
      ytdGigIncome: Math.round(parseFloat(income.total)),
      ytdDeductions: Math.round(parseFloat(deductions.total)),
      netIncome: Math.round(netIncome),
      annualizedIncome: Math.round(annualizedIncome),
      quarterlyPayment,
      nextDueDate: QUARTERLY_DATES[currentQ] || QUARTERLY_DATES[0],
      payments: QUARTERLY_DATES.map((date, i) => ({
        quarter: `Q${i + 1}`,
        dueDate: date,
        amount: quarterlyPayment,
        status: i < currentQ - 1 ? 'past' : i === currentQ - 1 ? 'due' : 'upcoming',
      })),
      paymentLink: 'https://www.irs.gov/payments/direct-pay',
    });
  } catch (err) { next(err); }
});

// ─── SCHEDULE C SUMMARY ───────────────────────────────────
router.get('/schedule-c', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { year = new Date().getFullYear() - 1 } = req.query;

    const [incomeRes, deductionRes] = await Promise.all([
      db.query(`
        SELECT COALESCE(SUM(amount), 0) as total FROM transactions
        WHERE user_id = $1 AND amount > 0 AND EXTRACT(YEAR FROM date) = $2
          AND (${GIG_INCOME_PATTERNS.map((_, i) => `UPPER(raw_name) LIKE $${i + 3}`).join(' OR ')})
      `, [req.userId, year, ...GIG_INCOME_PATTERNS.map(p => `%${p}%`)]),
      db.query(`
        SELECT category, SUM(amount) as total FROM gig_deductions
        WHERE user_id = $1 AND tax_year = $2 GROUP BY category
      `, [req.userId, year]),
    ]);

    const grossIncome = Math.round(parseFloat(incomeRes.rows[0].total));
    const totalExpenses = Math.round(deductionRes.rows.reduce((s, r) => s + parseFloat(r.total), 0));
    const netProfit = grossIncome - totalExpenses;
    const seTax = Math.round(netProfit * SE_TAX_RATE);
    const deductibleSE = Math.round(seTax * 0.5); // 50% of SE tax is deductible

    res.json({
      year,
      grossIncome,
      expenses: {
        total: totalExpenses,
        breakdown: deductionRes.rows,
      },
      netProfit,
      selfEmploymentTax: seTax,
      deductibleSETax: deductibleSE,
      adjustedNetProfit: netProfit - deductibleSE,
      readyForTurboTax: true,
      note: `Export this data directly to TurboTax Self-Employed or H&R Block`,
    });
  } catch (err) { next(err); }
});

export default router;
