import { Router, Response, NextFunction } from 'express';
import { authenticate, AuthRequest } from '../middleware/auth';
import { db } from '../config/database';
import { redis } from '../config/redis';
import { parseMerchant } from '../utils/merchantParser';

const router = Router();
router.use(authenticate);

// ─── GET TRANSACTIONS ─────────────────────────────────────
router.get('/', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const {
      limit = '50',
      offset = '0',
      category,
      account_id,
      start_date,
      end_date,
      search,
      is_reviewed,
      is_pending,
    } = req.query;

    let query = `
      SELECT
        t.id, t.raw_name, t.clean_name, t.amount, t.currency,
        t.date, t.category, t.subcategory, t.category_confidence,
        t.is_reviewed, t.is_pending, t.is_recurring, t.is_income,
        t.notes, t.tags, t.location_city, t.location_state,
        a.name as account_name, a.account_type, a.institution_name,
        m.brand_color, m.logo_url
      FROM transactions t
      JOIN accounts a ON a.id = t.account_id
      LEFT JOIN merchants m ON m.id = t.merchant_id
      WHERE t.user_id = $1
    `;

    const params: unknown[] = [req.userId];
    let paramIdx = 2;

    if (category) {
      query += ` AND t.category = $${paramIdx++}`;
      params.push(category);
    }
    if (account_id) {
      query += ` AND t.account_id = $${paramIdx++}`;
      params.push(account_id);
    }
    if (start_date) {
      query += ` AND t.date >= $${paramIdx++}`;
      params.push(start_date);
    }
    if (end_date) {
      query += ` AND t.date <= $${paramIdx++}`;
      params.push(end_date);
    }
    if (search) {
      query += ` AND (t.clean_name ILIKE $${paramIdx} OR t.raw_name ILIKE $${paramIdx})`;
      params.push(`%${search}%`);
      paramIdx++;
    }
    if (is_reviewed !== undefined) {
      query += ` AND t.is_reviewed = $${paramIdx++}`;
      params.push(is_reviewed === 'true');
    }
    if (is_pending !== undefined) {
      query += ` AND t.is_pending = $${paramIdx++}`;
      params.push(is_pending === 'true');
    }

    query += ` ORDER BY t.date DESC, t.created_at DESC LIMIT $${paramIdx++} OFFSET $${paramIdx++}`;
    params.push(parseInt(limit as string), parseInt(offset as string));

    const { rows } = await db.query(query, params);

    // Count for pagination
    const { rows: countRows } = await db.query(
      `SELECT COUNT(*) FROM transactions t WHERE t.user_id = $1`,
      [req.userId]
    );

    res.json({
      transactions: rows,
      total: parseInt(countRows[0].count),
      limit: parseInt(limit as string),
      offset: parseInt(offset as string),
    });
  } catch (err) {
    next(err);
  }
});

// ─── GET REVIEW QUEUE ─────────────────────────────────────
// Swipe-to-Review — transactions needing human validation
router.get('/review-queue', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { rows } = await db.query(`
      SELECT
        t.id, t.raw_name, t.clean_name, t.amount, t.currency,
        t.date, t.category, t.category_confidence,
        a.name as account_name, a.institution_name
      FROM transactions t
      JOIN accounts a ON a.id = t.account_id
      WHERE t.user_id = $1
        AND t.is_reviewed = false
        AND t.is_pending = false
      ORDER BY t.date DESC
      LIMIT 50
    `, [req.userId]);

    res.json({
      queue: rows,
      count: rows.length,
    });
  } catch (err) {
    next(err);
  }
});

// ─── APPROVE TRANSACTION ──────────────────────────────────
router.patch('/:id/approve', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { category, notes } = req.body;

    const updates: string[] = ['is_reviewed = true', 'updated_at = NOW()'];
    const params: unknown[] = [req.params.id, req.userId];
    let idx = 3;

    if (category) {
      updates.push(`category = $${idx++}`);
      params.push(category);
    }
    if (notes) {
      updates.push(`notes = $${idx++}`);
      params.push(notes);
    }

    const { rows } = await db.query(`
      UPDATE transactions SET ${updates.join(', ')}
      WHERE id = $1 AND user_id = $2
      RETURNING id, clean_name, category, is_reviewed
    `, params);

    if (!rows.length) return res.status(404).json({ error: 'Transaction not found' });

    await redis.del(`budget:${req.userId}:current`);
    res.json({ transaction: rows[0] });
  } catch (err) {
    next(err);
  }
});

