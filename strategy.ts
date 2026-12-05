// Two Dollars, One Replay — fresh-launch sniper with a rug filter.
//
// Idea: most new pump.fun curves die fast, so the bot only buys in a coin's
// first few slots, and only when the launch looks organic: the creator put in
// a bounded amount at creation, at most two distinct wallets bought before
// entry (a crowd of early buyers is usually a bundled dump waiting to happen),
// almost nothing was sold by others yet, no single big sell, the price has
// not already run away, and recent net flow is not negative. One small buy
// per coin, never a re-entry. Every exit is mechanical: take profit, stop
// loss, a hard hold limit in slots, or the creator selling while held.
//
// Deterministic by construction: no clock, no randomness, no I/O; iteration
// only over insertion-ordered maps fed by the batch stream.

import { BPS, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  minAge: number;
  maxAge: number;
  stakeLamports: bigint;
  minBuyLamports: bigint;
  minRealSol: bigint;
  maxRealSol: bigint;
  minDevBuy: bigint;
  maxDevBuy: bigint;
  minTrades: number;
  minBuyers: number;
  maxBuyers: number;
  maxSellRatioBps: number;
  maxBigSellBps: number;
  minRunupBps: number;
  maxRunupBps: number;
  flowWindow: number;
  minFlowLamports: bigint;
  minRecentBuyers: number;
  skipDevSold: boolean;
  buySlippageBps: number;
  tpBps: number;
  slBps: number;
  maxHold: number;
  exitOnDevSell: boolean;
}

// Best measured on the kit dev window (offline sim, 216+ combos swept):
// net -0.0849 SOL, 410 fills, 116 coins, max drawdown 0.015. The dev window
// is slightly negative for this whole family; this setting loses the least
// while keeping 116 distinct coins and a 1.5% drawdown.
export const DEFAULT_PARAMS: Params = {
  minAge: 0,
  maxAge: 3,
  stakeLamports: 100_000_000n,
  minBuyLamports: 5_000_000n,
  minRealSol: 300_000_000n,
  maxRealSol: 30_000_000_000n,
  minDevBuy: 0n,
  maxDevBuy: 2_500_000_000n,
  minTrades: 0,
  minBuyers: 2,
  maxBuyers: 2,
  maxSellRatioBps: 10_000,
  maxBigSellBps: 10_000,
  minRunupBps: 0,
  maxRunupBps: 1_000_000,
  flowWindow: 10,
  minFlowLamports: 0n,
  minRecentBuyers: 0,
  skipDevSold: true,
  buySlippageBps: 10_000,
  tpBps: 5_000,
  slBps: 800,
  maxHold: 5,
  exitOnDevSell: true,
};

interface TapeTick {
  slot: number;
  net: bigint;
  buyer: Pubkey | null;
}

interface Tape {
  creator: Pubkey | null;
  createdSlot: number;
  vq0: bigint;
  vt0: bigint;
  devBuy: bigint;
  devSold: boolean;
  trades: number;
  bought: bigint;
  soldByOthers: bigint;
  bigSellBps: number;
  buyers: Set<Pubkey>;
  ticks: TapeTick[];
  boughtOnce: boolean;
  buySlot: number;
}

