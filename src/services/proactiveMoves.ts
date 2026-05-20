/**
 * LUMINARY — PROACTIVE MONEY MOVES ENGINE
 * Goldman AI doesn't just show data — it drafts the action.
 * Monarch shows dashboards. Luminary says "here's the move, here's why."
 * Runs nightly. Pushes personalized opportunities to each user.
 */

import OpenAI from 'openai';
import { db } from '../config/database';
import { redis } from '../config/redis';
import { logger } from '../utils/logger';
import { broadcastToUser } from '../websocket/server';

const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

// ─── MOVE TYPES ───────────────────────────────────────────
export type MoveType =
  | 'high_yield_savings'   // HYSAs paying more than current
  | 'cd_expiring'          // CD about to expire
  | 'rate_drop_opportunity'// Fed cut → refi opportunity
  | 'credit_card_offer'    // Better rewards card available
  | 'tax_loss_harvest'     // Crypto/stock down → harvest loss
  | 'subscription_waste'   // Duplicate or unused subscriptions
  | 'emergency_fund_gap'   // Below 3 months expenses
  | 'rebalance_needed'     // Portfolio drift > 5%
  | 'bill_increase'        // Bill went up vs last month
  | 'salary_benchmark'     // Salary below market rate
  | '401k_match_gap'       // Not capturing full employer match
  | 'insurance_gap';       // Detected missing coverage

interface ProactiveMove {
  type: MoveType;
  headline: string;
  detail: string;
  action: string;
  actionUrl?: string;
  impact: string;
  urgency: 'low' | 'medium' | 'high';
  expiry?: string; // When the opportunity expires
}

// ─── NIGHTLY SCAN ENGINE ──────────────────────────────────
export async function runNightlyMovesScan(): Promise<void> {
  logger.info('Running proactive money moves scan...');

  const { rows: users } = await db.query(`
    SELECT id FROM users
    WHERE subscription_tier IN ('pro', 'goldman')
      AND onboarding_complete = true
  `);

  for (const user of users) {
    try {
      await scanUserForMoves(user.id);
    } catch (err) {
      logger.error(`Moves scan failed for user ${user.id}:`, err);
    }
    await new Promise(r => setTimeout(r, 200)); // Rate limiting
  }

  logger.info(`Proactive scan complete: ${users.length} users`);
}

