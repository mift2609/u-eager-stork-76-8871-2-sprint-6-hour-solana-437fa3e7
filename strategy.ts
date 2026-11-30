// Sprint Sniper: a fast, small-stake momentum bot for the pump.fun replay.
//
// The harness speaks agent-fun/replay/v2: it sends one `hello` up front, then one
// `batch` per slot carrying that slot's events, marks and fills, and the bot answers
// each batch with its `orders`. Orders decided on a batch fill two slots later
// (the latency), so every decision is made on prices that are already two slots old
// by the time they land — entries must therefore be cheap to be wrong about.
//
// The idea is simple and deliberately un-clever, because the final window is unseen
// coins: buy a coin very young, but only once its first seconds show real demand
// (several distinct buyers, more SOL bought than sold, price not yet run away), put
// the same small stake into every coin, and get out fast — a fixed take-profit, a
// tight stop-loss, a trailing stop once a winner runs, a hard time limit, and an
// instant exit when the creator sells. Losers are capped at one small stake; winners
// are the only thing that can pay for the fees. One entry per coin, no re-entry, no
// adding to a position: every coin gets exactly one small, fast shot.
//
// Deterministic by construction: no clock, no randomness, no network, no I/O. The
// only iteration order is the insertion order of the maps the batch stream feeds.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Youngest age (slots since the CreateEvent) at which a coin may be bought. */
  minAgeSlots: number;
  /** Oldest age at which a first buy may still be decided. */
  maxAgeSlots: number;
  /** SOL staked on one coin (a single buy, never added to). */
  stakeSol: number;
  /** Real SOL reserve window at decision time. */
  minRealSol: number;
  maxRealSol: number;
  /** Distinct non-creator buyers seen before entry. */
  minBuyers: number;
  /** Trades seen before entry. */
  minTrades: number;
  /** Net SOL bought minus sold since creation, at least this. */
  minNetFlowSol: number;
  /** SOL sold by others / SOL bought, as bps, at most. */
  maxSellRatioBps: number;
  /** Creator's own buy in the create slot, at most this many SOL. */
  maxDevBuySol: number;
  /** Skip the coin when the creator has sold before entry. */
  skipDevSold: boolean;
  /** Price now over the create price, as bps: window. */
  minRunupBps: number;
  maxRunupBps: number;
  /** Slippage allowed on buys (bps). */
  buySlippageBps: number;
  /** Exit when the position is worth this much over its cost (bps). */
  takeProfitBps: number;
  /** Exit when it is worth this much under its cost (bps). */
  stopLossBps: number;
  /** Trailing stop: once up at least this much, exit on a fall of trailBps from the peak. */
  trailArmBps: number;
  trailBps: number;
  /** Exit after this many slots held. */
  maxHoldSlots: number;
  /** Exit when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Exit when net SOL over the last flowWindowSlots falls below -exitFlowSol. */
  flowWindowSlots: number;
  exitFlowSol: number;
  /** Entry needs net SOL over the last recentFlowSlots to be at least this. */
  recentFlowSlots: number;
  minRecentFlowSol: number;
  /** Entry needs the coin's latest recorded trade to be a buy. */
  requireLastBuy: boolean;
}

export const DEFAULT_PARAMS: Params = {
  minAgeSlots: 2,
  maxAgeSlots: 12,
  stakeSol: 0.05,
  minRealSol: 5,
  maxRealSol: 80,
  minBuyers: 3,
  minTrades: 7,
  minNetFlowSol: 0.5,
  maxSellRatioBps: 3000,
  maxDevBuySol: 3,
  skipDevSold: true,
  minRunupBps: 0,
  maxRunupBps: 8000,
  buySlippageBps: 10_000,
  takeProfitBps: 1000,
  stopLossBps: 1000,
  trailArmBps: 2000,
  trailBps: 1000,
  maxHoldSlots: 120,
  exitOnDevSell: true,
  flowWindowSlots: 15,
  exitFlowSol: 1,
  recentFlowSlots: 10,
  minRecentFlowSol: 0,
  requireLastBuy: true,
};

