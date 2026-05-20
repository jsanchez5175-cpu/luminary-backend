import { Router, Response, NextFunction } from 'express';
import { authenticate, AuthRequest } from '../middleware/auth';
import { db } from '../config/database';
import { redis } from '../config/redis';
import { scanUserForMoves } from '../services/proactiveMoves';

const router = Router();
router.use(authenticate);

// ─── GET TODAY'S MOVES ────────────────────────────────────
router.get('/moves', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    // Try cache first
    const cacheKey = `moves:${req.userId}:${new Date().toDateString()}`;
    const cached = await redis.get(cacheKey);
    if (cached) return res.json({ moves: JSON.parse(cached) });

    // Run live scan
    const moves = await scanUserForMoves(req.userId!);
    res.json({ moves, scannedAt: new Date().toISOString() });
  } catch (err) { next(err); }
});

// ─── DISMISS A MOVE ───────────────────────────────────────
router.patch('/moves/:id/dismiss', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    await db.query(
      'UPDATE proactive_moves SET is_dismissed = true WHERE id = $1 AND user_id = $2',
      [req.params.id, req.userId]
    );
    res.json({ message: 'Dismissed' });
  } catch (err) { next(err); }
});

// ─── MARK ACTED ON ────────────────────────────────────────
router.patch('/moves/:id/acted', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    await db.query(
      'UPDATE proactive_moves SET is_acted_on = true WHERE id = $1 AND user_id = $2',
      [req.params.id, req.userId]
    );
    res.json({ message: 'Marked as acted on' });
  } catch (err) { next(err); }
});

// ─── GET INSIGHT HISTORY ──────────────────────────────────
router.get('/history', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { rows } = await db.query(`
      SELECT * FROM proactive_moves
      WHERE user_id = $1 AND is_dismissed = false
      ORDER BY urgency = 'high' DESC, created_at DESC
      LIMIT 30
    `, [req.userId]);
    res.json({ moves: rows });
  } catch (err) { next(err); }
});

// ─── FORCE RESCAN (debug) ─────────────────────────────────
router.post('/rescan', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    await redis.del(`moves:${req.userId}:${new Date().toDateString()}`);
    const moves = await scanUserForMoves(req.userId!);
    res.json({ moves, message: 'Fresh scan complete' });
  } catch (err) { next(err); }
});

export default router;
