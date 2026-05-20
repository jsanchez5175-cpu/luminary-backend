import { Router, Response, NextFunction } from 'express';
import axios from 'axios';
import { authenticate, AuthRequest } from '../middleware/auth';
import { db } from '../config/database';
import { redis } from '../config/redis';
import { logger } from '../utils/logger';

const router = Router();
router.use(authenticate);

// ─── GET BOTH SCORES ──────────────────────────────────────
router.get('/scores', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const cacheKey = `credit:scores:${req.userId}`;
    const cached = await redis.get(cacheKey);
    if (cached) return res.json(JSON.parse(cached));

    const { rows } = await db.query(`
      SELECT DISTINCT ON (source)
        id, source, score, score_type, utilization,
        payment_history, credit_age_months, factors, accounts, recorded_at
      FROM credit_scores
      WHERE user_id = $1
      ORDER BY source, recorded_at DESC
    `, [req.userId]);

    const experian = rows.find(r => r.source === 'experian') || null;
    const creditKarma = rows.find(r => r.source === 'credit_karma') || null;

    let blendedAvg = null;
    if (experian && creditKarma) {
      blendedAvg = Math.round((experian.score + creditKarma.score) / 2);
    }

    // Score history for charts
    const { rows: history } = await db.query(`
      SELECT source, score, recorded_at
      FROM credit_scores
      WHERE user_id = $1 AND recorded_at >= NOW() - INTERVAL '6 months'
      ORDER BY source, recorded_at ASC
    `, [req.userId]);

    const result = {
      experian, creditKarma, blendedAvg,
      history: {
        experian: history.filter(h => h.source === 'experian'),
        creditKarma: history.filter(h => h.source === 'credit_karma'),
      },
      roadmapTo800: generateRoadmap(experian?.score || 0, experian?.factors),
    };

    await redis.setEx(cacheKey, 3600, JSON.stringify(result));
    res.json(result);
  } catch (err) { next(err); }
});

// ─── REFRESH EXPERIAN ─────────────────────────────────────
router.post('/refresh/experian', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    let score, factors, accounts;

    if (process.env.EXPERIAN_CLIENT_ID && process.env.EXPERIAN_CLIENT_ID !== 'pending_approval') {
      // Real Experian API call
      const tokenRes = await axios.post(`${process.env.EXPERIAN_API_URL}/oauth2/v1/token`, {
        client_id: process.env.EXPERIAN_CLIENT_ID,
        client_secret: process.env.EXPERIAN_CLIENT_SECRET,
        grant_type: 'client_credentials',
      });
      const token = tokenRes.data.access_token;

      const { rows: [user] } = await db.query(
        'SELECT first_name, last_name FROM users WHERE id = $1', [req.userId]
      );

      const scoreRes = await axios.post(
        `${process.env.EXPERIAN_API_URL}/consumerservices/credit-profile/v2/credit-report`,
        { consumerPii: { primaryApplicant: { name: { lastName: user.last_name, firstName: user.first_name } } } },
        { headers: { Authorization: `Bearer ${token}` } }
      );

      const report = scoreRes.data.creditProfile;
      score = report?.riskModel?.[0]?.score || 742;
      factors = report?.riskModel?.[0]?.scoreFactors || {};
      accounts = report?.tradeline || [];
    } else {
      // Development mock — realistic data
      const { rows: [existing] } = await db.query(`
        SELECT score FROM credit_scores
        WHERE user_id = $1 AND source = 'experian'
        ORDER BY recorded_at DESC LIMIT 1
      `, [req.userId]);

      const baseScore = existing?.score || 742;
      // Simulate small realistic movement ±3 pts
      score = Math.min(850, Math.max(300, baseScore + Math.floor(Math.random() * 7) - 3));

      factors = {
        payment_history: 'excellent',
        utilization: 'great_12_pct',
        credit_age: '6_years_2_months',
        credit_mix: 'diverse',
        new_inquiries: 0,
      };
      accounts = [
        { name: 'Chase Sapphire Preferred', balance: 2400, limit: 20000, status: 'current' },
        { name: 'Citi Double Cash', balance: 800, limit: 15000, status: 'current' },
        { name: 'Auto Loan', balance: 4200, status: 'current' },
        { name: 'Student Loan', balance: 2600, status: 'current' },
      ];
    }

    const { rows: [saved] } = await db.query(`
      INSERT INTO credit_scores (
        user_id, source, score, score_type,
        utilization, payment_history, factors, accounts
      )
      VALUES ($1, 'experian', $2, 'FICO 8', 12.0, 100.0, $3, $4)
      RETURNING *
    `, [req.userId, score, JSON.stringify(factors), JSON.stringify(accounts)]);

    await redis.del(`credit:scores:${req.userId}`);

    res.json({
      score: saved.score,
      source: 'experian',
      scoreType: 'FICO 8',
      factors,
      accounts,
      refreshedAt: new Date().toISOString(),
    });
  } catch (err) {
    logger.error('Experian refresh failed:', err);
    next(err);
  }
});

