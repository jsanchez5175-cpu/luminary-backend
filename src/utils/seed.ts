/**
 * LUMINARY DATABASE SEED
 * Populates the database with realistic sample data for development.
 * Run: make seed
 */

import { db } from '../config/database';
import bcrypt from 'bcryptjs';
import { parseMerchant } from './merchantParser';

async function seed() {
  console.log('🌱 Seeding Luminary database...\n');

  // ─── TEST USER ───────────────────────────────────────────
  const passwordHash = await bcrypt.hash('Luminary1!', 12);

  const { rows: [user] } = await db.query(`
    INSERT INTO users (
      email, password_hash, first_name, last_name,
      subscription_tier, subscription_status, onboarding_complete
    )
    VALUES ($1, $2, $3, $4, 'pro', 'active', true)
    ON CONFLICT (email) DO UPDATE SET
      password_hash = EXCLUDED.password_hash,
      subscription_tier = 'pro',
      onboarding_complete = true
    RETURNING id, email
  `, ['jesse@luminary.app', passwordHash, 'Jesse', 'Lopez']);

  console.log(`✅ Test user: ${user.email} | Password: Luminary1!`);

  // ─── NOTIFICATION PREFS ──────────────────────────────────
  await db.query(`
    INSERT INTO notification_preferences (user_id)
    VALUES ($1) ON CONFLICT (user_id) DO NOTHING
  `, [user.id]);

  // ─── WIDGET CONFIG ───────────────────────────────────────
  const widgets = [
    'nw', 'exp', 'ck', 'agent-crypto', 'agent-trad',
    'crypto-live', 'budget', 'forecast', 'k401',
    'health', 'taxes', 'review', 'cashflow', 'deposit',
  ];
  for (let i = 0; i < widgets.length; i++) {
    await db.query(`
      INSERT INTO user_widget_config (user_id, widget_id, visible, position)
      VALUES ($1, $2, true, $3) ON CONFLICT (user_id, widget_id) DO NOTHING
    `, [user.id, widgets[i], i]);
  }
  console.log('✅ Widget config seeded');

  // ─── ACCOUNTS ────────────────────────────────────────────
  const accounts = [
    { type: 'checking', name: 'Chase Total Checking', balance: 8420.50, institution: 'Chase', mask: '4821' },
    { type: 'savings', name: 'Chase Savings', balance: 22100.00, institution: 'Chase', mask: '9203' },
    { type: 'credit_card', name: 'Chase Sapphire Preferred', balance: -2400.00, institution: 'Chase', mask: '1847', limit: 20000 },
    { type: 'investment', name: 'Fidelity Brokerage', balance: 12310.75, institution: 'Fidelity', mask: '7741' },
    { type: 'k401', name: 'Fidelity 401k', balance: 0, institution: 'Fidelity', mask: '3310' },
    { type: 'loan', name: 'Student Loan', balance: -2600.00, institution: 'Navient', mask: '5512' },
  ];

  const accountIds: string[] = [];
  for (const acct of accounts) {
    const { rows: [a] } = await db.query(`
      INSERT INTO accounts (
        user_id, account_type, name, institution_name, mask,
        current_balance, credit_limit, is_manual, last_synced_at
      )
      VALUES ($1,$2,$3,$4,$5,$6,$7,true,NOW())
      ON CONFLICT DO NOTHING
      RETURNING id
    `, [user.id, acct.type, acct.name, acct.institution, acct.mask,
        acct.balance, acct.limit || null]);
    if (a) accountIds.push(a.id);
  }
  console.log(`✅ ${accountIds.length} accounts seeded`);

  // ─── CRYPTO HOLDINGS ─────────────────────────────────────
  const cryptos = [
    { symbol: 'BTC', name: 'Bitcoin', qty: 0.412, buyPrice: 45000, currentPrice: 64126, coingeckoId: 'bitcoin' },
    { symbol: 'ETH', name: 'Ethereum', qty: 4.85, buyPrice: 1400, currentPrice: 1798, coingeckoId: 'ethereum' },
    { symbol: 'SOL', name: 'Solana', qty: 62.3, buyPrice: 80, currentPrice: 100.08, coingeckoId: 'solana' },
  ];

  for (const c of cryptos) {
    const currentValue = c.qty * c.currentPrice;
    const costBasis = c.qty * c.buyPrice;
    const pnl = currentValue - costBasis;
    const pnlPct = (pnl / costBasis) * 100;

    await db.query(`
      INSERT INTO crypto_holdings (
        user_id, symbol, name, quantity, avg_buy_price,
        current_price, current_value, pnl_amount, pnl_pct, coingecko_id, last_updated
      )
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,NOW())
      ON CONFLICT (user_id, symbol) DO UPDATE SET
        current_price = EXCLUDED.current_price,
        current_value = EXCLUDED.current_value,
        pnl_amount = EXCLUDED.pnl_amount,
        pnl_pct = EXCLUDED.pnl_pct,
        last_updated = NOW()
    `, [user.id, c.symbol, c.name, c.qty, c.buyPrice,
        c.currentPrice, currentValue, pnl, pnlPct, c.coingeckoId]);
  }
  console.log(`✅ ${cryptos.length} crypto holdings seeded`);

  // ─── TRANSACTIONS ─────────────────────────────────────────
  const checkingId = accountIds[0];
  const creditId = accountIds[2];

  const rawTransactions = [
    { raw: 'DIRECT DEPOSIT PAYROLL ADP LLC', amount: 2700.00, date: '2026-05-15', account: checkingId },
    { raw: 'WFM #10394 LAS VEGAS NV', amount: -67.40, date: '2026-05-18', account: checkingId },
    { raw: 'SQ *CHEVRON 0049281 QPS LAS VEGAS NV', amount: -52.18, date: '2026-05-14', account: creditId },
    { raw: 'BTC PURCHASE COINBASE PRO', amount: -500.00, date: '2026-05-14', account: checkingId },
    { raw: 'AMZN MKTP US*2K4J1', amount: -38.99, date: '2026-05-13', account: creditId },
    { raw: 'NETFLIX.COM', amount: -17.99, date: '2026-05-13', account: creditId },
    { raw: 'STARBUCKS STORE #08841 LAS VEGAS', amount: -6.45, date: '2026-05-12', account: creditId },
    { raw: 'UBER EATS ORDER 8F2K1', amount: -24.30, date: '2026-05-11', account: checkingId },
    { raw: 'RENT LEASE PAYMENT MAY 2026', amount: -1200.00, date: '2026-05-01', account: checkingId },
    { raw: 'SPOTIFY USA', amount: -11.99, date: '2026-04-30', account: creditId },
    { raw: 'CHIPOTLE 2041 LAS VEGAS NV', amount: -14.75, date: '2026-04-29', account: creditId },
    { raw: 'WALGREENS #9128 PHARMACY LV', amount: -22.40, date: '2026-04-28', account: checkingId },
    { raw: 'TRADER JOE S #123 LAS VEGAS NV', amount: -84.20, date: '2026-04-27', account: checkingId },
    { raw: 'LYFT *RIDE SAT 10PM', amount: -18.50, date: '2026-04-26', account: creditId },
    { raw: 'GOOGLE *STORAGE', amount: -2.99, date: '2026-04-25', account: creditId },
    { raw: 'DIRECT DEPOSIT PAYROLL ADP LLC', amount: 2700.00, date: '2026-04-30', account: checkingId },
    { raw: 'TARGET STORE T-2341 LAS VEGAS', amount: -93.10, date: '2026-04-22', account: creditId },
    { raw: 'PLANET FITNESS MEMBERSHIP', amount: -24.99, date: '2026-04-20', account: checkingId },
    { raw: 'DOORDASH*MCDONALDS LAS VEGAS', amount: -16.80, date: '2026-04-19', account: checkingId },
    { raw: 'AT&T WIRELESS PAYMENT', amount: -85.00, date: '2026-04-18', account: checkingId },
  ];

  let txnCount = 0;
  for (const t of rawTransactions) {
    if (!t.account) continue;
    const parsed = parseMerchant(t.raw);
    await db.query(`
      INSERT INTO transactions (
        user_id, account_id, raw_name, clean_name,
        amount, currency, date, category, subcategory,
        category_confidence, is_pending, is_income, is_reviewed
      )
      VALUES ($1,$2,$3,$4,$5,'USD',$6,$7,$8,$9,false,$10,true)
      ON CONFLICT DO NOTHING
    `, [
      user.id, t.account, t.raw, parsed.name,
      t.amount, t.date, parsed.category, parsed.subcategory || null,
      parsed.confidence, t.amount > 0,
    ]);
    txnCount++;
  }
  console.log(`✅ ${txnCount} transactions seeded (AI parsed)`);

  // ─── CREDIT SCORES ────────────────────────────────────────
  await db.query(`
    INSERT INTO credit_scores (
      user_id, source, score, score_type, utilization,
      payment_history, credit_age_months, factors
    )
    VALUES
      ($1, 'experian', 742, 'FICO 8', 12.0, 100.0, 74, '{"payment_history":"excellent","utilization":"great","inquiries":0}'),
      ($1, 'credit_karma', 736, 'VantageScore 3.0', 14.0, 100.0, 72, '{"payment_history":"on_time","derogatory_marks":0}')
    ON CONFLICT DO NOTHING
  `, [user.id]);
  console.log('✅ Credit scores seeded (Experian: 742, Credit Karma: 736)');

  // ─── 401K ─────────────────────────────────────────────────
  await db.query(`
    INSERT INTO k401_records (
      user_id, employer_name, annual_salary,
      contribution_pct, employer_match_pct, employer_match_cap,
      current_balance, irs_limit, plan_provider
    )
    VALUES ($1, 'Acme Corp', 64800.00, 0, 3.0, 3.0, 0.00, 23500.00, 'Fidelity')
    ON CONFLICT DO NOTHING
  `, [user.id]);
  console.log('✅ 401k record seeded');

  // ─── TAX RECORD ───────────────────────────────────────────
  await db.query(`
    INSERT INTO tax_records (
      user_id, tax_year, filing_status, gross_income,
      federal_tax, state_tax, ss_tax, medicare_tax,
      k401_deduction, effective_rate, marginal_rate
    )
    VALUES ($1, 2026, 'single', 64800.00, 8240.00, 3240.00, 4018.00, 940.00, 6000.00, 0.2539, 0.22)
    ON CONFLICT (user_id, tax_year) DO NOTHING
  `, [user.id]);
  console.log('✅ Tax record seeded');

  // ─── AI AGENT CONFIGS ────────────────────────────────────
  await db.query(`
    INSERT INTO agent_configs (user_id, agent_type, is_active, btc_buy_trigger_pct, max_btc_allocation, target_allocations)
    VALUES ($1, 'crypto', true, 5.0, 70.0, '{"BTC":60,"ETH":25,"SOL":15}')
    ON CONFLICT (user_id, agent_type) DO NOTHING
  `, [user.id]);

  await db.query(`
    INSERT INTO agent_configs (user_id, agent_type, is_active, sp500_alert_pct, watchlist)
    VALUES ($1, 'traditional', true, 2.0, ARRAY['AAPL','TSLA','NVDA','GOOGL'])
    ON CONFLICT (user_id, agent_type) DO NOTHING
  `, [user.id]);
  console.log('✅ AI Agent configs seeded');

  // ─── NOTIFICATIONS ────────────────────────────────────────
  const notifs = [
    { type: 'urgent', title: 'BTC dropped -3.2% in the last hour', body: 'Your Crypto Agent is monitoring. Tap to view strategy.', actionUrl: '/agent/crypto' },
    { type: 'good', title: 'Credit score up +12 pts!', body: "Experian FICO® now 742. You're 3 pts from Excellent tier.", actionUrl: '/credit' },
    { type: 'ai', title: 'Goldman AI: Tax savings alert', body: 'Max your 401k this month — $3,200/yr going uncollected.', actionUrl: '/401k' },
    { type: 'info', title: 'S&P 500 up +0.8% today', body: 'Your 401k exposure is performing well. Markets bullish.', actionUrl: '/agent/markets' },
  ];

  for (const n of notifs) {
    await db.query(`
      INSERT INTO notifications (user_id, type, title, body, action_url)
      VALUES ($1, $2, $3, $4, $5)
    `, [user.id, n.type, n.title, n.body, n.actionUrl]);
  }
  console.log('✅ Notifications seeded');

  // ─── SUMMARY ──────────────────────────────────────────────
  console.log('\n' + '═'.repeat(50));
  console.log('💎 SEED COMPLETE');
  console.log('═'.repeat(50));
  console.log('');
  console.log('Test login:');
  console.log('  Email:    jesse@luminary.app');
  console.log('  Password: Luminary1!');
  console.log('');
  console.log('Net worth breakdown:');
  console.log('  Cash:    $30,520.50 (checking + savings)');
  console.log('  Crypto:  $41,371.00 (BTC + ETH + SOL)');
  console.log('  Invest:  $12,310.75 (Fidelity)');
  console.log('  Debt:    -$5,000.00 (credit + loan)');
  console.log('  Total:   ~$79,202.25');
  console.log('');
  console.log('Ready to launch!');

  process.exit(0);
}

seed().catch(err => {
  console.error('Seed failed:', err);
  process.exit(1);
});
