/**
 * LUMINARY — AI GOLDMAN ANALYST SERVICE
 * GPT-4o powered financial intelligence.
 * Analyzes real user data and returns plain-English insights
 * that feel like having a $500/hr Wall Street advisor.
 */

import OpenAI from 'openai';
import { db } from '../config/database';
import { redis } from '../config/redis';
import { logger } from '../utils/logger';

const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
const MODEL = process.env.OPENAI_MODEL || 'gpt-4o-mini';

// ─── TYPES ────────────────────────────────────────────────
export interface FinancialSnapshot {
  user: { firstName: string; age?: number };
  netWorth: number;
  assets: number;
  liabilities: number;
  monthlyIncome: number;
  monthlySpending: number;
  savingsRate: number;
  topCategories: Array<{ category: string; amount: number }>;
  cryptoValue: number;
  creditScore: number;
  k401Balance: number;
  k401ContribPct: number;
  fireNumber: number;
  fireDate: string;
  recentAlerts: string[];
}

export interface AIInsight {
  type: 'daily_summary' | 'spending_alert' | 'opportunity' | 'tax_tip' | 'crypto_signal' | 'credit_tip';
  headline: string;       // Short punchy headline — max 12 words
  detail: string;         // 2-3 sentence explanation in plain English
  action: string;         // One concrete step they can take right now
  impact: string;         // Dollar impact: "Saves $3,200/yr"
  urgency: 'low' | 'medium' | 'high';
  emoji: string;
}

// ─── BUILD USER SNAPSHOT ──────────────────────────────────
export async function buildFinancialSnapshot(userId: string): Promise<FinancialSnapshot> {
  // Parallel DB queries for speed
  const [userRes, accountsRes, txnRes, cryptoRes, creditRes, k401Res] = await Promise.all([
    db.query('SELECT first_name, date_of_birth FROM users WHERE id = $1', [userId]),
    db.query(`
      SELECT account_type, current_balance FROM accounts
      WHERE user_id = $1 AND is_hidden = false AND include_in_net_worth = true
    `, [userId]),
    db.query(`
      SELECT category, SUM(ABS(amount)) as total
      FROM transactions
      WHERE user_id = $1
        AND date >= date_trunc('month', NOW())
        AND amount < 0 AND is_pending = false
      GROUP BY category ORDER BY total DESC LIMIT 8
    `, [userId]),
    db.query(`
      SELECT SUM(current_value) as total_crypto FROM crypto_holdings WHERE user_id = $1
    `, [userId]),
    db.query(`
      SELECT score FROM credit_scores
      WHERE user_id = $1 AND source = 'experian'
      ORDER BY recorded_at DESC LIMIT 1
    `, [userId]),
    db.query(`
      SELECT current_balance, contribution_pct, employer_match_pct, annual_salary
      FROM k401_records WHERE user_id = $1
    `, [userId]),
  ]);

  const user = userRes.rows[0];
  const accounts = accountsRes.rows;

  const assets = accounts
    .filter(a => !['credit_card', 'loan', 'mortgage'].includes(a.account_type))
    .reduce((s, a) => s + parseFloat(a.current_balance), 0);

  const liabilities = accounts
    .filter(a => ['credit_card', 'loan', 'mortgage'].includes(a.account_type))
    .reduce((s, a) => s + Math.abs(parseFloat(a.current_balance)), 0);

  // Estimate income from transactions
  const incomeRes = await db.query(`
    SELECT COALESCE(SUM(amount), 0) as income
    FROM transactions
    WHERE user_id = $1
      AND date >= date_trunc('month', NOW())
      AND amount > 0 AND is_pending = false
  `, [userId]);

  const monthlyIncome = parseFloat(incomeRes.rows[0].income) || 5400;
  const monthlySpending = txnRes.rows.reduce((s, r) => s + parseFloat(r.total), 0);
  const savingsRate = monthlyIncome > 0 ? ((monthlyIncome - monthlySpending) / monthlyIncome) * 100 : 0;

  const k401 = k401Res.rows[0];
  const k401Salary = parseFloat(k401?.annual_salary || 0);
  const fireNumber = monthlySpending > 0 ? (monthlySpending * 12) / 0.04 : 1620000;
  const netWorth = assets - liabilities + parseFloat(cryptoRes.rows[0]?.total_crypto || 0);

  // Estimate FIRE date
  const surplus = monthlyIncome - monthlySpending;
  const yearsToFire = surplus > 0 ? Math.ceil((fireNumber - netWorth) / (surplus * 12)) : 99;
  const fireDate = new Date();
  fireDate.setFullYear(fireDate.getFullYear() + Math.max(0, yearsToFire));

  return {
    user: { firstName: user?.first_name || 'there' },
    netWorth: Math.round(netWorth),
    assets: Math.round(assets),
    liabilities: Math.round(liabilities),
    monthlyIncome: Math.round(monthlyIncome),
    monthlySpending: Math.round(monthlySpending),
    savingsRate: Math.round(savingsRate * 10) / 10,
    topCategories: txnRes.rows.map(r => ({ category: r.category, amount: Math.round(parseFloat(r.total)) })),
    cryptoValue: Math.round(parseFloat(cryptoRes.rows[0]?.total_crypto || 0)),
    creditScore: parseInt(creditRes.rows[0]?.score || 0),
    k401Balance: Math.round(parseFloat(k401?.current_balance || 0)),
    k401ContribPct: parseFloat(k401?.contribution_pct || 0),
    fireNumber: Math.round(fireNumber),
    fireDate: fireDate.getFullYear().toString(),
    recentAlerts: [],
  };
}