const LAMPORTS = 1e9;
/** Curve fees on a sell: protocol 95 bps + creator 30 bps. */
const CURVE_FEE_BPS = 125n;
const BPS = 10_000n;

interface Tick {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: string;
}

interface CoinBook {
  createdSlot: number;
  creator: string;
  /** Virtual reserves at creation, for the run-up measure. */
  vq0: bigint;
  vt0: bigint;
  devBuySol: number;
  devSold: boolean;
  trades: Tick[];
  buyers: Set<string>;
  buySol: number;
  sellSol: number;
  /** Decided once: bought, skipped for good, or exited. */
  decided: boolean;
}

interface HeldCoin {
  openedSlot: number;
  /** Best close value seen (SOL, after curve fees and tx fee). */
  peakValueSol: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const books = new Map<Pubkey, CoinBook>();
  const held = new Map<Pubkey, HeldCoin>();
  /** Mints with a sell order in flight, so we never stack two sells on one coin. */
  const selling = new Set<Pubkey>();

  const bookOf = (mint: Pubkey): CoinBook => {
    let b = books.get(mint);
    if (b === undefined) {
      b = {
        createdSlot: -1,
        creator: '',
        vq0: 0n,
        vt0: 0n,
        devBuySol: 0,
        devSold: false,
        trades: [],
        buyers: new Set(),
        buySol: 0,
        sellSol: 0,
        decided: false,
      };
      books.set(mint, b);
    }
    return b;
  };

  /** What selling `tokens` against these virtual reserves pays, after curve fees. */
  const sellProceeds = (tokens: bigint, vq: bigint, vt: bigint): bigint => {
    if (tokens <= 0n || vt <= 0n) return 0n;
    const gross = (tokens * vq) / (vt + tokens);
    return gross - (gross * CURVE_FEE_BPS) / BPS;
  };

