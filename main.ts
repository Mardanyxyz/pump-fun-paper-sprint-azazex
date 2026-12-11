// Pump.fun Paper Sprint — whale-rider (v6).
//
// Idea, from first principles on the dev window (Nov 2-3 2026, 1,222 coins):
// a coin gets ONE pump and then dumps: after first reaching 10 SOL of
// real reserves the price falls -10% within a median 28 slots, and 90%
// of coins end back at their create price. Only 7% ever grow a second
// leg. So chasing the pump after it happened (v1-v5) has no edge: the
// end-of-slot, 2-slot-lagged win rate for +15% before -8% is 34%, and
// every TP/SL pair in the grid loses money once fees land. The only
// edge is to be IN BEFORE the whale's big buy: a coin's first trades
// are small (real 0.5-2 SOL), then a single large buy lifts the price
// ~+80% and the burst follows. The harness caps each batch's buys at 1%
// of real reserves, so the pre-whale buy is small (0.011-0.05 SOL) —
// but a +80% whale jump on even 0.02 SOL is +0.016 SOL, and the fixed
// tx fee is only ~0.0002 SOL per round trip. v6 therefore buys EARLY
// (age <= 120 slots, rise <= +20% so the whale has NOT come yet, real
// >= 1.1 SOL so the 1% cap allows a qualifying >= 0.011 SOL buy), one
// small buy per coin, and exits on TP +50% (the whale jump alone clears
// it), SL -15%, a 20% trailing stop, or a 40-slot max hold (the whale
// arrives fast when it comes — median 15 slots to +50%, 89% within 150;
// a coin that has not whaled quickly usually just sits flat and bleeds,
// so free the slot instead of waiting for a -15% stop that takes ~137
// slots). Entries are filtered to at most 3 distinct buyers in the
// recent window: the strict 1-buyer filter has the best per-trip EV
// (-0.04 SOL over 33 trips) but only ~8 qualifying coins in a 6h final
// window, below the 20-coin guardrail — and failing the guardrail ranks
// below every entry that meets it. <= 3 buyers keeps ~37 coins per 6h
// at a small per-trip loss. A scale-in on the confirmed pump was tested
// and rejected (it buys the top of the burst and amplifies the dump).
// Five slots cycle through the ~50 coins created per hour.
//
// v1-v5 (momentum chasing after the pump) all lost: v1 -0.63, v2 -2.04,
// v3 -1.31, v4 -2.33, v5 -1.40 SOL on grade-local. The faithful local
// replay (which reproduces v5's -1.40 as -1.34) shows the same for every
// TP/SL pair: chasing has no edge because the price action the bot can
// actually see (end-of-slot, 2 slots late) has already topped.
//
// Determinism: every decision is a pure function of the harness state
// (slots, reserves, fills, account). No clock, no environment, no
// Math.random, no unseeded anything — the seed from hello is the only
// randomness source and this bot does not use it. Map iteration follows
// insertion order, which is fixed by the event stream, so two executions
// produce byte-identical action logs.
//
// Wire protocol: the hello message opens the run, then one batch arrives
// per slot and the bot answers with at most one reply of orders per batch.
// Orders are buys (quote_lamports of SOL) and sells (token_amount).

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState } from './vendor/makefun-bot.ts';

// ------------------------------------------------------------------ tuning

const SOL = LAMPORTS_PER_SOL; // 1_000_000_000n lamports

