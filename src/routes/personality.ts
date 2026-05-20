/**
 * LUMINARY — FINANCIAL PERSONALITY & COACHING
 * 5-minute quiz reveals money personality type.
 * Goldman AI adjusts tone, advice, and friction per type.
 * Behavior change > data visibility. This is why apps succeed long-term.
 */

import { Router, Response, NextFunction } from 'express';
import { authenticate, AuthRequest } from '../middleware/auth';
import { db } from '../config/database';

const router = Router();
router.use(authenticate);

// ─── PERSONALITY TYPES ────────────────────────────────────
export const PERSONALITY_TYPES = {
  architect: {
    name: 'The Architect',
    emoji: '📐',
    tagline: 'You build, you optimize, you execute.',
    description: 'You treat money like a system to be optimized. You love spreadsheets, track everything, and make decisions analytically. Risk: over-optimization at the cost of enjoyment.',
    aiTone: 'Direct, data-heavy, advanced terminology OK. Skip the basics — go deep.',
    strengths: ['Systematic approach', 'Long-term thinking', 'High savings rate'],
    blindSpots: ['Analysis paralysis', 'Missing life experiences', 'Social spending guilt'],
    actionStyle: 'Give me the data and I will decide',
    friction: 'low', // Low friction — they want to act fast
    color: '#4A9EFF',
  },
  achiever: {
    name: 'The Achiever',
    emoji: '🏆',
    tagline: 'Money is how you keep score.',
    description: 'You are competitive with yourself and others. Money is a measure of success. You spend on status and experiences that signal achievement. Risk: lifestyle inflation outpacing income.',
    aiTone: 'Competitive framing. "You rank in top X%." Goals and milestones. Avoid preachy.',
    strengths: ['High income drive', 'Career growth focus', 'Milestone motivated'],
    blindSpots: ['Lifestyle inflation', 'Status spending', 'Comparison trap'],
    actionStyle: 'Show me how I rank vs others',
    friction: 'medium',
    color: '#F5C518',
  },
  nurturer: {
    name: 'The Nurturer',
    emoji: '🌱',
    tagline: 'Money is for taking care of the people you love.',
    description: 'You prioritize others — family, friends, community. You are generous to a fault and struggle saying no. Risk: sacrificing your own financial security for others.',
    aiTone: 'Warm, family-focused framing. Connect money decisions to loved ones. Gentle on mistakes.',
    strengths: ['Generous and community-minded', 'Family motivation', 'Practical spender'],
    blindSpots: ['Over-giving', 'Poor personal boundaries', 'Neglecting own savings'],
    actionStyle: 'Help me take care of my family AND myself',
    friction: 'medium',
    color: '#0ED17A',
  },
  avoider: {
    name: 'The Avoider',
    emoji: '🙈',
    tagline: "Money stuff stresses you out, so you don't look.",
    description: "You find money management overwhelming or anxiety-inducing, so you avoid it. Bills pile up unopened. You don't check your accounts. Risk: small problems compound unnoticed.",
    aiTone: 'Extra gentle. Celebrate any engagement. Short tasks. No guilt. Lots of "you got this."',
    strengths: ['Potential for fast improvement', 'Not attached to status spending'],
    blindSpots: ['Financial anxiety', 'Avoiding problems until they\'re bigger', 'Lack of planning'],
    actionStyle: 'Just tell me the one most important thing',
    friction: 'very_low', // Make every action as easy as possible
    color: '#9B87F5',
  },
  worrier: {
    name: 'The Worrier',
    emoji: '😰',
    tagline: "You check your balance 10x a day 'just to be sure.'",
    description: 'Financial anxiety runs high. You save aggressively but still feel insecure. Every market dip sends you to Reddit. Risk: stress without action, over-conservative investing.',
    aiTone: 'Reassuring, specific, calming. Use exact numbers to replace vague fears. "Here is your actual risk."',
    strengths: ['Strong saver', 'Risk-aware', 'Never overleveraged'],
    blindSpots: ['Excessive cash hoarding', 'Missing market returns', 'Stress without benefit'],
    actionStyle: 'Tell me exactly how safe I am with real numbers',
    friction: 'high', // Add friction to panic selling
    color: '#F5A623',
  },
};

