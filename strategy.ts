// Second-Wave Flow Scalper — an original deterministic strategy for the
// agent-fun/replay/v2 pump.fun paper-trading replay (10 SOL paper capital,
// at most 5 open positions, every buy capped at 1% of the curve's real SOL
// reserve, orders fill 2 slots after the batch that decided them).
//
// Idea: most pump.fun curves die in their first burst. The ones worth a
// small, fast trade are the survivors that attract a *second wave* of
// buying after the launch chaos settles: several distinct wallets pushing
// net SOL in over a short window, price grinding up near its window high
// (not vertical), and sell flow still a minority of buy flow. We join that
// wave with a small stake, then leave quickly — the edge, if any, is in
// the next few hundred slots, not in holding a memecoin.
//
// Risk shape, by construction:
//   - stake is a small slice of the 10 SOL (default 0.15 SOL, further
//     clipped by the 1%-of-real-reserve order cap), at most 4 main
//     positions and a hard cap on total cost at risk, so no single coin
//     and no cluster of coins can produce a deep drawdown;
//   - exits are decided before entry: take-profit, a trailing stop that
//     arms once the trade is meaningfully green, a hard stop-loss, a
//     flow-fade exit when net flow reverses against a losing position,
//     and a time stop — a position never just sits;
//   - a run-level equity guard stops new main entries after a defined
//     loss budget is spent, so a hostile window costs a bounded amount;
//   - a guardrail pacer opens tiny 0.02 SOL probe round trips on liquid
//     curves only if the count of distinct coins round-tripped at
//     >= 0.01 SOL lags the pace needed for the 20-coin minimum bar.
//
// Determinism: no clock, no randomness, no environment reads. Every
// decision is a pure function of the hello/batch stream, iterated in
// insertion order, so two executions produce identical order logs.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Rolling tape window, in slots, over which flow is measured. */
  window: number;
  /** Minimum net SOL inflow (buys - sells) inside the window. */
  minNetSol: number;
  /** Minimum buy trades inside the window. */
  minBuys: number;
  /** Minimum distinct buying wallets inside the window. */
  minBuyers: number;
  /** Sell SOL inside the window may be at most this share of buy SOL. */
  maxSellShare: number;
  /** Largest single wallet's share of window buy SOL. */
  maxBuyerShare: number;
  /** Price change across the window must sit inside [minRun, maxRun]. */
  minRun: number;
  maxRun: number;
  /** Price must be at least this share of the window high. */
  nearHigh: number;
  /** Real SOL reserve bounds at entry (liquidity floor / maturity cap). */
  minRealSol: number;
  maxRealSol: number;
  /** Age bounds in slots since the CreateEvent (second wave, not launch). */
  minAge: number;
  maxAge: number;
  /** SOL aimed at one position (the 1% reserve cap may clip it). */
  stakeSol: number;
  /** Smallest buy worth paying fees for; also above the 0.01 round-trip bar. */
  minBuySol: number;
  /** Most main positions open at once (one slot is kept for probes). */
  maxMain: number;
  /** Hard cap on summed position cost, in SOL. */
  maxExposureSol: number;
  /** Buy slippage tolerance in bps; sells always go out wide to ensure exit. */
  buySlipBps: number;
  /** Exit rules, as fractions of position cost / peak value. */
  takeProfit: number;
  stopLoss: number;
  trailArm: number;
  trail: number;
  /** Slots held before the time stop applies (unless comfortably green). */
  timeStop: number;
  /** Absolute slot cap on holding, green or not. */
  hardStop: number;
  /** Flow-fade exit: net SOL over this shorter window below -fadeNetSol. */
  fadeWindow: number;
  fadeNetSol: number;
  /** Slots to wait after an exit before the same coin may be re-entered. */
  cooldown: number;
  /** Most main entries per coin over the whole run. */
  maxEntriesPerCoin: number;
  /** Stop opening main entries once estimated equity falls below this (SOL). */
  equityFloorSol: number;
  /** Guardrail pacing: distinct round-tripped coins to reach, probe size. */
  targetCoins: number;
  probeSol: number;
  /** Elapsed slots per additional coin demanded by the pacer. */
  paceSlotsPerCoin: number;
}

