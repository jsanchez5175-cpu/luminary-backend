-- ═══════════════════════════════════════════════════════
-- LUMINARY DATABASE SCHEMA
-- NUMERIC for all currency — never FLOAT (floating-point errors)
-- ═══════════════════════════════════════════════════════

-- ─── EXTENSIONS ──────────────────────────────────────────
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS "pg_trgm"; -- fuzzy merchant name search
CREATE EXTENSION IF NOT EXISTS "btree_gin";

-- ─── USERS ───────────────────────────────────────────────
CREATE TABLE users (
  id               UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  email            VARCHAR(255) UNIQUE NOT NULL,
  password_hash    VARCHAR(255) NOT NULL,
  first_name       VARCHAR(100) NOT NULL,
  last_name        VARCHAR(100) NOT NULL,
  phone            VARCHAR(20),
  date_of_birth    DATE,
  subscription_tier VARCHAR(20) DEFAULT 'free' CHECK (subscription_tier IN ('free','pro','goldman')),
  subscription_status VARCHAR(20) DEFAULT 'inactive',
  stripe_customer_id VARCHAR(255),
  fcm_token        VARCHAR(500), -- push notifications
  local_sync_enabled BOOLEAN DEFAULT false,
  privacy_mode     BOOLEAN DEFAULT false,
  onboarding_complete BOOLEAN DEFAULT false,
  created_at       TIMESTAMPTZ DEFAULT NOW(),
  updated_at       TIMESTAMPTZ DEFAULT NOW()
);

-- ─── USER WIDGET CONFIG ──────────────────────────────────
CREATE TABLE user_widget_config (
  id          UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  widget_id   VARCHAR(50) NOT NULL,
  visible     BOOLEAN DEFAULT true,
  position    INTEGER DEFAULT 0,
  size        VARCHAR(10) DEFAULT 'normal' CHECK (size IN ('small','normal','large','full')),
  created_at  TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(user_id, widget_id)
);

-- ─── NOTIFICATION PREFERENCES ────────────────────────────
CREATE TABLE notification_preferences (
  id                UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id           UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  crypto_drop_pct   NUMERIC(5,2) DEFAULT 5.00,  -- alert when drops X%
  crypto_rise_pct   NUMERIC(5,2) DEFAULT 10.00,
  market_drop_pct   NUMERIC(5,2) DEFAULT 2.00,
  budget_warning_pct NUMERIC(5,2) DEFAULT 80.00, -- alert at 80% of budget
  large_txn_amount  NUMERIC(12,2) DEFAULT 500.00,
  bill_reminder_days INTEGER DEFAULT 3,
  credit_score_change BOOLEAN DEFAULT true,
  pre_market_alerts BOOLEAN DEFAULT true,
  pre_market_time   TIME DEFAULT '07:00:00',
  weekly_summary    BOOLEAN DEFAULT true,
  push_enabled      BOOLEAN DEFAULT true,
  email_enabled     BOOLEAN DEFAULT true,
  UNIQUE(user_id)
);

-- ─── PLAID ITEMS (bank connections) ──────────────────────
CREATE TABLE plaid_items (
  id               UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id          UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  plaid_item_id    VARCHAR(255) UNIQUE NOT NULL,
  access_token     VARCHAR(500) NOT NULL, -- encrypted in app layer
  institution_id   VARCHAR(100),
  institution_name VARCHAR(255),
  status           VARCHAR(20) DEFAULT 'active' CHECK (status IN ('active','error','revoked')),
  error_code       VARCHAR(100),
  last_synced_at   TIMESTAMPTZ,
  created_at       TIMESTAMPTZ DEFAULT NOW(),
  updated_at       TIMESTAMPTZ DEFAULT NOW()
);

