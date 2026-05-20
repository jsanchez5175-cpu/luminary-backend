/**
 * LUMINARY — WEALTH INSTRUMENTS
 * HSA optimizer, stock equity tracker, 529 education savings.
 * Three features Monarch completely ignores.
 */

import { Router, Response, NextFunction } from 'express';
import { authenticate, AuthRequest } from '../middleware/auth';
import { db } from '../config/database';

const router = Router();
router.use(authenticate);

// ════════════════════════════════════════════════════════
// HSA OPTIMIZER
// ════════════════════════════════════════════════════════
const HSA_LIMITS_2026 = { individual: 4300, family: 8550, catchup: 1000 };

router.get('/hsa/summary', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { rows: [hsa] } = await db.query(
      'SELECT * FROM hsa_accounts WHERE user_id = $1', [req.userId]
    );

    const limit = (hsa?.coverage_type === 'family') ? HSA_LIMITS_2026.family : HSA_LIMITS_2026.individual;
    const balance = parseFloat(hsa?.balance || 0);
    const ytdContributions = parseFloat(hsa?.ytd_contributions || 0);
    const remaining = Math.max(0, limit - ytdContributions);

    // Tax savings calculation
    const marginalRate = 0.22; // est.
    const stateRate = 0.05;
    const ficaRate = 0.0765;
    const totalTaxRate = marginalRate + stateRate + ficaRate;
    const taxSavingsIfMaxed = Math.round(remaining * totalTaxRate);

    // 30-year growth if invested (HSA triple tax advantage)
    const projectedBalance30yr = Math.round(balance * Math.pow(1.07, 30) + (limit * 12) * ((Math.pow(1.07, 30) - 1) / 0.07));

    res.json({
      balance,
      ytdContributions,
      annualLimit: limit,
      remaining,
      taxSavingsIfMaxed,
      tripleAdvantage: {
        pretaxContributions: true,
        taxFreeGrowth: true,
        taxFreeWithdrawals: true,
        note: 'After 65, withdrawals for any purpose taxed as ordinary income — like a 401k bonus',
      },
      projectedBalance30yr,
      medicalExpenses: [], // populated from transactions
      reimbursableBalance: 0,
      investmentThreshold: 1000, // Most HSAs auto-invest above $1k
      insight: remaining > 0
        ? `Max your HSA now — saves ~$${taxSavingsIfMaxed.toLocaleString()} in taxes this year. It's the only account that's TRIPLE tax-advantaged.`
        : 'HSA maxed for 2026. 🎉 Consider investing the balance for long-term tax-free growth.',
    });
  } catch (err) { next(err); }
});

router.post('/hsa/expense', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { description, amount, date, category, receiptUrl } = req.body;
    await db.query(`
      INSERT INTO hsa_expenses (user_id, description, amount, date, category, receipt_url, is_reimbursed)
      VALUES ($1, $2, $3, $4, $5, $6, false)
    `, [req.userId, description, amount, date, category, receiptUrl || null]);
    res.json({ message: 'Medical expense logged for HSA reimbursement' });
  } catch (err) { next(err); }
});