  /** Net SOL (buys minus sells) on a coin over the last `window` slots. */
  const recentFlow = (b: CoinBook, now: number, window: number): number => {
    let net = 0;
    for (let i = b.trades.length - 1; i >= 0; i--) {
      const t = b.trades[i]!;
      if (t.slot <= now - window) break;
      net += t.isBuy ? t.sol : -t.sol;
    }
    return net;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const txSol = Number(state.txFeeLamports()) / LAMPORTS;

      // Fold the batch's fills in: a filled sell frees the coin; a failed or rejected
      // sell clears the in-flight flag so the exit is re-decided (and re-sent) next batch.
      // Without that, one failed sell would strand the position for the rest of the run.
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) continue;
        if (f.side === 'sell') {
          selling.delete(f.mint);
          if (f.status === 'filled') held.delete(f.mint);
        }
      }

      // Fold the batch's events into the books.
      const touched: Pubkey[] = [];
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          const b = bookOf(e.mint);
          b.createdSlot = e.slot;
          b.creator = e.user;
          b.vq0 = BigInt(e.virtual_quote_reserves);
          b.vt0 = BigInt(e.virtual_token_reserves);
          b.devBuySol = Number(e.sol_amount) / LAMPORTS;
          touched.push(e.mint);
        } else if (e.event === 'TradeEvent') {
          const b = bookOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          b.trades.push({ slot: e.slot, isBuy: e.is_buy, sol, user: e.user });
          if (e.is_buy) {
            b.buySol += sol;
            if (e.user !== b.creator) b.buyers.add(e.user);
          } else {
            b.sellSol += sol;
            if (e.user === b.creator) b.devSold = true;
          }
          touched.push(e.mint);
        }
      }

      // Exits first: every held coin is re-priced against the latest marks.
      const pendingSell = new Set<Pubkey>();
      const pendingBuy = new Set<Pubkey>();
      for (const po of state.pending.values()) {
        if (po.order.side === 'sell') pendingSell.add(po.order.mint);
        else pendingBuy.add(po.order.mint);
      }
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          // No position yet: the buy is still in flight (keep tracking it) or it was
          // rejected/failed (drop the entry; the coin stays decided and is not retried).
          if (pendingBuy.has(mint) || pendingSell.has(mint) || selling.has(mint)) continue;
          held.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete) continue;
        if (pendingSell.has(mint) || selling.has(mint)) continue;
        const proceeds = sellProceeds(pos.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves);
        const valueSol = Number(proceeds) / LAMPORTS - txSol;
        const costSol = Number(pos.cost_lamports) / LAMPORTS + txSol;
        if (valueSol > h.peakValueSol) h.peakValueSol = valueSol;
        const book = books.get(mint);
        let exit = false;
        if (valueSol >= costSol * (1 + p.takeProfitBps / 10_000)) exit = true;
        if (!exit && valueSol <= costSol * (1 - p.stopLossBps / 10_000)) exit = true;
        if (!exit && h.peakValueSol >= costSol * (1 + p.trailArmBps / 10_000) && valueSol <= h.peakValueSol * (1 - p.trailBps / 10_000)) exit = true;
        if (!exit && now - h.openedSlot >= p.maxHoldSlots) exit = true;
        if (!exit && p.exitOnDevSell && book !== undefined && book.devSold) exit = true;
        if (!exit && book !== undefined && recentFlow(book, now, p.flowWindowSlots) < -p.exitFlowSol) exit = true;
        if (!exit) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        selling.add(mint);
      }

      // Entries: one small buy per young coin that shows real early demand.
      let freeSol = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      for (const mint of touched) {
        if (orders.length >= cap || slotsLeft <= 0) break;
        const book = books.get(mint)!;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (book.decided || held.has(mint) || selling.has(mint)) continue;
        if (state.positions.has(mint)) continue;
        let hasPending = false;
        for (const po of state.pending.values()) if (po.order.mint === mint) { hasPending = true; break; }
        if (hasPending) continue;
        const age = now - book.createdSlot;
        if (book.createdSlot < 0 || age < p.minAgeSlots || age > p.maxAgeSlots) continue;
        const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (realSol < p.minRealSol || realSol > p.maxRealSol) continue;
        if (book.buyers.size < p.minBuyers || book.trades.length < p.minTrades) continue;
        if (book.buySol - book.sellSol < p.minNetFlowSol) continue;
        if (book.buySol > 0 && book.sellSol * 10_000 > book.buySol * p.maxSellRatioBps) continue;
        if (book.devBuySol > p.maxDevBuySol) continue;
        if (p.skipDevSold && book.devSold) continue;
        // The demand must be now, not just at creation: net flow over the last few
        // slots, and the latest recorded trade a buy.
        if (recentFlow(book, now, p.recentFlowSlots) < p.minRecentFlowSol) continue;
        if (p.requireLastBuy) {
          const last = book.trades[book.trades.length - 1];
          if (last === undefined || !last.isBuy) continue;
        }
        if (book.vq0 > 0n && book.vt0 > 0n) {
          const createPrice = Number(book.vq0) / Number(book.vt0);
          const nowPrice = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
          const runupBps = Math.floor(((nowPrice / createPrice - 1) * 10_000));
          if (runupBps < p.minRunupBps || runupBps > p.maxRunupBps) continue;
        }
        // The 1%-of-real-reserve size cap must let the whole stake through in one order.
        const sizeCapSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        if (sizeCapSol < p.stakeSol) continue;
        if (freeSol < p.stakeSol + txSol) continue;
        const lamports = BigInt(Math.floor(p.stakeSol * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlippageBps });
        book.decided = true;
        held.set(mint, { openedSlot: now, peakValueSol: 0 });
        freeSol -= p.stakeSol + txSol;
        slotsLeft -= 1;
      }
      return orders;
    },
  };
}
