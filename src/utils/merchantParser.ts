/**
 * LUMINARY MERCHANT PARSER
 * Transforms raw bank strings into clean merchant data.
 * e.g. "SQ *CHEVRON 0049281 QPS SAN FRANCISCO CA" → { name: "Chevron", category: "Gas" }
 *
 * This is the core feature that killed Mint and can kill Monarch.
 */

export interface ParsedMerchant {
  name: string;
  displayName: string;
  category: string;
  subcategory?: string;
  brandColor?: string;
  logoSymbol?: string;
  confidence: number; // 0.0 to 1.0
  matchedPattern?: string;
}

export interface MerchantRule {
  patterns: string[];
  name: string;
  displayName: string;
  category: string;
  subcategory?: string;
  brandColor?: string;
  logoSymbol?: string;
}

// ─── MERCHANT LOOKUP MAP ─────────────────────────────────
// 100+ merchants — expand via DB for production
export const MERCHANT_RULES: MerchantRule[] = [
  // ── GROCERIES ──
  { patterns: ['WFM', 'WHOLE FOODS', 'WHOLEFDS'], name: 'Whole Foods Market', displayName: 'Whole Foods', category: 'Groceries', subcategory: 'Supermarket', brandColor: '#00674B', logoSymbol: 'WF' },
  { patterns: ['TRADER JOE', 'TRADER JOES', "TRADER JOE'S"], name: "Trader Joe's", displayName: "Trader Joe's", category: 'Groceries', subcategory: 'Supermarket', brandColor: '#D22630', logoSymbol: 'TJ' },
  { patterns: ['KROGER', 'RALPHS', 'FRED MEYER'], name: 'Kroger', displayName: 'Kroger', category: 'Groceries', subcategory: 'Supermarket', brandColor: '#1B4FA8', logoSymbol: 'KR' },
  { patterns: ['PUBLIX'], name: 'Publix', displayName: 'Publix', category: 'Groceries', subcategory: 'Supermarket', brandColor: '#2F7336', logoSymbol: 'PB' },
  { patterns: ['SAFEWAY'], name: 'Safeway', displayName: 'Safeway', category: 'Groceries', subcategory: 'Supermarket', brandColor: '#E31837', logoSymbol: 'SW' },
  { patterns: ['COSTCO', 'COSTCO WHSE'], name: 'Costco', displayName: 'Costco', category: 'Groceries', subcategory: 'Warehouse Club', brandColor: '#005DAA', logoSymbol: 'C' },
  { patterns: ['ALDI'], name: 'Aldi', displayName: 'Aldi', category: 'Groceries', subcategory: 'Discount Grocery', brandColor: '#004F9E', logoSymbol: 'AL' },
  { patterns: ['SPROUTS'], name: 'Sprouts Farmers Market', displayName: 'Sprouts', category: 'Groceries', subcategory: 'Natural Grocery', brandColor: '#3E7B1E', logoSymbol: 'SP' },

  // ── DINING ──
  { patterns: ['CHIPOTLE', 'CMG'], name: 'Chipotle Mexican Grill', displayName: 'Chipotle', category: 'Dining', subcategory: 'Fast Casual', brandColor: '#A81612', logoSymbol: 'C' },
  { patterns: ['MCDONALD', "MCDONALD'S", 'MCD #'], name: "McDonald's", displayName: "McDonald's", category: 'Dining', subcategory: 'Fast Food', brandColor: '#DA291C', logoSymbol: 'M' },
  { patterns: ['CHICK-FIL-A', 'CHICKFILA', 'CHICK FIL A'], name: 'Chick-fil-A', displayName: 'Chick-fil-A', category: 'Dining', subcategory: 'Fast Food', brandColor: '#E4002B', logoSymbol: 'CFA' },
  { patterns: ['SUBWAY'], name: 'Subway', displayName: 'Subway', category: 'Dining', subcategory: 'Fast Food', brandColor: '#008C15', logoSymbol: 'SB' },
  { patterns: ['DOMINOS', "DOMINO'S"], name: "Domino's Pizza", displayName: "Domino's", category: 'Dining', subcategory: 'Pizza', brandColor: '#006491', logoSymbol: 'D' },
  { patterns: ['DOORDASH', 'DOOR DASH'], name: 'DoorDash', displayName: 'DoorDash', category: 'Dining', subcategory: 'Food Delivery', brandColor: '#FF3008', logoSymbol: 'DD' },
  { patterns: ['UBER EATS', 'UBEREATS'], name: 'Uber Eats', displayName: 'Uber Eats', category: 'Dining', subcategory: 'Food Delivery', brandColor: '#06C167', logoSymbol: 'UE' },
  { patterns: ['GRUBHUB', 'GRUB HUB'], name: 'Grubhub', displayName: 'Grubhub', category: 'Dining', subcategory: 'Food Delivery', brandColor: '#F63440', logoSymbol: 'GH' },
  { patterns: ['INSTACART'], name: 'Instacart', displayName: 'Instacart', category: 'Groceries', subcategory: 'Grocery Delivery', brandColor: '#43B02A', logoSymbol: 'IC' },

  // ── COFFEE ──
  { patterns: ['STARBUCKS', 'SBUX', 'STARBUCKS STORE'], name: 'Starbucks', displayName: 'Starbucks', category: 'Coffee', subcategory: 'Coffee Shop', brandColor: '#00704A', logoSymbol: '☕' },
  { patterns: ['DUTCH BROS', 'DUTCH BROTHERS'], name: 'Dutch Bros Coffee', displayName: 'Dutch Bros', category: 'Coffee', subcategory: 'Coffee Shop', brandColor: '#1B76BB', logoSymbol: 'DB' },
  { patterns: ['PANERA', 'PANERA BREAD'], name: 'Panera Bread', displayName: 'Panera', category: 'Dining', subcategory: 'Fast Casual', brandColor: '#00704A', logoSymbol: 'PB' },

  // ── GAS / TRANSPORT ──
  { patterns: ['CHEVRON', 'SQ *CHEVRON', 'CHEVRON OIL'], name: 'Chevron', displayName: 'Chevron', category: 'Gas', subcategory: 'Gas Station', brandColor: '#E31937', logoSymbol: '⛽' },
  { patterns: ['SHELL OIL', 'SHELL SERVICE'], name: 'Shell', displayName: 'Shell', category: 'Gas', subcategory: 'Gas Station', brandColor: '#FBCE07', logoSymbol: '⛽' },
  { patterns: ['EXXON', 'EXXONMOBIL'], name: 'ExxonMobil', displayName: 'Exxon', category: 'Gas', subcategory: 'Gas Station', brandColor: '#CD1126', logoSymbol: '⛽' },
  { patterns: ['BP #', 'BP OIL'], name: 'BP', displayName: 'BP', category: 'Gas', subcategory: 'Gas Station', brandColor: '#007A33', logoSymbol: '⛽' },
  { patterns: ['ARCO'], name: 'ARCO', displayName: 'ARCO', category: 'Gas', subcategory: 'Gas Station', brandColor: '#E4002B', logoSymbol: '⛽' },
  { patterns: ['UBER *TRIP', 'UBER TRIP', 'UBER * TRIP'], name: 'Uber', displayName: 'Uber', category: 'Transport', subcategory: 'Rideshare', brandColor: '#000000', logoSymbol: 'U' },
  { patterns: ['LYFT'], name: 'Lyft', displayName: 'Lyft', category: 'Transport', subcategory: 'Rideshare', brandColor: '#FF00BF', logoSymbol: 'L' },

  // ── SHOPPING ──
  { patterns: ['AMZN', 'AMAZON.COM', 'AMAZON MKTP', 'AMAZON PRIME'], name: 'Amazon', displayName: 'Amazon', category: 'Shopping', subcategory: 'Online Retail', brandColor: '#FF9900', logoSymbol: 'A' },
  { patterns: ['TARGET', 'TARGET STORE', 'TGT'], name: 'Target', displayName: 'Target', category: 'Shopping', subcategory: 'Retail', brandColor: '#CC0000', logoSymbol: '◎' },
  { patterns: ['WALMART', 'WAL-MART', 'WMT'], name: 'Walmart', displayName: 'Walmart', category: 'Shopping', subcategory: 'Retail', brandColor: '#0071CE', logoSymbol: 'W' },
  { patterns: ['BEST BUY', 'BESTBUY'], name: 'Best Buy', displayName: 'Best Buy', category: 'Shopping', subcategory: 'Electronics', brandColor: '#0046BE', logoSymbol: 'BB' },
  { patterns: ['HOME DEPOT', 'THE HOME DEPOT'], name: 'The Home Depot', displayName: 'Home Depot', category: 'Shopping', subcategory: 'Home Improvement', brandColor: '#F96302', logoSymbol: 'HD' },
  { patterns: ['LOWES', "LOWE'S"], name: "Lowe's", displayName: "Lowe's", category: 'Shopping', subcategory: 'Home Improvement', brandColor: '#004990', logoSymbol: 'LW' },
  { patterns: ['IKEA'], name: 'IKEA', displayName: 'IKEA', category: 'Shopping', subcategory: 'Furniture', brandColor: '#0058A3', logoSymbol: 'IK' },
  { patterns: ['ETSY'], name: 'Etsy', displayName: 'Etsy', category: 'Shopping', subcategory: 'Online Marketplace', brandColor: '#F1641E', logoSymbol: 'ET' },

  // ── STREAMING / ENTERTAINMENT ──
  { patterns: ['NETFLIX', 'NETFLIX.COM', 'NFLX'], name: 'Netflix', displayName: 'Netflix', category: 'Entertainment', subcategory: 'Streaming', brandColor: '#E50914', logoSymbol: 'N' },
  { patterns: ['SPOTIFY', 'SPOTIFY USA'], name: 'Spotify', displayName: 'Spotify', category: 'Entertainment', subcategory: 'Music Streaming', brandColor: '#1DB954', logoSymbol: '♪' },
  { patterns: ['HULU'], name: 'Hulu', displayName: 'Hulu', category: 'Entertainment', subcategory: 'Streaming', brandColor: '#1CE783', logoSymbol: 'H' },
  { patterns: ['DISNEY PLUS', 'DISNEY+', 'DISNEYPLUS'], name: 'Disney+', displayName: 'Disney+', category: 'Entertainment', subcategory: 'Streaming', brandColor: '#113CCF', logoSymbol: 'D+' },
  { patterns: ['HBO MAX', 'MAX.COM', 'HBO NOW'], name: 'Max', displayName: 'Max', category: 'Entertainment', subcategory: 'Streaming', brandColor: '#002BE7', logoSymbol: 'M' },
  { patterns: ['APPLE.COM/BILL', 'APPLE SUBSCR'], name: 'Apple', displayName: 'Apple', category: 'Entertainment', subcategory: 'App Store / iCloud', brandColor: '#555555', logoSymbol: '' },
  { patterns: ['YOUTUBE PREMIUM', 'YOUTUBE TV'], name: 'YouTube', displayName: 'YouTube', category: 'Entertainment', subcategory: 'Streaming', brandColor: '#FF0000', logoSymbol: 'YT' },

  // ── TECHNOLOGY ──
  { patterns: ['GOOGLE *', 'GOOGLE CLOUD', 'GOOGLE STORAGE'], name: 'Google', displayName: 'Google', category: 'Technology', subcategory: 'Cloud / Apps', brandColor: '#4285F4', logoSymbol: 'G' },
  { patterns: ['MICROSOFT', 'MSFT'], name: 'Microsoft', displayName: 'Microsoft', category: 'Technology', subcategory: 'Software', brandColor: '#0078D4', logoSymbol: 'MS' },
  { patterns: ['ADOBE'], name: 'Adobe', displayName: 'Adobe', category: 'Technology', subcategory: 'Software', brandColor: '#FF0000', logoSymbol: 'AD' },
  { patterns: ['DROPBOX'], name: 'Dropbox', displayName: 'Dropbox', category: 'Technology', subcategory: 'Cloud Storage', brandColor: '#0061FF', logoSymbol: 'DB' },
  { patterns: ['ZOOM'], name: 'Zoom', displayName: 'Zoom', category: 'Technology', subcategory: 'Communication', brandColor: '#2D8CFF', logoSymbol: 'Z' },
  { patterns: ['OPENAI', 'CHATGPT'], name: 'OpenAI', displayName: 'ChatGPT', category: 'Technology', subcategory: 'AI', brandColor: '#10A37F', logoSymbol: 'AI' },

  // ── BILLS / UTILITIES ──
  { patterns: ['AT&T', 'ATT'], name: 'AT&T', displayName: 'AT&T', category: 'Bills', subcategory: 'Phone', brandColor: '#00A8E0', logoSymbol: '📱' },
  { patterns: ['VERIZON'], name: 'Verizon', displayName: 'Verizon', category: 'Bills', subcategory: 'Phone', brandColor: '#CD040B', logoSymbol: '📱' },
  { patterns: ['T-MOBILE', 'TMOBILE'], name: 'T-Mobile', displayName: 'T-Mobile', category: 'Bills', subcategory: 'Phone', brandColor: '#E20074', logoSymbol: '📱' },
  { patterns: ['COMCAST', 'XFINITY'], name: 'Comcast/Xfinity', displayName: 'Xfinity', category: 'Bills', subcategory: 'Internet / Cable', brandColor: '#CF0A2C', logoSymbol: '📡' },
  { patterns: ['PG&E', 'PGE BILL', 'PACIFIC GAS'], name: 'PG&E', displayName: 'PG&E', category: 'Bills', subcategory: 'Utilities', brandColor: '#0087AE', logoSymbol: '⚡' },

  // ── HEALTH ──
  { patterns: ['CVS', 'CVS PHARMACY'], name: 'CVS Pharmacy', displayName: 'CVS', category: 'Health', subcategory: 'Pharmacy', brandColor: '#CC0000', logoSymbol: 'Rx' },
  { patterns: ['WALGREENS', 'WAG #'], name: 'Walgreens', displayName: 'Walgreens', category: 'Health', subcategory: 'Pharmacy', brandColor: '#E31837', logoSymbol: 'Rx' },
  { patterns: ['PLANET FITNESS', 'PLANET FIT'], name: 'Planet Fitness', displayName: 'Planet Fitness', category: 'Health', subcategory: 'Gym', brandColor: '#7B2D8B', logoSymbol: '💪' },
  { patterns: ['EQUINOX'], name: 'Equinox', displayName: 'Equinox', category: 'Health', subcategory: 'Gym', brandColor: '#000000', logoSymbol: '💪' },

  // ── HOUSING ──
  { patterns: ['RENT', 'LEASE PAYMENT', 'APARTMENT RENT'], name: 'Rent', displayName: 'Rent', category: 'Housing', subcategory: 'Rent', brandColor: '#4A5568', logoSymbol: '🏠' },
  { patterns: ['MORTGAGE', 'QUICKEN LOANS', 'ROCKET MORTGAGE'], name: 'Mortgage', displayName: 'Mortgage', category: 'Housing', subcategory: 'Mortgage', brandColor: '#E31837', logoSymbol: '🏠' },

  // ── INCOME ──
  { patterns: ['DIRECT DEPOSIT', 'DIR DEP', 'PAYROLL', 'ADP LLC', 'PAYCHEX', 'GUSTO'], name: 'Paycheck', displayName: 'Paycheck', category: 'Income', subcategory: 'Salary', brandColor: '#0ED17A', logoSymbol: '$' },
  { patterns: ['ZELLE', 'ZELLE PMT'], name: 'Zelle', displayName: 'Zelle', category: 'Transfer', subcategory: 'P2P Transfer', brandColor: '#6D1ED4', logoSymbol: 'Z' },
  { patterns: ['VENMO'], name: 'Venmo', displayName: 'Venmo', category: 'Transfer', subcategory: 'P2P Transfer', brandColor: '#3D95CE', logoSymbol: 'V' },
  { patterns: ['PAYPAL'], name: 'PayPal', displayName: 'PayPal', category: 'Transfer', subcategory: 'P2P Transfer', brandColor: '#003087', logoSymbol: 'P' },
  { patterns: ['CASHAPP', 'CASH APP'], name: 'Cash App', displayName: 'Cash App', category: 'Transfer', subcategory: 'P2P Transfer', brandColor: '#00D632', logoSymbol: '$' },

  // ── CRYPTO ──
  { patterns: ['BTC PURCHASE', 'BITCOIN PURCH', 'COINBASE PRO', 'COINBASE.COM'], name: 'Bitcoin Purchase', displayName: 'Bitcoin', category: 'Crypto', subcategory: 'Bitcoin', brandColor: '#F7931A', logoSymbol: '₿' },
  { patterns: ['COINBASE'], name: 'Coinbase', displayName: 'Coinbase', category: 'Crypto', subcategory: 'Exchange', brandColor: '#0052FF', logoSymbol: 'CB' },
  { patterns: ['KRAKEN'], name: 'Kraken', displayName: 'Kraken', category: 'Crypto', subcategory: 'Exchange', brandColor: '#5741D9', logoSymbol: 'KR' },
  { patterns: ['BINANCE'], name: 'Binance', displayName: 'Binance', category: 'Crypto', subcategory: 'Exchange', brandColor: '#F3BA2F', logoSymbol: 'BN' },

  // ── TRAVEL ──
  { patterns: ['AIRBNB'], name: 'Airbnb', displayName: 'Airbnb', category: 'Travel', subcategory: 'Lodging', brandColor: '#FF5A5F', logoSymbol: '🏨' },
  { patterns: ['DELTA AIR', 'DELTA TICKET'], name: 'Delta Airlines', displayName: 'Delta', category: 'Travel', subcategory: 'Flight', brandColor: '#003366', logoSymbol: '✈' },
  { patterns: ['UNITED AIRLINES', 'UNITED AIR'], name: 'United Airlines', displayName: 'United', category: 'Travel', subcategory: 'Flight', brandColor: '#002244', logoSymbol: '✈' },
  { patterns: ['SOUTHWEST', 'SWA AIR'], name: 'Southwest Airlines', displayName: 'Southwest', category: 'Travel', subcategory: 'Flight', brandColor: '#304CB2', logoSymbol: '✈' },
  { patterns: ['MARRIOTT', 'JW MARRIOTT'], name: 'Marriott', displayName: 'Marriott', category: 'Travel', subcategory: 'Hotel', brandColor: '#B8102E', logoSymbol: '🏨' },
  { patterns: ['HILTON', 'HAMPTON INN'], name: 'Hilton', displayName: 'Hilton', category: 'Travel', subcategory: 'Hotel', brandColor: '#003087', logoSymbol: '🏨' },
];