export function createStrategy(p: Params) {
  const tapes = new Map<Pubkey, Tape>();

  function tapeFor(mint: Pubkey): Tape {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = {
        creator: null,
        createdSlot: -1,
        vq0: 0n,
        vt0: 0n,
        devBuy: 0n,
        devSold: false,
        trades: 0,
        bought: 0n,
        soldByOthers: 0n,
        bigSellBps: 0,
        buyers: new Set(),
        ticks: [],
        boughtOnce: false,
        buySlot: -1,
      };
      tapes.set(mint, t);
    }
    return t;
  }

  function priceNow(vq: bigint, vt: bigint): bigint {
    // Price in lamports per token, scaled by 1e9: vq / vt * 1e9.
    if (vt === 0n) return 0n;
    return (vq * 1_000_000_000n) / vt;
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const txFee = state.txFeeLamports();

    for (const ev of batch.events) {
      if (ev.event === 'CreateEvent') {
        const t = tapeFor(ev.mint);
        t.creator = ev.creator;
        t.createdSlot = ev.slot;
        t.vq0 = BigInt(ev.virtual_quote_reserves);
        t.vt0 = BigInt(ev.virtual_token_reserves);
      } else if (ev.event === 'TradeEvent') {
        const t = tapeFor(ev.mint);
        if (t.creator === null) t.creator = ev.creator;
        if (t.createdSlot < 0) t.createdSlot = ev.slot;
        const sol = BigInt(ev.sol_amount);
        const isCreator = ev.user === t.creator;
        if (ev.is_buy) {
          t.bought += sol;
          if (isCreator && ev.slot === t.createdSlot) t.devBuy += sol;
          if (!isCreator) t.buyers.add(ev.user);
        } else {
          if (isCreator) {
            t.devSold = true;
          } else {
            t.soldByOthers += sol;
            const preRq = BigInt(ev.real_quote_reserves) + sol;
            if (preRq > 0n) {
              const bps = Number((sol * 10_000n) / preRq);
              if (bps > t.bigSellBps) t.bigSellBps = bps;
            }
          }
        }
        t.trades += 1;
        t.ticks.push({ slot: ev.slot, net: ev.is_buy ? sol : -sol, buyer: ev.is_buy && !isCreator ? ev.user : null });
      }
    }

    // Exits first: every held position is judged on value vs cost.
    // A sell already in flight for this mint blocks a second one.
    const selling = new Set<Pubkey>();
    for (const po of state.pending.values()) if (po.order.side === 'sell') selling.add(po.order.mint);
    for (const [mint, hold] of state.positions) {
      if (selling.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const t = tapes.get(mint);
      const price = priceNow(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price === 0n) continue;
      const value = (hold.token_amount * price) / 1_000_000_000n;
      const cost = hold.cost_lamports;
      if (cost === 0n) continue;
      const upBps = Number(((value - cost) * 10_000n) / cost);
      let exit = false;
      if (upBps >= p.tpBps) exit = true;
      if (upBps <= -p.slBps) exit = true;
      if (t !== undefined && t.buySlot >= 0 && state.slot - t.buySlot >= p.maxHold) exit = true;
      if (p.exitOnDevSell && t !== undefined && t.devSold) exit = true;
      if (!exit) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: hold.token_amount, max_slippage_bps: 10_000 });
    }

    // Entries: one small buy per fresh, organic-looking curve.
    const open = state.committedPositionCount();
    const maxOpen = state.hello.caps.max_open_positions;
    if (open < maxOpen) {
      for (const [mint, curve] of state.curves) {
        if (orders.length >= cap) break;
        if (open + orders.filter((o) => o.side === 'buy').length >= maxOpen) break;
        if (curve.complete) continue;
        if (state.positions.has(mint)) continue;
        if ([...state.pending.values()].some((po) => po.order.side === 'buy' && po.order.mint === mint)) continue;
        const t = tapes.get(mint);
        if (t === undefined || t.boughtOnce) continue;
        if (t.createdSlot < 0) continue;
        const age = state.slot - t.createdSlot;
        if (age < p.minAge || age > p.maxAge) continue;
        const rq = curve.real_quote_reserves;
        if (rq < p.minRealSol || rq > p.maxRealSol) continue;
        if (t.devBuy < p.minDevBuy || t.devBuy > p.maxDevBuy) continue;
        if (p.skipDevSold && t.devSold) continue;
        if (t.trades < p.minTrades) continue;
        if (t.buyers.size < p.minBuyers || t.buyers.size > p.maxBuyers) continue;
        if (t.bought > 0n && (t.soldByOthers * 10_000n) / t.bought > BigInt(p.maxSellRatioBps)) continue;
        if (t.bigSellBps > p.maxBigSellBps) continue;
        if (t.vq0 > 0n && t.vt0 > 0n) {
          const startPrice = (t.vq0 * 1_000_000_000n) / t.vt0;
          const nowPrice = priceNow(curve.virtual_quote_reserves, curve.virtual_token_reserves);
          if (startPrice > 0n && nowPrice > 0n) {
            const runup = Number(((nowPrice - startPrice) * 10_000n) / startPrice);
            if (runup < p.minRunupBps || runup > p.maxRunupBps) continue;
          }
        }
        // Recent net flow over the flow window (slots) must not be negative.
        let flow = 0n;
        const recent = new Set<Pubkey>();
        for (let i = t.ticks.length - 1; i >= 0; i -= 1) {
          const tick = t.ticks[i] as TapeTick;
          if (state.slot - tick.slot > p.flowWindow) break;
          flow += tick.net;
          if (tick.buyer !== null) recent.add(tick.buyer);
        }
        if (flow < p.minFlowLamports) continue;
        if (recent.size < p.minRecentBuyers) continue;
        let amount = p.stakeLamports;
        const maxBuy = state.maxBuyLamports(mint);
        if (amount > maxBuy) amount = maxBuy;
        if (amount < p.minBuyLamports) continue;
        const free = state.freeCashLamports();
        if (free < amount + txFee) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlippageBps });
        t.boughtOnce = true;
        t.buySlot = state.slot;
      }
    }

    return orders;
  }

  return { onBatch };
}
