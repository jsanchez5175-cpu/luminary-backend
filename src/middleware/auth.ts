import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { redis } from '../config/redis';

export interface AuthRequest extends Request {
  userId?: string;
  userEmail?: string;
  subscriptionTier?: string;
}

export async function authenticate(
  req: AuthRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader?.startsWith('Bearer ')) {
      res.status(401).json({ error: 'Authorization token required' });
      return;
    }

    const token = authHeader.split(' ')[1];

    let decoded: { userId: string; email: string };
    try {
      decoded = jwt.verify(token, process.env.JWT_SECRET!) as typeof decoded;
    } catch {
      res.status(401).json({ error: 'Invalid or expired token' });
      return;
    }

    // Fast Redis cache check — avoids DB hit on every request
    const cachedToken = await redis.get(`auth:token:${decoded.userId}`);
    if (!cachedToken) {
      // Token was invalidated (logout) — reject
      res.status(401).json({ error: 'Session expired. Please log in again.' });
      return;
    }

    req.userId = decoded.userId;
    req.userEmail = decoded.email;
    next();
  } catch {
    res.status(401).json({ error: 'Authentication failed' });
  }
}

// Require specific subscription tier
export function requireTier(...tiers: string[]) {
  return async (req: AuthRequest, res: Response, next: NextFunction) => {
    const { rows } = await import('../config/database').then(m =>
      m.db.query('SELECT subscription_tier FROM users WHERE id = $1', [req.userId])
    );

    if (!rows.length || !tiers.includes(rows[0].subscription_tier)) {
      res.status(403).json({
        error: 'This feature requires a Luminary Pro subscription',
        upgradeUrl: '/subscription',
      });
      return;
    }
    req.subscriptionTier = rows[0].subscription_tier;
    next();
  };
}