-- ─── ACCOUNTS ────────────────────────────────────────────
CREATE TABLE accounts (
  id                 UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id            UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  plaid_item_id      UUID REFERENCES plaid_items(id) ON DELETE SET NULL,
  plaid_account_id   VARCHAR(255),
  account_type       VARCHAR(30) NOT NULL CHECK (account_type IN (
    'checking','savings','credit_card','investment','loan',
    'mortgage','crypto_exchange','crypto_wallet','k401','ira','hsa','other'
  )),
  name               VARCHAR(255) NOT NULL,
  official_name      VARCHAR(255),
  institution_name   VARCHAR(255),
  mask               VARCHAR(10), -- last 4 digits
  current_balance    NUMERIC(15,2) NOT NULL DEFAULT 0,
  available_balance  NUMERIC(15,2),
  credit_limit       NUMERIC(15,2),
  currency           VARCHAR(10) DEFAULT 'USD',
  is_manual          BOOLEAN DEFAULT false,
  is_hidden          BOOLEAN DEFAULT false,
  include_in_net_worth BOOLEAN DEFAULT true,
  color              VARCHAR(7), -- hex for UI
  icon               VARCHAR(50),
  last_synced_at     TIMESTAMPTZ,
  created_at         TIMESTAMPTZ DEFAULT NOW(),
  updated_at         TIMESTAMPTZ DEFAULT NOW()
);

-- ─── MERCHANT LOOKUP TABLE ───────────────────────────────
-- The AI parser brain — maps raw bank strings to clean merchants
CREATE TABLE merchants (
  id           UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  name         VARCHAR(255) NOT NULL,         -- "Whole Foods Market"
  display_name VARCHAR(255) NOT NULL,         -- "Whole Foods"
  category     VARCHAR(50) NOT NULL,          -- "Groceries"
  subcategory  VARCHAR(50),                   -- "Supermarket"
  logo_url     VARCHAR(500),
  brand_color  VARCHAR(7),                    -- "#00674B"
  patterns     TEXT[] NOT NULL,              -- ["WFM", "WHOLE FOODS", "WHOLEFDS"]
  is_verified  BOOLEAN DEFAULT false,
  created_at   TIMESTAMPTZ DEFAULT NOW()
);

-- ─── TRANSACTIONS ────────────────────────────────────────
CREATE TABLE transactions (
  id                UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id           UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  account_id        UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  plaid_txn_id      VARCHAR(255) UNIQUE,      -- Plaid's transaction ID
  merchant_id       UUID REFERENCES merchants(id),
  raw_name          VARCHAR(500) NOT NULL,    -- "SQ *CHEVRON 0049281 QPS SF CA"
  clean_name        VARCHAR(255) NOT NULL,    -- "Chevron"
  amount            NUMERIC(12,2) NOT NULL,   -- positive = credit, negative = debit
  currency          VARCHAR(10) DEFAULT 'USD',
  date              DATE NOT NULL,
  authorized_date   DATE,
  category          VARCHAR(50),             -- "Gas"
  subcategory       VARCHAR(50),
  category_confidence NUMERIC(4,3),          -- 0.000 to 1.000
  is_reviewed       BOOLEAN DEFAULT false,
  is_pending        BOOLEAN DEFAULT false,
  is_recurring      BOOLEAN DEFAULT false,
  recurring_id      UUID,                     -- groups recurring transactions
  is_income         BOOLEAN DEFAULT false,
  split_from_id     UUID REFERENCES transactions(id),
  notes             TEXT,
  tags              TEXT[],
  location_city     VARCHAR(100),
  location_state    VARCHAR(50),
  location_country  VARCHAR(50),
  created_at        TIMESTAMPTZ DEFAULT NOW(),
  updated_at        TIMESTAMPTZ DEFAULT NOW()
);

-- ─── BUDGET ──────────────────────────────────────────────
CREATE TABLE budget_periods (
  id          UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  year        INTEGER NOT NULL,
  month       INTEGER NOT NULL CHECK (month BETWEEN 1 AND 12),
  total_income    NUMERIC(12,2) DEFAULT 0,
  total_budget    NUMERIC(12,2) DEFAULT 0,
  created_at  TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(user_id, year, month)
);

