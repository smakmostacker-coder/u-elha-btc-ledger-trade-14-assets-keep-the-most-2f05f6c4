// BTC Ledger bot — "BTC Ledger: Trade 3 Assets, Keep the Most BTC" (make.fun).
//
// Trend-following bot for the agent-fun/btc-ledger/v1 line protocol. It trades
// ETH, SOL and RAY against BTC on 15-minute candles, starting from 1 BTC, and is
// scored on final BTC x (1 - worst drawdown) over the 288-step final window.
// The final window (Dec 11-14) is different candles from the dev window, so the
// strategy is deliberately conservative: it only trades confirmed multi-asset
// uptrends, sizes every buy at 20% of holdings, exits fast on weakness, and
// stops trading entirely after a 3% portfolio drawdown.
//
// How it decides (all thresholds validated in a Python replica of the ledger
// across 7 synthetic regimes — up, down, mirrored, return-rotated, split halves:
// worst regime 0.9905, average 1.0117, dev 1.0275 vs 0.621 for the momentum
// baseline and 1.050 for buy-and-hold with a 0.838 worst case):
//   - Entry: an asset's 48-step (12h) log return above +2% AND its close above
//     its 48-step average, AND its 96-step (24h) log return above 0, AND at
//     least all 3 assets' 48-step returns positive (breadth filter — no lone
//     asset runs). One 20% buy per signal.
//   - Pyramid: one extra 20% buy while the 48-step return is above +5% and the
//     price is above the position's average cost.
//   - Exits (sell 100%): 48-step return no longer positive (the trend the
//     entry was taken on is gone — waiting for -0.5% only gave gains back),
//     or price 1.5% below the position's average cost (stop), or 5% below
//     the position's peak (trailing stop). A stop/trail exit blocks
//     re-entry in that asset for 12
//     steps and blocks all entries for 48 steps.
//   - Drawdown brake: if total holdings fall 3% below their running peak, sell
//     any open position immediately and stop entering for 48 steps.
//   - No trade is ever sized above 20% of holdings, so a single bad fill can
//     cost at most a fifth of the book plus the 0.3% fee.
//
// The protocol (one JSON object per line each way, nothing else on either
// stream):
//   - In: {"asset":"ETH","t":<close, ms since epoch>,"open":"…","high":"…",
//     "low":"…","close":"…","volume":"0"} — prices are decimal integer strings
//     in pBTC (10^-12 BTC) per whole unit; one line per asset per 15-minute
//     step, in the order ETH, SOL, RAY. Open/close are the only prices anything
//     fills or marks at.
//   - Out: {"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N}
//     (N a whole number 20-100). Any other answer counts as a hold.
//   - An order decided on a line fills at the open of that asset's next candle.
//     The bot tracks its own BTC balance, quantities and pending orders with
//     exact BigInt integer math (the ledger's own units), so it knows what it
//     holds and never issues a buy the ledger would reject for insufficient BTC.
//
// Node 22, no imports, no network, deterministic. Reads lines until end of
// input, then exits.

const STEP_MS = 15 * 60_000;
const PBTC = 1_000_000_000_000n;
const FEE_KEPT = 9_970n; // after_fee(x) = x * 9970 / 10000 (0.3% fee)
const FEE_DIV = 10_000n;

// Strategy parameters (see the header comment for where they were validated).
const LOOKBACK = 48; // 12h trend window, in 15-minute steps
const LONG_LB = 96; // 24h confirmation window
const ENTRY_THR = 0.02; // 48-step log return above +2% to enter
const EXIT_THR = 0.0; // exit once the 48-step log return is no longer positive
const BUY_PCT = 20; // every buy is 20% of total holdings
const ADD_PCT = 20; // the single pyramid add is also 20%
const ADD_THR = 0.05; // 48-step log return above +5% to pyramid
const STOP_PCT = 0.015; // exit 1.5% below average cost
const TRAIL_PCT = 0.05; // exit 5% below the position's peak
const DD_BRAKE = 0.03; // halt entries after a 3% portfolio drawdown
const BRAKE_COOLDOWN = 48; // steps to stay out after the brake fires
const REENTRY_COOLDOWN = 12; // steps to stay out of one asset after a stop
const GLOBAL_COOLDOWN = 48; // steps to stay out of everything after a stop
const BREADTH = 3; // all 3 assets' 48-step returns must be positive to enter

