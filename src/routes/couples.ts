/**
 * LUMINARY — COUPLES & SHARED MONEY
 * Joint finances: shared net worth, split expenses, his/hers/ours views.
 * Monarch charges $24.99/mo for this. We do it at the same Pro price.
 */

import { Router, Response, NextFunction } from 'express';
import { authenticate, AuthRequest } from '../middleware/auth';
import { db } from '../config/database';
import { redis } from '../config/redis';
import crypto from 'crypto';

const router = Router();
router.use(authenticate);

// ─── SEND PARTNER INVITE ──────────────────────────────────
router.post('/invite', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const code = crypto.randomBytes(6).toString('hex').toUpperCase();
    const expiresAt = new Date(Date.now() + 48 * 60 * 60 * 1000); // 48 hrs

    await db.query(`
      INSERT INTO couple_invites (inviter_id, code, expires_at)
      VALUES ($1, $2, $3)
      ON CONFLICT (inviter_id) DO UPDATE
        SET code = EXCLUDED.code, expires_at = EXCLUDED.expires_at, used = false
    `, [req.userId, code, expiresAt]);

    res.json({
      code,
      expiresAt,
      shareLink: `https://luminary.app/couple/${code}`,
      message: 'Share this code with your partner. It expires in 48 hours.',
    });
  } catch (err) { next(err); }
});

// ─── ACCEPT PARTNER INVITE ────────────────────────────────
router.post('/accept', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { code } = req.body;
    if (!code) return res.status(400).json({ error: 'Invite code required' });

    const { rows } = await db.query(`
      SELECT * FROM couple_invites
      WHERE code = $1 AND used = false AND expires_at > NOW()
    `, [code.toUpperCase()]);

    if (!rows.length) {
      return res.status(400).json({ error: 'Invalid or expired invite code' });
    }

    const invite = rows[0];
    if (invite.inviter_id === req.userId) {
      return res.status(400).json({ error: "You can't invite yourself" });
    }

    // Create couple relationship
    await db.query(`
      INSERT INTO couples (partner_a_id, partner_b_id, created_at)
      VALUES ($1, $2, NOW())
      ON CONFLICT DO NOTHING
    `, [invite.inviter_id, req.userId]);

    // Mark invite used
    await db.query(`UPDATE couple_invites SET used = true WHERE code = $1`, [code]);

    // Update both users
    await db.query(`
      UPDATE users SET partner_id = $1 WHERE id = $2;
      UPDATE users SET partner_id = $2 WHERE id = $1;
    `, [req.userId, invite.inviter_id]);

    res.json({ message: "You're now connected! You can see each other's shared finances." });
  } catch (err) { next(err); }
});

// ─── SHARED NET WORTH ─────────────────────────────────────
router.get('/net-worth', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { rows: [user] } = await db.query(
      'SELECT partner_id, first_name FROM users WHERE id = $1', [req.userId]
    );
    if (!user?.partner_id) return res.status(404).json({ error: 'No partner linked' });

    const calcNetWorth = async (uid: string) => {
      const { rows } = await db.query(`
        SELECT account_type, current_balance FROM accounts
        WHERE user_id = $1 AND is_hidden = false AND include_in_net_worth = true
      `, [uid]);
      const assets = rows.filter(a => !['credit_card','loan','mortgage'].includes(a.account_type))
        .reduce((s, a) => s + parseFloat(a.current_balance), 0);
      const liabilities = rows.filter(a => ['credit_card','loan','mortgage'].includes(a.account_type))
        .reduce((s, a) => s + Math.abs(parseFloat(a.current_balance)), 0);
      const { rows: crypto } = await db.query(
        'SELECT COALESCE(SUM(current_value),0) as total FROM crypto_holdings WHERE user_id=$1', [uid]
      );
      return {
        assets: Math.round(assets),
        liabilities: Math.round(liabilities),
        crypto: Math.round(parseFloat(crypto[0].total)),
        netWorth: Math.round(assets - liabilities + parseFloat(crypto[0].total)),
      };
    };

    const [mine, partners] = await Promise.all([
      calcNetWorth(req.userId!),
      calcNetWorth(user.partner_id),
    ]);

    const { rows: [partner] } = await db.query(
      'SELECT first_name FROM users WHERE id = $1', [user.partner_id]
    );

    res.json({
      mine,
      partner: { ...partners, firstName: partner.first_name },
      combined: {
        assets: mine.assets + partners.assets,
        liabilities: mine.liabilities + partners.liabilities,
        crypto: mine.crypto + partners.crypto,
        netWorth: mine.netWorth + partners.netWorth,
      },
    });
  } catch (err) { next(err); }
});

// ─── SPLIT AN EXPENSE ─────────────────────────────────────
router.post('/split', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { transactionId, splitType, myShare } = req.body;
    // splitType: 'equal' | 'custom' | 'mine' | 'theirs'

    const { rows: [txn] } = await db.query(
      'SELECT * FROM transactions WHERE id = $1 AND user_id = $2',
      [transactionId, req.userId]
    );
    if (!txn) return res.status(404).json({ error: 'Transaction not found' });

    const total = Math.abs(parseFloat(txn.amount));
    let myPct = 0.5;
    if (splitType === 'mine') myPct = 1.0;
    else if (splitType === 'theirs') myPct = 0.0;
    else if (splitType === 'custom') myPct = parseFloat(myShare) / total;

    await db.query(`
      UPDATE transactions SET
        split_type = $1, my_share = $2, partner_share = $3, updated_at = NOW()
      WHERE id = $4
    `, [splitType, Math.round(total * myPct * 100) / 100,
        Math.round(total * (1 - myPct) * 100) / 100, transactionId]);

    res.json({ message: 'Split saved', myShare: total * myPct, partnerShare: total * (1 - myPct) });
  } catch (err) { next(err); }
});

// ─── SHARED SPENDING SUMMARY ──────────────────────────────
router.get('/spending', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { rows: [user] } = await db.query(
      'SELECT partner_id FROM users WHERE id = $1', [req.userId]
    );
    if (!user?.partner_id) return res.status(404).json({ error: 'No partner linked' });

    const getSummary = async (uid: string) => {
      const { rows } = await db.query(`
        SELECT category, SUM(ABS(amount)) as total
        FROM transactions
        WHERE user_id = $1 AND amount < 0
          AND date >= date_trunc('month', NOW())
        GROUP BY category ORDER BY total DESC
      `, [uid]);
      return rows;
    };

    const [mySpend, partnerSpend] = await Promise.all([
      getSummary(req.userId!),
      getSummary(user.partner_id),
    ]);

    res.json({ mySpend, partnerSpend, month: new Date().toISOString().slice(0, 7) });
  } catch (err) { next(err); }
});

// ─── DISCONNECT PARTNER ───────────────────────────────────
router.delete('/disconnect', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { rows: [user] } = await db.query(
      'SELECT partner_id FROM users WHERE id = $1', [req.userId]
    );
    if (!user?.partner_id) return res.json({ message: 'No partner to disconnect' });

    await db.query(`
      UPDATE users SET partner_id = NULL WHERE id IN ($1, $2);
      DELETE FROM couples WHERE partner_a_id IN ($1,$2) OR partner_b_id IN ($1,$2);
    `, [req.userId, user.partner_id]);

    res.json({ message: 'Partner disconnected' });
  } catch (err) { next(err); }
});

export default router;
