import { Request, Response, NextFunction } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { db } from '../config/database';
import { redis } from '../config/redis';
import { logger } from '../utils/logger';

// ─── VALIDATION SCHEMAS ───────────────────────────────────
const RegisterSchema = z.object({
  email: z.string().email('Invalid email address'),
  password: z.string()
    .min(8, 'Password must be at least 8 characters')
    .regex(/[A-Z]/, 'Password must contain an uppercase letter')
    .regex(/[0-9]/, 'Password must contain a number'),
  firstName: z.string().min(1).max(100),
  lastName: z.string().min(1).max(100),
  phone: z.string().optional(),
});

const LoginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

const RefreshSchema = z.object({
  refreshToken: z.string().min(1),
});

// ─── TOKEN HELPERS ────────────────────────────────────────
function generateTokens(userId: string, email: string) {
  const accessToken = jwt.sign(
    { userId, email },
    process.env.JWT_SECRET!,
    { expiresIn: process.env.JWT_EXPIRES_IN || '7d' }
  );

  const refreshToken = jwt.sign(
    { userId, email, type: 'refresh' },
    process.env.JWT_REFRESH_SECRET!,
    { expiresIn: process.env.JWT_REFRESH_EXPIRES_IN || '30d' }
  );

  return { accessToken, refreshToken };
}

// Cache access token in Redis for fast auth middleware lookups
async function cacheToken(userId: string, token: string): Promise<void> {
  await redis.setEx(`auth:token:${userId}`, 7 * 24 * 60 * 60, token);
}

// ─── REGISTER ────────────────────────────────────────────
export async function register(req: Request, res: Response, next: NextFunction) {
  try {
    const parsed = RegisterSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: 'Validation failed',
        details: parsed.error.flatten().fieldErrors,
      });
    }

    const { email, password, firstName, lastName, phone } = parsed.data;

    // Check if email already exists
    const { rows: existing } = await db.query(
      'SELECT id FROM users WHERE email = $1',
      [email.toLowerCase()]
    );

    if (existing.length > 0) {
      return res.status(409).json({ error: 'An account with this email already exists' });
    }

    // Hash password — 12 rounds (bcrypt)
    const passwordHash = await bcrypt.hash(password, 12);

    // Create user
    const { rows } = await db.query(`
      INSERT INTO users (email, password_hash, first_name, last_name, phone)
      VALUES ($1, $2, $3, $4, $5)
      RETURNING id, email, first_name, last_name, subscription_tier, created_at
    `, [email.toLowerCase(), passwordHash, firstName, lastName, phone || null]);

    const user = rows[0];

    // Create default notification preferences
    await db.query(`
      INSERT INTO notification_preferences (user_id)
      VALUES ($1)
      ON CONFLICT (user_id) DO NOTHING
    `, [user.id]);

    // Create default widget config — all widgets visible
    const defaultWidgets = [
      { id: 'nw', pos: 0 }, { id: 'exp', pos: 1 }, { id: 'ck', pos: 2 },
      { id: 'agent-crypto', pos: 3 }, { id: 'agent-trad', pos: 4 },
      { id: 'crypto-live', pos: 5 }, { id: 'budget', pos: 6 },
      { id: 'forecast', pos: 7 }, { id: 'k401', pos: 8 },
      { id: 'health', pos: 9 }, { id: 'taxes', pos: 10 },
      { id: 'review', pos: 11 }, { id: 'cashflow', pos: 12 },
      { id: 'deposit', pos: 13 },
    ];

    await Promise.all(defaultWidgets.map(w =>
      db.query(`
        INSERT INTO user_widget_config (user_id, widget_id, visible, position)
        VALUES ($1, $2, true, $3)
      `, [user.id, w.id, w.pos])
    ));

    // Generate tokens
    const { accessToken, refreshToken } = generateTokens(user.id, user.email);
    await cacheToken(user.id, accessToken);

    logger.info(`New user registered: ${email}`);

    return res.status(201).json({
      message: 'Account created successfully',
      user: {
        id: user.id,
        email: user.email,
        firstName: user.first_name,
        lastName: user.last_name,
        subscriptionTier: user.subscription_tier,
      },
      tokens: { accessToken, refreshToken },
    });
  } catch (err) {
    next(err);
  }
}

