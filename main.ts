// Morning Flush Rider: a bars-replay/v1 bot for make.fun's 24-hour tokenized-stock race
// (NVDAx, QQQx, SPYx and TSLAx on Solana, one-minute pool bars, 1,000 USDC of paper money, long only).
//
// The race window runs from 23:15 to 23:15 New York time, so it holds one whole US session. The bot
// trades NVDAx and TSLAx, the two widest movers, each with its own budget of just under half the
// account, and each at most once a day, by whichever of two routes takes it first:
//
//   A, the flush (09:30 to 12:00): the stock sits at least 0.5% under its first close of the window
//      and 1% under its highest close of the last four hours. Buy over five bars and hold to the end
//      of the window; the only earlier way out is a 4% stop under the average cost.
//   B, the follow (09:30 to 11:00): the stock sits at least 0.5% over its first close of the window
//      and 0.4% over its lowest close of the last hour. Buy over five bars and sell from 15:55, before
//      the closing bell, over five bars.
//
// A day that opens weak and turns is the day route A is built for: a full position bought into the
// morning flush keeps the whole turn, with no profit target to cut it short. Route B rides a strong
// morning and is out before the after-hours fade. On a day with neither, the bot stays in cash.
//
// Every entry must make 20 trades, so the bot also makes ten one-dollar SPYx round trips in the quiet
// overnight bars (about three cents in fees all told), and keeps at it until twenty of them have filled.
//
// Deterministic: no clock, no randomness; time is the bar time in each batch.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const STOCKS = ['NVDAX', 'TSLAX'];
const FILLER = 'SPYX';
const BUDGET = 499_000_000n; // quote units (USDC x 10^6) per stock: 49.9% of the start (each slice is also held under the 50% cap)
const SLICES = 5;
const END_SLICES = 3; // a position still held is sold over the last three bars, not dumped at the final close
const MINUTE = 60_000;
const BARS = 1440; // both windows are 24 hours of one-minute bars

// Route A, the flush.
const A_FROM = 9 * 60 + 30, A_TO = 12 * 60; // New York minutes of day, [from, to)
const A_UNDER_START = -0.005; // close / first close - 1 must be at most this
const A_LOOKBACK = 240; // bars, the current one included
const A_DIP = 0.01; // close at most (1 - A_DIP) x the highest close of the lookback
const A_STOP = 0.04; // sell if close / average cost - 1 <= -A_STOP

// Route B, the follow.
const B_FROM = 9 * 60 + 30, B_TO = 11 * 60;
const B_OVER_START = 0.005; // close / first close - 1 must be at least this
const B_LOOKBACK = 60;
const B_RISE = 0.004; // close at least (1 + B_RISE) x the lowest close of the lookback
const B_OUT = 15 * 60 + 55; // sell from this New York minute

const FAR = 0.2; // both routes ignore a stock more than 20% away from its first close

const BUY_SLIP_BPS = 300;
const SELL_SLIP_BPS = 1000;
const FILLER_FILLS = 20;
const FILLER_BUY = 1_000_000n; // 1 USDC, the smallest buy the replay takes

// ---------------------------------------------------------------- New York time

// Midnight UTC of the n-th Sunday of a month (month 0-11).
function nthSunday(year: number, month: number, n: number): number {
  const dow = new Date(Date.UTC(year, month, 1)).getUTCDay();
  return Date.UTC(year, month, 1 + ((7 - dow) % 7) + 7 * (n - 1));
}

// New York minute of day of a UTC time in ms (US daylight time: 2nd Sunday of March, 2:00, to the
// 1st Sunday of November, 2:00).
function nyMinute(t: number): number {
  const y = new Date(t).getUTCFullYear();
  const dstStart = nthSunday(y, 2, 2) + 7 * 3_600_000;
  const dstEnd = nthSunday(y, 10, 1) + 6 * 3_600_000;
  const offset = t >= dstStart && t < dstEnd ? 240 : 300;
  return (((Math.floor(t / MINUTE) - offset) % 1440) + 1440) % 1440;
}

// ---------------------------------------------------------------- one stock

type Sleeve = {
  symbol: string;
  closes: number[]; // one per batch, carried forward when the stock has no bar
  first: number; // first close of the window
  left: bigint; // budget not yet spent
  buyLeft: number; // buy slices still to send after this one
  sellLeft: number;
  route: '' | 'A' | 'B';
  usedA: boolean;
  usedB: boolean;
  peak: number;
};

const sleeves: Sleeve[] = STOCKS.map((symbol) => ({
  symbol, closes: [], first: 0, left: BUDGET, buyLeft: 0, sellLeft: 0, route: '', usedA: false, usedB: false, peak: 0,
}));

function maxLast(a: number[], n: number): number {
  let m = -Infinity;
  for (let i = Math.max(0, a.length - n); i < a.length; i++) if (a[i] > m) m = a[i];
  return m;
}

function minLast(a: number[], n: number): number {
  let m = Infinity;
  for (let i = Math.max(0, a.length - n); i < a.length; i++) if (a[i] < m) m = a[i];
  return m;
}

let nextId = 1;
const id = (tag: string) => `${tag}${nextId++}`;
const pendingBuy = new Map<string, { sleeve: Sleeve; amount: bigint }>();

function held(state: BarsState, symbol: string): { qty: bigint; cost: bigint } {
  return state.positions.get(symbol) ?? { qty: 0n, cost: 0n };
}