// Entry: BEFORE the whale's big buy, not after it. A coin's first
// trades are small; the whale's single large buy then lifts the price
// ~+80%. So enter while the price has barely moved (rise <= +20%) and
// the coin is minutes old, as soon as the 1%-of-reserve cap allows a
// qualifying buy (real >= 1.1 SOL -> >= 0.011 SOL, the round-trip
// minimum the guardrail counts).
const MAX_AGE_SLOTS = 120; // enter in the first ~120 slots: the whale
// comes fast or not at all (median 15 slots to +50% when it comes)
const MIN_RISE_BPS = -500; // any rise from create (even slightly down)
const MAX_RISE_BPS = 2000; // +20%: if it already ran, the whale came
const MIN_REAL_SOL = 11n * SOL / 10n; // 1.1 SOL of real reserves
const MIN_BUY_SHARE_BPS = 6000; // >= 60% of recent volume must be buys
const MAX_DISTINCT_BUYERS = 3; // at most 3 distinct buyers in the
// recent window: a middle ground between the strict 1-buyer filter
// (too few coins for the 20-coin guardrail in 6h) and no filter
const MIN_RECENT_RISE_BPS = -10000; // no recent-rise bar: the coin has
const RECENT_WINDOW_SLOTS = 60; // not moved yet, that is the point
const MIN_RECENT_BUYS = 1;

// Sizing: ONE small buy per coin. The 1% cap is the binding constraint
// this early; target 0.05 SOL but take whatever the cap allows down to
// the 0.011 SOL guardrail minimum.
const TARGET_BUY_SOL = 5n * SOL / 100n; // 0.05 SOL per buy order
const MIN_BUY_SOL = 11n * SOL / 1000n; // 0.011 SOL: the guardrail minimum

// Exits: the whale jump alone is ~+80%, so the take-profit sits at
// +50% vs the early entry; the stop at -15% cuts coins whose small
// buys were just noise; the 20% trailing stop rides a burst that keeps
// going; the 600-slot max hold frees the slot when no whale came.
const TAKE_PROFIT_BPS = 5000; // +50% vs average entry price
const STOP_LOSS_BPS = -1500; // -15%: loose enough to survive until the
// whale arrives — a tight stop cuts coins before their whale comes
const TRAIL_BPS = 2000; // sell once 20% below the peak since entry
const MAX_HOLD_SLOTS = 25; // very short hold: the whale arrives fast
// when it comes (median 15 slots); a coin that has not whaled quickly
// usually just sits flat and bleeds, so free the slot

const BUY_SLIPPAGE_BPS = 1000; // buys: refuse a fill >10% worse than
// decided — a fill much worse than that means the whale's buy landed
// in the 2-slot gap and the top is already in
const SELL_SLIPPAGE_BPS = 2000; // sells: accept up to 20% worse — in a
// dump a rejected sell only retries lower, so take the fill

// ------------------------------------------------------------------ per-coin track

interface RecentTrade {
  slot: number;
  sol: bigint;
  isBuy: boolean;
  price: number; // SOL per token after this trade (for the momentum read)
  user: string; // the trader: a single address buying repeatedly is
  // often one actor accumulating before the big jump
}

interface CoinTrack {
  createdSlot: number;
  createPrice: number; // SOL per token at creation (float ratio, deterministic)
  lastPrice: number;
  recent: RecentTrade[]; // trades in the last RECENT_WINDOW_SLOTS, in order
  entered: boolean; // we have bought this coin at least once
}

interface OpenTrade {
  entrySlot: number;
  peakBps: number; // best return since entry, in bps vs average entry price
}

const coins = new Map<string, CoinTrack>();
const openTrades = new Map<string, OpenTrade>();