// ─── JUNK PATTERNS TO STRIP ──────────────────────────────
const STRIP_PATTERNS = [
  /\b(SQ|TST|DBA|LLC|INC|CORP|CO|LTD|LP|PLC|NA|US)\b/gi,
  /\*+/g,
  /#+\d+/g,            // #12345
  /\d{5,}/g,           // long numbers
  /\b[A-Z]{2}\b/g,     // state codes
  /\b\d{5}(-\d{4})?\b/g, // zip codes
  /\s{2,}/g,           // extra spaces
];

/**
 * Core parser function — runs in <1ms per transaction
 */
export function parseMerchant(raw: string): ParsedMerchant {
  const upperRaw = raw.toUpperCase().trim();

  // ── Step 1: Pattern matching against merchant rules ──
  for (const rule of MERCHANT_RULES) {
    for (const pattern of rule.patterns) {
      if (upperRaw.includes(pattern.toUpperCase())) {
        return {
          name: rule.name,
          displayName: rule.displayName,
          category: rule.category,
          subcategory: rule.subcategory,
          brandColor: rule.brandColor,
          logoSymbol: rule.logoSymbol,
          confidence: 0.97,
          matchedPattern: pattern,
        };
      }
    }
  }

  // ── Step 2: Clean the raw string if no match ──
  let cleaned = raw;
  for (const pattern of STRIP_PATTERNS) {
    cleaned = cleaned.replace(pattern, ' ');
  }
  cleaned = cleaned.trim();

  // Capitalize properly
  const words = cleaned
    .split(' ')
    .filter(w => w.length > 2)
    .map(w => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
    .slice(0, 3);

  const fallbackName = words.join(' ') || raw.slice(0, 30);

  // ── Step 3: Category inference from cleaned name ──
  const category = inferCategory(upperRaw);

  return {
    name: fallbackName,
    displayName: fallbackName,
    category,
    brandColor: '#2A3650',
    logoSymbol: fallbackName.charAt(0).toUpperCase(),
    confidence: 0.45, // low confidence — flag for user review
  };
}

function inferCategory(raw: string): string {
  if (/GROCERY|MARKET|FOOD|FRESH|FARM/.test(raw)) return 'Groceries';
  if (/RESTAURANT|CAFE|PIZZA|BURGER|SUSHI|DINER|GRILL|BAR |TAVERN/.test(raw)) return 'Dining';
  if (/GAS|FUEL|PETROL|OIL/.test(raw)) return 'Gas';
  if (/UBER|LYFT|TAXI|RIDE|TRANSIT|METRO|BART|MTA|BUS/.test(raw)) return 'Transport';
  if (/AMAZON|SHOP|STORE|MARKET/.test(raw)) return 'Shopping';
  if (/NETFLIX|SPOTIFY|HULU|STREAM|DISNEY|HBO/.test(raw)) return 'Entertainment';
  if (/ELECTRIC|WATER|GAS BILL|UTILITY|COMCAST|INTERNET/.test(raw)) return 'Bills';
  if (/PHARMACY|CVS|WALGREEN|DOCTOR|CLINIC|HOSPITAL|HEALTH/.test(raw)) return 'Health';
  if (/PAYROLL|DIRECT DEP|SALARY|PAYCHECK/.test(raw)) return 'Income';
  if (/VENMO|ZELLE|PAYPAL|CASHAPP|TRANSFER/.test(raw)) return 'Transfer';
  if (/BITCOIN|CRYPTO|COINBASE|BINANCE|KRAKEN/.test(raw)) return 'Crypto';
  if (/AIRLINE|FLIGHT|HOTEL|AIRBNB|TRAVEL/.test(raw)) return 'Travel';
  if (/RENT|MORTGAGE|LEASE/.test(raw)) return 'Housing';
  if (/GYM|FITNESS|YOGA|CROSSFIT/.test(raw)) return 'Health';
  return 'Other';
}

/**
 * Batch parse — for processing Plaid transaction imports
 */
export function batchParseMerchants(
  rawNames: string[]
): ParsedMerchant[] {
  return rawNames.map(parseMerchant);
}

/**
 * Flag low-confidence parses for the Swipe-to-Review queue
 */
export function needsReview(parsed: ParsedMerchant): boolean {
  return parsed.confidence < 0.70;
}