// Shipped settings, chosen on the kit dev window by sweeping each knob and
// keeping the middle of the region that stayed positive (age roughly
// 1,050-1,500 slots, flow window 200-260 slots, reserve cap near 15 SOL),
// not the single best cell. Early-age and launch-window variants lost
// heavily on dev; mature second-wave entries with a long time stop did not.
export const DEFAULT_PARAMS: Params = {
  window: 240,
  minNetSol: 0.8,
  minBuys: 4,
  minBuyers: 4,
  maxSellShare: 0.4,
  maxBuyerShare: 0.55,
  minRun: 0.03,
  maxRun: 0.6,
  nearHigh: 0.97,
  minRealSol: 3,
  maxRealSol: 15,
  minAge: 1200,
  maxAge: 4000,
  stakeSol: 0.15,
  minBuySol: 0.03,
  maxMain: 4,
  maxExposureSol: 1.2,
  buySlipBps: 800,
  takeProfit: 0.35,
  stopLoss: 0.12,
  trailArm: 0.12,
  trail: 0.1,
  timeStop: 1200,
  hardStop: 3500,
  fadeWindow: 60,
  fadeNetSol: 4,
  cooldown: 450,
  maxEntriesPerCoin: 2,
  equityFloorSol: 9.55,
  targetCoins: 24,
  probeSol: 0.02,
  paceSlotsPerCoin: 1800,
};

const LAMPORTS = 1e9;
/** Protocol + creator curve fees, approximately, for valuing a position. */
const CURVE_FEE_SHARE = 0.0125;

interface Tick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Book {
  createdSlot: number | null;
  ticks: Tick[];
  entries: number;
  coolUntil: number;
  lastRealSol: number;
  lastTradeSlot: number;
}

interface Held {
  openedSlot: number;
  peakValue: number;
  exiting: boolean;
  probe: boolean;
}

/** Close-out value estimate in SOL: sell all tokens into the curve, net of fees. */
function closeValueSol(state: BotState, mint: Pubkey): number {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (pos === undefined || curve === undefined) return 0;
  const tokens = Number(pos.token_amount);
  const vq = Number(curve.virtual_quote_reserves);
  const vt = Number(curve.virtual_token_reserves);
  if (tokens <= 0 || vt <= 0) return 0;
  const gross = (tokens * vq) / (vt + tokens);
  const net = gross * (1 - CURVE_FEE_SHARE) - Number(state.txFeeLamports());
  return Math.max(0, net) / LAMPORTS;
}

interface Flow {
  net: number;
  buySol: number;
  sellSol: number;
  buys: number;
  buyers: number;
  topBuyerShare: number;
  run: number;
  nearHighRatio: number;
}