// ─── QUIZ QUESTIONS ───────────────────────────────────────
export const QUIZ_QUESTIONS = [
  {
    id: 'q1',
    question: 'You get an unexpected $5,000 bonus. Your first instinct is:',
    options: [
      { text: 'Calculate the exact optimal allocation across debt, savings, and investing', type: 'architect', points: 3 },
      { text: "Treat yourself to something you've been wanting — you earned it", type: 'achiever', points: 3 },
      { text: 'Help a family member who needs it, then save the rest', type: 'nurturer', points: 3 },
      { text: 'Feel briefly happy then forget about it for weeks', type: 'avoider', points: 3 },
      { text: 'Put it all in savings because what if something happens?', type: 'worrier', points: 3 },
    ],
  },
  {
    id: 'q2',
    question: 'When you think about your financial future, you mostly feel:',
    options: [
      { text: "In control. I have a plan and I'm executing it.", type: 'architect', points: 3 },
      { text: "Excited. I know I'll figure it out — I always do.", type: 'achiever', points: 3 },
      { text: "Hopeful but worried about my family's security.", type: 'nurturer', points: 3 },
      { text: "Vague dread I try not to think about.", type: 'avoider', points: 3 },
      { text: "Anxious. What if the market crashes? What if I get sick?", type: 'worrier', points: 3 },
    ],
  },
  {
    id: 'q3',
    question: "Your friend asks to borrow $300. You've been saving that for 2 months. You:",
    options: [
      { text: 'Decline — lending money damages relationships and disrupts my plan', type: 'architect', points: 3 },
      { text: "Lend it — what's $300 when you can earn more?", type: 'achiever', points: 3 },
      { text: 'Give it — not even as a loan. They need it more than I do.', type: 'nurturer', points: 3 },
      { text: 'Say yes to avoid the awkward conversation even though you can\'t afford it', type: 'avoider', points: 3 },
      { text: "Hesitate a lot, worry about needing it, eventually say yes but stress about it", type: 'worrier', points: 3 },
    ],
  },
  {
    id: 'q4',
    question: 'How do you feel when checking your bank account?',
    options: [
      { text: "Satisfied — I know exactly what I'll see before I look", type: 'architect', points: 3 },
      { text: "Proud when it's high, motivated when it's low", type: 'achiever', points: 3 },
      { text: "It's fine — I just want enough to cover everything", type: 'nurturer', points: 3 },
      { text: "I try not to — what I don't know won't hurt me", type: 'avoider', points: 3 },
      { text: "Anxious — even when I have plenty I look for what could go wrong", type: 'worrier', points: 3 },
    ],
  },
  {
    id: 'q5',
    question: 'What would most motivate you to finally fix your finances?',
    options: [
      { text: 'A detailed plan showing exactly how to optimize every dollar', type: 'architect', points: 3 },
      { text: 'Seeing that I could retire 5 years earlier than average', type: 'achiever', points: 3 },
      { text: 'Knowing my family would be secure no matter what', type: 'nurturer', points: 3 },
      { text: 'Something so simple I could do it in 5 minutes', type: 'avoider', points: 3 },
      { text: 'Proof with exact numbers that I\'m going to be OK', type: 'worrier', points: 3 },
    ],
  },
];