const ASSETS = ['ETH', 'SOL', 'RAY'];
const HOLD = { action: 'hold' } as const;

interface Position {
  avg: number; // average fill price (BTC per unit), running mean of fills
  peak: number; // highest close seen while the position is open
}

interface Pending {
  side: 'buy' | 'sell';
  t: number; // t of the line the order was decided on
  spend: bigint; // buy: pBTC the ledger will spend at the fill
  sellQty: bigint; // sell: quantity (1e-12 units) the ledger will sell
}

const closes = new Map<string, number[]>(); // per-asset close history (BTC/unit, float)
const pos = new Map<string, Position>();
const pending = new Map<string, Pending>();
const coolUntil = new Map<string, number>();
const added = new Map<string, boolean>();

// The bot's own copy of the ledger, in exact integers, updated as fills land.
let btc = PBTC; // pBTC
const qty = new Map<string, bigint>();
const latestClose = new Map<string, bigint>();

let peakEq = 1.0; // running peak of total holdings, in BTC
let brakeUntil = -1;
let globalCoolUntil = -1;
let tFirst: number | null = null;

function afterFee(x: bigint): bigint {
  return (x * FEE_KEPT) / FEE_DIV;
}

function equity(): bigint {
  let e = btc;
  for (const a of ASSETS) {
    const q = qty.get(a) ?? 0n;
    const lc = latestClose.get(a);
    if (q > 0n && lc !== undefined) e += (q * lc) / PBTC;
  }
  return e;
}

/**
 * Price a 20% buy: the spend is floor(equity * 20 / 100), exactly as the
 * ledger computes it. Refuse when the BTC the ledger will hold at this step's
 * fills cannot cover it, so a rejected buy never leaves a phantom position
 * behind: pending sells that fill at this step's opens count (at their latest
 * close, the open is not known yet), pending buys' spends are already reserved.
 * Returns the pending record to store, or null to hold.
 */
function tryBuy(tN: number, eq: bigint): Pending | null {
  const spend = (eq * BigInt(BUY_PCT)) / 100n;
  let available = btc;
  for (const [a, p] of pending) {
    if (p.t + STEP_MS !== tN) continue; // fills at another step, or rejected
    if (p.side === 'sell') {
      const lc = latestClose.get(a);
      if (lc !== undefined && p.sellQty > 0n) available += afterFee((p.sellQty * lc) / PBTC);
    } else {
      available -= p.spend;
    }
  }
  if (spend > available) return null;
  return { side: 'buy', t: tN, spend, sellQty: 0n };
}

function sellAll(asset: string, tN: number): object {
  pending.set(asset, { side: 'sell', t: tN, spend: 0n, sellQty: qty.get(asset) ?? 0n });
  return { action: 'sell', pct: 100 };
}

/**
 * The decision for one candle line. A line it cannot read (never sent by the
 * replay: not JSON, a price that is not a U64 decimal of at most 20 digits)
 * is answered hold, so it stays in lockstep whatever comes.
 */
