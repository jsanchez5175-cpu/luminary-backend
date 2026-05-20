import { Router, Response, NextFunction } from 'express';
import { authenticate, AuthRequest } from '../middleware/auth';
import {
  generateDailyBriefing,
  chatWithAnalyst,
  analyzeSpendingAnomaly,
  parsePayStubImage,
  generateCryptoCommentary,
  buildFinancialSnapshot,
} from '../services/aiAnalyst';
import { redis } from '../config/redis';

const router = Router();
router.use(authenticate);

// ─── DAILY BRIEFING ───────────────────────────────────────
// Returns 4 personalized AI insights based on real user data
router.get('/briefing', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const insights = await generateDailyBriefing(req.userId!);
    res.json({ insights, generatedAt: new Date().toISOString() });
  } catch (err) { next(err); }
});

// ─── CHAT WITH ANALYST ────────────────────────────────────
// Conversational AI with full financial context
router.post('/chat', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { message, history = [] } = req.body;
    if (!message?.trim()) return res.status(400).json({ error: 'Message required' });
    if (message.length > 500) return res.status(400).json({ error: 'Message too long (max 500 chars)' });

    const reply = await chatWithAnalyst(req.userId!, message.trim(), history);
    res.json({ reply, timestamp: new Date().toISOString() });
  } catch (err) { next(err); }
});

// ─── FINANCIAL SNAPSHOT ───────────────────────────────────
// Raw financial data that powers all AI features
router.get('/snapshot', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const snapshot = await buildFinancialSnapshot(req.userId!);
    res.json(snapshot);
  } catch (err) { next(err); }
});

// ─── SPENDING ANOMALY ANALYSIS ────────────────────────────
router.post('/analyze-spending', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { category, currentAmount, avgAmount } = req.body;
    if (!category || !currentAmount || !avgAmount) {
      return res.status(400).json({ error: 'category, currentAmount, avgAmount required' });
    }
    const analysis = await analyzeSpendingAnomaly(req.userId!, category, currentAmount, avgAmount);
    res.json({ analysis });
  } catch (err) { next(err); }
});

// ─── PAY STUB OCR ─────────────────────────────────────────
router.post('/parse-paystub', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { imageBase64 } = req.body;
    if (!imageBase64) return res.status(400).json({ error: 'imageBase64 required' });

    const parsed = await parsePayStubImage(imageBase64);
    res.json({ parsed, parsedAt: new Date().toISOString() });
  } catch (err) { next(err); }
});

// ─── CRYPTO COMMENTARY ────────────────────────────────────
router.post('/crypto-commentary', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { prices } = req.body;
    if (!prices?.length) return res.status(400).json({ error: 'prices array required' });

    // Cache 30 min — same commentary for all users in that window
    const cacheKey = `ai:crypto:commentary:${new Date().toISOString().slice(0, 16)}`;
    const cached = await redis.get(cacheKey);
    if (cached) return res.json({ commentary: cached });

    const commentary = await generateCryptoCommentary(prices);
    await redis.setEx(cacheKey, 1800, commentary);
    res.json({ commentary });
  } catch (err) { next(err); }
});

// ─── INSIGHT HISTORY ──────────────────────────────────────
router.get('/history', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { db } = await import('../config/database');
    const { rows } = await db.query(`
      SELECT id, insight_type, content, model, tokens_used, created_at
      FROM ai_insights
      WHERE user_id = $1
      ORDER BY created_at DESC
      LIMIT 20
    `, [req.userId]);
    res.json({ history: rows });
  } catch (err) { next(err); }
});

// ─── FIRE PROJECTION ─────────────────────────────────────
router.get('/fire-projection', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { years = 20, returnRate = 7, inflationRate = 3 } = req.query;
    const snapshot = await buildFinancialSnapshot(req.userId!);

    const r = parseFloat(returnRate as string) / 100;
    const inf = parseFloat(inflationRate as string) / 100;
    const yrs = parseInt(years as string);
    const monthly = snapshot.monthlyIncome - snapshot.monthlySpending;

    // Compound growth scenarios
    const scenarios = [
      { label: 'Conservative', rate: r - 0.02 },
      { label: 'Moderate', rate: r },
      { label: 'Aggressive', rate: r + 0.03 },
    ].map(s => {
      const annualRate = Math.max(0.01, s.rate);
      const projected = snapshot.netWorth * Math.pow(1 + annualRate, yrs) +
        monthly * 12 * ((Math.pow(1 + annualRate, yrs) - 1) / annualRate);
      const real = projected / Math.pow(1 + inf, yrs);
      return { label: s.label, rate: s.rate, projected: Math.round(projected), real: Math.round(real) };
    });

    res.json({
      snapshot: {
        currentNetWorth: snapshot.netWorth,
        monthlySurplus: monthly,
        fireNumber: snapshot.fireNumber,
        fireDate: snapshot.fireDate,
      },
      scenarios,
      impactMoves: [
        { label: '+$500/mo savings', extra30yr: Math.round(500 * 12 * ((Math.pow(1.07, 30) - 1) / 0.07)) },
        { label: 'Max 401k', extra30yr: Math.round((23500 - snapshot.k401Balance) * Math.pow(1.07, 30) * 0.4) },
        { label: '5% BTC allocation', extra30yr: Math.round(snapshot.netWorth * 0.05 * Math.pow(1.12, 30)) },
      ],
    });
  } catch (err) { next(err); }
});

export default router;
