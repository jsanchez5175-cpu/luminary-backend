-- ═══════════════════════════════════════════════════════════
-- LUMINARY SCHEMA ADDITIONS — 12 MONARCH-KILLING FEATURES
-- Run AFTER schema.sql
-- ═══════════════════════════════════════════════════════════

-- ─── COUPLES ─────────────────────────────────────────────
ALTER TABLE users ADD COLUMN IF NOT EXISTS partner_id UUID REFERENCES users(id);
ALTER TABLE users ADD COLUMN IF NOT EXISTS money_personality VARCHAR(20);
ALTER TABLE users ADD COLUMN IF NOT EXISTS secondary_personality VARCHAR(20);
ALTER TABLE users ADD COLUMN IF NOT EXISTS personality_scores JSONB;
ALTER TABLE users ADD COLUMN IF NOT EXISTS personality_set_at TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS home_currency VARCHAR(10) DEFAULT 'USD';
ALTER TABLE users ADD COLUMN IF NOT EXISTS home_country VARCHAR(5) DEFAULT 'US';
ALTER TABLE users ADD COLUMN IF NOT EXISTS expat_mode BOOLEAN DEFAULT false;

CREATE TABLE IF NOT EXISTS couples (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  partner_a_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  partner_b_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(partner_a_id, partner_b_id)
);

CREATE TABLE IF NOT EXISTS couple_invites (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  inviter_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE UNIQUE,
  code VARCHAR(12) UNIQUE NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  used BOOLEAN DEFAULT false,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

ALTER TABLE transactions
  ADD COLUMN IF NOT EXISTS split_type VARCHAR(20),
  ADD COLUMN IF NOT EXISTS my_share NUMERIC(12,2),
  ADD COLUMN IF NOT EXISTS partner_share NUMERIC(12,2);

-- ─── BILL NEGOTIATIONS ───────────────────────────────────
CREATE TABLE IF NOT EXISTS bill_negotiations (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  bill_name VARCHAR(255) NOT NULL,
  provider VARCHAR(255),
  monthly_amount NUMERIC(12,2),
  original_amount NUMERIC(12,2),
  new_amount NUMERIC(12,2),
  annual_savings NUMERIC(12,2) DEFAULT 0,
  commission_amount NUMERIC(12,2) DEFAULT 0,
  script_generated TEXT,
  status VARCHAR(30) DEFAULT 'script_generated',
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- ─── PROPERTIES ──────────────────────────────────────────
CREATE TABLE IF NOT EXISTS properties (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  address VARCHAR(500) NOT NULL,
  city VARCHAR(100), state VARCHAR(50), zip VARCHAR(20),
  property_type VARCHAR(30) DEFAULT 'single_family',
  purchase_price NUMERIC(15,2) NOT NULL,
  purchase_date DATE,
  current_value NUMERIC(15,2),
  mortgage_balance NUMERIC(15,2) DEFAULT 0,
  monthly_rent NUMERIC(12,2) DEFAULT 0,
  monthly_mortgage NUMERIC(12,2) DEFAULT 0,
  monthly_expenses NUMERIC(12,2) DEFAULT 0,
  square_feet INTEGER,
  bedrooms SMALLINT,
  bathrooms NUMERIC(3,1),
  last_estimate_at TIMESTAMPTZ,
  is_archived BOOLEAN DEFAULT false,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS property_transactions (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  property_id UUID NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type VARCHAR(50) NOT NULL,
  amount NUMERIC(12,2) NOT NULL,
  description TEXT,
  date DATE NOT NULL,
  receipt_url VARCHAR(500),
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- ─── GIG / 1099 ───────────────────────────────────────────
CREATE TABLE IF NOT EXISTS gig_deductions (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  description TEXT NOT NULL,
  amount NUMERIC(12,2) NOT NULL,
  category VARCHAR(50) NOT NULL,
  date DATE NOT NULL,
  mileage NUMERIC(10,2) DEFAULT 0,
  receipt_url VARCHAR(500),
  tax_year INTEGER NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- ─── HSA ──────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS hsa_accounts (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE UNIQUE,
  balance NUMERIC(12,2) DEFAULT 0,
  ytd_contributions NUMERIC(12,2) DEFAULT 0,
  coverage_type VARCHAR(20) DEFAULT 'individual',
  provider VARCHAR(100),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS hsa_expenses (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  description TEXT NOT NULL,
  amount NUMERIC(12,2) NOT NULL,
  date DATE NOT NULL,
  category VARCHAR(50),
  receipt_url VARCHAR(500),
  is_reimbursed BOOLEAN DEFAULT false,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- ─── EQUITY / STOCK OPTIONS ───────────────────────────────
CREATE TABLE IF NOT EXISTS equity_grants (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  company VARCHAR(255) NOT NULL,
  ticker VARCHAR(20),
  grant_type VARCHAR(20) NOT NULL CHECK (grant_type IN ('rsu','iso','nso','espp','phantom')),
  total_shares NUMERIC(15,4) NOT NULL,
  strike_price NUMERIC(15,4),
  current_price NUMERIC(15,4),
  grant_date DATE NOT NULL,
  vest_start_date DATE,
  vest_months INTEGER DEFAULT 48,
  cliff_months INTEGER DEFAULT 12,
  notes TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- ─── 529 EDUCATION ────────────────────────────────────────
CREATE TABLE IF NOT EXISTS education_accounts (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  beneficiary_name VARCHAR(255) NOT NULL,
  balance NUMERIC(12,2) DEFAULT 0,
  monthly_contribution NUMERIC(12,2) DEFAULT 0,
  college_start_date DATE,
  state VARCHAR(5),
  plan_name VARCHAR(255),
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- ─── PROACTIVE MOVES ──────────────────────────────────────
CREATE TABLE IF NOT EXISTS proactive_moves (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type VARCHAR(50) NOT NULL,
  headline VARCHAR(255) NOT NULL,
  detail TEXT,
  action TEXT,
  action_url VARCHAR(255),
  impact VARCHAR(255),
  urgency VARCHAR(10) DEFAULT 'medium',
  is_dismissed BOOLEAN DEFAULT false,
  is_acted_on BOOLEAN DEFAULT false,
  expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_proactive_moves_user ON proactive_moves(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_proactive_moves_active ON proactive_moves(user_id, is_dismissed, is_acted_on);

-- ─── WIDGET STORE (extended) ──────────────────────────────
-- Add new widget IDs to support all 12 features
-- Existing user_widget_config table handles this — just add new widget_id values

-- ─── INDEXES ─────────────────────────────────────────────
CREATE INDEX IF NOT EXISTS idx_properties_user ON properties(user_id);
CREATE INDEX IF NOT EXISTS idx_gig_deductions_user_year ON gig_deductions(user_id, tax_year);
CREATE INDEX IF NOT EXISTS idx_equity_grants_user ON equity_grants(user_id);
CREATE INDEX IF NOT EXISTS idx_education_accounts_user ON education_accounts(user_id);
CREATE INDEX IF NOT EXISTS idx_bill_negotiations_user ON bill_negotiations(user_id);
CREATE INDEX IF NOT EXISTS idx_hsa_expenses_user ON hsa_expenses(user_id);
CREATE INDEX IF NOT EXISTS idx_couples_partners ON couples(partner_a_id, partner_b_id);
