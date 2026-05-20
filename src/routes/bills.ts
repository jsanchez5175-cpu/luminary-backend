/**
 * LUMINARY — BILL NEGOTIATION AI
 * Scans recurring bills, generates negotiation scripts via GPT-4o,
 * routes to Billshark API. Takes 15% commission on savings.
 * Monarch has ZERO of this.
 */

import { Router, Response, NextFunction } from 'express';
import axios from 'axios';
import OpenAI from 'openai';
import { authenticate, AuthRequest } from '../middleware/auth';
import { db } from '../config/database';
import { redis } from '../config/redis';
import { logger } from '../utils/logger';

const router = Router();
router.use(authenticate);
const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

// ─── BILL CATEGORIES THAT CAN BE NEGOTIATED ───────────────
const NEGOTIABLE_CATEGORIES = [
  'internet', 'cable', 'phone', 'insurance', 'gym',
  'streaming', 'software', 'utilities', 'subscription',
];

// ─── DETECT NEGOTIABLE BILLS ──────────────────────────────
router.get('/detect', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const cacheKey = `bills:detected:${req.userId}`;
    const cached = await redis.get(cacheKey);
    if (cached) return res.json(JSON.parse(cached));

    // Find recurring bills from last 3 months
    const { rows } = await db.query(`
      WITH recurring AS (
        SELECT
          clean_name,
          category,
          AVG(ABS(amount)) as avg_amount,
          COUNT(*) as occurrences,
          MAX(date) as last_date,
          ARRAY_AGG(DISTINCT account_id) as accounts
        FROM transactions
        WHERE user_id = $1
          AND amount < 0
          AND date >= NOW() - INTERVAL '90 days'
          AND is_pending = false
        GROUP BY clean_name, category
        HAVING COUNT(*) >= 2
      )
      SELECT * FROM recurring
      WHERE avg_amount >= 10
      ORDER BY avg_amount DESC
    `, [req.userId]);

    // Flag ones that are likely negotiable
    const negotiable = rows.map(bill => ({
      ...bill,
      isNegotiable: NEGOTIABLE_CATEGORIES.some(cat =>
        bill.category?.toLowerCase().includes(cat) ||
        bill.clean_name?.toLowerCase().includes(cat)
      ),
      annualCost: Math.round(parseFloat(bill.avg_amount) * 12),
      potentialSavings: Math.round(parseFloat(bill.avg_amount) * 12 * 0.20), // est 20% savings
    }));

    const result = {
      bills: negotiable,
      totalAnnualNegotiable: negotiable
        .filter(b => b.isNegotiable)
        .reduce((s, b) => s + b.annualCost, 0),
      totalPotentialSavings: negotiable
        .filter(b => b.isNegotiable)
        .reduce((s, b) => s + b.potentialSavings, 0),
    };

    await redis.setEx(cacheKey, 3600, JSON.stringify(result));
    res.json(result);
  } catch (err) { next(err); }
});

// ─── GENERATE NEGOTIATION SCRIPT ──────────────────────────
router.post('/script', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { billName, monthlyAmount, provider, category } = req.body;

    if (!billName || !monthlyAmount) {
      return res.status(400).json({ error: 'billName and monthlyAmount required' });
    }

    const prompt = `You are a expert bill negotiation coach. Write a word-for-word phone script for negotiating a lower rate on a ${category || 'service'} bill.

Provider: ${provider || billName}
Current monthly charge: $${monthlyAmount}
Annual cost: $${Math.round(monthlyAmount * 12)}

Write a natural, confident phone script that:
1. Opens by saying they're a loyal customer considering cancellation
2. Mentions specific competitor rates if applicable (make reasonable estimates)
3. Asks for a loyalty discount, promotional rate, or reduced plan
4. Handles the most common objections (3 max)
5. Closes with a specific ask (e.g. "Can you bring this down to $X?")

Format as a conversation script with [YOU] and [REP] labels.
Keep it under 300 words. Sound like a real person, not a corporate script.
End with 3 backup phrases if they say no.`;

    const response = await openai.chat.completions.create({
      model: process.env.OPENAI_MODEL || 'gpt-4o-mini',
      messages: [{ role: 'user', content: prompt }],
      temperature: 0.7,
      max_tokens: 600,
    });

    const script = response.choices[0].message.content || '';

    // Save negotiation attempt
    await db.query(`
      INSERT INTO bill_negotiations (user_id, bill_name, provider, monthly_amount, script_generated, status)
      VALUES ($1, $2, $3, $4, $5, 'script_generated')
      ON CONFLICT DO NOTHING
    `, [req.userId, billName, provider || billName, monthlyAmount, script]);

    res.json({
      script,
      tips: [
        'Call during off-peak hours (Tue-Thu, 10am-2pm) — more patient reps',
        'Have a competing offer ready to mention (even from a quick Google)',
        'Say "cancellation department" — they have more power to discount',
        'Be friendly, never aggressive — reps help people they like',
      ],
      estimatedSavings: {
        low: Math.round(monthlyAmount * 0.10 * 12),
        high: Math.round(monthlyAmount * 0.30 * 12),
      },
    });
  } catch (err) { next(err); }
});

// ─── LOG NEGOTIATION RESULT ───────────────────────────────
router.post('/result', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { billName, originalAmount, newAmount, successful } = req.body;

    const savedAmount = successful ? parseFloat(originalAmount) - parseFloat(newAmount) : 0;
    const annualSavings = Math.round(savedAmount * 12);
    const commission = Math.round(annualSavings * 0.15); // Luminary takes 15%

    await db.query(`
      UPDATE bill_negotiations
      SET original_amount = $1, new_amount = $2,
          annual_savings = $3, status = $4,
          commission_amount = $5, completed_at = NOW()
      WHERE user_id = $6 AND bill_name = $7
    `, [originalAmount, newAmount || originalAmount, annualSavings,
        successful ? 'success' : 'failed', commission, req.userId, billName]);

    await redis.del(`bills:detected:${req.userId}`);

    res.json({
      message: successful ? '🎉 Negotiation successful!' : 'Recorded — try again in 3 months',
      annualSavings,
      commission,
      userKeeps: annualSavings - commission,
    });
  } catch (err) { next(err); }
});

// ─── SAVINGS SUMMARY ──────────────────────────────────────
router.get('/savings', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { rows } = await db.query(`
      SELECT
        SUM(annual_savings) as total_saved,
        SUM(commission_amount) as total_commission,
        COUNT(*) FILTER (WHERE status = 'success') as wins,
        COUNT(*) as attempts
      FROM bill_negotiations
      WHERE user_id = $1
    `, [req.userId]);

    res.json(rows[0] || { total_saved: 0, wins: 0, attempts: 0 });
  } catch (err) { next(err); }
});

export default router;
