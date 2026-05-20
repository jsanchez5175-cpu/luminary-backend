import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import compression from 'compression';
import { createServer } from 'http';
import dotenv from 'dotenv';
import { rateLimit } from 'express-rate-limit';
import cron from 'node-cron';

import { logger } from './utils/logger';
import { connectDB } from './config/database';
import { connectRedis } from './config/redis';
import { initWebSocket } from './websocket/server';
import { startMarketJobs } from './services/marketJobs';
import { runNightlyMovesScan } from './services/proactiveMoves';
import { errorHandler, requestLogger } from './middleware/errorHandler';

import authRoutes from './routes/auth';
import plaidRoutes from './routes/plaid';
import transactionsRoutes from './routes/transactions';
import agentRoutes from './routes/agents';
import movesRoutes from './routes/moves';
import creditRoutes from './routes/credit';
import subscriptionRoutes from './routes/subscription';
import notificationsRoutes from './routes/notifications';
import webhookRoutes from './routes/webhooks';
import billsRoutes from './routes/bills';
import couplesRoutes from './routes/couples';
import propertyRoutes from './routes/property';
import currencyRoutes from './routes/currency';
import gigRoutes from './routes/gig';
import wealthRoutes from './routes/wealth';
import personalityRoutes from './routes/personality';

dotenv.config();
const app = express();
const httpServer = createServer(app);

app.use(helmet());
app.use(cors({ origin: process.env.FRONTEND_URL || 'http://localhost:3000', credentials: true }));
app.use('/api/webhooks', express.raw({ type: 'application/json' }), webhookRoutes);
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));
app.use(compression());
app.use('/api/', rateLimit({ windowMs: 900000, max: 200, standardHeaders: true, legacyHeaders: false }));
app.use('/api/auth/', rateLimit({ windowMs: 900000, max: 20 }));
app.use(requestLogger);

app.get('/health', (_req, res) => res.json({
  status: 'healthy', service: 'Luminary API v5',
  features: '12 Monarch-killing capabilities',
  timestamp: new Date().toISOString(),
}));

// Core routes
app.use('/api/auth', authRoutes);
app.use('/api/plaid', plaidRoutes);
app.use('/api/transactions', transactionsRoutes);
app.use('/api/agents', agentRoutes);
app.use('/api/agents', movesRoutes);
app.use('/api/credit', creditRoutes);
app.use('/api/subscription', subscriptionRoutes);
app.use('/api/notifications', notificationsRoutes);

// 12 Monarch killers
app.use('/api/bills', billsRoutes);
app.use('/api/couples', couplesRoutes);
app.use('/api/property', propertyRoutes);
app.use('/api/currency', currencyRoutes);
app.use('/api/gig', gigRoutes);
app.use('/api/wealth', wealthRoutes);
app.use('/api/personality', personalityRoutes);

app.use((_req, res) => res.status(404).json({ error: 'Route not found' }));
app.use(errorHandler);

const PORT = parseInt(process.env.PORT || '4000');

async function start() {
  await connectDB(); logger.info('PostgreSQL connected');
  await connectRedis(); logger.info('Redis connected');
  initWebSocket(httpServer); logger.info('WebSocket initialized');
  await startMarketJobs(); logger.info('Market jobs started');

  cron.schedule('0 22 * * *', async () => {
    logger.info('Nightly proactive moves scan...');
    await runNightlyMovesScan();
  });

  httpServer.listen(PORT, () => {
    logger.info(`💎 Luminary API on port ${PORT} — 12 features live`);
  });
}

process.on('SIGTERM', () => httpServer.close(() => process.exit(0)));
start().catch(err => { logger.error('Startup failed:', err); process.exit(1); });
export default app;
