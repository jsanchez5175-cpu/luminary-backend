import { Router, Request, Response } from 'express';
import Stripe from 'stripe';
import { db } from '../config/database';
import { handlePlaidWebhook } from '../services/plaidService';
import { logger } from '../utils/logger';

const router = Router();

// ─── STRIPE WEBHOOKS ──────────────────────────────────────
router.post('/stripe', async (req: Request, res: Response) => {
  const sig = req.headers['stripe-signature'] as string;
  const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!, { apiVersion: '2024-06-20' });

  let event: Stripe.Event;
  try {
    event = stripe.webhooks.constructEvent(req.body, sig, process.env.STRIPE_WEBHOOK_SECRET!);
  } catch {
    return res.status(400).json({ error: 'Invalid webhook signature' });
  }

  try {
    switch (event.type) {
      case 'checkout.session.completed': {
        const session = event.data.object as Stripe.CheckoutSession;
        const userId = session.metadata?.userId;
        if (userId) {
          await db.query(
            `UPDATE users SET subscription_tier = 'pro', subscription_status = 'active', updated_at = NOW() WHERE id = $1`,
            [userId]
          );
          logger.info(`Pro activated: user ${userId}`);
        }
        break;
      }
      case 'customer.subscription.updated': {
        const sub = event.data.object as Stripe.Subscription;
        const userId = sub.metadata?.userId;
        if (userId) {
          const tier = sub.status === 'active' ? 'pro' : 'free';
          await db.query(
            `UPDATE users SET subscription_tier = $1, subscription_status = $2, updated_at = NOW() WHERE id = $3`,
            [tier, sub.status, userId]
          );
        }
        break;
      }
      case 'customer.subscription.deleted': {
        const sub = event.data.object as Stripe.Subscription;
        const userId = sub.metadata?.userId;
        if (userId) {
          await db.query(
            `UPDATE users SET subscription_tier = 'free', subscription_status = 'inactive', updated_at = NOW() WHERE id = $1`,
            [userId]
          );
        }
        break;
      }
    }
    res.json({ received: true });
  } catch (err) {
    logger.error('Stripe webhook error:', err);
    res.status(500).json({ error: 'Webhook processing failed' });
  }
});

// ─── PLAID WEBHOOKS ───────────────────────────────────────
router.post('/plaid', async (req: Request, res: Response) => {
  try {
    const { webhook_type, webhook_code, item_id } = req.body;
    await handlePlaidWebhook(webhook_type, webhook_code, item_id);
    res.json({ received: true });
  } catch (err) {
    logger.error('Plaid webhook error:', err);
    res.status(500).json({ error: 'Webhook failed' });
  }
});

export default router;