// ─── FLAG TRANSACTION ─────────────────────────────────────
router.patch('/:id/flag', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { reason } = req.body;

    const { rows } = await db.query(`
      UPDATE transactions
      SET is_reviewed = true,
          notes = COALESCE($3, notes),
          tags = array_append(COALESCE(tags, '{}'), 'flagged'),
          updated_at = NOW()
      WHERE id = $1 AND user_id = $2
      RETURNING id, clean_name, tags
    `, [req.params.id, req.userId, reason || null]);

    if (!rows.length) return res.status(404).json({ error: 'Transaction not found' });
    res.json({ transaction: rows[0] });
  } catch (err) {
    next(err);
  }
});

// ─── SPLIT TRANSACTION ────────────────────────────────────
// Split one txn into personal + business portions
router.post('/:id/split', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { splits } = req.body;
    // splits: [{ amount, category, notes }, ...]

    if (!splits?.length || splits.length < 2) {
      return res.status(400).json({ error: 'At least 2 splits required' });
    }

    const { rows: original } = await db.query(
      'SELECT * FROM transactions WHERE id = $1 AND user_id = $2',
      [req.params.id, req.userId]
    );

    if (!original.length) return res.status(404).json({ error: 'Transaction not found' });

    const txn = original[0];
    const totalSplit = splits.reduce((s: number, sp: { amount: number }) => s + sp.amount, 0);

    if (Math.abs(totalSplit - Math.abs(txn.amount)) > 0.01) {
      return res.status(400).json({ error: 'Split amounts must equal transaction total' });
    }

    const created = [];
    for (const split of splits) {
      const { rows } = await db.query(`
        INSERT INTO transactions (
          user_id, account_id, raw_name, clean_name,
          amount, currency, date, category, notes,
          split_from_id, is_reviewed
        )
        SELECT
          user_id, account_id, raw_name,
          $3 || ' (split)', $4, currency, date,
          $5, $6, id, true
        FROM transactions WHERE id = $1 AND user_id = $2
        RETURNING id, clean_name, amount, category
      `, [
        req.params.id, req.userId,
        txn.clean_name, split.amount < 0 ? -split.amount : split.amount,
        split.category || txn.category,
        split.notes || null,
      ]);
      created.push(rows[0]);
    }

    // Mark original as reviewed / split
    await db.query(`
      UPDATE transactions
      SET is_reviewed = true, tags = array_append(COALESCE(tags,'{}'), 'split')
      WHERE id = $1
    `, [req.params.id]);

    res.json({ splits: created });
  } catch (err) {
    next(err);
  }
});

// ─── SPENDING BY CATEGORY ─────────────────────────────────
router.get('/spending-summary', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { year, month } = req.query;
    const now = new Date();
    const y = parseInt(year as string) || now.getFullYear();
    const m = parseInt(month as string) || now.getMonth() + 1;

    const startDate = `${y}-${String(m).padStart(2, '0')}-01`;
    const endDate = new Date(y, m, 0).toISOString().split('T')[0];

    const { rows } = await db.query(`
      SELECT
        category,
        COUNT(*) as txn_count,
        SUM(CASE WHEN amount < 0 THEN ABS(amount) ELSE 0 END) as spent,
        SUM(CASE WHEN amount > 0 THEN amount ELSE 0 END) as income
      FROM transactions
      WHERE user_id = $1
        AND date BETWEEN $2 AND $3
        AND is_pending = false
      GROUP BY category
      ORDER BY spent DESC
    `, [req.userId, startDate, endDate]);

    const totalSpent = rows.reduce((s, r) => s + parseFloat(r.spent), 0);
    const totalIncome = rows.reduce((s, r) => s + parseFloat(r.income), 0);

    res.json({
      period: { year: y, month: m, startDate, endDate },
      totalSpent: Math.round(totalSpent * 100) / 100,
      totalIncome: Math.round(totalIncome * 100) / 100,
      surplus: Math.round((totalIncome - totalSpent) * 100) / 100,
      categories: rows,
    });
  } catch (err) {
    next(err);
  }
});

// ─── RE-PARSE TRANSACTION NAME ────────────────────────────
// Let the AI parser retry on a specific transaction
router.post('/:id/reparse', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { rows } = await db.query(
      'SELECT raw_name FROM transactions WHERE id = $1 AND user_id = $2',
      [req.params.id, req.userId]
    );

    if (!rows.length) return res.status(404).json({ error: 'Transaction not found' });

    const parsed = parseMerchant(rows[0].raw_name);

    await db.query(`
      UPDATE transactions
      SET clean_name = $1, category = $2, category_confidence = $3, updated_at = NOW()
      WHERE id = $4 AND user_id = $5
    `, [parsed.name, parsed.category, parsed.confidence, req.params.id, req.userId]);

    res.json({ parsed });
  } catch (err) {
    next(err);
  }
});

export default router;