// ════════════════════════════════════════════════════════
// STOCK OPTIONS & EQUITY TRACKER
// ════════════════════════════════════════════════════════
router.get('/equity/grants', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { rows } = await db.query(
      'SELECT * FROM equity_grants WHERE user_id = $1 ORDER BY grant_date DESC', [req.userId]
    );

    const enriched = rows.map(grant => {
      const now = new Date();
      const grantDate = new Date(grant.grant_date);
      const vestStart = new Date(grant.vest_start_date || grant.grant_date);
      const totalMonths = grant.vest_months || 48;
      const cliffMonths = grant.cliff_months || 12;

      const monthsElapsed = Math.max(0,
        (now.getFullYear() - vestStart.getFullYear()) * 12 +
        (now.getMonth() - vestStart.getMonth())
      );

      const cliffPassed = monthsElapsed >= cliffMonths;
      const vestedPct = cliffPassed ? Math.min(1, monthsElapsed / totalMonths) : 0;
      const vestedShares = Math.floor(parseFloat(grant.total_shares) * vestedPct);
      const unvestedShares = parseFloat(grant.total_shares) - vestedShares;

      const currentPrice = parseFloat(grant.current_price || grant.strike_price || 0);
      const strikePrice = parseFloat(grant.strike_price || 0);

      const vestedValue = vestedShares * currentPrice;
      const unvestedValue = unvestedShares * currentPrice;
      const intrinsicValue = grant.grant_type === 'stock_option'
        ? Math.max(0, (currentPrice - strikePrice) * vestedShares)
        : vestedValue;

      // Tax calculation for exercise
      const regularIncomeTax = grant.grant_type === 'nso'
        ? Math.round(intrinsicValue * 0.37) // NSO taxed as ordinary income
        : 0; // ISO may trigger AMT
      const ltcgTax = grant.grant_type === 'rsu'
        ? Math.round(vestedValue * 0.20) // RSU: shares taxed at LT cap gains if held >1yr
        : 0;

      return {
        ...grant,
        vestedPct: Math.round(vestedPct * 100),
        vestedShares,
        unvestedShares,
        vestedValue: Math.round(vestedValue),
        unvestedValue: Math.round(unvestedValue),
        intrinsicValue: Math.round(intrinsicValue),
        cliffPassed,
        nextVestDate: new Date(vestStart.setMonth(vestStart.getMonth() + cliffMonths + 1)).toISOString().slice(0, 10),
        taxEstimate: { regularIncome: regularIncomeTax, ltcg: ltcgTax },
      };
    });

    const totalVestedValue = enriched.reduce((s, g) => s + g.vestedValue, 0);
    const totalUnvestedValue = enriched.reduce((s, g) => s + g.unvestedValue, 0);

    res.json({
      grants: enriched,
      portfolio: {
        totalVestedValue: Math.round(totalVestedValue),
        totalUnvestedValue: Math.round(totalUnvestedValue),
        totalCompensationValue: Math.round(totalVestedValue + totalUnvestedValue),
      },
    });
  } catch (err) { next(err); }
});

router.post('/equity/grants', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const {
      company, ticker, grantType, totalShares, strikePrice,
      currentPrice, grantDate, vestStartDate, vestMonths, cliffMonths,
    } = req.body;

    const { rows: [grant] } = await db.query(`
      INSERT INTO equity_grants (
        user_id, company, ticker, grant_type, total_shares, strike_price,
        current_price, grant_date, vest_start_date, vest_months, cliff_months
      )
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
      RETURNING *
    `, [req.userId, company, ticker, grantType, totalShares, strikePrice,
        currentPrice, grantDate, vestStartDate, vestMonths || 48, cliffMonths || 12]);

    res.status(201).json({ grant });
  } catch (err) { next(err); }
});

// ESPP Calculator
router.post('/equity/espp-calc', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { offeringPrice, currentPrice, contribution, discountPct = 15, lookback = true } = req.body;

    const purchasePrice = lookback
      ? Math.min(parseFloat(offeringPrice), parseFloat(currentPrice)) * (1 - parseFloat(String(discountPct)) / 100)
      : parseFloat(currentPrice) * (1 - parseFloat(String(discountPct)) / 100);

    const shares = parseFloat(String(contribution)) / purchasePrice;
    const currentValue = shares * parseFloat(currentPrice);
    const gain = currentValue - parseFloat(String(contribution));
    const returnPct = (gain / parseFloat(String(contribution))) * 100;

    res.json({
      purchasePrice: Math.round(purchasePrice * 100) / 100,
      shares: Math.round(shares * 1000) / 1000,
      contribution: parseFloat(String(contribution)),
      currentValue: Math.round(currentValue * 100) / 100,
      gain: Math.round(gain * 100) / 100,
      returnPct: Math.round(returnPct * 10) / 10,
      insight: `ESPP gives you a guaranteed ${Math.round(returnPct)}% return at purchase. This is one of the best risk-free returns available — always maximize it.`,
    });
  } catch (err) { next(err); }
});