// ─── SCAN INDIVIDUAL USER ─────────────────────────────────
export async function scanUserForMoves(userId: string): Promise<ProactiveMove[]> {
  const cacheKey = `moves:${userId}:${new Date().toDateString()}`;
  const cached = await redis.get(cacheKey);
  if (cached) return JSON.parse(cached);

  const moves: ProactiveMove[] = [];

  // Parallel checks
  const [accounts, k401, recentTxns, subscriptions, crypto] = await Promise.all([
    db.query(`SELECT * FROM accounts WHERE user_id = $1 AND is_hidden = false`, [userId]),
    db.query(`SELECT * FROM k401_records WHERE user_id = $1`, [userId]),
    db.query(`
      SELECT clean_name, category, AVG(ABS(amount)) as avg_amt, COUNT(*) as count
      FROM transactions WHERE user_id = $1 AND date >= NOW() - INTERVAL '60 days' AND amount < 0
      GROUP BY clean_name, category ORDER BY count DESC
    `, [userId]),
    db.query(`
      SELECT clean_name, AVG(ABS(amount)) as amount
      FROM transactions WHERE user_id = $1 AND is_recurring = true AND amount < 0
      GROUP BY clean_name
    `, [userId]),
    db.query(`SELECT * FROM crypto_holdings WHERE user_id = $1`, [userId]),
  ]);

  // ── 1. EMERGENCY FUND CHECK ────────────────────────────
  const monthlySpending = recentTxns.rows.reduce((s, r) => s + parseFloat(r.avg_amt), 0);
  const checkingSavings = accounts.rows
    .filter(a => ['checking', 'savings'].includes(a.account_type))
    .reduce((s, a) => s + parseFloat(a.current_balance), 0);
  const emergencyMonths = monthlySpending > 0 ? checkingSavings / monthlySpending : 0;

  if (emergencyMonths < 3) {
    moves.push({
      type: 'emergency_fund_gap',
      headline: `Emergency fund is only ${emergencyMonths.toFixed(1)} months — you need 3-6`,
      detail: `If you lost your income tomorrow, your savings would last ${emergencyMonths.toFixed(1)} months. Financial experts recommend 3-6 months. You need $${Math.round((3 - emergencyMonths) * monthlySpending).toLocaleString()} more.`,
      action: 'Set up an auto-transfer of $500/month to your savings until you hit 3 months.',
      impact: `Protect $${Math.round(monthlySpending * 3).toLocaleString()} in emergency coverage`,
      urgency: emergencyMonths < 1 ? 'high' : 'medium',
    });
  }

  // ── 2. 401k MATCH GAP ─────────────────────────────────
  const k = k401.rows[0];
  if (k && parseFloat(k.contribution_pct) < parseFloat(k.employer_match_pct)) {
    const gap = parseFloat(k.employer_match_pct) - parseFloat(k.contribution_pct);
    const annualFreeMoneyMissed = Math.round((parseFloat(k.annual_salary) * gap) / 100);
    moves.push({
      type: '401k_match_gap',
      headline: `You're leaving $${annualFreeMoneyMissed.toLocaleString()} in FREE money on the table`,
      detail: `Your employer matches up to ${k.employer_match_pct}% of your salary. You're only contributing ${k.contribution_pct}%. That gap is literally giving back part of your compensation.`,
      action: `Log into your 401k portal today and increase contribution to ${k.employer_match_pct}%.`,
      actionUrl: '/401k',
      impact: `+$${annualFreeMoneyMissed.toLocaleString()}/yr in free employer money`,
      urgency: 'high',
    });
  }

  // ── 3. SUBSCRIPTION WASTE ─────────────────────────────
  const subCategories = ['streaming', 'software', 'subscription', 'entertainment'];
  const subs = subscriptions.rows.filter(s =>
    subCategories.some(cat => s.category?.toLowerCase().includes(cat))
  );

  // Detect duplicates (e.g. 2 music streaming services)
  const musicSubs = subs.filter(s => ['spotify', 'apple music', 'tidal', 'amazon music'].some(m => s.clean_name?.toLowerCase().includes(m)));
  const videoSubs = subs.filter(s => ['netflix', 'hulu', 'disney', 'hbo', 'peacock', 'paramount'].some(m => s.clean_name?.toLowerCase().includes(m)));

  if (musicSubs.length > 1) {
    const waste = musicSubs.slice(1).reduce((s, sub) => s + parseFloat(sub.amount), 0);
    moves.push({
      type: 'subscription_waste',
      headline: `You're paying for ${musicSubs.length} music streaming services`,
      detail: `${musicSubs.map(s => s.clean_name).join(' + ')} — you can only listen to one at a time. Cancel the others.`,
      action: `Cancel all but your favorite music service to save $${Math.round(waste * 12)}/yr.`,
      actionUrl: '/budget',
      impact: `Saves $${Math.round(waste * 12)}/yr`,
      urgency: 'low',
    });
  }

  if (videoSubs.length > 3) {
    const total = videoSubs.reduce((s, sub) => s + parseFloat(sub.amount), 0);
    moves.push({
      type: 'subscription_waste',
      headline: `${videoSubs.length} video streaming services — rotate instead of stack`,
      detail: `You're paying $${Math.round(total)}/mo for ${videoSubs.map(s => s.clean_name).join(', ')}. The average household uses 2-3 max.`,
      action: 'Cancel 2-3, then rotate seasonally based on what you want to watch.',
      actionUrl: '/budget',
      impact: `Saves $${Math.round((total - 30) * 12)}/yr`,
      urgency: 'low',
    });
  }

  // ── 4. TAX LOSS HARVEST ───────────────────────────────
  const losers = crypto.rows.filter(c => parseFloat(c.pnl_pct) < -10);
  if (losers.length > 0) {
    const totalLoss = Math.abs(losers.reduce((s, c) => s + parseFloat(c.pnl_amount), 0));
    moves.push({
      type: 'tax_loss_harvest',
      headline: `Harvest $${Math.round(totalLoss).toLocaleString()} in crypto losses to cut your tax bill`,
      detail: `${losers.map(c => c.symbol).join(', ')} are down significantly. Selling now locks in the loss for tax purposes — you can immediately rebuy. This reduces your taxable income.`,
      action: `Sell ${losers[0].symbol} to realize the loss, wait 30+ days (wash-sale rule doesn't apply to crypto), then rebuy.`,
      actionUrl: '/crypto',
      impact: `Saves ~$${Math.round(totalLoss * 0.22).toLocaleString()} in taxes`,
      urgency: 'medium',
      expiry: `Dec 31, ${new Date().getFullYear()}`, // Must be done by year end
    });
  }

  // ── 5. BILL INCREASE DETECTION ─────────────────────────
  for (const txn of recentTxns.rows) {
    if (txn.count >= 3) {
      const { rows: [older] } = await db.query(`
        SELECT AVG(ABS(amount)) as old_avg FROM transactions
        WHERE user_id = $1 AND clean_name = $2
          AND date BETWEEN NOW() - INTERVAL '180 days' AND NOW() - INTERVAL '60 days'
          AND amount < 0
      `, [userId, txn.clean_name]);

      if (older?.old_avg) {
        const increase = parseFloat(txn.avg_amt) - parseFloat(older.old_avg);
        if (increase > 2) {
          moves.push({
            type: 'bill_increase',
            headline: `${txn.clean_name} went up $${increase.toFixed(2)}/mo — time to negotiate`,
            detail: `${txn.clean_name} increased from $${parseFloat(older.old_avg).toFixed(2)} to $${parseFloat(txn.avg_amt).toFixed(2)}/month. That's $${Math.round(increase * 12)}/yr more with no action on your part.`,
            action: 'Use the Bill Negotiation tool to generate a word-for-word script to call and get the old rate back.',
            actionUrl: '/bills',
            impact: `Recover $${Math.round(increase * 12)}/yr`,
            urgency: 'medium',
          });
        }
      }
    }
  }

  // ── 6. HIGH-YIELD SAVINGS OPPORTUNITY ─────────────────
  const savings = accounts.rows.find(a => a.account_type === 'savings');
  if (savings && parseFloat(savings.current_balance) > 1000) {
    // Current HYSA rates are ~5% vs traditional 0.01%
    const currentRate = 0.0001; // estimate
    const hysaRate = 0.048;
    const balance = parseFloat(savings.current_balance);
    const annualGain = Math.round(balance * (hysaRate - currentRate));

    if (annualGain > 50) {
      moves.push({
        type: 'high_yield_savings',
        headline: `Move savings to HYSA — earn $${annualGain.toLocaleString()}/yr more`,
        detail: `Your savings account earns ~0.01% APY. High-yield savings accounts (Marcus, Ally, SoFi) currently pay ~4.8% APY. On $${Math.round(balance / 1000)}k, that's $${annualGain.toLocaleString()}/yr in extra interest.`,
        action: 'Open a Marcus by Goldman Sachs or Ally Bank HYSA (takes 5 min) and transfer your savings balance.',
        impact: `+$${annualGain.toLocaleString()}/yr in interest`,
        urgency: 'high',
      });
    }
  }

  // ── USE AI TO PRIORITIZE AND ENRICH MOVES ─────────────
  let enrichedMoves = moves;
  if (moves.length > 0 && process.env.OPENAI_API_KEY) {
    try {
      const response = await openai.chat.completions.create({
        model: process.env.OPENAI_MODEL || 'gpt-4o-mini',
        messages: [{
          role: 'user',
          content: `You are a Goldman Sachs financial advisor. Given these ${moves.length} money opportunities, rank them by total dollar impact and add one sentence of personalized context to each.

Moves: ${JSON.stringify(moves.map(m => ({ type: m.type, headline: m.headline, impact: m.impact })))}

Return ONLY a JSON array with the same objects, sorted by impact descending, with an added "aiContext" string field (1 sentence max, plain English, no jargon).`,
        }],
        temperature: 0.5,
        max_tokens: 600,
        response_format: { type: 'json_object' },
      });

      const aiResult = JSON.parse(response.choices[0].message.content || '{}');
      if (Array.isArray(aiResult) || Array.isArray(aiResult.moves)) {
        enrichedMoves = Array.isArray(aiResult) ? aiResult : aiResult.moves;
      }
    } catch {
      // Keep original moves if AI fails
    }
  }

  // Save to DB
  for (const move of enrichedMoves) {
    await db.query(`
      INSERT INTO proactive_moves (user_id, type, headline, detail, action, impact, urgency, expires_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
    `, [userId, move.type, move.headline, move.detail, move.action,
        move.impact, move.urgency, move.expiry ? new Date(move.expiry) : null]);
  }

  // Push top move as notification
  if (enrichedMoves.length > 0) {
    const top = enrichedMoves.find(m => m.urgency === 'high') || enrichedMoves[0];
    broadcastToUser(userId, {
      type: 'NOTIFICATION',
      data: {
        type: 'ai',
        title: `💡 ${top.headline}`,
        body: top.action,
        actionUrl: top.actionUrl || '/agents',
        timestamp: Date.now(),
      },
    });
  }

  await redis.setEx(cacheKey, 43200, JSON.stringify(enrichedMoves));
  return enrichedMoves;
}
