/**
 * LUMINARY STRIPE SUBSCRIPTIONS
 * Backend: Stripe checkout + webhooks
 * Frontend: Paywall screen with monthly/annual toggle
 */

// ═══════════════════════════════════════════════════════════
// BACKEND — backend/src/routes/subscription.ts
// ═══════════════════════════════════════════════════════════
import { Router, Request, Response, NextFunction } from 'express';
import Stripe from 'stripe';
import { authenticate, AuthRequest } from '../middleware/auth';
import { db } from '../config/database';
import { logger } from '../utils/logger';

const router = Router();
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!, { apiVersion: '2024-06-20' });

// ─── GET SUBSCRIPTION STATUS ──────────────────────────────
router.get('/status', authenticate, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { rows } = await db.query(
      'SELECT subscription_tier, subscription_status, stripe_customer_id FROM users WHERE id = $1',
      [req.userId]
    );
    if (!rows.length) return res.status(404).json({ error: 'User not found' });

    res.json({
      tier: rows[0].subscription_tier,
      status: rows[0].subscription_status,
      isPro: ['pro', 'goldman'].includes(rows[0].subscription_tier),
    });
  } catch (err) { next(err); }
});

// ─── CREATE CHECKOUT SESSION ──────────────────────────────
router.post('/checkout', authenticate, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { plan } = req.body; // 'monthly' or 'annual'
    const { rows } = await db.query(
      'SELECT email, first_name, last_name, stripe_customer_id FROM users WHERE id = $1',
      [req.userId]
    );
    if (!rows.length) return res.status(404).json({ error: 'User not found' });

    const user = rows[0];

    // Create or retrieve Stripe customer
    let customerId = user.stripe_customer_id;
    if (!customerId) {
      const customer = await stripe.customers.create({
        email: user.email,
        name: `${user.first_name} ${user.last_name}`,
        metadata: { luminaryUserId: req.userId! },
      });
      customerId = customer.id;
      await db.query(
        'UPDATE users SET stripe_customer_id = $1 WHERE id = $2',
        [customerId, req.userId]
      );
    }

    const priceId = plan === 'annual'
      ? process.env.STRIPE_PRICE_ANNUAL
      : process.env.STRIPE_PRICE_MONTHLY;

    const session = await stripe.checkout.sessions.create({
      customer: customerId,
      mode: 'subscription',
      line_items: [{ price: priceId, quantity: 1 }],
      success_url: `${process.env.FRONTEND_URL}/subscription/success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${process.env.FRONTEND_URL}/subscription/cancel`,
      metadata: { userId: req.userId!, plan },
      subscription_data: {
        metadata: { userId: req.userId!, plan },
        trial_period_days: 7, // 7-day free trial
      },
    });

    res.json({ checkoutUrl: session.url, sessionId: session.id });
  } catch (err) { next(err); }
});

// ─── CREATE PORTAL SESSION (manage subscription) ──────────
router.post('/portal', authenticate, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { rows } = await db.query(
      'SELECT stripe_customer_id FROM users WHERE id = $1', [req.userId]
    );
    if (!rows[0]?.stripe_customer_id) {
      return res.status(400).json({ error: 'No active subscription found' });
    }

    const session = await stripe.billingPortal.sessions.create({
      customer: rows[0].stripe_customer_id,
      return_url: `${process.env.FRONTEND_URL}/settings`,
    });

    res.json({ portalUrl: session.url });
  } catch (err) { next(err); }
});

// ─── CANCEL SUBSCRIPTION ──────────────────────────────────
router.post('/cancel', authenticate, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { rows } = await db.query(
      'SELECT stripe_customer_id FROM users WHERE id = $1', [req.userId]
    );
    if (!rows[0]?.stripe_customer_id) {
      return res.status(400).json({ error: 'No active subscription' });
    }

    // Get active subscriptions
    const subscriptions = await stripe.subscriptions.list({
      customer: rows[0].stripe_customer_id,
      status: 'active',
    });

    for (const sub of subscriptions.data) {
      // Cancel at period end — user keeps access until billing date
      await stripe.subscriptions.update(sub.id, { cancel_at_period_end: true });
    }

    res.json({ message: 'Subscription will cancel at end of billing period' });
  } catch (err) { next(err); }
});

export default router;


// ═══════════════════════════════════════════════════════════
// WEBHOOK HANDLER — backend/src/routes/webhooks.ts
// ═══════════════════════════════════════════════════════════
export async function handleStripeWebhook(req: Request, res: Response) {
  const sig = req.headers['stripe-signature'] as string;
  const stripe2 = new Stripe(process.env.STRIPE_SECRET_KEY!, { apiVersion: '2024-06-20' });

  let event: Stripe.Event;
  try {
    event = stripe2.webhooks.constructEvent(req.body, sig, process.env.STRIPE_WEBHOOK_SECRET!);
  } catch {
    return res.status(400).json({ error: 'Invalid webhook signature' });
  }

  const { type, data } = event;

  try {
    switch (type) {
      case 'checkout.session.completed': {
        const session = data.object as Stripe.CheckoutSession;
        const userId = session.metadata?.userId;
        if (!userId) break;

        await db.query(`
          UPDATE users
          SET subscription_tier = 'pro',
              subscription_status = 'active',
              updated_at = NOW()
          WHERE id = $1
        `, [userId]);

        logger.info(`Subscription activated for user ${userId}`);
        break;
      }

      case 'customer.subscription.updated': {
        const sub = data.object as Stripe.Subscription;
        const userId = sub.metadata?.userId;
        if (!userId) break;

        const status = sub.status === 'active' ? 'active' : 'inactive';
        const tier = sub.status === 'active' ? 'pro' : 'free';

        await db.query(`
          UPDATE users SET subscription_tier = $1, subscription_status = $2, updated_at = NOW()
          WHERE id = $3
        `, [tier, status, userId]);
        break;
      }

      case 'customer.subscription.deleted': {
        const sub = data.object as Stripe.Subscription;
        const userId = sub.metadata?.userId;
        if (!userId) break;

        await db.query(`
          UPDATE users SET subscription_tier = 'free', subscription_status = 'inactive', updated_at = NOW()
          WHERE id = $1
        `, [userId]);

        logger.info(`Subscription cancelled for user ${userId}`);
        break;
      }

      case 'invoice.payment_failed': {
        const invoice = data.object as Stripe.Invoice;
        logger.warn(`Payment failed for customer ${invoice.customer}`);
        // TODO: Send email notification to user
        break;
      }
    }

    res.json({ received: true });
  } catch (err) {
    logger.error('Webhook processing error:', err);
    res.status(500).json({ error: 'Webhook processing failed' });
  }
}