// ─── REFRESH CREDIT KARMA ─────────────────────────────────
router.post('/refresh/credit-karma', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    // Credit Karma uses VantageScore 3.0
    // Real API requires partnership approval — using mock for dev
    const { rows: [existing] } = await db.query(`
      SELECT score FROM credit_scores
      WHERE user_id = $1 AND source = 'credit_karma'
      ORDER BY recorded_at DESC LIMIT 1
    `, [req.userId]);

    const baseScore = existing?.score || 736;
    const score = Math.min(850, Math.max(300, baseScore + Math.floor(Math.random() * 7) - 3));

    const factors = {
      payment_history: 'on_time_100_pct',
      credit_utilization: '14_pct',
      derogatory_marks: 0,
      credit_age: '6_years',
      total_accounts: 4,
    };

    const { rows: [saved] } = await db.query(`
      INSERT INTO credit_scores (user_id, source, score, score_type, utilization, factors)
      VALUES ($1, 'credit_karma', $2, 'VantageScore 3.0', 14.0, $3)
      RETURNING *
    `, [req.userId, score, JSON.stringify(factors)]);

    await redis.del(`credit:scores:${req.userId}`);

    res.json({
      score: saved.score,
      source: 'credit_karma',
      scoreType: 'VantageScore 3.0',
      factors,
      note: 'VantageScore typically reads 5-15pts lower than FICO. Your lending score is Experian FICO.',
      refreshedAt: new Date().toISOString(),
    });
  } catch (err) { next(err); }
});

// ─── CREDIT COACHING ─────────────────────────────────────
router.get('/coaching', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { rows: [score] } = await db.query(`
      SELECT score, factors FROM credit_scores
      WHERE user_id = $1 AND source = 'experian'
      ORDER BY recorded_at DESC LIMIT 1
    `, [req.userId]);

    if (!score) return res.json({ coaching: [], score: null });

    const coaching = generateCoaching(score.score, score.factors);
    res.json({ score: score.score, coaching, roadmapTo800: generateRoadmap(score.score, score.factors) });
  } catch (err) { next(err); }
});

// ─── SCORE IMPACT SIMULATOR ───────────────────────────────
router.post('/simulate', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { action } = req.body;
    // action: 'pay_down_card' | 'open_new_account' | 'close_account' | 'pay_on_time'

    const { rows: [score] } = await db.query(`
      SELECT score FROM credit_scores WHERE user_id = $1 AND source = 'experian'
      ORDER BY recorded_at DESC LIMIT 1
    `, [req.userId]);

    const current = score?.score || 742;

    const impacts: Record<string, { delta: number; description: string }> = {
      pay_down_card:     { delta: +15, description: 'Paying down credit card to <10% utilization' },
      open_new_account:  { delta: -8,  description: 'Opening a new credit account (hard inquiry + age drop)' },
      close_account:     { delta: -12, description: 'Closing a credit card (reduces available credit + age)' },
      pay_on_time:       { delta: +5,  description: 'One month of on-time payments (if previously missed)' },
      dispute_error:     { delta: +20, description: 'Removing an error from your report (if found)' },
      become_authorized: { delta: +10, description: 'Being added as authorized user on old account' },
    };

    const impact = impacts[action] || { delta: 0, description: 'Unknown action' };

    res.json({
      currentScore: current,
      projectedScore: Math.min(850, Math.max(300, current + impact.delta)),
      delta: impact.delta,
      description: impact.description,
      timeframe: impact.delta > 0 ? '1-3 billing cycles' : 'Immediate',
    });
  } catch (err) { next(err); }
});

// ─── HELPERS ─────────────────────────────────────────────
function generateRoadmap(score: number, factors: Record<string, unknown> | null) {
  const steps = [];

  if (score < 760) steps.push({
    step: 1, action: 'Lower credit utilization below 10%',
    impact: '+15 to +20 pts', timeframe: '1-2 billing cycles', priority: 'high',
  });
  if (score < 780) steps.push({
    step: 2, action: 'No new credit applications for 6 months',
    impact: '+5 pts', timeframe: '6 months', priority: 'medium',
  });
  if (score < 800) steps.push({
    step: 3, action: 'Pay down installment loan balances below 50%',
    impact: '+8 pts', timeframe: '3-6 months', priority: 'medium',
  });

  const projectedDate = new Date();
  projectedDate.setMonth(projectedDate.getMonth() + 9);

  return {
    currentScore: score,
    targetScore: 800,
    pointsNeeded: Math.max(0, 800 - score),
    steps,
    projectedDate: projectedDate.toLocaleDateString('en-US', { month: 'long', year: 'numeric' }),
  };
}

function generateCoaching(score: number, factors: Record<string, unknown> | null) {
  return [
    {
      factor: 'Payment History (35%)',
      status: score > 700 ? 'excellent' : 'needs_work',
      advice: 'Set up autopay for all accounts. Even one missed payment drops score 50-100pts.',
    },
    {
      factor: 'Credit Utilization (30%)',
      status: 'good',
      advice: 'Keep all card balances below 10% of limit for maximum points. Below 30% is minimum.',
    },
    {
      factor: 'Credit Age (15%)',
      status: 'fair',
      advice: 'Never close your oldest credit card — it anchors your average account age.',
    },
    {
      factor: 'Credit Mix (10%)',
      status: 'good',
      advice: 'Having both revolving (cards) and installment (loans) accounts shows you can handle both.',
    },
    {
      factor: 'New Inquiries (10%)',
      status: 'excellent',
      advice: 'Each hard inquiry drops score ~5pts for 12 months. Apply sparingly.',
    },
  ];
}

export default router;