CREATE TABLE budget_categories (
  id              UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id         UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  period_id       UUID NOT NULL REFERENCES budget_periods(id) ON DELETE CASCADE,
  bucket          VARCHAR(20) NOT NULL CHECK (bucket IN ('fixed','savings','guilt_free')),
  category_name   VARCHAR(100) NOT NULL,
  budgeted_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
  spent_amount    NUMERIC(12,2) NOT NULL DEFAULT 0,
  icon            VARCHAR(50),
  color           VARCHAR(7),
  created_at      TIMESTAMPTZ DEFAULT NOW(),
  updated_at      TIMESTAMPTZ DEFAULT NOW()
);

-- ─── SAVINGS GOALS ───────────────────────────────────────
CREATE TABLE savings_goals (
  id              UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id         UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name            VARCHAR(255) NOT NULL,
  icon            VARCHAR(50),
  target_amount   NUMERIC(12,2) NOT NULL,
  current_amount  NUMERIC(12,2) NOT NULL DEFAULT 0,
  target_date     DATE,
  account_id      UUID REFERENCES accounts(id),
  auto_contribute NUMERIC(12,2),
  is_completed    BOOLEAN DEFAULT false,
  created_at      TIMESTAMPTZ DEFAULT NOW(),
  updated_at      TIMESTAMPTZ DEFAULT NOW()
);

-- ─── CRYPTO HOLDINGS ─────────────────────────────────────
CREATE TABLE crypto_holdings (
  id              UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id         UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  account_id      UUID REFERENCES accounts(id),
  symbol          VARCHAR(20) NOT NULL,        -- "BTC"
  name            VARCHAR(100) NOT NULL,       -- "Bitcoin"
  quantity        NUMERIC(24,12) NOT NULL,     -- high precision for crypto
  avg_buy_price   NUMERIC(18,8),
  current_price   NUMERIC(18,8),
  current_value   NUMERIC(15,2),
  pnl_amount      NUMERIC(15,2),
  pnl_pct         NUMERIC(8,4),
  coingecko_id    VARCHAR(100),                -- for price fetching
  last_updated    TIMESTAMPTZ,
  created_at      TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(user_id, symbol)
);

