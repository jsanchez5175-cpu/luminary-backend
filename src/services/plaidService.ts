/**
 * LUMINARY PLAID SERVICE
 * Connects to 11,000+ financial institutions.
 * Read-only — we can NEVER move money. Pure data visibility.
 */

import {
  Configuration,
  PlaidApi,
  PlaidEnvironments,
  Products,
  CountryCode,
  AccountType,
} from 'plaid';
import { db } from '../config/database';
import { redis } from '../config/redis';
import { logger } from '../utils/logger';
import { parseMerchant } from '../utils/merchantParser';

// ─── PLAID CLIENT ─────────────────────────────────────────
const config = new Configuration({
  basePath: PlaidEnvironments[process.env.PLAID_ENV as keyof typeof PlaidEnvironments || 'sandbox'],
  baseOptions: {
    headers: {
      'PLAID-CLIENT-ID': process.env.PLAID_CLIENT_ID,
      'PLAID-SECRET': process.env.PLAID_SECRET,
    },
  },
});

export const plaidClient = new PlaidApi(config);

// ─── ACCOUNT TYPE MAPPING ─────────────────────────────────
const PLAID_TYPE_MAP: Record<string, string> = {
  depository_checking: 'checking',
  depository_savings: 'savings',
  credit_credit_card: 'credit_card',
  investment_: 'investment',
  loan_: 'loan',
  loan_mortgage: 'mortgage',
  other_: 'other',
};

function mapAccountType(type: AccountType, subtype: string | null): string {
  const key = `${type}_${subtype || ''}`;
  return PLAID_TYPE_MAP[key] || PLAID_TYPE_MAP[`${type}_`] || 'other';
}

// ─── CREATE LINK TOKEN ────────────────────────────────────
export async function createLinkToken(userId: string): Promise<string> {
  const response = await plaidClient.linkTokenCreate({
    user: { client_user_id: userId },
    client_name: 'Luminary',
    products: [Products.Transactions, Products.Auth],
    optional_products: [Products.Investments, Products.Liabilities],
    country_codes: [CountryCode.Us],
    language: 'en',
    webhook: `${process.env.API_URL}/api/webhooks/plaid`,
    transactions: {
      days_requested: 730, // 2 years of history
    },
  });

  return response.data.link_token;
}

// ─── EXCHANGE PUBLIC TOKEN ────────────────────────────────
export async function exchangePublicToken(
  userId: string,
  publicToken: string,
  institutionId: string,
  institutionName: string
): Promise<{ itemId: string; accounts: unknown[] }> {
  // Exchange for permanent access token
  const exchangeResponse = await plaidClient.itemPublicTokenExchange({
    public_token: publicToken,
  });

  const { access_token, item_id } = exchangeResponse.data;

  // Encrypt access token before storing
  // In production: use AWS KMS or similar
  // For now: store as-is (add encryption layer before production)
  const { rows } = await db.query(`
    INSERT INTO plaid_items (user_id, plaid_item_id, access_token, institution_id, institution_name)
    VALUES ($1, $2, $3, $4, $5)
    ON CONFLICT (plaid_item_id) DO UPDATE
      SET access_token = EXCLUDED.access_token,
          status = 'active',
          error_code = NULL,
          updated_at = NOW()
    RETURNING id
  `, [userId, item_id, access_token, institutionId, institutionName]);

  const itemDbId = rows[0].id;

  // Immediately sync accounts and transactions
  const accounts = await syncAccounts(userId, itemDbId, access_token);
  await syncTransactions(userId, itemDbId, access_token);

  logger.info(`Plaid item linked: ${institutionName} for user ${userId}`);

  return { itemId: item_id, accounts };
}

// ─── SYNC ACCOUNTS ────────────────────────────────────────
export async function syncAccounts(
  userId: string,
  itemDbId: string,
  accessToken: string
): Promise<unknown[]> {
  const response = await plaidClient.accountsGet({ access_token: accessToken });
  const accounts = response.data.accounts;

  const synced = [];

  for (const acct of accounts) {
    const accountType = mapAccountType(
      acct.type,
      acct.subtype as string | null
    );

    const { rows } = await db.query(`
      INSERT INTO accounts (
        user_id, plaid_item_id, plaid_account_id, account_type,
        name, official_name, mask,
        current_balance, available_balance, credit_limit, currency
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
      ON CONFLICT (plaid_account_id) DO UPDATE
        SET current_balance = EXCLUDED.current_balance,
            available_balance = EXCLUDED.available_balance,
            last_synced_at = NOW(),
            updated_at = NOW()
      RETURNING *
    `, [
      userId, itemDbId, acct.account_id, accountType,
      acct.name, acct.official_name || acct.name,
      acct.mask,
      acct.balances.current || 0,
      acct.balances.available || null,
      acct.balances.limit || null,
      acct.balances.iso_currency_code || 'USD',
    ]);

    synced.push(rows[0]);
  }

  // Invalidate net worth cache
  await redis.del(`nw:${userId}`);

  return synced;
}