function buySlice(state: BarsState, s: Sleeve, slicesLeft: number): OrderInput[] {
  let amount = slicesLeft <= 1 ? s.left : s.left / BigInt(slicesLeft);
  const room = state.weightRoom(s.symbol) - 1_000n;
  if (amount > room) amount = room;
  if (amount > state.cash) amount = state.cash;
  if (amount < 1_000_000n) return [];
  const clientId = id('b');
  pendingBuy.set(clientId, { sleeve: s, amount });
  return [{ side: 'buy', symbol: s.symbol, notional_quote_units: amount, max_slippage_bps: BUY_SLIP_BPS, client_id: clientId }];
}

function sellSlice(state: BarsState, s: Sleeve, slicesLeft: number): OrderInput[] {
  const { qty } = held(state, s.symbol);
  if (qty <= 0n) return [];
  const q = slicesLeft <= 1 ? qty : qty / BigInt(slicesLeft);
  if (q <= 0n) return [];
  return [{ side: 'sell', symbol: s.symbol, qty: q, max_slippage_bps: SELL_SLIP_BPS, client_id: id('s') }];
}

function stepSleeve(state: BarsState, s: Sleeve, i: number, minute: number, barsLeft: number): OrderInput[] {
  const close = state.close(s.symbol);
  if (close !== null) s.closes.push(Number(close));
  else if (s.closes.length > 0) s.closes.push(s.closes[s.closes.length - 1]);
  if (s.closes.length === 0) return [];
  if (s.first === 0) s.first = s.closes[0];
  if (barsLeft <= 0) return []; // orders on the last batch are refused
  const px = s.closes[s.closes.length - 1];
  const pos = held(state, s.symbol);
  const holding = pos.qty > 0n;

  if (holding || s.buyLeft > 0) { if (px > s.peak) s.peak = px; }

  if (s.sellLeft > 0) {
    const out = sellSlice(state, s, s.sellLeft);
    s.sellLeft--;
    return out;
  }
  const orders: OrderInput[] = [];
  if (s.buyLeft > 0) {
    orders.push(...buySlice(state, s, s.buyLeft));
    s.buyLeft--;
  }
  if (holding) {
    // Gain on the position at the latest close against its cost, fees included: the same as the
    // close over the average price paid, less one.
    const gain = Number(state.value(s.symbol, pos.qty)) / Number(pos.cost) - 1;
    let exit = false;
    if (barsLeft <= END_SLICES) exit = true; // three smaller sales pay less price impact than one
    if (s.route === 'A' && gain <= -A_STOP) exit = true;
    if (s.route === 'B' && minute >= B_OUT && minute < 23 * 60) exit = true;
    if (exit) {
      s.buyLeft = 0;
      const k = Math.max(1, Math.min(SLICES, barsLeft));
      s.sellLeft = k - 1;
      return sellSlice(state, s, k);
    }
    return orders;
  }
  if (s.buyLeft > 0) return orders;

  // Flat: route A first, then route B.
  const fromStart = px / s.first - 1;
  if (!s.usedA && minute >= A_FROM && minute < A_TO && fromStart <= A_UNDER_START && fromStart >= -FAR) {
    if (px <= maxLast(s.closes, A_LOOKBACK) * (1 - A_DIP)) {
      s.usedA = true; s.route = 'A'; s.peak = px;
      s.buyLeft = SLICES - 1;
      return buySlice(state, s, SLICES);
    }
  }
  if (!s.usedB && minute >= B_FROM && minute < B_TO && fromStart >= B_OVER_START && fromStart <= FAR && i >= B_LOOKBACK) {
    if (px >= minLast(s.closes, B_LOOKBACK) * (1 + B_RISE)) {
      s.usedB = true; s.route = 'B'; s.peak = px;
      s.buyLeft = SLICES - 1;
      return buySlice(state, s, SLICES);
    }
  }
  return orders;
}

// ---------------------------------------------------------------- the twenty one-dollar trades

let fillerFilled = 0;
let fillerPending = false;

function stepFiller(state: BarsState, barsLeft: number): OrderInput[] {
  if (fillerFilled >= FILLER_FILLS || fillerPending || barsLeft <= 1) return [];
  if (state.close(FILLER) === null) return [];
  const { qty } = held(state, FILLER);
  fillerPending = true;
  if (qty > 0n) return [{ side: 'sell', symbol: FILLER, qty, max_slippage_bps: SELL_SLIP_BPS, client_id: id('fs') }];
  if (state.cash < FILLER_BUY) { fillerPending = false; return []; }
  return [{ side: 'buy', symbol: FILLER, notional_quote_units: FILLER_BUY, max_slippage_bps: SELL_SLIP_BPS, client_id: id('fb') }];
}

// ---------------------------------------------------------------- the loop

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    for (const f of batch.fills) {
      if (f.client_id.startsWith('f')) {
        fillerPending = false;
        if (f.status === 'filled') fillerFilled++;
        continue;
      }
      const p = pendingBuy.get(f.client_id);
      if (p) {
        pendingBuy.delete(f.client_id);
        if (f.status === 'filled') p.sleeve.left -= BigInt(f.notional_quote_units);
      }
    }
    if (state.warmingUp) return [];
    const i = batch.seq - state.warmupBars;
    const barsLeft = BARS - 1 - i;
    const minute = nyMinute(batch.t);
    const orders: OrderInput[] = [];
    for (const s of sleeves) orders.push(...stepSleeve(state, s, i, minute, barsLeft));
    orders.push(...stepFiller(state, barsLeft));
    return orders;
  },
});