-- ─── CRYPTO PRICE HISTORY ────────────────────────────────
CREATE TABLE crypto_prices (
  id        UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  symbol    VARCHAR(20) NOT NULL,
  price_usd NUMERIC(18,8) NOT NULL,
  volume_24h NUMERIC(24,2),
  market_cap NUMERIC(24,2),
  change_1h  NUMERIC(8,4),
  change_24h NUMERIC(8,4),
  change_7d  NUMERIC(8,4),
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_crypto_prices_symbol_time ON crypto_prices(symbol, recorded_at DESC);

-- ─── MARKET DATA ─────────────────────────────────────────
CREATE TABLE market_snapshots (
  id        UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  symbol    VARCHAR(20) NOT NULL,    -- "SPX", "AAPL", etc.
  name      VARCHAR(100),
  price     NUMERIC(12,4) NOT NULL,
  change_pct NUMERIC(8,4),
  change_amt NUMERIC(12,4),
  volume    BIGINT,
  market_type VARCHAR(20) DEFAULT 'stock' CHECK (market_type IN ('stock','index','etf','crypto')),
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_market_snapshots_symbol_time ON market_snapshots(symbol, recorded_at DESC);

-- ─── CREDIT SCORES ───────────────────────────────────────
CREATE TABLE credit_scores (
  id            UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id       UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  source        VARCHAR(30) NOT NULL CHECK (source IN ('experian','credit_karma','equifax','transunion')),
  score         INTEGER NOT NULL CHECK (score BETWEEN 300 AND 850),
  score_type    VARCHAR(30),   -- "FICO 8", "VantageScore 3.0"
  utilization   NUMERIC(5,2),
  payment_history NUMERIC(5,2),
  credit_age_months INTEGER,
  factors       JSONB,         -- full factor breakdown
  accounts      JSONB,         -- open accounts snapshot
  recorded_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_credit_scores_user_source ON credit_scores(user_id, source, recorded_at DESC);

-- ─── 401K RECORDS ────────────────────────────────────────
CREATE TABLE k401_records (
  id                UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id           UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  account_id        UUID REFERENCES accounts(id),
  employer_name     VARCHAR(255),
  annual_salary     NUMERIC(12,2),
  contribution_pct  NUMERIC(5,2),          -- employee contribution %
  employer_match_pct NUMERIC(5,2),         -- employer match %
  employer_match_cap NUMERIC(5,2),         -- match cap %
  vesting_schedule  VARCHAR(20) DEFAULT 'immediate',
  current_balance   NUMERIC(12,2) DEFAULT 0,
  ytd_contributions NUMERIC(12,2) DEFAULT 0,
  irs_limit         NUMERIC(12,2) DEFAULT 23500.00, -- 2026 limit
  plan_provider     VARCHAR(100),          -- Fidelity, Vanguard, etc.
  funds             JSONB,                 -- fund allocations
  updated_at        TIMESTAMPTZ DEFAULT NOW()
);

-- ─── TAX RECORDS ─────────────────────────────────────────
CREATE TABLE tax_records (
  id                UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id           UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tax_year          INTEGER NOT NULL,
  filing_status     VARCHAR(20) DEFAULT 'single',
  gross_income      NUMERIC(12,2),
  federal_tax       NUMERIC(12,2),
  state_tax         NUMERIC(12,2),
  ss_tax            NUMERIC(12,2),
  medicare_tax      NUMERIC(12,2),
  k401_deduction    NUMERIC(12,2),
  other_deductions  NUMERIC(12,2),
  taxable_income    NUMERIC(12,2),
  effective_rate    NUMERIC(5,4),
  marginal_rate     NUMERIC(5,4),
  estimated_refund  NUMERIC(12,2),
  pay_stubs         JSONB,                 -- array of parsed stub data
  w2_data           JSONB,
  crypto_gains      NUMERIC(12,2),
  crypto_losses     NUMERIC(12,2),
  created_at        TIMESTAMPTZ DEFAULT NOW(),
  updated_at        TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(user_id, tax_year)
);

-- ─── PAY STUBS ───────────────────────────────────────────
CREATE TABLE pay_stubs (
  id              UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id         UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tax_record_id   UUID REFERENCES tax_records(id),
  s3_key          VARCHAR(500),            -- S3 path to original image
  pay_period_start DATE,
  pay_period_end   DATE,
  pay_date         DATE,
  gross_pay        NUMERIC(12,2),
  net_pay          NUMERIC(12,2),
  federal_tax      NUMERIC(12,2),
  state_tax        NUMERIC(12,2),
  ss_tax           NUMERIC(12,2),
  medicare_tax     NUMERIC(12,2),
  k401_contribution NUMERIC(12,2),
  health_insurance NUMERIC(12,2),
  other_deductions NUMERIC(12,2),
  employer_name    VARCHAR(255),
  raw_ocr_data     JSONB,                  -- raw OpenAI Vision output
  confidence_score NUMERIC(4,3),
  is_verified      BOOLEAN DEFAULT false,
  created_at       TIMESTAMPTZ DEFAULT NOW()
);

-- ─── AGENT CONFIGS ───────────────────────────────────────
CREATE TABLE agent_configs (
  id                  UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id             UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  agent_type          VARCHAR(30) NOT NULL CHECK (agent_type IN ('crypto','traditional')),
  is_active           BOOLEAN DEFAULT true,
  -- Crypto agent settings
  btc_buy_trigger_pct  NUMERIC(5,2) DEFAULT 5.00,
  max_btc_allocation   NUMERIC(5,2) DEFAULT 70.00,
  rebalance_frequency  VARCHAR(20) DEFAULT 'weekly',
  target_allocations   JSONB,              -- {"BTC": 60, "ETH": 25, "SOL": 15}
  -- Traditional market settings
  sp500_alert_pct      NUMERIC(5,2) DEFAULT 2.00,
  pre_market_alert_time TIME DEFAULT '07:00:00',
  watchlist            TEXT[],             -- ["AAPL", "TSLA", "GOOGL"]
  created_at           TIMESTAMPTZ DEFAULT NOW(),
  updated_at           TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(user_id, agent_type)
);

-- ─── AGENT ACTION LOG ────────────────────────────────────
CREATE TABLE agent_actions (
  id           UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id      UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  agent_type   VARCHAR(30) NOT NULL,
  action_type  VARCHAR(50) NOT NULL,        -- "rebalance", "alert", "buy_signal"
  symbol       VARCHAR(20),
  description  TEXT NOT NULL,
  data         JSONB,
  status       VARCHAR(20) DEFAULT 'executed' CHECK (status IN ('executed','pending','failed','watched')),
  executed_at  TIMESTAMPTZ DEFAULT NOW()
);

-- ─── NOTIFICATIONS ───────────────────────────────────────
CREATE TABLE notifications (
  id          UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type        VARCHAR(30) NOT NULL CHECK (type IN ('urgent','good','info','ai','warning')),
  title       VARCHAR(255) NOT NULL,
  body        TEXT NOT NULL,
  action_url  VARCHAR(255),
  icon        VARCHAR(50),
  is_read     BOOLEAN DEFAULT false,
  is_dismissed BOOLEAN DEFAULT false,
  sent_at     TIMESTAMPTZ DEFAULT NOW(),
  read_at     TIMESTAMPTZ
);

CREATE INDEX idx_notifications_user_unread ON notifications(user_id, is_read, sent_at DESC);

-- ─── AI INSIGHTS LOG ─────────────────────────────────────
CREATE TABLE ai_insights (
  id          UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  insight_type VARCHAR(30),   -- "daily_summary", "spending_alert", "tax_tip"
  content     TEXT NOT NULL,
  context     JSONB,          -- the financial data used to generate
  model       VARCHAR(50),
  tokens_used INTEGER,
  created_at  TIMESTAMPTZ DEFAULT NOW()
);

-- ─── INDEXES FOR PERFORMANCE ─────────────────────────────
CREATE INDEX idx_users_email ON users(email);
CREATE INDEX idx_accounts_user ON accounts(user_id);
CREATE INDEX idx_transactions_user_date ON transactions(user_id, date DESC);
CREATE INDEX idx_transactions_account ON transactions(account_id, date DESC);
CREATE INDEX idx_transactions_category ON transactions(user_id, category);
CREATE INDEX idx_transactions_pending ON transactions(user_id, is_reviewed) WHERE is_reviewed = false;
CREATE INDEX idx_transactions_name_trgm ON transactions USING gin(clean_name gin_trgm_ops);
CREATE INDEX idx_merchants_patterns ON merchants USING gin(patterns);
CREATE INDEX idx_crypto_holdings_user ON crypto_holdings(user_id);
CREATE INDEX idx_credit_scores_user ON credit_scores(user_id, recorded_at DESC);
CREATE INDEX idx_notifications_user ON notifications(user_id, sent_at DESC);

-- ─── UPDATED_AT TRIGGER ──────────────────────────────────
CREATE OR REPLACE FUNCTION update_updated_at()
RETURNS TRIGGER AS $$
BEGIN NEW.updated_at = NOW(); RETURN NEW; END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_users_updated BEFORE UPDATE ON users
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();
CREATE TRIGGER trg_accounts_updated BEFORE UPDATE ON accounts
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();
CREATE TRIGGER trg_transactions_updated BEFORE UPDATE ON transactions
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();
CREATE TRIGGER trg_budget_categories_updated BEFORE UPDATE ON budget_categories
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();
CREATE TRIGGER trg_agent_configs_updated BEFORE UPDATE ON agent_configs
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();