// ─── SUBMIT QUIZ ───────────────────────────────────────────
router.post('/quiz', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { answers } = req.body;
    // answers: { q1: 'architect', q2: 'worrier', ... }

    if (!answers || Object.keys(answers).length < 5) {
      return res.status(400).json({ error: 'All 5 questions required' });
    }

    // Tally scores
    const scores: Record<string, number> = {
      architect: 0, achiever: 0, nurturer: 0, avoider: 0, worrier: 0,
    };

    Object.values(answers).forEach((type: unknown) => {
      if (typeof type === 'string' && scores[type] !== undefined) {
        scores[type] += 3;
      }
    });

    // Determine primary and secondary type
    const sorted = Object.entries(scores).sort(([, a], [, b]) => b - a);
    const primaryType = sorted[0][0] as keyof typeof PERSONALITY_TYPES;
    const secondaryType = sorted[1][0] as keyof typeof PERSONALITY_TYPES;

    const personality = PERSONALITY_TYPES[primaryType];
    const secondary = PERSONALITY_TYPES[secondaryType];

    // Save to user profile
    await db.query(`
      UPDATE users SET
        money_personality = $1,
        secondary_personality = $2,
        personality_scores = $3,
        personality_set_at = NOW()
      WHERE id = $4
    `, [primaryType, secondaryType, JSON.stringify(scores), req.userId]);

    res.json({
      primary: { type: primaryType, ...personality, score: sorted[0][1] },
      secondary: { type: secondaryType, name: secondary.name, emoji: secondary.emoji, score: sorted[1][1] },
      allScores: scores,
      personalizedInsight: generatePersonalizedInsight(primaryType, secondaryType),
      firstAction: getFirstAction(primaryType),
    });
  } catch (err) { next(err); }
});

// ─── GET PERSONALITY ──────────────────────────────────────
router.get('/personality', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { rows: [user] } = await db.query(`
      SELECT money_personality, secondary_personality, personality_scores
      FROM users WHERE id = $1
    `, [req.userId]);

    if (!user?.money_personality) {
      return res.json({ hasPersonality: false, questions: QUIZ_QUESTIONS });
    }

    const primary = PERSONALITY_TYPES[user.money_personality as keyof typeof PERSONALITY_TYPES];
    const secondary = PERSONALITY_TYPES[user.secondary_personality as keyof typeof PERSONALITY_TYPES];

    res.json({
      hasPersonality: true,
      primary: { type: user.money_personality, ...primary },
      secondary: { type: user.secondary_personality, ...secondary },
      scores: user.personality_scores,
      firstAction: getFirstAction(user.money_personality),
    });
  } catch (err) { next(err); }
});

// ─── GET QUESTIONS ────────────────────────────────────────
router.get('/quiz', (_req, res) => {
  res.json({ questions: QUIZ_QUESTIONS });
});

// ─── HELPERS ─────────────────────────────────────────────
function generatePersonalizedInsight(primary: string, secondary: string): string {
  const combos: Record<string, string> = {
    'architect_worrier': 'You plan meticulously but worry despite the plan. Your challenge: trust the system you built.',
    'achiever_avoider': 'High ambition, low financial admin. Your challenge: spending 20 min/week on the boring parts.',
    'nurturer_worrier': 'You care for everyone but yourself. Your challenge: putting on your own oxygen mask first.',
    'achiever_architect': 'You are a rare combination — driven AND systematic. Your challenge: not over-optimizing at the cost of living.',
    'avoider_worrier': 'Financial anxiety keeps you from looking, but not knowing makes anxiety worse. Your challenge: 5 minutes of courage a week.',
  };
  return combos[`${primary}_${secondary}`] || `As a ${primary}, your biggest financial lever is addressing your blind spots around ${PERSONALITY_TYPES[primary as keyof typeof PERSONALITY_TYPES]?.blindSpots[0]?.toLowerCase()}.`;
}

function getFirstAction(type: string): { action: string; timeRequired: string; difficulty: string } {
  const actions: Record<string, { action: string; timeRequired: string; difficulty: string }> = {
    architect: { action: 'Set up automated transfers so your system runs on autopilot', timeRequired: '20 min', difficulty: 'Easy for you' },
    achiever: { action: 'Set a net worth milestone and put it on your phone wallpaper', timeRequired: '5 min', difficulty: 'Motivating' },
    nurturer: { action: 'Set up a small automatic savings transfer — even $50/mo — labeled "Future Me"', timeRequired: '10 min', difficulty: 'Gentle start' },
    avoider: { action: 'Open your bank app and just look at your balance. That is it. 30 seconds.', timeRequired: '30 seconds', difficulty: 'The hardest part is starting' },
    worrier: { action: 'Calculate your exact "financial runway" (savings ÷ monthly spending). Write it down. You are probably safer than you think.', timeRequired: '5 min', difficulty: 'Reassuring once done' },
  };
  return actions[type] || { action: 'Open Luminary daily for one week', timeRequired: '5 min/day', difficulty: 'Easy' };
}

export default router;