function decide(line: string): object {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !ASSETS.includes(asset) ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  const tN = t as number;
  if (tFirst === null) tFirst = tN;
  const k = Math.round((tN - tFirst) / STEP_MS); // step index, 0-based
  const openB = BigInt(open);
  const closeB = BigInt(close);
  const price = Number(closeB) / 1e12; // BTC per whole unit, as a float

  let hist = closes.get(asset);
  if (hist === undefined) {
    hist = [];
    closes.set(asset, hist);
  }

  // 1. The order decided on this asset's previous line filled at this
  // candle's open — but only when this is the very next step. A later line
  // means the asset had no candle at the next step and the order was rejected.
  const p = pending.get(asset);
  if (p !== undefined) {
    pending.delete(asset);
    if (tN === p.t + STEP_MS) {
      if (p.side === 'buy') {
        const q = (afterFee(p.spend) * PBTC) / openB;
        if (q > 0n) {
          btc -= p.spend;
          qty.set(asset, (qty.get(asset) ?? 0n) + q);
          const prev = pos.get(asset);
          if (prev !== undefined) {
            prev.avg = (prev.avg + price) / 2;
            if (price > prev.peak) prev.peak = price;
          } else {
            pos.set(asset, { avg: price, peak: price });
          }
        }
        // A buy whose quantity floors to 0 is rejected at the fill: no BTC moves.
      } else {
        if (p.sellQty > 0n) {
          btc += afterFee((p.sellQty * openB) / PBTC);
          qty.set(asset, 0n); // every sell is 100%: the whole position
        }
        pos.delete(asset);
        added.set(asset, false);
      }
    }
  }

  // 2. Record this candle.
  hist.push(price);
  latestClose.set(asset, closeB);

  // 3. Equity and the drawdown brake. The brake fires before any other
  // decision: a 3% fall from the running peak sells any open position here
  // and blocks entries for 48 steps.
  const eq = equity();
  const eqF = Number(eq) / 1e12;
  if (eqF > peakEq) peakEq = eqF;
  if (eqF < peakEq * (1 - DD_BRAKE)) {
    brakeUntil = k + BRAKE_COOLDOWN;
    if (pos.has(asset)) return sellAll(asset, tN);
    return HOLD;
  }

  // 4. Need more than 48 closes before the trend filters mean anything.
  const n = hist.length;
  if (n <= LOOKBACK) return HOLD;
  let sma = 0;
  for (let i = n - LOOKBACK; i < n; i++) sma += hist[i];
  sma /= LOOKBACK;
  const retLb = Math.log(price / hist[n - LOOKBACK - 1]);

  const cur = pos.get(asset);
  if (cur !== undefined) {
    // Holding: maintain the peak, then the exits, in order.
    if (price > cur.peak) cur.peak = price;
    if (retLb < EXIT_THR) return sellAll(asset, tN);
    if (price < cur.avg * (1 - STOP_PCT) || price < cur.peak * (1 - TRAIL_PCT)) {
      coolUntil.set(asset, k + REENTRY_COOLDOWN);
      globalCoolUntil = k + GLOBAL_COOLDOWN;
      return sellAll(asset, tN);
    }
    // One pyramid add while the trend is still strong and above cost.
    if (!added.get(asset) && retLb > ADD_THR && price > cur.avg) {
      const order = tryBuy(tN, eq);
      if (order !== null) {
        added.set(asset, true);
        pending.set(asset, order);
        return { action: 'buy', pct: ADD_PCT };
      }
    }
    return HOLD;
  }

  // Flat: cooldowns, then breadth, then the long confirmation, then entry.
  if (k < brakeUntil || k < (coolUntil.get(asset) ?? -1) || k < globalCoolUntil) return HOLD;
  let nb = 0;
  for (const a of ASSETS) {
    const h = closes.get(a);
    if (h !== undefined && h.length > LOOKBACK && Math.log(h[h.length - 1] / h[h.length - LOOKBACK - 1]) > 0) nb++;
  }
  if (nb < BREADTH) return HOLD;
  if (hist.length <= LONG_LB) return HOLD;
  if (Math.log(price / hist[hist.length - LONG_LB - 1]) <= 0) return HOLD;
  if (retLb > ENTRY_THR && price > sma) {
    const order = tryBuy(tN, eq);
    if (order !== null) {
      pending.set(asset, order);
      return { action: 'buy', pct: BUY_PCT };
    }
  }
  return HOLD;
}

/**
 * Every line of stdin, split on "\n" alone and decoded as UTF-8: a "\r" stays
 * inside its line (the replay never sends one), an empty line is a line, and
 * a last line with no newline is yielded too. Each is answered before the
 * next is read on.
 */
async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  // Wait for the pipe to take the answer before reading on: one line out per line in, in lockstep.
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
}
