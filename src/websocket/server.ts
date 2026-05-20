/**
 * LUMINARY WEBSOCKET SERVER
 * Real-time market data, crypto prices, and notifications.
 * Crypto never sleeps — this server runs 24/7.
 */

import { WebSocketServer, WebSocket } from 'ws';
import { Server } from 'http';
import jwt from 'jsonwebtoken';
import { logger } from '../utils/logger';
import { redis } from '../config/redis';

interface AuthenticatedWS extends WebSocket {
  userId?: string;
  isAlive?: boolean;
  subscriptions?: Set<string>;
}

interface WSMessage {
  type: string;
  channel?: string;
  data?: unknown;
}

// ─── MESSAGE TYPES ────────────────────────────────────────
export const WS_EVENTS = {
  // Server → Client
  CRYPTO_PRICE_UPDATE: 'CRYPTO_PRICE_UPDATE',
  MARKET_UPDATE: 'MARKET_UPDATE',
  NOTIFICATION: 'NOTIFICATION',
  PORTFOLIO_UPDATE: 'PORTFOLIO_UPDATE',
  AGENT_ACTION: 'AGENT_ACTION',
  NET_WORTH_UPDATE: 'NET_WORTH_UPDATE',
  BUDGET_ALERT: 'BUDGET_ALERT',
  CREDIT_UPDATE: 'CREDIT_UPDATE',

  // Client → Server
  SUBSCRIBE: 'SUBSCRIBE',
  UNSUBSCRIBE: 'UNSUBSCRIBE',
  PING: 'PING',

  // Bidirectional
  PONG: 'PONG',
  ERROR: 'ERROR',
} as const;

// ─── CHANNELS ────────────────────────────────────────────
export const CHANNELS = {
  CRYPTO: 'crypto',
  MARKETS: 'markets',
  PORTFOLIO: 'portfolio',
  NOTIFICATIONS: 'notifications',
  AGENTS: 'agents',
} as const;

let wss: WebSocketServer;
const clients = new Map<string, Set<AuthenticatedWS>>();

export function initWebSocket(server: Server): void {
  wss = new WebSocketServer({
    server,
    path: '/ws',
    clientTracking: true,
  });

  wss.on('connection', async (ws: AuthenticatedWS, req) => {
    const token = extractToken(req.url || '');

    if (!token) {
      ws.close(4001, 'Authentication required');
      return;
    }

    try {
      const decoded = jwt.verify(token, process.env.JWT_SECRET!) as { userId: string };
      ws.userId = decoded.userId;
      ws.isAlive = true;
      ws.subscriptions = new Set([CHANNELS.NOTIFICATIONS]);

      // Register client
      if (!clients.has(ws.userId)) {
        clients.set(ws.userId, new Set());
      }
      clients.get(ws.userId)!.add(ws);

      logger.info(`WS connected: user ${ws.userId}`);

      // Send initial state
      await sendInitialState(ws);

      ws.on('message', (data: Buffer) => handleMessage(ws, data));
      ws.on('pong', () => { ws.isAlive = true; });
      ws.on('close', () => handleDisconnect(ws));
      ws.on('error', (err) => logger.error('WS error:', err));

      send(ws, { type: 'CONNECTED', data: { userId: ws.userId } });
    } catch {
      ws.close(4001, 'Invalid token');
    }
  });

  // ── Heartbeat — keep connections alive ──
  const heartbeat = setInterval(() => {
    wss.clients.forEach((ws: AuthenticatedWS) => {
      if (!ws.isAlive) {
        ws.terminate();
        return;
      }
      ws.isAlive = false;
      ws.ping();
    });
  }, 30000);

  wss.on('close', () => clearInterval(heartbeat));

  logger.info('WebSocket server ready at /ws');
}

function handleMessage(ws: AuthenticatedWS, data: Buffer): void {
  try {
    const msg: WSMessage = JSON.parse(data.toString());

    switch (msg.type) {
      case WS_EVENTS.SUBSCRIBE:
        if (msg.channel && ws.subscriptions) {
          ws.subscriptions.add(msg.channel);
          send(ws, { type: 'SUBSCRIBED', data: { channel: msg.channel } });
        }
        break;

      case WS_EVENTS.UNSUBSCRIBE:
        if (msg.channel && ws.subscriptions) {
          ws.subscriptions.delete(msg.channel);
        }
        break;

      case WS_EVENTS.PING:
        send(ws, { type: WS_EVENTS.PONG, data: { timestamp: Date.now() } });
        break;
    }
  } catch {
    send(ws, { type: WS_EVENTS.ERROR, data: { message: 'Invalid message format' } });
  }
}

