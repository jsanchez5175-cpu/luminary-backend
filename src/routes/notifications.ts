import { Router, Response, NextFunction } from 'express';
import { authenticate, AuthRequest } from '../middleware/auth';
import { db } from '../config/database';

const router = Router();
router.use(authenticate);

router.get('/', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { limit = '20', unread_only = 'false' } = req.query;
    let query = `SELECT * FROM notifications WHERE user_id = $1 AND is_dismissed = false`;
    if (unread_only === 'true') query += ` AND is_read = false`;
    query += ` ORDER BY sent_at DESC LIMIT $2`;
    const { rows } = await db.query(query, [req.userId, parseInt(limit as string)]);
    const { rows: [counts] } = await db.query(
      `SELECT COUNT(*) FILTER (WHERE is_read = false AND is_dismissed = false) as unread FROM notifications WHERE user_id = $1`,
      [req.userId]
    );
    res.json({ notifications: rows, unreadCount: parseInt(counts.unread) });
  } catch (err) { next(err); }
});

router.patch('/:id/read', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    await db.query(
      `UPDATE notifications SET is_read = true, read_at = NOW() WHERE id = $1 AND user_id = $2`,
      [req.params.id, req.userId]
    );
    res.json({ message: 'Marked as read' });
  } catch (err) { next(err); }
});

router.patch('/read-all', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    await db.query(
      `UPDATE notifications SET is_read = true, read_at = NOW() WHERE user_id = $1 AND is_read = false`,
      [req.userId]
    );
    res.json({ message: 'All marked as read' });
  } catch (err) { next(err); }
});

router.patch('/:id/dismiss', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    await db.query(
      `UPDATE notifications SET is_dismissed = true WHERE id = $1 AND user_id = $2`,
      [req.params.id, req.userId]
    );
    res.json({ message: 'Dismissed' });
  } catch (err) { next(err); }
});

router.put('/preferences', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { cryptoDropPct, marketDropPct, budgetWarningPct, largeTransactionAmount, preMarketAlerts, weekSummary, pushEnabled, emailEnabled } = req.body;
    await db.query(`
      UPDATE notification_preferences SET
        crypto_drop_pct = COALESCE($1, crypto_drop_pct),
        market_drop_pct = COALESCE($2, market_drop_pct),
        budget_warning_pct = COALESCE($3, budget_warning_pct),
        large_txn_amount = COALESCE($4, large_txn_amount),
        pre_market_alerts = COALESCE($5, pre_market_alerts),
        weekly_summary = COALESCE($6, weekly_summary),
        push_enabled = COALESCE($7, push_enabled),
        email_enabled = COALESCE($8, email_enabled)
      WHERE user_id = $9
    `, [cryptoDropPct, marketDropPct, budgetWarningPct, largeTransactionAmount, preMarketAlerts, weekSummary, pushEnabled, emailEnabled, req.userId]);
    res.json({ message: 'Preferences updated' });
  } catch (err) { next(err); }
});

export default router;
