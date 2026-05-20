/**
 * LUMINARY MARKET JOBS
 * 24/7 price fetching — crypto never sleeps.
 * CoinGecko for crypto, Polygon.io for stocks.
 */

import cron from 'node-cron';
import axios from 'axios';
import { logger } from '../utils/logger';
import { db } from '../config/database';
import { redis } from '../config/redis';
import { broadcastCryptoPrices, broadcastMarketUpdate, sendNotificationToUser, sendAgentUpdate } from '../websocket/server';

// ─── CRYPTO CONFIG ────────────────────────────────────────
const TRACKED_COINS = [
  { id: 'bitcoin', symbol: 'BTC', name: 'Bitcoin' },
  { id: 'ethereum', symbol: 'ETH', name: 'Ethereum' },
  { id: 'solana', symbol: 'SOL', name: 'Solana' },
  { id: 'binancecoin', symbol: 'BNB', name: 'BNB' },
  { id: 'ripple', symbol: 'XRP', name: 'XRP' },
  { id: 'cardano', symbol: 'ADA', name: 'Cardano' },
  { id: 'avalanche-2', symbol: 'AVAX', name: 'Avalanche' },
  { id: 'chainlink', symbol: 'LINK', name: 'Chainlink' },
  { id: 'polkadot', symbol: 'DOT', name: 'Polkadot' },
  { id: 'uniswap', symbol: 'UNI', name: 'Uniswap' },
];

const TRACKED_STOCKS = [
  { symbol: 'SPX', name: 'S&P 500' },
  { symbol: 'NDX', name: 'Nasdaq 100' },
  { symbol: 'DJI', name: 'Dow Jones' },
  { symbol: 'VIX', name: 'VIX Fear Index' },
  { symbol: 'AAPL', name: 'Apple' },
  { symbol: 'MSFT', name: 'Microsoft' },
  { symbol: 'GOOGL', name: 'Alphabet' },
  { symbol: 'AMZN', name: 'Amazon' },
  { symbol: 'NVDA', name: 'NVIDIA' },
  { symbol: 'TSLA', name: 'Tesla' },
  { symbol: 'META', name: 'Meta' },
];

interface CryptoPrice {
  symbol: string;
  name: string;
  price: number;
  change1h: number;
  change24h: number;
  change7d: number;
  volume24h: number;
  marketCap: number;
  lastUpdated: string;
}

interface MarketPrice {
  symbol: string;
  name: string;
  price: number;
  changePct: number;
  changeAmt: number;
  volume?: number;
}

// ─── CRYPTO PRICE FETCHER ────────────────────────────────
async function fetchCryptoPrices(): Promise<CryptoPrice[]> {
  try {
    const ids = TRACKED_COINS.map(c => c.id).join(',');
    const url = `${process.env.COINGECKO_API_URL}/coins/markets`;

    const { data } = await axios.get(url, {
      params: {
        vs_currency: 'usd',
        ids,
        order: 'market_cap_desc',
        price_change_percentage: '1h,24h,7d',
        sparkline: false,
      },
      headers: process.env.COINGECKO_API_KEY
        ? { 'x-cg-demo-api-key': process.env.COINGECKO_API_KEY }
        : {},
      timeout: 10000,
    });

    return data.map((coin: Record<string, unknown>) => ({
      symbol: (coin.symbol as string).toUpperCase(),
      name: coin.name as string,
      price: coin.current_price as number,
      change1h: (coin.price_change_percentage_1h_in_currency as number) || 0,
      change24h: (coin.price_change_percentage_24h as number) || 0,
      change7d: (coin.price_change_percentage_7d_in_currency as number) || 0,
      volume24h: coin.total_volume as number,
      marketCap: coin.market_cap as number,
      lastUpdated: new Date().toISOString(),
    }));
  } catch (err) {
    logger.error('CoinGecko fetch failed:', err);
    return [];
  }
}