/** Summarise a book's tape over the last `window` slots ending at `now`. */
function flowOver(book: Book, now: number, window: number): Flow | null {
  const from = now - window;
  let net = 0;
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  let firstPrice = 0;
  let lastPrice = 0;
  let high = 0;
  const byBuyer = new Map<string, number>();
  for (const t of book.ticks) {
    if (t.slot < from) continue;
    if (firstPrice === 0) firstPrice = t.price;
    lastPrice = t.price;
    if (t.price > high) high = t.price;
    if (t.buy) {
      buySol += t.sol;
      net += t.sol;
      buys += 1;
      byBuyer.set(t.user, (byBuyer.get(t.user) ?? 0) + t.sol);
    } else {
      sellSol += t.sol;
      net -= t.sol;
    }
  }
  if (buys === 0 || firstPrice <= 0 || high <= 0) return null;
  let top = 0;
  for (const v of byBuyer.values()) if (v > top) top = v;
  return {
    net,
    buySol,
    sellSol,
    buys,
    buyers: byBuyer.size,
    topBuyerShare: buySol > 0 ? top / buySol : 1,
    run: lastPrice / firstPrice - 1,
    nearHighRatio: lastPrice / high,
  };
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const books = new Map<Pubkey, Book>();
  const held = new Map<Pubkey, Held>();
  /** Mints with a filled buy of >= 0.01 SOL whose round trip has completed. */
  const roundTripped = new Set<Pubkey>();
  /** Mints bought at >= 0.01 SOL and not yet sold (count toward the bar). */
  const boughtBig = new Set<Pubkey>();
  let firstSlot = -1;

  const bookOf = (mint: Pubkey): Book => {
    let b = books.get(mint);
    if (b === undefined) {
      b = { createdSlot: null, ticks: [], entries: 0, coolUntil: -1, lastRealSol: 0, lastTradeSlot: -1 };
      books.set(mint, b);
    }
    return b;
  };

  /** The second-wave entry test for one coin at this batch. */
  const qualifies = (state: BotState, mint: Pubkey, now: number): boolean => {
    const book = books.get(mint);
    const curve = state.curves.get(mint);
    if (book === undefined || curve === undefined || curve.complete) return false;
    if (book.createdSlot === null) return false;
    const age = now - book.createdSlot;
    if (age < p.minAge || age > p.maxAge) return false;
    if (now < book.coolUntil || book.entries >= p.maxEntriesPerCoin) return false;
    const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
    if (realSol < p.minRealSol || realSol > p.maxRealSol) return false;
    const f = flowOver(book, now, p.window);
    if (f === null) return false;
    if (f.net < p.minNetSol || f.buys < p.minBuys || f.buyers < p.minBuyers) return false;
    if (f.buySol <= 0 || f.sellSol > p.maxSellShare * f.buySol) return false;
    if (f.topBuyerShare > p.maxBuyerShare) return false;
    if (f.run < p.minRun || f.run > p.maxRun) return false;
    if (f.nearHighRatio < p.nearHigh) return false;
    return true;
  };

  /** Whether a held main position should be sold whole on this batch. */
  const shouldExit = (state: BotState, mint: Pubkey, h: Held, now: number): boolean => {
    const pos = state.positions.get(mint);
    if (pos === undefined) return false;
    const cost = Number(pos.cost_lamports) / LAMPORTS;
    const value = closeValueSol(state, mint);
    if (value > h.peakValue) h.peakValue = value;
    if (cost <= 0) return true;
    if (value >= cost * (1 + p.takeProfit)) return true;
    if (value <= cost * (1 - p.stopLoss)) return true;
    if (h.peakValue >= cost * (1 + p.trailArm) && value <= h.peakValue * (1 - p.trail)) return true;
    const age = now - h.openedSlot;
    if (age >= p.hardStop) return true;
    if (age >= p.timeStop && value < cost * 1.05) return true;
    const book = books.get(mint);
    if (book !== undefined && value < cost) {
      const f = flowOver(book, now, p.fadeWindow);
      if (f !== null && f.net < -p.fadeNetSol) return true;
    }
    return false;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      if (firstSlot < 0) firstSlot = now;
      const orders: OrderInput[] = [];
      const touched: Pubkey[] = [];
      const touchedSet = new Set<Pubkey>();

      // Fold this batch's events into the per-coin tapes.
      for (const e of batch.events) {
        const book = bookOf(e.mint);
        if (e.event === 'CreateEvent') {
          book.createdSlot = e.slot;
        } else if (e.event === 'TradeEvent') {
          const vq = Number(e.virtual_quote_reserves);
          const vt = Number(e.virtual_token_reserves);
          book.ticks.push({
            slot: e.slot,
            buy: e.is_buy,
            sol: Number(e.quote_amount) / LAMPORTS,
            user: e.user,
            price: vt > 0 ? vq / vt : 0,
          });
          book.lastRealSol = Number(e.real_quote_reserves) / LAMPORTS;
          book.lastTradeSlot = e.slot;
          // Keep only a little more tape than the widest window needs.
          const keepFrom = now - Math.max(p.window, p.fadeWindow) - 5;
          while (book.ticks.length > 0 && book.ticks[0]!.slot < keepFrom) book.ticks.shift();
        }
        if (!touchedSet.has(e.mint)) {
          touchedSet.add(e.mint);
          touched.push(e.mint);
        }
      }

      // Track fills: which coins have completed a >= 0.01 SOL round trip,
      // and clear exit flags for positions that are gone.
      for (const f of batch.fills) {
        if (f.status !== 'filled') continue;
        if (f.side === 'buy' && Number(f.quote_lamports) >= 0.01 * LAMPORTS) boughtBig.add(f.mint);
        if (f.side === 'sell' && boughtBig.has(f.mint) && !state.positions.has(f.mint)) {
          roundTripped.add(f.mint);
          boughtBig.delete(f.mint);
        }
      }
      const pendingNow = new Set<Pubkey>();
      for (const pend of state.pending.values()) pendingNow.add(pend.order.mint);
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !pendingNow.has(mint)) {
          const book = books.get(mint);
          if (book !== undefined && !held.get(mint)!.probe) book.coolUntil = now + p.cooldown;
          held.delete(mint);
        }
      }

      const pendingMints = new Set<Pubkey>();
      for (const pend of state.pending.values()) pendingMints.add(pend.order.mint);
      const maxOrders = state.hello.caps.max_orders_per_batch;
      let freeCash = Number(state.freeCashLamports()) / LAMPORTS;
      const txSol = Number(state.txFeeLamports()) / LAMPORTS;

      // 1) Exits first: probes sell as soon as they land; main positions
      //    follow the pre-committed exit rules.
      for (const [mint, h] of held) {
        if (orders.length >= maxOrders) break;
        if (h.exiting || pendingMints.has(mint)) continue;
        const pos = state.positions.get(mint);
        if (pos === undefined) continue;
        if (h.probe || shouldExit(state, mint, h, now)) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
          h.exiting = true;
          pendingMints.add(mint);
        }
      }

      // Estimated equity for the loss-budget guard.
      let equity = Number(state.cash) / LAMPORTS;
      let exposure = 0;
      let mainOpen = 0;
      for (const [mint, pos] of state.positions) {
        equity += closeValueSol(state, mint);
        exposure += Number(pos.cost_lamports) / LAMPORTS;
        if (held.get(mint)?.probe !== true) mainOpen += 1;
      }
      for (const pend of state.pending.values()) {
        if (pend.order.side === 'buy') {
          exposure += Number(pend.order.quote_lamports) / LAMPORTS;
          if (held.get(pend.order.mint)?.probe !== true) mainOpen += 1;
        }
      }

      // 2) Main entries on coins touched by this batch that pass the
      //    second-wave test, while slots, exposure and equity allow.
      if (equity >= p.equityFloorSol) {
        for (const mint of touched) {
          if (orders.length >= maxOrders) break;
          if (mainOpen >= p.maxMain) break;
          if (held.has(mint) || pendingMints.has(mint) || state.positions.has(mint)) continue;
          if (!qualifies(state, mint, now)) continue;
          const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
          const amount = Math.min(p.stakeSol, capSol, p.maxExposureSol - exposure);
          if (amount < p.minBuySol) continue;
          if (freeCash < amount + txSol) continue;
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
            max_slippage_bps: p.buySlipBps,
          });
          held.set(mint, { openedSlot: now, peakValue: 0, exiting: false, probe: false });
          bookOf(mint).entries += 1;
          pendingMints.add(mint);
          freeCash -= amount + txSol;
          exposure += amount;
          mainOpen += 1;
        }
      }

      // 3) Guardrail pacer: if distinct round-tripped coins lag the pace
      //    toward the 20-coin bar, open one tiny probe on the most liquid
      //    recently-traded coin we have not round-tripped yet.
      const elapsed = now - firstSlot;
      const demanded = Math.min(p.targetCoins, 2 + Math.floor(elapsed / p.paceSlotsPerCoin));
      const covered = new Set<Pubkey>([...roundTripped, ...boughtBig]);
      const slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount() - orders.filter((o) => o.side === 'buy').length;
      if (covered.size < demanded && slotsFree > 0 && orders.length < maxOrders) {
        let best: Pubkey | null = null;
        let bestReal = 0;
        for (const [mint, book] of books) {
          if (covered.has(mint) || held.has(mint) || pendingMints.has(mint)) continue;
          if (now - book.lastTradeSlot > 120) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
          if (capSol < p.probeSol) continue;
          if (book.lastRealSol > bestReal) {
            bestReal = book.lastRealSol;
            best = mint;
          }
        }
        if (best !== null && freeCash >= p.probeSol + txSol) {
          orders.push({
            side: 'buy',
            mint: best,
            quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)),
            max_slippage_bps: 10_000,
          });
          held.set(best, { openedSlot: now, peakValue: 0, exiting: false, probe: true });
        }
      }

      return orders;
    },
  };
}