// ─── SYNC TRANSACTIONS ────────────────────────────────────
export async function syncTransactions(
  userId: string,
  itemDbId: string,
  accessToken: string,
  cursor?: string
): Promise<{ added: number; modified: number; removed: number }> {
  let added = 0, modified = 0, removed = 0;
  let hasMore = true;
  let nextCursor = cursor;

  // Get accounts for this item (for account_id lookup)
  const { rows: accounts } = await db.query(
    'SELECT id, plaid_account_id FROM accounts WHERE plaid_item_id = $1',
    [itemDbId]
  );
  const accountMap = new Map(accounts.map(a => [a.plaid_account_id, a.id]));

  while (hasMore) {
    const response = await plaidClient.transactionsSync({
      access_token: accessToken,
      cursor: nextCursor,
      count: 500,
    });

    const { data } = response;
    hasMore = data.has_more;
    nextCursor = data.next_cursor;

    // ── Process added transactions ──
    for (const txn of data.added) {
      const accountId = accountMap.get(txn.account_id);
      if (!accountId) continue;

      const parsed = parseMerchant(txn.name || txn.merchant_name || '');
      const amount = -(txn.amount); // Plaid: positive = debit; we flip it

      await db.query(`
        INSERT INTO transactions (
          user_id, account_id, plaid_txn_id,
          raw_name, clean_name,
          amount, currency, date, authorized_date,
          category, subcategory, category_confidence,
          is_pending, is_income,
          location_city, location_state
        )
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
        ON CONFLICT (plaid_txn_id) DO NOTHING
      `, [
        userId, accountId, txn.transaction_id,
        txn.name, parsed.name,
        amount,
        txn.iso_currency_code || 'USD',
        txn.date, txn.authorized_date || null,
        parsed.category, parsed.subcategory || null,
        parsed.confidence,
        txn.pending,
        amount > 0 && parsed.category === 'Income',
        txn.location?.city || null,
        txn.location?.region || null,
      ]);
      added++;
    }

    // ── Process modified transactions ──
    for (const txn of data.modified) {
      const parsed = parseMerchant(txn.name || '');
      await db.query(`
        UPDATE transactions
        SET raw_name = $1, clean_name = $2, amount = $3,
            is_pending = $4, category = $5, updated_at = NOW()
        WHERE plaid_txn_id = $6 AND user_id = $7
      `, [
        txn.name, parsed.name,
        -(txn.amount),
        txn.pending,
        parsed.category,
        txn.transaction_id, userId,
      ]);
      modified++;
    }

    // ── Process removed transactions ──
    for (const txn of data.removed) {
      await db.query(
        'DELETE FROM transactions WHERE plaid_txn_id = $1 AND user_id = $2',
        [txn.transaction_id, userId]
      );
      removed++;
    }
  }

  // Save cursor for next sync
  if (nextCursor) {
    await redis.set(`plaid:cursor:${itemDbId}`, nextCursor);
  }

  // Invalidate budget cache
  await redis.del(`budget:${userId}:current`);

  logger.info(`Plaid sync complete: +${added} modified:${modified} removed:${removed}`);
  return { added, modified, removed };
}

// ─── GET NET WORTH ────────────────────────────────────────
export async function calcNetWorth(userId: string): Promise<{
  totalAssets: number;
  totalLiabilities: number;
  netWorth: number;
  accounts: unknown[];
}> {
  const cached = await redis.get(`nw:${userId}`);
  if (cached) return JSON.parse(cached);

  const { rows } = await db.query(`
    SELECT
      a.id, a.name, a.account_type, a.current_balance,
      a.institution_name, a.mask,
      CASE
        WHEN a.account_type IN ('credit_card','loan','mortgage') THEN 'liability'
        ELSE 'asset'
      END as side
    FROM accounts a
    WHERE a.user_id = $1
      AND a.is_hidden = false
      AND a.include_in_net_worth = true
    ORDER BY a.account_type, a.current_balance DESC
  `, [userId]);

  const totalAssets = rows
    .filter(r => r.side === 'asset')
    .reduce((s, r) => s + parseFloat(r.current_balance), 0);

  const totalLiabilities = rows
    .filter(r => r.side === 'liability')
    .reduce((s, r) => s + Math.abs(parseFloat(r.current_balance)), 0);

  const result = {
    totalAssets: Math.round(totalAssets * 100) / 100,
    totalLiabilities: Math.round(totalLiabilities * 100) / 100,
    netWorth: Math.round((totalAssets - totalLiabilities) * 100) / 100,
    accounts: rows,
  };

  await redis.setEx(`nw:${userId}`, 300, JSON.stringify(result));
  return result;
}

// ─── HANDLE PLAID WEBHOOK ────────────────────────────────
export async function handlePlaidWebhook(
  webhookType: string,
  webhookCode: string,
  itemId: string
): Promise<void> {
  const { rows } = await db.query(
    'SELECT * FROM plaid_items WHERE plaid_item_id = $1',
    [itemId]
  );

  if (!rows.length) return;
  const item = rows[0];

  switch (`${webhookType}/${webhookCode}`) {
    case 'TRANSACTIONS/SYNC_UPDATES_AVAILABLE':
      const cursor = await redis.get(`plaid:cursor:${item.id}`);
      await syncTransactions(item.user_id, item.id, item.access_token, cursor || undefined);
      break;

    case 'ITEM/ERROR':
      await db.query(`
        UPDATE plaid_items SET status = 'error', error_code = $1, updated_at = NOW()
        WHERE id = $2
      `, [webhookCode, item.id]);
      break;

    case 'ITEM/PENDING_EXPIRATION':
      logger.warn(`Plaid item ${itemId} access token expiring soon`);
      break;
  }
}