// ─── STOCK PRICE FETCHER ─────────────────────────────────
async function fetchStockPrices(): Promise<MarketPrice[]> {
  // Polygon.io — real-time during market hours, last close after
  try {
    const prices: MarketPrice[] = [];

    for (const stock of TRACKED_STOCKS) {
      const { data } = await axios.get(
        `https://api.polygon.io/v2/aggs/ticker/${stock.symbol}/prev`,
        {
          params: { apiKey: process.env.POLYGON_API_KEY },
          timeout: 5000,
        }
      );

      if (data.results?.[0]) {
        const r = data.results[0];
        const changePct = ((r.c - r.o) / r.o) * 100;
        prices.push({
          symbol: stock.symbol,
          name: stock.name,
          price: r.c,
          changePct: parseFloat(changePct.toFixed(3)),
          changeAmt: parseFloat((r.c - r.o).toFixed(2)),
          volume: r.v,
        });
      }
    }

    return prices;
  } catch (err) {
    logger.error('Polygon.io fetch failed:', err);
    return [];
  }
}

// ─── STORE CRYPTO PRICES ─────────────────────────────────
async function storeCryptoPrices(prices: CryptoPrice[]): Promise<void> {
  if (!prices.length) return;

  await redis.setEx('crypto:prices:latest', 300, JSON.stringify(prices)); // 5 min cache

  // Store in PostgreSQL for history
  const values = prices.map(p =>
    `('${p.symbol}', ${p.price}, ${p.volume24h || 0}, ${p.marketCap || 0}, ${p.change1h}, ${p.change24h}, ${p.change7d}, NOW())`
  ).join(',');

  await db.query(`
    INSERT INTO crypto_prices (symbol, price_usd, volume_24h, market_cap, change_1h, change_24h, change_7d, recorded_at)
    VALUES ${values}
    ON CONFLICT DO NOTHING
  `);
}

// ─── AGENT: CHECK CRYPTO ALERTS ──────────────────────────
async function checkCryptoAgentAlerts(prices: CryptoPrice[]): Promise<void> {
  try {
    // Get all active crypto agent configs
    const { rows: agents } = await db.query(`
      SELECT ac.*, u.id as user_id, u.email
      FROM agent_configs ac
      JOIN users u ON u.id = ac.user_id
      WHERE ac.agent_type = 'crypto' AND ac.is_active = true
    `);

    for (const agent of agents) {
      for (const price of prices) {
        const absChange = Math.abs(price.change1h);
        const dropTrigger = parseFloat(agent.btc_buy_trigger_pct);

        // Check drop trigger
        if (price.change1h < 0 && absChange >= dropTrigger && price.symbol === 'BTC') {
          await db.query(`
            INSERT INTO agent_actions (user_id, agent_type, action_type, symbol, description, status)
            VALUES ($1, 'crypto', 'drop_alert', $2, $3, 'executed')
          `, [
            agent.user_id,
            price.symbol,
            `${price.symbol} dropped ${absChange.toFixed(1)}% in the last hour. Buy trigger at ${dropTrigger}% activated.`,
          ]);

          sendNotificationToUser(agent.user_id, {
            type: 'urgent',
            title: `${price.symbol} down ${absChange.toFixed(1)}% — Agent Alert`,
            body: `Your buy trigger fired. ${price.symbol} is at $${price.price.toLocaleString()}. Review your strategy.`,
            actionUrl: '/agent/crypto',
          });

          sendAgentUpdate(agent.user_id, {
            agentType: 'crypto',
            actionType: 'drop_alert',
            symbol: price.symbol,
            description: `${price.symbol} dropped ${absChange.toFixed(1)}% — monitoring for buy opportunity`,
            status: 'watching',
          });
        }

        // Check rise alert
        if (price.change1h > 5) {
          sendAgentUpdate(agent.user_id, {
            agentType: 'crypto',
            actionType: 'rise_alert',
            symbol: price.symbol,
            description: `${price.symbol} surged +${price.change1h.toFixed(1)}% in the last hour`,
            status: 'executed',
          });
        }
      }
    }
  } catch (err) {
    logger.error('Crypto agent check failed:', err);
  }
}