// ─── DAILY AI BRIEFING ────────────────────────────────────
export async function generateDailyBriefing(userId: string): Promise<AIInsight[]> {
  const cacheKey = `ai:briefing:${userId}:${new Date().toDateString()}`;
  const cached = await redis.get(cacheKey);
  if (cached) return JSON.parse(cached);

  const snapshot = await buildFinancialSnapshot(userId);

  const systemPrompt = `You are the Goldman Sachs AI Analyst inside the Luminary personal finance app.
Your job: give ${snapshot.user.firstName} the most valuable financial insight possible in plain English.
Rules:
- Sound like a brilliant friend who happens to be a hedge fund manager
- NEVER use jargon without explaining it
- Be specific with dollar amounts
- Be direct — no fluff, no "great job!", no corporate speak
- Mom and Pop friendly — if grandma can't understand it, rewrite it
- Max 2-3 sentences for detail
- Always end with ONE concrete action
Respond ONLY with valid JSON array. No markdown, no backticks.`;

  const userPrompt = `Analyze this user's finances and return 4 AI insights as JSON:

Financial snapshot:
- Net worth: $${snapshot.netWorth.toLocaleString()}
- Monthly income: $${snapshot.monthlyIncome.toLocaleString()}
- Monthly spending: $${snapshot.monthlySpending.toLocaleString()}
- Savings rate: ${snapshot.savingsRate}%
- Top spending: ${snapshot.topCategories.slice(0, 4).map(c => `${c.category} $${c.amount}`).join(', ')}
- Crypto portfolio: $${snapshot.cryptoValue.toLocaleString()}
- Credit score: ${snapshot.creditScore || 'unknown'}
- 401k balance: $${snapshot.k401Balance.toLocaleString()} (contributing ${snapshot.k401ContribPct}%)
- IRS 401k limit 2026: $23,500/yr
- FIRE number: $${snapshot.fireNumber.toLocaleString()}
- Projected FIRE date: ${snapshot.fireDate}

Return a JSON array of exactly 4 insights. Each insight:
{
  "type": "daily_summary" | "spending_alert" | "opportunity" | "tax_tip" | "crypto_signal" | "credit_tip",
  "headline": "max 12 words, punchy",
  "detail": "2-3 sentences, plain English, specific dollar amounts",
  "action": "One sentence — exactly what to do right now",
  "impact": "Dollar impact like 'Saves $3,200/yr' or 'Earns $180/mo more'",
  "urgency": "low" | "medium" | "high",
  "emoji": "one emoji"
}`;

  try {
    const response = await openai.chat.completions.create({
      model: MODEL,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      temperature: 0.7,
      max_tokens: 1200,
      response_format: { type: 'json_object' },
    });

    const raw = response.choices[0].message.content || '{"insights":[]}';
    const parsed = JSON.parse(raw);
    const insights: AIInsight[] = parsed.insights || parsed;

    // Cache for 12 hours
    await redis.setEx(cacheKey, 43200, JSON.stringify(insights));

    // Save to DB
    await db.query(`
      INSERT INTO ai_insights (user_id, insight_type, content, context, model, tokens_used)
      VALUES ($1, 'daily_briefing', $2, $3, $4, $5)
    `, [
      userId, JSON.stringify(insights),
      JSON.stringify(snapshot), MODEL,
      response.usage?.total_tokens || 0,
    ]);

    return insights;
  } catch (err) {
    logger.error('AI briefing generation failed:', err);
    return getFallbackInsights(snapshot);
  }
}

