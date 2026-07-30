'use strict';

/**
 * Cross-broker symbol translation.
 *
 * The whole point of the copier is that ONE order reaches accounts sitting on
 * different platforms — and every platform spells the same contract
 * differently:
 *
 *   canonical   Tradovate   CQG              ProjectX
 *   MNQU6       MNQU6       F.US.MNQU26      CON.F.US.MNQ.U26
 *   ESU6        ESU6        F.US.EPU26       CON.F.US.EP.U26
 *
 * You type the canonical CME/CBOT/NYMEX/COMEX symbol (what you'd see on a
 * broker DOM); this module turns it into whatever each adapter needs.
 *
 * Roots that aren't in the table below fall through unchanged, and every
 * mapping is overridable from the Symbols tab (persisted in data/config.json),
 * so an unusual product never blocks you.
 */

const MONTH_CODES = 'FGHJKMNQUVXZ';

/**
 * Canonical root -> broker-native root.
 *
 * `cqg` holds the CQG "commodity name" portion; the adapter wraps it as
 * `F.US.<root><month><yy>`. Blank/missing means "same as canonical".
 */
const DEFAULT_ROOT_MAP = {
  // CME equity index
  ES:  { cqg: 'EP' },
  MES: { cqg: 'MES' },
  NQ:  { cqg: 'ENQ' },
  MNQ: { cqg: 'MNQ' },
  RTY: { cqg: 'RTY' },
  M2K: { cqg: 'M2K' },
  YM:  { cqg: 'YM' },
  MYM: { cqg: 'MYM' },
  // NYMEX energy
  CL:  { cqg: 'CLE' },
  MCL: { cqg: 'MCLE' },
  NG:  { cqg: 'NGE' },
  RB:  { cqg: 'RBE' },
  HO:  { cqg: 'HOE' },
  // COMEX metals
  GC:  { cqg: 'GCE' },
  MGC: { cqg: 'MGC' },
  SI:  { cqg: 'SIE' },
  SIL: { cqg: 'SIL' },
  HG:  { cqg: 'CPE' },
};

/** Split "MNQU6" / "MNQU26" / "MNQ" into its parts. */
function parseSymbol(raw) {
  const symbol = String(raw || '').trim().toUpperCase();
  if (!symbol) throw new Error('Symbol is required');

  // root + month letter + 1-or-2 digit year, e.g. MNQU6 / MNQU26
  const m = /^([A-Z0-9]{1,5}?)([FGHJKMNQUVXZ])(\d{1,2})$/.exec(symbol);
  if (!m) {
    // A bare root (MNQ, M2K, 6E) is fine; anything else is a typo or a bad
    // alert payload, and it's far better to stop it here than to let it reach
    // every account and collect a rejection from each one.
    if (!/^[A-Z0-9]{1,6}$/.test(symbol)) {
      throw new Error(`'${raw}' is not a valid contract symbol (expected e.g. MNQ or MNQU6)`);
    }
    return { raw: symbol, root: symbol, month: null, year: null };
  }

  const [, root, month, digits] = m;
  const year = digits.length === 2
    ? 2000 + Number(digits)
    : nearestYearForDigit(Number(digits));
  return { raw: symbol, root, month, year };
}

/**
 * A 1-digit year is ambiguous ("6" = 2016? 2026? 2036?). Futures listings run
 * a few years out at most, so resolve to the closest year ending in that digit
 * that isn't already in the past.
 */
function nearestYearForDigit(digit, now = new Date()) {
  const currentYear = now.getUTCFullYear();
  const base = Math.floor(currentYear / 10) * 10 + digit;
  return base < currentYear ? base + 10 : base;
}

function yy(year) { return String(year % 100).padStart(2, '0'); }
function y1(year) { return String(year % 10); }

function rootFor(broker, canonicalRoot, overrides) {
  const custom = overrides?.[canonicalRoot]?.[broker];
  if (custom) return String(custom).toUpperCase();
  const preset = DEFAULT_ROOT_MAP[canonicalRoot]?.[broker];
  return (preset || canonicalRoot).toUpperCase();
}

/**
 * Render a canonical symbol in a broker's own notation.
 *
 * @param {string} broker  'tradovate' | 'cqg' | 'projectx' | 'rithmic' | 'sim'
 * @param {string} symbol  canonical symbol as typed by the user
 * @param {object} overrides  user root overrides: { MNQ: { cqg: 'MNQ' }, ... }
 * @returns {{native: string, root: string, month: ?string, year: ?number}}
 */
function toBrokerSymbol(broker, symbol, overrides = {}) {
  const parsed = parseSymbol(symbol);
  const root = rootFor(broker, parsed.root, overrides);
  const { month, year } = parsed;

  let native;
  switch (broker) {
    case 'cqg':
      // CQG contract symbols are exchange-qualified: F.US.EPU26
      native = month ? `F.US.${root}${month}${yy(year)}` : `F.US.${root}`;
      break;
    case 'projectx':
      // ProjectX resolves by search text; the adapter picks the contract whose
      // id matches this month/year, so pass the bare root through.
      native = root;
      break;
    case 'tradovate':
    case 'rithmic':
    case 'sim':
    default:
      native = month ? `${root}${month}${y1(year)}` : root;
      break;
  }

  return { native, root, month, year };
}

/** Broker-native root -> canonical root (inverse of rootFor). */
function canonicalRootFor(broker, nativeRoot, overrides = {}) {
  const upper = String(nativeRoot).toUpperCase();
  for (const [canonical, map] of Object.entries(overrides)) {
    if (map?.[broker] && String(map[broker]).toUpperCase() === upper) return canonical;
  }
  for (const [canonical, map] of Object.entries(DEFAULT_ROOT_MAP)) {
    if (map?.[broker] && map[broker].toUpperCase() === upper) {
      // A user override for this canonical root wins over the preset.
      if (overrides[canonical]?.[broker]) continue;
      return canonical;
    }
  }
  return upper;
}

/**
 * Turn a broker's own symbol back into the canonical form.
 *
 * Needed for leader mirroring: a fill arrives spelled the leader's way
 * (`F.US.EPU26`) and has to be re-spelled for every follower's platform.
 *
 * @returns {string} canonical symbol, e.g. ESU6
 */
function fromBrokerSymbol(broker, native, overrides = {}) {
  let symbol = String(native || '').trim().toUpperCase();
  if (!symbol) return symbol;

  if (broker === 'cqg') {
    // F.US.EPU26 / F.US.EP -> EPU26 / EP
    const parts = symbol.split('.');
    symbol = parts[parts.length - 1];
  }

  const m = /^([A-Z0-9]{1,5}?)([FGHJKMNQUVXZ])(\d{1,2})$/.exec(symbol);
  if (!m) return canonicalRootFor(broker, symbol, overrides);

  const [, nativeRoot, month, digits] = m;
  const root = canonicalRootFor(broker, nativeRoot, overrides);
  const year = digits.length === 2 ? 2000 + Number(digits) : nearestYearForDigit(Number(digits));
  return `${root}${month}${y1(year)}`;
}

module.exports = {
  MONTH_CODES,
  DEFAULT_ROOT_MAP,
  parseSymbol,
  toBrokerSymbol,
  fromBrokerSymbol,
  canonicalRootFor,
  nearestYearForDigit,
};