// ─── AGENT: CHECK MARKET ALERTS ──────────────────────────
async function checkMarketAgentAlerts(markets: MarketPrice[]): Promise<void> {
  try {
    const spx = markets.find(m => m.symbol === 'SPX');
    if (!spx) return;

    const { rows: agents } = await db.query(`
      SELECT * FROM agent_configs WHERE agent_type = 'traditional' AND is_active = true
    `);

    for (const agent of agents) {
      const alertThreshold = parseFloat(agent.sp500_alert_pct);

      if (Math.abs(spx.changePct) >= alertThreshold) {
        const direction = spx.changePct < 0 ? 'dropped' : 'surged';

        sendNotificationToUser(agent.user_id, {
          type: spx.changePct < 0 ? 'urgent' : 'good',
          title: `S&P 500 ${direction} ${Math.abs(spx.changePct).toFixed(1)}%`,
          body: `Market alert triggered. S&P 500 at ${spx.price.toLocaleString()}. Your 401k exposure is affected.`,
          actionUrl: '/agent/markets',
        });
      }
    }
  } catch (err) {
    logger.error('Market agent check failed:', err);
  }
}

// ─── JOB SCHEDULER ───────────────────────────────────────
export async function startMarketJobs(): Promise<void> {

  // Crypto prices — every 60 seconds (CoinGecko free tier: 30 calls/min)
  // Crypto never sleeps — runs 24/7
  cron.schedule('*/60 * * * * *', async () => {
    const prices = await fetchCryptoPrices();
    if (prices.length) {
      await storeCryptoPrices(prices);
      broadcastCryptoPrices(prices);
      await checkCryptoAgentAlerts(prices);
    }
  });

  // Stock/index prices — every 5 minutes during market hours
  // Market hours: Mon-Fri 9:30am-4pm ET (+ pre/after market)
  cron.schedule('*/5 9-16 * * 1-5', async () => {
    const markets = await fetchStockPrices();
    if (markets.length) {
      await redis.setEx('markets:snapshot:latest', 600, JSON.stringify(markets));
      broadcastMarketUpdate(markets);
      await checkMarketAgentAlerts(markets);
    }
  });

  // Pre-market alert job — 7am ET, Mon-Fri
  cron.schedule('0 7 * * 1-5', async () => {
    logger.info('Sending pre-market alerts...');

    const markets = await fetchStockPrices();
    if (!markets.length) return;

    const spx = markets.find(m => m.symbol === 'SPX');

    const { rows: users } = await db.query(`
      SELECT u.id, np.pre_market_alerts
      FROM users u
      JOIN notification_preferences np ON np.user_id = u.id
      WHERE np.pre_market_alerts = true AND u.subscription_tier != 'free'
    `);

    users.forEach(user => {
      sendNotificationToUser(user.id, {
        type: 'info',
        title: `Pre-market: S&P 500 at ${spx?.price.toLocaleString() || '—'}`,
        body: `Markets open in 2.5 hours. ${spx ? `S&P futures: ${spx.changePct >= 0 ? '+' : ''}${spx.changePct.toFixed(2)}%` : 'Futures data loading...'}`,
        actionUrl: '/agent/markets',
      });
    });
  });

  // Weekly financial summary — Sunday 8pm
  cron.schedule('0 20 * * 0', async () => {
    logger.info('Generating weekly summaries...');
    // TODO: Generate AI-powered weekly summary per user
  });

  // Credit score refresh — every 30 days per user
  cron.schedule('0 2 * * *', async () => {
    // Check which users need credit score refresh
    // Experian and Credit Karma APIs — daily pull allowed
    logger.info('Running daily credit score refresh...');
  });

  logger.info('Market jobs scheduled — crypto monitoring 24/7');
}
