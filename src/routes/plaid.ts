import { Router, Request, Response, NextFunction } from 'express';
import { authenticate, AuthRequest } from '../middleware/auth';
import {
  createLinkToken,
  exchangePublicToken,
  syncAccounts,
  syncTransactions,
  calcNetWorth,
} from '../services/plaidService';
import { db } from '../config/database';
import { redis } from '../config/redis';

const router = Router();
router.use(authenticate);

// ─── GET LINK TOKEN ───────────────────────────────────────
// Frontend calls this first — opens the Plaid Link modal
router.post('/link-token', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const linkToken = await createLinkToken(req.userId!);
    res.json({ linkToken });
  } catch (err) {
    next(err);
  }
});

// ─── EXCHANGE PUBLIC TOKEN ────────────────────────────────
// Called after user completes Plaid Link flow
router.post('/exchange', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { publicToken, institutionId, institutionName } = req.body;

    if (!publicToken) {
      return res.status(400).json({ error: 'Public token required' });
    }

    const result = await exchangePublicToken(
      req.userId!,
      publicToken,
      institutionId || '',
      institutionName || 'Unknown Institution'
    );

    res.json({
      message: 'Bank account linked successfully',
      ...result,
    });
  } catch (err) {
    next(err);
  }
});

// ─── GET LINKED INSTITUTIONS ──────────────────────────────
router.get('/institutions', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { rows } = await db.query(`
      SELECT
        pi.id, pi.institution_name, pi.institution_id,
        pi.status, pi.last_synced_at, pi.created_at,
        COUNT(a.id) as account_count
      FROM plaid_items pi
      LEFT JOIN accounts a ON a.plaid_item_id = pi.id AND a.is_hidden = false
      WHERE pi.user_id = $1
      GROUP BY pi.id
      ORDER BY pi.created_at DESC
    `, [req.userId]);

    res.json({ institutions: rows });
  } catch (err) {
    next(err);
  }
});

// ─── SYNC (manual refresh) ────────────────────────────────
router.post('/sync/:itemId', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { rows } = await db.query(
      'SELECT * FROM plaid_items WHERE id = $1 AND user_id = $2',
      [req.params.itemId, req.userId]
    );

    if (!rows.length) {
      return res.status(404).json({ error: 'Institution not found' });
    }

    const item = rows[0];
    await syncAccounts(req.userId!, item.id, item.access_token);
    const cursor = await redis.get(`plaid:cursor:${item.id}`);
    const result = await syncTransactions(
      req.userId!, item.id, item.access_token, cursor || undefined
    );

    await db.query(
      'UPDATE plaid_items SET last_synced_at = NOW() WHERE id = $1',
      [item.id]
    );

    res.json({ message: 'Sync complete', ...result });
  } catch (err) {
    next(err);
  }
});

// ─── GET ALL ACCOUNTS ─────────────────────────────────────
router.get('/accounts', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { rows } = await db.query(`
      SELECT
        a.*,
        pi.institution_name,
        pi.status as sync_status
      FROM accounts a
      LEFT JOIN plaid_items pi ON pi.id = a.plaid_item_id
      WHERE a.user_id = $1 AND a.is_hidden = false
      ORDER BY
        CASE a.account_type
          WHEN 'checking' THEN 1 WHEN 'savings' THEN 2
          WHEN 'investment' THEN 3 WHEN 'k401' THEN 4
          WHEN 'credit_card' THEN 5 WHEN 'loan' THEN 6
          ELSE 7
        END,
        a.current_balance DESC
    `, [req.userId]);

    res.json({ accounts: rows });
  } catch (err) {
    next(err);
  }
});

// ─── NET WORTH ────────────────────────────────────────────
router.get('/net-worth', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const netWorth = await calcNetWorth(req.userId!);
    res.json(netWorth);
  } catch (err) {
    next(err);
  }
});

// ─── REMOVE INSTITUTION ───────────────────────────────────
router.delete('/institutions/:itemId', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { rows } = await db.query(
      'SELECT * FROM plaid_items WHERE id = $1 AND user_id = $2',
      [req.params.itemId, req.userId]
    );

    if (!rows.length) return res.status(404).json({ error: 'Not found' });

    // Revoke Plaid access
    try {
      const { plaidClient } = await import('../services/plaidService');
      await plaidClient.itemRemove({ access_token: rows[0].access_token });
    } catch {
      // Continue even if Plaid revocation fails
    }

    await db.query('DELETE FROM plaid_items WHERE id = $1', [req.params.itemId]);
    await redis.del(`nw:${req.userId}`);

    res.json({ message: 'Institution unlinked successfully' });
  } catch (err) {
    next(err);
  }
});

export default router;