function priceOf(curve: { virtual_token_reserves: bigint; virtual_quote_reserves: bigint }): number {
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

function trackFor(mint: string, slot: number, price: number): CoinTrack {
  let t = coins.get(mint);
  if (t === undefined) {
    t = { createdSlot: slot, createPrice: price, lastPrice: price, recent: [], entered: false };
    coins.set(mint, t);
  }
  return t;
}

function pruneRecent(t: CoinTrack, nowSlot: number): void {
  while (t.recent.length > 0 && t.recent[0].slot < nowSlot - RECENT_WINDOW_SLOTS) t.recent.shift();
}

function buyShareBps(t: CoinTrack): { share: number; buys: number; buyers: number } {
  let buy = 0n;
  let total = 0n;
  let buys = 0;
  const buyers = new Set<string>();
  for (const r of t.recent) {
    total += r.sol;
    if (r.isBuy) {
      buy += r.sol;
      buys++;
      buyers.add(r.user);
    }
  }
  if (total === 0n) return { share: 0, buys: 0, buyers: 0 };
  return { share: Number((buy * 10000n) / total), buys, buyers: buyers.size };
}

// How much the price has risen over roughly the last 30 slots, from the
// oldest trade still in the window (or the create price when the coin is
// younger). This is the momentum read: it asks whether the coin is still
// climbing NOW, not just whether it climbed since creation — a coin that
// already topped and is flat or falling fails it even while its rise
// from create still looks impressive.
function recentRiseBps(t: CoinTrack, nowSlot: number): number {
  let base = t.createPrice;
  for (const r of t.recent) {
    if (r.slot <= nowSlot - 30) base = r.price;
    else break;
  }
  return Math.round((t.lastPrice / base - 1) * 10000);
}

// ------------------------------------------------------------------ decisions

function decideExits(state: BotState, batch: Batch): { side: 'sell'; mint: string; token_amount: bigint; max_slippage_bps: number }[] {
  const orders: { side: 'sell'; mint: string; token_amount: bigint; max_slippage_bps: number }[] = [];
  // Drop trade records for positions that are gone (sold, completed, or
  // flattened by the harness) — but NEVER on pushing a sell: a sell the
  // harness rejects (max_slippage in a fast dump) leaves the position
  // open, and resetting its peak/entry here would let the loss run on.
  for (const mint of [...openTrades.keys()]) {
    if (!state.positions.has(mint)) openTrades.delete(mint);
  }
  for (const [mint, holding] of state.positions) {
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    const entryPrice = Number(holding.cost_lamports) / Number(holding.token_amount);
    if (!(entryPrice > 0)) continue;
    const nowPrice = priceOf(curve);
    const retBps = Math.round(((nowPrice / entryPrice - 1) * 10000));
    let ot = openTrades.get(mint);
    if (ot === undefined) {
      ot = { entrySlot: state.slot, peakBps: retBps };
      openTrades.set(mint, ot);
    }
    if (retBps > ot.peakBps) ot.peakBps = retBps;
    const heldTooLong = state.slot - ot.entrySlot >= MAX_HOLD_SLOTS;
    const takeProfit = retBps >= TAKE_PROFIT_BPS;
    const stopLoss = retBps <= STOP_LOSS_BPS;
    const trailedOff = retBps <= ot.peakBps - TRAIL_BPS && ot.peakBps >= 500;
    if (takeProfit || stopLoss || trailedOff || heldTooLong) {
      // Sells get a wide slippage allowance: in a fast dump the fill 2
      // slots later is always worse than the decision price, and a
      // rejected sell just retries next batch at an even lower price.
      orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
    }
  }
  return orders;
}

function decideEntries(state: BotState, batch: Batch): { side: 'buy'; mint: string; quote_lamports: bigint; max_slippage_bps: number }[] {
  const orders: { side: 'buy'; mint: string; quote_lamports: bigint; max_slippage_bps: number }[] = [];
  let newPositions = 0; // buys pushed this batch: the harness only learns
  // about them after onBatch returns, so count them locally against the
  // max-open-positions cap instead of over-ordering and eating rejects.
  let spentThisBatch = 0n; // same for cash: freeCashLamports does not know
  // about orders pushed earlier in this same reply.
  // Only coins that moved in this batch (or carry a mark) can have new
  // information; evaluating the whole universe every batch would be waste.
  const touched = new Set<string>();
  for (const e of batch.events) touched.add(e.mint);
  for (const m of batch.marks) touched.add(m.mint);

  for (const mint of touched) {
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    const t = coins.get(mint);
    if (t === undefined) continue;

    // New entry: before the whale's big buy, not after it.
    if (state.slot - t.createdSlot > MAX_AGE_SLOTS) continue;
    if (curve.real_quote_reserves < MIN_REAL_SOL) continue;

    const riseBps = Math.round((t.lastPrice / t.createPrice - 1) * 10000);
    if (riseBps < MIN_RISE_BPS || riseBps > MAX_RISE_BPS) continue;

    pruneRecent(t, state.slot);
    const { share, buys, buyers } = buyShareBps(t);
    if (buys < MIN_RECENT_BUYS || share < MIN_BUY_SHARE_BPS) continue;
    if (buyers > MAX_DISTINCT_BUYERS) continue;
    if (recentRiseBps(t, state.slot) < MIN_RECENT_RISE_BPS) continue;

    // Room for one more position. One buy per coin, so a coin we already
    // hold (or have entered and exited) is never bought again — a scale-in
    // on the confirmed pump was tested and lost more than it won (the
    // added size buys the top of the burst and amplifies the dump).
    // A buy still in flight (decided, not yet filled) counts as holding
    // for this purpose: check the pending orders, not just positions.
    const holding = state.positions.get(mint);
    if (holding !== undefined) continue;
    let buyPending = false;
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy' && p.order.mint === mint) {
        buyPending = true;
        break;
      }
    }
    if (buyPending) continue;
    if (t.entered) continue; // one entry per coin
    const alreadyCommitted = state.committedPositionCount();
    if (alreadyCommitted + newPositions >= state.hello.caps.max_open_positions) continue;

    let size = TARGET_BUY_SOL;
    const cap = state.maxBuyLamports(mint);
    if (size > cap) size = cap;
    const free = state.freeCashLamports() - state.txFeeLamports() - spentThisBatch;
    if (size > free) size = free;
    if (size < MIN_BUY_SOL) continue;

    orders.push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: BUY_SLIPPAGE_BPS });
    spentThisBatch += size + state.txFeeLamports();
    newPositions++;
    if (orders.length >= 10) break;
  }
  return orders;
}