// ════════════════════════════════════════════════════════
// 529 EDUCATION SAVINGS
// ════════════════════════════════════════════════════════
const COLLEGE_COST_INFLATION = 0.05; // 5%/yr historically

router.get('/education/529', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { rows } = await db.query(
      'SELECT * FROM education_accounts WHERE user_id = $1', [req.userId]
    );

    const enriched = rows.map(acct => {
      const yearsUntilCollege = Math.max(0,
        new Date(acct.college_start_date).getFullYear() - new Date().getFullYear()
      );

      // Project college costs
      const currentAnnualCost = 55000; // avg private 4yr
      const projectedAnnualCost = Math.round(currentAnnualCost * Math.pow(1 + COLLEGE_COST_INFLATION, yearsUntilCollege));
      const totalProjectedCost = projectedAnnualCost * 4;

      // Project 529 growth at 7%
      const currentBalance = parseFloat(acct.balance);
      const monthlyContrib = parseFloat(acct.monthly_contribution || 0);
      const projectedBalance = Math.round(
        currentBalance * Math.pow(1.07, yearsUntilCollege) +
        monthlyContrib * 12 * ((Math.pow(1.07, yearsUntilCollege) - 1) / 0.07)
      );

      const gap = Math.max(0, totalProjectedCost - projectedBalance);
      const additionalMonthlyNeeded = gap > 0 && yearsUntilCollege > 0
        ? Math.round(gap / (yearsUntilCollege * 12))
        : 0;

      return {
        ...acct,
        yearsUntilCollege,
        projectedAnnualCost,
        totalProjectedCost,
        projectedBalance,
        gap,
        additionalMonthlyNeeded,
        onTrack: gap === 0,
        taxBenefit: `Contributions may be state-tax deductible. Check ${acct.state || 'your state'}'s 529 plan rules.`,
      };
    });

    res.json({ accounts: enriched });
  } catch (err) { next(err); }
});

router.post('/education/529', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { beneficiaryName, balance, monthlyContribution, collegeStartDate, state } = req.body;

    const { rows: [acct] } = await db.query(`
      INSERT INTO education_accounts (user_id, beneficiary_name, balance, monthly_contribution, college_start_date, state)
      VALUES ($1, $2, $3, $4, $5, $6) RETURNING *
    `, [req.userId, beneficiaryName, balance || 0, monthlyContribution || 0, collegeStartDate, state]);

    res.status(201).json({ account: acct });
  } catch (err) { next(err); }
});

// State tax deduction lookup
router.get('/education/state-deductions', async (_req, res) => {
  const deductions: Record<string, { hasDeduction: boolean; limit: string; notes: string }> = {
    NY: { hasDeduction: true, limit: '$5,000 single / $10,000 married', notes: 'Must use NY 529 plan' },
    CA: { hasDeduction: false, limit: 'None', notes: 'No state income tax deduction' },
    TX: { hasDeduction: false, limit: 'None', notes: 'No state income tax' },
    FL: { hasDeduction: false, limit: 'None', notes: 'No state income tax' },
    IL: { hasDeduction: true, limit: '$10,000 single / $20,000 married', notes: 'Any 529 plan' },
    VA: { hasDeduction: true, limit: '$4,000 per account', notes: 'Unlimited carryforward' },
    MI: { hasDeduction: true, limit: '$5,000 single / $10,000 married', notes: 'MI Education Savings Program only' },
    PA: { hasDeduction: true, limit: '$17,000 per beneficiary', notes: 'Any 529 plan' },
    OH: { hasDeduction: true, limit: '$4,000 per beneficiary', notes: 'Ohio 529 only' },
  };
  res.json({ deductions, note: 'Consult a tax advisor for current year limits.' });
});

export default router;