// ─── LOGIN ────────────────────────────────────────────────
export async function login(req: Request, res: Response, next: NextFunction) {
  try {
    const parsed = LoginSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid email or password format' });
    }

    const { email, password } = parsed.data;

    const { rows } = await db.query(`
      SELECT id, email, password_hash, first_name, last_name,
             subscription_tier, subscription_status, onboarding_complete
      FROM users
      WHERE email = $1
    `, [email.toLowerCase()]);

    if (!rows.length) {
      // Timing-safe: still hash even on miss to prevent user enumeration
      await bcrypt.hash(password, 12);
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    const user = rows[0];
    const passwordMatch = await bcrypt.compare(password, user.password_hash);

    if (!passwordMatch) {
      logger.warn(`Failed login attempt for ${email}`);
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    const { accessToken, refreshToken } = generateTokens(user.id, user.email);
    await cacheToken(user.id, accessToken);

    logger.info(`User logged in: ${email}`);

    return res.json({
      user: {
        id: user.id,
        email: user.email,
        firstName: user.first_name,
        lastName: user.last_name,
        subscriptionTier: user.subscription_tier,
        onboardingComplete: user.onboarding_complete,
      },
      tokens: { accessToken, refreshToken },
    });
  } catch (err) {
    next(err);
  }
}

// ─── REFRESH TOKEN ────────────────────────────────────────
export async function refreshToken(req: Request, res: Response, next: NextFunction) {
  try {
    const parsed = RefreshSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Refresh token required' });
    }

    const { refreshToken: token } = parsed.data;

    let decoded: { userId: string; email: string; type: string };
    try {
      decoded = jwt.verify(token, process.env.JWT_REFRESH_SECRET!) as typeof decoded;
    } catch {
      return res.status(401).json({ error: 'Invalid or expired refresh token' });
    }

    if (decoded.type !== 'refresh') {
      return res.status(401).json({ error: 'Invalid token type' });
    }

    // Verify user still exists
    const { rows } = await db.query(
      'SELECT id, email, subscription_tier FROM users WHERE id = $1',
      [decoded.userId]
    );

    if (!rows.length) {
      return res.status(401).json({ error: 'User not found' });
    }

    const user = rows[0];
    const { accessToken, refreshToken: newRefreshToken } = generateTokens(user.id, user.email);
    await cacheToken(user.id, accessToken);

    return res.json({
      tokens: { accessToken, refreshToken: newRefreshToken },
    });
  } catch (err) {
    next(err);
  }
}

// ─── LOGOUT ──────────────────────────────────────────────
export async function logout(req: Request, res: Response, next: NextFunction) {
  try {
    const userId = (req as Request & { userId?: string }).userId;
    if (userId) {
      await redis.del(`auth:token:${userId}`);
    }
    return res.json({ message: 'Logged out successfully' });
  } catch (err) {
    next(err);
  }
}

// ─── GET ME ───────────────────────────────────────────────
export async function getMe(req: Request, res: Response, next: NextFunction) {
  try {
    const userId = (req as Request & { userId?: string }).userId;

    const { rows } = await db.query(`
      SELECT
        u.id, u.email, u.first_name, u.last_name, u.phone,
        u.subscription_tier, u.subscription_status,
        u.onboarding_complete, u.local_sync_enabled, u.privacy_mode,
        u.created_at,
        np.push_enabled, np.email_enabled, np.crypto_drop_pct,
        np.market_drop_pct, np.pre_market_alerts
      FROM users u
      LEFT JOIN notification_preferences np ON np.user_id = u.id
      WHERE u.id = $1
    `, [userId]);

    if (!rows.length) {
      return res.status(404).json({ error: 'User not found' });
    }

    const u = rows[0];
    return res.json({
      id: u.id,
      email: u.email,
      firstName: u.first_name,
      lastName: u.last_name,
      phone: u.phone,
      subscriptionTier: u.subscription_tier,
      subscriptionStatus: u.subscription_status,
      onboardingComplete: u.onboarding_complete,
      localSyncEnabled: u.local_sync_enabled,
      privacyMode: u.privacy_mode,
      createdAt: u.created_at,
      preferences: {
        pushEnabled: u.push_enabled,
        emailEnabled: u.email_enabled,
        cryptoDropPct: u.crypto_drop_pct,
        marketDropPct: u.market_drop_pct,
        preMarketAlerts: u.pre_market_alerts,
      },
    });
  } catch (err) {
    next(err);
  }
}

// ─── UPDATE PASSWORD ─────────────────────────────────────
export async function updatePassword(req: Request, res: Response, next: NextFunction) {
  try {
    const userId = (req as Request & { userId?: string }).userId;
    const { currentPassword, newPassword } = req.body;

    const { rows } = await db.query(
      'SELECT password_hash FROM users WHERE id = $1', [userId]
    );

    if (!rows.length) return res.status(404).json({ error: 'User not found' });

    const match = await bcrypt.compare(currentPassword, rows[0].password_hash);
    if (!match) return res.status(401).json({ error: 'Current password is incorrect' });

    const newHash = await bcrypt.hash(newPassword, 12);
    await db.query(
      'UPDATE users SET password_hash = $1, updated_at = NOW() WHERE id = $2',
      [newHash, userId]
    );

    // Invalidate all existing tokens
    await redis.del(`auth:token:${userId}`);

    return res.json({ message: 'Password updated successfully' });
  } catch (err) {
    next(err);
  }
}