// ------------------------------------------------------------------ run

await runBot({
  onBatch(state: BotState, batch: Batch) {
    try {
      // A coin counts as entered only when a buy actually FILLED: an
      // order the harness rejected (max_slippage in a fast pump) cost
      // nothing and leaves the coin eligible for a later batch.
      for (const f of batch.fills) {
        if (f.status === 'filled' && f.side === 'buy') {
          const t = coins.get(f.mint);
          if (t !== undefined) t.entered = true;
        }
      }
      // Fold this batch's events into the per-coin tracks first.
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          const price = Number(e.virtual_sol_reserves) / Number(e.virtual_token_reserves);
          trackFor(e.mint, e.slot, price);
        } else if (e.event === 'TradeEvent') {
          const price = Number(e.virtual_sol_reserves) / Number(e.virtual_token_reserves);
          const t = trackFor(e.mint, e.slot, price);
          t.lastPrice = price;
          t.recent.push({ slot: e.slot, sol: BigInt(e.sol_amount), isBuy: e.is_buy, price, user: e.user });
        } else {
          // CompleteEvent: the curve is done; drop its track.
          coins.delete(e.mint);
          openTrades.delete(e.mint);
        }
      }
      // Marks refresh the latest price for coins we hold or have pending.
      for (const m of batch.marks) {
        const t = coins.get(m.mint);
        if (t !== undefined) {
          t.lastPrice = Number(m.virtual_quote_reserves) / Number(m.virtual_token_reserves);
        }
      }
      const sells = decideExits(state, batch);
      const buys = decideEntries(state, batch);
      return [...sells, ...buys];
    } catch (err) {
      console.error(`batch ${batch.seq} slot ${batch.slot}: strategy error, sending no orders:`, err);
      return [];
    }
  },
  onDone(state: BotState) {
    console.error(
      `done: cash=${state.cash} positions=${state.positions.size} coinsSeen=${coins.size} batches=${state.seq + 1}`,
    );
  },
});