// ─── CHAT WITH ANALYST ────────────────────────────────────
export async function chatWithAnalyst(
  userId: string,
  message: string,
  conversationHistory: Array<{ role: 'user' | 'assistant'; content: string }>
): Promise<string> {
  const snapshot = await buildFinancialSnapshot(userId);

  const systemPrompt = `You are the Goldman Sachs AI Analyst inside Luminary — ${snapshot.user.firstName}'s personal finance app.

Their financial snapshot:
- Net worth: $${snapshot.netWorth.toLocaleString()}
- Monthly income: $${snapshot.monthlyIncome.toLocaleString()} | Spending: $${snapshot.monthlySpending.toLocaleString()}
- Savings rate: ${snapshot.savingsRate}% | Credit score: ${snapshot.creditScore}
- Crypto: $${snapshot.cryptoValue.toLocaleString()} | 401k: $${snapshot.k401Balance.toLocaleString()}
- FIRE date: ${snapshot.fireDate} | FIRE number: $${snapshot.fireNumber.toLocaleString()}
- Top spending: ${snapshot.topCategories.slice(0, 3).map(c => `${c.category}: $${c.amount}`).join(', ')}

Rules:
- Talk like a brilliant hedge fund manager who is ALSO their best friend
- Be specific — use their actual numbers
- Keep answers under 150 words
- Always end with one actionable step
- Plain English — no jargon without explanation
- Never say "great question" or use corporate filler phrases`;

  try {
    const messages = [
      { role: 'system' as const, content: systemPrompt },
      ...conversationHistory.slice(-8), // Last 8 messages for context
      { role: 'user' as const, content: message },
    ];

    const response = await openai.chat.completions.create({
      model: MODEL,
      messages,
      temperature: 0.8,
      max_tokens: 300,
    });

    const reply = response.choices[0].message.content || 'I need a moment to analyze your data. Try again.';

    // Save to DB
    await db.query(`
      INSERT INTO ai_insights (user_id, insight_type, content, context, model, tokens_used)
      VALUES ($1, 'chat', $2, $3, $4, $5)
    `, [userId, reply, JSON.stringify({ message, snapshot }), MODEL, response.usage?.total_tokens || 0]);

    return reply;
  } catch (err) {
    logger.error('AI chat failed:', err);
    return "I'm having trouble connecting right now. Check your OpenAI API key in .env and try again.";
  }
}

// ─── ANALYZE SPENDING ANOMALY ─────────────────────────────
export async function analyzeSpendingAnomaly(
  userId: string,
  category: string,
  currentAmount: number,
  avgAmount: number
): Promise<string> {
  const pctOver = Math.round(((currentAmount - avgAmount) / avgAmount) * 100);

  try {
    const response = await openai.chat.completions.create({
      model: MODEL,
      messages: [{
        role: 'user',
        content: `A user is ${pctOver}% over their usual ${category} spending ($${currentAmount} vs normal $${avgAmount}/mo).
Write a 2-sentence friendly alert in plain English. Be specific. Don't be preachy.
No JSON, just the alert text.`,
      }],
      temperature: 0.7,
      max_tokens: 80,
    });
    return response.choices[0].message.content || `You're ${pctOver}% over your usual ${category} spending this month.`;
  } catch {
    return `You're ${pctOver}% over your usual ${category} spending ($${currentAmount} vs $${avgAmount} normal). Worth reviewing.`;
  }
}

// ─── PAY STUB OCR ─────────────────────────────────────────
export async function parsePayStubImage(base64Image: string): Promise<Record<string, number | string>> {
  try {
    const response = await openai.chat.completions.create({
      model: 'gpt-4o',  // Vision requires gpt-4o
      messages: [{
        role: 'user',
        content: [
          {
            type: 'image_url',
            image_url: { url: `data:image/jpeg;base64,${base64Image}`, detail: 'high' },
          },
          {
            type: 'text',
            text: `Extract all financial data from this pay stub. Return ONLY valid JSON with these fields (use 0 if not found):
{
  "grossPay": number,
  "netPay": number,
  "federalTax": number,
  "stateTax": number,
  "socialSecurity": number,
  "medicare": number,
  "k401Contribution": number,
  "healthInsurance": number,
  "otherDeductions": number,
  "payPeriod": "weekly|biweekly|semimonthly|monthly",
  "payDate": "YYYY-MM-DD or empty string",
  "employerName": "string or empty string",
  "confidence": number between 0 and 1
}`,
          },
        ],
      }],
      max_tokens: 400,
    });

    const raw = response.choices[0].message.content || '{}';
    const clean = raw.replace(/```json|```/g, '').trim();
    return JSON.parse(clean);
  } catch (err) {
    logger.error('Pay stub OCR failed:', err);
    throw new Error('Could not read pay stub. Try a clearer photo with good lighting.');
  }
}