function handleDisconnect(ws: AuthenticatedWS): void {
  if (ws.userId) {
    const userClients = clients.get(ws.userId);
    if (userClients) {
      userClients.delete(ws);
      if (userClients.size === 0) {
        clients.delete(ws.userId);
      }
    }
  }
  logger.info(`WS disconnected: user ${ws.userId}`);
}

async function sendInitialState(ws: AuthenticatedWS): Promise<void> {
  try {
    // Send cached crypto prices immediately
    const cryptoPrices = await redis.get('crypto:prices:latest');
    if (cryptoPrices) {
      send(ws, {
        type: WS_EVENTS.CRYPTO_PRICE_UPDATE,
        data: JSON.parse(cryptoPrices),
      });
    }

    // Send market snapshot
    const marketData = await redis.get('markets:snapshot:latest');
    if (marketData) {
      send(ws, {
        type: WS_EVENTS.MARKET_UPDATE,
        data: JSON.parse(marketData),
      });
    }
  } catch (err) {
    logger.error('Error sending initial WS state:', err);
  }
}

// ─── BROADCAST FUNCTIONS ─────────────────────────────────

/**
 * Broadcast to a specific user across all their connections
 */
export function broadcastToUser(userId: string, message: WSMessage): void {
  const userClients = clients.get(userId);
  if (!userClients) return;

  const payload = JSON.stringify(message);
  userClients.forEach(ws => {
    if (ws.readyState === WebSocket.OPEN) {
      if (!message.channel || ws.subscriptions?.has(message.channel)) {
        ws.send(payload);
      }
    }
  });
}

/**
 * Broadcast crypto price updates to all subscribed clients
 */
export function broadcastCryptoPrices(prices: unknown[]): void {
  const message: WSMessage = {
    type: WS_EVENTS.CRYPTO_PRICE_UPDATE,
    channel: CHANNELS.CRYPTO,
    data: { prices, timestamp: Date.now() },
  };

  const payload = JSON.stringify(message);

  wss?.clients.forEach((ws: AuthenticatedWS) => {
    if (
      ws.readyState === WebSocket.OPEN &&
      ws.subscriptions?.has(CHANNELS.CRYPTO)
    ) {
      ws.send(payload);
    }
  });
}

/**
 * Broadcast market updates (S&P, Nasdaq, etc.)
 */
export function broadcastMarketUpdate(markets: unknown[]): void {
  const message: WSMessage = {
    type: WS_EVENTS.MARKET_UPDATE,
    channel: CHANNELS.MARKETS,
    data: { markets, timestamp: Date.now() },
  };

  const payload = JSON.stringify(message);

  wss?.clients.forEach((ws: AuthenticatedWS) => {
    if (
      ws.readyState === WebSocket.OPEN &&
      ws.subscriptions?.has(CHANNELS.MARKETS)
    ) {
      ws.send(payload);
    }
  });
}

/**
 * Send a personal notification to a specific user
 */
export function sendNotificationToUser(
  userId: string,
  notification: {
    type: string;
    title: string;
    body: string;
    actionUrl?: string;
  }
): void {
  broadcastToUser(userId, {
    type: WS_EVENTS.NOTIFICATION,
    channel: CHANNELS.NOTIFICATIONS,
    data: { ...notification, timestamp: Date.now() },
  });
}

/**
 * Send agent action update to user
 */
export function sendAgentUpdate(
  userId: string,
  action: {
    agentType: string;
    actionType: string;
    symbol?: string;
    description: string;
    status: string;
  }
): void {
  broadcastToUser(userId, {
    type: WS_EVENTS.AGENT_ACTION,
    channel: CHANNELS.AGENTS,
    data: { ...action, timestamp: Date.now() },
  });
}

// ─── HELPERS ─────────────────────────────────────────────
function send(ws: WebSocket, message: unknown): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(message));
  }
}

function extractToken(url: string): string | null {
  try {
    const params = new URLSearchParams(url.split('?')[1] || '');
    return params.get('token');
  } catch {
    return null;
  }
}

export function getConnectedUserCount(): number {
  return clients.size;
}
