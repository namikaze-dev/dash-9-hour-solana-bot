// Snipe-flip bot for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// What the dev window teaches (128,058 events, 1,222 mints, 2-3 Nov 2026):
// buying at a coin's first-trade price reaches +25% on 57% of coins, +10%
// on 72%, and the median coin needs only 3 trades to get to +25% — but only
// 92 of 943 traded coins end above their first price. The pump is fast and
// the dump is nearly certain, so this bot buys EARLY and sells FAST:
//   - buy once per coin, as soon as the 1%-of-real-reserve size cap lets it
//     buy a meaningful amount — and only while the curve is still small
//     (real SOL <= 2.5: a single whale trade usually jumps a fresh curve's
//     real reserve from <1 to ~3-6 SOL in one trade, so by the time most
//     bots can buy the first pump is already over; the gradual growers
//     that are still buyable at <= 2.5 SOL are the only ones this bot
//     touches), the price has not run >1.5x from creation, and it did not
//     jump >8% since the previous batch; then
//   - sell the whole position at +12% (take profit), -6% (stop loss), or
//     after 120 slots — whichever comes first.
// No pyramiding: adding to a position only adds exposure to the dump
// (tested: it made the dev result worse, -0.59 vs -0.48 SOL).
// A momentum-chasing bot on the same window lost -8 to -9.5 SOL with a
// ~5% win rate; an equal-weight buy-and-hold lost almost nothing but only
// traded 5 coins. Snipe-flip cycles through many coins, which also clears
// the guardrail bar (round trips >= 0.01 SOL on >= 20 coins, drawdown
// <= 50%): on the dev window it trades 576 coins with a 4.9% max drawdown.
//
// Guardrail probes are off (maxProbes 0): the bot trades hundreds of coins
// on its own, so probes would only burn fees.
//
// Deterministic by construction: no clock, no randomness, iteration only
// over insertion-ordered maps fed by the batch stream.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Smallest buy worth sending (SOL). */
  minBuySol: number;
  /** SOL per coin (one buy only). */
  stakeSol: number;
  /** Highest price multiple vs creation price still worth buying. */
  maxEntryMult: number;
  /** Highest real SOL reserve still worth buying (stay early). */
  maxEntryRqSol: number;
  /** Take profit: sell when close value >= cost * (1 + takeProfit). */
  takeProfit: number;
  /** Stop loss: sell when close value <= cost * (1 - stopLoss). */
  stopLoss: number;
  /** Time limit in slots. */
  maxHold: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /** Guardrail pacing targets. */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
  /** Most SOL at cost across all positions at once. */
  maxExposureSol: number;
}

export const DEFAULT_PARAMS: Params = {
  minBuySol: 0.01,
  stakeSol: 0.1,
  maxEntryMult: 1.5,
  maxEntryRqSol: 2.5,
  takeProfit: 0.12,
  stopLoss: 0.06,
  maxHold: 120,
  buySlipBps: 500,
  cooldown: 150,
  maxEntries: 1,
  targetCoins: 25,
  targetFills: 240,
  paceSecs: 14_400,
  probeSol: 0.01,
  maxProbes: 0,
  maxExposureSol: 6,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;

interface Coin {
  created: number | null;
  createPrice: number;
  /** Price at the end of the previous batch this coin was seen in. */
  lastPrice: number;
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  filled: boolean;
  exiting: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  const probes = new Map<Pubkey, boolean>();
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;

  const coinOf = (mint: Pubkey): Coin => {
    let c = coins.get(mint);
    if (c === undefined) {
      c = { created: null, createPrice: 0, lastPrice: 0, entries: 0, lastExit: -1e12 };
      coins.set(mint, c);
    }
    return c;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const seen = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const c = coinOf(e.mint);
          c.created = e.slot;
          c.createPrice = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
          seen.add(e.mint);
        } else if (e.event === 'TradeEvent') {
          seen.add(e.mint);
        }
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Exits first: take profit, stop loss, time limit — sell whole position.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const c = coinOf(mint);
            if (h.filled) c.lastExit = now;
            else c.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        let exit = h.exiting;
        if (!exit && value >= cost * (1 + p.takeProfit)) exit = true;
        if (!exit && value <= cost * (1 - p.stopLoss)) exit = true;
        if (!exit && now - h.opened > p.maxHold) exit = true;
        if (!exit) continue;
        h.exiting = true;
        if (pendingByMint.has(mint)) {
          let sellPending = false;
          for (const po of state.pending.values()) {
            if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          }
          if (sellPending) continue;
        }
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // Entries: one early buy per coin.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let exposure = 0;
      for (const [mint, h] of held) {
        exposure += Math.max(0, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      }
      for (const mint of seen) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint)) continue;
        if (slotsLeft <= 0) break;
        if (state.positions.has(mint)) continue;
        const c = coins.get(mint);
        if (c === undefined) continue;
        if (c.entries >= p.maxEntries || now - c.lastExit < p.cooldown) continue;
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (rqSol > p.maxEntryRqSol) continue;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        if (c.createPrice > 0 && price > c.createPrice * p.maxEntryMult) continue;
        // Do not chase a vertical pump: if the price jumped >8% since the
        // previous batch this coin was seen in, the move is already over by
        // the time a 2-slot-late fill would land. Wait for a calmer batch.
        if (c.lastPrice > 0 && price > c.lastPrice * 1.08) continue;
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, p.stakeSol, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        held.set(mint, { opened: now, filled: false, exiting: false });
        c.entries++;
        slotsLeft--;
      }

      // Guardrail pacing: open a probe when fills or coins lag the pace.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          const minRq = (p.probeSol * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of seen) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.set(mint, false);
            free -= p.probeSol + tx;
          }
        }
      }
      // Remember this batch's closing price for the no-chase filter.
      for (const mint of seen) {
        const curve = state.curves.get(mint);
        const c = coins.get(mint);
        if (curve === undefined || c === undefined || curve.complete) continue;
        c.lastPrice = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
      }
      return orders;
    },
  };
}