// ─── CRYPTO MARKET COMMENTARY ─────────────────────────────
export async function generateCryptoCommentary(
  prices: Array<{ symbol: string; price: number; change24h: number }>
): Promise<string> {
  const summary = prices.map(p =>
    `${p.symbol}: $${p.price.toLocaleString()} (${p.change24h >= 0 ? '+' : ''}${p.change24h.toFixed(1)}% 24h)`
  ).join(', ');

  try {
    const response = await openai.chat.completions.create({
      model: MODEL,
      messages: [{
        role: 'user',
        content: `Write a 2-sentence crypto market commentary for today based on these prices: ${summary}
Plain English. Sound like a crypto-savvy hedge fund manager. No hype, no fear.`,
      }],
      temperature: 0.8,
      max_tokens: 100,
    });
    return response.choices[0].message.content || 'Markets moving — check your agent alerts.';
  } catch {
    return `Crypto markets active today. ${prices[0]?.symbol} at $${prices[0]?.price.toLocaleString()}.`;
  }
}

// ─── FALLBACK INSIGHTS (no OpenAI key) ───────────────────
function getFallbackInsights(snapshot: FinancialSnapshot): AIInsight[] {
  const insights: AIInsight[] = [];

  // 401k insight
  if (snapshot.k401ContribPct === 0 || snapshot.k401Balance === 0) {
    insights.push({
      type: 'tax_tip',
      headline: 'You\'re leaving $3,200 in tax savings on the table',
      detail: `The IRS lets you put $23,500/yr into a 401k completely tax-free. At your income level, maxing it out saves roughly $3,200 in federal taxes alone — every single year. That's money you're currently handing to the IRS for free.`,
      action: 'Log into your employer\'s benefits portal today and increase your 401k contribution to at least your employer match percentage.',
      impact: 'Saves $3,200/yr in federal taxes',
      urgency: 'high',
      emoji: '🏛️',
    });
  }

  // Savings rate insight
  if (snapshot.savingsRate > 50) {
    insights.push({
      type: 'daily_summary',
      headline: `Your ${snapshot.savingsRate}% savings rate puts you in the top 5%`,
      detail: `The average American saves less than 5% of their income. You're saving ${snapshot.savingsRate}% — that kind of discipline compounds into generational wealth. At this rate your FIRE date is ${snapshot.fireDate}.`,
      action: 'Keep your fixed expenses under 50% of income and let the surplus work for you in index funds.',
      impact: `FIRE date: ${snapshot.fireDate}`,
      urgency: 'low',
      emoji: '📈',
    });
  }

  // Credit score insight
  if (snapshot.creditScore > 0 && snapshot.creditScore < 760) {
    const needed = 760 - snapshot.creditScore;
    insights.push({
      type: 'credit_tip',
      headline: `${needed} points from Excellent — here\'s how`,
      detail: `Your ${snapshot.creditScore} score is Very Good but the jump to Excellent (760+) unlocks better mortgage rates, credit card rewards, and insurance premiums. The fastest lever is credit utilization — get it under 10%.`,
      action: 'Pay down your highest-balance credit card to bring utilization below 10% before the next statement date.',
      impact: 'Saves ~$12,000 over a 30yr mortgage at Excellent vs Good rates',
      urgency: 'medium',
      emoji: '💳',
    });
  }

  // Spending insight
  const topSpend = snapshot.topCategories[0];
  if (topSpend) {
    insights.push({
      type: 'spending_alert',
      headline: `${topSpend.category} is your biggest spending category`,
      detail: `You spent $${topSpend.amount.toLocaleString()} on ${topSpend.category} this month. Even a 20% reduction frees up $${Math.round(topSpend.amount * 0.2).toLocaleString()}/mo — that's $${Math.round(topSpend.amount * 0.2 * 12).toLocaleString()}/yr going into your FIRE fund instead.`,
      action: `Review your ${topSpend.category} transactions and identify the 2-3 you could cut without noticing.`,
      impact: `Frees up $${Math.round(topSpend.amount * 0.2 * 12).toLocaleString()}/yr`,
      urgency: 'medium',
      emoji: '💸',
    });
  }

  return insights;
}
